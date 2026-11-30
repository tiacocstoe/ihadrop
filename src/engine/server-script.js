import fs from 'node:fs/promises';
import path from 'node:path';
import { IhadropError, errorDetail } from '../errors.js';
import { clearPendingScript, recordPendingScript } from './audit-store.js';
import { connectOrAbort, staleAuditScripts } from './execute.js';
import { AUDIT_SCRIPT_PATH, parseManifest } from './manifest.js';

// The path audit and scan share: connect, probe exec, consent, exclusive
// upload of the fixed-name script, one run over SSH, always remove and
// verify, parse. What is done with the parsed output is the caller's.

/** Fixed, recognisable name of the script on the server. */
export const AUDIT_SCRIPT_NAME = 'ihadrop-audit.php';
const PROBE_WORD = 'ihadrop-exec-ok';
const PROBE_TIMEOUT_MS = 10000;
const SCRIPT_MODE = 0o600;
const STDERR_MAX = 2000;
const DETAIL_MAX = 200;

/**
 * Checks that commands can be run: `echo` must answer exactly. Nothing is
 * uploaded before this passes.
 * @returns {Promise<null|'aborted'|{ detail: string }>} null when exec works
 */
async function probeExec(transport, signal) {
  let out;
  try {
    out = await transport.exec(['echo', PROBE_WORD], { signal, timeoutMs: PROBE_TIMEOUT_MS });
  } catch (err) {
    if (signal?.aborted && err?.code === 'aborted') return 'aborted';
    // A dead link is a transport failure, not a server without exec.
    if (err instanceof IhadropError && ['exec-unavailable', 'exec-timeout'].includes(err.code) && !err.linkDown) {
      return { detail: errorDetail(err) };
    }
    throw err;
  }
  if (out.code === 0 && out.stdout.toString('utf8') === `${PROBE_WORD}\n`) return null;
  const said = Buffer.concat([out.stdout, out.stderr]).toString('utf8').trim().slice(0, DETAIL_MAX);
  return { detail: `unexpected answer (exit ${out.code}): ${said}` };
}

/** Anything at `p` (also a link or a directory) belongs to someone else: stop. */
async function ensureFree(transport, p) {
  if ((await transport.lstat(p)) !== null) throw new IhadropError('audit-script-exists', { path: p });
}

/**
 * Removes the script and checks that it is gone. Never throws: a failure is
 * the result 'failed', and the pending record then stays for the next run's
 * warning.
 * @returns {Promise<'ok'|'failed'>}
 */
async function removeScript({ transport, dataDir, project, env, scriptPath }) {
  try {
    await transport.remove(scriptPath);
  } catch {
    // missing already, or not removable: the check below decides
  }
  let gone = false;
  try {
    gone = (await transport.lstat(scriptPath)) === null;
  } catch {
    gone = false;
  }
  if (!gone) return 'failed';
  try {
    await clearPendingScript({ dataDir, project, env, path: scriptPath });
  } catch {
    // a stale record only warns while the file exists on the server
  }
  return 'ok';
}

/**
 * Marks an error thrown after the script may have reached the server with
 * where it was and whether its removal was verified, so the caller can say
 * "remove it by hand". Non-object errors are wrapped.
 */
function withCleanup(err, scriptPath, cleanup) {
  const e = err !== null && typeof err === 'object' ? err : new Error(String(err));
  e.auditCleanup = { scriptPath, cleanup };
  return e;
}

/** The last STDERR_MAX characters of the script's stdout, NULs as spaces; '' when empty. */
function stdoutTail(buf) {
  const s = buf.toString('utf8').replace(/\0/g, ' ').trimEnd();
  return s.length > STDERR_MAX ? s.slice(-STDERR_MAX) : s;
}

/**
 * Uploads the script to the first free place (exclusive create, recorded as
 * pending first). @returns {Promise<string>} where it went
 */
async function upload({ transport, store, places, script }) {
  for (let i = 0; i < places.length; i += 1) {
    const p = places[i];
    // Checked again right before the write: the question may have taken long.
    await ensureFree(transport, p);
    // Recorded before the upload: a hard stop still leaves a trace to warn about.
    await recordPendingScript({ ...store, path: p });
    try {
      // Exclusive create: an existing file is never opened, let alone overwritten.
      await transport.write(p, script, { mode: SCRIPT_MODE, exclusive: true });
      return p;
    } catch (err) {
      const last = err?.linkDown || i === places.length - 1;
      if (err?.created === false) {
        // Never created by us: nothing to remove, and whatever is at `p` is not ours.
        try {
          await clearPendingScript({ ...store, path: p });
        } catch {
          // a stale record only warns while a file exists there
        }
        let taken = false;
        try {
          taken = (await transport.lstat(p)) !== null;
        } catch {
          // the write error below says enough
        }
        if (taken) throw new IhadropError('audit-script-exists', { path: p });
        if (last) throw withCleanup(err, p, 'not-needed');
        continue;
      }
      // A failed write after the create may leave a partial file of ours behind.
      const cleanup = await removeScript({ transport, ...store, scriptPath: p });
      if (last || cleanup !== 'ok') throw withCleanup(err, p, cleanup);
    }
  }
  // The last place either returned or threw above.
  throw new Error('unreachable');
}

/**
 * Runs the uploaded script (`argv(root, scriptPath)`), removes it (always, also when anything here
 * throws: `result.cleanup` is then set), then parses its output.
 * @returns {Promise<{ manifest: object, scanRecords: object[] }|object>} the parsed output, or a final result
 */
async function runAndRemove({
  transport, signal, argv, root, scriptPath, store, result,
}) {
  let run = null;
  try {
    // Built here, inside the try: a throw while building still removes the script.
    const args = argv(root, scriptPath);
    if (!signal?.aborted) run = await transport.exec(args, { signal });
  } catch (err) {
    if (!(signal?.aborted && err?.code === 'aborted')) throw err;
  } finally {
    result.cleanup = await removeScript({ transport, ...store, scriptPath });
  }
  if (run === null || signal?.aborted) return { final: { ...result, reason: 'signal' } };

  const stderr = run.stderr.toString('utf8').slice(0, STDERR_MAX);
  // What the script said on stdout (its own E records, PHP errors of a
  // non-CLI binary, HTTP headers of php-cgi): the end of it, NULs as spaces.
  const failed = (extra) => ({
    final: {
      ...result, status: 'failed', reason: 'script-failed', exitCode: run.code, stderr, stdout: stdoutTail(run.stdout), ...extra,
    },
  });
  if (run.code !== 0) return failed({});
  let parsed;
  try {
    parsed = parseManifest(run.stdout);
  } catch (err) {
    if (!(err instanceof IhadropError)) throw err;
    return failed({ detail: errorDetail(err) });
  }
  // The audit part gets exactly what a run without --scan gives: no S records,
  // and the end count without them.
  let manifest = { ...parsed, scan: [], end: { count: parsed.end.count - parsed.scan.length } };
  let scanRecords = parsed.scan;
  // The script lists itself when it ran from inside the webroot.
  if (path.posix.dirname(scriptPath) === root) {
    manifest = { ...manifest, files: manifest.files.filter((f) => f.path !== AUDIT_SCRIPT_NAME) };
    scanRecords = scanRecords.filter((r) => r.path !== AUDIT_SCRIPT_NAME);
  }
  return { manifest, scanRecords };
}

/**
 * Fetches `origin/<branch>` of the environment and resolves it: the state
 * audit and scan compare the server with.
 * @returns {Promise<{ oid: string, ref: { branch: string, oid: string }, target: object }>}
 * @throws {IhadropError} commit-unknown when the branch does not resolve
 */
export async function resolveServerRef(git, env) {
  await git.fetch('origin', env.branch);
  const rev = `refs/remotes/origin/${env.branch}`;
  const oid = await git.resolveCommit(rev);
  if (oid === null) throw new IhadropError('commit-unknown', { rev });
  return {
    oid,
    ref: { branch: env.branch, oid },
    target: { username: env.username, host: env.host, port: env.port, webroot: env.webroot, env: env.name },
  };
}

/**
 * The shared run of audit and scan. Returns data only; never prints.
 *
 * Order: Ctrl+C check, connect, stale scripts, exec probe, `beforeConsent`,
 * free place check, consent, upload, run, remove (always, verified), parse,
 * `handle`. The connection is closed at the end, after `handle`.
 *
 * @param {{ env: object, project: string, ui: object, connect: Function, signal?: AbortSignal,
 *   dataDir: string, result: { status: 'aborted', ref: object, target: object, cleanup: 'not-needed' },
 *   beforeConsent?: () => Promise<null|{ reason: 'user'|'signal' }>,
 *   argv: (root: string, scriptPath: string) => string[],
 *   handle: (p: { manifest: object, scanRecords: object[], root: string, scriptPath: string,
 *     transport: object, result: object }) => Promise<object> }} p
 *   `beforeConsent` runs after the probe and before the consent question; a non-null
 *   answer ends the run with that reason, nothing uploaded. `handle` turns the parsed
 *   output (the script already removed) into the final result.
 * @returns {Promise<object>} the result of `handle`, or `result` with status, reason and
 *   details of an earlier end (see runAudit)
 * @throws see runAudit
 */
export async function runServerScript({
  env, project, ui, connect, signal, dataDir, result, beforeConsent, argv, handle,
}) {
  const script = await fs.readFile(AUDIT_SCRIPT_PATH);

  // Ctrl+C before connecting: do not open a connection at all.
  if (signal?.aborted) return { ...result, reason: 'signal' };
  const transport = await connectOrAbort(connect, env, ui, signal);
  if (transport === null) return { ...result, reason: 'signal' };
  try {
    // Scripts earlier runs could not remove: shown with the question and in the result.
    const stale = await staleAuditScripts({ transport, dataDir, project, env });
    result.staleAuditScripts = stale;

    const probe = await probeExec(transport, signal);
    if (probe === 'aborted') return { ...result, reason: 'signal' };
    if (probe !== null) return { ...result, status: 'failed', reason: 'exec-unavailable', detail: probe.detail };

    if (beforeConsent) {
      const end = await beforeConsent();
      if (signal?.aborted) return { ...result, reason: 'signal' };
      if (end !== null) return { ...result, ...end };
    }

    // Beside the webroot when possible (not served over HTTP), else in it.
    const root = path.posix.normalize(env.webroot).replace(/\/+$/, '') || '/';
    const parent = path.posix.dirname(root);
    const places = (parent === '/' ? [root] : [parent, root]).map((d) => path.posix.join(d, AUDIT_SCRIPT_NAME));

    await ensureFree(transport, places[0]);
    // The consent names the first place; the question says the webroot is the fallback.
    const consent = await ui.confirmAuditScript({ path: places[0], target: result.target, staleAuditScripts: stale });
    if (signal?.aborted) return { ...result, reason: 'signal' };
    if (consent !== true) return { ...result, reason: 'user' };

    const store = { dataDir, project, env: env.name };
    const scriptPath = await upload({ transport, store, places, script });
    result.scriptPath = scriptPath;

    try {
      const out = await runAndRemove({
        transport, signal, argv, root, scriptPath, store, result,
      });
      if (out.final) return out.final;
      return await handle({ ...out, root, scriptPath, transport, result });
    } catch (err) {
      // runAndRemove removes the script before anything can throw past it.
      throw withCleanup(err, scriptPath, result.cleanup);
    }
  } finally {
    try {
      await transport.close();
    } catch {
      // a failing close must not mask the run's result or error
    }
  }
}

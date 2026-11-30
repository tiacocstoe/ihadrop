import { IhadropError } from '../errors.js';
import { compareManifest } from './audit-compare.js';
import { replaceAudit, saveAudit } from './audit-store.js';
import {
  chooseScanMode, completeScan, prepareScan, scanScriptArgs,
} from './scan.js';
import { AUDIT_SCRIPT_NAME, resolveServerRef, runServerScript } from './server-script.js';

export { AUDIT_SCRIPT_NAME };

/**
 * auditExclude entries the script skips itself, so it neither hashes nor
 * lists them: `--skip=<a/*\/b>` for anchored patterns (with a `/`, as in
 * compileExclude), `--skip-name=<*.log>` for the others. A pattern with a
 * `**` segment is left to the comparison alone (it filters every entry anyway).
 * @param {string[]} auditExclude
 * @returns {string[]}
 */
export function skipArgs(auditExclude) {
  const args = [];
  for (const raw of auditExclude) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim().replace(/\/+$/, '');
    const anchored = trimmed.includes('/');
    const pattern = trimmed.replace(/^\/+/, '');
    if (pattern === '' || pattern.split('/').includes('**')) continue;
    args.push(anchored ? `--skip=${pattern}` : `--skip-name=${pattern}`);
  }
  return args;
}

/**
 * The audit part after the script ran and was removed: save the server's
 * list, compare it with git, save the report.
 */
async function completeAudit({
  git, config, algo, manifest, ref, target, oid, store, now,
}) {
  // The server's list is saved before the comparison: a git error there
  // must not lose what cost an upload to the server.
  const at = now();
  const base = { ref, target, at: at.toISOString() };
  const saved = await saveAudit({ ...store, now: at, data: { ...base, manifest } });
  let report;
  try {
    report = await compareManifest({
      git, ref: oid, localRoot: config.localRoot, exclude: config.exclude, auditExclude: config.auditExclude ?? [],
      manifest, algo,
    });
  } catch (err) {
    const e = err !== null && typeof err === 'object' ? err : new Error(String(err));
    e.auditManifest = saved.file;
    throw e;
  }
  await replaceAudit({ file: saved.file, data: { ...base, report } });
  return { status: 'done', auditId: saved.id, report };
}

/** The scan result of an `audit --scan` run that ended before the scan part. */
function endedScan(res, mode) {
  return {
    status: res.status,
    ...(res.reason !== undefined ? { reason: res.reason } : {}),
    mode,
    cleanup: res.cleanup,
    ...(res.scriptPath !== undefined ? { scriptPath: res.scriptPath } : {}),
    target: res.target,
    ref: res.ref,
  };
}

/**
 * Server audit: uploads the PHP manifest script (with the human's consent),
 * runs it over SSH, removes it (always, checked), compares the manifest with
 * `origin/<branch>` and saves the report. Returns data only; never prints.
 *
 * With `scan` (`audit --scan`): the scan mode is asked after the exec probe and
 * before the consent; the same single upload and run gets `--scan` (and
 * `--deep`), the audit part is exactly that of a plain audit, and the scan is
 * classified and saved separately under the audit's id (see runScan).
 *
 * @param {{ git: object, config: object, ui: object,
 *   connect: (envConfig: object, ui: object, opts: object) => Promise<object>, signal?: AbortSignal,
 *   dataDir: string, now: () => Date, scan?: { sinceDays: number, fetch: boolean } }} p
 * @returns {Promise<{ status: 'done'|'aborted'|'failed', reason?: 'user'|'signal'|'exec-unavailable'|'script-failed',
 *   ref: { branch: string, oid: string }, target: object, scriptPath?: string, cleanup: 'ok'|'failed'|'not-needed',
 *   auditId?: string, report?: object, exitCode?: number, stderr?: string, stdout?: string, detail?: string,
 *   staleAuditScripts?: string[], scan?: object }>}
 *   `staleAuditScripts` (set once connected): scripts of earlier runs still on the server; also
 *   passed to `ui.confirmAuditScript({ path, target, staleAuditScripts })`.
 *   On 'script-failed': `exitCode`, and `stderr` / `stdout` (the end of it, NULs as spaces),
 *   each at most 2000 characters.
 *   `scan` (only with the option): the ScanResult of runScan; an early end (no mode, no
 *   consent, failed script) gives it the same status and reason as the audit.
 * @throws {IhadropError} audit-needs-sftp for an ftp/ftps environment (nothing fetched or
 *   connected); audit-script-exists when a file already exists where the script would go
 *   (checked before the question, again right before each write, and by the exclusive create
 *   itself; nothing written or removed); audit-pending-invalid for a corrupt pending record;
 *   accepted-unreadable (with `scan`) before connecting.
 *   Any other error thrown once a write was attempted carries
 *   `err.auditCleanup = { scriptPath, cleanup: 'ok'|'failed'|'not-needed' }`; 'failed' means the
 *   script may still be on the server (its pending record stays), 'not-needed' that it was never
 *   created. An error of the comparison also carries `err.auditManifest`: the local file holding
 *   the server's file list, saved before the comparison. With `scan`, an error of the scan
 *   part (saving it, the fetch) carries `err.auditId`: the audit was saved under that id.
 */
export async function runAudit({
  git, config, ui, connect, signal, dataDir, now, scan,
}) {
  const env = config.env;
  const project = config.project;
  // FTP has no command execution: refuse before fetching or connecting.
  if (env.protocol !== 'sftp') {
    throw new IhadropError('audit-needs-sftp', { env: env.name, protocol: String(env.protocol).toUpperCase() });
  }

  const { oid, ref, target } = await resolveServerRef(git, env);
  const algo = await git.objectFormat();
  const scanInput = scan ? await prepareScan({
    git, config, dataDir, oid,
  }) : null;
  const store = { dataDir, project, env: env.name };

  let mode = null;
  const res = await runServerScript({
    env,
    project,
    ui,
    connect,
    signal,
    dataDir,
    result: {
      status: 'aborted', ref, target, cleanup: 'not-needed',
    },
    beforeConsent: scan ? async () => {
      mode = await chooseScanMode(ui);
      return mode === null ? { reason: 'user' } : null;
    } : undefined,
    argv: (root, scriptPath) => [
      env.php ?? 'php', scriptPath, `--root=${root}`, `--algo=${algo}`, ...skipArgs(config.auditExclude ?? []),
      ...(scan ? scanScriptArgs(mode, { manifest: true }) : []),
    ],
    handle: async ({
      manifest, scanRecords, transport, root, result,
    }) => {
      const audited = {
        ...result,
        ...await completeAudit({
          git, config, algo, manifest, ref, target, oid, store, now,
        }),
      };
      if (!scan) return audited;
      let scanned;
      try {
        scanned = await completeScan({
          records: scanRecords,
          ...scanInput,
          config,
          ref,
          target,
          mode,
          dataDir,
          now,
          sinceDays: scan.sinceDays,
          fetch: scan.fetch === true,
          ui,
          transport,
          root,
          signal,
          id: audited.auditId,
        });
      } catch (err) {
        // The audit is saved already: the caller can say so.
        const e = err !== null && typeof err === 'object' ? err : new Error(String(err));
        e.auditId = audited.auditId;
        throw e;
      }
      return {
        ...audited,
        scan: {
          ...scanned, mode, cleanup: result.cleanup, scriptPath: result.scriptPath, target, ref,
        },
      };
    },
  });
  if (scan && res.scan === undefined) return { ...res, scan: endedScan(res, mode) };
  return res;
}

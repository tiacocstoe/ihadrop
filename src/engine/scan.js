import fs from 'node:fs/promises';
import path from 'node:path';
import { IhadropError, isEnoent } from '../errors.js';
import {
  DIR_MODE, FILE_MODE, isSafeRelPath, writeSynced,
} from './backup.js';
import { classifyScan, isPhpPath } from './scan-classify.js';
import { connectOrAbort } from './execute.js';
import {
  fetchDir, loadLatestScan, readAccepted, saveScan,
} from './scan-store.js';
import { resolveServerRef, runServerScript } from './server-script.js';

/** Days the "recently changed" section looks back by default. */
export const DEFAULT_SINCE_DAYS = 14;
/** Larger flagged files are not fetched, only listed. */
export const FETCH_MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'ico', 'svg', 'webp', 'bmp']);

/** An image for the fetch rule; a PHP name (`x.php.jpg`) never is one. */
const isImage = (p) => {
  if (isPhpPath(p)) return false;
  const base = p.slice(p.lastIndexOf('/') + 1).toLowerCase();
  const dot = base.lastIndexOf('.');
  return dot >= 0 && IMAGE_EXT.has(base.slice(dot + 1));
};

/**
 * Asks the scan mode (after connecting, before the consent question).
 * @returns {Promise<'fast'|'deep'|null>} null = no answer, the run ends
 */
export async function chooseScanMode(ui) {
  const mode = await ui.chooseScanMode();
  return mode === 'fast' || mode === 'deep' ? mode : null;
}

/** Script flags of the scan part, after the audit's own arguments. */
export function scanScriptArgs(mode, { manifest }) {
  return ['--scan', ...(manifest ? [] : ['--no-manifest']), ...(mode === 'deep' ? ['--deep'] : [])];
}

/**
 * Which findings to fetch: not accepted, images only for php-in-image, no
 * symlinks (reading one would follow it, possibly out of the webroot), at
 * most FETCH_MAX_BYTES by the scan's size. The others that are not fetched
 * go to `skipped` with a reason.
 */
export function planFetch(findings, accepted = new Map()) {
  const files = [];
  const skipped = [];
  for (const f of findings) {
    if (f.hash !== null && accepted.get(f.path) === f.hash) continue;
    if (isImage(f.path) && !f.categories.includes('php-in-image')) continue;
    if (f.link) skipped.push({ path: f.path, reason: 'symlink' });
    else if (f.size !== null && f.size > FETCH_MAX_BYTES) skipped.push({ path: f.path, reason: 'too-large' });
    else files.push(f);
  }
  return { files, skipped };
}

/**
 * Why `rel` under `root` must not be read now, or null: every directory on
 * the way must still be a directory (not a link to elsewhere) and the entry a
 * regular file of at most FETCH_MAX_BYTES, checked with lstat right before
 * the read (the transports have no bounded read; the window between the
 * check and the read is named in the report's limits). `dirs` caches checked
 * directories.
 */
async function unreadable(transport, root, rel, dirs) {
  const parts = rel.split('/');
  for (let i = 1; i < parts.length; i += 1) {
    const d = path.posix.join(root, ...parts.slice(0, i));
    if (!dirs.has(d)) {
      const st = await transport.lstat(d);
      if (st === null) return 'gone';
      if (st.type !== 'dir') return 'not-a-file';
      dirs.add(d);
    }
  }
  const st = await transport.lstat(path.posix.join(root, rel));
  if (st === null) return 'gone';
  if (st.type !== 'file') return 'not-a-file';
  if (st.size > FETCH_MAX_BYTES) return 'too-large';
  return null;
}

/**
 * Writes the flagged files, read from the server (never from git), to
 * `<dir>/files/<relpath>` and the findings to `<dir>/findings.json`
 * (directories 0700, files 0600). Never follows a server symlink. A file
 * not fetched is listed in `skipped` with a reason: 'symlink', 'too-large',
 * 'unsafe-path', 'gone', 'not-a-file', 'unreadable', 'local-conflict'. A
 * dead connection is thrown. Ctrl+C stops it before the next file
 * (`interrupted: true` only when files were left).
 * @returns {Promise<{ dir: string, files: number, skipped: Array<{ path: string, reason: string }>,
 *   interrupted?: true }>}
 */
async function fetchFiles({
  dir, root, transport, plan, findings, signal,
}) {
  const skipped = [...plan.skipped];
  const skip = (p, reason) => skipped.push({ path: p, reason });
  const filesRoot = path.join(dir, 'files');
  for (const d of [dir, filesRoot]) {
    await fs.mkdir(d, { recursive: true, mode: DIR_MODE });
    await fs.chmod(d, DIR_MODE);
  }
  const dirs = new Set();
  let count = 0;
  let interrupted = false;
  for (const f of plan.files) {
    if (signal?.aborted) {
      interrupted = true;
      break;
    }
    const local = isSafeRelPath(f.path) ? path.join(filesRoot, ...f.path.split('/')) : null;
    const rel = local === null ? '' : path.relative(filesRoot, local);
    if (local === null || rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      skip(f.path, 'unsafe-path');
      continue;
    }
    let buf;
    try {
      const why = await unreadable(transport, root, f.path, dirs);
      if (why !== null) {
        skip(f.path, why);
        continue;
      }
      buf = await transport.read(path.posix.join(root, f.path));
    } catch (err) {
      if (err?.linkDown) throw err;
      skip(f.path, 'unreadable');
      continue;
    }
    // Changed between the lstat and the read.
    if (buf === null) {
      skip(f.path, 'gone');
      continue;
    }
    if (buf.length > FETCH_MAX_BYTES) {
      skip(f.path, 'too-large');
      continue;
    }
    try {
      await fs.mkdir(path.dirname(local), { recursive: true, mode: DIR_MODE });
      await writeSynced(fs, local, buf, 'wx');
      await fs.chmod(local, FILE_MODE);
      count += 1;
    } catch (err) {
      // A name taken locally (case-insensitive file system, a file where a directory goes).
      if (!['EEXIST', 'ENOTDIR', 'EISDIR'].includes(err?.code) && !isEnoent(err)) throw err;
      skip(f.path, 'local-conflict');
    }
  }
  if (findings !== null) {
    const list = path.join(dir, 'findings.json');
    await writeSynced(fs, list, `${JSON.stringify(findings, null, 2)}\n`, 'wx');
    await fs.chmod(list, FILE_MODE);
  }
  return { dir, files: count, skipped, ...(interrupted ? { interrupted: true } : {}) };
}

/** Most paths one `fetch <env> <path>...` takes. */
export const FETCH_PATHS_MAX = 50;
/** The record of path fetches in a scan's fetch directory, one JSON line per file. */
export const FETCHED_LOG = 'fetched.jsonl';

/**
 * A path as typed for `fetch <env> <path>`, relative to the webroot: a leading
 * `./` or the webroot itself (`/var/www/x/a.php`) is dropped. Null when it
 * is not a safe relative path.
 */
export function normalizeFetchPath(p, webroot) {
  if (typeof p !== 'string') return null;
  const root = `${path.posix.normalize(webroot).replace(/\/+$/, '')}/`;
  let s = p.startsWith(root) ? p.slice(root.length) : p;
  while (s.startsWith('./')) s = s.slice(2);
  return isSafeRelPath(s) ? s : null;
}

/**
 * `ihadrop fetch <env> <path>...`: downloads the named files (not
 * necessarily findings) into the fetch directory of the env's newest saved
 * scan, without scanning again. Nothing goes to the server: only lstat and
 * read, so the paths must exist as regular files there (same checks and
 * 5 MB limit as the fetch after a scan). Order: checks (SFTP only, at most
 * FETCH_PATHS_MAX safe paths, a saved scan), the question with every path
 * and its categories in that scan (null = not a finding), connect, fetch.
 * Each file's outcome is appended to `<dir>/fetched.jsonl`. A file already
 * there locally is kept (skipped as 'local-conflict').
 * @returns {Promise<{ status: 'done'|'aborted', reason?: 'user'|'signal', target: object, scanId: string,
 *   items: Array<{ path: string, categories: string[]|null }>,
 *   fetched?: { dir: string, files: number, skipped: Array<{ path: string, reason: string }>, interrupted?: true } }>}
 * @throws {IhadropError} scan-needs-sftp, fetch-too-many, fetch-path-invalid, fetch-needs-scan (all before
 *   connecting); connection errors
 */
export async function fetchPaths({
  config, ui, connect, signal, dataDir, now, paths,
}) {
  const env = config.env;
  if (env.protocol !== 'sftp') {
    throw new IhadropError('scan-needs-sftp', { env: env.name, protocol: String(env.protocol).toUpperCase() });
  }
  if (paths.length > FETCH_PATHS_MAX) throw new IhadropError('fetch-too-many', { max: FETCH_PATHS_MAX });
  const wanted = [];
  for (const p of paths) {
    const rel = normalizeFetchPath(p, env.webroot);
    if (rel === null) throw new IhadropError('fetch-path-invalid', { path: String(p) });
    if (!wanted.includes(rel)) wanted.push(rel);
  }
  const store = { dataDir, project: config.project, env: env.name };
  const latest = await loadLatestScan(store);
  if (latest === null) throw new IhadropError('fetch-needs-scan', { env: env.name });

  const byPath = new Map((Array.isArray(latest.data?.findings) ? latest.data.findings : [])
    .filter((f) => typeof f?.path === 'string').map((f) => [f.path, f]));
  const items = wanted.map((p) => ({
    path: p,
    categories: byPath.has(p) && Array.isArray(byPath.get(p).categories) ? byPath.get(p).categories.map(String) : null,
  }));
  const target = {
    username: env.username, host: env.host, port: env.port, webroot: env.webroot, env: env.name,
  };
  const result = {
    status: 'aborted', target, scanId: latest.id, items,
  };
  if (signal?.aborted) return { ...result, reason: 'signal' };
  const yes = await ui.confirmFetchPaths({ scanId: latest.id, items, target });
  if (signal?.aborted) return { ...result, reason: 'signal' };
  if (yes !== true) return { ...result, reason: 'user' };

  const transport = await connectOrAbort(connect, env, ui, signal);
  if (transport === null) return { ...result, reason: 'signal' };
  try {
    const root = path.posix.normalize(env.webroot).replace(/\/+$/, '') || '/';
    const dir = fetchDir({ ...store, id: latest.id });
    const fetched = await fetchFiles({
      dir, root, transport, plan: { files: items, skipped: [] }, findings: null, signal,
    });
    const skippedBy = new Map(fetched.skipped.map((s) => [s.path, s.reason]));
    const at = now().toISOString();
    const done = fetched.interrupted ? null : new Set(items.map((i) => i.path));
    const lines = items
      .filter((i) => skippedBy.has(i.path) || done?.has(i.path))
      .map((i) => `${JSON.stringify({
        at, path: i.path, result: skippedBy.get(i.path) ?? 'fetched', categories: i.categories,
      })}\n`);
    const logFile = path.join(dir, FETCHED_LOG);
    await fs.appendFile(logFile, lines.join(''), { mode: FILE_MODE });
    await fs.chmod(logFile, FILE_MODE);
    const out = { ...result, status: 'done', fetched };
    if (fetched.interrupted || signal?.aborted) out.reason = 'signal';
    return out;
  } finally {
    try {
      await transport.close();
    } catch {
      // a failing close must not mask the result or error
    }
  }
}

/**
 * The scan part after the script ran and was removed: classify, save (with
 * the audit's id under `audit --scan`), then, when `fetch` and there are
 * findings, hand the report to `ui.showScanReport?.()` (the CLI then must not
 * print it again), ask and fetch their content. The fetch directory is
 * created only after the scan was saved, and only on yes. Findings of which
 * none would be fetched (images without PHP, symlinks, too large): no report
 * hand-off, no question, `nothingToFetch: { skipped }`. Ctrl+C at or after
 * the question: `reason: 'signal'` (with `fetched.interrupted` when the
 * download had started).
 * @returns {Promise<{ status: 'done', reason?: 'signal', scanId: string, report: object, fetched?: object,
 *   nothingToFetch?: { skipped: Array<{ path: string, reason: string }> } }>}
 */
export async function completeScan({
  records, tree, accepted, config, ref, target, mode, dataDir, now, sinceDays, fetch, ui, transport, root, signal, id,
}) {
  const at = now();
  const report = classifyScan({
    records, tree, accepted, now: at, sinceDays,
  });
  const store = { dataDir, project: config.project, env: config.env.name };
  const saved = await saveScan({
    ...store, now: at, id, data: { ref, target, at: at.toISOString(), mode, sinceDays, ...report },
  });
  const out = { status: 'done', scanId: saved.id, report };
  if (!fetch || report.findings.length === 0) return out;
  if (signal?.aborted) return { ...out, reason: 'signal' };

  const plan = planFetch(report.findings, accepted);
  // Only images without PHP, symlinks or files over the limit: nothing to ask about.
  if (plan.files.length === 0) return { ...out, nothingToFetch: { skipped: plan.skipped } };
  const bytes = plan.files.reduce((s, f) => s + (f.size ?? 0), 0);
  await ui.showScanReport?.({
    status: 'done', mode, scanId: saved.id, report, target, ref,
  });
  const yes = await ui.confirmFetch({ count: plan.files.length, bytes });
  if (signal?.aborted) return { ...out, reason: 'signal' };
  if (yes !== true) return out;
  out.fetched = await fetchFiles({
    dir: fetchDir({ ...store, id: saved.id }), root, transport, plan, findings: report.findings, signal,
  });
  // Ctrl+C after the last file: the download is complete, the run still ends by signal.
  if (out.fetched.interrupted || signal?.aborted) out.reason = 'signal';
  return out;
}

/**
 * Loads what the scan part needs before anything happens on the server: the
 * accepted list (a corrupt one stops the run here) and the git tree.
 */
export async function prepareScan({
  git, config, dataDir, oid,
}) {
  const accepted = await readAccepted({ dataDir, project: config.project, env: config.env.name });
  const tree = await git.treeBlobs(oid, config.localRoot);
  return { accepted, tree };
}

/**
 * Security scan of the server (`ihadrop scan <env>`): the audit script with
 * `--scan --no-manifest` (`--deep` in deep mode), uploaded with consent, run
 * over SSH and always removed; the records are classified against
 * `origin/<branch>` and the accepted files, and saved. Returns data only.
 *
 * @param {{ git: object, config: object, ui: object, connect: Function, signal?: AbortSignal,
 *   dataDir: string, now: () => Date, sinceDays?: number, fetch?: boolean }} p
 * @returns {Promise<{ status: 'done'|'aborted'|'failed', reason?: string, mode: 'fast'|'deep'|null,
 *   scanId?: string, report?: { findings: object[], recent: object[], counts: object },
 *   fetched?: { dir: string, files: number, skipped: Array<{ path: string, reason: string }>, interrupted?: true },
 *   cleanup: 'ok'|'failed'|'not-needed',
 *   scriptPath?: string, target: object, ref: object }>}
 *   Other fields of an early end (exitCode, stderr, stdout, detail, staleAuditScripts) as in runAudit.
 *   `mode` is null when the run ended before it was chosen.
 * @throws {IhadropError} scan-needs-sftp for an ftp/ftps environment (nothing fetched or connected);
 *   accepted-unreadable before connecting; the errors of runAudit otherwise.
 */
export async function runScan({
  git, config, ui, connect, signal, dataDir, now, sinceDays = DEFAULT_SINCE_DAYS, fetch = false,
}) {
  const env = config.env;
  // FTP has no command execution: refuse before fetching or connecting.
  if (env.protocol !== 'sftp') {
    throw new IhadropError('scan-needs-sftp', { env: env.name, protocol: String(env.protocol).toUpperCase() });
  }
  const { oid, ref, target } = await resolveServerRef(git, env);
  const { accepted, tree } = await prepareScan({
    git, config, dataDir, oid,
  });
  const algo = await git.objectFormat();

  let mode = null;
  const res = await runServerScript({
    env,
    project: config.project,
    ui,
    connect,
    signal,
    dataDir,
    result: {
      status: 'aborted', ref, target, cleanup: 'not-needed',
    },
    beforeConsent: async () => {
      mode = await chooseScanMode(ui);
      return mode === null ? { reason: 'user' } : null;
    },
    argv: (root, scriptPath) => [
      env.php ?? 'php', scriptPath, `--root=${root}`, `--algo=${algo}`, ...scanScriptArgs(mode, { manifest: false }),
    ],
    handle: async ({
      scanRecords, transport, root, result,
    }) => ({
      ...result,
      ...await completeScan({
        records: scanRecords, tree, accepted, config, ref, target, mode, dataDir, now, sinceDays, fetch, ui, transport, root, signal,
      }),
    }),
  });
  return { ...res, mode };
}

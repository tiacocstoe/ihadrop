import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { IhadropError, isEnoent } from '../errors.js';

// Shared with the run logs (cli/runlog.js): same names, same private modes.
export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

// Directory fsync is not supported everywhere (some filesystems, network
// mounts); the file fsync before it is still mandatory.
const DIR_SYNC_UNSUPPORTED = new Set(['EISDIR', 'EPERM', 'EINVAL', 'ENOTSUP']);

const pad = (n, w = 2) => String(n).padStart(w, '0');

/** Writes `data` to `file` through a handle and fsyncs it before closing. */
export async function writeSynced(fsi, file, data, flags) {
  const handle = await fsi.open(file, flags, FILE_MODE);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Makes a directory's entries (a rename, a new file) durable. Skipped on win32. */
export async function syncDir(fsi, dir, platform) {
  if (platform === 'win32') return;
  let handle;
  try {
    handle = await fsi.open(dir, 'r');
    await handle.sync();
  } catch (err) {
    if (!DIR_SYNC_UNSUPPORTED.has(err?.code)) throw err;
  } finally {
    await handle?.close();
  }
}

/** Local-time id: YYYY-MM-DD_HHMMSS (run logs use the same ids). */
export function formatId(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    + `_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function projectDir(dataDir, project) {
  return path.join(dataDir, 'backups', project);
}

async function envDirs(dataDir, project) {
  let entries;
  try {
    entries = await fs.readdir(projectDir(dataDir, project), { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

async function exists(p) {
  try {
    await fs.stat(p);
    return true;
  } catch (err) {
    if (isEnoent(err)) return false;
    throw err;
  }
}

// Fields an item journal line may set on its manifest item (journal JSON is
// untrusted input like the manifest: nothing else is merged).
const ITEM_FIELDS = ['result', 'reason', 'backupFile', 'serverBefore', 'serverMode', 'error', 'verify'];

/**
 * Reads journal.jsonl of a backup dir: one JSON object per line. A last line
 * cut short by a crash (unparsable) is ignored; any other broken line makes
 * the backup corrupt. A missing journal is an empty one.
 */
async function readJournal(dir) {
  const file = path.join(dir, 'journal.jsonl');
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  const parts = text.split('\n');
  const entries = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i] === '') continue;
    let parsed;
    try {
      parsed = JSON.parse(parts[i]);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      if (i === parts.length - 1) break; // truncated by a crash: never confirmed
      throw new IhadropError('backup-manifest-corrupt', { path: file });
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new IhadropError('backup-manifest-corrupt', { path: file });
    }
    entries.push(parsed);
  }
  return entries;
}

/**
 * The manifest with its journal applied: per item the last line for its path
 * wins (known fields only), leftovers are collected, the last verify line
 * sets the verify summary and per-item verify results.
 */
function mergeJournal(manifest, journal) {
  const items = Array.isArray(manifest.items) ? manifest.items.map((i) => ({ ...i })) : [];
  const byPath = new Map();
  for (const item of items) if (item && typeof item.path === 'string') byPath.set(item.path, item);
  const leftovers = Array.isArray(manifest.leftovers) ? [...manifest.leftovers] : [];
  let verify = manifest.verify;
  // Temp files announced for an item that never got a final result: the run
  // died during that upload and may have left them on the server.
  const openTmp = new Map();
  for (const line of journal) {
    if (line.type === 'tmp' && typeof line.path === 'string' && isTmpPath(line.tmp)) {
      openTmp.set(line.path, line.tmp);
    } else if (line.type === 'item' && typeof line.path === 'string' && byPath.has(line.path)) {
      if (line.result !== 'pending') openTmp.delete(line.path);
      const item = byPath.get(line.path);
      for (const key of ITEM_FIELDS) if (Object.hasOwn(line, key)) item[key] = line[key];
      if (Array.isArray(line.leftovers)) {
        for (const p of line.leftovers) if (typeof p === 'string' && !leftovers.includes(p)) leftovers.push(p);
      }
    } else if (line.type === 'verify') {
      verify = {
        ok: line.ok === true,
        failed: Number.isInteger(line.failed) ? line.failed : 0,
        ...(line.interrupted !== undefined ? { interrupted: line.interrupted } : {}),
      };
      for (const r of Array.isArray(line.results) ? line.results : []) {
        if (r && typeof r.path === 'string' && byPath.has(r.path)) byPath.get(r.path).verify = r.ok === true ? 'ok' : r.code;
      }
    }
  }
  return {
    ...manifest,
    items,
    ...(leftovers.length > 0 ? { leftovers } : {}),
    ...(verify !== undefined ? { verify } : {}),
    ...(openTmp.size > 0 ? { staleTmp: [...openTmp.values()] } : {}),
  };
}

/** An absolute, normalized remote path of a temp file made by apply (journal data is untrusted). */
function isTmpPath(p) {
  return typeof p === 'string' && path.posix.isAbsolute(p) && path.posix.normalize(p) === p
    && /\.ihadrop-tmp-[0-9a-f]{16}$/.test(p);
}

/**
 * Temp files that interrupted runs of this environment may have left on the
 * server, from their journals: `[{ id, path }]`. Unreadable backups are skipped.
 */
export async function findStaleTmp({ dataDir, project, env }) {
  if (!SAFE_NAME.test(project) || !SAFE_NAME.test(env)) return [];
  const envDir = path.join(projectDir(dataDir, project), env);
  let ids;
  try {
    ids = await fs.readdir(envDir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  const out = [];
  for (const entry of ids.filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    let manifest;
    try {
      manifest = await readMerged(path.join(envDir, entry.name));
    } catch {
      continue;
    }
    for (const p of manifest?.staleTmp ?? []) out.push({ id: entry.name, path: p });
  }
  return out;
}

/**
 * State of one backup dir for `prune`: the merged manifest's status, whether
 * its journal shows temp files maybe left on the server, and whether it could
 * be read at all (a missing or corrupt manifest is unreadable).
 * @returns {Promise<{status: string|null, staleTmp: boolean, readable: boolean}>}
 */
export async function readBackupState(dir) {
  let manifest;
  try {
    manifest = await readMerged(dir);
  } catch {
    manifest = null;
  }
  if (manifest === null) return { status: null, staleTmp: false, readable: false };
  return {
    status: typeof manifest.status === 'string' ? manifest.status : null,
    staleTmp: (manifest.staleTmp ?? []).length > 0,
    readable: true,
  };
}

/** Manifest merged with its journal; null when there is no manifest. */
async function readMerged(dir) {
  const manifest = await readManifest(dir);
  if (manifest === null) return null;
  return mergeJournal(manifest, await readJournal(dir));
}

async function readManifest(dir) {
  const file = path.join(dir, 'manifest.json');
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    if (err instanceof SyntaxError) throw new IhadropError('backup-manifest-corrupt', { path: file });
    throw err;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new IhadropError('backup-manifest-corrupt', { path: file });
  }
  return parsed;
}

/**
 * True for a relative, forward-slash path with no empty, `.` or `..` segments
 * and no backslash, colon or NUL. Shared by saveOriginal and rollback so a
 * tampered manifest path is judged by the same rules as a saved one.
 */
export function isSafeRelPath(relPath) {
  if (typeof relPath !== 'string') return false;
  const parts = relPath.split('/');
  return !(
    relPath.startsWith('/')
    || path.win32.isAbsolute(relPath)
    || parts.some((p) => p === '' || p === '..' || p === '.' || /[\\:\0]/.test(p))
  );
}

/**
 * Creates a new backup directory for one deploy/rollback run. Everything it
 * writes is fsynced (file, then its directory), so a power loss on this
 * machine cannot leave an empty or truncated manifest or backup copy.
 * `fsImpl` and `platform` exist for tests only.
 * @returns {Promise<{id: string, env: string, dir: string,
 *   saveOriginal: (relPath: string, buf: Buffer) => Promise<string>,
 *   writeManifest: (manifest: object) => Promise<void>,
 *   appendJournal: (entry: object) => Promise<void>,
 *   appendLog: (entry: object) => Promise<void>}>}
 */
export async function createBackup({ dataDir, project, env, now, fsImpl = fs, platform = process.platform }) {
  const fsi = fsImpl;
  if (!SAFE_NAME.test(project) || !SAFE_NAME.test(env)) {
    throw new IhadropError('backup-path-invalid', { path: `${project}/${env}` });
  }
  const pdir = projectDir(dataDir, project);
  const envDir = path.join(pdir, env);
  // Newly created directories of the chain are made durable in their parents.
  const createdTop = await fsi.mkdir(envDir, { recursive: true, mode: DIR_MODE });
  if (createdTop !== undefined) {
    for (let d = path.dirname(envDir); ; d = path.dirname(d)) {
      await syncDir(fsi, d, platform);
      if (d === path.dirname(createdTop) || path.dirname(d) === d) break;
    }
  }

  const base = formatId(now);
  const known = await envDirs(dataDir, project);
  let id;
  let dir;
  for (let n = 1; ; n += 1) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    let taken = false;
    for (const e of known) {
      if (await exists(path.join(pdir, e, candidate))) {
        taken = true;
        break;
      }
    }
    if (taken) continue;
    try {
      // non-recursive mkdir is atomic: EEXIST means a concurrent run took it
      await fsi.mkdir(path.join(envDir, candidate), { mode: DIR_MODE });
    } catch (err) {
      if (err?.code === 'EEXIST') continue;
      throw err;
    }
    id = candidate;
    dir = path.join(envDir, candidate);
    break;
  }
  await syncDir(fsi, envDir, platform);

  async function saveOriginal(relPath, buf) {
    if (!isSafeRelPath(relPath)) {
      throw new IhadropError('backup-path-invalid', { path: String(relPath) });
    }
    const parts = relPath.split('/');
    const root = path.join(dir, 'originals');
    const file = path.join(root, ...parts);
    const rel = path.relative(root, file);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new IhadropError('backup-path-invalid', { path: String(relPath) });
    }
    const created = await fsi.mkdir(path.dirname(file), { recursive: true, mode: DIR_MODE });
    await writeSynced(fsi, file, buf, 'w');
    await fsi.chmod(file, FILE_MODE);
    // Durable before the first server mutation: the file's directory, and for
    // newly created directories also each parent up to the first one created.
    const stop = created === undefined ? path.dirname(file) : path.dirname(created);
    for (let d = path.dirname(file); ; d = path.dirname(d)) {
      await syncDir(fsi, d, platform);
      if (d === stop || path.dirname(d) === d) break;
    }
    return `originals/${parts.join('/')}`;
  }

  async function writeManifest(manifest) {
    const final = path.join(dir, 'manifest.json');
    const tmp = path.join(dir, `.manifest.json.tmp-${crypto.randomBytes(4).toString('hex')}`);
    try {
      await writeSynced(fsi, tmp, JSON.stringify(manifest, null, 2) + '\n', 'w');
      await fsi.rename(tmp, final);
    } catch (err) {
      await fsi.rm(tmp, { force: true });
      throw err;
    }
    await syncDir(fsi, dir, platform);
  }

  // One fsynced line per call: the per-action record of a run (cheap, unlike
  // rewriting the whole manifest). loadBackup merges it over the manifest.
  let journalSynced = false;
  async function appendJournal(entry) {
    const file = path.join(dir, 'journal.jsonl');
    const handle = await fsi.open(file, 'a', FILE_MODE);
    try {
      await handle.writeFile(JSON.stringify(entry) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (!journalSynced) {
      await syncDir(fsi, dir, platform); // the new file's directory entry
      journalSynced = true;
    }
  }

  async function appendLog(entry) {
    const file = path.join(pdir, 'deploys.jsonl');
    const handle = await fsi.open(file, 'a', FILE_MODE);
    try {
      await handle.writeFile(JSON.stringify(entry) + '\n');
      try {
        await handle.sync();
      } catch {
        // best effort: the line is written, only its durability is unconfirmed
      }
    } finally {
      await handle.close();
    }
  }

  return { id, env, dir, saveOriginal, writeManifest, appendJournal, appendLog };
}

/**
 * @param {{dataDir: string, project: string, ref: string}} p ref: `id` or `env/id`
 * @returns {Promise<{id: string, env: string, dir: string, manifest: object}>}
 */
export async function loadBackup({ dataDir, project, ref }) {
  const notFound = () => new IhadropError('backup-not-found', { ref });
  const parts = typeof ref === 'string' ? ref.split('/') : [];
  if (parts.length < 1 || parts.length > 2 || !parts.every((p) => SAFE_NAME.test(p))) {
    throw notFound();
  }
  if (!SAFE_NAME.test(project)) throw notFound();
  const id = parts[parts.length - 1];
  const pdir = projectDir(dataDir, project);

  let envs;
  if (parts.length === 2) {
    envs = [parts[0]];
  } else {
    envs = [];
    for (const e of await envDirs(dataDir, project)) {
      if (await exists(path.join(pdir, e, id))) envs.push(e);
    }
  }
  if (envs.length > 1) throw new IhadropError('backup-ambiguous', { ref, envs });

  if (envs.length === 1) {
    const dir = path.join(pdir, envs[0], id);
    const manifest = await readMerged(dir);
    if (manifest) return { id, env: envs[0], dir, manifest };
  }
  throw notFound();
}

/**
 * Entries of the project's deploys.jsonl, oldest first. The log is advisory:
 * a missing file is an empty log and unparsable lines are left out.
 * @returns {Promise<object[]>}
 */
export async function readDeployLog({ dataDir, project }) {
  if (!SAFE_NAME.test(project)) return [];
  let text;
  try {
    text = await fs.readFile(path.join(projectDir(dataDir, project), 'deploys.jsonl'), 'utf8');
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  const entries = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) entries.push(parsed);
    } catch {
      // a line cut short by a crash
    }
  }
  return entries;
}

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Head commit of the last deployment to `env` that this machine's log knows
 * as done and not rolled back since; null when there is none.
 * @param {object[]} entries readDeployLog result
 * @param {string} env
 * @returns {string|null}
 */
export function lastDeployedHead(entries, env) {
  const done = []; // deploys still in effect, oldest first
  for (const e of entries) {
    if (e.env !== env || e.status !== 'done') continue;
    if (e.kind === 'deploy' && typeof e.range?.head === 'string' && OID.test(e.range.head)) {
      done.push({ id: e.id, head: e.range.head });
    } else if (e.kind === 'rollback') {
      const i = done.findLastIndex((d) => d.id === e.of);
      if (i !== -1) done.splice(i, 1);
    }
  }
  return done.length > 0 ? done[done.length - 1].head : null;
}

/**
 * @returns {Promise<Array<{id: string, env: string, kind: string, startedAt: string, status: string}>>}
 */
export async function listBackups({ dataDir, project }) {
  const pdir = projectDir(dataDir, project);
  const out = [];
  for (const env of await envDirs(dataDir, project)) {
    let ids;
    try {
      ids = await fs.readdir(path.join(pdir, env), { withFileTypes: true });
    } catch (err) {
      if (isEnoent(err)) continue;
      throw err;
    }
    for (const entry of ids) {
      if (!entry.isDirectory()) continue;
      let manifest;
      try {
        manifest = await readMerged(path.join(pdir, env, entry.name));
      } catch {
        continue; // unreadable or corrupt manifest: skip
      }
      if (!manifest) continue;
      out.push({
        id: entry.name,
        env,
        kind: manifest.kind,
        startedAt: manifest.startedAt,
        status: manifest.status,
      });
    }
  }
  const key = (x) => x.startedAt ?? '';
  out.sort((a, b) => (key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0) || b.id.localeCompare(a.id));
  return out;
}

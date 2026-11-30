import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { IhadropError, isEnoent } from '../errors.js';
import {
  SAFE_NAME, DIR_MODE, formatId, writeSynced, syncDir,
} from './backup.js';

const PENDING_DIR = 'pending';
const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

export function checkNames(project, env) {
  if (!SAFE_NAME.test(project) || (env !== undefined && !SAFE_NAME.test(env))) {
    throw new IhadropError('audit-path-invalid', { path: env === undefined ? String(project) : `${project}/${env}` });
  }
}

/** Creates `dir` (and parents) privately and makes new entries durable. */
export async function ensureDir(dir, root) {
  const created = await fs.mkdir(dir, { recursive: true, mode: DIR_MODE });
  if (created !== undefined) {
    for (let d = path.dirname(dir); ; d = path.dirname(d)) {
      await syncDir(fs, d, process.platform);
      if (d === path.dirname(created) || d === root || path.dirname(d) === d) break;
    }
  }
}

/** Audit file extensions, preferred first (new audits are gzipped). */
export const AUDIT_EXTENSIONS = ['.json.gz', '.json'];

/** The audit id of a file name, or null when it is not an audit file. */
export function auditIdOf(fileName) {
  for (const ext of AUDIT_EXTENSIONS) {
    if (fileName.endsWith(ext) && fileName.length > ext.length) return fileName.slice(0, -ext.length);
  }
  return null;
}

const encode = (data) => gzip(JSON.stringify(data, null, 2) + '\n');

/** Parses an audit file, `.json` or `.json.gz` by extension. */
export async function readAuditFile(file) {
  const buf = await fs.readFile(file);
  return JSON.parse((file.endsWith('.gz') ? await gunzip(buf) : buf).toString('utf8'));
}

/**
 * Saves one audit result as `<dataDir>/audits/<project>/<env>/<id>.json.gz`
 * (exclusive create, `-2`, `-3` suffix within the same second; an id taken
 * by an old `<id>.json` counts as taken).
 * @param {{dataDir: string, project: string, env: string, now: Date, data: object}} p
 * @returns {Promise<{id: string, file: string}>}
 */
export async function saveAudit({ dataDir, project, env, now, data }) {
  return saveGzipped({ dataDir, kind: 'audits', project, env, now, data });
}

/**
 * Shared writer of audits and scans: `<dataDir>/<kind>/<project>/<env>/<id>.json.gz`.
 * `id` (optional) replaces the id made from `now` (same exclusive claim, so a
 * taken id still gets a `-2`, `-3` suffix).
 * @param {{dataDir: string, kind: string, project: string, env: string, now: Date, data: object, id?: string}} p
 * @returns {Promise<{id: string, file: string}>}
 */
export async function saveGzipped({ dataDir, kind, project, env, now, data, id: given }) {
  checkNames(project, env);
  if (given !== undefined && !SAFE_NAME.test(given)) throw new IhadropError('audit-path-invalid', { path: given });
  const dir = path.join(dataDir, kind, project, env);
  await ensureDir(dir, dataDir);
  const base = given ?? formatId(now);
  const body = await encode(data);
  // Written complete to a temp file first, so a crash never leaves a partial
  // `<id>.json.gz` behind (prune would read it as an unreadable audit).
  const tmp = path.join(dir, `${base}.json.gz.tmp-${crypto.randomBytes(4).toString('hex')}`);
  try {
    await writeSynced(fs, tmp, body, 'wx');
    for (let n = 1; ; n += 1) {
      const id = n === 1 ? base : `${base}-${n}`;
      try {
        await fs.access(path.join(dir, `${id}.json`));
        continue;
      } catch (err) {
        if (!isEnoent(err)) throw err;
      }
      const file = path.join(dir, `${id}.json.gz`);
      if (!await claimName(tmp, file)) continue;
      await syncDir(fs, dir, process.platform);
      return { id, file };
    }
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

/**
 * Gives the finished temp file its final name without overwriting: a hard
 * link fails with EEXIST when the name is taken (false). Where links are not
 * supported, an existence check and a rename stand in.
 */
async function claimName(tmp, file) {
  try {
    await fs.link(tmp, file);
    return true;
  } catch (err) {
    if (err?.code === 'EEXIST') return false;
    if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(err?.code)) throw err;
  }
  try {
    await fs.access(file);
    return false;
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  await fs.rename(tmp, file);
  return true;
}

/**
 * Replaces a saved audit (from saveAudit) atomically: a temporary file
 * beside it, fsynced, then renamed over it.
 * @param {{file: string, data: object}} p
 */
export async function replaceAudit({ file, data }) {
  const tmp = `${file}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  try {
    await writeSynced(fs, tmp, await encode(data), 'w');
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
  await syncDir(fs, path.dirname(file), process.platform);
}

/**
 * Saved audits of a project, newest first (unreadable files are skipped).
 * @returns {Promise<Array<{env: string, id: string, ref: *, counts: *}>>}
 */
export async function listAudits({ dataDir, project }) {
  checkNames(project);
  const pdir = path.join(dataDir, 'audits', project);
  let envs;
  try {
    envs = await fs.readdir(pdir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  const out = [];
  for (const e of envs) {
    if (!e.isDirectory() || !SAFE_NAME.test(e.name)) continue;
    const files = new Map(); // id -> file name, `.json.gz` wins over `.json`
    for (const f of await fs.readdir(path.join(pdir, e.name))) {
      const id = auditIdOf(f);
      if (id === null) continue;
      if (!files.has(id) || f.endsWith('.gz')) files.set(id, f);
    }
    for (const [id, f] of files) {
      try {
        const parsed = await readAuditFile(path.join(pdir, e.name, f));
        out.push({ env: e.name, id, ref: parsed?.ref, counts: parsed?.report?.counts });
      } catch {
        // unreadable or corrupt: skip
      }
    }
  }
  const cmp = (a, b) => a.id.localeCompare(b.id, 'en', { numeric: true });
  out.sort((a, b) => cmp(b, a) || b.env.localeCompare(a.env));
  return out;
}

// One file per pending script (named by the hash of its remote path), so
// concurrent runs never read-modify-write a shared file.
function pendingLoc(dataDir, project, env, remote) {
  checkNames(project, env);
  const dir = path.join(dataDir, 'audits', project, env, PENDING_DIR);
  const file = remote === undefined
    ? undefined
    : path.join(dir, `${crypto.createHash('sha1').update(remote).digest('hex')}.json`);
  return { dir, file };
}

/** Records a remote script path before it is uploaded (fsynced). */
export async function recordPendingScript({ dataDir, project, env, path: remote }) {
  const { dir, file } = pendingLoc(dataDir, project, env, remote);
  await ensureDir(dir, dataDir);
  try {
    await writeSynced(fs, file, JSON.stringify({ path: remote }) + '\n', 'wx');
  } catch (err) {
    if (err?.code === 'EEXIST') return; // already recorded
    throw err;
  }
  await syncDir(fs, dir, process.platform);
}

/** Forgets a remote script path after its removal was verified. */
export async function clearPendingScript({ dataDir, project, env, path: remote }) {
  const { dir, file } = pendingLoc(dataDir, project, env, remote);
  try {
    await fs.unlink(file);
  } catch (err) {
    if (isEnoent(err)) return;
    throw err;
  }
  await syncDir(fs, dir, process.platform);
}

/**
 * Remote script paths whose removal was never confirmed. An unreadable record
 * throws `audit-pending-invalid`: it is never silently dropped.
 * @returns {Promise<string[]>}
 */
export async function pendingScripts({ dataDir, project, env }) {
  const { dir } = pendingLoc(dataDir, project, env);
  let names;
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  const out = [];
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    const file = path.join(dir, name);
    let parsed;
    try {
      parsed = JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
    }
    if (typeof parsed?.path !== 'string') throw new IhadropError('audit-pending-invalid', { file });
    out.push(parsed.path);
  }
  return out;
}

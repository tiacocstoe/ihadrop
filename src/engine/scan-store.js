import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { IhadropError, isEnoent } from '../errors.js';
import {
  SAFE_NAME, writeSynced, syncDir,
} from './backup.js';
import {
  checkNames, ensureDir, saveGzipped, readAuditFile,
} from './audit-store.js';

// Scans live beside audits: `<dataDir>/scans/<project>/<env>/<id>.json.gz`,
// the accepted list in `accepted.json` and the content fetched for review in
// the directory `<id>/` (files/ and findings.json) of the same env directory.

const EXT = '.json.gz';
export const ACCEPTED_FILE = 'accepted.json';

/** The scan id of a file name (`<id>.json.gz` only), or null. */
export function scanIdOf(fileName) {
  if (!fileName.endsWith(EXT) || fileName.length <= EXT.length) return null;
  const id = fileName.slice(0, -EXT.length);
  return SAFE_NAME.test(id) ? id : null;
}

const cmpId = (a, b) => a.localeCompare(b, 'en', { numeric: true });

const envDir = (dataDir, project, env) => {
  checkNames(project, env);
  return path.join(dataDir, 'scans', project, env);
};

/**
 * Saves one scan result as `<dataDir>/scans/<project>/<env>/<id>.json.gz`
 * (exclusive create like audits). `id` given: the id of the audit saved by
 * `audit --scan`, so both carry the same id.
 * @param {{dataDir: string, project: string, env: string, now: Date, data: object, id?: string}} p
 * @returns {Promise<{id: string, file: string}>}
 */
export async function saveScan({
  dataDir, project, env, now, data, id,
}) {
  return saveGzipped({
    dataDir, kind: 'scans', project, env, now, data, id,
  });
}

/** Scan ids of one env directory, newest first; [] when it does not exist. */
async function scanFiles(dir) {
  let names;
  try {
    names = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err) || err?.code === 'ENOTDIR') return [];
    throw err;
  }
  return names
    .filter((e) => e.isFile())
    .map((e) => ({ id: scanIdOf(e.name), file: path.join(dir, e.name) }))
    .filter((e) => e.id !== null)
    .sort((a, b) => cmpId(b.id, a.id));
}

/**
 * The newest readable scan of an env, or null.
 * @returns {Promise<{id: string, data: object}|null>}
 */
export async function loadLatestScan({ dataDir, project, env }) {
  for (const { id, file } of await scanFiles(envDir(dataDir, project, env))) {
    try {
      return { id, data: await readAuditFile(file) };
    } catch {
      // unreadable or corrupt: try the next older one
    }
  }
  return null;
}

/**
 * Saved scans of a project, newest first (unreadable files are skipped).
 * `findings` is the number of findings (null when the file has no list), `mode` as saved.
 * @returns {Promise<Array<{env: string, id: string, counts: *, findings: number|null, mode: *}>>}
 */
export async function listScans({ dataDir, project }) {
  checkNames(project);
  const pdir = path.join(dataDir, 'scans', project);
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
    for (const { id, file } of await scanFiles(path.join(pdir, e.name))) {
      try {
        const data = await readAuditFile(file);
        out.push({
          env: e.name, id, counts: data?.counts, findings: Array.isArray(data?.findings) ? data.findings.length : null, mode: data?.mode,
        });
      } catch {
        // unreadable or corrupt: skip
      }
    }
  }
  out.sort((a, b) => cmpId(b.id, a.id) || b.env.localeCompare(a.env));
  return out;
}

/** The directory of the content fetched for one scan (holds `files/` and `findings.json`). */
export function fetchDir({
  dataDir, project, env, id,
}) {
  if (!SAFE_NAME.test(id)) throw new IhadropError('audit-path-invalid', { path: id });
  return path.join(envDir(dataDir, project, env), id);
}

/**
 * Accepted files of an env as path -> hash. Missing file: empty. A corrupt
 * file throws (it is never read as "nothing accepted", which would report
 * accepted files again without the user knowing the list is damaged).
 * @returns {Promise<Map<string, string>>}
 */
export async function readAccepted({ dataDir, project, env }) {
  const out = new Map();
  for (const e of await readAcceptedEntries({ dataDir, project, env })) out.set(e.path, e.hash);
  return out;
}

/**
 * The accepted list of an env as stored (entries with a string path and
 * hash; other fields kept). Missing file: []. A corrupt file throws
 * accepted-unreadable.
 * @returns {Promise<Array<{path: string, hash: string, acceptedAt?: string, note?: string}>>}
 */
export async function readAcceptedEntries({ dataDir, project, env }) {
  const file = path.join(envDir(dataDir, project, env), ACCEPTED_FILE);
  let list;
  try {
    list = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (isEnoent(err)) return [];
    throw new IhadropError('accepted-unreadable', { path: file, detail: String(err?.message ?? err) });
  }
  if (!Array.isArray(list)) throw new IhadropError('accepted-unreadable', { path: file, detail: 'not a list' });
  return list.filter((e) => typeof e?.path === 'string' && typeof e?.hash === 'string');
}

/**
 * Replaces the accepted list of an env (temp file, fsync, rename; mode 0600).
 * @param {{dataDir: string, project: string, env: string,
 *   entries: Array<{path: string, hash: string, acceptedAt: string, note?: string}>}} p
 */
export async function writeAccepted({
  dataDir, project, env, entries,
}) {
  const dir = envDir(dataDir, project, env);
  await ensureDir(dir, dataDir);
  const file = path.join(dir, ACCEPTED_FILE);
  const tmp = `${file}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  try {
    await writeSynced(fs, tmp, `${JSON.stringify(entries, null, 2)}\n`, 'wx');
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
  await syncDir(fs, dir, process.platform);
}

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { isEnoent } from '../errors.js';
import {
  SAFE_NAME, readBackupState, writeSynced, syncDir,
} from './backup.js';
import { auditIdOf, readAuditFile } from './audit-store.js';
import { scanIdOf, ACCEPTED_FILE } from './scan-store.js';

// Local data retention (`ihadrop prune`): scan what lies in dataDir, plan
// what may go (pure), then execute. Returns data, never prints.
//
// Never touched, even with `everything`: audits/<project>/<env>/pending/
// (records of scripts left on servers) and backups/<project>/deploys.jsonl
// (the gap warning), and scans/<project>/<env>/accepted.json (the accepted
// files list). None is ever scanned, and execute refuses any path
// outside the exact layouts below.

const gzip = promisify(zlib.gzip);
const DAY = 86_400_000;
const HOUR = 3_600_000;
const KEEP_BACKUPS = 5;
const LOG_DAYS = 90;
const COMPRESS_GAIN = 0.85; // estimated share of an audit's size saved by gzip
const FINISHED = new Set(['done', 'failed', 'aborted', 'nothing']);
const ID_DATE = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})(?:-\d+)?$/;
// Temp files of saveAudit/replaceAudit (`<file>.tmp-<hex>`; older code `<file>.tmp`).
const AUDIT_TMP = /\.json(?:\.gz)?\.tmp(?:-[0-9a-f]+)?$/;
// Temp files of saveScan (`<id>.json.gz.tmp-<hex>`).
const SCAN_TMP = /\.json\.gz\.tmp-[0-9a-f]+$/;
const KINDS = ['audits', 'backups', 'logs', 'scans'];

/** The local date of an id `YYYY-MM-DD_HHMMSS[-N]`, or null. */
function dateOfId(id) {
  const m = ID_DATE.exec(id);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const date = new Date(y, mo - 1, d, h, mi, s);
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d
    || date.getHours() !== h || date.getMinutes() !== mi || date.getSeconds() !== s) return null;
  return date;
}

const cmpId = (a, b) => a.id.localeCompare(b.id, 'en', { numeric: true });

/** Entries of a directory; a missing directory (or a file in its place) is empty. */
async function entries(fsi, dir) {
  try {
    return await fsi.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err) || err?.code === 'ENOTDIR') return [];
    throw err;
  }
}

/** SAFE_NAME subdirectories of `dir`, sorted (symlinks are not followed). */
async function safeDirs(fsi, dir) {
  return (await entries(fsi, dir))
    .filter((e) => e.isDirectory() && SAFE_NAME.test(e.name))
    .map((e) => e.name)
    .sort();
}

/** lstat of an entry, or null when it vanished since readdir. */
async function lstatOrNull(fsi, p) {
  try {
    return await fsi.lstat(p);
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

/** Bytes of the regular files under `p` (symlinks are not followed). */
async function treeBytes(p, fsi = fs) {
  const st = await lstatOrNull(fsi, p);
  if (st === null) return 0;
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;
  const sizes = await Promise.all((await entries(fsi, p)).map((e) => treeBytes(path.join(p, e.name), fsi)));
  return sizes.reduce((s, n) => s + n, 0);
}

/** True when the audit file holds a report (a complete audit); null when it vanished. */
async function auditHasReport(file) {
  try {
    const parsed = await readAuditFile(file);
    return parsed !== null && typeof parsed === 'object' && parsed.report !== undefined && parsed.report !== null;
  } catch (err) {
    if (isEnoent(err)) return null;
    return false; // unreadable: counts as an audit without report
  }
}

/** True when the audit file parses (gunzip + JSON). */
async function auditReadable(file) {
  try {
    await readAuditFile(file);
    return true;
  } catch {
    return false;
  }
}

async function scanAudits(fsi, dataDir, project, inv) {
  const pdir = path.join(dataDir, 'audits', project);
  for (const env of await safeDirs(fsi, pdir)) {
    const dir = path.join(pdir, env);
    const byId = new Map(); // id -> { gz?: name, json?: name }
    for (const e of await entries(fsi, dir)) {
      if (!e.isFile()) continue; // pending/ and anything else that is not a file
      const file = path.join(dir, e.name);
      if (AUDIT_TMP.test(e.name)) {
        const st = await lstatOrNull(fsi, file);
        if (st === null) continue;
        inv.leftovers.push({
          kind: 'audit-tmp', project, env, id: e.name, path: file, bytes: st.size, date: st.mtime,
        });
        continue;
      }
      const id = auditIdOf(e.name);
      if (id === null || !SAFE_NAME.test(id)) continue;
      const slot = byId.get(id) ?? {};
      slot[e.name.endsWith('.gz') ? 'gz' : 'json'] = e.name;
      byId.set(id, slot);
    }
    for (const [id, slot] of byId) {
      const name = slot.gz ?? slot.json;
      const file = path.join(dir, name);
      const date = dateOfId(id);
      const st = await lstatOrNull(fsi, file);
      if (st === null) continue;
      const hasReport = await auditHasReport(file);
      if (hasReport === null) continue;
      inv.audits.push({
        kind: 'audit', project, env, id, path: file, bytes: st.size, date, compressed: name === slot.gz, hasReport,
      });
      if (slot.gz && slot.json && await auditReadable(path.join(dir, slot.gz))) {
        // A crash between writing `.json.gz` and removing `.json`: the `.json`
        // is safe to delete because the `.json.gz` is renamed into place
        // complete before any `.json` is removed, so it holds the full audit.
        // Only when the `.json.gz` was read successfully: otherwise the
        // `.json` may be the only intact copy.
        const dup = path.join(dir, slot.json);
        const dst = await lstatOrNull(fsi, dup);
        if (dst === null) continue;
        inv.leftovers.push({
          kind: 'audit-duplicate', project, env, id, path: dup, bytes: dst.size, date,
        });
      }
    }
  }
}

// A scan is `scans/<project>/<env>/<id>.json.gz`; the content fetched for it
// (`<id>/files`, `<id>/findings.json`) goes with it. `accepted.json` is not a
// scan (not `.json.gz`) and is never listed.
async function scanScans(fsi, dataDir, project, inv) {
  const pdir = path.join(dataDir, 'scans', project);
  for (const env of await safeDirs(fsi, pdir)) {
    const dir = path.join(pdir, env);
    const list = await entries(fsi, dir);
    const names = new Set(list.map((e) => e.name));
    for (const e of list) {
      if (e.isDirectory() && SAFE_NAME.test(e.name) && e.name !== ACCEPTED_FILE && !names.has(`${e.name}.json.gz`)) {
        // fetched content whose scan file is gone: the scan is saved before
        // any download, so the scan file was removed outside ihadrop
        const fdir = path.join(dir, e.name);
        const fst = await lstatOrNull(fsi, fdir);
        if (fst === null) continue;
        inv.leftovers.push({
          kind: 'scan-fetch-orphan', project, env, id: e.name, path: fdir, bytes: await treeBytes(fdir, fsi), date: fst.mtime,
        });
        continue;
      }
      if (e.isFile() && SCAN_TMP.test(e.name)) {
        const tst = await lstatOrNull(fsi, path.join(dir, e.name));
        if (tst === null) continue;
        inv.leftovers.push({
          kind: 'scan-tmp', project, env, id: e.name, path: path.join(dir, e.name), bytes: tst.size, date: tst.mtime,
        });
        continue;
      }
      const id = e.isFile() ? scanIdOf(e.name) : null;
      if (id === null) continue;
      const file = path.join(dir, e.name);
      const st = await lstatOrNull(fsi, file);
      if (st === null) continue;
      const fdir = path.join(dir, id);
      const fst = await lstatOrNull(fsi, fdir);
      const hasFetch = fst !== null && fst.isDirectory();
      inv.scans.push({
        kind: 'scan',
        project,
        env,
        id,
        path: file,
        bytes: st.size + (hasFetch ? await treeBytes(fdir, fsi) : 0),
        date: dateOfId(id),
        fetchDir: hasFetch ? fdir : null,
      });
    }
  }
}

async function scanBackups(fsi, dataDir, project, inv) {
  const pdir = path.join(dataDir, 'backups', project);
  for (const env of await safeDirs(fsi, pdir)) { // deploys.jsonl is a file: never listed
    const edir = path.join(pdir, env);
    for (const id of await safeDirs(fsi, edir)) {
      const dir = path.join(edir, id);
      if (await lstatOrNull(fsi, dir) === null) continue;
      const state = await readBackupState(dir);
      inv.backups.push({
        kind: 'backup', project, env, id, path: dir, bytes: await treeBytes(dir, fsi), date: dateOfId(id), ...state,
      });
    }
  }
}

async function scanLogs(fsi, dataDir, project, inv) {
  const dir = path.join(dataDir, 'logs', project);
  for (const e of await entries(fsi, dir)) {
    if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
    const id = e.name.slice(0, -'.jsonl'.length);
    if (!SAFE_NAME.test(id)) continue;
    const file = path.join(dir, e.name);
    const st = await lstatOrNull(fsi, file);
    if (st === null) continue;
    inv.logs.push({
      kind: 'log', project, id, path: file, bytes: st.size, date: dateOfId(id),
    });
  }
}

/**
 * What lies in dataDir for `projects` (omitted: every SAFE_NAME project
 * directory under audits/, backups/ or logs/). Audit temp files are listed
 * with their mtime as `date`; planPrune keeps those younger than an hour.
 * Each audit is read once to know `hasReport` (unreadable = false). An entry
 * that vanishes during the scan is skipped. `fsImpl` exists for tests only.
 * @param {{dataDir: string, projects?: string[], fsImpl?: object}} p
 */
export async function scanData({ dataDir, projects, fsImpl = fs }) {
  const fsi = fsImpl;
  const inv = {
    dataDir, audits: [], backups: [], logs: [], scans: [], leftovers: [],
  };
  let names;
  if (projects === undefined) {
    const all = new Set();
    for (const k of KINDS) for (const n of await safeDirs(fsi, path.join(dataDir, k))) all.add(n);
    names = [...all].sort();
  } else {
    names = [...new Set(projects.filter((p) => typeof p === 'string' && SAFE_NAME.test(p)))].sort();
  }
  for (const project of names) {
    await scanAudits(fsi, dataDir, project, inv);
    await scanBackups(fsi, dataDir, project, inv);
    await scanLogs(fsi, dataDir, project, inv);
    await scanScans(fsi, dataDir, project, inv);
  }
  return inv;
}

/** Entries grouped per project/env, each group newest first. */
function perEnv(list) {
  const groups = new Map();
  for (const e of list) {
    const key = `${e.project}\0${e.env}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  return [...groups.values()].map((g) => g.sort((a, b) => cmpId(b, a)));
}

/** Unfinished, with temp files maybe left on the server, or unreadable. */
const protectedBackup = (b) => !b.readable || b.staleTmp || !FINISHED.has(b.status);

/**
 * The plan of a prune run (pure). Protected data (per env: the newest audit,
 * the newest audit with a report, the newest backup; unfinished, staleTmp or
 * unreadable backups) is deleted only with `everything`, and then also listed
 * in `protectedDeleted`.
 *
 * `freedBytes` counts deletions only. `compressBytes` is the size of the
 * audits to compress and `compressEstimateBytes` the estimated saving from
 * compressing them (COMPRESS_GAIN = 0.85 of their size: audit JSON is very
 * repetitive). executePrune's `freedBytes` includes the real compression gain.
 * Scans: the newest per env is protected like the newest audit; each goes with
 * its fetched content.
 * @param {{inventory: object, kinds: Set<'logs'|'audits'|'backups'|'scans'>, olderThanDays: number|null,
 *   everything: boolean, now: Date}} p
 */
export function planPrune({ inventory, kinds, olderThanDays, everything, now }) {
  const del = [];
  const compress = [];
  const protectedDeleted = [];
  const olderThan = (e, days) => e.date !== null && now.getTime() - e.date.getTime() > days * DAY;

  if (kinds.has('audits')) {
    for (const group of perEnv(inventory.audits)) {
      // A newer failed or unreadable audit must not cost the last complete report.
      const complete = group.find((a) => a.hasReport === true);
      group.forEach((a, i) => {
        const prot = i === 0 || a === complete;
        if (everything) {
          del.push(a);
          if (prot) protectedDeleted.push(a);
        } else if (!prot && (olderThanDays === null || olderThan(a, olderThanDays))) {
          del.push(a);
        } else if (!a.compressed) {
          compress.push(a);
        }
      });
    }
    for (const l of inventory.leftovers) {
      // safe: a `.json.gz` is renamed into place complete before its `.json` is removed
      if (l.kind === 'audit-duplicate') del.push(l);
      else if (l.kind === 'audit-tmp' && l.date !== null && now.getTime() - l.date.getTime() >= HOUR) del.push(l);
    }
  }

  if (kinds.has('scans')) {
    for (const group of perEnv(inventory.scans)) {
      group.forEach((s, i) => {
        if (everything) {
          del.push(s);
          if (i === 0) protectedDeleted.push(s);
        } else if (i > 0 && (olderThanDays === null || olderThan(s, olderThanDays))) {
          del.push(s);
        }
      });
    }
    for (const l of inventory.leftovers) {
      if (l.kind !== 'scan-tmp' && l.kind !== 'scan-fetch-orphan') continue;
      if (everything || (l.date !== null && now.getTime() - l.date.getTime() >= HOUR)) del.push(l);
    }
  }

  if (kinds.has('backups')) {
    for (const group of perEnv(inventory.backups)) {
      group.forEach((b, i) => {
        const prot = i === 0 || protectedBackup(b);
        if (everything) {
          del.push(b);
          if (prot) protectedDeleted.push(b);
        } else if (prot) {
          // kept
        } else if (olderThanDays !== null ? olderThan(b, olderThanDays) : i >= KEEP_BACKUPS) {
          del.push(b);
        }
      });
    }
  }

  if (kinds.has('logs')) {
    for (const l of inventory.logs) {
      if (everything || olderThan(l, olderThanDays ?? LOG_DAYS)) del.push(l);
    }
  }

  const sum = (xs) => xs.reduce((s, e) => s + e.bytes, 0);
  return {
    dataDir: inventory.dataDir,
    delete: del,
    compress,
    protectedDeleted,
    freedBytes: sum(del),
    compressBytes: sum(compress),
    compressEstimateBytes: Math.round(sum(compress) * COMPRESS_GAIN),
    touchesBackups: del.some((e) => e.kind === 'backup'),
  };
}

/**
 * Throws unless `p` is, inside dataDir, exactly where scanData puts an entry
 * of this kind (so pending/, deploys.jsonl and anything outside are refused),
 * and is a real file (a directory for a backup), not a symlink.
 */
async function assertPrunable(fsi, dataDir, kind, p) {
  const rel = path.relative(path.resolve(dataDir), path.resolve(p));
  const parts = rel.split(path.sep);
  const safe = (xs) => xs.every((x) => SAFE_NAME.test(x));
  let ok;
  if (kind === 'backup') {
    ok = parts.length === 4 && parts[0] === 'backups' && safe(parts.slice(1));
  } else if (kind === 'log') {
    ok = parts.length === 3 && parts[0] === 'logs' && safe(parts.slice(1)) && parts[2].endsWith('.jsonl');
  } else if (kind === 'audit' || kind === 'audit-duplicate') {
    ok = parts.length === 4 && parts[0] === 'audits' && safe(parts.slice(1)) && auditIdOf(parts[3]) !== null;
  } else if (kind === 'audit-tmp') {
    ok = parts.length === 4 && parts[0] === 'audits' && safe(parts.slice(1)) && AUDIT_TMP.test(parts[3]);
  } else if (kind === 'scan') {
    // accepted.json is not `<id>.json.gz`: never prunable
    ok = parts.length === 4 && parts[0] === 'scans' && safe(parts.slice(1)) && scanIdOf(parts[3]) !== null;
  } else if (kind === 'scan-fetch' || kind === 'scan-fetch-orphan') {
    ok = parts.length === 4 && parts[0] === 'scans' && safe(parts.slice(1)) && parts[3] !== ACCEPTED_FILE
      && scanIdOf(`${parts[3]}.json.gz`) !== null;
  } else if (kind === 'scan-tmp') {
    ok = parts.length === 4 && parts[0] === 'scans' && safe(parts.slice(1)) && SCAN_TMP.test(parts[3]);
  } else {
    ok = false;
  }
  if (!ok || path.isAbsolute(rel) || rel.startsWith('..')) {
    throw new Error(`refused: not a ${kind} path inside the data directory`);
  }
  const st = await fsi.lstat(p);
  if (kind === 'backup' || kind === 'scan-fetch' || kind === 'scan-fetch-orphan' ? !st.isDirectory() : !st.isFile()) {
    throw new Error(`refused: unexpected file type for a ${kind}`);
  }
}

/** `<id>.json` -> `<id>.json.gz` through a temp file + rename; `.json` removed last. */
async function compressAudit(fsi, file) {
  if (!file.endsWith('.json')) throw new Error('refused: not an uncompressed audit');
  const dest = `${file}.gz`;
  const buf = await fsi.readFile(file);
  const body = await gzip(buf);
  try {
    await fsi.access(dest);
    throw new Error(`refused: ${path.basename(dest)} already exists`);
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  const tmp = `${dest}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  try {
    await writeSynced(fsi, tmp, body, 'wx');
    await fsi.rename(tmp, dest);
  } catch (err) {
    await fsi.rm(tmp, { force: true });
    throw err;
  }
  await syncDir(fsi, path.dirname(dest), process.platform);
  await fsi.unlink(file);
  await syncDir(fsi, path.dirname(dest), process.platform);
  return buf.length - body.length;
}

const detailOf = (err) => String(err?.message ?? err);

/**
 * Carries out a plan: deletions first, then compressions. One failing entry
 * does not stop the rest; an aborted `signal` stops before the next entry.
 * `fsImpl` exists for tests only.
 * @param {{plan: object, signal?: AbortSignal, fsImpl?: object}} p
 * @returns {Promise<{deleted: string[], compressed: string[], errors: Array<{path: string, detail: string}>,
 *   freedBytes: number}>}
 */
export async function executePrune({ plan, signal, fsImpl = fs }) {
  const out = { deleted: [], compressed: [], errors: [], freedBytes: 0 };
  for (const e of plan.delete) {
    if (signal?.aborted) return out;
    try {
      await assertPrunable(fsImpl, plan.dataDir, e.kind, e.path);
      if (e.kind === 'scan' && e.fetchDir) {
        if (e.fetchDir !== path.join(path.dirname(e.path), e.id)) {
          throw new Error('refused: fetch directory does not belong to this scan');
        }
        // the fetched content first: a scan file without its directory is still
        // a valid scan, the reverse would leave content nobody lists
        await assertPrunable(fsImpl, plan.dataDir, 'scan-fetch', e.fetchDir);
        await fsImpl.rm(e.fetchDir, { recursive: true });
      }
      if (e.kind === 'backup' || e.kind === 'scan-fetch-orphan') await fsImpl.rm(e.path, { recursive: true });
      else await fsImpl.unlink(e.path);
      out.deleted.push(e.path);
      out.freedBytes += e.bytes;
    } catch (err) {
      out.errors.push({ path: e.path, detail: detailOf(err) });
    }
  }
  for (const e of plan.compress) {
    if (signal?.aborted) return out;
    try {
      await assertPrunable(fsImpl, plan.dataDir, 'audit', e.path);
      out.freedBytes += await compressAudit(fsImpl, e.path);
      out.compressed.push(e.path);
    } catch (err) {
      out.errors.push({ path: e.path, detail: detailOf(err) });
    }
  }
  return out;
}

/**
 * Bytes taken by dataDir in total and per kind; null when dataDir does not exist.
 * @returns {Promise<{total: number, audits: number, backups: number, logs: number}|null>}
 */
export async function dataSize(dataDir) {
  try {
    await fs.stat(dataDir);
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
  // One walk: the three kinds, plus files lying directly in dataDir.
  const [audits, backups, logs, scans] = await Promise.all(KINDS.map((k) => treeBytes(path.join(dataDir, k))));
  const loose = await Promise.all((await entries(fs, dataDir)).filter((e) => e.isFile())
    .map((e) => treeBytes(path.join(dataDir, e.name))));
  const total = audits + backups + logs + scans + loose.reduce((s, n) => s + n, 0);
  return {
    total, audits, backups, logs, scans,
  };
}

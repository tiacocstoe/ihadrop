import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { scanData, planPrune, executePrune, dataSize } from '../../src/engine/prune.js';
import { readBackupState, formatId } from '../../src/engine/backup.js';

const DAY = 86_400_000;
const NOW = new Date(2026, 10, 18, 12, 0, 0);
const idAgo = (days, extraMs = 0) => formatId(new Date(NOW.getTime() - days * DAY - extraMs));
const ALL = new Set(['logs', 'audits', 'backups']);
const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'ihadrop-prune-'));

async function put(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

async function backup(dataDir, project, env, id, { status = 'done', manifest, journal } = {}) {
  const dir = path.join(dataDir, 'backups', project, env, id);
  await put(path.join(dir, 'manifest.json'), manifest ?? JSON.stringify({ kind: 'deploy', status, items: [] }));
  await put(path.join(dir, 'originals', 'a.php'), 'x'.repeat(100));
  if (journal) await put(path.join(dir, 'journal.jsonl'), journal);
  return dir;
}

const A = {
  old: idAgo(100), dup: idAgo(60), newest: idAgo(10), dev: idAgo(50),
};
const B = {
  b100: idAgo(100), b95started: idAgo(95), b90: idAgo(90), b85stale: idAgo(85), b80: idAgo(80),
  b75corrupt: idAgo(75), b70: idAgo(70), b60: idAgo(60), b50: idAgo(50), b40: idAgo(40), b10: idAgo(10),
  beta: idAgo(100),
};
const L = { old: idAgo(100), recent: idAgo(10), gamma: idAgo(100) };
const gz = (obj) => zlib.gzipSync(JSON.stringify(obj));

/** Two projects (alpha, beta) plus one only under logs (gamma). */
async function fixture() {
  const dataDir = await tmp();
  const prod = path.join(dataDir, 'audits', 'alpha', 'prod');
  await put(path.join(prod, `${A.old}.json.gz`), gz({ ref: 'old' }));
  await put(path.join(prod, `${A.dup}.json.gz`), gz({ ref: 'dup' }));
  await put(path.join(prod, `${A.dup}.json`), JSON.stringify({ ref: 'dup' }));
  await put(path.join(prod, `${A.newest}.json`), JSON.stringify({ ref: 'newest', pad: 'p'.repeat(500) }));
  await put(path.join(prod, 'pending', 'abc.json'), JSON.stringify({ path: '/var/www/example/x.php' }));
  const oldTmp = path.join(prod, `${A.newest}.json.gz.tmp-1a2b3c4d`);
  const youngTmp = path.join(prod, `${A.old}.json.gz.tmp-deadbeef`);
  const legacyTmp = path.join(prod, `${A.old}.json.tmp`);
  await put(oldTmp, 'partial');
  await put(youngTmp, 'partial');
  await put(legacyTmp, 'partial');
  await fs.utimes(oldTmp, new Date(NOW - 2 * 3600_000), new Date(NOW - 2 * 3600_000));
  await fs.utimes(legacyTmp, new Date(NOW - 3 * 3600_000), new Date(NOW - 3 * 3600_000));
  await fs.utimes(youngTmp, new Date(NOW - 5 * 60_000), new Date(NOW - 5 * 60_000));
  await put(path.join(dataDir, 'audits', 'alpha', 'dev', `${A.dev}.json.gz`), gz({ ref: 'dev' }));
  await put(path.join(dataDir, 'audits', '_weird', 'prod', `${A.old}.json`), '{}');
  await put(path.join(dataDir, 'audits', 'notes.txt'), 'hello');

  for (const [key, id] of Object.entries(B)) {
    if (key === 'beta') continue;
    if (key === 'b95started') await backup(dataDir, 'alpha', 'prod', id, { status: 'started' });
    else if (key === 'b85stale') {
      await backup(dataDir, 'alpha', 'prod', id, {
        journal: `${JSON.stringify({ type: 'tmp', path: 'a.php', tmp: '/var/www/example/a.php.ihadrop-tmp-0123456789abcdef' })}\n`,
      });
    } else if (key === 'b75corrupt') await backup(dataDir, 'alpha', 'prod', id, { manifest: '{not json' });
    else await backup(dataDir, 'alpha', 'prod', id);
  }
  await put(path.join(dataDir, 'backups', 'alpha', 'deploys.jsonl'), '{"id":"x"}\n');
  await backup(dataDir, 'beta', 'stage', B.beta);

  await put(path.join(dataDir, 'logs', 'alpha', `${L.old}.jsonl`), '{}\n');
  await put(path.join(dataDir, 'logs', 'alpha', `${L.recent}.jsonl`), '{}\n');
  await put(path.join(dataDir, 'logs', 'gamma', `${L.gamma}.jsonl`), '{}\n');
  return { dataDir, prod, oldTmp, youngTmp, legacyTmp };
}

const names = (entries) => entries.map((e) => `${e.kind}:${e.project}/${e.env ?? ''}/${e.id}`).sort();
const plan = (inventory, opts = {}) => planPrune({
  inventory, kinds: ALL, olderThanDays: null, everything: false, now: NOW, ...opts,
});

test('readBackupState: done, started, staleTmp, corrupt, missing manifest', async () => {
  const { dataDir } = await fixture();
  const dir = (id) => path.join(dataDir, 'backups', 'alpha', 'prod', id);
  assert.deepEqual(await readBackupState(dir(B.b10)), { status: 'done', staleTmp: false, readable: true });
  assert.deepEqual(await readBackupState(dir(B.b95started)), { status: 'started', staleTmp: false, readable: true });
  assert.deepEqual(await readBackupState(dir(B.b85stale)), { status: 'done', staleTmp: true, readable: true });
  assert.deepEqual(await readBackupState(dir(B.b75corrupt)), { status: null, staleTmp: false, readable: false });
  assert.deepEqual(await readBackupState(path.join(dataDir, 'nope')), { status: null, staleTmp: false, readable: false });
});

test('scanData: inventory of all projects, pending/deploys.jsonl/bad names never listed', async () => {
  const { dataDir } = await fixture();
  const inv = await scanData({ dataDir });
  assert.deepEqual(names(inv.audits), [
    `audit:alpha/dev/${A.dev}`, `audit:alpha/prod/${A.dup}`, `audit:alpha/prod/${A.newest}`, `audit:alpha/prod/${A.old}`,
  ].sort());
  const dup = inv.audits.find((a) => a.id === A.dup);
  assert.equal(dup.compressed, true);
  assert.ok(dup.path.endsWith('.json.gz'));
  assert.equal(inv.audits.find((a) => a.id === A.newest).compressed, false);
  assert.equal(inv.backups.length, 12);
  assert.ok(inv.backups.every((b) => b.bytes > 0));
  const corrupt = inv.backups.find((b) => b.id === B.b75corrupt);
  assert.equal(corrupt.readable, false);
  assert.deepEqual(names(inv.logs), [
    `log:alpha//${L.old}`, `log:alpha//${L.recent}`, `log:gamma//${L.gamma}`,
  ].sort());
  assert.ok(inv.logs.every((l) => l.date instanceof Date));
  const kinds = inv.leftovers.map((l) => l.kind).sort();
  assert.deepEqual(kinds, ['audit-duplicate', 'audit-tmp', 'audit-tmp', 'audit-tmp']);
  const all = [...inv.audits, ...inv.backups, ...inv.logs, ...inv.leftovers].map((e) => e.path);
  assert.ok(all.every((p) => !p.includes(`${path.sep}pending`)));
  assert.ok(all.every((p) => !p.endsWith('deploys.jsonl')));
  assert.ok(all.every((p) => !p.includes('_weird') && !p.endsWith('notes.txt')));
});

test('scanData: projects filter, project only under logs, missing dataDir', async () => {
  const { dataDir } = await fixture();
  const gamma = await scanData({ dataDir, projects: ['gamma'] });
  assert.equal(gamma.audits.length + gamma.backups.length + gamma.leftovers.length, 0);
  assert.deepEqual(names(gamma.logs), [`log:gamma//${L.gamma}`]);
  const beta = await scanData({ dataDir, projects: ['beta'] });
  assert.deepEqual(names(beta.backups), [`backup:beta/stage/${B.beta}`]);
  const bad = await scanData({ dataDir, projects: ['../alpha'] });
  assert.equal(bad.audits.length + bad.backups.length + bad.logs.length, 0);
  const missing = await scanData({ dataDir: path.join(dataDir, 'missing') });
  assert.deepEqual(
    [missing.audits, missing.backups, missing.logs, missing.leftovers],
    [[], [], [], []],
  );
  const p = plan(missing);
  assert.deepEqual([p.delete, p.compress, p.freedBytes], [[], [], 0]);
});

test('planPrune default rule', async () => {
  const { dataDir, oldTmp, legacyTmp, youngTmp } = await fixture();
  const p = plan(await scanData({ dataDir }));
  const deleted = names(p.delete.filter((e) => !e.kind.startsWith('audit-')));
  assert.deepEqual(deleted, [
    `audit:alpha/prod/${A.dup}`, `audit:alpha/prod/${A.old}`,
    `backup:alpha/prod/${B.b100}`, `backup:alpha/prod/${B.b80}`, `backup:alpha/prod/${B.b90}`,
    `log:alpha//${L.old}`, `log:gamma//${L.gamma}`,
  ].sort());
  const leftovers = p.delete.filter((e) => e.kind.startsWith('audit-')).map((e) => e.path).sort();
  assert.deepEqual(leftovers, [
    oldTmp, legacyTmp, path.join(path.dirname(oldTmp), `${A.dup}.json`),
  ].sort());
  assert.ok(!leftovers.includes(youngTmp));
  assert.deepEqual(p.compress.map((e) => e.id), [A.newest]);
  assert.deepEqual(p.protectedDeleted, []);
  assert.equal(p.touchesBackups, true);
  assert.equal(p.freedBytes, p.delete.reduce((s, e) => s + e.bytes, 0));
  assert.equal(p.compressBytes, p.compress[0].bytes);
});

test('planPrune olderThanDays 30: keeps newest and protected, still compresses', async () => {
  const { dataDir } = await fixture();
  const p = plan(await scanData({ dataDir }), { olderThanDays: 30 });
  const deleted = names(p.delete.filter((e) => !e.kind.startsWith('audit-')));
  assert.deepEqual(deleted, [
    `audit:alpha/prod/${A.dup}`, `audit:alpha/prod/${A.old}`,
    ...[B.b100, B.b90, B.b80, B.b70, B.b60, B.b50, B.b40].map((id) => `backup:alpha/prod/${id}`),
    `log:alpha//${L.old}`, `log:gamma//${L.gamma}`,
  ].sort());
  assert.deepEqual(p.compress.map((e) => e.id), [A.newest]);
  assert.deepEqual(p.protectedDeleted, []);
  const p200 = plan(await scanData({ dataDir }), { olderThanDays: 200 });
  assert.deepEqual(names(p200.delete.filter((e) => !e.kind.startsWith('audit-'))), []);
});

test('planPrune everything: all of the chosen kinds, protected listed apart', async () => {
  const { dataDir } = await fixture();
  const inv = await scanData({ dataDir });
  const p = plan(inv, { everything: true });
  const deleted = p.delete.filter((e) => !e.kind.startsWith('audit-'));
  assert.equal(deleted.length, inv.audits.length + inv.backups.length + inv.logs.length);
  assert.deepEqual(p.compress, []);
  assert.deepEqual(names(p.protectedDeleted), [
    `audit:alpha/dev/${A.dev}`, `audit:alpha/prod/${A.newest}`,
    `backup:alpha/prod/${B.b10}`, `backup:alpha/prod/${B.b75corrupt}`,
    `backup:alpha/prod/${B.b85stale}`, `backup:alpha/prod/${B.b95started}`,
    `backup:beta/stage/${B.beta}`,
  ].sort());
  assert.ok(p.protectedDeleted.every((e) => p.delete.includes(e)));
  assert.equal(p.touchesBackups, true);
  assert.ok(p.delete.every((e) => !e.path.includes(`${path.sep}pending`) && !e.path.endsWith('deploys.jsonl')));
  const audOnly = plan(inv, { everything: true, kinds: new Set(['audits']) });
  assert.equal(audOnly.touchesBackups, false);
});

test('planPrune keeps the newest complete audit behind a newer failed or unreadable one', async () => {
  const dataDir = await tmp();
  const dir = path.join(dataDir, 'audits', 'shop', 'prod');
  const ids = { oldest: idAgo(100), complete: idAgo(60), failed: idAgo(40), broken: idAgo(20) };
  await put(path.join(dir, `${ids.oldest}.json.gz`), gz({ report: { counts: {} } }));
  await put(path.join(dir, `${ids.complete}.json.gz`), gz({ report: { counts: {} } }));
  await put(path.join(dir, `${ids.failed}.json.gz`), gz({ manifest: { files: [] } }));
  await put(path.join(dir, `${ids.broken}.json.gz`), 'not gzip');
  const inv = await scanData({ dataDir });
  assert.equal(inv.audits.find((a) => a.id === ids.complete).hasReport, true);
  assert.equal(inv.audits.find((a) => a.id === ids.failed).hasReport, false);
  assert.equal(inv.audits.find((a) => a.id === ids.broken).hasReport, false);
  const kept = (p) => inv.audits.filter((a) => !p.delete.includes(a)).map((a) => a.id).sort();
  assert.deepEqual(kept(plan(inv)), [ids.complete, ids.broken].sort());
  assert.deepEqual(kept(plan(inv, { olderThanDays: 30 })), [ids.complete, ids.broken].sort());
  const all = plan(inv, { everything: true });
  assert.deepEqual(kept(all), []);
  assert.deepEqual(all.protectedDeleted.map((a) => a.id).sort(), [ids.complete, ids.broken].sort());
});

test('planPrune: compressEstimateBytes estimates the compression gain', async () => {
  const { dataDir } = await fixture();
  const p = plan(await scanData({ dataDir }));
  assert.equal(p.compressEstimateBytes, Math.round(p.compressBytes * 0.85));
  assert.ok(p.compressEstimateBytes > 0);
});

test('scanData skips an entry that vanishes between readdir and lstat', async () => {
  const { dataDir, prod } = await fixture();
  const gone = new Set([
    path.join(dataDir, 'logs', 'alpha', `${L.old}.jsonl`),
    path.join(prod, `${A.old}.json.gz`),
    path.join(dataDir, 'backups', 'alpha', 'prod', B.b100),
  ]);
  const fsImpl = {
    ...fs,
    lstat: async (p) => {
      if (gone.has(p)) throw Object.assign(new Error('ENOENT: gone'), { code: 'ENOENT' });
      return fs.lstat(p);
    },
  };
  const inv = await scanData({ dataDir, fsImpl });
  assert.ok(!inv.logs.some((l) => l.project === 'alpha' && l.id === L.old));
  assert.ok(inv.logs.some((l) => l.project === 'gamma' && l.id === L.gamma));
  assert.ok(inv.logs.some((l) => l.id === L.recent));
  assert.ok(!inv.audits.some((a) => a.id === A.old));
  assert.ok(inv.audits.some((a) => a.id === A.newest));
  assert.ok(!inv.backups.some((b) => b.project === 'alpha' && b.id === B.b100));
  assert.equal(inv.backups.length, 11);
});

test('planPrune kinds: logs only touches logs', async () => {
  const { dataDir } = await fixture();
  const p = plan(await scanData({ dataDir }), { kinds: new Set(['logs']) });
  assert.deepEqual(names(p.delete), [`log:alpha//${L.old}`, `log:gamma//${L.gamma}`].sort());
  assert.deepEqual(p.compress, []);
  assert.equal(p.touchesBackups, false);
});

test('executePrune: compresses, deletes, pending and deploys.jsonl untouched; second plan empty', async () => {
  const { dataDir, prod } = await fixture();
  const original = await fs.readFile(path.join(prod, `${A.newest}.json`));
  const p = plan(await scanData({ dataDir }));
  const res = await executePrune({ plan: p });
  assert.deepEqual(res.errors, []);
  assert.equal(res.compressed.length, 1);
  assert.equal(res.deleted.length, p.delete.length);
  assert.ok(res.freedBytes > p.freedBytes);
  const gzFile = path.join(prod, `${A.newest}.json.gz`);
  assert.deepEqual(zlib.gunzipSync(await fs.readFile(gzFile)), original);
  assert.equal((await fs.stat(gzFile)).mode & 0o777, 0o600);
  await assert.rejects(fs.access(path.join(prod, `${A.newest}.json`)));
  await assert.rejects(fs.access(path.join(dataDir, 'backups', 'alpha', 'prod', B.b100)));
  await fs.access(path.join(prod, 'pending', 'abc.json'));
  await fs.access(path.join(dataDir, 'backups', 'alpha', 'deploys.jsonl'));
  await fs.access(path.join(dataDir, 'backups', 'alpha', 'prod', B.b95started));
  const again = plan(await scanData({ dataDir }));
  assert.deepEqual(again.compress, []);
  assert.deepEqual(again.delete, []);
});

test('executePrune: one failing delete is reported, the rest is done', async () => {
  const { dataDir } = await fixture();
  const p = plan(await scanData({ dataDir }), { kinds: new Set(['logs', 'backups']) });
  const failing = p.delete.find((e) => e.kind === 'log');
  const fsImpl = {
    ...fs,
    unlink: async (f) => {
      if (f === failing.path) throw Object.assign(new Error('EACCES: denied'), { code: 'EACCES' });
      return fs.unlink(f);
    },
  };
  const res = await executePrune({ plan: p, fsImpl });
  assert.deepEqual(res.errors.map((e) => e.path), [failing.path]);
  assert.ok(res.errors[0].detail.includes('EACCES'));
  assert.equal(res.deleted.length, p.delete.length - 1);
  await fs.access(failing.path);
});

test('executePrune: a failed compression leaves the .json and no partial file', async () => {
  const { dataDir, prod } = await fixture();
  const p = plan(await scanData({ dataDir }), { kinds: new Set(['audits']) });
  const fsImpl = {
    ...fs,
    rename: async () => {
      throw Object.assign(new Error('ENOSPC: no space'), { code: 'ENOSPC' });
    },
  };
  const res = await executePrune({ plan: { ...p, delete: [] }, fsImpl });
  assert.deepEqual(res.errors.map((e) => e.path), [path.join(prod, `${A.newest}.json`)]);
  assert.deepEqual(res.compressed, []);
  const left = await fs.readdir(prod);
  assert.ok(left.includes(`${A.newest}.json`));
  assert.ok(!left.includes(`${A.newest}.json.gz`));
  assert.deepEqual(left.filter((f) => f.startsWith(`${A.newest}.json.gz.tmp-`) && !f.endsWith('1a2b3c4d')), []);
});

test('executePrune: an aborted signal stops before the next entry', async () => {
  const { dataDir } = await fixture();
  const p = plan(await scanData({ dataDir }), { kinds: new Set(['logs']) });
  assert.equal(p.delete.length, 2);
  const ac = new AbortController();
  const fsImpl = {
    ...fs,
    unlink: async (f) => {
      await fs.unlink(f);
      ac.abort();
    },
  };
  const res = await executePrune({ plan: p, signal: ac.signal, fsImpl });
  assert.equal(res.deleted.length, 1);
  await fs.access(p.delete[1].path);
});

test('executePrune refuses a path outside dataDir or of the wrong shape', async () => {
  const { dataDir } = await fixture();
  const outside = await tmp();
  await put(path.join(outside, 'x.jsonl'), '{}');
  const p = plan(await scanData({ dataDir }), { kinds: new Set(['logs']) });
  const forged = {
    ...p,
    delete: [
      { ...p.delete[0], path: path.join(outside, 'x.jsonl') },
      { ...p.delete[0], kind: 'backup', path: path.join(dataDir, 'backups', 'alpha') },
      { ...p.delete[0], path: path.join(dataDir, 'audits', 'alpha', 'prod', 'pending', 'abc.json') },
    ],
  };
  const res = await executePrune({ plan: forged });
  assert.equal(res.errors.length, 3);
  assert.deepEqual(res.deleted, []);
  await fs.access(path.join(outside, 'x.jsonl'));
  await fs.access(path.join(dataDir, 'backups', 'alpha', 'deploys.jsonl'));
});

test('dataSize total is the sum of the kinds plus files directly in dataDir', async () => {
  const { dataDir } = await fixture();
  await put(path.join(dataDir, 'notes.txt'), 'x'.repeat(777));
  const s = await dataSize(dataDir);
  assert.equal(s.total, s.audits + s.backups + s.logs + 777);
});

test('scanData: a .json beside an unreadable .json.gz is not a duplicate to delete', async () => {
  const dataDir = await tmp();
  const dir = path.join(dataDir, 'audits', 'alpha', 'prod');
  await put(path.join(dir, `${A.old}.json.gz`), 'not gzip at all');
  await put(path.join(dir, `${A.old}.json`), JSON.stringify({ report: { ok: true } }));
  await put(path.join(dir, `${A.dup}.json.gz`), gz({ report: {} }));
  await put(path.join(dir, `${A.dup}.json`), JSON.stringify({ report: {} }));
  const inv = await scanData({ dataDir });
  const dups = inv.leftovers.filter((l) => l.kind === 'audit-duplicate');
  assert.deepEqual(dups.map((d) => path.basename(d.path)), [`${A.dup}.json`]);
});

test('dataSize sums per kind; null for a missing dataDir', async () => {
  const { dataDir } = await fixture();
  const s = await dataSize(dataDir);
  const inv = await scanData({ dataDir });
  const sum = (xs) => xs.reduce((a, e) => a + e.bytes, 0);
  assert.equal(s.backups, sum(inv.backups) + (await fs.stat(path.join(dataDir, 'backups', 'alpha', 'deploys.jsonl'))).size);
  assert.equal(s.logs, sum(inv.logs));
  assert.ok(s.audits >= sum(inv.audits) + sum(inv.leftovers));
  assert.equal(s.total, s.audits + s.backups + s.logs);
  assert.equal(await dataSize(path.join(dataDir, 'missing')), null);
});

// ---- scans ----

const SCANS = new Set(['scans']);
const S = { old: idAgo(100), mid: idAgo(50), newest: idAgo(10), dev: idAgo(100) };

/** shop/prod: three scans (the middle one with fetched content), accepted.json; shop/dev: one old scan. */
async function scanFixture() {
  const dataDir = await tmp();
  const prod = path.join(dataDir, 'scans', 'shop', 'prod');
  await put(path.join(prod, `${S.old}.json.gz`), gz({ counts: {} }));
  await put(path.join(prod, `${S.mid}.json.gz`), gz({ counts: {} }));
  await put(path.join(prod, `${S.newest}.json.gz`), gz({ counts: {} }));
  await put(path.join(prod, S.mid, 'files', 'a', 'x.php'), 'x'.repeat(300));
  await put(path.join(prod, S.mid, 'findings.json'), '[]');
  await put(path.join(prod, 'accepted.json'), JSON.stringify([{ path: 'a.php', hash: 'h', acceptedAt: 'now' }]));
  await put(path.join(dataDir, 'scans', 'shop', 'dev', `${S.dev}.json.gz`), gz({ counts: {} }));
  return { dataDir, prod };
}

test('scanData lists scans with their fetched directory and never accepted.json', async () => {
  const { dataDir, prod } = await scanFixture();
  const inv = await scanData({ dataDir });
  assert.deepEqual(inv.scans.map((s) => `${s.env}/${s.id}`).sort(), [`dev/${S.dev}`, `prod/${S.mid}`, `prod/${S.newest}`, `prod/${S.old}`].sort());
  const mid = inv.scans.find((s) => s.id === S.mid);
  assert.equal(mid.fetchDir, path.join(prod, S.mid));
  assert.equal(mid.kind, 'scan');
  assert.ok(mid.bytes > (await fs.stat(mid.path)).size + 300);
  assert.equal(inv.scans.find((s) => s.id === S.old).fetchDir, null);
  assert.ok(!inv.scans.some((s) => s.path.endsWith('accepted.json')));
});

test('planPrune scans: default keeps the newest per env, deletes older with their files/', async () => {
  const { dataDir, prod } = await scanFixture();
  const p = plan(await scanData({ dataDir }), { kinds: SCANS });
  assert.deepEqual(p.delete.map((e) => `${e.env}/${e.id}`).sort(), [`prod/${S.mid}`, `prod/${S.old}`].sort());
  assert.deepEqual(p.protectedDeleted, []);
  const res = await executePrune({ plan: p });
  assert.deepEqual(res.errors, []);
  assert.deepEqual((await fs.readdir(prod)).sort(), ['accepted.json', `${S.newest}.json.gz`].sort());
  await fs.access(path.join(dataDir, 'scans', 'shop', 'dev', `${S.dev}.json.gz`));
});

test('planPrune scans: --older-than keeps recent ones, everything deletes the newest too but never accepted.json', async () => {
  const { dataDir, prod } = await scanFixture();
  const inv = await scanData({ dataDir });
  const old = plan(inv, { kinds: SCANS, olderThanDays: 70 });
  assert.deepEqual(old.delete.map((e) => e.id), [S.old]);
  const every = plan(inv, { kinds: SCANS, everything: true });
  assert.equal(every.delete.length, 4);
  assert.ok(every.delete.every((e) => e.kind === 'scan' && !e.path.endsWith('accepted.json')));
  assert.equal(every.protectedDeleted.length, 2);
  const res = await executePrune({ plan: every });
  assert.deepEqual(res.errors, []);
  assert.deepEqual(await fs.readdir(prod), ['accepted.json']);
});

test('planPrune without the scans kind leaves scans alone', async () => {
  const { dataDir } = await scanFixture();
  const p = plan(await scanData({ dataDir }), { kinds: new Set(['audits', 'backups', 'logs']), everything: true });
  assert.deepEqual(p.delete, []);
});

test('executePrune refuses accepted.json and other scan paths', async () => {
  const { dataDir, prod } = await scanFixture();
  const acc = path.join(prod, 'accepted.json');
  const forged = {
    dataDir,
    compress: [],
    delete: [
      { kind: 'scan', path: acc, bytes: 1, fetchDir: null },
      { kind: 'scan', path: path.join(prod, `${S.newest}.json.gz`), bytes: 1, fetchDir: acc },
      { kind: 'scan', path: path.join(prod, S.mid, 'findings.json'), bytes: 1, fetchDir: null },
      { kind: 'scan', path: path.join(dataDir, 'scans', 'shop', `${S.old}.json.gz`), bytes: 1, fetchDir: null },
    ],
  };
  const res = await executePrune({ plan: forged });
  assert.equal(res.errors.length, 4);
  assert.deepEqual(res.deleted, []);
  await fs.access(acc);
  await fs.access(path.join(prod, `${S.newest}.json.gz`));
  await fs.access(path.join(prod, S.mid, 'findings.json'));
});

test('dataSize reports scans and includes them in the total', async () => {
  const { dataDir } = await scanFixture();
  await put(path.join(dataDir, 'audits', 'shop', 'prod', `${A.old}.json`), '{}');
  const s = await dataSize(dataDir);
  const inv = await scanData({ dataDir });
  assert.ok(s.scans >= inv.scans.reduce((a, e) => a + e.bytes, 0));
  assert.equal(s.total, s.audits + s.backups + s.logs + s.scans);
});

test('orphan fetch dirs and scan temp files: old ones pruned, fresh ones kept, everything takes all', async () => {
  const { dataDir, prod } = await scanFixture();
  const oldOrphan = path.join(prod, idAgo(200));
  const freshOrphan = path.join(prod, idAgo(0));
  await put(path.join(oldOrphan, 'files', 'x.php'), 'x'.repeat(50));
  await put(path.join(freshOrphan, 'files', 'y.php'), 'y');
  const old = new Date(NOW.getTime() - 2 * 3600_000);
  await fs.utimes(oldOrphan, old, old);
  await fs.utimes(freshOrphan, new Date(NOW.getTime() - 60_000), new Date(NOW.getTime() - 60_000));
  const oldTmp = path.join(prod, `${S.newest}.json.gz.tmp-1a2b3c4d`);
  const freshTmp = path.join(prod, `${S.old}.json.gz.tmp-deadbeef`);
  await put(oldTmp, 'partial');
  await put(freshTmp, 'partial');
  await fs.utimes(oldTmp, old, old);
  await fs.utimes(freshTmp, new Date(NOW.getTime() - 60_000), new Date(NOW.getTime() - 60_000));
  const inv = await scanData({ dataDir });
  assert.deepEqual(inv.leftovers.map((l) => l.kind).sort(), ['scan-fetch-orphan', 'scan-fetch-orphan', 'scan-tmp', 'scan-tmp']);
  assert.ok(!inv.leftovers.some((l) => l.path.includes(S.mid)), 'a fetch dir with its scan is not an orphan');
  const p = plan(inv, { kinds: SCANS });
  assert.deepEqual(p.delete.filter((e) => e.kind !== 'scan').map((e) => e.path).sort(), [oldOrphan, oldTmp].sort());
  assert.ok(plan(inv, { kinds: new Set(['audits']) }).delete.every((e) => e.kind !== 'scan-tmp' && e.kind !== 'scan-fetch-orphan'));
  const every = plan(inv, { kinds: SCANS, everything: true });
  assert.equal(every.delete.filter((e) => e.kind !== 'scan').length, 4);
  const res = await executePrune({ plan: every });
  assert.deepEqual(res.errors, []);
  assert.deepEqual(await fs.readdir(prod), ['accepted.json']);
});

test('executePrune refuses forged orphan and tmp entries', async () => {
  const { dataDir, prod } = await scanFixture();
  const acc = path.join(prod, 'accepted.json');
  const forged = {
    dataDir,
    compress: [],
    delete: [
      { kind: 'scan-fetch-orphan', path: acc, bytes: 1 },
      { kind: 'scan-fetch-orphan', path: path.join(prod, S.newest + '.json.gz'), bytes: 1 },
      { kind: 'scan-fetch-orphan', path: path.join(prod, S.mid, 'files'), bytes: 1 },
      { kind: 'scan-tmp', path: acc, bytes: 1 },
      { kind: 'scan-tmp', path: path.join(prod, `${S.newest}.json.gz`), bytes: 1 },
    ],
  };
  const res = await executePrune({ plan: forged });
  assert.equal(res.errors.length, 5);
  assert.deepEqual(res.deleted, []);
  await fs.access(acc);
  await fs.access(path.join(prod, S.mid, 'files'));
});

test('executePrune deletes a fetch dir only when it is the directory of that scan', async () => {
  const { dataDir, prod } = await scanFixture();
  const other = path.join(dataDir, 'scans', 'shop', 'dev');
  await put(path.join(other, 'precious', 'f'), 'keep');
  const scan = (await scanData({ dataDir })).scans.find((s) => s.id === S.newest);
  const res = await executePrune({ plan: { dataDir, compress: [], delete: [{ ...scan, fetchDir: path.join(other, 'precious') }] } });
  assert.equal(res.errors.length, 1);
  await fs.access(path.join(other, 'precious', 'f'));
  await fs.access(path.join(prod, `${S.newest}.json.gz`));
});

test('scanData without projects also finds projects that only have scans', async () => {
  const { dataDir } = await scanFixture();
  assert.equal((await scanData({ dataDir })).scans.length, 4);
  assert.equal((await scanData({ dataDir, projects: ['other'] })).scans.length, 0);
});

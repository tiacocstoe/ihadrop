import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { saveAudit } from '../../src/engine/audit-store.js';
import {
  saveScan, loadLatestScan, listScans, readAccepted, writeAccepted, fetchDir,
} from '../../src/engine/scan-store.js';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'ihadrop-scan-'));
const NOW = new Date(2026, 10, 18, 9, 5, 7);
const data = (n = 1) => ({ findings: [], counts: { total: n } });

test('saveScan writes a private gzip file under scans/<project>/<env>', async () => {
  const dataDir = await tmp();
  const a = await saveScan({ dataDir, project: 'shop', env: 'prod', now: NOW, data: data() });
  assert.equal(a.id, '2026-11-18_090507');
  assert.equal(a.file, path.join(dataDir, 'scans', 'shop', 'prod', `${a.id}.json.gz`));
  assert.equal((await fs.stat(a.file)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.dirname(a.file))).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(zlib.gunzipSync(await fs.readFile(a.file)).toString('utf8')), data());
  const b = await saveScan({ dataDir, project: 'shop', env: 'prod', now: NOW, data: data() });
  assert.equal(b.id, '2026-11-18_090507-2');
  assert.deepEqual((await fs.readdir(path.dirname(a.file))).sort(), [`${a.id}.json.gz`, `${b.id}.json.gz`].sort());
});

test('saveScan with the id of an audit shares it', async () => {
  const dataDir = await tmp();
  const audit = await saveAudit({ dataDir, project: 'shop', env: 'prod', now: NOW, data: { report: {} } });
  const scan = await saveScan({
    dataDir, project: 'shop', env: 'prod', now: new Date(2030, 0, 1), data: data(), id: audit.id,
  });
  assert.equal(scan.id, audit.id);
  assert.equal(scan.file, path.join(dataDir, 'scans', 'shop', 'prod', `${audit.id}.json.gz`));
});

test('saveScan refuses unsafe names', async () => {
  const dataDir = await tmp();
  await assert.rejects(saveScan({ dataDir, project: '..', env: 'prod', now: NOW, data: data() }), { code: 'audit-path-invalid' });
  await assert.rejects(saveScan({ dataDir, project: 'shop', env: 'a/b', now: NOW, data: data() }), { code: 'audit-path-invalid' });
});

test('loadLatestScan returns the newest scan, null when none', async () => {
  const dataDir = await tmp();
  assert.equal(await loadLatestScan({ dataDir, project: 'shop', env: 'prod' }), null);
  await saveScan({ dataDir, project: 'shop', env: 'prod', now: NOW, data: data(1) });
  const newer = await saveScan({ dataDir, project: 'shop', env: 'prod', now: new Date(NOW.getTime() + 5000), data: data(2) });
  await saveScan({ dataDir, project: 'shop', env: 'stage', now: new Date(NOW.getTime() + 9000), data: data(3) });
  await writeAccepted({ dataDir, project: 'shop', env: 'prod', entries: [] });
  const got = await loadLatestScan({ dataDir, project: 'shop', env: 'prod' });
  assert.equal(got.id, newer.id);
  assert.deepEqual(got.data, data(2));
});

test('listScans lists every env newest first, skips accepted.json, fetch dirs and corrupt files', async () => {
  const dataDir = await tmp();
  const a = await saveScan({ dataDir, project: 'shop', env: 'prod', now: NOW, data: data(1) });
  const b = await saveScan({ dataDir, project: 'shop', env: 'prod', now: new Date(NOW.getTime() + 5000), data: data(2) });
  const c = await saveScan({ dataDir, project: 'shop', env: 'stage', now: new Date(NOW.getTime() + 2000), data: data(3) });
  await writeAccepted({ dataDir, project: 'shop', env: 'prod', entries: [] });
  await fs.mkdir(path.join(fetchDir({ dataDir, project: 'shop', env: 'prod', id: b.id }), 'files'), { recursive: true });
  await fs.writeFile(path.join(dataDir, 'scans', 'shop', 'prod', '2026-01-01_000000.json.gz'), 'not gzip');
  const list = await listScans({ dataDir, project: 'shop' });
  assert.deepEqual(list.map((s) => [s.env, s.id]), [['prod', b.id], ['stage', c.id], ['prod', a.id]]);
  assert.deepEqual(list[0].counts, { total: 2 });
  assert.deepEqual(await listScans({ dataDir, project: 'other' }), []);
});

test('fetchDir is scans/<project>/<env>/<id>', () => {
  assert.equal(
    fetchDir({ dataDir: '/d', project: 'shop', env: 'prod', id: '2026-11-18_090507' }),
    path.join('/d', 'scans', 'shop', 'prod', '2026-11-18_090507'),
  );
  assert.throws(() => fetchDir({ dataDir: '/d', project: 'shop', env: 'prod', id: '../x' }), { code: 'audit-path-invalid' });
});

test('accepted list: empty when missing, round trip, mode 0600, no temp file left', async () => {
  const dataDir = await tmp();
  assert.deepEqual([...await readAccepted({ dataDir, project: 'shop', env: 'prod' })], []);
  const entries = [
    { path: 'a/b.php', hash: 'h1', acceptedAt: '2026-11-18T10:00:00Z' },
    { path: 'c.js', hash: 'h2', acceptedAt: '2026-11-18T10:00:00Z', note: 'vendor' },
  ];
  await writeAccepted({ dataDir, project: 'shop', env: 'prod', entries });
  const file = path.join(dataDir, 'scans', 'shop', 'prod', 'accepted.json');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), entries);
  assert.deepEqual([...await readAccepted({ dataDir, project: 'shop', env: 'prod' })], [['a/b.php', 'h1'], ['c.js', 'h2']]);
  assert.deepEqual(await fs.readdir(path.dirname(file)), ['accepted.json']);
  await writeAccepted({ dataDir, project: 'shop', env: 'prod', entries: [entries[0]] });
  assert.deepEqual([...await readAccepted({ dataDir, project: 'shop', env: 'prod' })], [['a/b.php', 'h1']]);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test('readAccepted throws on a corrupt file rather than treating it as empty', async () => {
  const dataDir = await tmp();
  const dir = path.join(dataDir, 'scans', 'shop', 'prod');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'accepted.json'), '{oops');
  await assert.rejects(readAccepted({ dataDir, project: 'shop', env: 'prod' }), (err) => {
    assert.equal(err.code, 'accepted-unreadable');
    assert.equal(err.params.path, path.join(dir, 'accepted.json'));
    return true;
  });
  await fs.writeFile(path.join(dir, 'accepted.json'), '{}');
  await assert.rejects(readAccepted({ dataDir, project: 'shop', env: 'prod' }), { code: 'accepted-unreadable' });
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  saveAudit, replaceAudit, readAuditFile, auditIdOf, AUDIT_EXTENSIONS,
  listAudits, recordPendingScript, clearPendingScript, pendingScripts,
} from '../../src/engine/audit-store.js';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'ihadrop-audit-'));
const NOW = new Date(2026, 10, 16, 9, 5, 7);
const data = (ref = 'abc') => ({ ref, target: 'x', report: { counts: { ok: 3, changed: 1 } }, at: 'now' });

test('saveAudit twice in the same second gives two ids, private modes', async () => {
  const dataDir = await tmp();
  const a = await saveAudit({ dataDir, project: 'shop', env: 'prod', now: NOW, data: data() });
  const b = await saveAudit({ dataDir, project: 'shop', env: 'prod', now: NOW, data: data() });
  assert.equal(a.id, '2026-11-16_090507');
  assert.equal(b.id, '2026-11-16_090507-2');
  assert.equal(a.file, path.join(dataDir, 'audits', 'shop', 'prod', `${a.id}.json.gz`));
  assert.equal((await fs.stat(a.file)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.dirname(a.file))).mode & 0o777, 0o700);
  assert.equal((await fs.stat(path.join(dataDir, 'audits', 'shop'))).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(zlib.gunzipSync(await fs.readFile(a.file)).toString('utf8')), data());
});

test('saveAudit leaves no temp file and keeps incrementing ids', async () => {
  const dataDir = await tmp();
  const ids = [];
  for (let i = 0; i < 3; i += 1) {
    ids.push((await saveAudit({ dataDir, project: 'shop', env: 'prod', now: NOW, data: data() })).id);
  }
  assert.deepEqual(ids, ['2026-11-16_090507', '2026-11-16_090507-2', '2026-11-16_090507-3']);
  const files = (await fs.readdir(path.join(dataDir, 'audits', 'shop', 'prod'))).sort();
  assert.deepEqual(files, ids.map((id) => `${id}.json.gz`).sort());
});

test('saveAudit skips an id taken by an old .json audit', async () => {
  const dataDir = await tmp();
  const dir = path.join(dataDir, 'audits', 'shop', 'prod');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, '2026-11-16_090507.json'), JSON.stringify(data('old')));
  const b = await saveAudit({ dataDir, project: 'shop', env: 'prod', now: NOW, data: data() });
  assert.equal(b.id, '2026-11-16_090507-2');
});

test('replaceAudit replaces a .json.gz atomically and leaves no temp file', async () => {
  const dataDir = await tmp();
  const a = await saveAudit({ dataDir, project: 'shop', env: 'prod', now: NOW, data: data('one') });
  await replaceAudit({ file: a.file, data: data('two') });
  assert.equal((await readAuditFile(a.file)).ref, 'two');
  assert.deepEqual(await fs.readdir(path.dirname(a.file)), [`${a.id}.json.gz`]);
});

test('readAuditFile reads both formats; auditIdOf and AUDIT_EXTENSIONS', async () => {
  const dataDir = await tmp();
  await fs.writeFile(path.join(dataDir, 'a.json'), JSON.stringify(data('plain')));
  await fs.writeFile(path.join(dataDir, 'b.json.gz'), zlib.gzipSync(JSON.stringify(data('gz'))));
  assert.equal((await readAuditFile(path.join(dataDir, 'a.json'))).ref, 'plain');
  assert.equal((await readAuditFile(path.join(dataDir, 'b.json.gz'))).ref, 'gz');
  assert.deepEqual(AUDIT_EXTENSIONS, ['.json.gz', '.json']);
  assert.equal(auditIdOf('X.json.gz'), 'X');
  assert.equal(auditIdOf('X.json'), 'X');
  assert.equal(auditIdOf('X.txt'), null);
});

test('listAudits reads old .json and new .json.gz, one entry per id preferring .json.gz', async () => {
  const dataDir = await tmp();
  const dir = path.join(dataDir, 'audits', 'shop', 'prod');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, '2026-11-15_100000.json'), JSON.stringify(data('old')));
  await fs.writeFile(path.join(dir, '2026-11-16_100000.json'), JSON.stringify(data('plain')));
  await fs.writeFile(path.join(dir, '2026-11-16_100000.json.gz'), zlib.gzipSync(JSON.stringify(data('gz'))));
  const list = await listAudits({ dataDir, project: 'shop' });
  assert.deepEqual(list.map((x) => [x.id, x.ref]), [['2026-11-16_100000', 'gz'], ['2026-11-15_100000', 'old']]);
});

test('listAudits is newest first across envs', async () => {
  const dataDir = await tmp();
  await saveAudit({ dataDir, project: 'shop', env: 'prod', now: new Date(2026, 10, 16, 9, 0, 0), data: data('r1') });
  await saveAudit({ dataDir, project: 'shop', env: 'stage', now: new Date(2026, 10, 16, 10, 0, 0), data: data('r2') });
  await saveAudit({ dataDir, project: 'shop', env: 'prod', now: new Date(2026, 10, 17, 8, 0, 0), data: data('r3') });
  const list = await listAudits({ dataDir, project: 'shop' });
  assert.deepEqual(list.map((x) => [x.env, x.ref]), [['prod', 'r3'], ['stage', 'r2'], ['prod', 'r1']]);
  assert.deepEqual(list[0].counts, { ok: 3, changed: 1 });
  assert.deepEqual(await listAudits({ dataDir, project: 'none' }), []);
});

test('pending scripts: record, keep two, clear one', async () => {
  const dataDir = await tmp();
  assert.deepEqual(await pendingScripts({ dataDir, project: 'shop', env: 'prod' }), []);
  await recordPendingScript({ dataDir, project: 'shop', env: 'prod', path: '/var/www/example/a.php' });
  await recordPendingScript({ dataDir, project: 'shop', env: 'prod', path: '/var/www/example/b.php' });
  await recordPendingScript({ dataDir, project: 'shop', env: 'prod', path: '/var/www/example/b.php' });
  assert.deepEqual(await pendingScripts({ dataDir, project: 'shop', env: 'prod' }),
    ['/var/www/example/a.php', '/var/www/example/b.php']);
  const pdir = path.join(dataDir, 'audits', 'shop', 'prod', 'pending');
  const files = await fs.readdir(pdir);
  assert.equal(files.length, 2);
  assert.equal((await fs.stat(path.join(pdir, files[0]))).mode & 0o777, 0o600);
  assert.equal((await fs.stat(pdir)).mode & 0o777, 0o700);
  await clearPendingScript({ dataDir, project: 'shop', env: 'prod', path: '/var/www/example/a.php' });
  assert.deepEqual(await pendingScripts({ dataDir, project: 'shop', env: 'prod' }), ['/var/www/example/b.php']);
  await clearPendingScript({ dataDir, project: 'shop', env: 'prod', path: '/nope' });
  assert.deepEqual(await pendingScripts({ dataDir, project: 'shop', env: 'prod' }), ['/var/www/example/b.php']);
});

test('concurrent records are both kept', async () => {
  const dataDir = await tmp();
  await Promise.all([
    recordPendingScript({ dataDir, project: 'shop', env: 'prod', path: '/x/a.php' }),
    recordPendingScript({ dataDir, project: 'shop', env: 'prod', path: '/x/b.php' }),
  ]);
  assert.deepEqual((await pendingScripts({ dataDir, project: 'shop', env: 'prod' })).sort(), ['/x/a.php', '/x/b.php']);
});

test('a garbage or wrong-shape pending entry throws audit-pending-invalid', async () => {
  const dataDir = await tmp();
  await recordPendingScript({ dataDir, project: 'shop', env: 'prod', path: '/x/a.php' });
  const pdir = path.join(dataDir, 'audits', 'shop', 'prod', 'pending');
  await fs.writeFile(path.join(pdir, 'bad.json'), 'not json');
  await assert.rejects(pendingScripts({ dataDir, project: 'shop', env: 'prod' }),
    (e) => e.code === 'audit-pending-invalid' && e.params.file === path.join(pdir, 'bad.json'));
  await fs.writeFile(path.join(pdir, 'bad.json'), '{"path":5}');
  await assert.rejects(pendingScripts({ dataDir, project: 'shop', env: 'prod' }),
    (e) => e.code === 'audit-pending-invalid');
});

test('pending records do not show up as audits', async () => {
  const dataDir = await tmp();
  await recordPendingScript({ dataDir, project: 'shop', env: 'prod', path: '/x/a.php' });
  assert.deepEqual(await listAudits({ dataDir, project: 'shop' }), []);
});

test('invalid project or env is rejected', async () => {
  const dataDir = await tmp();
  await assert.rejects(saveAudit({ dataDir, project: '../x', env: 'prod', now: NOW, data: data() }),
    (e) => e.code === 'audit-path-invalid');
  await assert.rejects(recordPendingScript({ dataDir, project: 'shop', env: 'a/b', path: '/x' }),
    (e) => e.code === 'audit-path-invalid');
  await assert.rejects(pendingScripts({ dataDir, project: 'shop', env: '..' }),
    (e) => e.code === 'audit-path-invalid');
  await assert.rejects(listAudits({ dataDir, project: '../x' }), (e) => e.code === 'audit-path-invalid');
});

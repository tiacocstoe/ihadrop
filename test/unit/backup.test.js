import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBackup, loadBackup, listBackups, isSafeRelPath } from '../../src/engine/backup.js';

async function tmp() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'ihadrop-backup-'));
}

const NOW = new Date(2026, 10, 15, 9, 5, 7); // local time 2026-11-15 09:05:07

test('creates backup dir with timestamp id and 0700 permissions', async () => {
  const dataDir = await tmp();
  const b = await createBackup({ dataDir, project: 'shop', env: 'prod', now: NOW });
  assert.equal(b.id, '2026-11-15_090507');
  assert.equal(b.env, 'prod');
  assert.equal(b.dir, path.join(dataDir, 'backups', 'shop', 'prod', b.id));
  const st = await fs.stat(b.dir);
  assert.equal(st.mode & 0o777, 0o700);
  const parent = await fs.stat(path.join(dataDir, 'backups', 'shop'));
  assert.equal(parent.mode & 0o777, 0o700);
});

test('id collision gets numeric suffix, also across envs', async () => {
  const dataDir = await tmp();
  const a = await createBackup({ dataDir, project: 'shop', env: 'prod', now: NOW });
  const b = await createBackup({ dataDir, project: 'shop', env: 'prod', now: NOW });
  const c = await createBackup({ dataDir, project: 'shop', env: 'stage', now: NOW });
  assert.equal(a.id, '2026-11-15_090507');
  assert.equal(b.id, '2026-11-15_090507-2');
  assert.equal(c.id, '2026-11-15_090507-3');
});

test('saveOriginal stores exact bytes under originals/ including nested and Polish names', async () => {
  const dataDir = await tmp();
  const b = await createBackup({ dataDir, project: 'shop', env: 'prod', now: NOW });
  const buf = Buffer.from([0, 1, 2, 255, 13, 10]);
  const rel = await b.saveOriginal('themes/zażółć/gęślą.tpl', buf);
  assert.equal(rel, 'originals/themes/zażółć/gęślą.tpl');
  const file = path.join(b.dir, 'originals', 'themes', 'zażółć', 'gęślą.tpl');
  assert.deepEqual(await fs.readFile(file), buf);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.dirname(file))).mode & 0o777, 0o700);
  // overwrite
  await b.saveOriginal('themes/zażółć/gęślą.tpl', Buffer.from('new'));
  assert.deepEqual(await fs.readFile(file), Buffer.from('new'));
});

test('isSafeRelPath accepts nested relative paths and rejects unsafe ones', () => {
  for (const ok of ['a.txt', 'themes/zażółć/x.tpl']) assert.equal(isSafeRelPath(ok), true, ok);
  for (const bad of ['', '/a', '../a', 'a/../b', './a', 'a//b', 'a\\b', 'C:/x', 'a:b', 'a\0b', 'a/', null, 5]) {
    assert.equal(isSafeRelPath(bad), false, String(bad));
  }
});

test('saveOriginal rejects absolute and traversal paths', async () => {
  const dataDir = await tmp();
  const b = await createBackup({ dataDir, project: 'shop', env: 'prod', now: NOW });
  for (const bad of ['/etc/passwd', '../x', 'a/../../x', 'a/..', '']) {
    await assert.rejects(
      () => b.saveOriginal(bad, Buffer.from('x')),
      (e) => e.code === 'backup-path-invalid',
      bad,
    );
  }
});

test('saveOriginal rejects backslash, colon and NUL segments', async () => {
  const dataDir = await tmp();
  const b = await createBackup({ dataDir, project: 'shop', env: 'prod', now: NOW });
  for (const bad of ['a\\..\\..\\x', 'C:foo', 'a/b:c', 'a\0b', 'dir\\file']) {
    await assert.rejects(
      () => b.saveOriginal(bad, Buffer.from('x')),
      (e) => e.code === 'backup-path-invalid',
      JSON.stringify(bad),
    );
  }
});

test('createBackup rejects invalid project/env names', async () => {
  const dataDir = await tmp();
  for (const [project, env] of [['../x', 'prod'], ['shop', '../x'], ['shop', 'a/b'], ['', 'prod'], ['shop', '.hidden']]) {
    await assert.rejects(
      () => createBackup({ dataDir, project, env, now: NOW }),
      (e) => e.code === 'backup-path-invalid',
      `${project}|${env}`,
    );
  }
});

test('loadBackup: corrupt or non-object manifest gives backup-manifest-corrupt', async () => {
  const dataDir = await tmp();
  let n = 0;
  for (const content of ['{not json', '[]', '"x"', 'null', '5']) {
    const id = `2026-11-15_00000${n++}`;
    const dir = path.join(dataDir, 'backups', 'shop', 'prod', id);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'manifest.json'), content);
    await assert.rejects(
      () => loadBackup({ dataDir, project: 'shop', ref: id }),
      (e) => e.code === 'backup-manifest-corrupt' && e.params.path === path.join(dir, 'manifest.json'),
      content,
    );
  }
});

test('listBackups tiebreaks equal startedAt by id descending and tolerates missing startedAt', async () => {
  const dataDir = await tmp();
  const t = '2026-11-02T10:00:00.000Z';
  const a = await createBackup({ dataDir, project: 'shop', env: 'prod', now: new Date(2026, 10, 2, 10, 0, 0) });
  const b = await createBackup({ dataDir, project: 'shop', env: 'prod', now: new Date(2026, 10, 2, 10, 0, 1) });
  const c = await createBackup({ dataDir, project: 'shop', env: 'prod', now: new Date(2026, 10, 2, 10, 0, 2) });
  await a.writeManifest({ id: a.id, startedAt: t });
  await b.writeManifest({ id: b.id, startedAt: t });
  await c.writeManifest({ id: c.id });
  const list = await listBackups({ dataDir, project: 'shop' });
  assert.deepEqual(list.map((x) => x.id), [b.id, a.id, c.id]);
});

test('writeManifest is atomic JSON with 0600 and leaves no tmp files', async () => {
  const dataDir = await tmp();
  const b = await createBackup({ dataDir, project: 'shop', env: 'prod', now: NOW });
  await b.writeManifest({ id: b.id, status: 'started' });
  await b.writeManifest({ id: b.id, status: 'done' });
  const file = path.join(b.dir, 'manifest.json');
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).status, 'done');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.deepEqual((await fs.readdir(b.dir)).sort(), ['manifest.json']);
});

test('loadBackup by id and by env/id; ambiguous id across envs is rejected', async () => {
  const dataDir = await tmp();
  const a = await createBackup({ dataDir, project: 'shop', env: 'prod', now: NOW });
  await a.writeManifest({ id: a.id, env: 'prod', status: 'done' });
  const loaded = await loadBackup({ dataDir, project: 'shop', ref: a.id });
  assert.equal(loaded.id, a.id);
  assert.equal(loaded.env, 'prod');
  assert.equal(loaded.dir, a.dir);
  assert.equal(loaded.manifest.status, 'done');
  const byEnv = await loadBackup({ dataDir, project: 'shop', ref: `prod/${a.id}` });
  assert.equal(byEnv.dir, a.dir);

  // same id in another env (created manually)
  const other = path.join(dataDir, 'backups', 'shop', 'stage', a.id);
  await fs.mkdir(other, { recursive: true });
  await fs.writeFile(path.join(other, 'manifest.json'), JSON.stringify({ id: a.id }));
  await assert.rejects(
    () => loadBackup({ dataDir, project: 'shop', ref: a.id }),
    (e) => e.code === 'backup-ambiguous' && e.params.ref === a.id
      && [...e.params.envs].sort().join(',') === 'prod,stage',
  );
  const ok = await loadBackup({ dataDir, project: 'shop', ref: `stage/${a.id}` });
  assert.equal(ok.env, 'stage');
});

test('loadBackup: not found and invalid refs', async () => {
  const dataDir = await tmp();
  for (const ref of ['nope', 'prod/nope', '../x', 'prod/../x', 'a/b/c', '', '/abs']) {
    await assert.rejects(
      () => loadBackup({ dataDir, project: 'shop', ref }),
      (e) => e.code === 'backup-not-found' && e.params.ref === ref,
      ref,
    );
  }
});

test('listBackups sorted newest first and skips dirs without manifest', async () => {
  const dataDir = await tmp();
  const mk = async (env, now, startedAt, withManifest = true) => {
    const b = await createBackup({ dataDir, project: 'shop', env, now });
    if (withManifest) {
      await b.writeManifest({ id: b.id, kind: 'deploy', env, startedAt, status: 'done' });
    }
    return b;
  };
  const older = await mk('prod', new Date(2026, 10, 1, 10, 0, 0), '2026-11-01T10:00:00.000Z');
  const newer = await mk('stage', new Date(2026, 10, 2, 10, 0, 0), '2026-11-02T10:00:00.000Z');
  await mk('prod', new Date(2026, 10, 3, 10, 0, 0), '', false);
  const list = await listBackups({ dataDir, project: 'shop' });
  assert.deepEqual(list.map((x) => x.id), [newer.id, older.id]);
  assert.deepEqual(list[0], {
    id: newer.id, env: 'stage', kind: 'deploy', startedAt: '2026-11-02T10:00:00.000Z', status: 'done',
  });
});

test('listBackups on missing project returns empty list', async () => {
  const dataDir = await tmp();
  assert.deepEqual(await listBackups({ dataDir, project: 'none' }), []);
});

test('appendLog appends JSON lines', async () => {
  const dataDir = await tmp();
  const a = await createBackup({ dataDir, project: 'shop', env: 'prod', now: NOW });
  const b = await createBackup({ dataDir, project: 'shop', env: 'stage', now: NOW });
  await a.appendLog({ id: a.id, status: 'done' });
  await b.appendLog({ id: b.id, status: 'failed', note: 'zażółć' });
  const file = path.join(dataDir, 'backups', 'shop', 'deploys.jsonl');
  const lines = (await fs.readFile(file, 'utf8')).trimEnd().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines, [
    { id: a.id, status: 'done' },
    { id: b.id, status: 'failed', note: 'zażółć' },
  ]);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

// --- fix3 M5: durability (fsync) ---

const label = (p) => {
  const name = path.basename(p);
  return name.startsWith('.manifest.json.tmp-') ? 'tmp' : name;
};

/**
 * fs/promises wrapper that records write, file sync, rename and directory
 * sync in order. `dirSyncError` makes every directory sync fail with that code.
 */
function tracingFs(events, { dirSyncError } = {}) {
  const wrap = (handle, p) => ({
    async writeFile(data) {
      events.push(`write:${label(p)}`);
      return handle.writeFile(data);
    },
    async sync() {
      const isDir = (await handle.stat()).isDirectory();
      if (isDir && dirSyncError) throw Object.assign(new Error(`fsync ${dirSyncError}`), { code: dirSyncError });
      events.push(`${isDir ? 'dirsync' : 'sync'}:${label(p)}`);
      return handle.sync();
    },
    stat: () => handle.stat(),
    close: () => handle.close(),
  });
  return {
    ...fs,
    open: async (p, ...rest) => wrap(await fs.open(p, ...rest), p),
    async rename(from, to) {
      events.push(`rename:${label(from)}->${label(to)}`);
      return fs.rename(from, to);
    },
  };
}

const after = (events, a, b) => {
  assert.ok(events.includes(a), `${a} missing in ${events}`);
  assert.ok(events.includes(b), `${b} missing in ${events}`);
  assert.ok(events.indexOf(a) < events.indexOf(b), `${a} before ${b}: ${events}`);
};

test('fix3 M5: writeManifest writes, syncs the tmp file, renames, then syncs the directory', async () => {
  const dataDir = await tmp();
  const events = [];
  const b = await createBackup({ dataDir, project: 'shop', env: 'prod', now: NOW, fsImpl: tracingFs(events), platform: 'linux' });
  events.length = 0;
  await b.writeManifest({ id: b.id, status: 'started' });
  assert.deepEqual(events, ['write:tmp', 'sync:tmp', `rename:tmp->manifest.json`, `dirsync:${b.id}`]);
  const file = path.join(b.dir, 'manifest.json');
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { id: b.id, status: 'started' });
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test('fix3 M5: saveOriginal syncs the file and its directories before returning', async () => {
  const dataDir = await tmp();
  const events = [];
  const b = await createBackup({ dataDir, project: 'shop', env: 'prod', now: NOW, fsImpl: tracingFs(events), platform: 'linux' });
  events.length = 0;
  const rel = await b.saveOriginal('modules/x/a.php', Buffer.from('old'));
  assert.equal(rel, 'originals/modules/x/a.php');
  after(events, 'write:a.php', 'sync:a.php');
  after(events, 'sync:a.php', 'dirsync:x');
  // newly created directories are made durable in their parents too
  for (const d of ['modules', 'originals', b.id]) assert.ok(events.includes(`dirsync:${d}`), `${d}: ${events}`);
  const file = path.join(b.dir, 'originals', 'modules', 'x', 'a.php');
  assert.equal(await fs.readFile(file, 'utf8'), 'old');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test('fix3 M5: appendLog syncs after appending', async () => {
  const dataDir = await tmp();
  const events = [];
  const b = await createBackup({ dataDir, project: 'shop', env: 'prod', now: NOW, fsImpl: tracingFs(events), platform: 'linux' });
  events.length = 0;
  await b.appendLog({ id: b.id });
  await b.appendLog({ id: b.id, n: 2 });
  assert.deepEqual(events, ['write:deploys.jsonl', 'sync:deploys.jsonl', 'write:deploys.jsonl', 'sync:deploys.jsonl']);
  const file = path.join(dataDir, 'backups', 'shop', 'deploys.jsonl');
  assert.equal((await fs.readFile(file, 'utf8')).trimEnd().split('\n').length, 2);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test('fix3 M5: an unsupported directory sync (EINVAL, EPERM, EISDIR, ENOTSUP) does not fail the write', async () => {
  for (const code of ['EINVAL', 'EPERM', 'EISDIR', 'ENOTSUP']) {
    const dataDir = await tmp();
    const events = [];
    const b = await createBackup({
      dataDir, project: 'shop', env: 'prod', now: NOW, fsImpl: tracingFs(events, { dirSyncError: code }), platform: 'linux',
    });
    await b.writeManifest({ id: b.id });
    await b.saveOriginal('a.php', Buffer.from('x'));
    assert.ok(events.includes('sync:tmp') && events.includes('sync:a.php'), code);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(b.dir, 'manifest.json'), 'utf8')), { id: b.id });
  }
});

test('fix3 M5: any other directory sync error fails the write', async () => {
  const dataDir = await tmp();
  const b = await createBackup({
    dataDir, project: 'shop', env: 'prod', now: NOW, fsImpl: tracingFs([], { dirSyncError: 'EIO' }), platform: 'linux',
  }).catch((err) => err);
  // the backup directory itself is synced into its parent at creation
  assert.equal(b.code, 'EIO');
});

test('fix3 M5: on win32 the directory sync is skipped, the file sync is not', async () => {
  const dataDir = await tmp();
  const events = [];
  const b = await createBackup({ dataDir, project: 'shop', env: 'prod', now: NOW, fsImpl: tracingFs(events), platform: 'win32' });
  await b.writeManifest({ id: b.id });
  await b.saveOriginal('a.php', Buffer.from('x'));
  assert.ok(events.includes('sync:tmp') && events.includes('sync:a.php'), String(events));
  assert.ok(!events.some((e) => e.startsWith('dirsync:')), String(events));
});

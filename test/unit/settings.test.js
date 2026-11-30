import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { configDir } from '../../src/dirs.js';
import { validateProjectConfig } from '../../src/config.js';
import { GLOBAL_FILE, logsEnabled, readGlobalSettings, setLogs } from '../../src/settings.js';

async function setup({ priv = null, global = null } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'ihadrop-set-'));
  const ctx = { homeDir: path.join(root, 'home'), env: {}, platform: 'linux' };
  const dir = configDir(ctx);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const privFile = path.join(dir, 'example-shop.json');
  const globalFile = path.join(dir, GLOBAL_FILE);
  if (priv !== null) {
    await writeFile(privFile, typeof priv === 'string' ? priv : JSON.stringify(priv, null, 2));
    await chmod(privFile, 0o600);
  }
  if (global !== null) {
    await writeFile(globalFile, typeof global === 'string' ? global : JSON.stringify(global));
    await chmod(globalFile, 0o600);
  }
  return { ctx, dir, privFile, globalFile, root };
}

const PRIV = { language: 'pl', environments: { stage: { username: 'deploy' } } };

test('GLOBAL_FILE is _global.json', () => {
  assert.equal(GLOBAL_FILE, '_global.json');
});

test('readGlobalSettings: missing file is {}', async () => {
  const { ctx } = await setup();
  assert.deepEqual(await readGlobalSettings(ctx), {});
});

test('readGlobalSettings: unknown key is config-invalid', async () => {
  const { ctx } = await setup({ global: { colour: 'red' } });
  await assert.rejects(readGlobalSettings(ctx), { code: 'config-invalid' });
});

test('readGlobalSettings: invalid JSON and non-boolean logs are config-invalid', async () => {
  let s = await setup({ global: '{nope' });
  await assert.rejects(readGlobalSettings(s.ctx), { code: 'config-invalid' });
  s = await setup({ global: { logs: 'no' } });
  await assert.rejects(readGlobalSettings(s.ctx), { code: 'config-invalid' });
});

test('readGlobalSettings: too open file is private-config-permissions', async () => {
  const { ctx, globalFile } = await setup({ global: { logs: false } });
  await chmod(globalFile, 0o644);
  await assert.rejects(readGlobalSettings(ctx), { code: 'private-config-permissions' });
});

test('logsEnabled precedence', async () => {
  let s = await setup({ priv: { ...PRIV, logs: false }, global: { logs: true } });
  assert.equal(await logsEnabled({ project: 'example-shop', ...s.ctx }), false);
  s = await setup({ priv: { ...PRIV, logs: true }, global: { logs: false } });
  assert.equal(await logsEnabled({ project: 'example-shop', ...s.ctx }), true);
  s = await setup({ priv: PRIV, global: { logs: false } });
  assert.equal(await logsEnabled({ project: 'example-shop', ...s.ctx }), false);
  s = await setup({ priv: PRIV });
  assert.equal(await logsEnabled({ project: 'example-shop', ...s.ctx }), true);
  s = await setup();
  assert.equal(await logsEnabled({ project: 'example-shop', ...s.ctx }), true);
});

test('logsEnabled: private logs of the wrong type is config-invalid', async () => {
  const s = await setup({ priv: { ...PRIV, logs: 'no' } });
  await assert.rejects(logsEnabled({ project: 'example-shop', ...s.ctx }), { code: 'config-invalid' });
});

test('setLogs all replaces an invalid _global.json and reports it', async () => {
  for (const bad of ['{nope', { colour: 'red' }, { logs: 'no' }]) {
    const s = await setup({ global: bad });
    const res = await setLogs({ value: true, scope: 'all', ...s.ctx });
    assert.equal(res.replaced, true);
    assert.deepEqual(JSON.parse(await readFile(s.globalFile, 'utf8')), { logs: true });
    assert.deepEqual((await readdir(s.dir)).sort(), [GLOBAL_FILE]);
  }
  const s = await setup({ global: { logs: false } });
  assert.equal((await setLogs({ value: true, scope: 'all', ...s.ctx })).replaced, false);
  const t = await setup({ global: { logs: false } });
  await chmod(t.globalFile, 0o644);
  assert.equal((await setLogs({ value: true, scope: 'all', ...t.ctx })).replaced, true);
  assert.equal((await stat(t.globalFile)).mode & 0o777, 0o600);
});

test('setLogs project still fails on an invalid private file', async () => {
  const s = await setup({ priv: '{nope' });
  await assert.rejects(setLogs({ value: true, scope: 'project', project: 'example-shop', ...s.ctx }), { code: 'config-invalid' });
});

test('setLogs project keeps other keys and their order, mode 0600', async () => {
  const s = await setup({ priv: PRIV });
  const res = await setLogs({ value: false, scope: 'project', project: 'example-shop', ...s.ctx });
  assert.equal(res.file, s.privFile);
  const obj = JSON.parse(await readFile(s.privFile, 'utf8'));
  assert.deepEqual(Object.keys(obj), ['language', 'environments', 'logs']);
  assert.equal(obj.language, 'pl');
  assert.deepEqual(obj.environments, PRIV.environments);
  assert.equal(obj.logs, false);
  assert.equal((await stat(s.privFile)).mode & 0o777, 0o600);
  assert.equal(await logsEnabled({ project: 'example-shop', ...s.ctx }), false);
  // an existing logs key is changed in place
  await setLogs({ value: true, scope: 'project', project: 'example-shop', ...s.ctx });
  assert.deepEqual(Object.keys(JSON.parse(await readFile(s.privFile, 'utf8'))), ['language', 'environments', 'logs']);
  assert.equal(await logsEnabled({ project: 'example-shop', ...s.ctx }), true);
  assert.deepEqual((await readdir(s.dir)).filter((n) => n.includes('.tmp-')), []);
});

test('setLogs project without a private file throws and creates nothing', async () => {
  const s = await setup();
  await assert.rejects(
    setLogs({ value: false, scope: 'project', project: 'example-shop', ...s.ctx }),
    { code: 'settings-private-missing' },
  );
  assert.deepEqual(await readdir(s.dir), []);
});

test('setLogs all creates _global.json with 0600 in a 0700 dir', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ihadrop-set-'));
  const ctx = { homeDir: path.join(root, 'home'), env: {}, platform: 'linux' };
  const res = await setLogs({ value: false, scope: 'all', ...ctx });
  assert.equal(res.file, path.join(configDir(ctx), GLOBAL_FILE));
  assert.equal((await stat(res.file)).mode & 0o777, 0o600);
  assert.equal((await stat(configDir(ctx))).mode & 0o777, 0o700);
  assert.deepEqual(await readGlobalSettings(ctx), { logs: false });
  await setLogs({ value: true, scope: 'all', ...ctx });
  assert.deepEqual(await readGlobalSettings(ctx), { logs: true });
});

test('a project named _global is impossible', () => {
  assert.throws(
    () => validateProjectConfig({
      project: '_global',
      environments: { stage: { host: 'stage.example.com', webroot: '/var/www/example', branch: 'main' } },
    }, { path: 'p' }),
    { code: 'config-invalid' },
  );
});

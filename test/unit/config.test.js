import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertPrivatePermissions, loadConfig, loadProjectConfig, validatePrivateConfig, validateProjectConfig } from '../../src/config.js';
import { configDir, dataDir } from '../../src/dirs.js';

const projectJson = (over = {}) => ({
  project: 'example-shop',
  environments: {
    stage: { host: 'stage.example.com', webroot: '/var/www/example', branch: 'develop' },
    prod: { host: 'example.com', webroot: '/var/www/example', branch: 'main', confirmWord: 'PROD', url: 'https://example.com' },
  },
  ...over,
});

const privateJson = (over = {}) => ({
  language: 'pl',
  environments: {
    stage: { host: 'override.example.com', username: 'deploy', privateKey: '~/.ssh/id_example' },
    prod: { username: 'deploy', allowNonInteractive: true },
  },
  ...over,
});

async function setup({ project = projectJson(), priv = privateJson(), mode = 0o600, platform = 'linux' } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'ihadrop-cfg-'));
  const repoRoot = path.join(root, 'repo');
  const homeDir = path.join(root, 'home');
  await mkdir(repoRoot);
  await mkdir(homeDir);
  if (project !== null) await writeFile(path.join(repoRoot, '.ihadrop.json'), typeof project === 'string' ? project : JSON.stringify(project));
  const ctx = { repoRoot, homeDir, env: {}, platform };
  const dir = configDir(ctx);
  if (priv !== null) {
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, 'example-shop.json');
    await writeFile(file, JSON.stringify(priv));
    await chmod(file, mode);
  }
  return { ...ctx, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function rejectsWith(promise, code, params) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code);
    if (params) assert.deepEqual({ ...err.params, ...params }, err.params);
    return true;
  });
}

test('merges project and private config with defaults', async () => {
  const s = await setup();
  try {
    const cfg = await loadConfig({ ...s, envName: 'stage' });
    assert.equal(cfg.project, 'example-shop');
    assert.equal(cfg.localRoot, '.');
    assert.deepEqual(cfg.exclude, []);
    assert.equal(cfg.language, 'pl');
    assert.equal(cfg.privatePath, path.join(s.homeDir, '.config', 'ihadrop', 'example-shop.json'));
    assert.equal(cfg.env.name, 'stage');
    assert.equal(cfg.env.host, 'override.example.com');
    assert.equal(cfg.env.port, 22);
    assert.equal(cfg.env.protocol, 'sftp');
    assert.equal(cfg.env.confirmWord, 'stage');
    assert.equal(cfg.env.branch, 'develop');
    assert.equal(cfg.env.username, 'deploy');
    assert.equal(cfg.env.privateKey, path.join(s.homeDir, '.ssh/id_example'));
    assert.equal(cfg.env.allowNonInteractive, false);
    const prod = await loadConfig({ ...s, envName: 'prod' });
    assert.equal(prod.env.confirmWord, 'PROD');
    assert.equal(prod.env.url, 'https://example.com');
    assert.equal(prod.env.allowNonInteractive, true);
  } finally {
    await s.cleanup();
  }
});

test('missing and malformed project file', async () => {
  const s = await setup({ project: null });
  const bad = await setup({ project: '{nope' });
  try {
    await rejectsWith(loadProjectConfig(s.repoRoot), 'config-missing');
    await rejectsWith(loadProjectConfig(bad.repoRoot), 'config-invalid');
  } finally {
    await s.cleanup();
    await bad.cleanup();
  }
});

test('unknown environment lists known ones', async () => {
  const s = await setup();
  try {
    await rejectsWith(loadConfig({ ...s, envName: 'nope' }), 'env-unknown', { name: 'nope', known: 'stage, prod' });
  } finally {
    await s.cleanup();
  }
});

test('rejects secret field in project file', async () => {
  const p = projectJson();
  p.environments.stage.password = 'x';
  const s = await setup({ project: p });
  try {
    await rejectsWith(loadConfig({ ...s, envName: 'stage' }), 'secret-in-project', { key: 'password' });
  } finally {
    await s.cleanup();
  }
});

test('secret scan covers any nesting level including arrays', () => {
  const nested = projectJson({ extra: { deep: [{ ok: 1 }, { passphrase: 'x' }] } });
  assert.throws(() => validateProjectConfig(nested, { path: 'p' }), { code: 'secret-in-project', params: { key: 'passphrase' } });
  for (const key of ['username', 'user', 'privateKey']) {
    const p = projectJson();
    p.environments.prod[key] = 'v';
    assert.throws(() => validateProjectConfig(p, { path: 'p' }), { code: 'secret-in-project' });
  }
});

test('allowNonInteractive in project file is invalid', () => {
  const p = projectJson();
  p.environments.stage.allowNonInteractive = true;
  assert.throws(() => validateProjectConfig(p, { path: 'p' }), { code: 'config-invalid' });
});

test('rejects private file readable by group/others', async () => {
  const s = await setup({ mode: 0o640 });
  try {
    await rejectsWith(loadConfig({ ...s, envName: 'stage' }), 'private-config-permissions');
  } finally {
    await s.cleanup();
  }
});

test('assertPrivatePermissions: rejects group/other bits on linux, skips on win32', () => {
  for (const mode of [0o640, 0o604, 0o644, 0o660, 0o777]) {
    assert.throws(() => assertPrivatePermissions(mode, 'linux', 'p'), { code: 'private-config-permissions', params: { path: 'p' } });
  }
  for (const mode of [0o600, 0o400, 0o700]) {
    assert.doesNotThrow(() => assertPrivatePermissions(mode, 'linux', 'p'));
  }
  for (const mode of [0o644, 0o777, 0o600]) {
    assert.doesNotThrow(() => assertPrivatePermissions(mode, 'win32', 'p'));
  }
});

test('missing private file', async () => {
  const s = await setup({ priv: null });
  try {
    await rejectsWith(loadConfig({ ...s, envName: 'stage' }), 'private-config-missing');
  } finally {
    await s.cleanup();
  }
});

test('private config: missing username and missing env entry', async () => {
  const s = await setup({ priv: privateJson({ environments: { stage: { host: 'h.example.com' } } }) });
  const t = await setup({ priv: privateJson({ environments: { prod: { username: 'deploy' } } }) });
  try {
    // round 4 U3: dedicated codes
    await rejectsWith(loadConfig({ ...s, envName: 'stage' }), 'private-field-missing', { env: 'stage', field: 'username' });
    await rejectsWith(loadConfig({ ...t, envName: 'stage' }), 'private-env-missing', { env: 'stage' });
  } finally {
    await s.cleanup();
    await t.cleanup();
  }
});

test('rejects password for sftp', async () => {
  const s = await setup({ priv: privateJson({ environments: { stage: { username: 'deploy', password: 'x' } } }) });
  try {
    await rejectsWith(loadConfig({ ...s, envName: 'stage' }), 'password-not-allowed');
  } finally {
    await s.cleanup();
  }
});

const ftpProject = (protocol, over = {}) => {
  const p = projectJson();
  p.environments.stage = { ...p.environments.stage, protocol, ...over };
  return p;
};

test('ftp and ftps default to port 21, sftp to 22', () => {
  for (const protocol of ['ftp', 'ftps']) {
    const cfg = validateProjectConfig(ftpProject(protocol), { path: 'p' });
    assert.equal(cfg.environments.stage.port, 21);
  }
  assert.equal(validateProjectConfig(projectJson(), { path: 'p' }).environments.stage.port, 22);
  assert.equal(validateProjectConfig(ftpProject('ftps', { port: 2121 }), { path: 'p' }).environments.stage.port, 2121);
});

test('connections defaults to 3 for ftp/ftps and must be an integer 1-10', () => {
  assert.equal(validateProjectConfig(ftpProject('ftps'), { path: 'p' }).environments.stage.connections, 3);
  assert.equal(validateProjectConfig(ftpProject('ftp'), { path: 'p' }).environments.stage.connections, 3);
  for (const ok of [1, 10]) {
    assert.equal(validateProjectConfig(ftpProject('ftps', { connections: ok }), { path: 'p' }).environments.stage.connections, ok);
  }
  for (const bad of [0, 11, 2.5, '3']) {
    assert.throws(() => validateProjectConfig(ftpProject('ftps', { connections: bad }), { path: 'p' }), (err) => {
      assert.equal(err.code, 'config-invalid');
      assert.match(err.params.detail, /environments\.stage\.connections/);
      return true;
    });
  }
});

test('connections is rejected for sftp', () => {
  const p = projectJson();
  p.environments.stage.connections = 2;
  assert.throws(() => validateProjectConfig(p, { path: 'p' }), (err) => {
    assert.equal(err.code, 'config-invalid');
    assert.match(err.params.detail, /environments\.stage\.connections/);
    return true;
  });
  assert.equal(validateProjectConfig(projectJson(), { path: 'p' }).environments.stage.connections, undefined);
});

test('privateKey is rejected for ftp/ftps', () => {
  for (const protocol of ['ftp', 'ftps']) {
    const project = validateProjectConfig(ftpProject(protocol), { path: 'p' });
    const priv = { environments: { stage: { username: 'deploy', privateKey: '/home/u/.ssh/id' } } };
    assert.throws(() => validatePrivateConfig(priv, { path: 'priv', project }), (err) => {
      assert.equal(err.code, 'config-invalid');
      assert.match(err.params.detail, /environments\.stage\.privateKey/);
      return true;
    });
  }
});

test('password is allowed for ftps', () => {
  const project = validateProjectConfig(ftpProject('ftps'), { path: 'p' });
  const priv = validatePrivateConfig({ environments: { stage: { username: 'deploy', password: 'secret' } } }, { path: 'priv', project });
  assert.equal(priv.environments.stage.password, 'secret');
});

test('loadConfig accepts ftps: connections and password are passed through', async () => {
  const s = await setup({
    project: ftpProject('ftps'),
    priv: privateJson({ environments: { stage: { username: 'deploy', password: 'secret' } } }),
  });
  try {
    const cfg = await loadConfig({ ...s, envName: 'stage' });
    assert.equal(cfg.env.protocol, 'ftps');
    assert.equal(cfg.env.port, 21);
    assert.equal(cfg.env.connections, 3);
    assert.equal(cfg.env.password, 'secret');
    assert.equal(cfg.env.passwordFile, cfg.privatePath);
  } finally {
    await s.cleanup();
  }
});

test('unknown protocol is invalid', () => {
  const p = projectJson();
  p.environments.stage.protocol = 'scp';
  assert.throws(() => validateProjectConfig(p, { path: 'p' }), { code: 'config-invalid' });
});

test('prototype keys are never taken for environments', async () => {
  const s = await setup();
  try {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      await rejectsWith(loadConfig({ ...s, envName: name }), 'env-unknown', { name });
    }
  } finally {
    await s.cleanup();
  }
  const project = validateProjectConfig(projectJson(), { path: 'p' });
  const priv = validatePrivateConfig(
    { environments: { constructor: { username: 'deploy' }, stage: { username: 'deploy' } } },
    { path: 'p', project },
  );
  assert.equal(Object.hasOwn(priv.environments, 'constructor'), false);
  assert.equal(priv.environments.stage.username, 'deploy');
});

test('confirmWord with leading or trailing whitespace is invalid', () => {
  for (const bad of [' prod', 'prod ', '\tprod', 'prod\n']) {
    const p = projectJson();
    p.environments.prod.confirmWord = bad;
    assert.throws(() => validateProjectConfig(p, { path: 'p' }), { code: 'config-invalid' }, JSON.stringify(bad));
  }
  const p = projectJson();
  p.environments.prod.confirmWord = 'go live';
  assert.equal(validateProjectConfig(p, { path: 'p' }).environments.prod.confirmWord, 'go live');
});

test('localRoot with a backslash and webroot / are invalid', () => {
  for (const bad of ['public\\html', '..\\x']) {
    const p = projectJson();
    p.localRoot = bad;
    assert.throws(() => validateProjectConfig(p, { path: 'p' }), { code: 'config-invalid' }, bad);
  }
  for (const bad of ['/', '//', '/./', '/x/..']) {
    const p = projectJson();
    p.environments.stage.webroot = bad;
    assert.throws(() => validateProjectConfig(p, { path: 'p' }), { code: 'config-invalid' }, bad);
  }
});

test('env named rollback is rejected', () => {
  const p = projectJson();
  p.environments.rollback = { host: 'h.example.com', webroot: '/var/www/example', branch: 'main' };
  assert.throws(() => validateProjectConfig(p, { path: 'p' }), { code: 'env-name-reserved' });
});

test('env named audit is rejected', () => {
  const p = projectJson();
  p.environments.audit = { host: 'h.example.com', webroot: '/var/www/example', branch: 'main' };
  assert.throws(() => validateProjectConfig(p, { path: 'p' }), (e) => e.code === 'env-name-reserved' && e.params.name === 'audit');
});

test('auditExclude (project) and php (environment) are read; invalid values are rejected', async () => {
  const project = projectJson({ auditExclude: ['/img', '/var'] });
  project.environments.prod.php = '/usr/local/php81/bin/php';
  const s = await setup({ project });
  try {
    const prod = await loadConfig({ ...s, envName: 'prod' });
    assert.deepEqual(prod.auditExclude, ['/img', '/var']);
    assert.equal(prod.env.php, '/usr/local/php81/bin/php');
    const stage = await loadConfig({ ...s, envName: 'stage' });
    assert.equal(stage.env.php, undefined);
  } finally {
    await s.cleanup();
  }
  assert.deepEqual(validateProjectConfig(projectJson(), { path: 'p' }).auditExclude, []);
  for (const bad of [{ auditExclude: '/img' }, { auditExclude: [1] }]) {
    assert.throws(() => validateProjectConfig(projectJson(bad), { path: 'p' }), { code: 'config-invalid' });
  }
  for (const php of ['', 5]) {
    const p = projectJson();
    p.environments.stage.php = php;
    assert.throws(() => validateProjectConfig(p, { path: 'p' }), { code: 'config-invalid' });
  }
});

test('localRoot must be relative and stay inside the repo', () => {
  for (const bad of ['/x', '/', '../x', 'a/../../x', '..']) {
    const p = projectJson();
    p.localRoot = bad;
    assert.throws(() => validateProjectConfig(p, { path: 'p' }), { code: 'config-invalid' }, bad);
  }
  for (const ok of ['.', './public_html', 'public_html/', 'a/b']) {
    const p = projectJson();
    p.localRoot = ok;
    assert.equal(validateProjectConfig(p, { path: 'p' }).localRoot, ok);
  }
});

test('project and environment names, required fields, webroot', () => {
  const v = (mut) => {
    const p = projectJson();
    mut(p);
    return () => validateProjectConfig(p, { path: 'p' });
  };
  assert.throws(v((p) => { p.project = '-bad'; }), { code: 'config-invalid' });
  assert.throws(v((p) => { p.environments['bad name'] = p.environments.stage; }), { code: 'config-invalid' });
  // round 4 U4: a missing required field has its own code naming env and field
  assert.throws(v((p) => { delete p.environments.stage.host; }), { code: 'env-field-missing' });
  assert.throws(v((p) => { delete p.environments.stage.branch; }), { code: 'env-field-missing' });
  assert.throws(v((p) => { p.environments.stage.host = 42; }), { code: 'config-invalid' });
  assert.throws(v((p) => { p.environments.stage.webroot = 'relative/dir'; }), { code: 'config-invalid' });
  assert.throws(v((p) => { p.environments.stage.port = 0; }), { code: 'config-invalid' });
});

test('unknown keys are rejected in both files, naming the key', () => {
  const rejects = (fn, key) => assert.throws(fn, (err) => err.code === 'config-invalid'
    && err.params.detail.includes(`unknown key "${key}"`));
  const stage = projectJson().environments.stage;
  rejects(() => validateProjectConfig(projectJson({ excludes: ['.env'] }), { path: 'p' }), 'excludes');
  rejects(() => validateProjectConfig(projectJson({ environments: { stage: { ...stage, webRoot: '/x' } } }), { path: 'p' }),
    'environments.stage.webRoot');
  const project = validateProjectConfig(projectJson(), { path: 'p' });
  const ctx = { path: 'p', project, homeDir: '/home/example' };
  rejects(() => validatePrivateConfig({ lang: 'pl', environments: {} }, ctx), 'lang');
  rejects(() => validatePrivateConfig({ environments: { stage: { username: 'deploy', privatekey: '~/k' } } }, ctx),
    'environments.stage.privatekey');
  // an environment of another project is still ignored as a whole
  assert.deepEqual(validatePrivateConfig({ environments: { other: { whatever: 1 } } }, ctx).environments, {});
});

test('private logs must be a boolean and is returned', () => {
  const project = validateProjectConfig(projectJson(), { path: 'p' });
  const ctx = { path: 'p', project, homeDir: '/home/example' };
  assert.throws(() => validatePrivateConfig({ logs: 'no', environments: {} }, ctx), { code: 'config-invalid' });
  assert.equal(validatePrivateConfig({ logs: false, environments: {} }, ctx).logs, false);
  assert.equal(validatePrivateConfig({ environments: {} }, ctx).logs, undefined);
});

test('validators are pure and fill defaults', () => {
  const project = validateProjectConfig(projectJson(), { path: 'p' });
  assert.equal(project.environments.stage.port, 22);
  assert.equal(project.environments.stage.confirmWord, 'stage');
  const priv = validatePrivateConfig(
    { environments: { stage: { username: 'deploy', privateKey: '~' }, other: { username: 'x' } } },
    { path: 'p', project, homeDir: '/home/example' },
  );
  assert.equal(priv.environments.stage.privateKey, '/home/example');
  assert.equal(priv.environments.stage.allowNonInteractive, false);
  assert.equal(priv.environments.other, undefined);
  assert.equal(priv.language, undefined);
});

test('privateKey expands only ~ and ~/', () => {
  const project = validateProjectConfig(projectJson(), { path: 'p' });
  const key = (k) => validatePrivateConfig(
    { environments: { stage: { username: 'deploy', privateKey: k } } },
    { path: 'p', project, homeDir: '/home/example' },
  ).environments.stage.privateKey;
  assert.equal(key('~/.ssh/k'), path.join('/home/example', '.ssh/k'));
  assert.equal(key('/abs/k'), '/abs/k');
  assert.equal(key('C:\\Users\\example\\.ssh\\k'), 'C:\\Users\\example\\.ssh\\k');
  // a relative path would depend on the current directory: refused
  for (const rel of ['~other/k', 'keys/k', './k']) {
    assert.throws(() => key(rel), (err) => err.code === 'config-invalid' && err.params.detail.includes('privateKey must be an absolute path'));
  }
});

test('configDir/dataDir honour XDG and Windows variables', () => {
  const homeDir = '/home/example';
  assert.equal(configDir({ homeDir, env: {}, platform: 'linux' }), '/home/example/.config/ihadrop');
  assert.equal(configDir({ homeDir, env: { XDG_CONFIG_HOME: '/x/cfg' }, platform: 'linux' }), '/x/cfg/ihadrop');
  assert.equal(dataDir({ homeDir, env: {}, platform: 'linux' }), '/home/example/.local/share/ihadrop');
  assert.equal(dataDir({ homeDir, env: { XDG_DATA_HOME: '/x/data' }, platform: 'linux' }), '/x/data/ihadrop');
  assert.equal(configDir({ homeDir: 'C:\\Users\\example', env: { APPDATA: 'C:\\Users\\example\\AppData\\Roaming' }, platform: 'win32' }), 'C:\\Users\\example\\AppData\\Roaming\\ihadrop');
  assert.equal(dataDir({ homeDir: 'C:\\Users\\example', env: { LOCALAPPDATA: 'C:\\L' }, platform: 'win32' }), 'C:\\L\\ihadrop');
});

test('envs named like a command are rejected (init, env, prune, config, scan)', () => {
  for (const name of ['init', 'env', 'prune', 'config', 'scan', 'fetch']) {
    const p = projectJson();
    p.environments[name] = { host: 'h.example.com', webroot: '/var/www/example', branch: 'main' };
    assert.throws(() => validateProjectConfig(p, { path: 'p' }), (e) => e.code === 'env-name-reserved' && e.params.name === name);
  }
});

test('passwordCommand: accepted for sftp, ftp and ftps; ~/ expanded in argv[0] only', () => {
  for (const protocol of ['sftp', 'ftp', 'ftps']) {
    const project = validateProjectConfig(ftpProject(protocol), { path: 'p' });
    const priv = validatePrivateConfig(
      { environments: { stage: { username: 'deploy', passwordCommand: ['~/bin/pw', '~/x'] } } },
      { path: 'priv', project, homeDir: '/home/u' },
    );
    assert.deepEqual(priv.environments.stage.passwordCommand, [path.join('/home/u', 'bin/pw'), '~/x']);
  }
});

test('passwordCommand: must be a non-empty array of non-empty strings', () => {
  const project = validateProjectConfig(ftpProject('ftps'), { path: 'p' });
  for (const value of ['pass show x', [], ['pass', ''], ['pass', 1]]) {
    const priv = { environments: { stage: { username: 'deploy', passwordCommand: value } } };
    assert.throws(() => validatePrivateConfig(priv, { path: 'priv', project }), (err) => {
      assert.equal(err.code, 'config-invalid');
      assert.match(err.params.detail, /environments\.stage\.passwordCommand must be/);
      return true;
    });
  }
});

test('passwordCommand together with password is refused', () => {
  const project = validateProjectConfig(ftpProject('ftp'), { path: 'p' });
  const priv = { environments: { stage: { username: 'deploy', password: 'secret', passwordCommand: ['pass'] } } };
  assert.throws(() => validatePrivateConfig(priv, { path: 'priv', project }), (err) => {
    assert.equal(err.code, 'config-invalid');
    assert.match(err.params.detail, /password and passwordCommand cannot be used together/);
    return true;
  });
});

test('passwordCommand in the project file is a secret field', () => {
  const p = projectJson();
  p.environments.stage.passwordCommand = ['pass', 'show', 'x'];
  assert.throws(() => validateProjectConfig(p, { path: 'p' }), { code: 'secret-in-project', params: { key: 'passwordCommand' } });
});

test('loadConfig passes passwordCommand through', async () => {
  const s = await setup({
    priv: privateJson({ environments: { stage: { username: 'deploy', passwordCommand: ['pass', 'show', 'example/stage'] } } }),
  });
  try {
    const cfg = await loadConfig({ ...s, envName: 'stage' });
    assert.deepEqual(cfg.env.passwordCommand, ['pass', 'show', 'example/stage']);
  } finally {
    await s.cleanup();
  }
});

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generateKeyPair } from '../helpers/keys.js';
import { connectSftp } from '../../src/transport/sftp.js';
import { createConnect } from '../../src/transport/index.js';
import { formatEntry } from '../../src/transport/known-hosts.js';
import { runDeploy } from '../../src/engine/deploy.js';
import { runRollback } from '../../src/engine/rollback.js';
import { loadBackup } from '../../src/engine/backup.js';
import { IhadropError } from '../../src/errors.js';
import { makeRepo } from '../helpers/repo.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';
import { PASSPHRASE, PASSWORD, PASSWORD_USER, startSftp } from './helpers/sftp-container.js';

const NOW = new Date(2026, 10, 15, 12, 0, 0);
let srv;
const temps = [];

before(async () => {
  srv = await startSftp();
});

after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
  if (srv) await srv.stop();
});

async function tempDir(prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

const knownHostsOf = (home) => path.join(home, '.ssh', 'known_hosts');

/** Temp HOME whose known_hosts already trusts the container. */
async function trustedHome() {
  const home = await tempDir('ihadrop-home-');
  await mkdir(path.join(home, '.ssh'), { mode: 0o700 });
  await writeFile(knownHostsOf(home), `${formatEntry(srv.host, srv.port, 'ssh-ed25519', srv.hostKeyB64)}\n`);
  return home;
}

function connect(home, ui, overrides = {}) {
  return connectSftp({
    host: srv.host,
    port: srv.port,
    username: srv.username,
    privateKey: srv.privateKeyPath,
    knownHostsPath: knownHostsOf(home),
    ui,
    env: {}, // never the developer's SSH agent
    platform: 'linux',
    ...overrides,
  });
}

async function withTransport(fn) {
  const transport = await connect(await trustedHome(), createScriptedUi());
  try {
    await fn(transport);
  } finally {
    await transport.close();
  }
}

async function rejectsWith(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof IhadropError, `expected IhadropError, got ${err}`);
    assert.equal(err.code, code);
    return true;
  });
}

const inContainer = (remote) => `/home/test${remote}`;

test('unknown host key is confirmed via ui and appended to known_hosts', async () => {
  const home = await tempDir('ihadrop-home-');
  const ui = createScriptedUi({ hostKey: srv.hostKeyFingerprint });
  const transport = await connect(home, ui);
  try {
    assert.equal((await transport.stat('/www')).type, 'dir');
  } finally {
    await transport.close();
  }
  assert.deepEqual(ui.calls.filter(([n]) => n === 'confirmHostKey').map(([, a]) => a), [{
    host: '127.0.0.1', port: 2222, keyType: 'ssh-ed25519', fingerprint: srv.hostKeyFingerprint,
  }]);
  assert.equal(
    await readFile(knownHostsOf(home), 'utf8'),
    `[127.0.0.1]:2222 ssh-ed25519 ${srv.hostKeyB64}\n`,
  );
  assert.equal((await stat(path.join(home, '.ssh'))).mode & 0o777, 0o700);

  // second connection: known now, no question
  const ui2 = createScriptedUi();
  const t2 = await connect(home, ui2);
  await t2.close();
  assert.deepEqual(ui2.calls, []);
});

test('rejected unknown host key stops and writes nothing', async () => {
  const home = await tempDir('ihadrop-home-');
  const ui = createScriptedUi();
  await rejectsWith(connect(home, ui), 'host-key-rejected');
  assert.equal(ui.calls.filter(([n]) => n === 'confirmHostKey').length, 1);
  await assert.rejects(stat(knownHostsOf(home)), { code: 'ENOENT' });
});

test('changed host key is a hard stop', async () => {
  const home = await tempDir('ihadrop-home-');
  await mkdir(path.join(home, '.ssh'), { mode: 0o700 });
  const other = generateKeyPair('ed25519').public.split(/\s+/)[1];
  await writeFile(knownHostsOf(home), `${formatEntry(srv.host, srv.port, 'ssh-ed25519', other)}\n`);
  // even a ui that would accept this key is never asked
  const ui = createScriptedUi({ hostKey: srv.hostKeyFingerprint });
  await assert.rejects(connect(home, ui), (err) => {
    assert.ok(err instanceof IhadropError);
    assert.equal(err.code, 'host-key-changed');
    assert.deepEqual(err.params, { host: '127.0.0.1', fingerprint: srv.hostKeyFingerprint });
    return true;
  });
  assert.deepEqual(ui.calls, []);
});

test('host known only with its RSA key: negotiation is limited to RSA and the key verifies', async () => {
  const home = await tempDir('ihadrop-home-');
  await mkdir(path.join(home, '.ssh'), { mode: 0o700 });
  await writeFile(knownHostsOf(home), `${formatEntry(srv.host, srv.port, 'ssh-rsa', srv.rsaHostKeyB64)}\n`);
  const ui = createScriptedUi();
  const transport = await connect(home, ui);
  try {
    assert.equal((await transport.stat('/www')).type, 'dir');
  } finally {
    await transport.close();
  }
  assert.deepEqual(ui.calls, []); // no host key question
});

test('host known only with a key type the server lacks: hard stop, no prompt', async () => {
  const home = await tempDir('ihadrop-home-');
  await mkdir(path.join(home, '.ssh'), { mode: 0o700 });
  // the container has ed25519 and rsa host keys, no ecdsa
  const ecdsa = generateKeyPair('ecdsa', { bits: 256 }).public.split(/\s+/)[1];
  await writeFile(knownHostsOf(home), `${formatEntry(srv.host, srv.port, 'ecdsa-sha2-nistp256', ecdsa)}\n`);
  const ui = createScriptedUi({ hostKey: srv.hostKeyFingerprint });
  await assert.rejects(connect(home, ui), (err) => {
    assert.ok(err instanceof IhadropError, `expected IhadropError, got ${err}`);
    assert.equal(err.code, 'host-key-type-unknown');
    assert.deepEqual(err.params, { host: '127.0.0.1', types: 'ecdsa-sha2-nistp256' });
    return true;
  });
  assert.deepEqual(ui.calls, []);
  // known_hosts untouched
  assert.equal(
    await readFile(knownHostsOf(home), 'utf8'),
    `${formatEntry(srv.host, srv.port, 'ecdsa-sha2-nistp256', ecdsa)}\n`,
  );
});

test('lstat sees a symlink as other, stat follows it', () => withTransport(async (t) => {
  await t.mkdirp('/www/links');
  await t.write('/www/links/real.txt', Buffer.from('real\n'));
  srv.exec(['ln', '-s', 'real.txt', inContainer('/www/links/link.txt')]);
  assert.equal((await t.lstat('/www/links/link.txt')).type, 'other');
  assert.equal((await t.stat('/www/links/link.txt')).type, 'file');
  assert.equal((await t.lstat('/www/links/real.txt')).type, 'file');
  assert.equal(await t.lstat('/www/links/none.txt'), null);
}));

test('write with a mode creates the file with that mode', () => withTransport(async (t) => {
  await t.mkdirp('/www/modes');
  await t.write('/www/modes/private.txt', Buffer.from('p\n'), { mode: 0o600 });
  assert.equal((await t.stat('/www/modes/private.txt')).mode, 0o600);
}));

test('deploy never follows or replaces a symlink on the server', async () => {
  const webroot = '/www/symlinked';
  const repo = await makeRepo();
  temps.push(path.dirname(repo.dir));
  const dataDir = await tempDir('ihadrop-data-');
  const c1 = await repo.commit({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' }, 'base');
  const c2 = await repo.commit({ 'a.txt': 'a2\n', 'b.txt': 'b2\n' }, 'feature');
  await repo.push('main');
  await withTransport(async (t) => {
    await t.mkdirp(webroot);
    await t.write(`${webroot}/elsewhere.txt`, Buffer.from('a1\n'));
    await t.write(`${webroot}/b.txt`, Buffer.from('b1\n'));
  });
  // a.txt is a symlink whose target has exactly the "before" content
  srv.exec(['ln', '-s', 'elsewhere.txt', inContainer(`${webroot}/a.txt`)]);

  const ui = createScriptedUi({ hostKey: srv.hostKeyFingerprint, drift: { 'a.txt': 'skip' }, word: 'stage' });
  const res = await runDeploy({
    git: repo.git,
    config: makeConfig(webroot),
    rangeArg: `${c1}..${c2}`,
    ui,
    connect: createConnect({ homeDir: await tempDir('ihadrop-home-'), env: {}, platform: 'linux' }),
    signal: new AbortController().signal,
    dataDir,
    now: () => NOW,
    user: 'deploy',
  });
  assert.equal(res.status, 'done');
  const a = res.items.find((i) => i.path === 'a.txt');
  assert.equal(a.category, 'drift');
  assert.equal(a.drift.reason, 'not-a-file');
  assert.equal(srv.exec(['readlink', inContainer(`${webroot}/a.txt`)]).trim(), 'elsewhere.txt');
  assert.equal(srv.exec(['cat', inContainer(`${webroot}/elsewhere.txt`)]), 'a1\n');
  assert.equal(srv.exec(['cat', inContainer(`${webroot}/b.txt`)]), 'b2\n');
});

test('encrypted key asks for the passphrase', async () => {
  const ui = createScriptedUi({ secret: PASSPHRASE });
  const transport = await connect(await trustedHome(), ui, { privateKey: srv.encryptedKeyPath });
  await transport.close();
  assert.deepEqual(ui.calls.map(([n, a]) => [n, a.kind]), [['askSecret', 'passphrase']]);
});

test('unauthorized key and no password is auth-failed', async () => {
  const keyDir = await tempDir('ihadrop-key-');
  const keyPath = path.join(keyDir, 'other');
  await writeFile(keyPath, generateKeyPair('ed25519').private, { mode: 0o600 });
  const ui = createScriptedUi();
  await rejectsWith(connect(await trustedHome(), ui, { privateKey: keyPath }), 'auth-failed');
  // the server advertises password auth, so the human is asked exactly once
  assert.deepEqual(ui.calls, [['askSecret', { kind: 'password', target: 'test@127.0.0.1' }]]);
});

const printCommand = (text) => [process.execPath, '-e', `process.stdout.write(${JSON.stringify(`${text}\n`)})`];
const passwordLogin = (passwordCommand) => ({ username: PASSWORD_USER, privateKey: undefined, passwordCommand });

test('passwordCommand logs in without a prompt', async () => {
  const ui = createScriptedUi();
  const transport = await connect(await trustedHome(), ui, passwordLogin(printCommand(PASSWORD)));
  try {
    assert.equal((await transport.stat('/www')).type, 'dir');
  } finally {
    await transport.close();
  }
  assert.deepEqual(ui.calls.map(([n, a]) => [n, a.code]), [['notice', 'password-command-used']]);
});

test('wrong passwordCommand password: rejected notice, then the typed one works', async () => {
  const ui = createScriptedUi({ secret: PASSWORD });
  const transport = await connect(await trustedHome(), ui, passwordLogin(printCommand('wrong')));
  await transport.close();
  assert.deepEqual(ui.calls.map(([n, a]) => (n === 'notice' ? a.code : n)), [
    'password-command-used', 'password-command-rejected', 'askSecret',
  ]);
});

test('dead agent socket falls through to the key file', async () => {
  const ui = createScriptedUi();
  const transport = await connect(await trustedHome(), ui, { env: { SSH_AUTH_SOCK: '/nonexistent/agent.sock' } });
  try {
    assert.equal((await transport.stat('/www')).type, 'dir');
  } finally {
    await transport.close();
  }
  assert.deepEqual(ui.calls, []);
});

test('unreadable known_hosts is an error, not an unknown host', async () => {
  const home = await trustedHome();
  await rm(knownHostsOf(home));
  await mkdir(knownHostsOf(home)); // reading a directory fails with EISDIR
  const ui = createScriptedUi({ hostKey: srv.hostKeyFingerprint });
  await rejectsWith(connect(home, ui), 'known-hosts-unreadable');
  assert.deepEqual(ui.calls, []);
});

test('read maps only NO_SUCH_FILE to null', () => withTransport(async (t) => {
  await t.mkdirp('/www/read');
  assert.equal(await t.read('/www/read/missing.txt'), null);
  assert.equal(await t.read('/www/read/nodir/missing.txt'), null);
  assert.equal(await t.stat('/www/read/missing.txt'), null);

  await t.write('/www/read/locked.txt', Buffer.from('secret\n'));
  srv.exec(['chmod', '000', inContainer('/www/read/locked.txt')]);
  try {
    await assert.rejects(t.read('/www/read/locked.txt'), (err) => {
      assert.ok(err instanceof IhadropError);
      assert.equal(err.code, 'transport-failed');
      assert.equal(err.params.op, 'read');
      assert.equal(err.params.path, '/www/read/locked.txt');
      assert.equal(typeof err.params.detail, 'string');
      return true;
    });
  } finally {
    srv.exec(['chmod', '644', inContainer('/www/read/locked.txt')]);
  }
}));

test('write, rename over existing, chmod, stat mode, remove, mkdirp', () => withTransport(async (t) => {
  await t.mkdirp('/www/ops/a/b');
  await t.mkdirp('/www/ops/a/b'); // existing dir is fine
  assert.equal((await t.stat('/www/ops/a/b')).type, 'dir');
  assert.equal((await t.stat('/www/ops/a/b')).mode & ~0o7777, 0); // permission bits only

  await t.write('/www/ops/a/b/f.txt', Buffer.from('one\n'));
  await t.chmod('/www/ops/a/b/f.txt', 0o640);
  assert.deepEqual(await t.stat('/www/ops/a/b/f.txt'), { type: 'file', mode: 0o640, size: 4 });

  await t.write('/www/ops/a/b/g.txt', Buffer.from('two two\n'));
  await t.rename('/www/ops/a/b/g.txt', '/www/ops/a/b/f.txt');
  assert.equal((await t.read('/www/ops/a/b/f.txt')).toString(), 'two two\n');
  assert.equal(await t.stat('/www/ops/a/b/g.txt'), null);
  assert.equal(srv.exec(['cat', inContainer('/www/ops/a/b/f.txt')]), 'two two\n');

  await t.remove('/www/ops/a/b/f.txt');
  assert.equal(await t.stat('/www/ops/a/b/f.txt'), null);

  await rejectsWith(t.write('/www/ops/nodir/x.txt', Buffer.from('x')), 'transport-failed');
  await rejectsWith(t.remove('/www/ops/a/b/f.txt'), 'transport-failed');
  await t.write('/www/ops/file', Buffer.from('f'));
  await rejectsWith(t.mkdirp('/www/ops/file'), 'transport-failed');
  await rejectsWith(t.mkdirp('/www/ops/file/sub'), 'transport-failed');
}));

test('names with spaces and Polish characters round-trip', () => withTransport(async (t) => {
  const dir = '/www/names/katalog z spacją';
  const file = `${dir}/zażółć gęślą jaźń.txt`;
  const content = Buffer.from('Żółw ąę\r\n', 'utf8');
  await t.mkdirp(dir);
  await t.write(file, content);
  assert.deepEqual(await t.read(file), content);
  assert.equal((await t.stat(file)).size, content.length);
  assert.equal(srv.exec(['cat', inContainer(file)]), content.toString('utf8'));
  await t.rename(file, `${dir}/łódź.txt`);
  assert.deepEqual(await t.read(`${dir}/łódź.txt`), content);
}));

function makeConfig(webroot) {
  return {
    project: 'shop',
    localRoot: '.',
    exclude: [],
    env: {
      name: 'stage',
      host: srv.host,
      port: srv.port,
      protocol: 'sftp',
      webroot,
      branch: 'main',
      confirmWord: 'stage',
      username: srv.username,
      privateKey: srv.privateKeyPath,
    },
  };
}

/** Repo + server state: base deployed by hand, feature deployed by runDeploy. */
async function deployedFixture(webroot) {
  const repo = await makeRepo();
  temps.push(path.dirname(repo.dir));
  const dataDir = await tempDir('ihadrop-data-');
  const home = await tempDir('ihadrop-home-'); // fresh: host key must be confirmed
  const c1 = await repo.commit({ 'a.txt': 'a1\n', 'del.txt': 'gone\n', 'ł ó/ź.txt': 'z1\n' }, 'base');
  const c2 = await repo.commit({ 'a.txt': 'a2\n', 'del.txt': null, 'ł ó/ź.txt': 'z2\n', 'new dir/nowy plik.txt': 'n\n' }, 'feature');
  await repo.push('main');

  await withTransport(async (t) => {
    await t.mkdirp(`${webroot}/ł ó`);
    await t.write(`${webroot}/a.txt`, Buffer.from('a1\n'));
    await t.chmod(`${webroot}/a.txt`, 0o640);
    await t.write(`${webroot}/del.txt`, Buffer.from('gone\n'));
    await t.write(`${webroot}/ł ó/ź.txt`, Buffer.from('z1\n'));
  });

  const connectFn = createConnect({ homeDir: home, env: {}, platform: 'linux' });
  const ui = createScriptedUi({ hostKey: srv.hostKeyFingerprint, confirmDeletes: true, word: 'stage' });
  const res = await runDeploy({
    git: repo.git,
    config: makeConfig(webroot),
    rangeArg: `${c1}..${c2}`,
    ui,
    connect: connectFn,
    signal: new AbortController().signal,
    dataDir,
    now: () => NOW,
    user: 'deploy',
  });
  return { res, ui, dataDir, connectFn };
}

test('runDeploy without a range suggests what the log has not deployed yet', async () => {
  const webroot = '/www/suggest';
  const repo = await makeRepo();
  temps.push(path.dirname(repo.dir));
  const dataDir = await tempDir('ihadrop-data-');
  const home = await trustedHome();
  const connectFn = createConnect({ homeDir: home, env: {}, platform: 'linux' });
  const deploy = (rangeArg, range) => runDeploy({
    git: repo.git, config: makeConfig(webroot), rangeArg, ui: createScriptedUi({ range, word: 'stage' }),
    connect: connectFn, signal: new AbortController().signal, dataDir, now: () => NOW, user: 'deploy',
  });

  await withTransport((t) => t.mkdirp(webroot));
  await repo.commit({ 'keep.txt': 'k\n' }, 'root'); // so that A has a parent
  const a = await repo.commit({ 'a.txt': 'a\n' }, 'A');
  await repo.push('main');
  assert.equal((await deploy(a)).status, 'done');
  await repo.commit({ 'b.txt': 'b\n' }, 'B');
  const c = await repo.commit({ 'c.txt': 'c\n' }, 'C');
  await repo.push('main');

  let asked = null;
  const res = await deploy(undefined, (arg) => {
    asked = arg;
    return arg.suggestion?.arg;
  });
  assert.equal(res.status, 'done');
  assert.equal(asked.lastHead, a);
  assert.deepEqual(res.range, { base: a, head: c });
  const cat = (rel) => srv.exec(['cat', inContainer(`${webroot}/${rel}`)]);
  assert.equal(cat('b.txt'), 'b\n');
  assert.equal(cat('c.txt'), 'c\n');
});

test('full runDeploy against container leaves no ihadrop-tmp files', async () => {
  const webroot = '/www/deploy';
  const { res, ui } = await deployedFixture(webroot);
  assert.equal(res.status, 'done');
  assert.deepEqual(res.apply.errors, []);
  assert.deepEqual(res.apply.leftovers, []);
  assert.equal(res.verify.ok, true);
  assert.equal(ui.calls.filter(([n]) => n === 'confirmHostKey').length, 1);

  const cat = (rel) => srv.exec(['cat', inContainer(`${webroot}/${rel}`)]);
  assert.equal(cat('a.txt'), 'a2\n');
  assert.equal(cat('ł ó/ź.txt'), 'z2\n');
  assert.equal(cat('new dir/nowy plik.txt'), 'n\n');
  assert.throws(() => srv.exec(['test', '-e', inContainer(`${webroot}/del.txt`)]));
  // file mode survives the temp file + rename
  assert.equal(srv.exec(['stat', '-c', '%a', inContainer(`${webroot}/a.txt`)]).trim(), '640');

  const leftovers = srv.exec(['find', '/home/test/www', '-name', '*.ihadrop-tmp-*']);
  assert.equal(leftovers, '');
});

test('rollback against container restores state', async () => {
  const webroot = '/www/rollback';
  const { res, dataDir, connectFn } = await deployedFixture(webroot);
  assert.equal(res.status, 'done');

  const backup = await loadBackup({ dataDir, project: 'shop', ref: res.backupId });
  const ui = createScriptedUi({ confirmDeletes: true, word: 'stage' });
  const rb = await runRollback({
    config: makeConfig(webroot),
    backup,
    ui,
    connect: connectFn,
    signal: new AbortController().signal,
    dataDir,
    now: () => new Date(NOW.getTime() + 60000),
    user: 'deploy',
  });
  assert.equal(rb.status, 'done');
  assert.deepEqual(rb.unrestorable, []);
  assert.deepEqual(rb.apply.errors, []);
  assert.equal(rb.verify.ok, true);
  assert.equal(ui.calls.filter(([n]) => n === 'confirmHostKey').length, 0);

  const cat = (rel) => srv.exec(['cat', inContainer(`${webroot}/${rel}`)]);
  assert.equal(cat('a.txt'), 'a1\n');
  assert.equal(cat('del.txt'), 'gone\n');
  assert.equal(cat('ł ó/ź.txt'), 'z1\n');
  assert.throws(() => srv.exec(['test', '-e', inContainer(`${webroot}/new dir/nowy plik.txt`)]));
  assert.equal(srv.exec(['stat', '-c', '%a', inContainer(`${webroot}/a.txt`)]).trim(), '640');
  assert.equal(srv.exec(['find', '/home/test/www', '-name', '*.ihadrop-tmp-*']), '');
});

// Round 4 m17 (empty and multi-megabyte binary files) and I8 (mode of a re-created file).
test('empty file and multi-megabyte binary deploy byte-exact; a deleted 0755 file comes back 0755 on rollback', async () => {
  const webroot = '/www/r4-sizes';
  const repo = await makeRepo();
  temps.push(path.dirname(repo.dir));
  const dataDir = await tempDir('ihadrop-data-');
  const home = await trustedHome();
  const big = Buffer.alloc(3 * 1024 * 1024 + 17);
  for (let i = 0; i < big.length; i += 1) big[i] = (i * 7919 + (i >> 8)) & 0xff;
  const c1 = await repo.commit({ 'run.sh': '#!/bin/sh\necho run\n' }, 'base');
  const c2 = await repo.commit({ 'run.sh': null, 'empty.txt': '', 'blob.bin': big }, 'feature');
  await repo.push('main');
  await withTransport(async (t) => {
    await t.mkdirp(webroot);
    await t.write(`${webroot}/run.sh`, Buffer.from('#!/bin/sh\necho run\n'));
    await t.chmod(`${webroot}/run.sh`, 0o755);
  });
  const connectFn = createConnect({ homeDir: home, env: {}, platform: 'linux' });
  const res = await runDeploy({
    git: repo.git, config: makeConfig(webroot), rangeArg: `${c1}..${c2}`,
    ui: createScriptedUi({ confirmDeletes: true, word: 'stage' }), connect: connectFn,
    signal: new AbortController().signal, dataDir, now: () => NOW, user: 'deploy',
  });
  assert.equal(res.status, 'done', JSON.stringify(res.apply?.errors));
  assert.equal(res.verify.ok, true);
  assert.equal(srv.exec(['stat', '-c', '%s', inContainer(`${webroot}/empty.txt`)]).trim(), '0');
  assert.equal(srv.exec(['stat', '-c', '%s', inContainer(`${webroot}/blob.bin`)]).trim(), String(big.length));
  await withTransport(async (t) => {
    assert.ok((await t.read(`${webroot}/blob.bin`)).equals(big));
    assert.equal((await t.read(`${webroot}/empty.txt`)).length, 0);
  });
  assert.throws(() => srv.exec(['test', '-e', inContainer(`${webroot}/run.sh`)]));

  const backup = await loadBackup({ dataDir, project: 'shop', ref: res.backupId });
  const rb = await runRollback({
    config: makeConfig(webroot), backup, ui: createScriptedUi({ confirmDeletes: true, word: 'stage' }),
    connect: connectFn, signal: new AbortController().signal, dataDir,
    now: () => new Date(NOW.getTime() + 60000), user: 'deploy',
  });
  assert.equal(rb.status, 'done', JSON.stringify(rb.apply?.errors));
  assert.equal(srv.exec(['stat', '-c', '%a', inContainer(`${webroot}/run.sh`)]).trim(), '755');
  assert.throws(() => srv.exec(['test', '-e', inContainer(`${webroot}/blob.bin`)]));
  assert.equal(srv.exec(['find', '/home/test/www', '-name', '*.ihadrop-tmp-*']), '');
});

test('parallel upload: 60 files in shared new directories deploy byte-exact and roll back', async () => {
  const webroot = '/www/parallel';
  const repo = await makeRepo();
  temps.push(path.dirname(repo.dir));
  const dataDir = await tempDir('ihadrop-data-');
  const home = await trustedHome();
  const base = {};
  for (let i = 0; i < 20; i += 1) base[`old/f${i}.txt`] = `old ${i}\n`;
  const c1 = await repo.commit(base, 'base');
  const change = {};
  for (let i = 0; i < 20; i += 1) change[`old/f${i}.txt`] = `changed ${i}\n`;
  // new files in a few new, nested and shared directories: mkdirp races between workers
  for (let i = 0; i < 40; i += 1) change[`new/d${i % 3}/sub/f${i}.php`] = `<?php // ${i}\n${'x'.repeat(i * 997)}\n`;
  const c2 = await repo.commit(change, 'feature');
  await repo.push('main');
  await withTransport(async (t) => {
    await t.mkdirp(`${webroot}/old`);
    for (const [rel, text] of Object.entries(base)) await t.write(`${webroot}/${rel}`, Buffer.from(text));
  });
  const connectFn = createConnect({ homeDir: home, env: {}, platform: 'linux' });
  const res = await runDeploy({
    git: repo.git, config: makeConfig(webroot), rangeArg: `${c1}..${c2}`,
    ui: createScriptedUi({ word: 'stage' }), connect: connectFn,
    signal: new AbortController().signal, dataDir, now: () => NOW, user: 'deploy',
  });
  assert.equal(res.status, 'done', JSON.stringify(res.apply?.errors));
  assert.equal(res.apply.applied.length, 60);
  assert.equal(res.verify.ok, true);
  await withTransport(async (t) => {
    for (const [rel, text] of Object.entries(change)) {
      assert.equal((await t.read(`${webroot}/${rel}`)).toString(), text, rel);
    }
  });

  const backup = await loadBackup({ dataDir, project: 'shop', ref: res.backupId });
  assert.ok(backup.manifest.items.every((i) => i.result === 'ok'));
  const rb = await runRollback({
    config: makeConfig(webroot), backup, ui: createScriptedUi({ confirmDeletes: true, word: 'stage' }),
    connect: connectFn, signal: new AbortController().signal, dataDir,
    now: () => new Date(NOW.getTime() + 60000), user: 'deploy',
  });
  assert.equal(rb.status, 'done', JSON.stringify(rb.apply?.errors));
  await withTransport(async (t) => {
    for (const [rel, text] of Object.entries(base)) assert.equal((await t.read(`${webroot}/${rel}`)).toString(), text, rel);
  });
  assert.equal(srv.exec(['find', inContainer(`${webroot}/new`), '-type', 'f']), '');
  assert.equal(srv.exec(['find', '/home/test/www', '-name', '*.ihadrop-tmp-*']), '');
});

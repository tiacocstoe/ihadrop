import { test } from 'node:test';
import assert from 'node:assert/strict';
import ssh2 from 'ssh2';
import { EventEmitter } from 'node:events';
import { mkdtemp, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  authSteps, connectConfig, connectSftp, makeAuthHandler, quoteArgv, wrapSftp,
} from '../../src/transport/sftp.js';
import { IhadropError } from '../../src/errors.js';
import { generateKeyPair } from '../helpers/keys.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';

// Unit tests of the SFTP wrapper against a fake ssh2 SFTP object: no network.

const NO_SUCH_FILE = ssh2.utils.sftp.STATUS_CODE.NO_SUCH_FILE;

const stats = (kind, mode = 0o644) => ({
  mode: mode | (kind === 'file' ? 0o100000 : kind === 'dir' ? 0o040000 : 0o120000),
  size: 3,
  isFile: () => kind === 'file',
  isDirectory: () => kind === 'dir',
  isSymbolicLink: () => kind === 'link',
});

const noSuch = () => Object.assign(new Error('No such file'), { code: NO_SUCH_FILE });

/** Fake SFTP: `entries` maps path -> 'file'|'dir'|'link' (link target is a file). */
function fakeSftp(entries, overrides = {}) {
  const calls = [];
  const sftp = {
    calls,
    stat(p, cb) {
      calls.push(['stat', p]);
      if (!(p in entries)) return cb(noSuch());
      return cb(null, stats(entries[p] === 'link' ? 'file' : entries[p]));
    },
    lstat(p, cb) {
      calls.push(['lstat', p]);
      if (!(p in entries)) return cb(noSuch());
      return cb(null, stats(entries[p], entries[p] === 'link' ? 0o777 : 0o644));
    },
    writeFile(p, buf, ...rest) {
      const cb = rest.pop();
      calls.push(['writeFile', p, rest[0]]);
      cb(null);
    },
    ext_openssh_rename(from, to, cb) {
      calls.push(['ext_openssh_rename', from, to]);
      cb(null);
    },
    rename(from, to, cb) {
      calls.push(['rename', from, to]);
      cb(null);
    },
    ...overrides,
  };
  return sftp;
}

const wrap = (sftp) => wrapSftp({}, sftp, { closed: false });

test('SFTP lets the engine read 32 files at a time', () => {
  assert.equal(wrap(fakeSftp({})).readConcurrency, 32);
});

test('lstat does not follow symlinks (type other); stat does', async () => {
  const t = wrap(fakeSftp({ '/w/link': 'link', '/w/f': 'file', '/w/d': 'dir' }));
  assert.deepEqual(await t.lstat('/w/link'), { type: 'other', mode: 0o777, size: 3 });
  assert.equal((await t.stat('/w/link')).type, 'file');
  assert.equal((await t.lstat('/w/f')).type, 'file');
  assert.equal((await t.lstat('/w/d')).type, 'dir');
  assert.equal(await t.lstat('/w/none'), null);
});

test('lstat errors other than "no such file" are transport-failed', async () => {
  const t = wrap(fakeSftp({}, { lstat: (p, cb) => cb(new Error('permission denied')) }));
  await assert.rejects(t.lstat('/w/x'), (e) => e instanceof IhadropError && e.code === 'transport-failed'
    && e.params.op === 'lstat');
});

test('write passes the mode to writeFile when given, nothing otherwise', async () => {
  const sftp = fakeSftp({});
  const t = wrap(sftp);
  await t.write('/w/.a.tmp', Buffer.from('x'), { mode: 0o600 });
  await t.write('/w/.b.tmp', Buffer.from('y'));
  const writes = sftp.calls.filter(([n]) => n === 'writeFile');
  assert.deepEqual(writes[0], ['writeFile', '/w/.a.tmp', { mode: 0o600 }]);
  assert.deepEqual(writes[1], ['writeFile', '/w/.b.tmp', undefined]);
});

/** Fake open/write/close for exclusive writes; `fail` names the step that fails. */
function exclusiveSftp(fail) {
  return fakeSftp({}, {
    open(p, flags, attrs, cb) {
      this.calls.push(['open', p, flags, attrs]);
      if (fail === 'open') return cb(Object.assign(new Error('Failure'), { code: 4 }));
      return cb(null, Buffer.from('h'));
    },
    write(handle, buf, off, len, pos, cb) {
      this.calls.push(['write', buf.toString(), off, len, pos]);
      return cb(fail === 'write' ? new Error('write failed') : null);
    },
    close(handle, cb) {
      this.calls.push(['close']);
      return cb(fail === 'close' ? new Error('close failed') : null);
    },
  });
}

test('exclusive write opens with "wx" and the mode, writes the whole buffer, closes', async () => {
  const sftp = exclusiveSftp(null);
  await wrap(sftp).write('/w/s.php', Buffer.from('abc'), { mode: 0o600, exclusive: true });
  assert.deepEqual(sftp.calls, [['open', '/w/s.php', 'wx', { mode: 0o600 }], ['write', 'abc', 0, 3, 0], ['close']]);
  assert.equal(sftp.calls.some(([n]) => n === 'writeFile'), false);
});

test('exclusive write: a failed open is created false, a later failure created true', async () => {
  await assert.rejects(wrap(exclusiveSftp('open')).write('/w/s.php', Buffer.from('a'), { exclusive: true }),
    (e) => e instanceof IhadropError && e.code === 'transport-failed' && e.created === false && e.sftpStatus === 4);
  for (const step of ['write', 'close']) {
    const sftp = exclusiveSftp(step);
    await assert.rejects(wrap(sftp).write('/w/s.php', Buffer.from('a'), { exclusive: true }),
      (e) => e instanceof IhadropError && e.created === true, step);
    assert.equal(sftp.calls.at(-1)[0], 'close', step);
  }
  const dead = wrapSftp({}, exclusiveSftp(null), { closed: true });
  await assert.rejects(dead.write('/w/s.php', Buffer.from('a'), { exclusive: true }), (e) => e.linkDown === true && e.created === false);
});

const FAILURE = ssh2.utils.sftp.STATUS_CODE.FAILURE;
const PERMISSION_DENIED = ssh2.utils.sftp.STATUS_CODE.PERMISSION_DENIED;
const sftpError = (message, code) => Object.assign(new Error(message), { code });

test('rename: posix-rename unsupported, plain rename fails with FAILURE, target exists -> cannotOverwrite', async () => {
  const sftp = fakeSftp({ '/w/a': 'file' }, {
    ext_openssh_rename() {
      throw new Error('Server does not support this extended request');
    },
    rename(from, to, cb) {
      cb(sftpError('Failure', FAILURE));
    },
  });
  await assert.rejects(wrap(sftp).rename('/w/.a.tmp', '/w/a'),
    (e) => e instanceof IhadropError && e.code === 'transport-failed' && e.cannotOverwrite === true
      && e.sftpStatus === FAILURE);
});

test('minor 6: a plain rename failing with another status (or none) is never cannotOverwrite; status kept', async () => {
  for (const code of [PERMISSION_DENIED, undefined]) {
    const sftp = fakeSftp({ '/w/a': 'file' }, {
      ext_openssh_rename() {
        throw new Error('unsupported');
      },
      rename(from, to, cb) {
        cb(sftpError('Permission denied', code));
      },
    });
    await assert.rejects(wrap(sftp).rename('/w/.a.tmp', '/w/a'),
      (e) => e instanceof IhadropError && e.cannotOverwrite !== true && e.sftpStatus === code, String(code));
  }
});

test('rename: plain rename fails but the target does not exist -> no cannotOverwrite', async () => {
  const sftp = fakeSftp({}, {
    ext_openssh_rename() {
      throw new Error('Server does not support this extended request');
    },
    rename(from, to, cb) {
      cb(sftpError('Failure', FAILURE));
    },
  });
  await assert.rejects(wrap(sftp).rename('/w/.a.tmp', '/w/a'),
    (e) => e instanceof IhadropError && e.cannotOverwrite !== true);
});

test('rename: a failing posix-rename is a plain error, no fallback and no cannotOverwrite', async () => {
  const sftp = fakeSftp({ '/w/a': 'file' }, {
    ext_openssh_rename(from, to, cb) {
      cb(new Error('Permission denied'));
    },
  });
  await assert.rejects(wrap(sftp).rename('/w/.a.tmp', '/w/a'),
    (e) => e instanceof IhadropError && e.cannotOverwrite !== true);
  assert.ok(!sftp.calls.some(([n]) => n === 'rename'));
});

test('rename: target existence cannot be checked -> no cannotOverwrite', async () => {
  const sftp = fakeSftp({}, {
    ext_openssh_rename() {
      throw new Error('unsupported');
    },
    rename(from, to, cb) {
      cb(sftpError('Failure', FAILURE));
    },
    lstat(p, cb) {
      cb(new Error('connection lost'));
    },
  });
  await assert.rejects(wrap(sftp).rename('/w/.a.tmp', '/w/a'), (e) => e.cannotOverwrite !== true);
});

test('a dead link fails every operation at once as transport-failed (ssh2 would never call back)', async () => {
  // a fake channel with real events: the wrapper must notice the close itself
  const sftp = Object.assign(new EventEmitter(), fakeSftp({ '/w/a': 'file' }));
  const state = { closed: false, linkDown: false };
  const t = wrapSftp({}, sftp, state);
  assert.equal((await t.stat('/w/a')).type, 'file');
  sftp.emit('close'); // keepalive gave up / channel closed
  const ops = [
    ['stat', () => t.stat('/w/a')], ['lstat', () => t.lstat('/w/a')], ['read', () => t.read('/w/a')],
    ['write', () => t.write('/w/b', Buffer.from('x'))], ['remove', () => t.remove('/w/a')],
    ['chmod', () => t.chmod('/w/a', 0o644)], ['rename', () => t.rename('/w/b', '/w/a')], ['mkdirp', () => t.mkdirp('/w/d')],
  ];
  const before = sftp.calls.length;
  for (const [op, fn] of ops) {
    await assert.rejects(fn(), (e) => e instanceof IhadropError && e.code === 'transport-failed', op);
  }
  assert.equal(sftp.calls.length, before);
});

// --- round 4: I6 link-down flag, m8 key before agent, m12 passphrase retry and password gating ---

test('I6: errors after the link died are flagged linkDown, also a request failed by the dying channel', async () => {
  const sftp = Object.assign(new EventEmitter(), fakeSftp({ '/w/a': 'file' }, {
    writeFile(p, buf, ...rest) {
      // ssh2 fails pending requests of a closing channel with this error (no code)
      rest.pop()(new Error('No response from server'));
    },
  }));
  const state = { closed: false, linkDown: false };
  const t = wrapSftp({}, sftp, state);
  await assert.rejects(t.write('/w/b', Buffer.from('x')), (e) => e.linkDown === true);
  assert.equal(state.linkDown, true, 'later operations fail fast');
  sftp.emit('close');
  for (const fn of [() => t.lstat('/w/a'), () => t.read('/w/a'), () => t.rename('/w/b', '/w/a')]) {
    await assert.rejects(fn(), (e) => e.linkDown === true);
  }
});

test('I6: an ordinary server error is not flagged linkDown', async () => {
  const t = wrap(fakeSftp({}, {
    writeFile(p, buf, ...rest) {
      rest.pop()(Object.assign(new Error('Permission denied'), { code: 3 }));
    },
  }));
  await assert.rejects(t.write('/w/b', Buffer.from('x')), (e) => e.code === 'transport-failed' && e.linkDown !== true);
});

/** Runs the auth handler until it gives up; returns the auth objects offered, in order. */
async function offered(handler, methodsLeftSeq) {
  const out = [];
  for (const methodsLeft of methodsLeftSeq) {
    const auth = await new Promise((resolve) => handler(methodsLeft, null, resolve));
    out.push(auth);
    if (auth === false) break;
  }
  return out;
}

test('m8: a configured private key is tried before the agent', async () => {
  const key = generateKeyPair('ed25519');
  const dir = await mkdtemp(path.join(tmpdir(), 'ihadrop-key-'));
  const file = path.join(dir, 'id');
  await writeFile(file, key.private);
  const state = { fatal: null };
  const steps = authSteps({
    username: 'deploy', host: 'example.com', privateKey: file, ui: {}, env: { SSH_AUTH_SOCK: '/tmp/agent.sock' }, platform: 'linux', state,
  });
  const handler = makeAuthHandler(steps, state);
  const auths = await offered(handler, [['publickey'], ['publickey']]);
  assert.deepEqual(auths.map((a) => a.type), ['publickey', 'agent']);
});

test('agents: SSH_AUTH_SOCK elsewhere; on Windows the OpenSSH agent pipe (or SSH_AUTH_SOCK), then Pageant', async () => {
  const agentsOf = async (platform, env) => {
    const state = { fatal: null };
    const steps = authSteps({ username: 'deploy', host: 'example.com', ui: {}, env, platform, state });
    const auths = [];
    for (const step of steps) {
      if (!step.methods.includes('publickey')) continue;
      auths.push((await step.next(['publickey'])).agent);
    }
    return auths;
  };
  assert.deepEqual(await agentsOf('linux', {}), []);
  assert.deepEqual(await agentsOf('linux', { SSH_AUTH_SOCK: '/tmp/agent.sock' }), ['/tmp/agent.sock']);
  assert.deepEqual(await agentsOf('win32', {}), ['\\\\.\\pipe\\openssh-ssh-agent', 'pageant']);
  assert.deepEqual(await agentsOf('win32', { SSH_AUTH_SOCK: '\\\\.\\pipe\\custom' }), ['\\\\.\\pipe\\custom', 'pageant']);
});

test('m12: a wrong passphrase re-prompt says so (attempt number); no password prompt unless the server offers it', async () => {
  const key = generateKeyPair('ed25519', { passphrase: 'right', cipher: 'aes256-cbc' });
  const dir = await mkdtemp(path.join(tmpdir(), 'ihadrop-key-'));
  const file = path.join(dir, 'id');
  await writeFile(file, key.private);
  const asked = [];
  const answers = ['wrong', 'right'];
  const ui = {
    async askSecret(arg) {
      asked.push(arg);
      return arg.kind === 'passphrase' ? answers.shift() : 'pw';
    },
  };
  const state = { fatal: null };
  const handler = makeAuthHandler(authSteps({
    username: 'deploy', host: 'example.com', privateKey: file, ui, env: {}, platform: 'linux', state,
  }), state);
  // the server offers only publickey: after the key fails nothing else is asked
  const auths = await offered(handler, [null, ['publickey'], ['publickey']]);
  assert.deepEqual(asked.map((a) => [a.kind, a.attempt]), [['passphrase', 1], ['passphrase', 2]]);
  assert.equal(auths.at(-1), false);
  assert.ok(!asked.some((a) => a.kind === 'password'));
});

test('m12: with no key and no agent, the password is asked only when the server offers password auth', async () => {
  const run = async (methods) => {
    const asked = [];
    const ui = { async askSecret(arg) { asked.push(arg.kind); return 'pw'; } };
    const state = { fatal: null };
    const handler = makeAuthHandler(authSteps({
      username: 'deploy', host: 'example.com', ui, env: {}, platform: 'linux', state,
    }), state);
    const auths = await offered(handler, [null, methods, methods]);
    return { asked, types: auths.map((a) => (a === false ? false : a.type)) };
  };
  const onlyKey = await run(['publickey']);
  assert.deepEqual(onlyKey.asked, []);
  const withPassword = await run(['publickey', 'password']);
  assert.deepEqual(withPassword.asked, ['password']);
  assert.ok(withPassword.types.includes('password'));
  const kbd = await run(['keyboard-interactive']);
  assert.deepEqual(kbd.asked, ['password']);
  assert.ok(kbd.types.includes('keyboard-interactive'));
});

test('minor 8: a synchronous throw from client.connect rejects at once and clears the connect timer', async () => {
  const timeouts = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const before = timeouts();
  const fakeClient = Object.assign(new EventEmitter(), {
    connect() {
      throw new Error('Invalid host');
    },
    destroy() {},
    end() {},
  });
  await assert.rejects(
    connectSftp({
      host: '127.0.0.1', port: 2222, username: 'deploy', knownHostsPath: '/nonexistent/ihadrop/known_hosts',
      ui: {}, env: {}, platform: 'linux', createClient: () => fakeClient,
    }),
    (e) => e instanceof IhadropError && e.code === 'connect-failed' && e.params.detail === 'Invalid host',
  );
  assert.equal(timeouts(), before, 'the 30 s connect timer must not stay armed');
});

test('connect config: keepalive, no ssh2 ready timer, host key algorithms only when restricted', () => {
  const base = {
    host: '127.0.0.1', port: 2222, username: 'deploy', hostVerifier: () => {}, authHandler: () => {},
  };
  const open = connectConfig({ ...base, serverHostKey: null });
  assert.equal(open.keepaliveInterval, 10000);
  assert.equal(open.keepaliveCountMax, 3);
  assert.equal(open.readyTimeout, 0);
  assert.equal(open.algorithms, undefined);
  assert.equal(open.host, '127.0.0.1');

  const restricted = connectConfig({ ...base, serverHostKey: ['ssh-ed25519'] });
  assert.deepEqual(restricted.algorithms, { serverHostKey: ['ssh-ed25519'] });
});

/** Fake ssh2 exec stream: emits what `script` says after the callback. */
function fakeExecClient(script) {
  const stream = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), closed: 0 });
  stream.close = () => {
    stream.closed += 1;
  };
  const client = {
    commands: [],
    exec(command, cb) {
      client.commands.push(command);
      cb(null, stream);
      setImmediate(() => script?.(stream));
    },
  };
  return { client, stream };
}

test('quoteArgv single-quotes every element', () => {
  assert.equal(quoteArgv(['php', '/a b/x.php', "--root=/w'x"]), "'php' '/a b/x.php' '--root=/w'\\''x'");
});

test('exec collects stdout, stderr and the exit code', async () => {
  const { client } = fakeExecClient((s) => {
    s.emit('data', Buffer.from('he'));
    s.emit('data', Buffer.from('llo'));
    s.stderr.emit('data', Buffer.from('warn'));
    s.emit('exit', 3);
    s.emit('close');
  });
  const t = wrapSftp(client, fakeSftp({}), { closed: false });
  const r = await t.exec(['php', 'a b']);
  assert.equal(r.code, 3);
  assert.equal(r.stdout.toString(), 'hello');
  assert.equal(r.stderr.toString(), 'warn');
  assert.deepEqual(client.commands, ["'php' 'a b'"]);
});

test('exec rejects exec-unavailable when the channel cannot be opened', async () => {
  const client = { exec: (_c, cb) => cb(new Error('administratively prohibited')) };
  const t = wrapSftp(client, fakeSftp({}), { closed: false });
  await assert.rejects(t.exec(['x']), (e) => e instanceof IhadropError && e.code === 'exec-unavailable'
    && /prohibited/.test(e.params.detail));
});

test('exec on a dead link rejects with linkDown', async () => {
  const { client } = fakeExecClient();
  const t = wrapSftp(client, fakeSftp({}), { closed: true });
  await assert.rejects(t.exec(['x']), (e) => e.linkDown === true);
});

test('exec: an aborted signal closes the channel and rejects aborted', async () => {
  const { client, stream } = fakeExecClient();
  const t = wrapSftp(client, fakeSftp({}), { closed: false });
  const ac = new AbortController();
  const p = t.exec(['x'], { signal: ac.signal });
  setImmediate(() => ac.abort());
  await assert.rejects(p, (e) => e.code === 'aborted');
  assert.equal(stream.closed, 1);
  await assert.rejects(t.exec(['x'], { signal: ac.signal }), (e) => e.code === 'aborted');
});

test('exec: timeoutMs closes the channel and rejects exec-timeout', async () => {
  const { client, stream } = fakeExecClient();
  const t = wrapSftp(client, fakeSftp({}), { closed: false });
  await assert.rejects(t.exec(['x'], { timeoutMs: 20 }), (e) => e.code === 'exec-timeout');
  assert.equal(stream.closed, 1);
});

// passwordCommand: fake commands run this Node binary.
const pwCommand = (code) => [process.execPath, '-e', code];

function commandRun({ passwordCommand, secret = 'typed', signal }) {
  const ui = createScriptedUi({ secret });
  const state = { fatal: null };
  const handler = makeAuthHandler(authSteps({
    username: 'deploy', host: 'example.com', ui, env: {}, platform: 'linux', state, passwordCommand, signal,
  }), state);
  return { ui, state, handler };
}

test('passwordCommand: used before the prompt, no prompt when it works', async () => {
  const { ui, handler } = commandRun({ passwordCommand: pwCommand("process.stdout.write('pw\\n')") });
  const auths = await offered(handler, [null, ['password']]);
  assert.deepEqual(auths.at(-1), { type: 'password', username: 'deploy', password: 'pw' });
  assert.deepEqual(ui.calls, [['notice', { code: 'password-command-used', params: { target: 'deploy@example.com' } }]]);
});

test('passwordCommand: keyboard-interactive answers with the command password', async () => {
  const { handler } = commandRun({ passwordCommand: pwCommand("process.stdout.write('pw\\n')") });
  const auth = (await offered(handler, [null, ['keyboard-interactive']])).at(-1);
  assert.equal(auth.type, 'keyboard-interactive');
  const answers = await new Promise((resolve) => auth.prompt('', '', '', [{ prompt: 'Password: ' }], resolve));
  assert.deepEqual(answers, ['pw']);
});

test('passwordCommand: not run when the server offers only publickey', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ihadrop-pwc-'));
  const marker = path.join(dir, 'ran');
  const code = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x'); process.stdout.write('pw\\n')`;
  const { ui, handler } = commandRun({ passwordCommand: pwCommand(code) });
  const auths = await offered(handler, [null, ['publickey']]);
  assert.equal(auths.at(-1), false);
  assert.deepEqual(ui.calls, []);
  await assert.rejects(stat(marker), { code: 'ENOENT' });
});

test('passwordCommand: rejected password -> password-command-rejected, then the prompt', async () => {
  const { ui, handler } = commandRun({ passwordCommand: pwCommand("process.stdout.write('old\\n')") });
  const auths = await offered(handler, [null, ['password'], ['password']]);
  assert.deepEqual(auths.slice(1).map((a) => a.password), ['old', 'typed']);
  assert.deepEqual(ui.calls.map(([n, a]) => (n === 'notice' ? a.code : n)), [
    'password-command-used', 'password-command-rejected', 'askSecret',
  ]);
});

test('passwordCommand: rejected and the server then offers no password login -> still password-command-rejected', async () => {
  const { ui, handler } = commandRun({ passwordCommand: pwCommand("process.stdout.write('old\\n')") });
  const auths = await offered(handler, [null, ['password'], ['publickey']]);
  assert.equal(auths.at(-1), false);
  assert.deepEqual(ui.calls.map(([n, a]) => (n === 'notice' ? a.code : n)), ['password-command-used', 'password-command-rejected']);
});

test('passwordCommand: failing command -> its notice, then the prompt', async () => {
  const { ui, handler } = commandRun({ passwordCommand: pwCommand('process.exit(1)') });
  const auths = await offered(handler, [null, ['password']]);
  assert.equal(auths.at(-1).password, 'typed');
  assert.deepEqual(ui.calls.map(([n, a]) => (n === 'notice' ? a.code : n)), ['password-command-exit', 'askSecret']);
});

test('passwordCommand: abort while it runs ends with aborted, no prompt', async () => {
  const ac = new AbortController();
  const { ui, state, handler } = commandRun({ passwordCommand: pwCommand('setTimeout(() => {}, 10000)'), signal: ac.signal });
  setTimeout(() => ac.abort(), 100);
  const auths = await offered(handler, [null, ['password']]);
  assert.equal(auths.at(-1), false);
  assert.equal(state.fatal?.code, 'aborted');
  assert.ok(!ui.calls.some(([n]) => n === 'askSecret'));
});

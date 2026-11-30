import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { IhadropError } from '../../src/errors.js';
import { connectFtp, KEEPALIVE_MS } from '../../src/transport/ftp-pool.js';

const linkDown = (op, p) => Object.assign(new IhadropError('transport-failed', { op, path: p, detail: 'closed' }), { linkDown: true });

/**
 * Fake `open`: every call makes a fake FtpConn over one shared file map.
 * `script.refuse[i]` makes the i-th open (0-based) reject with that error.
 */
function fakeOpen(script = {}) {
  const files = new Map(Object.entries(script.files ?? {}).map(([k, v]) => [k, Buffer.from(v)]));
  const dirs = new Set(['/', ...(script.dirs ?? [])]);
  const opens = [];
  const conns = [];
  let running = 0;
  let maxRunning = 0;
  const open = async (args) => {
    const i = opens.length;
    opens.push(args);
    if (script.beforeOpen) await script.beforeOpen(i, args);
    const refuse = script.refuse?.[i];
    if (refuse) throw refuse;
    const conn = {
      id: i,
      closed: false,
      utf8: script.utf8 ?? true,
      certFingerprint: 'SHA256:cert',
      chmodUnsupported: false,
      noops: 0,
      async track(fn) {
        if (conn.closed) throw linkDown('op', '');
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        try {
          if (script.delay) await new Promise((r) => setTimeout(r, script.delay));
          return await fn();
        } finally {
          running -= 1;
        }
      },
      stat: (p) => conn.track(async () => {
        if (files.has(p)) return { type: 'file', mode: 0o644, size: files.get(p).length };
        if (dirs.has(p)) return { type: 'dir', mode: 0o755, size: 0 };
        return null;
      }),
      read: (p) => conn.track(async () => {
        if (script.dieOnRead === p) {
          conn.closed = true;
          throw linkDown('read', p);
        }
        return files.get(p) ?? null;
      }),
      write: (p, buf) => conn.track(async () => {
        files.set(p, Buffer.from(buf));
        if (script.noChmod) conn.chmodUnsupported = true;
      }),
      remove: (p) => conn.track(async () => files.delete(p)),
      chmod: (_p) => conn.track(async () => {
        if (script.noChmod) conn.chmodUnsupported = true;
      }),
      rename: (a, b) => conn.track(async () => {
        files.set(b, files.get(a));
        files.delete(a);
      }),
      mkdir: (p) => conn.track(async () => {
        dirs.add(p);
      }),
      noop: async () => {
        conn.noops += 1;
      },
      close() {
        conn.closed = true;
      },
    };
    conns.push(conn);
    return conn;
  };
  return { open, opens, conns, files, dirs, maxRunning: () => maxRunning };
}

function fakeUi(secrets = []) {
  const calls = [];
  return {
    calls,
    async askSecret(arg) {
      calls.push(['askSecret', arg]);
      return secrets.shift() ?? null;
    },
    notice(arg) {
      calls.push(['notice', arg]);
    },
  };
}

const base = (over) => ({
  host: 'ftp.example.com',
  port: 21,
  protocol: 'ftps',
  username: 'deploy',
  password: 'pw',
  connections: 3,
  certsPath: '/x/known_certs',
  ...over,
});

test('first connection alone, then the rest in parallel with its password and certificate', async () => {
  const order = [];
  let firstDone = false;
  const f = fakeOpen({
    beforeOpen: async (i) => {
      order.push([i, firstDone]);
      if (i === 0) {
        await new Promise((r) => setTimeout(r, 5));
        firstDone = true;
      }
    },
  });
  const t = await connectFtp(base({ open: f.open, ui: fakeUi() }));
  assert.equal(f.opens.length, 3);
  assert.deepEqual(order, [[0, false], [1, true], [2, true]]);
  assert.equal(f.opens[0].trustedCert, undefined);
  assert.equal(f.opens[1].trustedCert, 'SHA256:cert');
  assert.equal(f.opens[2].password, 'pw');
  await t.close();
});

test('password from config: no prompt; missing: asked once for the whole pool', async () => {
  const ui1 = fakeUi();
  await (await connectFtp(base({ open: fakeOpen().open, ui: ui1 }))).close();
  assert.equal(ui1.calls.filter(([n]) => n === 'askSecret').length, 0);

  const ui2 = fakeUi(['typed']);
  const f = fakeOpen();
  await (await connectFtp(base({ password: undefined, open: f.open, ui: ui2 }))).close();
  const asks = ui2.calls.filter(([n]) => n === 'askSecret');
  assert.equal(asks.length, 1);
  assert.deepEqual(asks[0][1], { kind: 'password', target: 'deploy@ftp.example.com', attempt: 1 });
  assert.ok(f.opens.every((o) => o.password === 'typed'));
});

test('typed password refused: asked again up to 3 tries, then ftp-auth-failed', async () => {
  const refused = () => Object.assign(new IhadropError('ftp-auth-failed', { host: 'h', username: 'u', detail: '530 no' }), { ftpCode: 530 });
  const ui = fakeUi(['a', 'b', 'c']);
  const f = fakeOpen({ refuse: [refused(), refused(), refused()] });
  await assert.rejects(connectFtp(base({ password: undefined, open: f.open, ui })), { code: 'ftp-auth-failed' });
  assert.deepEqual(ui.calls.filter(([n]) => n === 'askSecret').map(([, a]) => a.attempt), [1, 2, 3]);

  const ui2 = fakeUi(['a', 'b']);
  const f2 = fakeOpen({ refuse: [refused()] });
  const t = await connectFtp(base({ password: undefined, open: f2.open, ui: ui2 }));
  assert.equal(f2.opens[1].password, 'b');
  await t.close();
});

test('configured password refused: no prompt, at once, the error names the file the password came from', async () => {
  const ui = fakeUi(['x']);
  const refused = Object.assign(new IhadropError('ftp-auth-failed', { host: 'h', username: 'u', detail: '530' }), { ftpCode: 530 });
  const f = fakeOpen({ refuse: [refused] });
  await assert.rejects(connectFtp(base({ open: f.open, ui, passwordFile: '/home/u/.config/ihadrop/shop.json' })), (err) => {
    assert.equal(err.code, 'ftp-auth-failed-file');
    assert.deepEqual(err.params, { host: 'h', username: 'u', detail: '530', file: '/home/u/.config/ihadrop/shop.json' });
    assert.equal(err.ftpCode, 530);
    return true;
  });
  assert.equal(ui.calls.length, 0);
});

// passwordCommand: fake commands run this Node binary.
const pwCommand = (code) => [process.execPath, '-e', code];
const refused530 = () => Object.assign(new IhadropError('ftp-auth-failed', { host: 'h', username: 'u', detail: '530 no' }), { ftpCode: 530 });
const noticeCodes = (ui) => ui.calls.filter(([n]) => n === 'notice').map(([, a]) => a.code);

test('passwordCommand: one run for the whole pool, no prompt', async () => {
  const counter = path.join(await mkdtemp(path.join(tmpdir(), 'ihadrop-pwc-')), 'runs');
  const code = `require('node:fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.stdout.write('fromcmd\\n')`;
  const ui = fakeUi();
  const f = fakeOpen();
  const t = await connectFtp(base({ password: undefined, passwordCommand: pwCommand(code), open: f.open, ui }));
  await t.close();
  assert.equal(f.opens.length, 3);
  assert.ok(f.opens.every((o) => o.password === 'fromcmd'));
  assert.equal(ui.calls.filter(([n]) => n === 'askSecret').length, 0);
  assert.deepEqual(noticeCodes(ui), ['password-command-used']);
  assert.equal(await readFile(counter, 'utf8'), 'x');
});

test('passwordCommand rejected: password-command-rejected, then up to 3 typed tries', async () => {
  const ui = fakeUi(['a', 'b', 'c']);
  const f = fakeOpen({ refuse: [refused530(), refused530(), refused530(), refused530()] });
  await assert.rejects(
    connectFtp(base({ password: undefined, passwordCommand: pwCommand("process.stdout.write('old')"), open: f.open, ui })),
    { code: 'ftp-auth-failed' },
  );
  assert.deepEqual(f.opens.map((o) => o.password), ['old', 'a', 'b', 'c']);
  assert.deepEqual(ui.calls.filter(([n]) => n === 'askSecret').map(([, a]) => a.attempt), [1, 2, 3]);
  assert.deepEqual(noticeCodes(ui), ['password-command-used', 'password-command-rejected']);
});

test('passwordCommand missing program: password-command-missing, then the prompt', async () => {
  const ui = fakeUi(['typed']);
  const f = fakeOpen();
  const t = await connectFtp(base({ password: undefined, passwordCommand: ['/nonexistent/ihadrop-pw'], open: f.open, ui }));
  await t.close();
  assert.ok(f.opens.every((o) => o.password === 'typed'));
  assert.deepEqual(noticeCodes(ui), ['password-command-missing']);
});

test('passwordCommand rejected without a terminal (askSecret null): ftp-auth-failed, no ftp-auth-failed-file', async () => {
  const ui = fakeUi();
  const f = fakeOpen({ refuse: [refused530()] });
  await assert.rejects(
    connectFtp(base({ password: undefined, passwordCommand: pwCommand("process.stdout.write('old')"), open: f.open, ui })),
    { code: 'ftp-auth-failed' },
  );
});

test('plain ftp: one warning per run, not one per pool connection', async () => {
  const ui = fakeUi();
  const t = await connectFtp(base({ protocol: 'ftp', open: fakeOpen().open, ui }));
  assert.deepEqual(ui.calls.filter(([n]) => n === 'notice').map(([, a]) => a), [
    { code: 'ftp-plain', params: { host: 'ftp.example.com' } },
  ]);
  await t.close();
  const uiTls = fakeUi();
  await (await connectFtp(base({ open: fakeOpen().open, ui: uiTls }))).close();
  assert.equal(uiTls.calls.filter(([n]) => n === 'notice').length, 0);
});

test('no password typed: ftp-auth-failed, nothing opened', async () => {
  const f = fakeOpen();
  await assert.rejects(connectFtp(base({ password: undefined, open: f.open, ui: fakeUi([]) })), { code: 'ftp-auth-failed' });
  assert.equal(f.opens.length, 0);
});

test('server refuses extra connections: works on what opened, one notice', async () => {
  const limit = () => Object.assign(new IhadropError('ftp-auth-failed', { detail: '421 Too many connections' }), { ftpCode: 421 });
  const ui = fakeUi();
  const f = fakeOpen({ refuse: [null, limit(), limit()], files: { '/a': 'A' } });
  const t = await connectFtp(base({ open: f.open, ui }));
  assert.deepEqual(ui.calls.filter(([n]) => n === 'notice').map(([, a]) => a), [
    { code: 'ftp-pool-reduced', params: { opened: 1, wanted: 3 } },
  ]);
  assert.equal((await t.read('/a')).toString(), 'A');
  await t.close();
});

test('extra connection with another certificate stops the run, never a reduced pool', async () => {
  const ui = fakeUi();
  const changed = new IhadropError('cert-changed', { host: 'h', port: 21, fingerprint: 'SHA256:x', file: '/k' });
  const f = fakeOpen({ refuse: [null, changed, null] });
  await assert.rejects(connectFtp(base({ open: f.open, ui })), { code: 'cert-changed' });
  assert.ok(f.conns.every((c) => c.closed));
  assert.equal(ui.calls.filter(([n]) => n === 'notice').length, 0);
});

test('operations queue: at most `connections` at once, all complete', async () => {
  const files = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`/f${i}`, `v${i}`]));
  const f = fakeOpen({ files, delay: 5 });
  const t = await connectFtp(base({ open: f.open, ui: fakeUi() }));
  const out = await Promise.all(Array.from({ length: 8 }, (_, i) => t.read(`/f${i}`)));
  assert.deepEqual(out.map(String), Array.from({ length: 8 }, (_, i) => `v${i}`));
  assert.equal(f.maxRunning(), 3);
  await t.close();
});

test('idle connection closed by the server is reopened once before the next operation', async () => {
  const f = fakeOpen({ files: { '/a': 'A' } });
  const t = await connectFtp(base({ connections: 1, open: f.open, ui: fakeUi() }));
  f.conns[0].closed = true; // server dropped it while idle
  assert.equal((await t.read('/a')).toString(), 'A');
  assert.equal(f.opens.length, 2);
  assert.equal(f.opens[1].trustedCert, 'SHA256:cert');
  await t.close();
});

test('reopen failing: linkDown, the transport is down for good', async () => {
  const f = fakeOpen({ files: { '/a': 'A' }, refuse: [null, new IhadropError('connect-failed', { detail: 'refused' })] });
  const t = await connectFtp(base({ connections: 1, open: f.open, ui: fakeUi() }));
  f.conns[0].closed = true;
  await assert.rejects(t.read('/a'), (err) => err.linkDown === true);
  await assert.rejects(t.stat('/a'), (err) => err.linkDown === true);
  assert.equal(f.opens.length, 2);
  await t.close();
});

test('connection dying during an operation: linkDown, transport down', async () => {
  const f = fakeOpen({ files: { '/a': 'A', '/b': 'B' }, dieOnRead: '/a' });
  const t = await connectFtp(base({ open: f.open, ui: fakeUi() }));
  await assert.rejects(t.read('/a'), (err) => err.linkDown === true);
  await assert.rejects(t.read('/b'), (err) => err.linkDown === true);
  await t.close();
});

test('NOOP keepalive on idle connections only', async () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  try {
    const f = fakeOpen({ files: { '/a': 'A' } });
    const t = await connectFtp(base({ connections: 2, open: f.open, ui: fakeUi() }));
    mock.timers.tick(KEEPALIVE_MS + 1);
    await new Promise((r) => setImmediate(r));
    assert.ok(f.conns.every((c) => c.noops >= 1), 'both idle connections sent NOOP');
    await t.close();
    const before = f.conns.map((c) => c.noops);
    mock.timers.tick(KEEPALIVE_MS * 3);
    assert.deepEqual(f.conns.map((c) => c.noops), before, 'no NOOP after close');
  } finally {
    mock.timers.reset();
  }
});

test('aborted signal while connecting the pool: aborted, every opened connection closed', async () => {
  const ac = new AbortController();
  const f = fakeOpen({
    beforeOpen: async (i) => {
      if (i === 1) {
        ac.abort();
        throw new IhadropError('aborted');
      }
    },
  });
  await assert.rejects(connectFtp(base({ open: f.open, ui: fakeUi(), signal: ac.signal })), { code: 'aborted' });
  assert.ok(f.conns.every((c) => c.closed));
});

test('close() closes every connection and is idempotent', async () => {
  const f = fakeOpen();
  const t = await connectFtp(base({ open: f.open, ui: fakeUi() }));
  await t.close();
  await t.close();
  assert.ok(f.conns.every((c) => c.closed));
});

test('ftp-no-chmod notice shown once per transport', async () => {
  const ui = fakeUi();
  const f = fakeOpen({ noChmod: true });
  const t = await connectFtp(base({ open: f.open, ui }));
  await Promise.all([t.write('/a', Buffer.from('a'), { mode: 0o644 }), t.write('/b', Buffer.from('b'), { mode: 0o644 }), t.chmod('/a', 0o600)]);
  assert.equal(ui.calls.filter(([n, a]) => n === 'notice' && a.code === 'ftp-no-chmod').length, 1);
  await t.close();
});

test('exec is unavailable; mkdirp creates the missing chain; pathSupported follows UTF8', async () => {
  const f = fakeOpen({ dirs: ['/www'], utf8: false });
  const t = await connectFtp(base({ open: f.open, ui: fakeUi() }));
  await assert.rejects(t.exec(['echo', 'x']), (err) => err.code === 'exec-unavailable' && err.linkDown !== true);
  await t.mkdirp('/www/a/b');
  assert.ok(f.dirs.has('/www/a') && f.dirs.has('/www/a/b'));
  assert.equal(t.pathSupported('/www/a.txt'), true);
  assert.equal(t.pathSupported('/www/zażółć.txt'), false);
  assert.equal((await t.lstat('/www/a')).type, 'dir');
  await t.close();

  const u = await connectFtp(base({ open: fakeOpen().open, ui: fakeUi() }));
  assert.equal(u.pathSupported('/www/zażółć.txt'), true);
  await u.close();
});

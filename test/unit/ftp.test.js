import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ftp from 'basic-ftp';
import { openFtpConnection } from '../../src/transport/ftp.js';
import { readKnownCerts } from '../../src/transport/known-certs.js';

const ftpErr = (code, message = `${code} server says no`) => new ftp.FTPError({ code, message });

/**
 * Fake basic-ftp Client. `files` maps absolute paths to Buffers (dirs are
 * implied by their children). `fail` maps an operation key (e.g. 'RETR /a')
 * to an array of errors thrown on successive calls.
 */
function fakeClient({
  files = {}, dirs = [], features = ['MLST', 'UTF8'], tls = {}, authTls = true, loginError = null, fail = {}, chmod = true,
  hiddenInList = [],
} = {}) {
  const sent = [];
  // Files the server has but leaves out of LIST (unreadable dir, HideNoAccess); SIZE still sees them.
  const sizeHidden = new Set(hiddenInList);
  const fs = new Map(Object.entries(files).map(([k, v]) => [k, Buffer.from(v)]));
  const dirSet = new Set(['/', ...dirs]);
  const failNext = (key) => {
    const list = fail[key];
    if (list && list.length > 0) {
      const err = list.shift();
      if (err === 'close') {
        client.closed = true;
        throw new Error('Socket closed');
      }
      throw err;
    }
  };
  const isDir = (p) => dirSet.has(p) || [...fs.keys(), ...dirSet].some((k) => k.startsWith(`${p}/`));
  const mlstLine = (p) => (isDir(p) ? ` type=dir;UNIX.mode=0755; ${p}` : ` type=file;size=${fs.get(p).length};UNIX.mode=0644; ${p}`);
  const client = {
    closed: false,
    sent,
    ftp: {
      socket: {
        authorized: tls.authorized ?? true,
        authorizationError: tls.authorizationError ?? null,
        getPeerCertificate: () => ({
          fingerprint256: tls.fingerprint256 ?? 'AA:BB:CC',
          subject: { CN: tls.cn ?? 'ftp.example.com' },
          issuer: { CN: 'Example CA' },
          subjectaltname: tls.san ?? 'DNS:ftp.example.com',
          valid_to: tls.validTo ?? 'Jan  1 00:00:00 2030 GMT',
        }),
      },
    },
    async connect() {
      sent.push('CONNECT');
      return { code: 220, message: '220 hello' };
    },
    async useTLS() {
      sent.push('AUTH TLS');
      if (!authTls) throw ftpErr(500, '500 AUTH not understood');
    },
    async sendIgnoringError(cmd) {
      sent.push(cmd);
    },
    async login(user) {
      sent.push(`USER ${user}`);
      if (loginError) throw loginError;
    },
    async useDefaultSettings() {
      sent.push('DEFAULTS');
    },
    async features() {
      return new Map(features.map((f) => [f, '']));
    },
    async send(cmd) {
      sent.push(cmd);
      failNext(cmd);
      if (cmd.startsWith('MLST ')) {
        const p = cmd.slice(5);
        if (!fs.has(p) && !isDir(p)) throw ftpErr(550, '550 No such file');
        return { code: 250, message: `250-Listing\n${mlstLine(p)}\n250 End` };
      }
      if (cmd.startsWith('SITE CHMOD ')) {
        if (!chmod) throw ftpErr(502, '502 SITE not implemented');
        return { code: 200, message: '200 ok' };
      }
      if (cmd.startsWith('MKD ')) {
        dirSet.add(cmd.slice(4));
        return { code: 257, message: '257 created' };
      }
      if (cmd.startsWith('RNFR ')) {
        const from = cmd.slice(5);
        if (!fs.has(from)) throw ftpErr(550, '550 RNFR command failed.');
        client.renameFrom = from;
        return { code: 350, message: '350 Ready for RNTO.' };
      }
      if (cmd.startsWith('RNTO ')) {
        const to = cmd.slice(5);
        fs.set(to, fs.get(client.renameFrom));
        fs.delete(client.renameFrom);
        return { code: 250, message: '250 Rename successful.' };
      }
      if (cmd.startsWith('SIZE ')) {
        const p = cmd.slice(5);
        if (sizeHidden.has(p) || fs.has(p)) return { code: 213, message: `213 ${(fs.get(p) ?? Buffer.alloc(0)).length}` };
        throw ftpErr(550, '550 Could not get file size.');
      }
      return { code: 200, message: '200 ok' };
    },
    async downloadTo(writable, p) {
      sent.push(`RETR ${p}`);
      failNext(`RETR ${p}`);
      if (!fs.has(p)) throw ftpErr(550, '550 Failed to open file');
      await new Promise((resolve, reject) => writable.end(fs.get(p), (e) => (e ? reject(e) : resolve())));
    },
    async uploadFrom(readable, p) {
      sent.push(`STOR ${p}`);
      failNext(`STOR ${p}`);
      const chunks = [];
      for await (const c of readable) chunks.push(Buffer.from(c));
      fs.set(p, Buffer.concat(chunks));
    },
    async list(p) {
      sent.push(`LIST ${p}`);
      failNext(`LIST ${p}`);
      if (!isDir(p)) throw ftpErr(550, '550 No such directory');
      const prefix = p === '/' ? '/' : `${p}/`;
      const names = new Set();
      for (const k of [...fs.keys(), ...dirSet]) {
        if (k.startsWith(prefix) && k !== p && !sizeHidden.has(k)) names.add(k.slice(prefix.length).split('/')[0]);
      }
      const lines = [...names].map((n) => {
        const full = prefix + n;
        return isDir(full)
          ? `drwxr-xr-x   2 u g   4096 Nov 17 10:00 ${n}`
          : `-rw-r--r--   1 u g ${String(fs.get(full).length).padStart(6)} Nov 17 10:00 ${n}`;
      });
      return ftp.parseList(lines.join('\r\n'));
    },
    async rename(from, to) {
      sent.push(`RNFR ${from}`, `RNTO ${to}`);
      failNext(`RNTO ${to}`);
      fs.set(to, fs.get(from));
      fs.delete(from);
    },
    async remove(p) {
      sent.push(`DELE ${p}`);
      failNext(`DELE ${p}`);
      fs.delete(p);
    },
    close() {
      client.closed = true;
    },
    files: fs,
  };
  return client;
}

function fakeUi({ accept = true } = {}) {
  const calls = [];
  return {
    calls,
    async confirmHostKey(arg) {
      calls.push(['confirmHostKey', arg]);
      return accept;
    },
    notice(arg) {
      calls.push(['notice', arg]);
    },
  };
}

async function withDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ihadrop-ftp-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const open = (client, over = {}) => openFtpConnection({
  host: 'ftp.example.com',
  port: 21,
  protocol: 'ftps',
  username: 'deploy',
  password: 'hunter2-secret',
  certsPath: '/nonexistent/known_certs',
  ui: fakeUi(),
  createClient: () => client,
  ...over,
});

test('connect order: AUTH TLS, certificate check, then USER', async () => {
  await withDir(async (dir) => {
    const client = fakeClient({ tls: { authorized: false, authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT' } });
    const order = [];
    const ui = fakeUi();
    const confirm = ui.confirmHostKey;
    ui.confirmHostKey = async (arg) => {
      order.push(...client.sent);
      return confirm(arg);
    };
    const certsPath = path.join(dir, 'known_certs');
    const conn = await open(client, { ui, certsPath });
    assert.deepEqual(order, ['CONNECT', 'AUTH TLS']);
    const [, arg] = ui.calls.find(([n]) => n === 'confirmHostKey');
    assert.equal(arg.keyType, 'tls-cert');
    assert.match(arg.fingerprint, /^SHA256:/);
    assert.equal(arg.reason, 'DEPTH_ZERO_SELF_SIGNED_CERT');
    assert.ok(arg.subject && arg.issuer && arg.validTo);
    assert.ok(client.sent.includes('USER deploy'));
    assert.match(await readKnownCerts(certsPath), /^ftp\.example\.com:21 sha256 SHA256:/);
    assert.equal(conn.certFingerprint, arg.fingerprint);
  });
});

test('TLS servername only for a host name, never for an IP address', async () => {
  const seen = [];
  const named = fakeClient();
  named.useTLS = async (opts) => seen.push(opts);
  await open(named);
  const ip = fakeClient();
  ip.useTLS = async (opts) => seen.push(opts);
  await open(ip, { host: '192.0.2.10' });
  assert.equal(seen[0].servername, 'ftp.example.com');
  assert.equal('servername' in seen[1], false);
  assert.equal(seen[1].host, '192.0.2.10');
});

test('rejected certificate: cert-rejected and no USER sent', async () => {
  const client = fakeClient({ tls: { authorized: false, authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT' } });
  await assert.rejects(open(client, { ui: fakeUi({ accept: false }) }), { code: 'cert-rejected' });
  assert.ok(!client.sent.some((c) => c.startsWith('USER')));
  assert.equal(client.closed, true);
});

test('trusted certificate: no prompt', async () => {
  const ui = fakeUi();
  await open(fakeClient(), { ui });
  assert.equal(ui.calls.filter(([n]) => n === 'confirmHostKey').length, 0);
});

test('trustedCert accepted earlier in this run skips the prompt', async () => {
  const ui = fakeUi();
  const client = fakeClient({ tls: { authorized: false, authorizationError: 'CERT_HAS_EXPIRED', validTo: 'Jan  1 00:00:00 2020 GMT' } });
  const first = await open(client, { ui });
  const again = await open(fakeClient({ tls: { authorized: false, authorizationError: 'CERT_HAS_EXPIRED', validTo: 'Jan  1 00:00:00 2020 GMT' } }), {
    ui, trustedCert: first.certFingerprint,
  });
  assert.equal(again.certFingerprint, first.certFingerprint);
  assert.equal(ui.calls.filter(([n]) => n === 'confirmHostKey').length, 1);
});

test('later pool connection with another untrusted certificate: cert-changed, no question', async () => {
  const ui = fakeUi();
  const client = fakeClient({ tls: { authorized: false, authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT', fingerprint256: 'DD:EE' } });
  await assert.rejects(open(client, { ui, trustedCert: 'SHA256:accepted' }), { code: 'cert-changed' });
  assert.equal(ui.calls.filter(([n]) => n === 'confirmHostKey').length, 0);
  assert.ok(!client.sent.some((c) => c.startsWith('USER')));
});

test('data connection TLS certificate must be the control connection one', async () => {
  const { EventEmitter } = await import('node:events');
  const client = fakeClient();
  const conn = await open(client);
  const dataSock = (fp) => Object.assign(new EventEmitter(), {
    destroyed: false,
    getPeerCertificate: () => ({ fingerprint256: fp }),
    destroy(err) {
      this.destroyed = true;
      this.err = err;
    },
  });
  const same = dataSock('AA:BB:CC');
  client.ftp.dataSocket = same;
  same.emit('secureConnect');
  assert.equal(same.destroyed, false);
  assert.equal(client.ftp.dataSocket, same);
  const other = dataSock('99:99:99');
  client.ftp.dataSocket = other;
  other.emit('secureConnect');
  assert.equal(other.destroyed, true);
  assert.match(other.err.message, /certificate/);
  void conn;
});

test('changed certificate is a hard stop', async () => {
  await withDir(async (dir) => {
    const certsPath = path.join(dir, 'known_certs');
    const { appendKnownCert } = await import('../../src/transport/known-certs.js');
    await appendKnownCert(certsPath, { host: 'ftp.example.com', port: 21, fingerprint: 'SHA256:old' });
    const client = fakeClient({ tls: { authorized: false, authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT' } });
    await assert.rejects(open(client, { certsPath }), (err) => {
      assert.equal(err.code, 'cert-changed');
      assert.equal(err.params.file, certsPath);
      return true;
    });
    assert.ok(!client.sent.some((c) => c.startsWith('USER')));
  });
});

test('ftps without TLS support: ftps-unavailable, no plain login', async () => {
  const client = fakeClient({ authTls: false });
  await assert.rejects(open(client), { code: 'ftps-unavailable' });
  assert.ok(!client.sent.some((c) => c.startsWith('USER')));
});

test('plain ftp: no TLS; the warning is the pool\'s (once per run), not each connection\'s', async () => {
  const ui = fakeUi();
  const client = fakeClient();
  await open(client, { ui, protocol: 'ftp' });
  assert.ok(!client.sent.includes('AUTH TLS'));
  assert.equal(ui.calls.filter(([n]) => n === 'notice').length, 0);
});

test('TLS negotiation that never ends: connect-failed after the time limit, client closed, no USER sent', async () => {
  const client = fakeClient();
  client.useTLS = () => {
    client.sent.push('AUTH TLS');
    return new Promise(() => {}); // the server says nothing after AUTH TLS
  };
  const started = Date.now();
  await assert.rejects(open(client, { tlsTimeoutMs: 30 }), (err) => {
    assert.equal(err.code, 'connect-failed');
    assert.match(err.params.detail, /TLS/);
    return true;
  });
  assert.ok(Date.now() - started < 2000);
  assert.equal(client.closed, true);
  assert.ok(!client.sent.some((c) => c.startsWith('USER')));
});

test('auth reply 530: ftp-auth-failed with the server text, never the password', async () => {
  const client = fakeClient({ loginError: ftpErr(530, '530 Login incorrect.') });
  await assert.rejects(open(client), (err) => {
    assert.equal(err.code, 'ftp-auth-failed');
    assert.equal(err.params.detail, '530 Login incorrect.');
    assert.equal(err.ftpCode, 530);
    assert.ok(!JSON.stringify({ ...err, params: err.params, message: err.message }).includes('hunter2'));
    return true;
  });
});

test('utf8 is read from FEAT', async () => {
  assert.equal((await open(fakeClient())).utf8, true);
  assert.equal((await open(fakeClient({ features: ['MLST'] }))).utf8, false);
});

test('read: 550 and the file exists -> throws; 550 and missing -> null', async () => {
  const client = fakeClient({ files: { '/www/a.txt': 'A' } });
  const conn = await open(client);
  assert.equal((await conn.read('/www/a.txt')).toString(), 'A');
  assert.equal(await conn.read('/www/none.txt'), null);
  // exists, but RETR is denied
  client.files.set('/www/locked.txt', Buffer.from('L'));
  const fail = fakeClient({ files: { '/www/locked.txt': 'L' }, fail: { 'RETR /www/locked.txt': [ftpErr(550, '550 Permission denied')] } });
  const c2 = await open(fail);
  await assert.rejects(c2.read('/www/locked.txt'), (err) => {
    assert.equal(err.code, 'transport-failed');
    assert.equal(err.ftpCode, 550);
    return true;
  });
});

test('stat: MLST when supported', async () => {
  const client = fakeClient({ files: { '/www/a.txt': 'abc' } });
  const conn = await open(client);
  assert.deepEqual(await conn.stat('/www/a.txt'), { type: 'file', mode: 0o644, size: 3 });
  assert.equal((await conn.stat('/www')).type, 'dir');
  assert.ok(client.sent.includes('MLST /www/a.txt'));
});

test('stat without MLST lists the parent', async () => {
  const client = fakeClient({ features: ['UTF8'], files: { '/www/my dir/zażółć.txt': 'abcd' } });
  const conn = await open(client);
  assert.deepEqual(await conn.stat('/www/my dir/zażółć.txt'), { type: 'file', mode: 0o644, size: 4 });
  assert.equal(await conn.stat('/www/my dir/none.txt'), null);
  assert.ok(client.sent.includes('LIST /www/my dir'));
});

test('stat: parent missing -> null; parent exists but cannot be listed -> throws', async () => {
  const client = fakeClient({ features: ['UTF8'], files: { '/www/a.txt': 'a' }, dirs: ['/www/locked'] });
  const conn = await open(client);
  assert.equal(await conn.stat('/www/nodir/x.txt'), null);
  const denied = fakeClient({
    features: ['UTF8'], dirs: ['/www/locked'], fail: { 'LIST /www/locked': [ftpErr(550, '550 Permission denied')] },
  });
  const c2 = await open(denied);
  await assert.rejects(c2.stat('/www/locked/x.txt'), { code: 'transport-failed' });
});

test('stat with MLST: 550 is checked through the parent listing', async () => {
  const client = fakeClient({ files: { '/www/a.txt': 'a' }, fail: { 'MLST /www/a.txt': [ftpErr(550, '550 denied')] } });
  const conn = await open(client);
  // MLST refused, but the parent listing shows the file
  assert.equal((await conn.stat('/www/a.txt')).type, 'file');
});

test('write with mode: STOR then SITE CHMOD', async () => {
  const client = fakeClient();
  const conn = await open(client);
  await conn.write('/www/run.sh', Buffer.from('#!/bin/sh'), { mode: 0o755 });
  assert.equal(client.files.get('/www/run.sh').toString(), '#!/bin/sh');
  const i = client.sent.indexOf('STOR /www/run.sh');
  assert.ok(i >= 0);
  assert.equal(client.sent[i + 1], 'SITE CHMOD 755 /www/run.sh');
});

test('SITE CHMOD not supported: resolves and marks the connection', async () => {
  const client = fakeClient({ chmod: false });
  const conn = await open(client);
  await conn.write('/www/a.txt', Buffer.from('a'), { mode: 0o644 });
  await conn.chmod('/www/a.txt', 0o600);
  assert.equal(conn.chmodUnsupported, true);
  assert.equal(client.sent.filter((c) => c.startsWith('SITE CHMOD')).length, 1);
});

test('SITE CHMOD denied (550) is an error', async () => {
  const client = fakeClient({ fail: { 'SITE CHMOD 600 /www/a.txt': [ftpErr(550, '550 denied')] } });
  const conn = await open(client);
  await assert.rejects(conn.chmod('/www/a.txt', 0o600), { code: 'transport-failed' });
});

test('exclusive write is not available over FTP', async () => {
  const conn = await open(fakeClient());
  await assert.rejects(conn.write('/www/x.php', Buffer.from('x'), { exclusive: true }), (err) => {
    assert.equal(err.code, 'transport-failed');
    assert.equal(err.created, false);
    return true;
  });
});

test('RNFR refused (target exists): plain error, never cannotOverwrite', async () => {
  const client = fakeClient({
    files: { '/www/.a.tmp': 'new', '/www/a.txt': 'old' },
    fail: { 'RNFR /www/.a.tmp': [ftpErr(550, '550 Permission denied')] },
  });
  const conn = await open(client);
  await assert.rejects(conn.rename('/www/.a.tmp', '/www/a.txt'), (err) => {
    assert.equal(err.code, 'transport-failed');
    assert.notEqual(err.cannotOverwrite, true);
    return true;
  });
  assert.equal(client.files.get('/www/a.txt').toString(), 'old');
});

test('file left out of LIST but answering SIZE exists (no MLST)', async () => {
  const client = fakeClient({ features: ['UTF8'], files: { '/www/a.txt': 'abc' }, hiddenInList: ['/www/a.txt'] });
  const conn = await open(client);
  assert.deepEqual(await conn.stat('/www/a.txt'), { type: 'file', mode: null, size: 3 });
  assert.equal(await conn.stat('/www/none.txt'), null);
});

test('rename onto an existing target refused -> cannotOverwrite; missing target -> plain error', async () => {
  const client = fakeClient({
    files: { '/www/.a.tmp': 'new', '/www/a.txt': 'old' },
    fail: { 'RNTO /www/a.txt': [ftpErr(553, '553 exists')], 'RNTO /www/b.txt': [ftpErr(553, '553 nope')] },
  });
  const conn = await open(client);
  await assert.rejects(conn.rename('/www/.a.tmp', '/www/a.txt'), (err) => err.cannotOverwrite === true);
  await assert.rejects(conn.rename('/www/.a.tmp', '/www/b.txt'), (err) => err.cannotOverwrite !== true && err.code === 'transport-failed');
});

test('data channel 425 on RETR is retried once; twice fails', async () => {
  const once = fakeClient({ files: { '/www/a.txt': 'A' }, fail: { 'RETR /www/a.txt': [ftpErr(425, "425 Can't open data connection")] } });
  assert.equal((await (await open(once)).read('/www/a.txt')).toString(), 'A');
  const twice = fakeClient({
    files: { '/www/a.txt': 'A' }, fail: { 'RETR /www/a.txt': [ftpErr(425, '425 x'), ftpErr(426, '426 y')] },
  });
  await assert.rejects((await open(twice)).read('/www/a.txt'), (err) => err.ftpCode === 426);
});

test('STOR retried once on 425; DELE, RNTO and SITE CHMOD never retried', async () => {
  const c = fakeClient({
    files: { '/www/d.txt': 'd', '/www/.t': 't' },
    fail: {
      'STOR /www/.t2': [ftpErr(425)],
      'DELE /www/d.txt': [ftpErr(425)],
      'RNTO /www/e.txt': [ftpErr(425)],
      'SITE CHMOD 644 /www/d.txt': [ftpErr(425)],
    },
  });
  const conn = await open(c);
  await conn.write('/www/.t2', Buffer.from('x'));
  await assert.rejects(conn.remove('/www/d.txt'), (err) => err.ftpCode === 425);
  await assert.rejects(conn.rename('/www/.t', '/www/e.txt'), (err) => err.ftpCode === 425);
  await assert.rejects(conn.chmod('/www/d.txt', 0o644), (err) => err.ftpCode === 425);
});

test('control connection closed: linkDown and conn.closed', async () => {
  const client = fakeClient({ files: { '/www/a.txt': 'A' }, fail: { 'RETR /www/a.txt': ['close'] } });
  const conn = await open(client);
  await assert.rejects(conn.read('/www/a.txt'), (err) => err.linkDown === true && err.code === 'transport-failed');
  assert.equal(conn.closed, true);
});

test('mkdir and noop send MKD and NOOP', async () => {
  const client = fakeClient();
  const conn = await open(client);
  await conn.mkdir('/www/new dir');
  await conn.noop();
  assert.ok(client.sent.includes('MKD /www/new dir'));
  assert.ok(client.sent.includes('NOOP'));
  conn.close();
  assert.equal(conn.closed, true);
});

test('aborted signal while connecting: aborted, client closed', async () => {
  const client = fakeClient();
  const ac = new AbortController();
  client.connect = () => new Promise(() => {});
  const p = open(client, { signal: ac.signal });
  ac.abort();
  await assert.rejects(p, { code: 'aborted' });
  assert.equal(client.closed, true);
});

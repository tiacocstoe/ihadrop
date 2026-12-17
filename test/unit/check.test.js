import test from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../../src/engine/check.js';
import { createMemoryTransport, trackReads } from '../helpers/memory-transport.js';
import { gitBlobId } from '../../src/hash.js';

const ALGO = 'sha1';
const WEBROOT = '/var/www/example';
const oidOf = (s) => gitBlobId(Buffer.isBuffer(s) ? s : Buffer.from(s), ALGO);
const loader = (s) => async () => Buffer.isBuffer(s) ? s : Buffer.from(s);

function change(rel, before, target) {
  return {
    path: rel,
    repoPath: rel,
    before: before === null ? null : oidOf(before),
    target: target === null ? null : oidOf(target),
    loadBefore: before === null ? null : loader(before),
    loadTarget: target === null ? null : loader(target),
  };
}

const signal = () => new AbortController().signal;
const run = (changes, transport, extra = {}) =>
  check({ changes, transport, webroot: WEBROOT, algo: ALGO, signal: signal(), ...extra });

test('check fills server state, mode and category', async () => {
  const t = createMemoryTransport({
    files: {
      [`${WEBROOT}/mod.txt`]: 'v1\n',
      [`${WEBROOT}/done.txt`]: 'v2\n',
      [`${WEBROOT}/del.txt`]: 'old\n',
    },
    modes: { [`${WEBROOT}/mod.txt`]: 0o640 },
  });
  const events = [];
  const items = await run(
    [change('mod.txt', 'v1\n', 'v2\n'), change('new.txt', null, 'x\n'), change('done.txt', 'v1\n', 'v2\n'), change('del.txt', 'old\n', null), change('gone.txt', 'old\n', null)],
    t,
    { onProgress: (e) => events.push(e) },
  );
  assert.deepEqual(items.map((i) => i.category), ['upload', 'new', 'uploaded', 'delete', 'deleted']);
  assert.equal(items[0].remotePath, `${WEBROOT}/mod.txt`);
  assert.equal(items[0].server.mode, 0o640);
  assert.equal(items[0].server.content.toString(), 'v1\n');
  assert.equal(items[0].server.oid, oidOf('v1\n'));
  assert.equal(items[1].server, null);
  // already in the target state: oid and mode are kept, the content is not
  assert.equal(items[2].server.oid, oidOf('v2\n'));
  assert.equal(items[2].server.content, null);
  assert.equal(items[0].path, 'mod.txt');
  assert.equal(typeof items[0].loadTarget, 'function');
  assert.equal(items[0].drift, undefined);
  assert.equal(events.length, 5);
});

test('drift missing vs content', async () => {
  const t = createMemoryTransport({ files: { [`${WEBROOT}/c.txt`]: 'surprise\n' } });
  const [missing, content] = await run([change('m.txt', 'a\n', 'b\n'), change('c.txt', 'a\n', 'b\n')], t);
  assert.equal(missing.category, 'drift');
  assert.deepEqual(missing.drift, { reason: 'missing', eolOnly: false });
  assert.equal(missing.server, null);
  assert.equal(content.category, 'drift');
  assert.deepEqual(content.drift, { reason: 'content', eolOnly: false });
});

test('CRLF-only difference sets eolOnly', async () => {
  const t = createMemoryTransport({
    files: {
      [`${WEBROOT}/before.txt`]: 'a\r\nb\r\n',
      [`${WEBROOT}/target.txt`]: 'c\r\nd\r\n',
      [`${WEBROOT}/other.txt`]: 'z\r\nz\r\n',
    },
  });
  const items = await run(
    [change('before.txt', 'a\nb\n', 'a2\nb\n'), change('target.txt', 'a\nb\n', 'c\nd\n'), change('other.txt', 'a\nb\n', 'c\nd\n')],
    t,
  );
  assert.equal(items[0].drift.eolOnly, true);
  assert.equal(items[1].drift.eolOnly, true);
  assert.equal(items[2].drift.eolOnly, false);
});

test('eolSide says which side matches modulo EOL, target first; CRLF in the repo counts too', async () => {
  const t = createMemoryTransport({
    files: {
      [`${WEBROOT}/base.txt`]: 'a\r\nb\r\n',
      [`${WEBROOT}/target.txt`]: 'c\r\nd\r\n',
      [`${WEBROOT}/both.txt`]: 'a\r\nb\n',
      // the repo keeps CRLF, the server has LF: both sides are normalized (as in the audit)
      [`${WEBROOT}/repo-crlf.txt`]: 'x\ny\n',
      [`${WEBROOT}/deleted.txt`]: 'g\r\n',
    },
  });
  const items = await run([
    change('base.txt', 'a\nb\n', 'a2\nb\n'),
    change('target.txt', 'a\nb\n', 'c\nd\n'),
    // the commit only changed line endings: the server matches both sides, target wins
    change('both.txt', 'a\nb\n', 'a\r\nb\r\n'),
    change('repo-crlf.txt', 'x\r\ny\r\n', 'z\r\n'),
    change('deleted.txt', 'g\n', null),
  ], t);
  assert.deepEqual(items.map((i) => i.drift?.eolSide ?? null), ['before', 'target', 'target', 'before', 'before']);
});

test('binary files are never eol-only (NUL in the first 8000 bytes)', async () => {
  const bin = (s) => Buffer.concat([Buffer.from([0]), Buffer.from(s)]);
  const t = createMemoryTransport({ files: { [`${WEBROOT}/img.bin`]: bin('a\r\nb\r\n') } });
  const [item] = await run([change('img.bin', bin('a\nb\n'), bin('q\n'))], t);
  assert.equal(item.category, 'drift');
  assert.deepEqual(item.drift, { reason: 'content', eolOnly: false });
});

test('eolOnly only compares sides with a loader (rollback shape)', async () => {
  const t = createMemoryTransport({ files: { [`${WEBROOT}/r.txt`]: 'a\r\nb\r\n' } });
  const c = change('r.txt', 'a\nb\n', 'q\n');
  // before matches modulo EOL, but its loader is null: that side is not compared
  const noBefore = { ...c, loadBefore: null };
  const [item] = await run([noBefore], t);
  assert.equal(item.category, 'drift');
  assert.equal(item.drift.eolOnly, false);

  const noBoth = { ...c, loadBefore: null, loadTarget: null };
  const [item2] = await run([noBoth], t);
  assert.equal(item2.drift.eolOnly, false);

  const withBefore = await run([c], t);
  assert.equal(withBefore[0].drift.eolOnly, true);
});

test('directory at file path is drift not-a-file', async () => {
  const t = createMemoryTransport({ files: {}, dirs: [`${WEBROOT}/d.txt`] });
  const [item] = await run([change('d.txt', 'a\n', 'b\n')], t);
  assert.equal(item.category, 'drift');
  assert.deepEqual(item.drift, { reason: 'not-a-file', eolOnly: false });
  assert.equal(item.server, null);
});

test('a symlink at the file path is drift not-a-file and is never read through', async () => {
  const t = createMemoryTransport({
    files: { '/etc/secret': 'v1\n' },
    symlinks: { [`${WEBROOT}/a.txt`]: '/etc/secret' },
  });
  const reads = [];
  const read = t.read.bind(t);
  t.read = async (p) => {
    reads.push(p);
    return read(p);
  };
  const [item] = await run([change('a.txt', 'v1\n', 'v2\n')], t);
  assert.equal(item.category, 'drift');
  assert.deepEqual(item.drift, { reason: 'not-a-file', eolOnly: false });
  assert.equal(item.server, null);
  assert.deepEqual(reads, []);
});

test('N1: a change path escaping the webroot stops the check before touching the server', async () => {
  const t = createMemoryTransport({ files: { '/var/www/x.php': 'v1\n' } });
  const lstat = t.lstat.bind(t);
  const seen = [];
  t.lstat = async (p) => {
    seen.push(p);
    return lstat(p);
  };
  await assert.rejects(run([change('../x.php', 'v1\n', 'v2\n')], t), (err) => err.code === 'path-outside-webroot');
  assert.deepEqual(seen, []);
});

test('check rethrows non-ENOENT read errors', async () => {
  const p = `${WEBROOT}/locked.txt`;
  const t = createMemoryTransport({ files: { [p]: 'secret\n' }, readErrors: { [p]: 'EACCES' } });
  assert.equal((await t.stat(p)).type, 'file'); // stat succeeds, only read fails
  await assert.rejects(run([change('locked.txt', null, 'x\n')], t), (e) => e.code === 'EACCES');
});

test('check rethrows stat errors', async () => {
  const p = `${WEBROOT}/locked.txt`;
  const t = createMemoryTransport({ files: { [p]: 'secret\n' }, statErrors: { [p]: 'EACCES' } });
  await assert.rejects(run([change('locked.txt', null, 'x\n')], t), (e) => e.code === 'EACCES');
});

test('stat says file but read returns null (race) is treated as missing', async () => {
  const base = createMemoryTransport({ files: { [`${WEBROOT}/race.txt`]: 'x' } });
  const t = { ...base, read: async () => null, stat: async (p) => base.stat(p) };
  const [item] = await run([change('race.txt', null, 'x\n')], t);
  assert.equal(item.server, null);
  assert.equal(item.category, 'new');
});

test('binary content compares byte-exact', async () => {
  const bin = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x80, 0x00]);
  const same = Buffer.from(bin);
  const t = createMemoryTransport({
    files: { [`${WEBROOT}/a.bin`]: same, [`${WEBROOT}/b.bin`]: Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x80, 0x01]) },
  });
  const newer = Buffer.from([0x01, 0x02]);
  const [a, b] = await run([change('a.bin', bin, newer), change('b.bin', bin, newer)], t);
  assert.equal(a.category, 'upload');
  assert.equal(a.server.oid, oidOf(bin));
  assert.equal(b.category, 'drift');
  assert.equal(b.drift.eolOnly, false);
});

for (const [readConcurrency, expected] of [[undefined, 8], [32, 32]]) {
  test(`check reads ${expected} files at a time when the transport says ${readConcurrency}, in the order of the changes`, async () => {
    const names = Array.from({ length: 80 }, (_, i) => `f${i}.txt`);
    const t = createMemoryTransport({ files: Object.fromEntries(names.map((n) => [`${WEBROOT}/${n}`, 'v1\n'])) });
    const inFlight = trackReads(t);
    const items = await run(names.map((n) => change(n, 'v1\n', 'v2\n')), { ...t, readConcurrency });
    assert.deepEqual(items.map((i) => i.path), names);
    assert.ok(items.every((i) => i.category === 'upload'));
    assert.equal(inFlight.max, expected);
  });
}

test('aborted signal throws IhadropError aborted', async () => {
  const ac = new AbortController();
  ac.abort();
  const t = createMemoryTransport({ files: {} });
  await assert.rejects(
    check({ changes: [change('a.txt', null, 'x\n')], transport: t, webroot: WEBROOT, algo: ALGO, signal: ac.signal }),
    (e) => e.name === 'IhadropError' && e.code === 'aborted',
  );
});

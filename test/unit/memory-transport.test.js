import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryTransport } from '../helpers/memory-transport.js';

test('read of missing path is null, stat of missing is null', async () => {
  const t = createMemoryTransport({ files: {} });
  assert.equal(await t.read('/a/b'), null);
  assert.equal(await t.stat('/a/b'), null);
});

test('stat reports files with default mode, dirs and implicit prefix dirs', async () => {
  const t = createMemoryTransport({ files: { '/w/sub/f.txt': 'abc', '/w/x.txt': 'x' }, dirs: ['/w/empty'], modes: { '/w/x.txt': 0o600 } });
  assert.deepEqual(await t.stat('/w/sub/f.txt'), { type: 'file', mode: 0o644, size: 3 });
  assert.equal((await t.stat('/w/x.txt')).mode, 0o600);
  assert.equal((await t.stat('/w/empty')).type, 'dir');
  assert.equal((await t.stat('/w/sub')).type, 'dir');
  assert.equal((await t.stat('/w')).type, 'dir');
});

test('readErrors affect only read, statErrors only stat', async () => {
  const t = createMemoryTransport({ files: { '/w/f': 'x', '/w/g': 'y' }, readErrors: { '/w/f': 'EACCES' }, statErrors: { '/w/g': 'EIO' } });
  await assert.rejects(t.read('/w/f'), (e) => e.code === 'EACCES');
  assert.equal((await t.stat('/w/f')).type, 'file');
  await assert.rejects(t.stat('/w/g'), (e) => e.code === 'EIO');
  assert.equal((await t.read('/w/g')).toString(), 'y');
});

test('mkdirp fails when a path segment is a file', async () => {
  const t = createMemoryTransport({ files: { '/w/a': 'x' } });
  await assert.rejects(t.mkdirp('/w/a/sub'), (e) => e.code === 'ENOTDIR');
  await assert.rejects(t.mkdirp('/w/a'), (e) => e.code === 'EEXIST');
  assert.equal((await t.stat('/w/a')).type, 'file');
});

test('write fails when the parent is a file', async () => {
  const t = createMemoryTransport({ files: { '/w/a': 'x' } });
  await assert.rejects(t.write('/w/a/x', Buffer.from('1')), (e) => e.code === 'ENOTDIR');
  await assert.rejects(t.rename('/w/a', '/w/a/y'), (e) => e.code === 'ENOTDIR');
});

test('rename onto a directory throws EISDIR', async () => {
  const t = createMemoryTransport({ files: { '/w/a': 'x' }, dirs: ['/w/d'] });
  await assert.rejects(t.rename('/w/a', '/w/d'), (e) => e.code === 'EISDIR');
  assert.equal((await t.stat('/w/d')).type, 'dir');
  assert.equal((await t.stat('/w/a')).type, 'file');
});

test('non-normalized or relative paths throw', async () => {
  const t = createMemoryTransport({ files: { '/w/a': 'x' } });
  for (const bad of ['/w//a', '/w/a/', 'w/a', '/w/./a', '/w/../w/a']) {
    await assert.rejects(t.read(bad), (e) => e.code === 'EINVAL', bad);
    await assert.rejects(t.stat(bad), (e) => e.code === 'EINVAL', bad);
    await assert.rejects(t.write(bad, Buffer.from('x')), (e) => e.code === 'EINVAL', bad);
  }
  await assert.rejects(t.rename('/w/a', '/w//b'), (e) => e.code === 'EINVAL');
  assert.equal((await t.stat('/')).type, 'dir');
});

test('write needs an existing parent directory; mkdirp creates it', async () => {
  const t = createMemoryTransport({ files: {}, dirs: ['/w'] });
  await assert.rejects(t.write('/w/new/f.txt', Buffer.from('1')), (e) => e.code === 'ENOENT');
  await t.mkdirp('/w/new');
  await t.write('/w/new/f.txt', Buffer.from('1'));
  assert.equal((await t.read('/w/new/f.txt')).toString(), '1');
  assert.deepEqual(t.ops, ['mkdirp /w/new', 'write /w/new/f.txt']);
});

test('exclusive write: an existing file, link or directory is EEXIST (created false) and untouched', async () => {
  const t = createMemoryTransport({ files: { '/w/f': 'a' }, dirs: ['/w/d'], symlinks: { '/w/l': '/w/f' } });
  for (const p of ['/w/f', '/w/l', '/w/d']) {
    await assert.rejects(t.write(p, Buffer.from('x'), { exclusive: true }), (e) => e.code === 'EEXIST' && e.created === false, p);
  }
  assert.equal(t.files.get('/w/f').toString(), 'a');
  await t.write('/w/new', Buffer.from('n'), { exclusive: true, mode: 0o600 });
  assert.equal((await t.stat('/w/new')).mode, 0o600);
  assert.deepEqual(t.ops, ['write /w/new']);
});

test('write keeps mode of an existing file, new files get 0644', async () => {
  const t = createMemoryTransport({ files: { '/w/f': 'a' }, modes: { '/w/f': 0o640 } });
  await t.write('/w/f', Buffer.from('b'));
  await t.write('/w/g', Buffer.from('c'));
  assert.equal((await t.stat('/w/f')).mode, 0o640);
  assert.equal((await t.stat('/w/g')).mode, 0o644);
});

test('remove of a missing file throws; chmod and remove are recorded', async () => {
  const t = createMemoryTransport({ files: { '/w/f': 'a' } });
  await assert.rejects(t.remove('/w/nope'), (e) => e.code === 'ENOENT');
  await t.chmod('/w/f', 0o640);
  await t.remove('/w/f');
  assert.deepEqual(t.ops, ['chmod /w/f 640', 'remove /w/f']);
  assert.equal(await t.read('/w/f'), null);
});

test('rename overwrites unless failRename; moves content and mode', async () => {
  const t = createMemoryTransport({ files: { '/w/a': 'A', '/w/b': 'B' }, modes: { '/w/a': 0o600 } });
  await t.rename('/w/a', '/w/b');
  assert.equal((await t.read('/w/b')).toString(), 'A');
  assert.equal((await t.stat('/w/b')).mode, 0o600);
  assert.equal(await t.read('/w/a'), null);
  assert.deepEqual(t.ops, ['rename /w/a -> /w/b']);

  const f = createMemoryTransport({ files: { '/w/a': 'A', '/w/b': 'B' }, failRename: true });
  await assert.rejects(f.rename('/w/a', '/w/b'));
  await f.rename('/w/a', '/w/c');
  assert.equal((await f.read('/w/c')).toString(), 'A');
});

test('failRename marks the error cannotOverwrite; renameErrors is a plain rename error', async () => {
  const f = createMemoryTransport({ files: { '/w/a': 'A', '/w/b': 'B' }, failRename: true });
  await assert.rejects(f.rename('/w/a', '/w/b'), (e) => e.code === 'EEXIST' && e.cannotOverwrite === true);

  const r = createMemoryTransport({ files: { '/w/a': 'A', '/w/b': 'B' }, renameErrors: { '/w/b': 'EACCES' } });
  await assert.rejects(r.rename('/w/a', '/w/b'), (e) => e.code === 'EACCES' && e.cannotOverwrite !== true);
  assert.equal((await r.read('/w/b')).toString(), 'B');
  assert.equal((await r.read('/w/a')).toString(), 'A');
});

test('write with a mode creates a new file with that mode', async () => {
  const t = createMemoryTransport({ files: {}, dirs: ['/w'] });
  await t.write('/w/f', Buffer.from('x'), { mode: 0o600 });
  assert.equal((await t.stat('/w/f')).mode, 0o600);
  assert.deepEqual(t.writes, [{ path: '/w/f', mode: 0o600 }]);
});

test('symlinks: lstat reports other, stat and read follow the link; statErrors hit lstat too', async () => {
  const t = createMemoryTransport({
    files: { '/w/real.txt': 'R' },
    symlinks: { '/w/link.txt': '/w/real.txt', '/w/dangling': '/w/nope' },
    statErrors: { '/w/bad': 'EIO' },
  });
  assert.deepEqual(await t.lstat('/w/link.txt'), { type: 'other', mode: 0o777, size: 0 });
  assert.equal((await t.stat('/w/link.txt')).type, 'file');
  assert.equal((await t.read('/w/link.txt')).toString(), 'R');
  assert.equal((await t.lstat('/w/dangling')).type, 'other');
  assert.equal(await t.stat('/w/dangling'), null);
  assert.equal((await t.lstat('/w/real.txt')).type, 'file');
  assert.equal((await t.lstat('/w')).type, 'dir');
  assert.equal(await t.lstat('/w/missing'), null);
  await assert.rejects(t.lstat('/w/bad'), (e) => e.code === 'EIO');
  // mutating a link is never legitimate for the engine
  await assert.rejects(t.write('/w/link.txt', Buffer.from('x')), (e) => e.code === 'EPERM');
  await assert.rejects(t.remove('/w/link.txt'), (e) => e.code === 'EPERM');
  await assert.rejects(t.rename('/w/real.txt', '/w/link.txt'), (e) => e.code === 'EPERM');
});

test('hooks run around write', async () => {
  const seen = [];
  const t = createMemoryTransport({
    files: {},
    dirs: ['/w'],
    hooks: { beforeWrite: (p) => seen.push(`before ${p}`), afterWrite: (p) => seen.push(`after ${p}`) },
  });
  await t.write('/w/f', Buffer.from('x'));
  assert.deepEqual(seen, ['before /w/f', 'after /w/f']);
});

test('exec rejects exec-unavailable without the option', async () => {
  const t = createMemoryTransport();
  await assert.rejects(t.exec(['php']), (e) => e.code === 'exec-unavailable');
});

test('exec delegates to the option', async () => {
  const t = createMemoryTransport({
    exec: async (argv) => ({ code: 0, stdout: Buffer.from(argv.join(' ')), stderr: Buffer.alloc(0) }),
  });
  assert.equal((await t.exec(['a', 'b'], {})).stdout.toString(), 'a b');
});

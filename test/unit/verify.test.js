import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verify } from '../../src/engine/verify.js';
import { gitBlobId } from '../../src/hash.js';
import { createMemoryTransport, trackReads } from '../helpers/memory-transport.js';

const ALGO = 'sha1';
const ROOT = '/var/www/example';

const applied = (path, op, target) => ({
  op,
  decision: 'auto',
  backupFile: null,
  item: {
    path,
    remotePath: `${ROOT}/${path}`,
    target: target === null ? null : gitBlobId(Buffer.from(target), ALGO),
  },
});

test('all good', async () => {
  const transport = createMemoryTransport({ files: { [`${ROOT}/a.txt`]: 'A' } });
  const res = await verify({
    applied: [applied('a.txt', 'write', 'A'), applied('gone.txt', 'delete', null)],
    transport,
    algo: ALGO,
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.results, [{ path: 'a.txt', ok: true }, { path: 'gone.txt', ok: true }]);
});

test('detects content mismatch and still-existing deleted file', async () => {
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'WRONG', [`${ROOT}/gone.txt`]: 'still here' },
  });
  const res = await verify({
    applied: [applied('a.txt', 'write', 'A'), applied('gone.txt', 'delete', null)],
    transport,
    algo: ALGO,
  });
  assert.equal(res.ok, false);
  assert.deepEqual(res.results, [
    { path: 'a.txt', ok: false, code: 'content-mismatch' },
    { path: 'gone.txt', ok: false, code: 'still-exists' },
  ]);
});

test('missing written file is a content mismatch', async () => {
  const transport = createMemoryTransport({ dirs: [ROOT] });
  const res = await verify({ applied: [applied('a.txt', 'write', 'A')], transport, algo: ALGO });
  assert.deepEqual(res.results, [{ path: 'a.txt', ok: false, code: 'content-mismatch' }]);
});

test('a directory in place of a deleted file counts as still-exists', async () => {
  const transport = createMemoryTransport({ dirs: [`${ROOT}/gone.txt`] });
  const res = await verify({ applied: [applied('gone.txt', 'delete', null)], transport, algo: ALGO });
  assert.deepEqual(res.results, [{ path: 'gone.txt', ok: false, code: 'still-exists' }]);
});

test('symlinks are not followed: a dangling link is still-exists, a link to the right content is a mismatch', async () => {
  const transport = createMemoryTransport({
    files: { '/srv/a.txt': 'A' },
    symlinks: { [`${ROOT}/gone.txt`]: '/srv/nope', [`${ROOT}/a.txt`]: '/srv/a.txt' },
  });
  const res = await verify({
    applied: [applied('a.txt', 'write', 'A'), applied('gone.txt', 'delete', null)],
    transport,
    algo: ALGO,
  });
  assert.deepEqual(res.results, [
    { path: 'a.txt', ok: false, code: 'content-mismatch' },
    { path: 'gone.txt', ok: false, code: 'still-exists' },
  ]);
});

test('transport errors become verify-read-failed and never throw', async () => {
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'A' },
    readErrors: { [`${ROOT}/a.txt`]: 'EIO' },
    statErrors: { [`${ROOT}/gone.txt`]: 'EIO' },
  });
  const res = await verify({
    applied: [applied('a.txt', 'write', 'A'), applied('gone.txt', 'delete', null)],
    transport,
    algo: ALGO,
  });
  assert.equal(res.ok, false);
  assert.deepEqual(res.results, [
    { path: 'a.txt', ok: false, code: 'verify-read-failed' },
    { path: 'gone.txt', ok: false, code: 'verify-read-failed' },
  ]);
});

test('nothing applied is ok and reports no progress', async () => {
  const events = [];
  const res = await verify({
    applied: [], transport: createMemoryTransport(), algo: ALGO, onProgress: (e) => events.push(e),
  });
  assert.deepEqual(res, { ok: true, results: [] });
  assert.deepEqual(events, []);
});

test('progress: the start, then a count after every write and delete, also one that could not be read', async () => {
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'A', [`${ROOT}/b.txt`]: 'B' },
    readErrors: { [`${ROOT}/b.txt`]: 'EIO' },
  });
  const events = [];
  const res = await verify({
    applied: [applied('a.txt', 'write', 'A'), applied('b.txt', 'write', 'B'), applied('gone.txt', 'delete', null)],
    transport,
    algo: ALGO,
    onProgress: (e) => events.push(e),
  });
  assert.deepEqual(res.results.map((r) => r.ok), [true, false, true]);
  assert.deepEqual(events, [
    { type: 'verify-start', total: 3 },
    { type: 'verify', done: 1, total: 3 },
    { type: 'verify', done: 2, total: 3 },
    { type: 'verify', done: 3, total: 3 },
    { type: 'verify-end' },
  ]);
});

test('a stop starts no new file, finishes the reads under way and says how far it got', async () => {
  const names = Array.from({ length: 20 }, (_, i) => `f${i}.txt`);
  const transport = createMemoryTransport({ files: Object.fromEntries(names.map((n) => [`${ROOT}/${n}`, n])) });
  const ac = new AbortController();
  const events = [];
  const res = await verify({
    applied: names.map((n) => applied(n, 'write', n)),
    transport,
    algo: ALGO,
    signal: ac.signal,
    onProgress: (e) => {
      events.push(e);
      if (e.type === 'verify') ac.abort();
    },
  });
  assert.equal(res.ok, false, 'not fully verified is not ok');
  assert.deepEqual(res.interrupted, { checked: 8, total: 20 });
  assert.deepEqual(res.results, names.slice(0, 8).map((path) => ({ path, ok: true })));
  assert.deepEqual(events.at(-1), { type: 'verify-end' });
});

for (const [readConcurrency, expected] of [[undefined, 8], [32, 32]]) {
  test(`reads ${expected} files at a time when the transport says ${readConcurrency}`, async () => {
    const names = Array.from({ length: 80 }, (_, i) => `f${i}.txt`);
    const transport = createMemoryTransport({ files: Object.fromEntries(names.map((n) => [`${ROOT}/${n}`, n])) });
    const inFlight = trackReads(transport);
    const res = await verify({
      applied: names.map((n) => applied(n, 'write', n)), transport: { ...transport, readConcurrency }, algo: ALGO,
    });
    assert.equal(res.ok, true);
    assert.equal(inFlight.max, expected);
  });
}

test('a stop after the last file was started leaves a complete verification', async () => {
  const transport = createMemoryTransport({ files: { [`${ROOT}/a.txt`]: 'A' } });
  const ac = new AbortController();
  const res = await verify({
    applied: [applied('a.txt', 'write', 'A')], transport, algo: ALGO, signal: ac.signal,
    onProgress: (e) => (e.type === 'verify' ? ac.abort() : undefined),
  });
  assert.deepEqual(res, { ok: true, results: [{ path: 'a.txt', ok: true }] });
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verify } from '../../src/engine/verify.js';
import { gitBlobId } from '../../src/hash.js';
import { createMemoryTransport } from '../helpers/memory-transport.js';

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

test('nothing applied is ok', async () => {
  const res = await verify({ applied: [], transport: createMemoryTransport(), algo: ALGO });
  assert.deepEqual(res, { ok: true, results: [] });
});

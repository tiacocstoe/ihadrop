import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gitBlobId } from '../../src/hash.js';

const run = promisify(execFile);

test('gitBlobId matches git hash-object (sha1)', () => {
  assert.equal(gitBlobId(Buffer.from('hello\n'), 'sha1'), 'ce013625030ba8dba906f756967f9e9ca394464a');
  assert.equal(gitBlobId(Buffer.alloc(0), 'sha1'), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
});

test('gitBlobId sha256 matches git', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ihadrop-hash-'));
  try {
    await run('git', ['init', '--quiet', '--object-format=sha256', dir]);
    const file = path.join(dir, 'input.txt');
    await writeFile(file, 'hello\n');
    const { stdout } = await run('git', ['-C', dir, 'hash-object', file]);
    const expectedFromGit = stdout.trim();
    assert.equal(expectedFromGit.length, 64);
    assert.equal(gitBlobId(Buffer.from('hello\n'), 'sha256'), expectedFromGit);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

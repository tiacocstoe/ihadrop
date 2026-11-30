import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { guardStreams } from '../../src/cli/guard-streams.js';

const errorWith = (code) => Object.assign(new Error(`write ${code}`), { code, syscall: 'write' });

test('fix3 M3: guardStreams swallows late EIO/EPIPE write errors on stdout and stderr', () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  guardStreams(stdout, stderr);
  for (const s of [stdout, stderr]) {
    assert.doesNotThrow(() => s.emit('error', errorWith('EIO')));
    assert.doesNotThrow(() => s.emit('error', errorWith('EPIPE')));
  }
});

test('fix3 M3: guardStreams lets other stream errors surface', () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  guardStreams(stdout, stderr);
  const other = errorWith('ENOSPC');
  assert.throws(() => stdout.emit('error', other), other);
  assert.throws(() => stderr.emit('error', other), other);
});

test('fix3 M3: the guard stays attached (permanent), not removed after one error', () => {
  const stdout = new PassThrough();
  guardStreams(stdout);
  stdout.emit('error', errorWith('EIO'));
  assert.equal(stdout.listenerCount('error'), 1);
  assert.doesNotThrow(() => stdout.emit('error', errorWith('EIO')));
});

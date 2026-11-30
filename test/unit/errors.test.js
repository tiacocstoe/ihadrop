import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IhadropError, errorDetail, isEnoent } from '../../src/errors.js';

test('errorDetail: op, path and detail of an IhadropError; message of a plain error', () => {
  assert.equal(errorDetail(new IhadropError('transport-failed', { op: 'write', path: '/w/a', detail: 'Permission denied' })),
    'write /w/a: Permission denied');
  assert.equal(errorDetail(new IhadropError('transport-failed', { op: 'lstat', detail: 'boom' })), 'lstat: boom');
  assert.equal(errorDetail(new IhadropError('git-failed', { args: 'diff a b', stderr: 'fatal: bad' })), 'diff a b: fatal: bad');
  assert.equal(errorDetail(new IhadropError('aborted')), 'aborted');
  assert.equal(errorDetail(new Error('plain')), 'plain');
  assert.equal(errorDetail('text'), 'text');
});

test('IhadropError carries code and params', () => {
  const e = new IhadropError('wrong-branch', { current: 'a', expected: 'b' });
  assert.equal(e.code, 'wrong-branch');
  assert.deepEqual(e.params, { current: 'a', expected: 'b' });
  assert.equal(e.message, 'wrong-branch');
  assert.ok(e instanceof Error);
  assert.ok(e instanceof IhadropError);
});

test('IhadropError params default to an empty object', () => {
  const e = new IhadropError('no-params');
  assert.deepEqual(e.params, {});
});

test('isEnoent recognizes ENOENT errors only', () => {
  const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });
  const eacces = Object.assign(new Error('denied'), { code: 'EACCES' });
  assert.equal(isEnoent(enoent), true);
  assert.equal(isEnoent(eacces), false);
  assert.equal(isEnoent(new Error('plain')), false);
  assert.equal(isEnoent(null), false);
  assert.equal(isEnoent(undefined), false);
});

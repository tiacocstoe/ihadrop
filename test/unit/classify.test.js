import test from 'node:test';
import assert from 'node:assert/strict';
import { classify } from '../../src/engine/classify.js';

for (const [name, input, expected] of [
  ['modified, server=base', { before: 'B', target: 'T', server: 'B' }, 'upload'],
  ['modified, server=target', { before: 'B', target: 'T', server: 'T' }, 'uploaded'],
  ['modified, missing', { before: 'B', target: 'T', server: null }, 'drift'],
  ['modified, other', { before: 'B', target: 'T', server: 'X' }, 'drift'],
  ['added, missing', { before: null, target: 'T', server: null }, 'new'],
  ['added, server=target', { before: null, target: 'T', server: 'T' }, 'uploaded'],
  ['added, other', { before: null, target: 'T', server: 'X' }, 'drift'],
  ['deleted, server=base', { before: 'B', target: null, server: 'B' }, 'delete'],
  ['deleted, missing', { before: 'B', target: null, server: null }, 'deleted'],
  ['deleted, other', { before: 'B', target: null, server: 'X' }, 'drift'],
  ['rollback of an add (before=T, target=null), server=T', { before: 'T', target: null, server: 'T' }, 'delete'],
  ['rollback of a delete (before=null, target=B), server missing', { before: null, target: 'B', server: null }, 'new'],
]) {
  test(`classify: ${name}`, () => assert.equal(classify(input), expected));
}

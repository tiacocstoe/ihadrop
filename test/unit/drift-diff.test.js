import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { createGit } from '../../src/git.js';
import { driftDiffResult, sideDiff } from '../../src/engine/drift-diff.js';

const git = createGit(tmpdir());
const load = (s) => async () => Buffer.from(s);

test('sideDiff ignores CR at end of line and says that line endings differ too', async () => {
  const d = await sideDiff(git, Buffer.from('a\r\nb\r\nc\r\n'), load('a\nB\nc\n'), 'base');
  assert.match(d.text, /^-b\r?$/m);
  assert.match(d.text, /^\+B$/m);
  // the unchanged lines are not shown as changed
  assert.doesNotMatch(d.text, /^-a/m);
  assert.doesNotMatch(d.text, /^\+c/m);
  assert.equal(d.eolAlso, true);
});

test('sideDiff with the same line endings: eolAlso false', async () => {
  const d = await sideDiff(git, Buffer.from('a\nb\n'), load('a\nB\n'), 'target');
  assert.match(d.text, /^\+\+\+ target$/m);
  assert.equal(d.eolAlso, false);
});

test('sideDiff without a loader is null; driftDiffResult combines the sides', async () => {
  assert.equal(await sideDiff(git, Buffer.from('x'), null, 'base'), null);
  assert.deepEqual(driftDiffResult(null, { text: 't', eolAlso: false }), { vsBefore: null, vsTarget: 't', eolAlso: false });
  assert.deepEqual(driftDiffResult({ text: 'b', eolAlso: true }, { text: 't', eolAlso: false }), { vsBefore: 'b', vsTarget: 't', eolAlso: true });
});

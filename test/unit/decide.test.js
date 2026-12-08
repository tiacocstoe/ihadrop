import test from 'node:test';
import assert from 'node:assert/strict';
import { decide } from '../../src/engine/decide.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';

const WORD = 'deploy';

function item(path, category, extra = {}) {
  return {
    path,
    repoPath: path,
    remotePath: `/var/www/example/${path}`,
    before: 'b',
    target: 't',
    loadBefore: async () => Buffer.from('b'),
    loadTarget: async () => Buffer.from('t'),
    server: null,
    category,
    ...extra,
  };
}

const drift = (path, reason = 'content', extra = {}) =>
  item(path, 'drift', { drift: { reason, eolOnly: false }, ...extra });

const run = (items, script, extra = {}) => {
  const ui = createScriptedUi(script);
  const controller = extra.controller ?? new AbortController();
  return decide({
    items,
    ui,
    confirmWord: WORD,
    signal: controller.signal,
    makeDiff: async () => ({ vsBefore: 'x', vsTarget: 'y' }),
    ...extra,
  }).then((result) => ({ result, ui }));
};

const methods = (ui) => ui.calls.map(([m]) => m);

test('eol-only drift is taken to the target without a question, counted in the plan', async () => {
  const eol = (path, side, extra = {}) => item(path, 'drift', { drift: { reason: 'content', eolOnly: true, eolSide: side }, ...extra });
  const items = [eol('a.php', 'before'), eol('b.php', 'target'), drift('c.php'), eol('gone.php', 'before', { target: null })];
  const { result, ui } = await run(items, { drift: { 'c.php': 'overwrite' }, confirmDeletes: true, word: WORD });
  assert.equal(result.status, 'confirmed');
  assert.deepEqual(ui.calls.filter(([m]) => m === 'resolveDrift').map(([, i]) => i.path), ['c.php']);
  assert.deepEqual(result.actions.map((a) => [a.item.path, a.op, a.decision]), [
    ['a.php', 'write', 'eol-only'], ['b.php', 'write', 'eol-only'], ['c.php', 'write', 'overwrite'], ['gone.php', 'delete', 'eol-only'],
  ]);
  // a deletion is still confirmed as a group
  assert.deepEqual(ui.calls.find(([m]) => m === 'confirmDeletes')[1], ['gone.php']);
  const plan = ui.calls.find(([m]) => m === 'askConfirmWord')[1].plan;
  assert.deepEqual(plan, { write: 3, delete: 1, skip: 0, eol: 3 });
});

test('eol-only drift still needs the confirm word', async () => {
  const items = [item('a.php', 'drift', { drift: { reason: 'content', eolOnly: true, eolSide: 'before' } })];
  const { result } = await run(items, { word: 'nope' });
  assert.equal(result.status, 'aborted');
  assert.equal(result.reason, 'word-mismatch');
});

test('plain categories become actions without drift questions', async () => {
  const items = [item('a.txt', 'upload'), item('b.txt', 'new'), item('c.txt', 'delete', { target: null })];
  const { result, ui } = await run(items, { confirmDeletes: true, word: WORD });
  assert.equal(result.status, 'confirmed');
  assert.deepEqual(
    result.actions.map((a) => [a.item.path, a.op, a.decision]),
    [['a.txt', 'write', 'auto'], ['b.txt', 'write', 'auto'], ['c.txt', 'delete', 'auto']],
  );
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(methods(ui), ['confirmDeletes', 'askConfirmWord']);
  assert.deepEqual(ui.calls[0][1], ['c.txt']);
  assert.deepEqual(ui.calls[1][1], { plan: { write: 2, delete: 1, skip: 0 }, word: WORD });
});

test('drift overwrite on deleted file becomes delete action', async () => {
  const items = [drift('gone.txt', 'content', { target: null }), drift('kept.txt')];
  const { result } = await run(items, {
    drift: { 'gone.txt': 'overwrite', 'kept.txt': 'overwrite' },
    confirmDeletes: true,
    word: WORD,
  });
  assert.equal(result.status, 'confirmed');
  assert.deepEqual(
    result.actions.map((a) => [a.item.path, a.op, a.decision]),
    [['gone.txt', 'delete', 'overwrite'], ['kept.txt', 'write', 'overwrite']],
  );
});

test('drift overwrite on a deleted file goes through confirmDeletes with the exact paths', async () => {
  const items = [
    item('plain-del.txt', 'delete', { target: null }),
    drift('gone.txt', 'content', { target: null }),
    drift('kept.txt'),
  ];
  const { result, ui } = await run(items, {
    drift: { 'gone.txt': 'overwrite', 'kept.txt': 'overwrite' },
    confirmDeletes: true,
    word: WORD,
  });
  assert.equal(result.status, 'confirmed');
  const deletes = ui.calls.filter(([m]) => m === 'confirmDeletes');
  assert.deepEqual(deletes, [['confirmDeletes', ['plain-del.txt', 'gone.txt']]]);
  assert.ok(methods(ui).indexOf('confirmDeletes') < methods(ui).indexOf('askConfirmWord'));
});

test('declined deletion of an overwrite-on-deleted drift item: skipped, never deleted', async () => {
  const items = [drift('gone.txt', 'content', { target: null }), drift('kept.txt')];
  const { result, ui } = await run(items, {
    drift: { 'gone.txt': 'overwrite', 'kept.txt': 'overwrite' },
    confirmDeletes: false,
    word: WORD,
  });
  assert.deepEqual(ui.calls.filter(([m]) => m === 'confirmDeletes'), [['confirmDeletes', ['gone.txt']]]);
  assert.equal(result.status, 'confirmed');
  assert.deepEqual(result.actions.map((a) => [a.item.path, a.op]), [['kept.txt', 'write']]);
  assert.deepEqual(result.skipped.map((i) => i.path), ['gone.txt']);
  assert.deepEqual(ui.calls.find(([m]) => m === 'askConfirmWord')[1].plan, { write: 1, delete: 0, skip: 1 });
});

test('drift not-a-file never offers overwrite', async () => {
  const seen = [];
  const items = [drift('dir', 'not-a-file'), drift('other.txt', 'content')];
  const { result } = await run(items, {
    drift: { dir: 'skip', 'other.txt': 'skip' },
    onResolveDrift: (it, ctx) => seen.push([it.path, ctx.options]),
  });
  assert.deepEqual(seen[0], ['dir', ['diff', 'skip', 'abort']]);
  assert.deepEqual(seen[1], ['other.txt', ['diff', 'overwrite', 'skip', 'abort']]);
  assert.equal(result.status, 'nothing');
  assert.deepEqual(result.skipped.map((i) => i.path), ['dir', 'other.txt']);
});

test('overwrite answered for not-a-file is treated as abort', async () => {
  const { result } = await run([drift('dir', 'not-a-file')], { drift: { dir: 'overwrite' } });
  assert.equal(result.status, 'aborted');
  assert.equal(result.reason, 'user');
});

test('invalid or diff drift answers are treated as abort', async () => {
  for (const answer of ['diff', 'bogus', undefined, 42]) {
    const { result } = await run([drift('x.txt')], { drift: { 'x.txt': answer } });
    assert.equal(result.status, 'aborted', String(answer));
    assert.equal(result.reason, 'user');
  }
});

test('abort on drift returns aborted and asks nothing more', async () => {
  const items = [drift('a.txt'), drift('b.txt'), item('c.txt', 'delete', { target: null })];
  const { result, ui } = await run(items, { drift: { 'a.txt': 'abort', 'b.txt': 'overwrite' }, confirmDeletes: true, word: WORD });
  assert.equal(result.status, 'aborted');
  assert.equal(result.reason, 'user');
  assert.deepEqual(result.actions, []);
  assert.deepEqual(methods(ui), ['resolveDrift']);
});

test('drift questions come in item order, then deletions, then the word', async () => {
  const items = [
    item('d.txt', 'delete', { target: null }),
    drift('a.txt'),
    item('u.txt', 'upload'),
    drift('b.txt'),
  ];
  const { result, ui } = await run(items, {
    drift: { 'a.txt': 'overwrite', 'b.txt': 'skip' },
    confirmDeletes: true,
    word: WORD,
  });
  assert.equal(result.status, 'confirmed');
  assert.deepEqual(methods(ui), ['resolveDrift', 'resolveDrift', 'confirmDeletes', 'askConfirmWord']);
  assert.deepEqual(ui.calls.slice(0, 2).map(([, i]) => i.path), ['a.txt', 'b.txt']);
  assert.deepEqual(ui.calls[2][1], ['d.txt']);
  assert.deepEqual(ui.calls[3][1].plan, { write: 2, delete: 1, skip: 1 });
});

test('declined deletions are skipped, writes remain', async () => {
  const items = [item('a.txt', 'upload'), item('c.txt', 'delete', { target: null })];
  const { result, ui } = await run(items, { confirmDeletes: false, word: WORD });
  assert.equal(result.status, 'confirmed');
  assert.deepEqual(result.actions.map((a) => a.item.path), ['a.txt']);
  assert.deepEqual(result.skipped.map((i) => i.path), ['c.txt']);
  assert.deepEqual(ui.calls[1][1].plan, { write: 1, delete: 0, skip: 1 });
});

test('only strict true confirms deletions', async () => {
  const { result } = await run([item('c.txt', 'delete', { target: null })], { confirmDeletes: 'yes' });
  assert.equal(result.status, 'nothing');
  assert.deepEqual(result.skipped.map((i) => i.path), ['c.txt']);
});

test('declined deletions only yields nothing without asking for the word', async () => {
  const { result, ui } = await run([item('c.txt', 'delete', { target: null })], { confirmDeletes: false });
  assert.equal(result.status, 'nothing');
  assert.deepEqual(methods(ui), ['confirmDeletes']);
});

test('wrong confirm word aborts with word-mismatch', async () => {
  const { result } = await run([item('a.txt', 'upload')], { word: 'nope' });
  assert.equal(result.status, 'aborted');
  assert.equal(result.reason, 'word-mismatch');
  assert.deepEqual(result.actions, []);
});

test('confirm word is trimmed but otherwise exact', async () => {
  const ok = await run([item('a.txt', 'upload')], { word: `  ${WORD}\n` });
  assert.equal(ok.result.status, 'confirmed');
  const upper = await run([item('a.txt', 'upload')], { word: WORD.toUpperCase() });
  assert.equal(upper.result.reason, 'word-mismatch');
});

test('null or non-string confirm word aborts as user', async () => {
  const none = await run([item('a.txt', 'upload')], {});
  assert.equal(none.result.status, 'aborted');
  assert.equal(none.result.reason, 'user');
  const num = await run([item('a.txt', 'upload')], { word: 42 });
  assert.equal(num.result.reason, 'user');
});

test('signal aborted before first question returns aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  const { result, ui } = await run([drift('a.txt')], { drift: { 'a.txt': 'overwrite' } }, { controller });
  assert.equal(result.status, 'aborted');
  assert.equal(result.reason, 'signal');
  assert.deepEqual(ui.calls, []);
});

test('signal aborted during questions returns aborted', async () => {
  const controller = new AbortController();
  const { result, ui } = await run(
    [drift('a.txt'), drift('b.txt')],
    { drift: { 'a.txt': 'overwrite', 'b.txt': 'overwrite' }, onResolveDrift: () => controller.abort() },
    { controller },
  );
  assert.equal(result.status, 'aborted');
  assert.equal(result.reason, 'signal');
  assert.deepEqual(methods(ui), ['resolveDrift']);
});

test('signal aborted while the word is being asked returns aborted, not confirmed', async () => {
  const controller = new AbortController();
  const ui = createScriptedUi({ word: WORD });
  const origAsk = ui.askConfirmWord;
  ui.askConfirmWord = async (arg) => {
    const word = await origAsk(arg);
    controller.abort();
    return word;
  };
  const result = await decide({
    items: [item('a.txt', 'upload')],
    ui,
    confirmWord: WORD,
    signal: controller.signal,
    makeDiff: async () => ({}),
  });
  assert.equal(result.status, 'aborted');
  assert.equal(result.reason, 'signal');
  assert.deepEqual(result.actions, []);
});

test('only already-uploaded items yields nothing', async () => {
  const { result, ui } = await run([item('a.txt', 'uploaded'), item('b.txt', 'deleted')], {});
  assert.equal(result.status, 'nothing');
  assert.deepEqual(result.actions, []);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(ui.calls, []);
});

test('ctx.diff delegates to makeDiff for that item', async () => {
  let diffed = null;
  const items = [drift('a.txt')];
  const ui = createScriptedUi({
    drift: { 'a.txt': 'skip' },
    onResolveDrift: async (it, ctx) => { diffed = await ctx.diff(); },
  });
  await decide({
    items,
    ui,
    confirmWord: WORD,
    signal: new AbortController().signal,
    makeDiff: async (it) => ({ vsBefore: it.path, vsTarget: 'T' }),
  });
  assert.deepEqual(diffed, { vsBefore: 'a.txt', vsTarget: 'T' });
});

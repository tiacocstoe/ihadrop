import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { styleText } from 'node:util';
import { renderCheck } from '../../src/cli/render.js';
import { createTtyUi } from '../../src/cli/ui-tty.js';
import { createAnswersUi } from '../../src/cli/ui-answers.js';
import { createT } from '../../src/i18n/index.js';

// Round 4 UI/render items: I1, I3, I7, m5, m11, m12 (prompt), K1 (fixed keys), U5 (prompt).

const t = createT('en');
const tPl = createT('pl');
const TARGET = { username: 'deploy', host: 'example.com', port: 22, webroot: '/var/www/example', env: 'stage' };
const FLUSH_MS = 20;
const FEED_MS = 40;

function fakeTerminal(script = []) {
  const queue = [...script];
  const input = new PassThrough();
  input.isTTY = true;
  input.isRaw = false;
  let timer = null;
  input.setRawMode = (value) => {
    input.isRaw = value;
    clearTimeout(timer);
    timer = null;
    if (value && queue.length > 0) {
      timer = setTimeout(() => {
        timer = null;
        input.write(queue.shift());
      }, FEED_MS);
    }
    return input;
  };
  const output = new PassThrough();
  output.isTTY = true;
  output.columns = 80;
  let text = '';
  output.on('data', (d) => {
    text += d.toString('utf8');
  });
  return { input, output, get text() { return text; } };
}

const tty = (term, tr = t, extra = {}) => createTtyUi({
  input: term.input, output: term.output, t: tr, color: false, flushMs: FLUSH_MS, ...extra,
});

test('I1: the summary line with colour on shows the painted DRIFT count, not escaped garbage', () => {
  const text = renderCheck({
    range: null, outside: [], excluded: [], skipped: [],
    items: [{ path: 'a.php', category: 'upload' }, { path: 'b.php', category: 'drift', drift: { reason: 'content', eolOnly: false } }],
  }, t, { color: true });
  const drift = styleText(['bold', 'red'], `${t('category.drift')}: 1`, { validateStream: false });
  const expected = `${t('report.summary', { counts: `${t('category.upload')}: 1, ${drift}` })}`;
  assert.ok(text.split('\n').includes(expected), JSON.stringify(text));
  assert.ok(!text.includes('\\x1b'), JSON.stringify(text));
});

test('I7: showCheck and the confirm prompt print the target (sanitized)', async () => {
  const text = renderCheck({ target: { ...TARGET, host: 'evil\u001b[2Jhost' }, range: null, items: [], outside: [], excluded: [], skipped: [] }, t);
  assert.ok(text.includes(t('report.target', { ...TARGET, host: 'evil\\x1b[2Jhost' })), text);
  assert.ok(!text.includes('\u001b'), text);

  const term = fakeTerminal(['stage\r']);
  await tty(term).askConfirmWord({ plan: { write: 1, delete: 0, skip: 0 }, word: 'stage', target: TARGET });
  assert.ok(term.text.includes(t('report.target', TARGET)), term.text);
});

test('I7: answers mode output shows the target and the plan at the confirm word', async () => {
  let out = '';
  const ui = createAnswersUi({ confirmWord: 'stage' }, { output: { write: (s) => { out += s; } }, t });
  await ui.showCheck({ target: TARGET, range: null, items: [], outside: [], excluded: [], skipped: [] });
  assert.ok(out.includes(t('report.target', TARGET)), out);
  out = '';
  assert.equal(await ui.askConfirmWord({ plan: { write: 2, delete: 0, skip: 0 }, word: 'stage', target: TARGET }), 'stage');
  assert.ok(out.includes(t('report.target', TARGET)), out);
  assert.ok(out.includes(t('prompt.plan', { write: 2, delete: 0, skip: 0 })), out);
});

test('I3: unrestorable files are shown in the check and counted in the confirm plan line', async () => {
  const text = renderCheck({
    kind: 'rollback', rollbackOf: '2026-11-15_120000', target: TARGET, unrestorable: ['lost.php'],
    range: null, items: [{ path: 'a.php', category: 'upload' }], outside: [], excluded: [], skipped: [],
  }, t);
  assert.ok(text.includes(t('report.unrestorable', { count: 1 })), text);
  assert.ok(text.includes('lost.php'), text);

  const term = fakeTerminal(['stage\r']);
  await tty(term).askConfirmWord({ plan: { write: 1, delete: 0, skip: 0, unrestorable: 1 }, word: 'stage', target: TARGET });
  assert.ok(term.text.includes(t('prompt.plan.unrestorable', { count: 1 })), term.text);
});

test('m5: rollback check has a "Rollback of <id>" header and rollback category labels (en, pl)', () => {
  for (const tr of [t, tPl]) {
    const text = renderCheck({
      kind: 'rollback', rollbackOf: '2026-11-15_120000', range: null, outside: [], excluded: [], skipped: [],
      items: [
        { path: 'a.php', category: 'upload' }, { path: 'b.php', category: 'uploaded' }, { path: 'c.php', category: 'delete' },
      ],
    }, tr);
    assert.ok(text.includes(tr('report.rollback-of', { id: '2026-11-15_120000' })), text);
    for (const c of ['upload', 'uploaded', 'delete']) assert.ok(text.includes(`${tr(`category.rollback.${c}`)}: 1`), text);
    assert.ok(!text.includes(`${tr('category.upload')}: 1`), text);
  }
  assert.notEqual(t('category.rollback.uploaded'), t('category.uploaded'));
});

test('m11: a terminal reporting 0 columns is treated as 80 wide', async () => {
  const term = fakeTerminal();
  term.output.columns = 0;
  const p = 'modules/some/long/path/file.php';
  await tty(term).progress({ type: 'check', path: p });
  assert.ok(term.text.includes(t('prompt.progress.check', { path: p })), JSON.stringify(term.text));
});

test('m12: a second passphrase prompt says the previous one was wrong', async () => {
  const term = fakeTerminal(['x\r']);
  await tty(term).askSecret({ kind: 'passphrase', target: '~/.ssh/id', attempt: 2 });
  assert.ok(term.text.includes(t('prompt.secret.wrong-passphrase')), term.text);
  const first = fakeTerminal(['x\r']);
  await tty(first).askSecret({ kind: 'passphrase', target: '~/.ssh/id', attempt: 1 });
  assert.ok(!first.text.includes(t('prompt.secret.wrong-passphrase')), first.text);
});

const driftItem = { path: 'a.php', category: 'drift', drift: { reason: 'content', eolOnly: false } };
const ALL = ['diff', 'overwrite', 'skip', 'abort'];

test('K1: pl UI uses the English keys: accepts o and s, rejects n and p', async () => {
  let term = fakeTerminal(['n\r', 'o\r']);
  assert.equal(await tty(term, tPl).resolveDrift(driftItem, { options: ALL, diff: async () => ({}) }), 'overwrite');
  assert.ok(term.text.includes(tPl('prompt.invalid-choice', { answer: 'n', keys: 'd/o/s/q' })), term.text);
  assert.ok(term.text.includes('[o]') && term.text.includes('[s]') && term.text.includes('[q]'), term.text);
  term = fakeTerminal(['p\r', 's\r']);
  assert.equal(await tty(term, tPl).resolveDrift(driftItem, { options: ALL, diff: async () => ({}) }), 'skip');
  assert.ok(term.text.includes(tPl('prompt.invalid-choice', { answer: 'p', keys: 'd/o/s/q' })), term.text);
  term = fakeTerminal(['p\r', 'q\r']);
  assert.equal(await tty(term, tPl).resolveConcurrentChange({ path: 'a.php' }, { op: 'write' }), 'abort');
  assert.ok(term.text.includes(tPl('prompt.invalid-choice', { answer: 'p', keys: 'o/s/q' })), term.text);
});

test('U5: chooseRange recommends git pull when behind and push when ahead', async () => {
  const recent = [{ oid: 'a'.repeat(40), subject: 'x', parents: 1 }];
  for (const sync of ['behind', 'ahead', 'diverged']) {
    const term = fakeTerminal(['q\r']);
    await tty(term).chooseRange({ recent, reason: 'not-merge', sync, branch: 'main' });
    assert.ok(term.text.includes(t(`prompt.range.sync.${sync}`, { branch: 'main' })), term.text);
  }
  assert.match(t('prompt.range.sync.behind', { branch: 'main' }), /git pull/);
  assert.match(t('prompt.range.sync.ahead', { branch: 'main' }), /git push/);
});

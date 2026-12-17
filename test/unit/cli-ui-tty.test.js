import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createTtyUi } from '../../src/cli/ui-tty.js';
import { createT } from '../../src/i18n/index.js';
import { IhadropError } from '../../src/errors.js';

const FLUSH_MS = 20;
const FEED_MS = 40; // longer than the flush window, so a feed survives only a real prompt

/**
 * Fake terminal. When raw mode is switched on and stays on for FEED_MS (a
 * prompt reading, not the short pre-prompt flush), the next scripted
 * keystrokes are typed.
 */
function fakeTerminal(script = []) {
  const queue = [...script];
  const input = new PassThrough();
  input.isTTY = true;
  input.isRaw = false;
  input.rawCalls = [];
  let timer = null;
  input.setRawMode = (value) => {
    input.isRaw = value;
    input.rawCalls.push(value);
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
  return { input, output, get text() { return text; }, get pending() { return queue.length; } };
}

const t = createT('en');
const tPl = createT('pl');
const driftItem = { path: 'a.php', category: 'drift', drift: { reason: 'content', eolOnly: false } };
const ALL = ['diff', 'overwrite', 'skip', 'abort'];

function ui(term, extra = {}) {
  return createTtyUi({ input: term.input, output: term.output, t, color: false, flushMs: FLUSH_MS, ...extra });
}

test('input typed before a prompt does not answer it (fake TTY)', async () => {
  const term = fakeTerminal(['stage\r', 'no\r']);
  const tty = ui(term);
  assert.equal(await tty.askConfirmWord({ plan: { write: 1, delete: 1, skip: 0 }, word: 'stage' }), 'stage');
  term.input.write('yes\r'); // stale, buffered while no prompt is reading
  const pending = tty.confirmDeletes(['old.php']);
  setTimeout(() => term.input.write('yes\r'), 5); // typed during the flush window, before the query
  assert.equal(await pending, false, 'only the answer typed after the query counts');
  assert.equal(term.pending, 0);
});

test('input typed before a secret prompt is not part of the secret (fake TTY)', async () => {
  const term = fakeTerminal(['real\r']);
  const tty = ui(term);
  term.input.write('stale\r');
  assert.equal(await tty.askSecret({ kind: 'passphrase', target: 'k' }), 'real');
});

test('input typed before a prompt does not answer it (plain stream)', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  const query = t('prompt.deletes.ask', { yes: 'yes' });
  let answered = false;
  output.on('data', (d) => {
    text += d.toString('utf8');
    if (!answered && text.includes(query)) {
      answered = true;
      setImmediate(() => input.write('no\r'));
    }
  });
  const tty = createTtyUi({ input, output, t, color: false, flushMs: FLUSH_MS });
  input.write('yes\r');
  assert.equal(await tty.confirmDeletes(['old.php']), false);
});

test('resolveDrift ignores invalid keys and has no default', async () => {
  const term = fakeTerminal(['x\r', '\r', 'o\r']);
  const answer = await ui(term).resolveDrift(driftItem, { options: ALL, diff: async () => ({}) });
  assert.equal(answer, 'overwrite');
  assert.equal(term.pending, 0);
  const invalid = term.text.split(t('prompt.invalid-choice', { answer: 'x', keys: 'd/o/s/q' })).length - 1;
  assert.equal(invalid, 1);
  assert.ok(term.text.includes(t('prompt.invalid-choice', { answer: '', keys: 'd/o/s/q' })), 'empty line is no default');
  assert.ok(term.text.includes('a.php'));
});

test('resolveDrift offers only the given options', async () => {
  const term = fakeTerminal(['o\r', 's\r']);
  const answer = await ui(term).resolveDrift(
    { ...driftItem, drift: { reason: 'not-a-file', eolOnly: false } },
    { options: ['diff', 'skip', 'abort'], diff: async () => ({}) },
  );
  assert.equal(answer, 'skip');
  assert.ok(term.text.includes(t('prompt.invalid-choice', { answer: 'o', keys: 'd/s/q' })));
});

// Round 4 K1 (user decision): keys are the English ones in every language; n is no longer overwrite in pl.
test('resolveDrift uses the English keys in pl too', async () => {
  const term = fakeTerminal(['n\r', 'o\r']);
  const answer = await createTtyUi({ input: term.input, output: term.output, t: tPl, color: false, flushMs: FLUSH_MS })
    .resolveDrift(driftItem, { options: ALL, diff: async () => ({}) });
  assert.equal(answer, 'overwrite');
  assert.equal(term.pending, 0);
});

test('resolveDrift d prints both diffs and asks again', async () => {
  const term = fakeTerminal(['d\r', 's\r']);
  let calls = 0;
  const diff = async () => {
    calls += 1;
    return { vsBefore: '@@ -1 +1 @@\n-before-line\n+server-line\n', vsTarget: '@@ -1 +1 @@\n-target-line\n+server-line\n' };
  };
  const answer = await ui(term).resolveDrift(driftItem, { options: ALL, diff });
  assert.equal(answer, 'skip');
  assert.equal(calls, 1);
  assert.ok(term.text.includes('before-line'));
  assert.ok(term.text.includes('target-line'));
  assert.ok(term.text.includes(t('prompt.diff.vs-before')));
  assert.ok(term.text.includes(t('prompt.diff.vs-target')));
});

test('resolveDrift d says when line endings differ as well', async () => {
  const term = fakeTerminal(['d\r', 'd\r', 's\r']);
  let eolAlso = true;
  const diff = async () => {
    const r = { vsBefore: '-a\n+b\n', vsTarget: '-a\n+c\n', eolAlso };
    eolAlso = false;
    return r;
  };
  await ui(term).resolveDrift(driftItem, { options: ALL, diff });
  assert.equal(term.text.split(t('prompt.diff.eol-also')).length - 1, 1);
});

test('a long diff is cut at diffMaxLines and says so', async () => {
  const term = fakeTerminal(['d\r', 's\r']);
  const body = Array.from({ length: 10 }, (_, i) => `+line-${i}`).join('\n');
  await ui(term, { diffMaxLines: 4 }).resolveDrift(driftItem, {
    options: ALL, diff: async () => ({ vsBefore: `${body}\n`, vsTarget: '+short\n' }),
  });
  assert.ok(term.text.includes('+line-3') && !term.text.includes('+line-4'), term.text);
  assert.ok(term.text.includes(t('prompt.diff.truncated', { shown: 4, total: 10 })));
  assert.ok(term.text.includes('+short'));
});

test('resolveDrift d with no diffs prints a translated line', async () => {
  const term = fakeTerminal(['d\r', 'q\r']);
  const answer = await ui(term).resolveDrift(driftItem, {
    options: ALL, diff: async () => ({ vsBefore: null, vsTarget: null }),
  });
  assert.equal(answer, 'abort');
  assert.ok(term.text.includes(t('prompt.diff.unavailable')));
});

test('askConfirmWord returns the typed line', async () => {
  const term = fakeTerminal(['stage\r']);
  const word = await ui(term).askConfirmWord({ plan: { write: 2, delete: 1, skip: 3 }, word: 'stage' });
  assert.equal(word, 'stage');
  assert.ok(term.text.includes(t('prompt.plan', { write: 2, delete: 1, skip: 3 })));
});

test('confirmDeletes and confirmHostKey need the full yes word', async () => {
  let term = fakeTerminal(['y\r']);
  assert.equal(await ui(term).confirmDeletes(['old.php']), false);
  term = fakeTerminal(['yes\r']);
  assert.equal(await ui(term).confirmDeletes(['old.php']), true);
  assert.ok(term.text.includes('old.php'));
  term = fakeTerminal(['yes\r']);
  const key = { host: 'localhost', port: 2222, keyType: 'ssh-ed25519', fingerprint: 'SHA256:abc' };
  assert.equal(await ui(term).confirmHostKey(key), true);
  assert.ok(term.text.includes('SHA256:abc'));
  term = fakeTerminal(['no\r']);
  assert.equal(await ui(term).confirmHostKey(key), false);
});

test('confirmHostKey for a TLS certificate shows its details and asks for known_certs', async () => {
  const term = fakeTerminal(['yes\r']);
  const cert = {
    host: 'ftp.example.com', port: 21, keyType: 'tls-cert', fingerprint: 'SHA256:cert',
    subject: 'CN=ssd5.example.net', issuer: 'CN=Example CA', validTo: 'Jan  1 00:00:00 2030 GMT',
    names: 'ssd5.example.net', reason: 'ERR_TLS_CERT_ALTNAME_INVALID',
  };
  assert.equal(await ui(term).confirmHostKey(cert), true);
  for (const part of ['SHA256:cert', 'CN=ssd5.example.net', 'CN=Example CA', 'Jan  1 00:00:00 2030 GMT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'known_certs']) {
    assert.ok(term.text.includes(part), part);
  }
  assert.ok(!term.text.includes('known_hosts'));
});

test('notice prints one line per code', async () => {
  const term = fakeTerminal();
  const tty = ui(term);
  tty.notice({ code: 'ftp-plain', params: { host: 'ftp.example.com' } });
  tty.notice({ code: 'ftp-no-chmod', params: { host: 'ftp.example.com' } });
  tty.notice({ code: 'ftp-pool-reduced', params: { opened: 1, wanted: 3 } });
  tty.notice({ code: 'cert-expired', params: { host: 'ftp.example.com', validTo: 'Jan  1 2020' } });
  for (const [code, params] of [
    ['ftp-plain', { host: 'ftp.example.com' }],
    ['ftp-no-chmod', { host: 'ftp.example.com' }],
    ['ftp-pool-reduced', { opened: 1, wanted: 3 }],
    ['cert-expired', { host: 'ftp.example.com', validTo: 'Jan  1 2020' }],
  ]) {
    assert.ok(term.text.includes(t(`notice.${code}`, params)), code);
  }
});

test('askSecret says a typed password was refused before asking again', async () => {
  const term = fakeTerminal(['second\r']);
  const tty = ui(term);
  assert.equal(await tty.askSecret({ kind: 'password', target: 'u@h', attempt: 2 }), 'second');
  assert.ok(term.text.includes(t('prompt.secret.wrong-password')));
});

const OA = 'a'.repeat(40);
const OB = 'b'.repeat(40);
const OC = 'c'.repeat(40);
const suggestion = { arg: `${OA}..${OC}`, base: OA, head: OC, commits: 2 };

test('chooseRange returns the typed range', async () => {
  const recent = [{ oid: OA, subject: 'Merge feature', parents: 2, firstParent: true }];
  const term = fakeTerminal(['A..B\r']);
  assert.equal(await ui(term).chooseRange({ recent, reason: 'not-merge' }), 'A..B');
  assert.ok(term.text.includes('Merge feature'));
});

test('chooseRange: empty line without suggestion asks again, q aborts', async () => {
  const term = fakeTerminal(['\r', 'Q\r']);
  assert.equal(await ui(term).chooseRange({ recent: [], reason: 'not-at-origin', suggestion: null }), null);
  assert.equal(term.text.split(t('prompt.range.ask')).length - 1, 2, term.text);
});

test('chooseRange: Enter accepts the suggestion', async () => {
  const term = fakeTerminal(['\r']);
  assert.equal(await ui(term).chooseRange({ recent: [], reason: 'not-merge', suggestion }), suggestion.arg);
  assert.ok(term.text.includes(t('prompt.range.suggestion', { base: OA.slice(0, 10), head: OC.slice(0, 10), commits: 2 })), term.text);
});

test('chooseRange: typed range wins over the suggestion', async () => {
  const term = fakeTerminal(['A..B\r']);
  assert.equal(await ui(term).chooseRange({ recent: [], reason: 'not-merge', suggestion }), 'A..B');
});

test('chooseRange marks side-branch commits and the last deployed one', async () => {
  const recent = [
    { oid: OC, subject: 'merge side', parents: 2, firstParent: true },
    { oid: OB, subject: 'side work', parents: 1, firstParent: false },
    { oid: OA, subject: 'main work', parents: 1, firstParent: true },
  ];
  let term = fakeTerminal(['q\r']);
  await ui(term).chooseRange({ recent, reason: 'not-merge', lastHead: OA, branch: 'main' });
  const lines = term.text.split('\n');
  assert.ok(lines.some((l) => l.startsWith('  | ') && l.includes('side work')), term.text);
  assert.ok(lines.some((l) => l.startsWith('  ') && !l.startsWith('  | ') && l.includes('merge side')), term.text);
  assert.ok(lines.some((l) => l.includes('main work') && l.includes(t('prompt.range.last-deployed'))), term.text);
  assert.ok(term.text.includes(t('prompt.range.side')), term.text);
  term = fakeTerminal(['q\r']);
  await ui(term).chooseRange({ recent: [recent[0], recent[2]], reason: 'not-merge', lastHead: null });
  assert.ok(!term.text.includes(t('prompt.range.side')), term.text);
  assert.ok(!term.text.includes(t('prompt.range.last-deployed')), term.text);
});

test('chooseRange shows up-to-date', async () => {
  const term = fakeTerminal(['q\r']);
  await ui(term).chooseRange({ recent: [], reason: 'not-merge', upToDate: true, branch: 'main', suggestion: null });
  assert.ok(term.text.includes(t('prompt.range.up-to-date', { branch: 'main' })), term.text);
});

test('askSecret reads without echo and restores the terminal mode', async () => {
  const term = fakeTerminal(['se\u007fcret\r']);
  const secret = await ui(term).askSecret({ kind: 'passphrase', target: '/home/deploy/.ssh/id_ed25519' });
  assert.equal(secret, 'scret');
  assert.ok(!term.text.includes('cret'), 'secret is not echoed');
  assert.ok(term.text.includes('/home/deploy/.ssh/id_ed25519'));
  assert.equal(term.input.isRaw, false);
  assert.deepEqual(term.input.rawCalls, [true, false, true, false], 'flush window, then the secret read');
});

const plan = { write: 1, delete: 0, skip: 0 };

test('EOF before the prompt answers abort without hanging', { timeout: 2000 }, async () => {
  let term = fakeTerminal([]);
  term.input.end();
  assert.equal(await ui(term).askConfirmWord({ plan, word: 'stage' }), null);
  term = fakeTerminal([]);
  term.input.end();
  assert.equal(await ui(term).askSecret({ kind: 'passphrase', target: 'k' }), null);
  assert.equal(term.input.isRaw, false);
});

test('EOF during the flush window answers abort without hanging', { timeout: 2000 }, async () => {
  let term = fakeTerminal([]);
  let pending = ui(term).askConfirmWord({ plan, word: 'stage' });
  setTimeout(() => term.input.end(), 5);
  assert.equal(await pending, null);
  term = fakeTerminal([]);
  pending = ui(term).askSecret({ kind: 'passphrase', target: 'k' });
  setTimeout(() => term.input.end(), 5);
  assert.equal(await pending, null);
  assert.equal(term.input.isRaw, false);
});

test('Ctrl+C during the flush window interrupts', { timeout: 2000 }, async () => {
  const term = fakeTerminal([]);
  let interrupts = 0;
  const tty = ui(term, { onInterrupt: () => { interrupts += 1; } });
  const pending = tty.confirmDeletes(['old.php']);
  setTimeout(() => term.input.write('\u0003'), 5);
  assert.equal(await pending, false);
  assert.equal(interrupts, 1);
  assert.equal(await tty.askConfirmWord({ plan, word: 'stage' }), null);
});

const plan1 = { write: 1, delete: 0, skip: 0 };

test('Escape at a line prompt aborts and later prompts answer abort without asking', async () => {
  const term = fakeTerminal(['\u001b', 'yes\r']);
  let interrupts = 0;
  const tty = ui(term, { onInterrupt: () => { interrupts += 1; } });
  assert.equal(await tty.askConfirmWord({ plan: plan1, word: 'stage' }), null);
  assert.equal(await tty.confirmDeletes(['old.php']), false);
  assert.equal(term.pending, 1, 'the later prompt was not asked');
  assert.equal(interrupts, 1);
});

test('choice prompts name Esc next to q', async () => {
  for (const tr of [t, tPl]) {
    const term = fakeTerminal(['q\r']);
    await ui(term, { t: tr }).resolveDrift(driftItem, { options: ALL, diff: async () => ({}) });
    assert.match(term.text, /\[q\][^[\n]*Esc/, term.text);
  }
});

test('Escape at a choice prompt answers abort', async () => {
  const term = fakeTerminal(['\u001b']);
  assert.equal(await ui(term).resolveDrift(driftItem, { options: ALL, diff: async () => ({}) }), 'abort');
});

test('Escape at a hidden prompt returns null', async () => {
  const term = fakeTerminal(['\u001b']);
  let interrupts = 0;
  const tty = ui(term, { onInterrupt: () => { interrupts += 1; } });
  assert.equal(await tty.askSecret({ kind: 'password', target: 'deploy@example.com' }), null);
  assert.equal(interrupts, 1);
  assert.equal(term.input.isRaw, false);
});

test('arrow keys do not abort a line prompt', async () => {
  const term = fakeTerminal(['\u001b[Astage\r']);
  assert.equal(await ui(term).askConfirmWord({ plan: plan1, word: 'stage' }), 'stage');
});

test('arrow keys do not abort a hidden prompt', async () => {
  const term = fakeTerminal(['\u001b[Apw\r']);
  assert.equal(await ui(term).askSecret({ kind: 'password', target: 'deploy@example.com' }), 'pw');
});

test('Escape typed before a prompt is discarded, not an abort', async () => {
  const term = fakeTerminal(['stage\r']);
  let interrupts = 0;
  const tty = ui(term, { onInterrupt: () => { interrupts += 1; } });
  term.input.write('\u001b');
  assert.equal(await tty.askConfirmWord({ plan: plan1, word: 'stage' }), 'stage');
  assert.equal(interrupts, 0);
});

test('escape sequences (CSI and SS3) do not leak into a secret', async () => {
  const term = fakeTerminal(['a\u001bOAb\u001b[1;5Cc\u001bxd\r']);
  assert.equal(await ui(term).askSecret({ kind: 'passphrase', target: 'k' }), 'abcd');
});

test('interrupt() during a waiting question resolves it', async () => {
  const term = fakeTerminal([]);
  const tty = ui(term);
  const pending = tty.askConfirmWord({ plan: { write: 1, delete: 0, skip: 0 }, word: 'stage' });
  setTimeout(() => tty.interrupt(), FLUSH_MS * 4);
  assert.equal(await pending, null);
  assert.ok(term.text.includes(t('prompt.word.ask', { word: 'stage' })), 'the question was on screen');
});

test('Ctrl+C during askSecret aborts', async () => {
  const term = fakeTerminal(['ab\u0003']);
  let interrupts = 0;
  const tty = ui(term, { onInterrupt: () => { interrupts += 1; } });
  assert.equal(await tty.askSecret({ kind: 'password', target: 'deploy@example.com' }), null);
  assert.equal(interrupts, 1);
  assert.equal(term.input.isRaw, false);
  assert.equal(await tty.askConfirmWord({ plan: { write: 1, delete: 0, skip: 0 }, word: 'stage' }), null,
    'no further questions after an interrupt');
});

test('Ctrl+C at a prompt answers abort and reports the interrupt', async () => {
  const term = fakeTerminal(['n\u0003']);
  let interrupts = 0;
  const tty = ui(term, { onInterrupt: () => { interrupts += 1; } });
  assert.equal(await tty.resolveDrift(driftItem, { options: ALL, diff: async () => ({}) }), 'abort');
  assert.equal(interrupts, 1);
});

test('interrupt() resolves a pending question instead of hanging', async () => {
  const term = fakeTerminal([]);
  const tty = ui(term);
  const pending = tty.askConfirmWord({ plan: { write: 1, delete: 0, skip: 0 }, word: 'stage' });
  setImmediate(() => tty.interrupt());
  assert.equal(await pending, null);
  const secret = tty.askSecret({ kind: 'passphrase', target: 'k' });
  assert.equal(await secret, null);
  assert.equal(term.input.isRaw, false);
});

test('interrupt() resolves a pending secret prompt', async () => {
  const term = fakeTerminal([]);
  const tty = ui(term);
  const pending = tty.askSecret({ kind: 'passphrase', target: 'k' });
  setImmediate(() => tty.interrupt());
  assert.equal(await pending, null);
  assert.equal(term.input.isRaw, false);
});

test('showCheck marks drift and progress prints writes', async () => {
  const term = fakeTerminal([]);
  const tty = ui(term);
  await tty.showCheck({ range: null, outside: [], excluded: [], skipped: [], items: [driftItem] });
  await tty.progress({ type: 'check', path: 'a.php' });
  await tty.progress({ type: 'write', path: 'a.php' });
  assert.ok(term.text.includes(t('category.drift')));
  assert.ok(term.text.includes(t('prompt.progress.write', { path: 'a.php' })));
});

test('progress: numbered writes, the start of the verification, a counter that erases itself at the end', async () => {
  const term = fakeTerminal([]);
  const tty = ui(term);
  await tty.progress({ type: 'write', path: 'a.php', index: 1, total: 2 });
  await tty.progress({ type: 'delete', path: 'b.php', index: 2, total: 2 });
  await tty.progress({ type: 'verify-start', total: 2 });
  await tty.progress({ type: 'verify', done: 1, total: 2 });
  assert.ok(term.text.includes(`  [1/2] ${t('prompt.progress.write', { path: 'a.php' })}\n`), JSON.stringify(term.text));
  assert.ok(term.text.includes(`  [2/2] ${t('prompt.progress.delete', { path: 'b.php' })}\n`), JSON.stringify(term.text));
  assert.ok(term.text.includes(`${t('prompt.progress.verify-start', { total: 2 })}\n`), JSON.stringify(term.text));
  assert.ok(term.text.endsWith(`\r${t('prompt.progress.verify', { done: 1, total: 2 })}`), JSON.stringify(term.text));
  // the report is written straight to the output: no counter may be left on its line
  // (also when the verification was interrupted before the last file)
  await tty.progress({ type: 'verify-end' });
  assert.ok(term.text.endsWith('\r\u001b[2K'), JSON.stringify(term.text));
});

test('N3: a failing diff shows the git error detail, not just its code', async () => {
  const term = fakeTerminal(['d\r', 's\r']);
  const diff = async () => {
    throw new IhadropError('git-failed', { args: 'diff --no-index', stderr: 'fatal: out of memory' });
  };
  assert.equal(await ui(term).resolveDrift(driftItem, { options: ALL, diff }), 'skip');
  assert.ok(term.text.includes('fatal: out of memory'), term.text);
});

// --- I5: untrusted text never reaches the terminal raw ---

const ESC = String.fromCharCode(0x1b);
const EVIL = `${ESC}]0;pwned${String.fromCharCode(0x07)}${ESC}[31mEVIL`;
const ESCAPED = '\\x1b]0;pwned\\x07\\x1b[31mEVIL';
const assertSanitized = (text) => {
  assert.ok(!text.includes(EVIL), JSON.stringify(text));
  assert.ok(text.includes(ESCAPED), JSON.stringify(text));
};

test('diffs, paths and diff errors are shown with control characters escaped', async () => {
  const term = fakeTerminal(['d\r', 'd\r', 's\r']);
  let n = 0;
  const diff = async () => {
    n += 1;
    if (n === 2) throw new Error(`diff broke ${EVIL}`);
    return { vsBefore: `@@ -1 +1 @@\n-${EVIL}\n`, vsTarget: '' };
  };
  const item = { ...driftItem, path: `p${EVIL}.php` };
  assert.equal(await ui(term).resolveDrift(item, { options: ALL, diff }), 'skip');
  assertSanitized(term.text);
  assert.ok(term.text.includes(`-${ESCAPED}`));
  assert.ok(term.text.includes(`diff broke ${ESCAPED}`));
  assert.ok(term.text.includes(`p${ESCAPED}.php`));
});

test('minor 5: a concurrent change on a delete action says the file will be DELETED', async () => {
  let term = fakeTerminal(['s\r']);
  assert.equal(await ui(term).resolveConcurrentChange({ path: 'gone.php' }, { op: 'delete' }), 'skip');
  assert.ok(term.text.includes(t('prompt.concurrent.header-delete', { path: 'gone.php' })), term.text);
  assert.notEqual(t('prompt.concurrent.header-delete', { path: 'x' }), t('prompt.concurrent.header', { path: 'x' }));
  assert.ok(tPl('prompt.concurrent.header-delete', { path: 'x' }).includes('x'));
  term = fakeTerminal(['s\r']);
  await ui(term).resolveConcurrentChange({ path: 'a.php' }, { op: 'write' });
  assert.ok(term.text.includes(t('prompt.concurrent.header', { path: 'a.php' })), term.text);
  assert.ok(!term.text.includes(t('prompt.concurrent.header-delete', { path: 'a.php' })));
});

test('minor 4: newlines in subjects and delete paths are escaped, diffs keep their lines', async () => {
  let term = fakeTerminal(['q\r']);
  await ui(term).chooseRange({ recent: [{ oid: 'a'.repeat(40), subject: 'one\nFAKE', parents: 1 }], reason: 'not-merge' });
  assert.ok(term.text.includes('one\\x0aFAKE'), term.text);
  term = fakeTerminal(['no\r']);
  await ui(term).confirmDeletes(['x.php\n  y.php']);
  assert.ok(term.text.includes('x.php\\x0a  y.php'), term.text);
  term = fakeTerminal(['d\r', 's\r']);
  await ui(term).resolveDrift(driftItem, { options: ALL, diff: async () => ({ vsBefore: '-l1\n+l2\n', vsTarget: '' }) });
  assert.ok(term.text.includes('-l1\n+l2'), term.text);
});

test('commit subjects, delete lists, host key data, concurrent paths and progress are escaped', async () => {
  let term = fakeTerminal(['q\r']);
  await ui(term).chooseRange({ recent: [{ oid: `a${EVIL}`, subject: `s${EVIL}`, parents: 1 }], reason: 'not-merge' });
  assertSanitized(term.text);

  term = fakeTerminal(['no\r']);
  await ui(term).confirmDeletes([`old${EVIL}.php`]);
  assertSanitized(term.text);

  term = fakeTerminal(['no\r']);
  await ui(term).confirmHostKey({ host: 'localhost', port: 2222, keyType: `ssh-x${EVIL}`, fingerprint: 'SHA256:abc' });
  assertSanitized(term.text);

  term = fakeTerminal(['q\r']);
  await ui(term).resolveConcurrentChange({ path: `c${EVIL}.php` });
  assertSanitized(term.text);

  term = fakeTerminal([]);
  const tty = ui(term);
  await tty.progress({ type: 'write', path: `w${EVIL}.php` });
  await tty.progress({ type: 'check', path: `k${EVIL}.php` });
  await tty.showCheck({ range: null, outside: [], excluded: [], skipped: [], items: [{ ...driftItem, path: `d${EVIL}` }] });
  assertSanitized(term.text);
});

// --- fix3 M2: the terminal vanishing at a prompt aborts, it does not crash ---

const eio = () => Object.assign(new Error('setRawMode EIO'), { code: 'EIO', syscall: 'setRawMode' });

/** Calls `fn` once the output contains `text` (the prompt is on screen). */
function whenShown(term, text, fn) {
  let done = false;
  term.output.on('data', () => {
    if (!done && term.text.includes(text)) {
      done = true;
      setImmediate(fn);
    }
  });
}

test('fix3 M2: setRawMode throwing EIO at a prompt answers abort and marks the UI interrupted', async () => {
  const term = fakeTerminal([]);
  term.input.setRawMode = () => {
    throw eio();
  };
  let interrupts = 0;
  const tty = ui(term, { onInterrupt: () => { interrupts += 1; } });
  assert.equal(await tty.confirmDeletes(['old.php']), false);
  assert.equal(await tty.resolveDrift(driftItem, { options: ALL, diff: async () => ({}) }), 'abort');
  assert.equal(await tty.askSecret({ kind: 'passphrase', target: 'k' }), null);
  assert.equal(interrupts, 1);
});

test('fix3 M2: setRawMode throwing EIO only when the prompt reads (secret prompt) answers abort', async () => {
  const term = fakeTerminal([]);
  let calls = 0;
  term.input.setRawMode = (value) => {
    calls += 1;
    if (calls > 2) throw eio(); // flush window on/off works, the prompt itself fails
    term.input.isRaw = value;
    return term.input;
  };
  const tty = ui(term);
  assert.equal(await tty.askSecret({ kind: 'passphrase', target: 'k' }), null);
  assert.equal(await tty.askConfirmWord({ plan: { write: 1, delete: 0, skip: 0 }, word: 'stage' }), null);
});

test('fix3 M2: an EIO error emitted by the input during a prompt answers abort, also from rl.close()', async () => {
  const term = fakeTerminal([]);
  let gone = false;
  // A real tty.ReadStream emits 'error' from setRawMode instead of throwing.
  term.input.setRawMode = (value) => {
    if (gone) {
      term.input.emit('error', eio());
      return term.input;
    }
    term.input.isRaw = value;
    return term.input;
  };
  let interrupts = 0;
  const tty = ui(term, { onInterrupt: () => { interrupts += 1; } });
  whenShown(term, t('prompt.choose', { choices: '' }).slice(0, 6), () => {
    gone = true;
    term.input.emit('error', eio());
  });
  assert.equal(await tty.resolveDrift(driftItem, { options: ALL, diff: async () => ({}) }), 'abort');
  assert.equal(await tty.confirmDeletes(['old.php']), false, 'later prompts answer abort without asking');
  assert.equal(interrupts, 1);
});

test('fix3 M2: an EIO error emitted during a secret prompt answers abort', async () => {
  const term = fakeTerminal([]);
  const tty = ui(term);
  whenShown(term, t('prompt.secret.passphrase', { target: 'k' }), () => term.input.emit('error', eio()));
  assert.equal(await tty.askSecret({ kind: 'passphrase', target: 'k' }), null);
});

test('fix3 M2: a non-terminal input error during a prompt is not mistaken for an answer', async () => {
  const term = fakeTerminal([]);
  const tty = ui(term);
  const boom = Object.assign(new Error('boom'), { code: 'EBOOM' });
  whenShown(term, t('prompt.deletes.ask', { yes: 'yes' }), () => term.input.emit('error', boom));
  await assert.rejects(tty.confirmDeletes(['old.php']), boom);
});

test('confirmAuditScript: y/n with no default, names the place, the fallback and scripts left before', async () => {
  const target = { username: 'deploy', host: 'example.com', port: 22, webroot: '/var/www/example', env: 'stage' };
  const arg = { path: '/var/www/ihadrop-audit.php', target, staleAuditScripts: ['/var/www/example/ihadrop-audit\u001b.php'] };
  let term = fakeTerminal(['\r', 'yes please\r', 'Y\r']);
  assert.equal(await ui(term).confirmAuditScript(arg), true);
  assert.equal(term.pending, 0);
  assert.ok(term.text.includes(t('prompt.audit.where', { path: '/var/www/ihadrop-audit.php', dir: '/var/www', webroot: '/var/www/example' })), term.text);
  assert.ok(term.text.includes(t('audit.stale', { count: 1 })), term.text);
  assert.ok(term.text.includes('/var/www/example/ihadrop-audit\\x1b.php'), term.text);
  assert.ok(!term.text.includes('\u001b.php'));
  assert.ok(term.text.includes(t('prompt.invalid-choice', { answer: '', keys: 'y/n' })), 'empty line is no default');
  term = fakeTerminal(['n\r']);
  assert.equal(await ui(term).confirmAuditScript({ ...arg, staleAuditScripts: [] }), false);
  assert.ok(!term.text.includes(t('audit.stale', { count: 0 })));
});

test('chooseScanMode: Enter or f is fast, d is deep, other keys ask again, Ctrl+C is null', async () => {
  let term = fakeTerminal(['\r']);
  assert.equal(await ui(term).chooseScanMode(), 'fast');
  assert.ok(term.text.includes(t('prompt.scan.mode')), term.text);
  assert.ok(term.text.includes(t('prompt.scan.mode-ask')), term.text);
  term = fakeTerminal(['x\r', 'D\r']);
  assert.equal(await ui(term).chooseScanMode(), 'deep');
  assert.ok(term.text.includes(t('prompt.invalid-choice', { answer: 'x', keys: 'f/d' })), term.text);
  term = fakeTerminal(['f\r']);
  assert.equal(await ui(term).chooseScanMode(), 'fast');
  term = fakeTerminal(['d\u0003']);
  assert.equal(await ui(term).chooseScanMode(), null);
});

test('confirmFetch: count and size shown, y is yes, Enter or n is no, Ctrl+C is no', async () => {
  let term = fakeTerminal(['y\r']);
  assert.equal(await ui(term).confirmFetch({ count: 3, bytes: 2048 }), true);
  assert.ok(term.text.includes(t('prompt.scan.fetch-ask', { count: 3, size: '2 KB' })), term.text);
  term = fakeTerminal(['\r']);
  assert.equal(await ui(term).confirmFetch({ count: 1, bytes: 10 }), false);
  term = fakeTerminal(['maybe\r', 'n\r']);
  assert.equal(await ui(term).confirmFetch({ count: 1, bytes: 10 }), false);
  assert.ok(term.text.includes(t('prompt.invalid-choice', { answer: 'maybe', keys: 'y/n' })), term.text);
  term = fakeTerminal(['y\u0003']);
  assert.equal(await ui(term).confirmFetch({ count: 1, bytes: 10 }), false);
  const pl = fakeTerminal(['n\r']);
  await createTtyUi({ input: pl.input, output: pl.output, t: tPl, color: false, flushMs: FLUSH_MS })
    .confirmFetch({ count: 2, bytes: 1536 });
  assert.ok(pl.text.includes(tPl('prompt.scan.fetch-ask', { count: 2, size: '1,5 KB' })), pl.text);
});

test('askField shows the suggestion in brackets and returns the empty line on Enter', async () => {
  const term = fakeTerminal(['\r']);
  assert.equal(await ui(term).askField({ field: 'host', suggestion: 'example.com' }), '');
  assert.ok(term.text.includes(`${t('wizard.field.host')} [example.com]: `), term.text);
  const typed = fakeTerminal(['other.example.com\r']);
  assert.equal(await ui(typed).askField({ field: 'host', suggestion: 'example.com' }), 'other.example.com');
});

test('askField shows list suggestions comma separated and an error first', async () => {
  const term = fakeTerminal(['\r']);
  await ui(term).askField({
    field: 'exclude', suggestion: ['a', 'b'], error: { code: 'wizard-port-invalid', params: { port: 'x' } },
  });
  assert.ok(term.text.includes('[a, b]'));
  assert.ok(term.text.includes(t('error.wizard-port-invalid', { port: 'x' })));
});

test('askField with hidden does not echo and says Enter keeps the previous password', async () => {
  const term = fakeTerminal(['s3cret\r']);
  assert.equal(await ui(term).askField({ field: 'password', hidden: true, keepsPrevious: true }), 's3cret');
  assert.ok(!term.text.includes('s3cret'));
  assert.ok(term.text.includes(t('wizard.hint.password-keep')));
});

test('askField returns null on Ctrl+C', async () => {
  const term = fakeTerminal(['ab\u0003']);
  assert.equal(await ui(term).askField({ field: 'host' }), null);
  const hidden = fakeTerminal(['ab\u0003']);
  assert.equal(await ui(hidden).askField({ field: 'password', hidden: true }), null);
});

test('askChoice accepts only listed keys and asks again', async () => {
  const term = fakeTerminal(['q\r', 'f\r']);
  const answer = await ui(term).askChoice({
    question: 'probe-failed', params: { error: { code: 'auth-failed', params: {} } }, options: ['fix', 'save'],
  });
  assert.equal(answer, 'fix');
  assert.ok(term.text.includes(t('prompt.invalid-choice', { answer: 'q', keys: 'f/s' })), term.text);
});

test('askChoice yes/no and Ctrl+C returns null', async () => {
  assert.equal(await ui(fakeTerminal(['y\r'])).askChoice({ question: 'save', options: ['yes', 'no'] }), 'yes');
  assert.equal(await ui(fakeTerminal(['n\r'])).askChoice({ question: 'save', options: ['yes', 'no'] }), 'no');
  assert.equal(await ui(fakeTerminal(['\u0003'])).askChoice({ question: 'save', options: ['yes', 'no'] }), null);
});

test('showWizardSummary prints both files, the replacement and the exclude state, never a password', async () => {
  const term = fakeTerminal();
  await ui(term).showWizardSummary({
    projectObj: { project: 'example-shop', environments: { stage: { host: 'example.com' } } },
    privateObj: { environments: { stage: { username: 'deploy', password: '***' } } },
    envName: 'stage',
    replacesPrivateEntry: true,
    gitExclude: 'will-add',
  });
  assert.ok(term.text.includes('"example-shop"'));
  assert.ok(term.text.includes('"password": "***"'));
  assert.ok(term.text.includes(t('wizard.summary.replaces', { env: 'stage' })));
  assert.ok(term.text.includes(t('wizard.summary.exclude.will-add')));
});

test('askChoice prints a multi-line error as real lines, without escaped newlines', async () => {
  const term = fakeTerminal(['f\r']);
  await ui(term).askChoice({
    question: 'probe-failed',
    params: { error: { code: 'ftp-auth-failed', params: { host: 'example.com', username: 'u', detail: '530' } } },
    options: ['fix', 'save', 'abort'],
  });
  assert.ok(!term.text.includes('\\x0a'), term.text);
  const rendered = t('error.ftp-auth-failed', { host: 'example.com', username: 'u', detail: '530' });
  assert.ok(rendered.includes('\n'));
  assert.ok(term.text.includes(rendered), term.text);
});

test('wizard texts exist in pl', async () => {
  const term = fakeTerminal(['\r']);
  await createTtyUi({ input: term.input, output: term.output, t: tPl, color: false, flushMs: FLUSH_MS })
    .askField({ field: 'webroot' });
  assert.ok(term.text.includes(tPl('wizard.field.webroot')));
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectUi } from '../../src/cli/select-ui.js';
import { createAnswersUi } from '../../src/cli/ui-answers.js';
import { createT } from '../../src/i18n/index.js';
import { IhadropError } from '../../src/errors.js';

const t = createT('en');

function sink(isTTY = false) {
  const s = { isTTY, text: '', write(chunk) { s.text += String(chunk); return true; } };
  return s;
}

const envConfig = (host, extra = {}) => ({
  name: 'stage', host, port: 22, webroot: '/var/www/example', confirmWord: 'stage', allowNonInteractive: false, ...extra,
});

function fileReader(content) {
  const spy = { calls: [] };
  spy.readFile = async (p) => {
    spy.calls.push(p);
    return content;
  };
  return spy;
}

const isCode = (code) => (err) => err instanceof IhadropError && err.code === code;

test('redirected stdin without answers is refused', async () => {
  const reader = fileReader('{}');
  await assert.rejects(
    selectUi({ envConfig: envConfig('example.com'), stdin: { isTTY: undefined }, stdout: sink(true), readFile: reader.readFile, t }),
    isCode('not-a-tty'),
  );
  await assert.rejects(
    selectUi({ envConfig: envConfig('127.0.0.1'), stdin: { isTTY: true }, stdout: sink(false), readFile: reader.readFile, t }),
    isCode('not-a-tty'),
  );
});

test('a real TTY without answers gets the interactive UI', async () => {
  const ui = await selectUi({
    envConfig: envConfig('example.com'), stdin: { isTTY: true }, stdout: sink(true), readFile: async () => '{}', t,
  });
  for (const name of ['chooseRange', 'confirmHostKey', 'askSecret', 'showCheck', 'resolveDrift',
    'confirmDeletes', 'askConfirmWord', 'resolveConcurrentChange', 'progress']) {
    assert.equal(typeof ui[name], 'function', name);
  }
});

test('answers file refused for remote host without allowNonInteractive', async () => {
  const reader = fileReader('{"confirmWord":"stage"}');
  await assert.rejects(
    selectUi({
      envConfig: envConfig('example.com'), answersPath: '/tmp/a.json', stdin: { isTTY: true }, stdout: sink(true),
      readFile: reader.readFile, t,
    }),
    isCode('non-interactive-refused'),
  );
  assert.deepEqual(reader.calls, [], 'the answers file is not even read');
});

test('answers file accepted for 127.0.0.1 and for allowNonInteractive', async () => {
  const cases = [
    envConfig('127.0.0.1'),
    envConfig('localhost'),
    envConfig('::1'),
    envConfig('example.com', { allowNonInteractive: true }),
  ];
  for (const cfg of cases) {
    const reader = fileReader('{"range":"A..B","confirmWord":"stage"}');
    const ui = await selectUi({
      envConfig: cfg, answersPath: '/tmp/a.json', stdin: { isTTY: false }, stdout: sink(), readFile: reader.readFile, t,
    });
    assert.deepEqual(reader.calls, ['/tmp/a.json']);
    assert.equal(await ui.chooseRange({ recent: [], reason: 'not-merge' }), 'A..B', cfg.host);
    assert.equal(await ui.askConfirmWord({ plan: { write: 1, delete: 0, skip: 0 }, word: 'stage' }), 'stage');
  }
});

test('answers file refused for look-alike local hosts', async () => {
  for (const host of ['LOCALHOST', 'localhost.', '127.0.0.2', '[::1]', '0.0.0.0', 'localhost.example.com']) {
    const reader = fileReader('{}');
    await assert.rejects(
      selectUi({
        envConfig: envConfig(host), answersPath: '/tmp/a.json', stdin: { isTTY: false }, stdout: sink(),
        readFile: reader.readFile, t,
      }),
      isCode('non-interactive-refused'),
      host,
    );
    assert.deepEqual(reader.calls, [], host);
  }
});

test('allowNonInteractive must be exactly true', async () => {
  await assert.rejects(
    selectUi({
      envConfig: envConfig('example.com', { allowNonInteractive: 'true' }), answersPath: '/tmp/a.json',
      stdin: { isTTY: false }, stdout: sink(), readFile: async () => '{}', t,
    }),
    isCode('non-interactive-refused'),
  );
});

test('invalid answers file is reported as answers-invalid', async () => {
  for (const content of ['not json', '[]', 'null', '"x"']) {
    await assert.rejects(
      selectUi({
        envConfig: envConfig('127.0.0.1'), answersPath: '/tmp/a.json', stdin: { isTTY: false }, stdout: sink(),
        readFile: async () => content, t,
      }),
      isCode('answers-invalid'),
      content,
    );
  }
  const missing = async () => {
    const err = new Error('ENOENT: no such file');
    err.code = 'ENOENT';
    throw err;
  };
  await assert.rejects(
    selectUi({
      envConfig: envConfig('127.0.0.1'), answersPath: '/tmp/a.json', stdin: { isTTY: false }, stdout: sink(),
      readFile: missing, t,
    }),
    isCode('answers-invalid'),
  );
});

const driftItem = (reason = 'content') => ({ path: 'a.php', category: 'drift', drift: { reason, eolOnly: false } });

test('missing answers choose the safe option', async () => {
  const ui = createAnswersUi({}, { output: sink(), t });
  assert.equal(await ui.chooseRange({ recent: [], reason: 'not-merge' }), null);
  assert.equal(await ui.confirmHostKey({ host: 'localhost', port: 22, keyType: 'ssh-ed25519', fingerprint: 'SHA256:x' }), false);
  assert.equal(await ui.askSecret({ kind: 'passphrase', target: '/home/deploy/.ssh/id' }), null);
  assert.equal(
    await ui.resolveDrift(driftItem(), { options: ['diff', 'overwrite', 'skip', 'abort'], diff: async () => ({}) }),
    'abort',
  );
  assert.equal(await ui.confirmDeletes(['a.php']), false);
  assert.equal(await ui.askConfirmWord({ plan: { write: 1, delete: 0, skip: 0 }, word: 'stage' }), null);
  assert.equal(await ui.resolveConcurrentChange(driftItem()), 'abort');
});

test('answers are used only when valid for the question', async () => {
  const answers = {
    drift: { 'a.php': 'overwrite', 'b.php': 'skip', 'c.php': 'diff' },
    concurrent: { 'a.php': 'overwrite', 'b.php': 'skip', 'c.php': 'yes' },
    confirmDeletes: 'yes',
    confirmWord: 'stage',
  };
  const ui = createAnswersUi(answers, { output: sink(), t });
  const all = { options: ['diff', 'overwrite', 'skip', 'abort'], diff: async () => ({}) };
  const notFile = { options: ['diff', 'skip', 'abort'], diff: async () => ({}) };
  assert.equal(await ui.resolveDrift(driftItem(), all), 'overwrite');
  assert.equal(await ui.resolveDrift(driftItem('not-a-file'), notFile), 'abort', 'overwrite not offered');
  assert.equal(await ui.resolveDrift({ ...driftItem(), path: 'b.php' }, all), 'skip');
  assert.equal(await ui.resolveDrift({ ...driftItem(), path: 'c.php' }, all), 'abort', 'diff is not an answer');
  assert.equal(await ui.resolveConcurrentChange({ path: 'a.php' }), 'overwrite');
  assert.equal(await ui.resolveConcurrentChange({ path: 'b.php' }), 'skip');
  assert.equal(await ui.resolveConcurrentChange({ path: 'c.php' }), 'abort');
  assert.equal(await ui.confirmDeletes(['x']), false, 'only literal true confirms deletes');
  assert.equal(await createAnswersUi({ confirmDeletes: true }, { output: sink(), t }).confirmDeletes(['x']), true);
});

test('scan answers: mode only fast or deep, fetch never (needs a human at a terminal)', async () => {
  const none = createAnswersUi({}, { output: sink(), t });
  assert.equal(await none.chooseScanMode(), null);
  assert.equal(await none.confirmFetch({ count: 1, bytes: 1 }), false);
  assert.equal(await createAnswersUi({ scanMode: 'deep' }, { output: sink(), t }).chooseScanMode(), 'deep');
  assert.equal(await createAnswersUi({ scanMode: 'fast' }, { output: sink(), t }).chooseScanMode(), 'fast');
  assert.equal(await createAnswersUi({ scanMode: 'quick' }, { output: sink(), t }).chooseScanMode(), null);
  assert.equal(await createAnswersUi({ fetch: 'yes' }, { output: sink(), t }).confirmFetch({ count: 1, bytes: 1 }), false);
  assert.equal(await createAnswersUi({ fetch: true }, { output: sink(), t }).confirmFetch({ count: 1, bytes: 1 }), false);
});

test('host key accepted only on exact fingerprint', async () => {
  const ui = createAnswersUi({ hostKeyFingerprint: 'SHA256:abc' }, { output: sink(), t });
  const key = (fingerprint) => ({ host: 'localhost', port: 2222, keyType: 'ssh-ed25519', fingerprint });
  assert.equal(await ui.confirmHostKey(key('SHA256:abc')), true);
  assert.equal(await ui.confirmHostKey(key('SHA256:abcd')), false);
  assert.equal(await ui.confirmHostKey(key('sha256:abc')), false);
  assert.equal(await ui.confirmHostKey(key(' SHA256:abc')), false);
});

test('answers UI prints the check and progress', async () => {
  const out = sink();
  const ui = createAnswersUi({}, { output: out, t });
  await ui.showCheck({
    range: null, outside: [], excluded: [], skipped: [],
    items: [{ path: 'a.php', category: 'upload' }],
  });
  await ui.progress({ type: 'write', path: 'a.php' });
  assert.match(out.text, /a\.php/);
  assert.ok(out.text.includes(t('category.upload')));
});

test('answers UI numbers the writes and prints the start of the verification, not a line per verified file', async () => {
  const out = sink();
  const ui = createAnswersUi({}, { output: out, t });
  await ui.progress({ type: 'write', path: 'a.php', index: 1, total: 1 });
  await ui.progress({ type: 'verify-start', total: 1 });
  await ui.progress({ type: 'verify', done: 1, total: 1 });
  assert.equal(out.text, `  [1/1] ${t('prompt.progress.write', { path: 'a.php' })}\n${t('prompt.progress.verify-start', { total: 1 })}\n`);
});

test('minor 1: answers UI progress escapes control characters in paths', async () => {
  const out = sink();
  const ui = createAnswersUi({}, { output: out, t });
  const ESC = String.fromCharCode(0x1b);
  await ui.progress({ type: 'write', path: `a${ESC}[2J.php` });
  assert.ok(!out.text.includes(ESC), JSON.stringify(out.text));
  assert.ok(out.text.includes('a\\x1b[2J.php'));
});

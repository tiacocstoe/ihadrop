import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { main } from '../../src/cli/main.js';
import {
  auditEndEvent, endEvent, errorEvent, listRunLogs, loggingUi, logsDir, openRunLog, readRunLog,
} from '../../src/cli/runlog.js';
import { renderRunLog, renderRunLogs } from '../../src/cli/render.js';
import { createT } from '../../src/i18n/index.js';
import { IhadropError } from '../../src/errors.js';
import { makeRepo } from '../helpers/repo.js';
import { createMemoryTransport } from '../helpers/memory-transport.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';

const en = createT('en');
const pl = createT('pl');
const WEBROOT = '/var/www/example';
const NOW = new Date(2026, 10, 15, 12, 0, 0);

async function tmp() {
  return mkdtemp(path.join(tmpdir(), 'ihadrop-runlog-'));
}

test('openRunLog: private file named after the start time, a second run in the same second gets its own', async () => {
  const dataDir = await tmp();
  try {
    const a = await openRunLog({ dataDir, project: 'shop', now: () => NOW });
    const b = await openRunLog({ dataDir, project: 'shop', now: () => NOW });
    assert.equal(a.id, '2026-11-15_120000');
    assert.equal(b.id, '2026-11-15_120000-2');
    assert.equal((await stat(a.file)).mode & 0o777, 0o600);
    assert.equal((await stat(logsDir(dataDir, 'shop'))).mode & 0o777, 0o700);
    await assert.rejects(openRunLog({ dataDir, project: '../x', now: () => NOW }), (e) => e.code === 'log-path-invalid');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('openRunLog: events are written in order with a timestamp; a failing write never throws', async () => {
  const dataDir = await tmp();
  try {
    const log = await openRunLog({ dataDir, project: 'shop', now: () => NOW });
    for (let i = 0; i < 20; i += 1) log.write({ type: 'n', i });
    await log.flush();
    assert.equal(log.failure(), null);
    const events = await readRunLog({ dataDir, project: 'shop', id: log.id });
    assert.deepEqual(events.map((e) => e.i), Array.from({ length: 20 }, (_, i) => i));
    assert.equal(events[0].at, NOW.toISOString());

    // the directory becomes a file: the write fails, the caller only learns it from failure()
    const broken = await openRunLog({
      dataDir, project: 'shop', now: () => NOW,
      fsImpl: {
        mkdir: async () => {},
        open: async () => ({ close: async () => {} }),
        appendFile: async () => {
          throw new Error('disk full');
        },
      },
    });
    broken.write({ type: 'x' });
    broken.write({ type: 'y' });
    await broken.flush();
    assert.equal(broken.failure(), 'disk full');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('openRunLog: a slow write is never overtaken by a later one', async () => {
  const written = [];
  let n = 0;
  const log = await openRunLog({
    dataDir: '/nonexistent', project: 'shop', now: () => NOW,
    fsImpl: {
      mkdir: async () => {},
      open: async () => ({ close: async () => {} }),
      // earlier writes take longer: without a queue they would land last
      appendFile: async (_file, line) => {
        const delay = 10 - n;
        n += 1;
        await new Promise((resolve) => setTimeout(resolve, delay));
        written.push(JSON.parse(line).i);
      },
    },
  });
  for (let i = 0; i < 10; i += 1) log.write({ type: 'n', i });
  await log.flush();
  assert.deepEqual(written, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('range answer logs suggested and accepted', async () => {
  const events = [];
  const log = { write: (e) => events.push(e) };
  const suggestion = { arg: 'a..b', base: 'a', head: 'b', commits: 1 };
  await loggingUi(createScriptedUi({ range: 'a..b' }), log).chooseRange({ reason: 'not-merge', recent: [], suggestion });
  await loggingUi(createScriptedUi({ range: 'x..y' }), log).chooseRange({ reason: 'not-merge', recent: [], suggestion });
  await loggingUi(createScriptedUi({ range: 'x..y' }), log).chooseRange({ reason: 'not-merge', recent: [], suggestion: null });
  assert.deepEqual(events.map((e) => [e.suggested, e.accepted]), [[true, true], [true, false], [false, false]]);
});

test('loggingUi: every question and answer is logged, answers pass through, secrets never', async () => {
  const events = [];
  const log = { write: (e) => events.push(e) };
  const scripted = createScriptedUi({
    range: 'A..B', drift: { 'd.php': 'overwrite' }, confirmDeletes: true, word: 'stage ', concurrent: { 'c.php': 'skip' },
    secret: 'top-secret-passphrase', hostKey: 'SHA256:abc',
  });
  const ui = loggingUi(scripted, log);
  assert.equal(await ui.chooseRange({ reason: 'not-merge', recent: [] }), 'A..B');
  assert.equal(await ui.confirmHostKey({ host: 'example.com', port: 22, keyType: 'ssh-ed25519', fingerprint: 'SHA256:abc' }), true);
  assert.equal(await ui.askSecret({ kind: 'passphrase', target: '/k' }), 'top-secret-passphrase');
  await ui.showCheck({
    target: { env: 'stage' }, range: { base: 'a'.repeat(40), head: 'b'.repeat(40) },
    items: [{ path: 'd.php', category: 'drift', drift: { reason: 'content', eolOnly: true }, server: { content: Buffer.from('server bytes') } }],
    outside: [], excluded: ['x.log'], skipped: [],
  });
  assert.equal(await ui.resolveDrift({ path: 'd.php', drift: { reason: 'content' } }, {}), 'overwrite');
  assert.equal(await ui.confirmDeletes(['old.php']), true);
  assert.equal(await ui.askConfirmWord({ plan: { write: 1, delete: 1, skip: 0 }, word: 'stage' }), 'stage ');
  assert.equal(await ui.resolveConcurrentChange({ path: 'c.php' }, { op: 'write' }), 'skip');
  await ui.progress({ type: 'check', path: 'd.php' });
  await ui.progress({ type: 'write', path: 'd.php' });

  const text = JSON.stringify(events);
  assert.ok(!text.includes('top-secret-passphrase'));
  assert.ok(!text.includes('server bytes')); // no file contents
  assert.deepEqual(events.map((e) => [e.type, e.question ?? e.op ?? null]), [
    ['answer', 'range'], ['answer', 'host-key'], ['answer', 'secret'], ['check', null], ['answer', 'drift'],
    ['answer', 'deletes'], ['answer', 'confirm-word'], ['answer', 'concurrent'], ['file', 'write'],
  ]);
  assert.deepEqual(events[2], { type: 'answer', question: 'secret', kind: 'passphrase', attempt: 1, given: true });
  assert.deepEqual(events[3].items, [{ path: 'd.php', category: 'drift', drift: 'content', eolOnly: true }]);
  assert.equal(events[6].answer, 'match'); // trimmed like decide() does; the typed text is not kept
  assert.equal(events[7].answer, 'skip');
});

test('the start of the verification is logged once, not every file, and rendered also in an unfinished log', async () => {
  const events = [];
  const scripted = createScriptedUi({});
  const ui = loggingUi(scripted, { write: (e) => events.push(e) });
  await ui.progress({ type: 'verify-start', total: 2 });
  await ui.progress({ type: 'verify', done: 1, total: 2 });
  await ui.progress({ type: 'verify', done: 2, total: 2 });
  assert.deepEqual(events, [{ type: 'verify', total: 2 }]);
  assert.equal(scripted.calls.length, 3); // all of them still reach the screen

  const at = NOW.toISOString();
  for (const t of [en, pl]) {
    const text = renderRunLog([{ at, type: 'file', op: 'write', path: 'a.php' }, { at, ...events[0] }], t);
    assert.ok(text.includes(t('log.verify', { total: 2 })), text);
    assert.ok(text.indexOf(t('log.verify', { total: 2 })) < text.indexOf(t('log.unfinished')), text);
  }
});

test('an interrupted verification: the end event keeps how far it got, the log says the files are in place', () => {
  const end = endEvent({
    status: 'aborted', reason: 'verify-interrupted', declined: [],
    apply: { applied: [{ op: 'write', item: { path: 'a.php' } }], errors: [], notAttempted: [], skipped: [], leftovers: [] },
    verify: { ok: false, results: [], interrupted: { checked: 0, total: 1 } },
  });
  assert.deepEqual(end.verifyInterrupted, { checked: 0, total: 1 });
  for (const t of [en, pl]) {
    const text = renderRunLog([{ at: NOW.toISOString(), ...end }], t);
    assert.ok(text.includes(t('log.end.verify-interrupted')), text);
    assert.ok(text.includes(t('report.verify.interrupted', { checked: 0, total: 1 })), text);
    assert.ok(text.includes(t('log.changed.done', { count: 1 })), text);
  }
});

test('loggingUi logs transport notices and still shows them; the log renders them', async () => {
  const events = [];
  const shown = [];
  const inner = { ...createScriptedUi({}), notice: (arg) => shown.push(arg) };
  const ui = loggingUi(inner, { write: (e) => events.push(e) });
  ui.notice({ code: 'ftp-pool-reduced', params: { opened: 1, wanted: 3 } });
  assert.deepEqual(shown, [{ code: 'ftp-pool-reduced', params: { opened: 1, wanted: 3 } }]);
  assert.deepEqual(events, [{ type: 'notice', code: 'ftp-pool-reduced', params: { opened: 1, wanted: 3 } }]);

  // a UI without notice(): logged all the same, nothing thrown
  const quiet = loggingUi(createScriptedUi({}), { write: (e) => events.push(e) });
  quiet.notice({ code: 'ftp-plain', params: { host: 'ftp.example.com' } });
  assert.equal(events.length, 2);

  const at = NOW.toISOString();
  const text = renderRunLog([{ at, ...events[0] }, { at, type: 'notice', code: 'no-such\u001b[31m', params: {} }], en);
  assert.ok(text.includes(en('log.notice', { text: en('notice.ftp-pool-reduced', { opened: 1, wanted: 3 }) })), text);
  assert.ok(!text.includes('\u001b'), 'no raw escape sequence');
});

test('endEvent and errorEvent keep what a reader needs', () => {
  const end = endEvent({
    status: 'failed', reason: 'link-down', backupId: '2026-11-15_120000', range: { base: 'a', head: 'b' },
    apply: {
      applied: [{ op: 'write', item: { path: 'a.php' } }],
      errors: [{ path: 'b.php', code: 'EIO', detail: 'gone', mutationAttempted: true }],
      notAttempted: ['c.php'], skipped: [], leftovers: [],
    },
    verify: { ok: false, results: [{ path: 'a.php', ok: true }] },
    declined: [{ path: 'd.php' }],
  });
  assert.deepEqual(end.applied, [{ op: 'write', path: 'a.php' }]);
  assert.deepEqual(end.errors, [{ path: 'b.php', code: 'EIO', detail: 'gone', mutationAttempted: true }]);
  assert.deepEqual(end.notAttempted, ['c.php']);
  assert.deepEqual(end.declined, ['d.php']);
  assert.equal(end.reminders, undefined); // none: not written
  const withReminders = endEvent({
    status: 'done', declined: [],
    reminders: [{ code: 'module-upgrade', module: 'cv_shop' }, { code: 'chmod-exec', paths: ['bin/run.sh'] }],
  });
  assert.deepEqual(withReminders.reminders, [{ code: 'module-upgrade', module: 'cv_shop' }, { code: 'chmod-exec', paths: ['bin/run.sh'] }]);
  assert.deepEqual(errorEvent(new IhadropError('wrong-branch', { current: 'x', expected: 'main' }), { aborted: false }),
    { type: 'error', code: 'wrong-branch', params: { current: 'x', expected: 'main' }, aborted: false });
  assert.equal(errorEvent(new Error('boom'), { aborted: true }).message, 'boom');
});

test('renderRunLog: readable in the UI language, untrusted text escaped, an unfinished log says so', () => {
  const at = NOW.toISOString();
  const events = [
    { at, type: 'start', kind: 'deploy', env: 'stage', username: 'deploy', host: 'example.com', port: 22, webroot: WEBROOT, user: 'me', version: '0.1.0', mode: 'tty' },
    { at, type: 'check', items: [{ path: 'a\u001b[31m.php', category: 'upload' }, { path: 'd.php', category: 'drift', drift: 'content' }], outside: [], excluded: [], skipped: [] },
    { at, type: 'answer', question: 'drift', path: 'd.php', answer: 'skip' },
    { at, type: 'answer', question: 'confirm-word', plan: { write: 1, delete: 0, skip: 1 }, answer: 'match' },
    { at, type: 'file', op: 'write', path: 'a.php' },
  ];
  const text = renderRunLog(events, en, { id: 'x' });
  assert.ok(text.includes(en('log.start', { kind: 'deploy', env: 'stage', username: 'deploy', host: 'example.com', port: '22', webroot: WEBROOT })), text);
  assert.ok(text.includes(en('log.answer.drift', { path: 'd.php', answer: en('prompt.label.skip') })), text);
  assert.ok(text.includes(en('log.answer.word-match', { write: 1, delete: 0, skip: 1 })), text);
  assert.ok(text.includes(en('prompt.progress.write', { path: 'a.php' })), text);
  assert.ok(!text.includes('\u001b'), 'no raw escape sequence');
  assert.ok(text.includes(en('log.unfinished')));

  const done = renderRunLog([...events, { at, type: 'end', status: 'done', backupId: 'b1', applied: [{ op: 'write', path: 'a.php' }], errors: [], notAttempted: [], concurrentSkipped: [], leftovers: [], verifyFailed: [], declined: ['d.php'] }], pl);
  assert.ok(done.includes(pl('log.end.done', { reason: '' })), done);
  assert.ok(done.includes(pl('report.backup', { id: 'b1', ref: 'stage/b1' })), done);
  assert.ok(!done.includes(pl('log.unfinished')));
  // a clean run lists what changed without "possibly"
  assert.ok(done.includes(pl('log.changed.done', { count: 1 })), done);
  assert.ok(!done.includes(pl('report.changed', { count: 1 })), done);

  const reminded = renderRunLog([...events, {
    at, type: 'end', status: 'done', applied: [],
    reminders: [{ code: 'module-upgrade', module: 'cv_shop' }, { code: 'chmod-exec', paths: ['bin/run.sh'] }, { code: 'newer-code' }, null],
  }], en);
  assert.ok(reminded.includes(en('report.reminders')), reminded);
  assert.ok(reminded.includes(en('reminder.module-upgrade', { module: 'cv_shop' })), reminded);
  assert.ok(reminded.includes(en('reminder.chmod-exec', { count: 1 })) && reminded.includes('bin/run.sh'), reminded);
  assert.ok(reminded.includes('newer-code') && !reminded.includes('reminder.newer-code'), reminded);
  // an error event is rendered with the normal error message
  const err = renderRunLog([events[0], { at, type: 'error', code: 'wrong-branch', params: { current: 'x', expected: 'main' }, aborted: false }], en);
  assert.ok(err.includes(en('error.wrong-branch', { current: 'x', expected: 'main' })), err);
});

test('renderRunLog: a TLS certificate answer reads as a certificate, an SSH or old answer as a host key', () => {
  const at = NOW.toISOString();
  const start = { at, type: 'start', kind: 'deploy', env: 'prod', username: 'u', host: 'ftp.example.com', port: 21, webroot: WEBROOT, user: 'me', version: '0.1.0', mode: 'tty' };
  const answer = (extra) => ({ at, type: 'answer', question: 'host-key', host: 'ftp.example.com', port: 21, fingerprint: 'SHA256:c', answer: true, ...extra });
  const tls = renderRunLog([start, answer({ keyType: 'tls-cert' })], pl);
  assert.ok(tls.includes(pl('log.answer.tls-cert', { host: 'ftp.example.com', port: '21', fingerprint: 'SHA256:c', answer: pl('log.yes') })), tls);
  assert.ok(!tls.includes('klucz hosta'), tls);
  for (const extra of [{ keyType: 'ssh-ed25519' }, {}]) {
    const ssh = renderRunLog([start, answer(extra)], en);
    assert.ok(ssh.includes(en('log.answer.host-key', { host: 'ftp.example.com', port: '21', fingerprint: 'SHA256:c', answer: en('log.yes') })), ssh);
  }
});

test('renderRunLog: a file line of a file that was then not attempted says so', () => {
  const at = NOW.toISOString();
  const text = renderRunLog([
    { at, type: 'file', op: 'write', path: 'a.php' },
    { at, type: 'file', op: 'write', path: 'b.php' },
    { at, type: 'end', status: 'aborted', applied: [{ op: 'write', path: 'a.php' }], notAttempted: ['b.php'] },
  ], en);
  assert.ok(text.includes(`${en('prompt.progress.write', { path: 'b.php' })} ${en('log.file.not-attempted')}`), text);
  assert.ok(!text.includes(`${en('prompt.progress.write', { path: 'a.php' })} ${en('log.file.not-attempted')}`), text);
});

test('renderRunLog: damaged entries are left out, unknown values shown as they are, never a crash', () => {
  const at = NOW.toISOString();
  const text = renderRunLog([
    { at, type: 'start', kind: 'deploy', env: 'stage' },
    {
      at, type: 'check',
      items: [null, 'x', { category: 'upload' }, { path: 'a.php', category: 'weird' }, { path: 'd.php', category: 'drift', drift: 'newer-reason' }],
      staleTmp: { path: 'not-an-array' },
    },
    { at, type: 'check', items: [], staleTmp: [null, 7, { path: '/var/www/example/.x.ihadrop-tmp-0', id: 'b' }] },
    {
      at, type: 'end', status: 'failed', applied: [null, { op: 'write' }], errors: [{ code: 'EIO' }, null],
      verifyFailed: [{ path: 'a.php', code: 'newer-code' }, null], recordErrors: [null, { what: 'log', detail: 'x' }],
    },
  ], en);
  assert.ok(text.includes('weird: a.php'), text);
  assert.ok(text.includes('d.php - newer-reason'), text);
  assert.ok(text.includes('a.php: newer-code'), text);
  assert.ok(text.includes('/var/www/example/.x.ihadrop-tmp-0'), text);
  assert.ok(!/(^|\s)(drift|category|report\.verify)\.[a-z-]+/.test(text), text);
});

test('listRunLogs: reads only the ends of a long log; a cut last line or an empty file is unfinished', async () => {
  const dataDir = await tmp();
  try {
    const dir = logsDir(dataDir, 'shop');
    await mkdir(dir, { recursive: true });
    const line = (e) => `${JSON.stringify(e)}\n`;
    const many = Array.from({ length: 5000 }, (_, i) => ({ path: `dir/file-${i}.php`, category: 'upload' }));
    // a check and an end event far larger than one read chunk
    await writeFile(path.join(dir, '2026-11-15_090000.jsonl'), line({ type: 'start', kind: 'deploy', env: 'stage' })
      + line({ type: 'check', items: many })
      + line({ type: 'end', status: 'done', backupId: 'B', applied: many.map((m) => ({ op: 'write', path: m.path })) }));
    await writeFile(path.join(dir, '2026-11-15_100000.jsonl'),
      `${line({ type: 'start', kind: 'deploy', env: 'prod' })}{"type":"end","status":"do`);
    await writeFile(path.join(dir, '2026-11-15_110000.jsonl'), '');
    await writeFile(path.join(dir, '2026-11-15_120000.jsonl'), line({ type: 'end', status: 'nothing' }));
    const list = await listRunLogs({ dataDir, project: 'shop' });
    assert.deepEqual(list, [
      { id: '2026-11-15_120000', status: 'nothing' },
      { id: '2026-11-15_110000', status: 'unfinished' },
      { id: '2026-11-15_100000', kind: 'deploy', env: 'prod', status: 'unfinished' },
      { id: '2026-11-15_090000', kind: 'deploy', env: 'stage', status: 'done', backupId: 'B' },
    ]);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('listRunLogs and renderRunLogs: newest first, with how each run ended', async () => {
  const dataDir = await tmp();
  try {
    const dir = logsDir(dataDir, 'shop');
    await mkdir(dir, { recursive: true });
    const line = (e) => `${JSON.stringify(e)}\n`;
    await writeFile(path.join(dir, '2026-11-15_090000.jsonl'),
      line({ type: 'start', kind: 'deploy', env: 'stage', at: 'x' }) + line({ type: 'end', status: 'done', backupId: 'B' }));
    await writeFile(path.join(dir, '2026-11-15_100000.jsonl'), line({ type: 'start', kind: 'rollback', env: 'prod' }));
    await writeFile(path.join(dir, '2026-11-15_110000.jsonl'),
      line({ type: 'start', kind: 'deploy', env: 'stage' }) + line({ type: 'error', code: 'aborted', aborted: true }));
    await writeFile(path.join(dir, 'notes.txt'), 'ignored');
    const list = await listRunLogs({ dataDir, project: 'shop' });
    assert.deepEqual(list.map((r) => [r.id, r.status]), [
      ['2026-11-15_110000', 'aborted'], ['2026-11-15_100000', 'unfinished'], ['2026-11-15_090000', 'done'],
    ]);
    const text = renderRunLogs(list, en, { project: 'shop' });
    assert.ok(text.includes('stage/B'), text);
    assert.ok(renderRunLogs([], en, { project: 'shop' }).includes(en('log.list.empty', { project: 'shop' })));
    await assert.rejects(readRunLog({ dataDir, project: 'shop', id: '../../etc/passwd' }), (e) => e.code === 'log-not-found');
    await assert.rejects(readRunLog({ dataDir, project: 'shop', id: '2026-01-01_000000' }), (e) => e.code === 'log-not-found');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

// --- through the CLI ---

function sink() {
  const s = { isTTY: false, text: '', write(chunk) { s.text += String(chunk); return true; } };
  return s;
}

async function setupProject() {
  const repo = await makeRepo();
  const home = await mkdtemp(path.join(tmpdir(), 'ihadrop-home-'));
  const cfg = { project: 'shop', environments: { stage: { host: '127.0.0.1', webroot: WEBROOT, branch: 'main' } } };
  await repo.commit({ '.ihadrop.json': JSON.stringify(cfg), 'a.txt': 'a1\n' }, 'base');
  await repo.push('main');
  await repo.git.run(['checkout', '--quiet', '-b', 'feat']);
  await repo.commit({ 'a.txt': 'a2\n' }, 'change');
  await repo.git.run(['checkout', '--quiet', 'main']);
  await repo.merge('feat', 'merge feat');
  await repo.push('main');
  const cfgDir = path.join(home, '.config', 'ihadrop');
  await mkdir(cfgDir, { recursive: true });
  await writeFile(path.join(cfgDir, 'shop.json'), JSON.stringify({ environments: { stage: { username: 'deploy' } } }));
  await chmod(path.join(cfgDir, 'shop.json'), 0o600);
  const transport = createMemoryTransport({ files: { [`${WEBROOT}/a.txt`]: 'a1\n' }, dirs: [WEBROOT] });
  const run = async (argv, answers) => {
    const stdout = sink();
    const stderr = sink();
    const args = [...argv];
    if (answers) {
      const file = path.join(home, 'answers.json');
      await writeFile(file, JSON.stringify(answers));
      args.push('--answers', file);
    }
    const code = await main(args, {
      stdin: { isTTY: false }, stdout, stderr, env: { LANG: 'en_US.UTF-8' }, cwd: repo.dir, homeDir: home,
      platform: 'linux', connect: async () => transport, signals: new EventEmitter(),
    });
    return { code, stdout: stdout.text, stderr: stderr.text };
  };
  return {
    repo, home, transport, run,
    dataDir: path.join(home, '.local', 'share', 'ihadrop'),
    cleanup: async () => {
      await repo.cleanup();
      await rm(home, { recursive: true, force: true });
    },
  };
}

test('CLI: a deploy writes its log, the report names it, ihadrop log lists and shows it', async () => {
  const p = await setupProject();
  try {
    const res = await p.run(['stage'], { confirmWord: 'stage' });
    assert.equal(res.code, 0, res.stderr + res.stdout);
    const [file] = await readdir(logsDir(p.dataDir, 'shop'));
    const id = file.replace(/\.jsonl$/, '');
    assert.ok(res.stdout.includes(en('report.log', { id })), res.stdout);
    const raw = await readFile(path.join(logsDir(p.dataDir, 'shop'), file), 'utf8');
    const types = raw.trim().split('\n').map((l) => JSON.parse(l).type);
    assert.deepEqual(types, ['start', 'check', 'answer', 'file', 'verify', 'end']);
    // the range's commits are shown at the check and kept in the log
    const check = JSON.parse(raw.trim().split('\n')[1]);
    assert.deepEqual(check.commits.list.map((c) => c.subject), ['merge feat', 'change']);
    assert.equal(check.commits.total, 2);
    assert.ok(res.stdout.includes(en('report.commits', { count: 2 })) && res.stdout.includes(' merge feat'), res.stdout);

    const list = await p.run(['log']);
    assert.equal(list.code, 0);
    assert.ok(list.stdout.includes(id) && list.stdout.includes('done'), list.stdout);
    const shown = await p.run(['log', id]);
    assert.equal(shown.code, 0);
    assert.ok(shown.stdout.includes(en('log.answer.word-match', { write: 1, delete: 0, skip: 0 })), shown.stdout);
    assert.ok(shown.stdout.includes(en('log.end.done', { reason: '' })), shown.stdout);
    const missing = await p.run(['log', '2020-01-01_000000']);
    assert.equal(missing.code, 1);
  } finally {
    await p.cleanup();
  }
});

test('CLI: a run that changes nothing (wrong word) or fails before the server is logged too', async () => {
  const p = await setupProject();
  try {
    const wrong = await p.run(['stage'], { confirmWord: 'nope' });
    assert.equal(wrong.code, 3);
    // the second run is refused: the answers file is fine, the branch is not
    await p.repo.git.run(['checkout', '--quiet', 'feat']);
    const refused = await p.run(['stage'], { confirmWord: 'stage' });
    assert.equal(refused.code, 1);
    const ids = (await readdir(logsDir(p.dataDir, 'shop'))).map((f) => f.replace(/\.jsonl$/, '')).sort();
    assert.equal(ids.length, 2);
    const first = await readRunLog({ dataDir: p.dataDir, project: 'shop', id: ids[0] });
    assert.equal(first.find((e) => e.question === 'confirm-word').answer, 'mismatch');
    assert.equal(first.at(-1).status, 'aborted');
    const second = await readRunLog({ dataDir: p.dataDir, project: 'shop', id: ids[1] });
    assert.deepEqual(second.at(-1), { at: second.at(-1).at, type: 'error', code: 'wrong-branch', params: { current: 'feat', expected: 'main' }, aborted: false });
    assert.ok(refused.stderr.includes(en('report.log', { id: ids[1] })), refused.stderr);
    assert.equal(p.transport.files.get(`${WEBROOT}/a.txt`).toString(), 'a1\n');
  } finally {
    await p.cleanup();
  }
});

test('CLI: ihadrop log speaks the language of the private config, not only of LANG', async () => {
  const p = await setupProject();
  try {
    const res = await p.run(['stage'], { confirmWord: 'stage' });
    assert.equal(res.code, 0, res.stderr + res.stdout);
    const id = (await readdir(logsDir(p.dataDir, 'shop')))[0].replace(/\.jsonl$/, '');
    const cfgFile = path.join(p.home, '.config', 'ihadrop', 'shop.json');
    await writeFile(cfgFile, JSON.stringify({ language: 'pl', environments: { stage: { username: 'deploy' } } }));
    await chmod(cfgFile, 0o600);
    const list = await p.run(['log']);
    assert.ok(list.stdout.includes(pl('log.list.header')), list.stdout);
    const shown = await p.run(['log', id]);
    assert.ok(shown.stdout.includes(pl('log.end.done', { reason: '' })), shown.stdout);
    const backups = await p.run(['rollback']);
    assert.ok(backups.stdout.includes(pl('report.backups.header')), backups.stdout);
    // a private config readable by others is not used for the language either
    await chmod(cfgFile, 0o644);
    assert.ok((await p.run(['log'])).stdout.includes(en('log.list.header')));
  } finally {
    await p.cleanup();
  }
});

test('CLI: an environment named "log" is refused', async () => {
  const { validateProjectConfig } = await import('../../src/config.js');
  assert.throws(
    () => validateProjectConfig({ project: 'shop', environments: { log: { host: 'example.com', webroot: WEBROOT, branch: 'main' } } }, { path: 'p' }),
    (e) => e.code === 'env-name-reserved' && e.params.name === 'log',
  );
});

// --- audit ---

test('loggingUi logs the audit script consent; the check keeps scripts left on the server', async () => {
  const events = [];
  const ui = loggingUi(createScriptedUi({ auditScript: true }), { write: (e) => events.push(e) });
  const arg = { path: '/var/www/ihadrop-audit.php', target: { env: 'stage' }, staleAuditScripts: ['/var/www/old.php'] };
  assert.equal(await ui.confirmAuditScript(arg), true);
  assert.deepEqual(events[0], {
    type: 'answer', question: 'audit-script', path: '/var/www/ihadrop-audit.php', staleAuditScripts: ['/var/www/old.php'], answer: true,
  });
  await ui.showCheck({ items: [], staleAuditScripts: ['/var/www/old.php'], pendingInvalid: '/data/p/1.json' });
  assert.deepEqual(events[1].staleAuditScripts, ['/var/www/old.php']);
  assert.equal(events[1].pendingInvalid, '/data/p/1.json');
});

test('auditEndEvent and errorEvent keep the audit outcome and the cleanup', () => {
  const end = auditEndEvent({
    status: 'done', ref: { branch: 'main', oid: 'a'.repeat(40) }, cleanup: 'ok', scriptPath: '/var/www/ihadrop-audit.php',
    auditId: '2026-11-16_120000', report: { counts: { same: 2, older: 1 }, files: [{ path: 'x', category: 'older' }] },
  });
  assert.deepEqual(end, {
    type: 'end', status: 'done', auditId: '2026-11-16_120000', counts: { same: 2, older: 1 }, cleanup: 'ok',
    scriptPath: '/var/www/ihadrop-audit.php',
  });
  const aborted = auditEndEvent({ status: 'aborted', reason: 'user', cleanup: 'not-needed', staleAuditScripts: [] });
  assert.deepEqual(aborted, { type: 'end', status: 'aborted', reason: 'user', cleanup: 'not-needed' });
  // An early end (no exec) keeps the scripts left by earlier runs.
  const early = auditEndEvent({
    status: 'failed', reason: 'exec-unavailable', cleanup: 'not-needed', detail: 'x', staleAuditScripts: ['/var/www/ihadrop-audit.php'],
  });
  assert.deepEqual(early.staleAuditScripts, ['/var/www/ihadrop-audit.php']);
  const failed = auditEndEvent({
    status: 'failed', reason: 'script-failed', cleanup: 'ok', exitCode: 2, stderr: '', stdout: 'E  missing or invalid --root',
  });
  assert.equal(failed.exitCode, 2);
  assert.equal(failed.stdout, 'E  missing or invalid --root');
  const err = Object.assign(new IhadropError('transport-failed', { op: 'exec', path: '-', detail: 'x' }), {
    auditCleanup: { scriptPath: '/var/www/ihadrop-audit.php', cleanup: 'failed' },
  });
  assert.deepEqual(errorEvent(err, { aborted: false }).auditCleanup, { scriptPath: '/var/www/ihadrop-audit.php', cleanup: 'failed' });
});

test('renderRunLog: an audit run, its consent, counts, a failed cleanup, scripts left by earlier runs', () => {
  const at = NOW.toISOString();
  const ESC = '\u001b';
  const events = [
    { at, type: 'start', kind: 'audit', env: 'stage', username: 'deploy', host: 'example.com', port: 22, webroot: WEBROOT, user: 'me', version: '0.1.0', mode: 'answers' },
    { at, type: 'answer', question: 'audit-script', path: `/var/www/ihadrop-audit${ESC}.php`, staleAuditScripts: ['/var/www/old.php'], answer: true },
    { at, type: 'end', status: 'done', auditId: '2026-11-16_120000', counts: { same: 2, older: 1 }, cleanup: 'failed', scriptPath: '/var/www/ihadrop-audit.php' },
  ];
  const out = renderRunLog(events, en);
  assert.ok(out.includes(en('log.start', {
    kind: en('log.kind.audit'), env: 'stage', username: 'deploy', host: 'example.com', port: '22', webroot: WEBROOT,
  })), out);
  assert.ok(out.includes(en('log.answer.audit-script', { path: '/var/www/ihadrop-audit\\x1b.php', answer: en('log.yes') })), out);
  assert.ok(out.includes('/var/www/old.php'), out);
  assert.ok(out.includes(en('log.end.audit-done', { id: '2026-11-16_120000' })), out);
  assert.ok(out.includes(`${en('audit.category.older')}: 1`), out);
  assert.ok(out.includes(en('audit.cleanup.failed', { path: '/var/www/ihadrop-audit.php' })), out);
  assert.ok(!out.includes(ESC));

  const check = renderRunLog([
    { at, type: 'start', kind: 'deploy', env: 'stage' },
    { at, type: 'check', items: [], staleAuditScripts: ['/var/www/old.php'], pendingInvalid: '/data/p/1.json' },
  ], pl);
  assert.ok(check.includes(pl('audit.stale', { count: 1 })) && check.includes('/var/www/old.php'), check);
  assert.ok(check.includes(pl('audit.pending-invalid', { file: '/data/p/1.json' })), check);

  const failed = renderRunLog([
    { at, type: 'start', kind: 'audit', env: 'stage' },
    { at, type: 'error', code: 'transport-failed', params: { op: 'exec', path: '-', detail: 'x' }, aborted: false,
      auditCleanup: { scriptPath: '/var/www/ihadrop-audit.php', cleanup: 'failed' } },
  ], en);
  assert.ok(failed.includes(en('audit.cleanup.failed', { path: '/var/www/ihadrop-audit.php' })), failed);
});

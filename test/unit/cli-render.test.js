import { test } from 'node:test';
import assert from 'node:assert/strict';
import { confirmLines, renderCheck, renderResult, renderError, renderBackups } from '../../src/cli/render.js';
import { createT } from '../../src/i18n/index.js';
import { IhadropError } from '../../src/errors.js';

const t = createT('en');
const item = (path, category, extra = {}) => ({ path, category, ...extra });

function baseResult(extra = {}) {
  return {
    status: 'nothing', range: null, outside: [], excluded: [], skipped: [], items: [], actions: [],
    declined: [], reminders: [], ...extra,
  };
}

test('renderCheck lists drift with only line endings apart, as overwritten without a question', () => {
  const text = renderCheck({
    range: { base: 'a'.repeat(40), head: 'b'.repeat(40) },
    items: [
      item('crlf.php', 'drift', { drift: { reason: 'content', eolOnly: true, eolSide: 'before' } }),
      item('gone.php', 'drift', { drift: { reason: 'missing', eolOnly: false } }),
    ],
    outside: [],
    excluded: [],
    skipped: [],
  }, t);
  assert.ok(text.includes(`${t('category.drift')}: 1`), 'only the asked drift counts as drift');
  assert.ok(text.includes(`${t('report.eol-auto.label')}: 1`));
  const eolSection = text.split(t('report.eol-auto', { count: 1 }))[1];
  assert.ok(eolSection, 'eol section present');
  assert.ok(eolSection.split('\n')[1].includes('crlf.php'));
  assert.equal(text.split(t('report.drift.eol-hint')).length - 1, 0, 'no eol-only file in the drift list');
});

test('confirmLines says how many files are overwritten without a question', () => {
  const lines = confirmLines({ plan: { write: 3, delete: 0, skip: 0, eol: 2 } }, t);
  assert.ok(lines.join('\n').includes(t('prompt.plan.eol', { count: 2 })));
  const none = confirmLines({ plan: { write: 3, delete: 0, skip: 0 } }, t);
  assert.ok(!none.join('\n').includes(t('prompt.plan.eol', { count: 0 })));
});

test('renderResult counts files overwritten because only line endings differed', () => {
  const action = (path, decision) => ({ op: 'write', decision, item: { path } });
  const result = {
    status: 'done', items: [], declined: [], reminders: [], actions: [],
    apply: { applied: [action('a.php', 'eol-only'), action('b.php', 'auto'), action('c.php', 'eol-only')], errors: [], skipped: [], leftovers: [], notAttempted: [] },
    verify: { ok: true, results: [] },
  };
  assert.ok(renderResult(result, t).includes(t('report.eol-applied', { count: 2 })));
  result.apply.applied = [action('b.php', 'auto')];
  assert.ok(!renderResult(result, t).includes(t('report.eol-applied', { count: 0 })));
});

test('renderCheck shows counts, lists per category and drift reason', () => {
  const text = renderCheck({
    range: { base: 'a'.repeat(40), head: 'b'.repeat(40) },
    items: [
      item('up.php', 'upload'),
      item('new.php', 'new'),
      item('done.php', 'uploaded'),
      item('crlf.php', 'drift', { drift: { reason: 'content', eolOnly: true } }),
      item('gone.php', 'drift', { drift: { reason: 'missing', eolOnly: false } }),
      item('edited.php', 'drift', { drift: { reason: 'content', eolOnly: false } }),
    ],
    outside: ['docs/readme.md'],
    excluded: ['config/settings.inc.php'],
    skipped: [{ path: 'link', reason: 'symlink' }],
  }, t);
  assert.ok(text.includes('aaaaaaa'));
  assert.ok(text.includes(`${t('category.upload')}: 1`));
  // crlf.php (only line endings) is overwritten without a question: not counted as drift
  assert.ok(text.includes(`${t('category.drift')}: 2`));
  for (const p of ['up.php', 'new.php', 'done.php', 'crlf.php', 'gone.php', 'docs/readme.md', 'config/settings.inc.php', 'link']) {
    assert.ok(text.includes(p), p);
  }
  assert.ok(text.includes(t('drift.content')));
  assert.ok(text.includes(t('drift.missing')));
  assert.ok(text.includes(t('report.outside', { count: 1 })));
  assert.ok(text.includes(t('report.excluded', { count: 1 })));
  assert.ok(text.includes(t('report.skipped', { count: 1 })));
  assert.ok(text.includes(t('report.skipped.symlink')));
  assert.ok(!text.includes('\u001b['), 'no colors unless asked');
});

test('renderCheck says that A is not in a typed A..B range and how to include it', () => {
  const range = { base: 'a'.repeat(40), head: 'b'.repeat(40) };
  const hint = t('report.range.base-excluded', { base: 'a'.repeat(10), head: 'b'.repeat(10) });
  const typed = renderCheck({ range: { ...range, typedBase: true }, items: [], outside: [], excluded: [], skipped: [] }, t);
  const lines = typed.split('\n');
  assert.equal(lines[lines.indexOf(t('report.range', { base: 'a'.repeat(10), head: 'b'.repeat(10) })) + 1], hint);
  assert.ok(hint.includes(`${'a'.repeat(10)}^..${'b'.repeat(10)}`), hint);
  assert.ok(!renderCheck({ range, items: [], outside: [], excluded: [], skipped: [] }, t).includes(hint));
  assert.ok(createT('pl')('report.range.base-excluded', { base: 'x', head: 'y' }).includes('x^..y'));
});

test('renderCheck lists the range commits under the range, escaped, with how many more', () => {
  const text = renderCheck({
    range: { base: 'a'.repeat(40), head: 'b'.repeat(40) },
    commits: { list: [{ oid: 'c'.repeat(40), subject: 'fix \u001b[31mred' }, { oid: 'd'.repeat(40), subject: 'feat: x' }], total: 5 },
    items: [], outside: [], excluded: [], skipped: [],
  }, t);
  const lines = text.split('\n');
  const at = lines.indexOf(t('report.commits', { count: 5 }));
  assert.equal(lines[at - 1], t('report.range', { base: 'a'.repeat(10), head: 'b'.repeat(10) }));
  assert.ok(lines[at + 1].startsWith(`  ${'c'.repeat(10)} fix `), text);
  assert.equal(lines[at + 2], `  ${'d'.repeat(10)} feat: x`);
  assert.equal(lines[at + 3], `  ${t('report.commits.more', { count: 3 })}`);
  assert.ok(!text.includes('\u001b'));
  // no commits data (an older engine, a failed lookup): nothing shown
  assert.ok(!renderCheck({ items: [] }, t).includes(t('report.commits', { count: 0 }).split(' (')[0]));
});

test('renderCheck colors drift when asked', () => {
  const text = renderCheck({
    range: null, outside: [], excluded: [], skipped: [],
    items: [item('x.php', 'drift', { drift: { reason: 'content', eolOnly: false } })],
  }, t, { color: true });
  assert.ok(text.includes('\u001b[31m'));
});

test('renderResult tells declined apart from nothing to do', () => {
  const declined = renderResult(baseResult({
    items: [item('a.php', 'drift')], declined: [item('a.php', 'drift'), item('b.php', 'delete')],
  }), t);
  assert.ok(declined.includes(t('report.nothing.declined', { count: 2 })));
  assert.ok(declined.includes('a.php') && declined.includes('b.php'));

  const upToDate = renderResult(baseResult({ items: [item('a.php', 'uploaded')] }), t);
  assert.ok(upToDate.includes(t('report.nothing.up-to-date')));
  assert.ok(!upToDate.includes(t('report.nothing.declined', { count: 0 })));

  const empty = renderResult(baseResult(), t);
  assert.ok(empty.includes(t('report.nothing.no-changes')));
});

test('renderResult for aborted runs', () => {
  assert.ok(renderResult(baseResult({ status: 'aborted', reason: 'word-mismatch' }), t)
    .includes(t('report.aborted.word-mismatch')));
  assert.ok(renderResult(baseResult({ status: 'aborted', reason: 'signal' }), t)
    .includes(t('report.aborted.signal')));
  assert.ok(renderResult(baseResult({ status: 'aborted', reason: 'user' }), t)
    .includes(t('report.aborted.user')));
});

const applied = (path, op) => ({ item: { path }, op, decision: 'auto', backupFile: null });

test('renderResult for a done deploy: counts, backup id, reminders with url', () => {
  const text = renderResult(baseResult({
    status: 'done',
    backupId: '2026-11-15_120000',
    apply: { applied: [applied('a.php', 'write'), applied('b.tpl', 'write'), applied('c.php', 'delete')],
      skipped: [], errors: [], leftovers: [], aborted: false },
    verify: { ok: true, results: [] },
    reminders: [{ code: 'module-upgrade', module: 'cv_test' }, { code: 'clear-cache', paths: ['b.tpl'] }],
  }), t, { envName: 'stage', url: 'https://example.com' });
  assert.ok(text.includes(t('report.done', { write: 2, delete: 1 })));
  assert.ok(text.includes(t('report.backup', { id: '2026-11-15_120000', ref: 'stage/2026-11-15_120000' })));
  assert.ok(text.includes(t('reminder.module-upgrade', { module: 'cv_test' })));
  assert.ok(text.includes(t('reminder.clear-cache', { count: 1 })));
  assert.ok(text.includes('https://example.com'));
});

test('renderResult for a failed deploy: known codes translated, raw codes verbatim, leftovers prominent', () => {
  const text = renderResult(baseResult({
    status: 'failed',
    backupId: 'id1',
    apply: {
      applied: [applied('ok.php', 'write')],
      skipped: [{ item: { path: 'changed.php' }, op: 'write' }],
      errors: [
        { path: 'dir.php', code: 'not-a-file', detail: 'x', backupFile: null },
        { path: 'full.php', code: 'ENOSPC', detail: 'No space left on device', backupFile: null },
        { path: 'odd.php', code: 'apply-failed', detail: 'weird failure', backupFile: null },
        { path: 'idx.php', code: 'target-removed', detail: 'boom', tmp: '/var/www/example/.idx.php.ihadrop-tmp-0123abcd', backupFile: 'originals/idx.php' },
      ],
      leftovers: ['/var/www/example/.idx.php.ihadrop-tmp-0123abcd'],
      aborted: false,
    },
    verify: { ok: false, results: [{ path: 'ok.php', ok: false, code: 'content-mismatch' }] },
  }), t, { envName: 'stage' });
  assert.ok(text.includes(t('report.failed')));
  assert.ok(text.includes(t('report.error.not-a-file', { path: 'dir.php' })));
  assert.ok(text.includes('full.php') && text.includes('ENOSPC') && text.includes('No space left on device'));
  assert.ok(text.includes(t('report.error.apply-failed', { path: 'odd.php', detail: 'weird failure' })));
  assert.ok(text.includes(t('report.error.target-removed', {
    path: 'idx.php', tmp: '/var/www/example/.idx.php.ihadrop-tmp-0123abcd', backupFile: 'originals/idx.php', ref: 'stage/id1',
  })));
  assert.ok(text.includes(t('report.leftovers', { count: 1 })));
  assert.ok(text.includes(t('report.verify.content-mismatch', { path: 'ok.php' })));
  assert.ok(text.includes(t('report.concurrent-skipped', { count: 1 })));
  assert.ok(text.includes('changed.php'));
});

test('fix3 M1: a manifest-write-failed run lists the files already changed on the server', () => {
  const text = renderResult(baseResult({
    status: 'failed',
    reason: 'manifest-write-failed',
    backupId: 'id1',
    actions: [{ item: { path: 'a.php' }, op: 'write' }, { item: { path: 'old.php' }, op: 'delete' }],
    apply: {
      applied: [applied('a.php', 'write'), applied('old.php', 'delete')],
      skipped: [], errors: [], leftovers: [], aborted: false, manifestFailed: true, manifestError: 'ENOSPC',
    },
    verify: { ok: true, results: [] },
  }), t);
  assert.ok(text.includes(t('report.failed.manifest-write-failed', { detail: 'ENOSPC' })));
  assert.ok(text.includes(t('report.changed', { count: 2 })), text);
  assert.ok(text.includes(`  ${t('report.changed.write', { path: 'a.php' })}`), text);
  assert.ok(text.includes(`  ${t('report.changed.delete', { path: 'old.php' })}`), text);
});

test('fix3 M1: an aborted-partial run lists applied and possibly changed files, sanitized', () => {
  const text = renderResult(baseResult({
    status: 'aborted',
    reason: 'user',
    backupId: 'id1',
    actions: [
      { item: { path: 'a\n.php' }, op: 'write' },
      { item: { path: 'idx.php' }, op: 'write' },
      { item: { path: 'dir.php' }, op: 'write' },
    ],
    apply: {
      applied: [applied('a\n.php', 'write')],
      skipped: [],
      errors: [
        { path: 'idx.php', code: 'target-removed', detail: 'boom', tmp: '/var/www/example/.t', backupFile: 'originals/idx.php' },
        { path: 'dir.php', code: 'not-a-file', detail: 'x', backupFile: null },
      ],
      leftovers: [],
      aborted: true,
    },
    verify: { ok: true, results: [] },
  }), t);
  assert.ok(text.includes(t('report.aborted.partial')));
  assert.ok(text.includes(t('report.changed', { count: 2 })), text);
  assert.ok(text.includes(t('report.changed.write', { path: 'a\\x0a.php' })), text);
  // round 4 I6: a target-removed file gets its own prominent line, first
  assert.ok(text.includes(t('report.changed.target-removed', { path: 'idx.php' })), text);
  assert.ok(!text.includes(t('report.changed.write-error', { path: 'dir.php' })), 'untouched file is not listed');
});

test('fix3 M1: a done run does not repeat the changed-files list', () => {
  const text = renderResult(baseResult({
    status: 'done',
    backupId: 'id1',
    apply: { applied: [applied('a.php', 'write')], skipped: [], errors: [], leftovers: [], aborted: false },
    verify: { ok: true, results: [{ path: 'a.php', ok: true }] },
  }), t);
  assert.ok(!text.includes(t('report.changed', { count: 1 })));
});

test('renderResult shows unrestorable rollback paths', () => {
  const text = renderResult(baseResult({ unrestorable: ['lost.php'] }), t);
  assert.ok(text.includes(t('report.unrestorable', { count: 1 })));
  assert.ok(text.includes('lost.php'));
  assert.ok(!text.includes(t('report.nothing.no-changes')));
});

test('renderError translates IhadropError and hides stacks unless debug', () => {
  const tPl = createT('pl');
  const e = new IhadropError('env-unknown', { name: 'x', known: 'stage' });
  assert.equal(renderError(e, tPl), tPl('error.env-unknown', { name: 'x', known: 'stage' }));
  const amb = renderError(new IhadropError('backup-ambiguous', { ref: 'id', envs: ['prod', 'stage'] }), t);
  assert.ok(amb.includes('prod, stage'));
  const plain = new Error('boom');
  const text = renderError(plain, t);
  assert.ok(text.includes(t('cli.unexpected', { message: 'boom' })));
  assert.ok(!text.includes('at '), 'no stack');
  assert.ok(renderError(plain, t, { debug: true }).includes(plain.stack));
});

test('renderError: an empty list parameter reads as none', () => {
  const e = new IhadropError('wizard-write-failed', { written: [], failed: '/x/a.json', detail: 'boom' });
  assert.ok(renderError(e, t).includes('Already written: (none).'));
  assert.ok(renderError(e, createT('pl')).includes('Już zapisane: (brak).'));
  const some = new IhadropError('wizard-write-failed', { written: ['/x/a.json', '/x/b.json'], failed: '/x/c', detail: 'boom' });
  assert.ok(renderError(some, t).includes('Already written: /x/a.json, /x/b.json.'));
});

test('renderError: wizard-sync-failed says the file is written, not that writing failed', () => {
  const e = new IhadropError('wizard-sync-failed', { written: ['/x/a.json'], file: '/x/a.json', detail: 'EIO' });
  for (const lang of ['en', 'pl']) {
    const text = renderError(e, createT(lang));
    assert.ok(text.includes('/x/a.json') && text.includes('EIO') && text.includes('.git/info/exclude'), text);
    assert.ok(!text.includes('{'), text);
  }
});

test('renderBackups lists backups or says there are none', () => {
  const text = renderBackups([
    { id: '2026-11-15_120000', env: 'stage', kind: 'deploy', startedAt: '2026-11-15T11:00:00.000Z', status: 'done' },
  ], t, { project: 'shop' });
  assert.ok(text.includes('stage/2026-11-15_120000'));
  assert.ok(text.includes('done'));
  assert.ok(renderBackups([], t, { project: 'shop' }).includes(t('report.backups.empty', { project: 'shop' })));
});

test('renderCheck shows the non-utf8-path skip reason translated', () => {
  const text = renderCheck({ range: null, items: [], outside: [], excluded: [], skipped: [{ path: 'b�.t', reason: 'non-utf8-path' }] }, t);
  assert.ok(text.includes(`b�.t (${t('report.skipped.non-utf8-path')})`));
  assert.notEqual(t('report.skipped.non-utf8-path'), 'report.skipped.non-utf8-path');
});

test('minor 7: the non-utf8-rename skip reason is translated', () => {
  assert.notEqual(t('report.skipped.non-utf8-rename'), 'report.skipped.non-utf8-rename');
  assert.notEqual(createT('pl')('report.skipped.non-utf8-rename'), 'report.skipped.non-utf8-rename');
});

test('renderCheck shows the unsafe-path skip reason translated', () => {
  const text = renderCheck({ range: null, items: [], outside: [], excluded: [], skipped: [{ path: '../x.php', reason: 'unsafe-path' }] }, t);
  assert.notEqual(t('report.skipped.unsafe-path'), 'report.skipped.unsafe-path');
  assert.ok(text.includes(`../x.php (${t('report.skipped.unsafe-path')})`));
});

test('renderResult translates content-hash-mismatch', () => {
  const text = renderResult(baseResult({
    status: 'failed',
    apply: {
      applied: [], skipped: [], leftovers: [], aborted: false,
      errors: [{ path: 'a.php', code: 'content-hash-mismatch', detail: 'x', backupFile: null }],
    },
    verify: { ok: true, results: [] },
  }), t);
  assert.ok(text.includes(t('report.error.content-hash-mismatch', { path: 'a.php' })));
});

test('renderResult reports a failed manifest or log write next to a finished run', () => {
  const text = renderResult(baseResult({
    status: 'done',
    backupId: 'id1',
    apply: { applied: [applied('a.php', 'write')], skipped: [], errors: [], leftovers: [], aborted: false },
    verify: { ok: true, results: [{ path: 'a.php', ok: true }] },
    recordErrors: [{ what: 'manifest', detail: 'EISDIR' }, { what: 'log', detail: 'EACCES' }],
  }), t);
  assert.ok(text.includes(t('report.done', { write: 1, delete: 0 })));
  assert.ok(text.includes(t('report.record-failed.manifest', { detail: 'EISDIR' })));
  assert.ok(text.includes(t('report.record-failed.log', { detail: 'EACCES' })));
});

// --- I5: untrusted text never reaches the terminal raw ---

const ESC = String.fromCharCode(0x1b);
const EVIL = `${ESC}[2J${ESC}]0;pwned${String.fromCharCode(0x07)}`;
const noRawEsc = (text) => assert.ok(!text.includes(ESC), JSON.stringify(text));

test('renderCheck escapes control characters in paths and skipped entries', () => {
  const text = renderCheck({
    range: { base: `b${EVIL}`, head: 'h' },
    items: [item(`a${EVIL}.php`, 'upload'), item(`d${EVIL}.php`, 'drift', { drift: { reason: 'content', eolOnly: false } })],
    outside: [`o${EVIL}`],
    excluded: [`e${EVIL}`],
    skipped: [{ path: `s${EVIL}`, reason: 'symlink' }],
  }, t);
  noRawEsc(text);
  assert.ok(text.includes('a\\x1b[2J\\x1b]0;pwned\\x07.php'));
});

test('renderResult escapes control characters in engine-provided strings', () => {
  const text = renderResult(baseResult({
    status: 'failed',
    backupId: 'id1',
    apply: {
      applied: [applied(`ok${EVIL}`, 'write')],
      skipped: [{ item: { path: `c${EVIL}` }, op: 'write' }],
      errors: [
        { path: `x${EVIL}`, code: 'transport-failed', detail: `server said ${EVIL}`, backupFile: null },
        { path: `y${EVIL}`, code: `CODE${EVIL}`, detail: 'd', backupFile: null },
      ],
      leftovers: [`/w/.t${EVIL}`],
      aborted: false,
    },
    verify: { ok: false, results: [{ path: `v${EVIL}`, ok: false, code: 'content-mismatch' }] },
    declined: [{ path: `dec${EVIL}` }],
    unrestorable: [`u${EVIL}`],
    reminders: [{ code: 'module-upgrade', module: `m${EVIL}` }],
  }), t, { url: `https://example.com/${EVIL}` });
  noRawEsc(text);
  assert.ok(text.includes('server said \\x1b[2J'));
});

test('minor 4: a newline in a path cannot fake an extra report line', () => {
  const text = renderCheck({
    range: null, items: [item('a.php\n  b.php', 'upload')], outside: ['o\nx'], excluded: [], skipped: [],
  }, t);
  assert.ok(text.includes('a.php\\x0a  b.php'), text);
  assert.ok(text.includes('o\\x0ax'), text);
  const res = renderResult(baseResult({ declined: [{ path: 'd\ne' }], unrestorable: ['u\tv'] }), t);
  assert.ok(res.includes('d\\x0ae') && res.includes('u\\x09v'), res);
});

test('executable-bit notice in the check and chmod-exec reminder with its paths', () => {
  const exec = { execBit: true, target: 'a'.repeat(40), server: null };
  const check = renderCheck({
    range: null, items: [item('bin/run.sh', 'new', exec), item('a.php', 'new')], outside: [], excluded: [], skipped: [],
  }, t);
  assert.ok(check.includes(`${t('report.exec-bit', { count: 1 })}\n  bin/run.sh\n`), check);
  const plain = renderCheck({ range: null, items: [item('a.php', 'new')], outside: [], excluded: [], skipped: [] }, t);
  assert.ok(!plain.includes('chmod'), plain);
  const res = renderResult(baseResult({ status: 'done', reminders: [{ code: 'chmod-exec', paths: ['bin/run.sh'] }] }), t);
  assert.ok(res.includes(`  ${t('reminder.chmod-exec', { count: 1 })}\n    bin/run.sh\n`), res);
});

test('renderError and renderBackups escape control characters', () => {
  const err = new IhadropError('transport-failed', { op: 'read', path: `p${EVIL}`, detail: `d${EVIL}` });
  noRawEsc(renderError(err, t));
  noRawEsc(renderError(new Error(`boom${EVIL}`), t));
  noRawEsc(renderBackups([{ id: 'i', env: 'stage', kind: `k${EVIL}`, startedAt: `s${EVIL}`, status: `st${EVIL}` }], t, { project: 'shop' }));
});

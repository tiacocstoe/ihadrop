import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderAudit, renderAuditCleanup, renderAudits } from '../../src/cli/render-audit.js';
import { renderCheck } from '../../src/cli/render.js';
import { createT } from '../../src/i18n/index.js';

const en = createT('en');
const pl = createT('pl');
const ESC = '\u001b';
const OID = 'a'.repeat(40);
const COMMIT = 'c'.repeat(40);
const target = { username: 'deploy', host: 'example.com', port: 22, webroot: '/var/www/example', env: 'stage' };

function counts(over = {}) {
  const c = {
    same: 0, 'eol-only': 0, older: 0, 'foreign-change': 0, missing: 0, ignored: 0, 'server-only': 0, link: 0, unreadable: 0, excluded: 0,
  };
  return { ...c, ...over };
}

function doneResult() {
  return {
    status: 'done',
    ref: { branch: 'main', oid: OID },
    target,
    scriptPath: '/var/www/ihadrop-audit.php',
    cleanup: 'ok',
    staleAuditScripts: [],
    auditId: '2026-11-16_120000',
    report: {
      counts: counts({ same: 5, older: 1, 'foreign-change': 1, 'server-only': 1, ignored: 2, excluded: 3 }),
      files: [
        { path: 'same.php', category: 'same' },
        { path: 'old.php', category: 'older', origin: { commit: COMMIT, date: '2026-10-01', subject: `fix ${ESC}[31mred` } },
        { path: `evil${ESC}]0;x.php`, category: 'foreign-change' },
        { path: 'cache/x', category: 'ignored' },
        { path: 'shell.php', category: 'server-only' },
      ],
    },
  };
}

test('renderAudit: target, ref, counts, the listed categories; same and ignored only counted', () => {
  const out = renderAudit(doneResult(), en);
  assert.ok(out.includes(en('report.target', { ...target, port: '22' })), out);
  assert.ok(out.includes(en('audit.ref', { branch: 'main', oid: OID.slice(0, 10) })), out);
  assert.ok(out.includes(`${en('audit.category.same')}: 5`), out);
  assert.ok(out.includes(`${en('audit.category.excluded')}: 3`), out);
  assert.ok(out.includes(`${en('audit.category.older')} (1):`), out);
  assert.ok(out.includes(`old.php - ${COMMIT.slice(0, 10)} 2026-10-01 fix \\x1b[31mred`), out);
  assert.ok(out.includes(`${en('audit.category.server-only')} (1):`), out);
  assert.ok(out.includes('shell.php'), out);
  assert.ok(!out.includes('same.php') && !out.includes('cache/x'), out);
  assert.ok(out.includes(en('audit.saved', { id: '2026-11-16_120000', env: 'stage' })), out);
  assert.ok(out.includes(en('audit.cleanup.ok', { path: '/var/www/ihadrop-audit.php' })), out);
  assert.ok(!out.includes(ESC), 'no raw ESC from the server or git');
  assert.ok(out.includes('evil\\x1b]0;x.php'), out);
});

test('renderAudit: an older version from an unmerged branch is marked, one on the branch is not', () => {
  const r = doneResult();
  r.report.files = [
    { path: 'hotfix.php', category: 'older', origin: { commit: COMMIT, date: '2026-10-02', subject: 'hotfix', onBranch: false } },
    { path: 'old.php', category: 'older', origin: { commit: COMMIT, date: '2026-10-01', subject: 'old', onBranch: true } },
  ];
  for (const t of [en, pl]) {
    const out = renderAudit(r, t);
    const marker = t('audit.older.off-branch', { branch: 'origin/main' });
    assert.ok(out.includes(`hotfix.php - ${COMMIT.slice(0, 10)} 2026-10-02 hotfix ${marker}`), out);
    assert.ok(out.split('\n').find((l) => l.includes('old.php')).includes(marker) === false, out);
  }
  assert.ok(renderAudit(r, en).includes('not merged into origin/main'));
});

test('renderAudit: off-branch files have their own section with branches and the last change on the branch', () => {
  const r = doneResult();
  r.report.counts = { ...r.report.counts, older: 0, 'off-branch': 2 };
  r.report.files = [
    { path: 'mod/a.php', category: 'off-branch', origin: { commit: COMMIT, date: '2026-09-11', subject: 'inpost', onBranch: false, branches: ['b1', 'b2', 'b3', 'b4'], refDate: '2026-01-19' } },
    { path: 'mod/b.php', category: 'off-branch', origin: { commit: COMMIT, date: '2024-07-08', subject: 'old', onBranch: false, branches: [], refDate: null } },
  ];
  for (const t of [en, pl]) {
    const out = renderAudit(r, t);
    assert.ok(out.includes(`${t('audit.category.off-branch')} (2):`), out);
    const detail = t('audit.off-branch.detail', { branches: 'b1, b2, b3 +1', branch: 'origin/main', date: '2026-01-19' });
    assert.ok(out.includes(`mod/a.php - ${COMMIT.slice(0, 10)} 2026-09-11 inpost ${detail}`), out);
    assert.ok(out.includes(`mod/b.php - ${COMMIT.slice(0, 10)} 2024-07-08 old ${t('audit.off-branch.detail', { branches: '-', branch: 'origin/main', date: '-' })}`), out);
    assert.ok(!out.includes(t('audit.category.older')), out);
  }
});

test('renderAudit: repo files under a symlinked or unreadable server directory name that directory', () => {
  const r = doneResult();
  r.report.files = [
    { path: 'img/a.png', category: 'link', under: 'img' },
    { path: 'modules/x/x.php', category: 'unreadable', under: `modules/x${ESC}[2J` },
  ];
  const out = renderAudit(r, en);
  assert.ok(out.includes(`img/a.png - ${en('audit.under.link', { dir: 'img' })}`), out);
  assert.ok(out.includes(`modules/x/x.php - ${en('audit.under.unreadable', { dir: 'modules/x\\x1b[2J' })}`), out);
  assert.ok(!out.includes(ESC), out);
});

test('renderAudit: a directory holding only one category is one line; mixed or small ones list files', () => {
  const r = doneResult();
  const f = (p, category) => ({ path: p, category });
  const files = [
    // whole module only on the server, nested: one line for the topmost directory
    ...['a.php', 'b.php', 'sub/c.php', 'sub/d.php', 'sub/deep/e.php'].map((p) => f(`modules/extra/${p}`, 'server-only')),
    // a module with one file in the repo: its directory is mixed, but sub/ is whole
    f('modules/mixed/main.php', 'same'),
    ...['1', '2', '3', '4', '5', '6'].map((n) => f(`modules/mixed/sub/${n}.js`, 'server-only')),
    f('modules/mixed/top.php', 'server-only'),
    // fewer than GROUP_MIN files: listed one by one
    ...['x', 'y'].map((n) => f(`small/${n}`, 'missing')),
    // ignored files under a directory make it mixed
    ...['1', '2', '3', '4'].map((n) => f(`cache/${n}`, 'server-only')),
    f('cache/5', 'ignored'),
    f('cache/6', 'server-only'),
    // older is never grouped (each file has its own commit)
    ...['1', '2', '3', '4', '5'].map((n) => f(`old/${n}`, 'older')),
  ];
  r.report = { counts: counts({ 'server-only': 17, missing: 2, same: 1, ignored: 1, older: 5 }), files };
  const text = renderAudit(r, en);
  assert.ok(text.includes(`  ${en('audit.group', { dir: 'modules/extra', count: 5 })}\n`));
  assert.ok(!text.includes('modules/extra/a.php'));
  assert.ok(!text.includes(en('audit.group', { dir: 'modules/extra/sub', count: 3 })));
  assert.ok(text.includes(`  ${en('audit.group', { dir: 'modules/mixed/sub', count: 6 })}\n`));
  assert.ok(text.includes('  modules/mixed/top.php\n'));
  assert.ok(text.includes('  small/x\n') && text.includes('  small/y\n'));
  assert.ok(text.includes('  cache/1\n') && text.includes('  cache/6\n'));
  for (const n of ['1', '5']) assert.ok(text.includes(`  old/${n}\n`));
  // the header still counts files, not lines
  assert.ok(text.includes(`${en('audit.category.server-only')} (17):`));
  assert.equal(text.split(en('audit.group', { dir: 'modules/extra', count: 5 })).length, 2, 'one line per directory');
  assert.ok(pl('audit.group', { dir: 'd', count: 7 }).includes('7'));
});

test('renderAudit: a grouped directory name from the server is escaped', () => {
  const r = doneResult();
  const dir = `bad${ESC}]0;x`;
  r.report = {
    counts: counts({ 'server-only': 5 }),
    files: ['1', '2', '3', '4', '5'].map((n) => ({ path: `${dir}/${n}`, category: 'server-only' })),
  };
  const text = renderAudit(r, en);
  assert.ok(!text.includes(ESC));
  assert.ok(text.includes('(whole directory, 5 files)'));
});

test('renderAudit: done with a failed cleanup is not a green "Audit done."', () => {
  const out = renderAudit({ ...doneResult(), cleanup: 'failed' }, en, { color: true });
  assert.ok(out.split('\n')[0].includes(en('audit.done.script-left')), out);
  assert.ok(!out.includes(`${ESC}[32m`), 'no green');
});

test('renderAudit: a failed script shows the end of stdout and the php hint', () => {
  const base = { status: 'failed', reason: 'script-failed', ref: { branch: 'main', oid: OID }, target, cleanup: 'ok', scriptPath: '/var/www/ihadrop-audit.php' };
  const out = renderAudit({ ...base, exitCode: 2, stderr: '', stdout: `E  missing or invalid --root${ESC}[31m` }, en);
  assert.ok(out.includes(en('audit.stdout')), out);
  assert.ok(out.includes('  E  missing or invalid --root\\x1b[31m'), out);
  assert.ok(out.includes(en('audit.hint.php', { code: 2 })), out);
  const silent = renderAudit({ ...base, exitCode: 1, stderr: '', stdout: '' }, pl);
  assert.ok(silent.includes(pl('audit.hint.php-silent', { code: 1 })), silent);
  // An invalid manifest with exit 0 is not a php problem.
  const invalid = renderAudit({ ...base, exitCode: 0, stderr: '', stdout: 'F a.txt', detail: 'no END' }, en);
  assert.ok(!invalid.includes(en('audit.hint.php', { code: 0 })), invalid);
});

test('renderAudit: a failed cleanup is a bold red line with the path to remove by hand', () => {
  const res = { ...doneResult(), cleanup: 'failed' };
  const out = renderAudit(res, en, { color: true });
  assert.ok(out.includes(en('audit.cleanup.failed', { path: '/var/www/ihadrop-audit.php' })), out);
  assert.ok(out.includes('\u001b[1m'), 'bold');
  assert.ok(out.includes('\u001b[31m'), 'red');
});

test('renderAudit: aborted, exec unavailable and a failed script say so; server text escaped', () => {
  const base = { ref: { branch: 'main', oid: OID }, target, cleanup: 'not-needed' };
  assert.ok(renderAudit({ ...base, status: 'aborted', reason: 'user' }, en).includes(en('audit.aborted.user')));
  assert.ok(renderAudit({ ...base, status: 'aborted', reason: 'signal' }, en).includes(en('audit.aborted.signal')));
  const noExec = renderAudit({ ...base, status: 'failed', reason: 'exec-unavailable', detail: `nope${ESC}[2J` }, en);
  assert.ok(noExec.includes(en('audit.failed.exec-unavailable', { detail: 'nope\\x1b[2J' })), noExec);
  const script = renderAudit({
    ...base, status: 'failed', reason: 'script-failed', cleanup: 'ok', scriptPath: '/var/www/ihadrop-audit.php',
    stderr: `PHP Fatal${ESC}[31m\nsecond line`, detail: `bad${ESC}`,
  }, en);
  assert.ok(script.includes(en('audit.failed.script-failed')), script);
  assert.ok(script.includes('PHP Fatal\\x1b[31m') && script.includes('second line') && script.includes('bad\\x1b'), script);
  assert.ok(!noExec.includes(ESC) && !script.includes(ESC));
});

test('renderAudit: scripts left by earlier runs are listed in bold red', () => {
  const out = renderAudit({ ...doneResult(), staleAuditScripts: ['/var/www/example/ihadrop-audit.php'] }, en);
  assert.ok(out.includes(en('audit.stale', { count: 1 })), out);
  assert.ok(out.includes('/var/www/example/ihadrop-audit.php'), out);
});

test('renderAuditCleanup: for a thrown error, only a failed cleanup is a warning', () => {
  const failed = renderAuditCleanup({ scriptPath: `/var/www/x${ESC}.php`, cleanup: 'failed' }, en);
  assert.ok(failed.includes(en('audit.cleanup.failed', { path: '/var/www/x\\x1b.php' })), failed);
  assert.ok(renderAuditCleanup({ scriptPath: '/var/www/x.php', cleanup: 'ok' }, en).includes(en('audit.cleanup.ok', { path: '/var/www/x.php' })));
  assert.equal(renderAuditCleanup(undefined, en), '');
});

test('renderAudits: list newest first with env/id, ref and differing counts; empty list in pl', () => {
  const out = renderAudits([
    { env: 'stage', id: '2026-11-16_120000', ref: { branch: 'main', oid: OID }, counts: counts({ same: 3, older: 2 }) },
    { env: 'prod', id: `2026-11-15_120000`, ref: null, counts: null },
  ], en, { project: 'shop' });
  assert.ok(out.includes(en('audit.list.header')), out);
  assert.ok(out.includes('stage/2026-11-16_120000'), out);
  assert.ok(out.includes(OID.slice(0, 10)), out);
  assert.ok(out.includes(`${en('audit.category.older')}: 2`), out);
  assert.ok(out.includes('prod/2026-11-15_120000'), out);
  assert.ok(renderAudits([], pl, { project: 'shop' }).includes(pl('audit.list.empty', { project: 'shop' })));
});

test('renderCheck lists audit scripts left on the server and a corrupt pending record', () => {
  const out = renderCheck({
    items: [], staleAuditScripts: [`/var/www/ihadrop-audit${ESC}.php`], pendingInvalid: '/home/x/pending/1.json',
  }, en);
  assert.ok(out.includes(en('audit.stale', { count: 1 })), out);
  assert.ok(out.includes('/var/www/ihadrop-audit\\x1b.php'), out);
  assert.ok(out.includes(en('audit.pending-invalid', { file: '/home/x/pending/1.json' })), out);
});

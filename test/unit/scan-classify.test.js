import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyScan, isPhpPath, dataDirOf, isGeneratedDir } from '../../src/engine/scan-classify.js';

const NOW = new Date('2026-11-18T12:00:00Z');
const DAY = 86400;
const nowSec = Math.floor(NOW.getTime() / 1000);

function rec(path, over = {}) {
  return { path, size: 10, mtime: nowSec - 100 * DAY, hash: null, flags: [], ...over };
}
const flag = (name, line = null) => ({ name, line });

function run({ records, tree = new Map(), accepted = new Map(), sinceDays = 14 }) {
  return classifyScan({ records, tree, accepted, now: NOW, sinceDays });
}

test('tracked identical file with a pattern flag is not reported', () => {
  const r = run({
    records: [rec('classes/A.php', { hash: 'aaa', flags: [flag('eval-decode', 3)] })],
    tree: new Map([['classes/A.php', 'aaa']]),
  });
  assert.deepEqual(r.findings, []);
});

test('tree values in the treeBlobs shape are accepted', () => {
  const r = run({
    records: [rec('classes/A.php', { hash: 'aaa', flags: [flag('eval-decode', 3)] })],
    tree: new Map([['classes/A.php', { oid: 'aaa', mode: '100644' }]]),
  });
  assert.deepEqual(r.findings, []);
});

test('tracked file with a different hash and eval-decode is suspicious-pattern', () => {
  const r = run({
    records: [rec('classes/A.php', { hash: 'bbb', flags: [flag('eval-decode', 3)] })],
    tree: new Map([['classes/A.php', 'aaa']]),
  });
  assert.equal(r.findings.length, 1);
  assert.ok(r.findings[0].categories.includes('suspicious-pattern'));
  assert.deepEqual(r.findings[0].patterns, [{ name: 'eval-decode', line: 3 }]);
  assert.equal(r.findings[0].hash, 'bbb');
  assert.ok(r.findings[0].mtime instanceof Date);
});

test('untracked module php is php-outside-git', () => {
  const r = run({ records: [rec('modules/somemod/x.php', { hash: 'h' })] });
  assert.deepEqual(r.findings.map((f) => f.categories), [['php-outside-git']]);
});

test('php in a data dir is executable-in-data-dir and outranks php-outside-git', () => {
  const r = run({ records: [rec('modules/m/x.php'), rec('img/p/1/x.php')] });
  assert.equal(r.findings[0].path, 'img/p/1/x.php');
  assert.deepEqual(r.findings[0].categories, ['executable-in-data-dir']);
  assert.ok(r.findings[0].weight > r.findings[1].weight);
});

test('hidden php is hidden-php (dev tool configs excepted) and outranks php-outside-git', () => {
  const r = run({
    records: [
      rec('modules/m/x.php'),
      rec('modules/m/.cache.php'),
      rec('modules/m/.php-cs-fixer.dist.php'),
      rec('vendor/a/.phpstorm.meta.php'),
      rec('modules/m/.php_cs.dist'),
    ],
  });
  const by = Object.fromEntries(r.findings.map((f) => [f.path, f.categories]));
  assert.deepEqual(by['modules/m/.cache.php'], ['hidden-php', 'php-outside-git']);
  assert.deepEqual(by['modules/m/.php-cs-fixer.dist.php'], ['php-outside-git']);
  assert.deepEqual(by['vendor/a/.phpstorm.meta.php'], ['php-outside-git']);
  assert.equal(by['modules/m/.php_cs.dist'], undefined);
  assert.equal(r.findings[0].path, 'modules/m/.cache.php');
});

test('php outside git in a template directory is php-in-template-dir', () => {
  const r = run({
    records: [
      rec('adm/ajax-tab.php', { hash: 'a' }),
      rec('adm/themes/default/template/controllers/x/helpers/form/security.php'),
      rec('themes/shop/templates/catalog/x.php'),
      rec('modules/m/views/templates/hook/x.php'),
      rec('themes/shop/modules/blocknew/pl.php'),
      rec('themes/shop/templates/index.php', { flags: [flag('std-index')] }),
    ],
    tree: new Map([['adm/ajax-tab.php', 'a']]),
  });
  const by = Object.fromEntries(r.findings.map((f) => [f.path, f.categories]));
  assert.deepEqual(by['adm/themes/default/template/controllers/x/helpers/form/security.php'], ['php-in-template-dir', 'php-outside-git']);
  assert.deepEqual(by['themes/shop/templates/catalog/x.php'], ['php-in-template-dir', 'php-outside-git']);
  assert.deepEqual(by['modules/m/views/templates/hook/x.php'], ['php-in-template-dir', 'php-outside-git']);
  assert.deepEqual(by['themes/shop/modules/blocknew/pl.php'], ['php-outside-git']);
  assert.equal(by['themes/shop/templates/index.php'], undefined);
  assert.ok(r.findings[0].weight > 30);
});

test('double extension in a data dir is executable-in-data-dir', () => {
  const r = run({ records: [rec('img/a.php.jpg')] });
  assert.deepEqual(r.findings[0].categories, ['executable-in-data-dir']);
});

test('generated dir: no structural finding, patterns still count', () => {
  const quiet = run({ records: [rec('var/cache/prod/x.php')] });
  assert.deepEqual(quiet.findings, []);
  const loud = run({ records: [rec('var/cache/prod/x.php', { flags: [flag('eval-decode', 1)] })] });
  assert.deepEqual(loud.findings[0].categories, ['suspicious-pattern']);
});

test('standard index.php is not reported', () => {
  const r = run({ records: [rec('upload/index.php', { hash: 'h', flags: [flag('std-index')] })] });
  assert.deepEqual(r.findings, []);
});

test('htaccess-handler and user-ini flags are findings', () => {
  const r = run({
    records: [
      rec('img/.htaccess', { hash: 'h', flags: [flag('htaccess-handler', 2)] }),
      rec('.user.ini', { hash: 'h2', flags: [flag('user-ini', 1)] }),
    ],
  });
  assert.deepEqual(r.findings.map((f) => f.categories[0]), ['htaccess-handler', 'user-ini']);
});

test('php-in-image flag is a finding', () => {
  const r = run({ records: [rec('img/logo.png', { flags: [flag('php-in-image', 1)] })] });
  assert.deepEqual(r.findings[0].categories, ['php-in-image']);
});

test('untracked js is js-outside-git, tracked identical is not', () => {
  const r = run({
    records: [rec('js/loader.js', { hash: 'h' }), rec('js/ok.js', { hash: 'k' })],
    tree: new Map([['js/ok.js', 'k']]),
  });
  assert.deepEqual(r.findings.map((f) => [f.path, f.categories]), [['js/loader.js', ['js-outside-git']]]);
});

test('accepted with the same hash is counted, not reported', () => {
  const r = run({
    records: [rec('modules/m/x.php', { hash: 'h', flags: [flag('eval-decode', 1)] })],
    accepted: new Map([['modules/m/x.php', 'h']]),
  });
  assert.deepEqual(r.findings, []);
  assert.equal(r.counts.accepted, 1);
});

test('accepted with another hash is changed-since-accepted with top weight', () => {
  const r = run({
    records: [rec('modules/m/x.php', { hash: 'new' }), rec('img/y.php', { hash: 'h' })],
    accepted: new Map([['modules/m/x.php', 'old']]),
  });
  const f = r.findings.find((x) => x.path === 'modules/m/x.php');
  assert.ok(f.categories.includes('changed-since-accepted'));
  assert.equal(f.weight, r.findings.find((x) => x.path === 'img/y.php').weight);
  assert.equal(r.counts.accepted, 0);
});

test('accepted path missing from records is in acceptedMissing', () => {
  const r = run({ records: [], accepted: new Map([['gone.php', 'h']]) });
  assert.deepEqual(r.counts.acceptedMissing, ['gone.php']);
});

test('recent: 3-day-old untracked php yes, 20-day-old no, tracked identical no', () => {
  const r = run({
    records: [
      rec('a/new.php', { hash: 'n', mtime: nowSec - 3 * DAY }),
      rec('a/old.php', { hash: 'o', mtime: nowSec - 20 * DAY }),
      rec('a/same.php', { hash: 's', mtime: nowSec - 1 * DAY }),
    ],
    tree: new Map([['a/same.php', 's']]),
  });
  assert.deepEqual(r.recent.map((f) => f.path), ['a/new.php']);
});

test('case-insensitive php extension', () => {
  assert.equal(isPhpPath('img/X.PHP'), true);
  assert.equal(isPhpPath('x.Phtml'), true);
  assert.equal(isPhpPath('a.php.jpg'), true);
  assert.equal(isPhpPath('php.txt'), false);
  assert.equal(isPhpPath('.htaccess'), false);
  const r = run({ records: [rec('img/X.PHP')] });
  assert.deepEqual(r.findings[0].categories, ['executable-in-data-dir']);
});

test('tree from a subdirectory localRoot (already stripped by treeBlobs) maps correctly', () => {
  const r = run({
    records: [rec('modules/m/a.php', { hash: 'a' }), rec('modules/m/b.php', { hash: 'b' })],
    tree: new Map([['modules/m/a.php', { oid: 'a', mode: '100644' }]]),
  });
  assert.deepEqual(r.findings.map((f) => f.path), ['modules/m/b.php']);
});

test('admin dir is detected from the tree', () => {
  const tree = new Map([['adm123/ajax-tab.php', 'x']]);
  const r = run({ records: [rec('adm123/backups/x.php'), rec('other/backups/x.php')], tree });
  assert.deepEqual(r.findings.map((f) => [f.path, f.categories[0]]), [
    ['adm123/backups/x.php', 'executable-in-data-dir'],
    ['other/backups/x.php', 'php-outside-git'],
  ]);
});

test('dataDirOf and isGeneratedDir', () => {
  assert.equal(dataDirOf('img/p/x.php', null), 'img');
  assert.equal(dataDirOf('cache/smarty/compile/x.php', null), null);
  assert.equal(dataDirOf('cache/cachefs/x.php', null), null);
  assert.equal(dataDirOf('cache/other/x.php', null), 'cache');
  assert.equal(dataDirOf('var/cache/x.php', null), null);
  assert.equal(dataDirOf('var/logs/x.php', null), 'var');
  assert.equal(dataDirOf('modules/m/logs/x.php', null), 'modules/m/logs');
  assert.equal(dataDirOf('mails/en/x.php', null), 'mails');
  assert.equal(dataDirOf('adm/export/x.php', 'adm'), 'adm/export');
  assert.equal(dataDirOf('adm/export/x.php', null), null);
  assert.equal(dataDirOf('img', null), null);
  assert.equal(isGeneratedDir('themes/classic/cache/x.js'), true);
  assert.equal(isGeneratedDir('themes/classic/assets/cache/bottom-1.js'), true);
  assert.equal(isGeneratedDir('themes/classic/assets/cachex/x.js'), false);
  assert.equal(isGeneratedDir('var/cache/prod/x.php'), true);
  assert.equal(isGeneratedDir('var/cachey/x.php'), false);
  assert.equal(isGeneratedDir('modules/m/x.php'), false);
});

test('symlinks: under data dir or php-like are findings; others are not', () => {
  const r = run({
    records: [
      rec('img/l.jpg', { flags: [flag('link')] }),
      rec('modules/m/l.php', { flags: [flag('link')] }),
      rec('docs/l', { flags: [flag('link')] }),
    ],
  });
  assert.deepEqual(r.findings.map((f) => f.path).sort(), ['img/l.jpg', 'modules/m/l.php']);
  assert.ok(r.findings.every((f) => f.categories.includes('symlink')));
  assert.deepEqual(r.counts.links, ['docs/l']);
});

test('a symlink tracked as a symlink in git is never reported nor listed', () => {
  const r = run({
    records: [rec('img/l.jpg', { flags: [flag('link')] })],
    tree: new Map([['img/l.jpg', { oid: 'x', mode: '120000' }]]),
  });
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.counts.links, []);
});

test('tracked identical non-code file with a content flag (hash present) is not reported', () => {
  const r = run({
    records: [rec('themes/t/a.css', { hash: 'c', flags: [flag('eval-decode', 2)] })],
    tree: new Map([['themes/t/a.css', 'c']]),
  });
  assert.deepEqual(r.findings, []);
});

test('recent skips std-index files', () => {
  const r = run({ records: [rec('upload/index.php', { hash: 'h', mtime: nowSec - DAY, flags: [flag('std-index')] })] });
  assert.deepEqual(r.recent, []);
});

test('admin dir falls back to the scan record paths when the tree has none', () => {
  const r = run({ records: [rec('adm9/ajax-tab.php', { hash: 'a' }), rec('adm9/backups/x.php')] });
  assert.equal(r.findings.find((f) => f.path === 'adm9/backups/x.php').categories[0], 'executable-in-data-dir');
});

test('patterns hold content rules and unknown names, not php-in-image, htaccess-handler or user-ini', () => {
  const r = run({
    records: [rec('img/a.php', { flags: [flag('eval-decode', 1), flag('php-in-image', 1), flag('htaccess-handler', 2), flag('user-ini', 3), flag('future-rule', 4), flag('std-index')] })],
  });
  assert.deepEqual(r.findings[0].patterns, [{ name: 'eval-decode', line: 1 }, { name: 'future-rule', line: 4 }]);
});

test('not-checked states are listed in counts, not silent', () => {
  const r = run({
    records: [
      rec('a.txt', { flags: [flag('not-read-size')] }),
      rec('b.php', { size: null, mtime: null, hash: null, flags: [flag('not-read')] }),
      rec('c.php', { hash: 'h', flags: [flag('pattern-error')] }),
      rec('d.txt'),
    ],
    tree: new Map([['b.php', 'zzz'], ['c.php', 'h']]),
  });
  assert.equal(r.counts.files, 4);
  assert.equal(r.counts.notReadSize, 1);
  assert.deepEqual(r.counts.notReadSizePaths, ['a.txt']);
  assert.deepEqual(r.counts.notRead, ['b.php']);
  assert.deepEqual(r.counts.patternError, ['c.php']);
  assert.equal(r.counts.contentChecked, 1);
});

test('findings are sorted by weight then path', () => {
  const r = run({ records: [rec('z/b.php'), rec('z/a.php'), rec('img/z.php')] });
  assert.deepEqual(r.findings.map((f) => f.path), ['img/z.php', 'z/a.php', 'z/b.php']);
});

test('theme CCC cache (themes/*/assets/cache): untracked js is not a finding nor recent', () => {
  const r = run({ records: [rec('themes/t/assets/cache/bottom-1.js', { hash: 'h', mtime: nowSec - DAY })] });
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.recent, []);
});

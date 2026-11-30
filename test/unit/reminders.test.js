import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeReminders } from '../../src/engine/reminders.js';

const php = (ver) => Buffer.from(`<?php\nclass M extends Module {\n  function __construct() {\n    $this->version = "${ver}";\n  }\n}\n`);

function fakeGit(treePaths = []) {
  const calls = [];
  return {
    calls,
    async treeHasPath(commit, p) {
      calls.push([commit, p]);
      return treePaths.includes(p);
    },
  };
}

function write(p, before, target) {
  return {
    op: 'write',
    item: {
      path: p,
      loadBefore: before === null ? null : async () => (Buffer.isBuffer(before) ? before : Buffer.from(before)),
      loadTarget: async () => (Buffer.isBuffer(target) ? target : Buffer.from(target)),
    },
  };
}
const del = (p) => ({ op: 'delete', item: { path: p, loadBefore: async () => Buffer.from('x'), loadTarget: null } });

test('module-upgrade when version changes and upgrade dir exists at head', async () => {
  const git = fakeGit(['modules/foo/upgrade']);
  const r = await computeReminders({ git, head: 'H', localRoot: '.', applied: [write('modules/foo/foo.php', php('1.0'), php('1.1'))] });
  assert.deepEqual(r, [{ code: 'module-upgrade', module: 'foo' }]);
  assert.deepEqual(git.calls, [['H', 'modules/foo/upgrade']]);
});

test('no module-upgrade without upgrade dir, with same version, or for non-main files', async () => {
  const noDir = await computeReminders({ git: fakeGit(), head: 'H', localRoot: '.', applied: [write('modules/foo/foo.php', php('1.0'), php('1.1'))] });
  assert.deepEqual(noDir, []);
  const git = fakeGit(['modules/foo/upgrade', 'modules/bar/upgrade']);
  const same = await computeReminders({ git, head: 'H', localRoot: '.', applied: [write('modules/foo/foo.php', php('1.0'), php('1.0'))] });
  assert.deepEqual(same, []);
  const other = await computeReminders({ git, head: 'H', localRoot: '.', applied: [write('modules/bar/other.php', php('1.0'), php('2.0'))] });
  assert.deepEqual(other, []);
  const added = await computeReminders({ git, head: 'H', localRoot: '.', applied: [write('modules/bar/bar.php', null, php('2.0'))] });
  assert.deepEqual(added, []);
});

test('upgrade dir is looked up under localRoot in the repo', async () => {
  const git = fakeGit(['public_html/modules/foo/upgrade']);
  const r = await computeReminders({ git, head: 'H', localRoot: 'public_html', applied: [write('modules/foo/foo.php', php('1.0'), php('1.1'))] });
  assert.deepEqual(r, [{ code: 'module-upgrade', module: 'foo' }]);
});

test('clear-cache for templates, yaml, theme and config paths, written or deleted', async () => {
  const applied = [
    write('themes/a/x.css', 'a', 'b'),
    write('modules/foo/views/t.tpl', 'a', 'b'),
    write('src/view.twig', 'a', 'b'),
    del('app/config/parameters.yml'),
    write('config/defines.inc.php', 'a', 'b'),
    write('x/services.yaml', 'a', 'b'),
    write('classes/Foo.php', 'a', 'b'),
    write('myconfig/x.php', 'a', 'b'),
  ];
  const r = await computeReminders({ git: fakeGit(), head: 'H', localRoot: '.', applied });
  assert.deepEqual(r, [{
    code: 'clear-cache',
    paths: [
      'themes/a/x.css',
      'modules/foo/views/t.tpl',
      'src/view.twig',
      'app/config/parameters.yml',
      'config/defines.inc.php',
      'x/services.yaml',
    ],
  }]);
});

test('chmod-exec for written files that lack the executable bit on the server', async () => {
  const w = (p, server) => ({ op: 'write', item: { ...write(p, null, 'x').item, execBit: true, target: 'a'.repeat(40), server } });
  const applied = [w('bin/new.sh', null), w('bin/kept.sh', { mode: 0o644 }), w('bin/ok.sh', { mode: 0o755 }), write('plain.txt', null, 'x')];
  assert.deepEqual(await computeReminders({ git: fakeGit(), head: 'H', localRoot: '.', applied }), [
    { code: 'chmod-exec', paths: ['bin/new.sh', 'bin/kept.sh'] },
  ]);
});

test('nothing applied, no reminders', async () => {
  assert.deepEqual(await computeReminders({ git: fakeGit(), head: 'H', localRoot: '.', applied: [] }), []);
});

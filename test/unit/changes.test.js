import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { makeRepo } from '../helpers/repo.js';
import { buildChanges, lacksExecBit } from '../../src/engine/changes.js';

test('execBit marks files that became executable in the range', async () => {
  const repo = await makeRepo();
  try {
    await writeFile(path.join(repo.dir, 'was-exec.sh'), 'v1\n');
    await chmod(path.join(repo.dir, 'was-exec.sh'), 0o755);
    const base = await repo.commit({ 'plain.php': 'v1\n', 'becomes.sh': 'v1\n' }, 'base');
    await writeFile(path.join(repo.dir, 'new.sh'), '#!/bin/sh\n');
    await chmod(path.join(repo.dir, 'new.sh'), 0o755);
    await writeFile(path.join(repo.dir, 'becomes.sh'), 'v2\n');
    await chmod(path.join(repo.dir, 'becomes.sh'), 0o755);
    const head = await repo.commit({ 'plain.php': 'v2\n', 'was-exec.sh': 'v2\n', 'new.txt': 'n\n' }, 'head');
    const { changes } = await buildChanges({ git: repo.git, base, head });
    const flags = Object.fromEntries(changes.map((c) => [c.path, c.execBit === true]));
    assert.deepEqual(flags, {
      'becomes.sh': true, 'new.sh': true, 'new.txt': false, 'plain.php': false, 'was-exec.sh': false,
    });
  } finally {
    await repo.cleanup();
  }
});

test('LFS detection reads only small blobs, sizes come from one call', async () => {
  const repo = await makeRepo();
  try {
    const pointer = 'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 5\n';
    const base = await repo.commit({ 'keep.txt': 'k\n' }, 'base');
    const head = await repo.commit({ 'big.bin': 'x'.repeat(5000), 'small.txt': 's\n', 'ptr.bin': pointer }, 'head');
    const read = [];
    let sizeCalls = 0;
    const git = {
      ...repo.git,
      catBlob: (oid) => {
        read.push(oid);
        return repo.git.catBlob(oid);
      },
      blobSizes: (oids) => {
        sizeCalls += 1;
        return repo.git.blobSizes(oids);
      },
    };
    const { changes, skipped } = await buildChanges({ git, base, head });
    assert.deepEqual(skipped, [{ path: 'ptr.bin', reason: 'lfs' }]);
    const big = changes.find((c) => c.path === 'big.bin');
    assert.equal(sizeCalls, 1);
    assert.equal(read.length, 2);
    assert.ok(!read.includes(big.target));
    assert.deepEqual([...(await repo.git.blobSizes([big.target, 'f'.repeat(40)]))], [[big.target, 5000]]);
  } finally {
    await repo.cleanup();
  }
});

test('built-in exclusions: git plumbing and CI files never reach the webroot', async () => {
  const repo = await makeRepo();
  try {
    const base = await repo.commit({ 'keep.txt': 'k\n' }, 'base');
    const head = await repo.commit({
      '.gitignore': 'x\n', 'modules/m/.gitignore': 'x\n', '.gitattributes': 'x\n', '.gitlab-ci.yml': 'x\n',
      '.github/workflows/ci.yml': 'x\n', '.gitlab/issue.md': 'x\n',
      'modules/m/.gitlab-ci.yml': 'x\n', 'var/.gitkeep': '', '.htaccess': 'x\n',
    }, 'head');
    const { changes, excluded } = await buildChanges({ git: repo.git, base, head });
    assert.deepEqual(changes.map((c) => c.path).sort(), ['.htaccess', 'modules/m/.gitlab-ci.yml', 'var/.gitkeep']);
    assert.deepEqual([...excluded].sort(), [
      '.gitattributes', '.github/workflows/ci.yml', '.gitignore', '.gitlab-ci.yml', '.gitlab/issue.md', 'modules/m/.gitignore',
    ]);
  } finally {
    await repo.cleanup();
  }
});

test('lacksExecBit: only a marked write whose server file has no executable bit', () => {
  const item = (extra) => ({ execBit: true, target: 'a'.repeat(40), server: null, ...extra });
  assert.equal(lacksExecBit(item()), true); // new file: server default mode
  assert.equal(lacksExecBit(item({ server: { mode: 0o644 } })), true); // existing mode is kept
  assert.equal(lacksExecBit(item({ server: { mode: 0o755 } })), false);
  assert.equal(lacksExecBit(item({ execBit: undefined })), false);
  assert.equal(lacksExecBit(item({ target: null })), false);
});

const body = (n) => `line one\nline two\nline three\nline four\nline five\nline six ${n}\n`;

test('add/modify/delete produce before/target oids and loaders', async () => {
  const repo = await makeRepo();
  try {
    const base = await repo.commit({ 'keep.txt': 'keep\n', 'mod.txt': 'v1\n', 'del.txt': 'gone\n' }, 'base');
    const head = await repo.commit({ 'mod.txt': 'v2\n', 'del.txt': null, 'new.txt': 'fresh\n' }, 'head');
    const { changes, outside, excluded, skipped } = await buildChanges({ git: repo.git, base, head, localRoot: '.', exclude: [] });
    const byPath = Object.fromEntries(changes.map((c) => [c.path, c]));
    assert.deepEqual(Object.keys(byPath).sort(), ['del.txt', 'mod.txt', 'new.txt']);
    assert.equal(byPath['new.txt'].before, null);
    assert.equal(byPath['new.txt'].loadBefore, null);
    assert.equal((await byPath['new.txt'].loadTarget()).toString(), 'fresh\n');
    assert.equal(byPath['del.txt'].target, null);
    assert.equal(byPath['del.txt'].loadTarget, null);
    assert.equal((await byPath['del.txt'].loadBefore()).toString(), 'gone\n');
    assert.equal((await byPath['mod.txt'].loadBefore()).toString(), 'v1\n');
    assert.equal((await byPath['mod.txt'].loadTarget()).toString(), 'v2\n');
    assert.equal(byPath['mod.txt'].repoPath, 'mod.txt');
    assert.deepEqual([outside, excluded, skipped], [[], [], []]);
  } finally {
    await repo.cleanup();
  }
});

test('rename becomes delete + add', async () => {
  const repo = await makeRepo();
  try {
    const base = await repo.commit({ 'a.txt': body(1) }, 'base');
    const head = await repo.commit({ 'a.txt': null, 'b.txt': body(1) }, 'rename');
    const { changes } = await buildChanges({ git: repo.git, base, head, localRoot: '.', exclude: [] });
    const a = changes.find((c) => c.path === 'a.txt');
    const b = changes.find((c) => c.path === 'b.txt');
    assert.equal(changes.length, 2);
    assert.ok(a.before && a.target === null);
    assert.ok(b.target && b.before === null);
  } finally {
    await repo.cleanup();
  }
});

test('rename into excluded path yields delete only and lists new path as excluded', async () => {
  const repo = await makeRepo();
  try {
    const base = await repo.commit({ 'a.txt': body(1) }, 'base');
    const head = await repo.commit({ 'a.txt': null, 'tmp/b.txt': body(1) }, 'rename');
    const { changes, excluded } = await buildChanges({ git: repo.git, base, head, localRoot: '.', exclude: ['tmp'] });
    assert.deepEqual(changes.map((c) => [c.path, c.target]), [['a.txt', null]]);
    assert.deepEqual(excluded, ['tmp/b.txt']);
  } finally {
    await repo.cleanup();
  }
});

test('rename a->b plus new a merges into modification of a', async () => {
  const repo = await makeRepo();
  try {
    const base = await repo.commit({ 'a.txt': body(1) }, 'base');
    const head = await repo.commit({ 'b.txt': body(1), 'a.txt': 'brand new a\n' }, 'rename and recreate');
    const { changes } = await buildChanges({ git: repo.git, base, head, localRoot: '.', exclude: [] });
    assert.equal(changes.length, 2);
    const a = changes.find((c) => c.path === 'a.txt');
    assert.ok(a.before && a.target && a.before !== a.target);
    assert.equal((await a.loadBefore()).toString(), body(1));
    assert.equal((await a.loadTarget()).toString(), 'brand new a\n');
    assert.ok(changes.find((c) => c.path === 'b.txt'));
  } finally {
    await repo.cleanup();
  }
});

test('files outside localRoot are listed in outside; paths are relative to localRoot', async () => {
  const repo = await makeRepo();
  try {
    const base = await repo.commit({ 'public_html/a.php': '1\n', 'README.md': 'r\n' }, 'base');
    const head = await repo.commit({ 'public_html/a.php': '2\n', 'README.md': 'r2\n', 'public_htmlx/z.php': 'z\n' }, 'head');
    const { changes, outside } = await buildChanges({ git: repo.git, base, head, localRoot: 'public_html', exclude: [] });
    assert.deepEqual(changes.map((c) => [c.path, c.repoPath]), [['a.php', 'public_html/a.php']]);
    assert.deepEqual(outside.sort(), ['README.md', 'public_htmlx/z.php']);
  } finally {
    await repo.cleanup();
  }
});

test('excluded paths are listed in excluded and not in changes', async () => {
  const repo = await makeRepo();
  try {
    const base = await repo.commit({ 'a.txt': '1\n' }, 'base');
    const head = await repo.commit({ 'a.txt': '2\n', 'var/cache/x.txt': 'x\n', 'CLAUDE.md': 'c\n' }, 'head');
    const { changes, excluded } = await buildChanges({ git: repo.git, base, head, localRoot: '.', exclude: ['var/cache', 'CLAUDE*.md'] });
    assert.deepEqual(changes.map((c) => c.path), ['a.txt']);
    assert.deepEqual(excluded.sort(), ['CLAUDE.md', 'var/cache/x.txt']);
  } finally {
    await repo.cleanup();
  }
});

test('symlink, submodule, LFS pointer and mode-only change are skipped with reason', async () => {
  const repo = await makeRepo();
  try {
    const base = await repo.commit({ 'exec.sh': '#!/bin/sh\n', 'ok.txt': '1\n' }, 'base');
    await symlink('ok.txt', path.join(repo.dir, 'link'));
    const lfs = 'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12\n';
    await repo.commit({ 'big.bin': lfs, 'ok.txt': '2\n' }, 'files');
    await repo.git.run(['update-index', '--chmod=+x', 'exec.sh']);
    const sub = (await repo.git.run(['rev-parse', 'HEAD'])).trim();
    await repo.git.run(['update-index', '--add', '--cacheinfo', `160000,${sub},vendor/lib`]);
    await repo.git.run(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'more']);
    const head = (await repo.git.run(['rev-parse', 'HEAD'])).trim();

    const { changes, skipped } = await buildChanges({ git: repo.git, base, head, localRoot: '.', exclude: [] });
    assert.deepEqual(changes.map((c) => c.path), ['ok.txt']);
    const reasons = Object.fromEntries(skipped.map((s) => [s.path, s.reason]));
    assert.deepEqual(reasons, {
      link: 'symlink',
      'vendor/lib': 'submodule',
      'big.bin': 'lfs',
      'exec.sh': 'mode-only',
    });
    assert.equal(skipped.length, 4);
  } finally {
    await repo.cleanup();
  }
});

test('skipped entries outside localRoot or excluded are not reported as skipped', async () => {
  const repo = await makeRepo();
  try {
    const base = await repo.commit({ 'x.txt': '1\n' }, 'base');
    await symlink('x.txt', path.join(repo.dir, 'other-link'));
    await symlink('x.txt', path.join(repo.dir, 'pub-link'));
    const head = await repo.commit({}, 'links');
    const { skipped, outside, excluded, changes } = await buildChanges({
      git: repo.git, base, head, localRoot: '.', exclude: ['pub-link'],
    });
    assert.deepEqual(skipped, [{ path: 'other-link', reason: 'symlink' }]);
    assert.deepEqual(excluded, ['pub-link']);
    assert.deepEqual([changes, outside], [[], []]);
  } finally {
    await repo.cleanup();
  }
});

test('type change file -> symlink is skipped as symlink', async () => {
  const repo = await makeRepo();
  try {
    const base = await repo.commit({ 'a.txt': '1\n', 't.txt': 't\n' }, 'base');
    await repo.commit({ 't.txt': null }, 'rm');
    await symlink('a.txt', path.join(repo.dir, 't.txt'));
    const head = await repo.commit({}, 'link');
    const { changes, skipped } = await buildChanges({ git: repo.git, base, head, localRoot: '.', exclude: [] });
    assert.deepEqual(changes, []);
    assert.deepEqual(skipped, [{ path: 't.txt', reason: 'symlink' }]);
  } finally {
    await repo.cleanup();
  }
});

test('a path that is not valid UTF-8 is skipped with reason non-utf8-path', async () => {
  const repo = await makeRepo();
  try {
    const base = await repo.commit({ 'a.txt': '1\n' }, 'base');
    const head = await repo.commitRawPath(Buffer.from([0x62, 0xff, 0x2e, 0x74]), 'bad\n', 'bad name');
    const { changes, skipped } = await buildChanges({ git: repo.git, base, head, localRoot: '.', exclude: [] });
    assert.deepEqual(changes, []);
    assert.deepEqual(skipped, [{ path: 'b�.t', reason: 'non-utf8-path' }]);
  } finally {
    await repo.cleanup();
  }
});

test('N1: a crafted ".." tree entry is skipped as unsafe-path, added or deleted', async () => {
  const repo = await makeRepo();
  try {
    const c1 = await repo.commit({ 'a.txt': 'a1\n' }, 'base');
    const evil = await repo.commitCraftedTree({ '..': { 'x.php': 'evil\n' }, 'a.txt': 'a1\n' }, 'evil', c1);
    const added = await buildChanges({ git: repo.git, base: c1, head: evil, localRoot: '.', exclude: [] });
    assert.deepEqual(added.changes, []);
    assert.deepEqual(added.skipped, [{ path: '../x.php', reason: 'unsafe-path' }]);

    const clean = await repo.commitCraftedTree({ 'a.txt': 'a2\n' }, 'clean', evil);
    const deleted = await buildChanges({ git: repo.git, base: evil, head: clean, localRoot: '.', exclude: [] });
    assert.deepEqual(deleted.changes.map((c) => c.path), ['a.txt']);
    assert.deepEqual(deleted.skipped, [{ path: '../x.php', reason: 'unsafe-path' }]);

    // with a localRoot the repo-relative path is checked too
    const sub = await repo.commitCraftedTree({ public: { '..': { 'y.php': 'evil\n' } }, 'a.txt': 'a2\n' }, 'sub', clean);
    const inRoot = await buildChanges({ git: repo.git, base: clean, head: sub, localRoot: 'public', exclude: [] });
    assert.deepEqual(inRoot.changes, []);
    assert.deepEqual(inRoot.skipped, [{ path: 'public/../y.php', reason: 'unsafe-path' }]);
  } finally {
    await repo.cleanup();
  }
});

test('N2: names with ":" or "\\" are skipped as unsafe-path, new or existing', async () => {
  const repo = await makeRepo();
  try {
    const c1 = await repo.commit({ 'a.txt': 'a1\n', 'old\\name.php': 'o1\n' }, 'base');
    const c2 = await repo.commit({ 'a.txt': 'a2\n', 'img/c:1.txt': 'n\n', 'old\\name.php': 'o2\n' }, 'feature');
    const { changes, skipped } = await buildChanges({ git: repo.git, base: c1, head: c2, localRoot: '.', exclude: [] });
    assert.deepEqual(changes.map((c) => c.path), ['a.txt']);
    assert.deepEqual(skipped.sort((x, y) => x.path.localeCompare(y.path)), [
      { path: 'img/c:1.txt', reason: 'unsafe-path' },
      { path: 'old\\name.php', reason: 'unsafe-path' },
    ]);
  } finally {
    await repo.cleanup();
  }
});

test('minor 7: a rename with one non-UTF-8 side reports both sides, each with its own reason', async () => {
  const repo = await makeRepo();
  try {
    await repo.commit({ 'a.txt': '1\n' }, 'base');
    const base = await repo.commitRawPath(Buffer.from([0x62, 0xff, 0x2e, 0x74]), body(7), 'bad name');
    // the raw-named file exists only in the index: `add -A` stages its removal, git sees a rename
    const head = await repo.commit({ 'good.txt': body(7) }, 'rename');
    const raw = await repo.git.diffRaw(base, head);
    assert.equal(raw.length, 1);
    assert.equal(raw[0].status, 'R');
    assert.equal(raw[0].oldPathNonUtf8, true);
    assert.equal(raw[0].pathNonUtf8, undefined);
    const { changes, skipped } = await buildChanges({ git: repo.git, base, head, localRoot: '.', exclude: [] });
    assert.deepEqual(changes, []);
    assert.deepEqual(skipped, [
      { path: 'b�.t', reason: 'non-utf8-path' },
      { path: 'good.txt', reason: 'non-utf8-rename' },
    ]);
  } finally {
    await repo.cleanup();
  }
});

test('.ihadrop.json is always excluded and listed as excluded', async () => {
  const repo = await makeRepo();
  try {
    const base = await repo.commit({ 'a.txt': '1\n' }, 'base');
    const head = await repo.commit({ '.ihadrop.json': '{}\n', 'a.txt': '2\n' }, 'config');
    const { changes, excluded } = await buildChanges({ git: repo.git, base, head, localRoot: '.', exclude: [] });
    assert.deepEqual(changes.map((c) => c.path), ['a.txt']);
    assert.deepEqual(excluded, ['.ihadrop.json']);
  } finally {
    await repo.cleanup();
  }
});

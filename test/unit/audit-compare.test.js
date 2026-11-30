import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { compareManifest } from '../../src/engine/audit-compare.js';
import { gitBlobId } from '../../src/hash.js';
import { makeRepo } from '../helpers/repo.js';

async function withRepo(fn) {
  const repo = await makeRepo();
  try {
    await fn(repo);
  } finally {
    await repo.cleanup();
  }
}

/** A parseManifest-shaped file record for the given content. */
function F(path, content) {
  const buf = Buffer.from(content);
  const norm = Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
  return { path, type: 'file', raw: gitBlobId(buf, 'sha1'), norm: gitBlobId(norm, 'sha1'), size: buf.length };
}

function manifest(files) {
  return { files, end: { count: files.length } };
}

function compare(repo, files, options = {}) {
  return compareManifest({
    git: repo.git,
    ref: 'HEAD',
    localRoot: '.',
    exclude: [],
    auditExclude: [],
    algo: 'sha1',
    manifest: manifest(files),
    ...options,
  });
}

const byPath = (report) => Object.fromEntries(report.files.map((f) => [f.path, f]));

test('compareManifest puts every file in its category, sorted, with counts', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'old.php': 'v1\n' }, 'old version');
    await repo.commit({
      '.gitignore': 'cache/\n',
      'same.php': 'same\n',
      'eol.php': 'a\nb\n',
      'old.php': 'v2\n',
      'foreign.php': 'ours\n',
      'missing.php': 'gone from server\n',
      'img/a.png': 'png',
    }, 'head');
    const report = await compare(repo, [
      F('same.php', 'same\n'),
      F('eol.php', 'a\r\nb\r\n'),
      F('old.php', 'v1\n'),
      F('foreign.php', 'theirs\n'),
      F('cache/x.tmp', 'tmp'),
      F('extra.php', 'extra'),
      { path: 'link', type: 'link' },
      { path: 'secret.php', type: 'error', detail: 'permission denied' },
      F('.ihadrop.json', '{}'),
      F('img/a.png', 'png'),
    ], { auditExclude: ['/img'] });

    assert.deepEqual(report.files.map((f) => [f.category, f.path]), [
      ['same', 'same.php'],
      ['eol-only', 'eol.php'],
      ['older', 'old.php'],
      ['foreign-change', 'foreign.php'],
      ['missing', 'missing.php'],
      ['ignored', 'cache/x.tmp'],
      ['server-only', 'extra.php'],
      ['link', 'link'],
      ['unreadable', 'secret.php'],
    ]);
    assert.deepEqual(report.counts, {
      same: 1,
      'eol-only': 1,
      older: 1,
      'off-branch': 0,
      'foreign-change': 1,
      missing: 1,
      ignored: 1,
      'server-only': 1,
      link: 1,
      unreadable: 1,
      // .gitignore (repo only), .ihadrop.json (server only), img/a.png (both)
      excluded: 3,
    });
    const by = byPath(report);
    assert.equal(by['secret.php'].detail, 'permission denied');
    assert.equal(by['same.php'].server.size, 5);
    assert.match(by['same.php'].repo.oid, /^[0-9a-f]{40}$/);
    assert.equal(by['missing.php'].server, undefined);
    assert.equal(by['extra.php'].repo, undefined);
    assert.equal(by['old.php'].origin.subject, 'old version');
  }));

test('CRLF in the repo and LF on the server is eol-only', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'w.php': 'a\r\nb\r\n' }, 'crlf');
    const report = await compare(repo, [F('w.php', 'a\nb\n')]);
    assert.equal(report.files[0].category, 'eol-only');
  }));

test('a version only on an unmerged branch is off-branch with its branches and the last change on the ref', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.php': 'base\n' }, 'base');
    await repo.git.run(['checkout', '--quiet', '-b', 'side']);
    const side = await repo.commit({ 'a.php': 'side\n' }, 'on side');
    await repo.git.run(['branch', 'side-copy']);
    await repo.git.run(['checkout', '--quiet', 'main']);
    const main = await repo.commit({ 'a.php': 'main\n' }, 'on main');
    await repo.commit({ 'b.php': 'other\n' }, 'other file');
    const date = (await repo.git.run(['log', '-1', '--format=%cs', side])).trim();
    const refDate = (await repo.git.run(['log', '-1', '--format=%cs', main])).trim();

    const report = await compare(repo, [F('a.php', 'side\n')]);
    assert.equal(report.files[0].category, 'off-branch');
    assert.deepEqual(report.files[0].origin, {
      commit: side, date, subject: 'on side', onBranch: false, branches: ['side', 'side-copy'], refDate,
    });
    assert.equal(report.counts['off-branch'], 1);
    assert.equal(report.counts.older, 0);
  }));

test('an old version of the audited branch is older with onBranch true', () =>
  withRepo(async (repo) => {
    const first = await repo.commit({ 'a.php': 'one\n' }, 'first');
    await repo.commit({ 'a.php': 'two\n' }, 'second');
    const report = await compare(repo, [F('a.php', 'one\n')]);
    assert.equal(report.files[0].category, 'older');
    assert.equal(report.files[0].origin.commit, first);
    assert.equal(report.files[0].origin.onBranch, true);
  }));

test('a version only in refs/stash is not looked up: foreign-change', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.php': 'base\n' }, 'base');
    await writeFile(path.join(repo.dir, 'a.php'), 'stashed\n');
    await repo.git.run(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'stash', 'push', '--quiet']);
    assert.notEqual((await repo.git.run(['stash', 'list'])).trim(), '');
    const report = await compare(repo, [F('a.php', 'stashed\n')]);
    assert.equal(report.files[0].category, 'foreign-change');
  }));

test('repo files under a server directory that is a symlink or unreadable are not missing', () =>
  withRepo(async (repo) => {
    await repo.commit({
      'index.php': 'idx\n',
      'img/a.png': 'png',
      'img/sub/b.png': 'png2',
      'modules/x/x.php': 'x\n',
      'gone.php': 'gone\n',
    }, 'base');
    const report = await compare(repo, [
      F('index.php', 'idx\n'),
      { path: 'img', type: 'link' },
      { path: 'modules/x', type: 'error', detail: 'cannot read directory' },
    ]);
    assert.deepEqual(report.files.map((f) => [f.category, f.path, f.under]), [
      ['same', 'index.php', undefined],
      ['missing', 'gone.php', undefined],
      ['link', 'img', undefined],
      ['link', 'img/a.png', 'img'],
      ['link', 'img/sub/b.png', 'img'],
      ['unreadable', 'modules/x', undefined],
      ['unreadable', 'modules/x/x.php', 'modules/x'],
    ]);
    assert.equal(report.counts.missing, 1);
    assert.equal(report.counts.link, 3);
    assert.equal(report.counts.unreadable, 2);
  }));

test('a CRLF copy of an old version is older', () =>
  withRepo(async (repo) => {
    const first = await repo.commit({ 'a.php': 'one\n' }, 'first');
    await repo.commit({ 'a.php': 'two\n' }, 'second');
    const report = await compare(repo, [F('a.php', 'one\r\n')]);
    assert.equal(report.files[0].category, 'older');
    assert.equal(report.files[0].origin.commit, first);
  }));

test('localRoot maps server paths to the repo subdirectory', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'public/old.php': 'v1\n', 'top.php': 'outside\n' }, 'first');
    await repo.commit({ 'public/index.php': 'idx\n', 'public/old.php': 'v2\n', 'public/gone.php': 'g\n', '.gitignore': '/public/var/\n' }, 'second');
    const report = await compare(repo, [
      F('index.php', 'idx\n'),
      F('old.php', 'v1\n'),
      F('var/log.txt', 'log'),
      F('top.php', 'outside\n'),
    ], { localRoot: 'public' });
    assert.deepEqual(report.files.map((f) => [f.category, f.path]), [
      ['same', 'index.php'],
      ['older', 'old.php'],
      ['missing', 'gone.php'],
      ['ignored', 'var/log.txt'],
      ['server-only', 'top.php'],
    ]);
  }));

test('an unsafe server path is server-only and never reaches git', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.php': 'a\n' }, 'base');
    const asked = [];
    const git = {
      ...repo.git,
      ignoredPaths: async (paths) => {
        asked.push(...paths);
        return new Set(paths);
      },
    };
    const report = await compare(repo, [F('a.php', 'a\n'), F('../x', 'x')], { git });
    assert.deepEqual(report.files.map((f) => [f.category, f.path]), [
      ['same', 'a.php'],
      ['server-only', '../x'],
    ]);
    assert.ok(!asked.includes('../x'));
  }));

test('a non-UTF-8 server path (U+FFFD) is server-only', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.php': 'a\n' }, 'base');
    const report = await compare(repo, [F('a.php', 'a\n'), F('caf�.php', 'x')]);
    assert.deepEqual(report.files.map((f) => [f.category, f.path]), [
      ['same', 'a.php'],
      ['server-only', 'caf�.php'],
    ]);
  }));

test('symlinks and submodules only in the repo are not missing', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'index.php': 'idx\n' }, 'base');
    const link = (await repo.git.run(['hash-object', '-w', '--stdin'], { input: Buffer.from('index.php') })).trim();
    const head = (await repo.git.run(['rev-parse', 'HEAD'])).trim();
    await repo.git.run(['update-index', '--add', '--cacheinfo', `120000,${link},alias.php`]);
    await repo.git.run(['update-index', '--add', '--cacheinfo', `160000,${head},vendor/sub`]);
    await repo.git.run(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '--quiet', '-m', 'link']);
    const report = await compare(repo, [F('index.php', 'idx\n')]);
    assert.deepEqual(report.files.map((f) => [f.category, f.path]), [['same', 'index.php']]);
  }));

test('history lookups and blob reads run at most 8 at a time', () =>
  withRepo(async (repo) => {
    const files = {};
    for (let i = 0; i < 30; i++) files[`f${i}.php`] = `repo ${i}\n`;
    await repo.commit(files, 'base');
    let active = 0;
    let peak = 0;
    const track = (fn) => async (...args) => {
      active += 1;
      peak = Math.max(peak, active);
      try {
        await new Promise((r) => setTimeout(r, 2));
        return await fn(...args);
      } finally {
        active -= 1;
      }
    };
    const git = { ...repo.git, pathHistory: track(repo.git.pathHistory), catBlob: track(repo.git.catBlob) };
    const report = await compare(repo, Object.keys(files).map((p) => F(p, 'server\n')), { git });
    assert.equal(report.counts['foreign-change'], 30);
    assert.ok(peak <= 8, `peak ${peak}`);
    assert.ok(peak > 1);
  }));

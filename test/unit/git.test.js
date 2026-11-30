import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { IhadropError } from '../../src/errors.js';
import { createGit } from '../../src/git.js';
import { makeRepo } from '../helpers/repo.js';

async function withRepo(fn, options) {
  const repo = await makeRepo(options);
  try {
    await fn(repo);
  } finally {
    await repo.cleanup();
  }
}

test('diffRaw reports A/M/D with full oids and null for missing side', () =>
  withRepo(async (repo) => {
    const base = await repo.commit({ 'm.php': 'one\n', 'd.php': 'gone\n' }, 'base');
    const head = await repo.commit({ 'm.php': 'two\n', 'd.php': null, 'a.php': 'new\n' }, 'head');
    const entries = await repo.git.diffRaw(base, head);
    const by = Object.fromEntries(entries.map((e) => [e.path, e]));
    assert.equal(entries.length, 3);
    assert.equal(by['a.php'].status, 'A');
    assert.equal(by['a.php'].oldOid, null);
    assert.match(by['a.php'].newOid, /^[0-9a-f]{40}$/);
    assert.equal(by['d.php'].status, 'D');
    assert.equal(by['d.php'].newOid, null);
    assert.match(by['d.php'].oldOid, /^[0-9a-f]{40}$/);
    assert.equal(by['m.php'].status, 'M');
    assert.equal(by['m.php'].oldMode, '100644');
    assert.equal(by['m.php'].newMode, '100644');
    assert.notEqual(by['m.php'].oldOid, by['m.php'].newOid);
  }));

test('treeBlobs lists blobs relative to localRoot, with modes', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'top.php': 'top\n', 'public/index.php': 'idx\n', 'public/css/a.css': 'a\n' }, 'base');
    const link = (await repo.git.run(['hash-object', '-w', '--stdin'], { input: Buffer.from('index.php') })).trim();
    await repo.git.run(['update-index', '--add', '--cacheinfo', `120000,${link},public/link`]);
    await repo.git.run(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '--quiet', '-m', 'link']);

    const all = await repo.git.treeBlobs('HEAD', '.');
    assert.deepEqual([...all.keys()].sort(), ['public/css/a.css', 'public/index.php', 'public/link', 'top.php']);
    assert.equal(all.get('public/link').mode, '120000');
    assert.equal(all.get('top.php').mode, '100644');
    assert.match(all.get('top.php').oid, /^[0-9a-f]{40}$/);

    const pub = await repo.git.treeBlobs('HEAD', 'public');
    assert.deepEqual([...pub.keys()].sort(), ['css/a.css', 'index.php', 'link']);
    assert.equal(pub.get('link').mode, '120000');
  }));

test('pathHistory returns every version across branches, newest first', () =>
  withRepo(async (repo) => {
    const c1 = await repo.commit({ 'a.txt': 'one\n' }, 'first');
    await repo.git.run(['checkout', '--quiet', '-b', 'side']);
    const c2 = await repo.commit({ 'a.txt': 'two\n' }, 'on side');
    await repo.git.run(['checkout', '--quiet', 'main']);
    const c3 = await repo.commit({ 'a.txt': 'three\n', 'b.txt': 'x\n' }, 'on main');
    const hist = await repo.git.pathHistory('a.txt');
    assert.equal(hist.length, 3);
    assert.deepEqual(hist.map((h) => h.commit).sort(), [c1, c2, c3].sort());
    assert.equal(hist[hist.length - 1].commit, c1);
    const oidOf = async (text) => (await repo.git.run(['hash-object', '--stdin'], { input: Buffer.from(text) })).trim();
    const by = Object.fromEntries(hist.map((h) => [h.commit, h]));
    assert.equal(by[c1].oid, await oidOf('one\n'));
    assert.equal(by[c2].oid, await oidOf('two\n'));
    assert.equal(by[c3].oid, await oidOf('three\n'));
    assert.equal(by[c2].subject, 'on side');
    assert.match(by[c1].date, /^\d{4}-\d{2}-\d{2}$/);
    assert.deepEqual(await repo.git.pathHistory('nope.txt'), []);
  }));

test('pathHistory keeps the version a merge discarded, and lists each blob once', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.txt': 'one\n' }, 'first');
    await repo.git.run(['checkout', '--quiet', '-b', 'side']);
    const side = await repo.commit({ 'a.txt': 'two\n' }, 'on side');
    await repo.git.run(['checkout', '--quiet', 'main']);
    const main3 = await repo.commit({ 'a.txt': 'three\n' }, 'on main');
    await repo.git.run(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'merge', '--quiet', '-X', 'theirs', '-m', 'merge', 'side']);
    const merge = (await repo.git.run(['rev-parse', 'HEAD'])).trim();
    await repo.commit({ 'b.txt': 'unrelated\n' }, 'later');
    const hist = await repo.git.pathHistory('a.txt');
    const oidOf = async (text) => (await repo.git.run(['hash-object', '--stdin'], { input: Buffer.from(text) })).trim();
    const oids = hist.map((h) => h.oid);
    assert.equal(new Set(oids).size, oids.length, 'no duplicate blobs');
    for (const t of ['one\n', 'two\n', 'three\n']) assert.ok(oids.includes(await oidOf(t)), t);
    const [two, three] = [await oidOf('two\n'), await oidOf('three\n')];
    assert.equal(hist.find((h) => h.oid === three).commit, main3);
    // The merge brings "two" too (diff against its main parent), but the version
    // is named after the commit that made it, not after the merge.
    assert.equal(hist.find((h) => h.oid === two).commit, side);
    assert.notEqual(side, merge);
  }));

test('pathHistory names a version after the oldest plain commit that has it', () =>
  withRepo(async (repo) => {
    const first = await repo.commit({ 'a.txt': 'one\n' }, 'first');
    await repo.commit({ 'a.txt': 'two\n' }, 'change');
    await repo.commit({ 'a.txt': 'one\n' }, 'revert');
    const hist = await repo.git.pathHistory('a.txt');
    const one = (await repo.git.run(['hash-object', '--stdin'], { input: Buffer.from('one\n') })).trim();
    const hit = hist.find((h) => h.oid === one);
    assert.equal(hit.commit, first);
    assert.equal(hit.subject, 'first');
  }));

test('pathHistory falls back to a merge when only the merge has the version', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.txt': 'base\n' }, 'base');
    await repo.git.run(['checkout', '--quiet', '-b', 'side']);
    await repo.commit({ 'a.txt': 'side\n' }, 'on side');
    await repo.git.run(['checkout', '--quiet', 'main']);
    await repo.commit({ 'a.txt': 'main\n' }, 'on main');
    // A conflicting merge resolved by hand: the result is in no plain commit.
    await repo.git.run(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'merge', '--quiet', '--no-commit', '-s', 'ours', 'side']);
    await repo.commit({ 'a.txt': 'resolved\n' }, 'merge side');
    const merge = (await repo.git.run(['rev-parse', 'HEAD'])).trim();
    const parents = (await repo.git.run(['rev-list', '--parents', '-n', '1', 'HEAD'])).trim().split(' ');
    assert.equal(parents.length, 3, 'the test commit is a merge');
    const hist = await repo.git.pathHistory('a.txt');
    const resolved = (await repo.git.run(['hash-object', '--stdin'], { input: Buffer.from('resolved\n') })).trim();
    assert.equal(hist.find((h) => h.oid === resolved).commit, merge);
  }));

test('pathHistory matches the path literally (no glob)', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a*.txt': 'star\n', 'ab.txt': 'other\n' }, 'base');
    const hist = await repo.git.pathHistory('a*.txt');
    assert.equal(hist.length, 1);
    assert.equal(hist[0].oid, (await repo.git.run(['hash-object', '--stdin'], { input: Buffer.from('star\n') })).trim());
  }));

test('ignoredPaths reports ignored paths, tracked or not; empty list runs nothing', () =>
  withRepo(async (repo) => {
    await repo.commit({ '.gitignore': 'cache/\n', 'keep.php': 'k\n' }, 'base');
    assert.deepEqual(await repo.git.ignoredPaths(['cache/x', 'keep.php']), new Set(['cache/x']));
    assert.deepEqual(await repo.git.ignoredPaths(['keep.php']), new Set());
    assert.deepEqual(await createGit('/nonexistent-dir').ignoredPaths([]), new Set());
  }));

test('diffRaw reports rename with oldPath', () =>
  withRepo(async (repo) => {
    const content = 'line 1\nline 2\nline 3\nline 4\n';
    const base = await repo.commit({ 'a.php': content }, 'base');
    await repo.git.run(['mv', 'a.php', 'b.php']);
    await repo.git.run(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'rename']);
    const head = await repo.git.resolveCommit('HEAD');
    const entries = await repo.git.diffRaw(base, head);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].status, 'R');
    assert.equal(entries[0].oldPath, 'a.php');
    assert.equal(entries[0].path, 'b.php');
  }));

test('diffRaw handles spaces and Polish characters in names', () =>
  withRepo(async (repo) => {
    const base = await repo.commit({ 'x.txt': 'x\n' }, 'base');
    const head = await repo.commit({ 'katalog z spacją/zażółć.php': '<?php\n' }, 'head');
    const entries = await repo.git.diffRaw(base, head);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].path, 'katalog z spacją/zażółć.php');
    assert.equal(await repo.git.treeHasPath(head, 'katalog z spacją/zażółć.php'), true);
    assert.equal(await repo.git.treeHasPath(base, 'katalog z spacją/zażółć.php'), false);
  }));

test('isAncestor true/false', () =>
  withRepo(async (repo) => {
    const first = await repo.commit({ 'a.txt': '1' }, 'first');
    const second = await repo.commit({ 'a.txt': '2' }, 'second');
    assert.equal(await repo.git.isAncestor(first, second), true);
    assert.equal(await repo.git.isAncestor(second, first), false);
    assert.deepEqual(await repo.git.parents(second), [first]);
  }));

test('currentBranch is null on detached HEAD', () =>
  withRepo(async (repo) => {
    const first = await repo.commit({ 'a.txt': '1' }, 'first');
    assert.equal(await repo.git.currentBranch(), 'main');
    await repo.git.run(['checkout', '-q', '--detach', first]);
    assert.equal(await repo.git.currentBranch(), null);
  }));

test('catBlob returns exact bytes of a binary file', () =>
  withRepo(async (repo) => {
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const base = await repo.commit({ 'x.txt': 'x' }, 'base');
    const head = await repo.commit({ 'bin.dat': bytes }, 'head');
    const [entry] = await repo.git.diffRaw(base, head);
    const blob = await repo.git.catBlob(entry.newOid);
    assert.ok(Buffer.isBuffer(blob));
    assert.ok(blob.equals(bytes));
  }));

test('objectFormat reports sha1 and sha256 repos', async () => {
  await withRepo(async (repo) => assert.equal(await repo.git.objectFormat(), 'sha1'));
  await withRepo(
    async (repo) => {
      await repo.commit({ 'a.txt': '1' }, 'first');
      assert.equal(await repo.git.objectFormat(), 'sha256');
      assert.match(await repo.git.resolveCommit('HEAD'), /^[0-9a-f]{64}$/);
    },
    { objectFormat: 'sha256' },
  );
});

test('resolveCommit returns null for unknown revision', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.txt': '1' }, 'first');
    assert.equal(await repo.git.resolveCommit('no-such-rev'), null);
  }));

test('recentCommits lists subject and parent count, merge has 2 parents', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.txt': '1' }, 'first');
    await repo.git.run(['checkout', '-q', '-b', 'feature']);
    await repo.commit({ 'f.txt': 'f' }, 'feature work');
    await repo.git.run(['checkout', '-q', 'main']);
    await repo.commit({ 'm.txt': 'm' }, 'main work');
    const merge = await repo.merge('feature', 'merge feature');
    const recent = await repo.git.recentCommits(10);
    assert.equal(recent[0].oid, merge);
    assert.equal(recent[0].subject, 'merge feature');
    assert.equal(recent[0].parents, 2);
    assert.equal(recent[recent.length - 1].subject, 'first');
    assert.equal(recent[recent.length - 1].parents, 0);
    assert.equal((await repo.git.recentCommits(2)).length, 2);
  }));

test('recentCommits marks commits off the first-parent line', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.txt': '1' }, 'first');
    await repo.git.run(['checkout', '-q', '-b', 'feature']);
    await repo.commit({ 'f.txt': 'f' }, 'feature work');
    await repo.git.run(['checkout', '-q', 'main']);
    await repo.commit({ 'm.txt': 'm' }, 'main work');
    await repo.merge('feature', 'merge feature');
    const marks = Object.fromEntries((await repo.git.recentCommits(10)).map((c) => [c.subject, c.firstParent]));
    assert.deepEqual(marks, { 'merge feature': true, 'main work': true, 'feature work': false, first: true });
  }));

test('rangeCommits lists the commits of A..B (not A itself), newest first, capped, with the total', () =>
  withRepo(async (repo) => {
    const a = await repo.commit({ 'a.txt': '1' }, 'first');
    await repo.commit({ 'a.txt': '2' }, 'second');
    const c = await repo.commit({ 'a.txt': '3' }, 'third');
    const all = await repo.git.rangeCommits(a, c);
    assert.deepEqual(all.list.map((x) => x.subject), ['third', 'second']);
    assert.equal(all.list[0].oid, c);
    assert.equal(all.total, 2);
    const capped = await repo.git.rangeCommits(a, c, 1);
    assert.deepEqual(capped.list.map((x) => x.subject), ['third']);
    assert.equal(capped.total, 2);
  }));

test('fetch succeeds for existing branch and throws fetch-failed otherwise', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.txt': '1' }, 'first');
    await repo.push('main');
    await repo.git.fetch('origin', 'main');
    await assert.rejects(
      () => repo.git.fetch('origin', 'nope'),
      (err) => err instanceof IhadropError && err.code === 'fetch-failed'
        && err.params.remote === 'origin' && err.params.branch === 'nope',
    );
  }));

test('toplevel returns the repo directory', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.txt': '1' }, 'first');
    const { realpath } = await import('node:fs/promises');
    assert.equal(await realpath(await repo.git.toplevel()), await realpath(repo.dir));
  }));

test('diffNoIndex returns unified diff text', () =>
  withRepo(async (repo) => {
    const diff = await repo.git.diffNoIndex(Buffer.from('old\n'), Buffer.from('new\n'), {
      labelA: 'server', labelB: 'repo',
    });
    assert.match(diff, /^-old$/m);
    assert.match(diff, /^\+new$/m);
    assert.match(diff, /^--- server$/m);
    assert.match(diff, /^\+\+\+ repo$/m);
    assert.equal(await repo.git.diffNoIndex(Buffer.from('same\n'), Buffer.from('same\n'), { labelA: 'a', labelB: 'b' }), '');
    const added = await repo.git.diffNoIndex(null, Buffer.from('x\n'), { labelA: 'ignored', labelB: 'repo' });
    assert.match(added, /^--- \/dev\/null$/m);
    assert.match(added, /^\+x$/m);
  }));

test('run throws IhadropError git-failed on bad revision', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.txt': '1' }, 'first');
    await assert.rejects(
      () => repo.git.run(['rev-parse', '--verify', 'definitely-not-a-rev^{commit}']),
      (err) => err instanceof IhadropError && err.code === 'git-failed'
        && err.params.args.includes('definitely-not-a-rev') && typeof err.params.stderr === 'string',
    );
  }));

test('diffRaw decodes paths from bytes and flags names that are not valid UTF-8', () =>
  withRepo(async (repo) => {
    const base = await repo.commit({ 'x.txt': 'x\n' }, 'base');
    const head = await repo.commitRawPath(Buffer.from([0x62, 0xff, 0x2e, 0x74]), 'bad\n', 'bad name');
    const entries = await repo.git.diffRaw(base, head);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].nonUtf8, true);
    assert.equal(entries[0].path, 'b�.t');
    const ok = await repo.git.diffRaw(base, await repo.commit({ 'zażółć.txt': 'z\n' }, 'ok'));
    const good = ok.find((e) => e.path === 'zażółć.txt');
    assert.equal(good.nonUtf8, undefined);
  }));

test('fetch, resolveCommit and isAncestor never read a rev as an option (--end-of-options)', () =>
  withRepo(async (repo) => {
    const c = await repo.commit({ 'a.txt': '1' }, 'first');
    await repo.push('main');
    // without --end-of-options `--dry-run` would be taken as a fetch flag and succeed
    await assert.rejects(
      () => repo.git.fetch('origin', '--dry-run'),
      (err) => err instanceof IhadropError && err.code === 'fetch-failed',
    );
    assert.equal(await repo.git.resolveCommit('--all'), null);
    await assert.rejects(() => repo.git.isAncestor('--octopus', c), (err) => err instanceof IhadropError);
  }));

test('diffNoIndex ignores external diff drivers and textconv from git config', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ihadrop-gitcfg-'));
  const saved = process.env.GIT_CONFIG_GLOBAL;
  try {
    await writeFile(path.join(dir, 'attributes'), '* diff=conv\n');
    await writeFile(path.join(dir, 'config'), [
      '[diff]', '\texternal = false',
      '[diff "conv"]', '\ttextconv = false',
      '[core]', `\tattributesFile = ${path.join(dir, 'attributes')}`, '',
    ].join('\n'));
    process.env.GIT_CONFIG_GLOBAL = path.join(dir, 'config');
    const git = createGit(dir);
    const diff = await git.diffNoIndex(Buffer.from('old\n'), Buffer.from('new\n'), { labelA: 'server', labelB: 'repo' });
    assert.match(diff, /^-old$/m);
    assert.match(diff, /^\+new$/m);
  } finally {
    if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = saved;
    await rm(dir, { recursive: true, force: true });
  }
});

test('inherited GIT_DIR and friends are ignored: the working directory decides the repo', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.txt': '1' }, 'first');
    const keys = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CEILING_DIRECTORIES'];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      for (const k of keys) process.env[k] = '/nonexistent/ihadrop-test';
      process.env.GIT_CEILING_DIRECTORIES = path.dirname(repo.dir);
      const { realpath } = await import('node:fs/promises');
      assert.equal(await realpath(await repo.git.toplevel()), await realpath(repo.dir));
      assert.equal((await repo.git.catBlob((await repo.git.run(['rev-parse', 'HEAD:a.txt'])).trim())).toString(), '1');
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  }));

test('catBlob ignores git replace refs (GIT_NO_REPLACE_OBJECTS)', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.txt': 'real\n', 'b.txt': 'evil\n' }, 'first');
    const real = (await repo.git.run(['rev-parse', 'HEAD:a.txt'])).trim();
    const evil = (await repo.git.run(['rev-parse', 'HEAD:b.txt'])).trim();
    await repo.git.run(['replace', real, evil]);
    assert.equal((await repo.git.catBlob(real)).toString(), 'real\n');
  }));

test('I2: diffNoIndex is byte-true under a hostile user git config (autocrlf, eol, whitespace)', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'ihadrop-home-'));
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
  try {
    await writeFile(path.join(home, '.gitconfig'), '[core]\n\tautocrlf = true\n\teol = crlf\n\tsafecrlf = false\n[diff]\n\tnoprefix = false\n');
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, '.config');
    delete process.env.GIT_CONFIG_GLOBAL;
    const git = createGit(tmpdir());
    const diff = await git.diffNoIndex(Buffer.from('line\r\n'), Buffer.from('line\n'), { labelA: 'server', labelB: 'target' });
    assert.notEqual(diff, '', 'a CRLF-only difference must show');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(home, { recursive: true, force: true });
  }
});

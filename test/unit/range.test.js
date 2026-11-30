import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IhadropError } from '../../src/errors.js';
import { parseRangeArg, resolveRange, checkBranch, checkHead } from '../../src/engine/range.js';
import { makeRepo } from '../helpers/repo.js';

async function withRepo(fn) {
  const repo = await makeRepo();
  try {
    await fn(repo);
  } finally {
    await repo.cleanup();
  }
}

function fakeUi(answer) {
  const calls = [];
  return {
    calls,
    async chooseRange(args) {
      calls.push(args);
      return answer;
    },
  };
}

function rejectsWith(promiseOrFn, code, params) {
  return assert.rejects(
    async () => (typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn),
    (err) => {
      assert.ok(err instanceof IhadropError, `expected IhadropError, got ${err}`);
      assert.equal(err.code, code);
      if (params) assert.deepEqual(err.params, params);
      return true;
    },
  );
}

// main: base -> (feat: f1) + main m1 -> merge M. Returns oids; pushes and fetches origin/main
// when `push` is true.
async function mergeSetup(repo, { push }) {
  const base = await repo.commit({ 'a.txt': 'a\n' }, 'base');
  await repo.push('main');
  await repo.git.run(['checkout', '--quiet', '-b', 'feat']);
  await repo.commit({ 'f.txt': 'f\n' }, 'feature');
  await repo.git.run(['checkout', '--quiet', 'main']);
  const m1 = await repo.commit({ 'm.txt': 'm\n' }, 'main work');
  await repo.push('main');
  const merge = await repo.merge('feat', 'merge feat');
  if (push) await repo.push('main');
  await repo.git.fetch('origin', 'main');
  return { base, m1, merge };
}

test('default range on pushed merge commit is HEAD^1..HEAD', () =>
  withRepo(async (repo) => {
    const { m1, merge } = await mergeSetup(repo, { push: true });
    const ui = fakeUi('unused');
    const range = await resolveRange({ git: repo.git, rangeArg: undefined, branch: 'main', ui });
    assert.deepEqual(range, { base: m1, head: merge });
    assert.equal(ui.calls.length, 0);
  }));

test('fast-forward HEAD asks ui with reason not-merge and uses its answer', () =>
  withRepo(async (repo) => {
    const c1 = await repo.commit({ 'a.txt': '1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': '2\n' }, 'two');
    await repo.push('main');
    await repo.git.fetch('origin', 'main');
    const ui = fakeUi(`${c1}..${c2}`);
    const range = await resolveRange({ git: repo.git, branch: 'main', ui });
    assert.deepEqual(range, { base: c1, head: c2, typedBase: true });
    assert.equal(ui.calls.length, 1);
    assert.equal(ui.calls[0].reason, 'not-merge');
    assert.deepEqual(ui.calls[0].recent.map((c) => c.oid), [c2, c1]);
  }));

test('merge commit ahead of origin asks with reason not-at-origin', () =>
  withRepo(async (repo) => {
    const { m1, merge } = await mergeSetup(repo, { push: false });
    const ui = fakeUi(`${m1}..${merge}`);
    const range = await resolveRange({ git: repo.git, branch: 'main', ui });
    assert.deepEqual(range, { base: m1, head: merge, typedBase: true });
    assert.equal(ui.calls[0].reason, 'not-at-origin');
  }));

// Three commits on main, pushed and fetched.
async function linearSetup(repo) {
  const c0 = await repo.commit({ 'a.txt': '0\n' }, 'zero');
  const c1 = await repo.commit({ 'a.txt': '1\n' }, 'one');
  const c2 = await repo.commit({ 'a.txt': '2\n' }, 'two');
  await repo.push('main');
  await repo.git.fetch('origin', 'main');
  return { c0, c1, c2 };
}

test('pushed merge with lastHead = HEAD^1 is chosen without asking', () =>
  withRepo(async (repo) => {
    const { m1, merge } = await mergeSetup(repo, { push: true });
    const ui = fakeUi('unused');
    const range = await resolveRange({ git: repo.git, branch: 'main', ui, lastHead: m1 });
    assert.deepEqual(range, { base: m1, head: merge });
    assert.equal(ui.calls.length, 0);
  }));

test('pushed merge with older lastHead asks with reason log-differs and a suggestion lastHead..HEAD', () =>
  withRepo(async (repo) => {
    const { base, merge } = await mergeSetup(repo, { push: true });
    const ui = fakeUi(null);
    await resolveRange({ git: repo.git, branch: 'main', ui, lastHead: base });
    assert.equal(ui.calls[0].reason, 'log-differs');
    assert.equal(ui.calls[0].suggestion.arg, `${base}..${merge}`);
    assert.equal(ui.calls[0].lastHead, base);
  }));

test('fast-forward with lastHead behind origin suggests lastHead..origin with commit count', () =>
  withRepo(async (repo) => {
    const { c0, c2 } = await linearSetup(repo);
    const ui = fakeUi(null);
    await resolveRange({ git: repo.git, branch: 'main', ui, lastHead: c0 });
    assert.equal(ui.calls[0].reason, 'not-merge');
    assert.deepEqual(ui.calls[0].suggestion, { arg: `${c0}..${c2}`, base: c0, head: c2, commits: 2 });
    assert.equal(ui.calls[0].upToDate, false);
  }));

test('accepted suggestion returns the range without typedBase', () =>
  withRepo(async (repo) => {
    const { c0, c2 } = await linearSetup(repo);
    const range = await resolveRange({ git: repo.git, branch: 'main', ui: fakeUi(`${c0}..${c2}`), lastHead: c0 });
    assert.deepEqual(range, { base: c0, head: c2 });
  }));

test('lastHead equal to origin asks with upToDate and no suggestion', () =>
  withRepo(async (repo) => {
    const { c2 } = await linearSetup(repo);
    const ui = fakeUi(null);
    await resolveRange({ git: repo.git, branch: 'main', ui, lastHead: c2 });
    assert.equal(ui.calls[0].upToDate, true);
    assert.equal(ui.calls[0].suggestion, null);
  }));

test('lastHead unknown to the repo gives no suggestion', () =>
  withRepo(async (repo) => {
    await linearSetup(repo);
    const ui = fakeUi(null);
    await resolveRange({ git: repo.git, branch: 'main', ui, lastHead: 'f'.repeat(40) });
    assert.equal(ui.calls[0].suggestion, null);
    assert.equal(ui.calls[0].upToDate, false);
  }));

test('lastHead not an ancestor of origin gives no suggestion', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.txt': '0\n' }, 'zero');
    await repo.git.run(['checkout', '-q', '-b', 'side']);
    const side = await repo.commit({ 's.txt': 's\n' }, 'side');
    await repo.git.run(['checkout', '-q', 'main']);
    await repo.commit({ 'a.txt': '1\n' }, 'one');
    await repo.push('main');
    await repo.git.fetch('origin', 'main');
    const ui = fakeUi(null);
    await resolveRange({ git: repo.git, branch: 'main', ui, lastHead: side });
    assert.equal(ui.calls[0].suggestion, null);
  }));

test('local branch behind origin gives no suggestion', () =>
  withRepo(async (repo) => {
    const { c0 } = await linearSetup(repo);
    await repo.git.run(['reset', '-q', '--hard', 'HEAD~1']);
    const ui = fakeUi(null);
    await resolveRange({ git: repo.git, branch: 'main', ui, lastHead: c0 });
    assert.equal(ui.calls[0].sync, 'behind');
    assert.equal(ui.calls[0].suggestion, null);
  }));

test('local branch ahead of origin gives no suggestion', () =>
  withRepo(async (repo) => {
    const { c0 } = await linearSetup(repo);
    await repo.commit({ 'a.txt': '3\n' }, 'not pushed');
    const ui = fakeUi(null);
    await resolveRange({ git: repo.git, branch: 'main', ui, lastHead: c0 });
    assert.equal(ui.calls[0].sync, 'ahead');
    assert.equal(ui.calls[0].suggestion, null);
  }));

test('ui returning null yields null', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.txt': '1\n' }, 'one');
    await repo.push('main');
    await repo.git.fetch('origin', 'main');
    const range = await resolveRange({ git: repo.git, branch: 'main', ui: fakeUi(null) });
    assert.equal(range, null);
  }));

test('explicit rangeArg is resolved without asking ui', () =>
  withRepo(async (repo) => {
    const c1 = await repo.commit({ 'a.txt': '1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': '2\n' }, 'two');
    const ui = fakeUi('unused');
    const range = await resolveRange({ git: repo.git, rangeArg: `${c1}..${c2}`, branch: 'main', ui });
    assert.deepEqual(range, { base: c1, head: c2, typedBase: true });
    assert.equal(ui.calls.length, 0);
  }));

test('a single commit or the default merge range is not marked as typed A..B', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.txt': '1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': '2\n' }, 'two');
    const range = await resolveRange({ git: repo.git, rangeArg: c2.trim(), branch: 'main', ui: fakeUi('unused') });
    assert.equal(range.typedBase, undefined);
  }));

test('unknown revision is rejected with commit-unknown', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'a.txt': '1\n' }, 'one');
    await rejectsWith(
      resolveRange({ git: repo.git, rangeArg: 'nope..HEAD', branch: 'main', ui: fakeUi(null) }),
      'commit-unknown',
      { rev: 'nope' },
    );
  }));

test('single commit X means X^..X', () => {
  assert.deepEqual(parseRangeArg('abc123'), { base: 'abc123^', head: 'abc123' });
  assert.deepEqual(parseRangeArg('A..B'), { base: 'A', head: 'B' });
});

test('single commit X resolves to parent..X', () =>
  withRepo(async (repo) => {
    const c1 = await repo.commit({ 'a.txt': '1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': '2\n' }, 'two');
    const range = await resolveRange({ git: repo.git, rangeArg: c2, branch: 'main', ui: fakeUi(null) });
    assert.deepEqual(range, { base: c1, head: c2 });
  }));

test('A...B and empty endpoints are rejected with range-invalid', () => {
  for (const arg of ['A...B', 'A..', '..B', '..', '', 'A..B..C']) {
    assert.throws(
      () => parseRangeArg(arg),
      (err) => err instanceof IhadropError && err.code === 'range-invalid' && err.params.arg === arg,
      `arg ${JSON.stringify(arg)}`,
    );
  }
});

test('endpoints starting with - are rejected so they never reach git as options', () => {
  for (const arg of ['--output=x', 'A..--output=x', '-x..B', '-x', '--output=x..B']) {
    assert.throws(
      () => parseRangeArg(arg),
      (err) => err instanceof IhadropError && err.code === 'range-invalid',
      `arg ${JSON.stringify(arg)}`,
    );
  }
});

test('wrong branch, detached head are rejected with codes', () =>
  withRepo(async (repo) => {
    const c1 = await repo.commit({ 'a.txt': '1\n' }, 'one');
    await checkBranch({ git: repo.git, branch: 'main' });
    await rejectsWith(checkBranch({ git: repo.git, branch: 'live' }), 'wrong-branch', {
      current: 'main',
      expected: 'live',
    });
    await repo.git.run(['checkout', '--quiet', '--detach', c1]);
    await rejectsWith(checkBranch({ git: repo.git, branch: 'main' }), 'detached-head');
  }));

test('checkHead rejects head not on branch and head not pushed', () =>
  withRepo(async (repo) => {
    const c1 = await repo.commit({ 'a.txt': '1\n' }, 'one');
    await repo.push('main');
    await repo.git.run(['checkout', '--quiet', '-b', 'other']);
    const other = await repo.commit({ 'o.txt': 'o\n' }, 'other');
    await repo.git.run(['checkout', '--quiet', 'main']);
    await repo.git.fetch('origin', 'main');

    await checkHead({ git: repo.git, branch: 'main', head: c1 });
    await rejectsWith(checkHead({ git: repo.git, branch: 'main', head: other }), 'head-not-on-branch');

    const c2 = await repo.commit({ 'a.txt': '2\n' }, 'two');
    await rejectsWith(checkHead({ git: repo.git, branch: 'main', head: c2 }), 'head-not-pushed', {
      branch: 'main',
    });
  }));

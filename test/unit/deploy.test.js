import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runDeploy } from '../../src/engine/deploy.js';
import { loadBackup } from '../../src/engine/backup.js';
import { IhadropError } from '../../src/errors.js';
import { makeRepo } from '../helpers/repo.js';
import { createMemoryTransport } from '../helpers/memory-transport.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';
import { renderResult } from '../../src/cli/render.js';
import { createT } from '../../src/i18n/index.js';

const WEBROOT = '/var/www/example';
const NOW = new Date(2026, 10, 15, 12, 0, 0);
const at = (rel) => `${WEBROOT}/${rel}`;

function makeConfig({ exclude = [], localRoot = '.' } = {}) {
  return {
    project: 'shop',
    localRoot,
    exclude,
    env: {
      name: 'stage',
      host: 'example.com',
      port: 22,
      protocol: 'sftp',
      webroot: WEBROOT,
      branch: 'main',
      confirmWord: 'stage',
      username: 'deploy',
    },
  };
}

async function withEnv(fn) {
  const repo = await makeRepo();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ihadrop-data-'));
  try {
    await fn({ repo, dataDir });
  } finally {
    await repo.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
}

/** connect spy: records calls and whether close() was called. */
function spyConnect(transport) {
  const spy = { calls: [], closed: 0 };
  const origClose = transport.close.bind(transport);
  transport.close = async () => {
    spy.closed += 1;
    return origClose();
  };
  spy.connect = async (envConfig, ui) => {
    spy.calls.push([envConfig, ui]);
    return transport;
  };
  return spy;
}

// Tests of where a run stops ("a done, b untouched") pass applyConcurrency: 1.
function deploy({ repo, dataDir, spy, ui, rangeArg, config = makeConfig(), signal = new AbortController().signal, applyConcurrency }) {
  return runDeploy({
    applyConcurrency,
    git: repo.git,
    config,
    rangeArg,
    ui,
    connect: spy.connect,
    signal,
    dataDir,
    now: () => NOW,
    user: 'deploy',
  });
}

const mutatingOps = (transport) => transport.ops.filter((o) => !o.startsWith('mkdirp'));

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

// base on main, feature branch changes a.txt, deletes del.txt, adds new/n.txt; merged into main and pushed.
async function mergeSetup(repo) {
  await repo.commit({ 'a.txt': 'a1\n', 'del.txt': 'gone\n', 'keep.txt': 'k\n' }, 'base');
  await repo.push('main');
  await repo.git.run(['checkout', '--quiet', '-b', 'feat']);
  await repo.commit({ 'a.txt': 'a2\n', 'del.txt': null, 'new/n.txt': 'n\n' }, 'feature');
  await repo.git.run(['checkout', '--quiet', 'main']);
  const m1 = await repo.commit({ 'm.txt': 'm\n' }, 'main work');
  const merge = await repo.merge('feat', 'merge feat');
  await repo.push('main');
  return { m1, merge };
}

test('unknown server mode: replacing a file does not chmod', () =>
  withEnv(async ({ repo, dataDir }) => {
    await repo.commit({ 'a.txt': 'a1\n' }, 'base');
    const c2 = await repo.commit({ 'a.txt': 'a2\n' }, 'change');
    await repo.push('main');
    const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1\n' }, unknownModes: true });
    const res = await deploy({
      repo, dataDir, spy: spyConnect(transport), ui: createScriptedUi({ word: 'stage' }), rangeArg: c2,
    });
    assert.equal(res.status, 'done');
    assert.equal(transport.files.get(at('a.txt')).toString(), 'a2\n');
    assert.ok(!transport.ops.some((o) => o.startsWith('chmod')), transport.ops.join('\n'));
    assert.ok(transport.writes.every((w) => w.mode === undefined));
  }));

test('server without UTF-8 names: non-ASCII paths skipped with reason, the rest deployed', () =>
  withEnv(async ({ repo, dataDir }) => {
    await repo.commit({ 'base.txt': 'b\n' }, 'base');
    const c2 = await repo.commit({ 'a.txt': 'a\n', 'zażółć.txt': 'z\n' }, 'add');
    await repo.push('main');
    const transport = createMemoryTransport({ dirs: [WEBROOT], pathSupported: (p) => /^[\x20-\x7e]*$/.test(p) });
    const ui = createScriptedUi({ word: 'stage' });
    const res = await deploy({ repo, dataDir, spy: spyConnect(transport), ui, rangeArg: c2 });
    assert.equal(res.status, 'done');
    assert.equal(transport.files.get(at('a.txt')).toString(), 'a\n');
    assert.equal(transport.files.has(at('zażółć.txt')), false);
    assert.deepEqual(res.skipped, [{ path: 'zażółć.txt', reason: 'server-no-utf8' }]);
    const shown = ui.calls.find(([n]) => n === 'showCheck')[1];
    assert.deepEqual(shown.skipped, [{ path: 'zażółć.txt', reason: 'server-no-utf8' }]);
    assert.deepEqual(shown.items.map((i) => i.path), ['a.txt']);
  }));

test('verification reports its start and progress after the last write', () =>
  withEnv(async ({ repo, dataDir }) => {
    await mergeSetup(repo);
    const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1\n', [at('del.txt')]: 'gone\n' } });
    const ui = createScriptedUi({ confirmDeletes: true, word: 'stage' });
    const res = await deploy({ repo, dataDir, spy: spyConnect(transport), ui });
    assert.equal(res.status, 'done');
    const types = ui.calls.filter(([n]) => n === 'progress').map(([, e]) => e.type).filter((x) => x !== 'check');
    assert.deepEqual(types.slice(0, 3).sort(), ['delete', 'write', 'write']);
    assert.deepEqual(types.slice(3), ['verify-start', 'verify', 'verify', 'verify', 'verify-end']);
  }));

/** A UI that "presses Ctrl+C" at the first progress event of the given type. */
function interruptAt(type, ac) {
  const ui = createScriptedUi({ confirmDeletes: true, word: 'stage' });
  const { progress } = ui;
  ui.progress = async (event) => {
    if (event.type === type) ac.abort();
    return progress(event);
  };
  return ui;
}

test('Ctrl+C during the verification: aborted, the files are in place, the record says what was not checked', () =>
  withEnv(async ({ repo, dataDir }) => {
    await mergeSetup(repo);
    const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1\n', [at('del.txt')]: 'gone\n' } });
    const ac = new AbortController();
    const res = await deploy({
      repo, dataDir, spy: spyConnect(transport), ui: interruptAt('verify-start', ac), signal: ac.signal,
    });
    assert.equal(res.status, 'aborted');
    assert.equal(res.reason, 'verify-interrupted');
    assert.equal(res.apply.applied.length, 3);
    assert.deepEqual(res.apply.notAttempted, []);
    assert.deepEqual(res.verify.interrupted, { checked: 0, total: 3 });
    assert.equal(transport.files.get(at('a.txt')).toString(), 'a2\n');

    const { manifest } = await loadBackup({ dataDir, project: 'shop', ref: res.backupId });
    assert.equal(manifest.status, 'aborted');
    assert.deepEqual(manifest.verify, { ok: false, failed: 0, interrupted: { checked: 0, total: 3 } });
    assert.ok(manifest.items.every((i) => i.result === 'ok' && i.verify === undefined));

    for (const lang of ['en', 'pl']) {
      const t = createT(lang);
      const text = renderResult(res, t, { envName: 'stage' });
      assert.ok(text.startsWith(t('report.aborted.verify-interrupted')), text);
      assert.ok(text.includes(t('report.verify.interrupted', { checked: 0, total: 3 })), text);
      assert.ok(text.includes(t('report.backup', { id: res.backupId, ref: `stage/${res.backupId}` })), text);
      assert.ok(!text.includes(t('report.changed', { count: 3 })), 'nothing is "possibly" changed');
    }
  }));

test('Ctrl+C during the verification does not hide a file that failed it', () =>
  withEnv(async ({ repo, dataDir }) => {
    const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${String(i).padStart(2, '0')}.txt`, 'x\n']));
    await repo.commit({ 'base.txt': 'b\n' }, 'base');
    const c2 = await repo.commit(files, 'add');
    await repo.push('main');
    const transport = createMemoryTransport({ dirs: [WEBROOT] });
    const ac = new AbortController();
    const ui = interruptAt('verify', ac);
    const { progress } = ui;
    ui.progress = async (event) => {
      if (event.type === 'verify-start') transport.files.set(at('f00.txt'), Buffer.from('changed meanwhile'));
      return progress(event);
    };
    const res = await deploy({ repo, dataDir, spy: spyConnect(transport), ui, rangeArg: c2, signal: ac.signal });
    assert.equal(res.status, 'failed');
    assert.deepEqual(res.verify.interrupted, { checked: 8, total: 12 });
    const text = renderResult(res, createT('en'), { envName: 'stage' });
    assert.ok(text.includes(createT('en')('report.verify.content-mismatch', { path: 'f00.txt' })), text);
    assert.ok(text.includes(createT('en')('report.verify.interrupted', { checked: 8, total: 12 })), text);
  }));

for (const [how, fail] of [
  ['rejects', async () => { throw new Error('renderer broke'); }],
  ['throws synchronously', () => { throw new Error('renderer broke'); }],
]) {
  test(`a progress renderer that ${how} does not change the result of the check or the verification`, () =>
    withEnv(async ({ repo, dataDir }) => {
      await mergeSetup(repo);
      const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1\n', [at('del.txt')]: 'gone\n' } });
      const ui = createScriptedUi({ confirmDeletes: true, word: 'stage' });
      const failed = new Set();
      ui.progress = (event) => {
        if (event.type === 'write' || event.type === 'delete') return Promise.resolve();
        failed.add(event.type);
        return fail();
      };
      const res = await deploy({ repo, dataDir, spy: spyConnect(transport), ui });
      assert.deepEqual([...failed], ['check', 'verify-start', 'verify', 'verify-end']);
      assert.equal(res.status, 'done');
      assert.equal(res.verify.ok, true);
      assert.equal(res.verify.results.length, 3);
    }));
}

test('happy path: merge range uploads, deletes, writes backup manifest and log', () =>
  withEnv(async ({ repo, dataDir }) => {
    const { m1, merge } = await mergeSetup(repo);
    const transport = createMemoryTransport({
      files: { [at('a.txt')]: 'a1\n', [at('del.txt')]: 'gone\n', [at('keep.txt')]: 'k\n' },
      modes: { [at('a.txt')]: 0o640 },
    });
    const spy = spyConnect(transport);
    const ui = createScriptedUi({ confirmDeletes: true, word: 'stage' });

    const res = await deploy({ repo, dataDir, spy, ui });

    assert.equal(res.status, 'done');
    assert.deepEqual(res.range, { base: m1, head: merge });
    assert.deepEqual(res.declined, []);
    assert.equal(res.actions.length, 3);
    assert.equal(transport.files.get(at('a.txt')).toString(), 'a2\n');
    assert.equal((await transport.stat(at('a.txt'))).mode, 0o640);
    assert.equal(transport.files.has(at('del.txt')), false);
    assert.equal(transport.files.get(at('new/n.txt')).toString(), 'n\n');
    assert.equal(transport.files.get(at('keep.txt')).toString(), 'k\n');
    assert.equal(res.verify.ok, true);
    assert.deepEqual(res.apply.errors, []);
    assert.deepEqual(res.reminders, []);
    assert.equal(spy.calls.length, 1);
    assert.deepEqual(spy.calls[0][0], makeConfig().env);
    assert.equal(spy.calls[0][1], ui);
    assert.equal(spy.closed, 1);

    const showCheck = ui.calls.find(([n]) => n === 'showCheck')[1];
    assert.deepEqual(showCheck.items.map((i) => [i.path, i.category]).sort(), [
      ['a.txt', 'upload'],
      ['del.txt', 'delete'],
      ['new/n.txt', 'new'],
    ]);
    assert.deepEqual(ui.calls.find(([n]) => n === 'confirmDeletes')[1], ['del.txt']);

    assert.equal(res.backupId, '2026-11-15_120000');
    const backup = await loadBackup({ dataDir, project: 'shop', ref: res.backupId });
    const m = backup.manifest;
    assert.equal(m.id, res.backupId);
    assert.equal(m.kind, 'deploy');
    assert.equal(m.project, 'shop');
    assert.equal(m.env, 'stage');
    assert.equal(m.user, 'deploy');
    assert.equal(m.host, 'example.com');
    assert.equal(m.webroot, WEBROOT);
    assert.equal(m.status, 'done');
    assert.equal(m.startedAt, NOW.toISOString());
    assert.equal(m.finishedAt, NOW.toISOString());
    assert.deepEqual(m.range, { base: m1, head: merge });
    const byPath = Object.fromEntries(m.items.map((i) => [i.path, i]));
    assert.deepEqual(Object.keys(byPath).sort(), ['a.txt', 'del.txt', 'new/n.txt']);
    assert.equal(byPath['a.txt'].op, 'write');
    assert.equal(byPath['a.txt'].decision, 'auto');
    assert.equal(byPath['a.txt'].result, 'ok');
    assert.equal(byPath['a.txt'].remotePath, at('a.txt'));
    assert.equal(byPath['a.txt'].category, 'upload');
    assert.equal(byPath['a.txt'].backupFile, 'originals/a.txt');
    assert.equal(byPath['a.txt'].serverBefore, byPath['a.txt'].before);
    assert.equal(byPath['del.txt'].op, 'delete');
    assert.equal(byPath['del.txt'].target, null);
    assert.equal(byPath['del.txt'].backupFile, 'originals/del.txt');
    assert.equal(byPath['del.txt'].result, 'ok');
    assert.equal(byPath['new/n.txt'].backupFile, null);
    assert.equal(byPath['new/n.txt'].serverBefore, null);
    assert.equal(byPath['new/n.txt'].result, 'ok');
    assert.equal(await readFile(path.join(backup.dir, 'originals', 'a.txt'), 'utf8'), 'a1\n');
    assert.equal(await readFile(path.join(backup.dir, 'originals', 'del.txt'), 'utf8'), 'gone\n');

    const log = (await readFile(path.join(dataDir, 'backups', 'shop', 'deploys.jsonl'), 'utf8'))
      .trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(log, [{
      id: res.backupId,
      env: 'stage',
      kind: 'deploy',
      user: 'deploy',
      startedAt: NOW.toISOString(),
      finishedAt: NOW.toISOString(),
      range: { base: m1, head: merge },
      counts: { write: 2, delete: 1, errors: 0 },
      status: 'done',
    }]);
  }));

test('nothing to deploy after filters does not connect', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a\n' }, 'one');
    const c2 = await repo.commit({ 'docs/x.md': 'x\n' }, 'docs');
    await repo.push('main');
    const transport = createMemoryTransport({ dirs: [WEBROOT] });
    const spy = spyConnect(transport);
    const ui = createScriptedUi();

    const res = await deploy({ repo, dataDir, spy, ui, rangeArg: `${c1}..${c2}`, config: makeConfig({ exclude: ['docs'] }) });

    assert.equal(res.status, 'nothing');
    assert.deepEqual(res.excluded, ['docs/x.md']);
    assert.deepEqual(res.items, []);
    assert.deepEqual(res.actions, []);
    assert.deepEqual(res.declined, []);
    assert.deepEqual(res.reminders, []);
    assert.equal(spy.calls.length, 0);
    assert.equal(spy.closed, 0);
    assert.equal(await exists(path.join(dataDir, 'backups')), false);
  }));

test('N7: nothing deployable (wrong localRoot) still shows outside/excluded/skipped', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'public_html/a.txt': 'a1\n' }, 'one');
    const c2 = await repo.commit({ 'public_html/a.txt': 'a2\n' }, 'two');
    await repo.push('main');
    const spy = spyConnect(createMemoryTransport({ dirs: [WEBROOT] }));
    const ui = createScriptedUi();
    const res = await deploy({ repo, dataDir, spy, ui, rangeArg: `${c1}..${c2}`, config: makeConfig({ localRoot: 'public' }) });

    assert.equal(res.status, 'nothing');
    assert.deepEqual(res.outside, ['public_html/a.txt']);
    assert.equal(spy.calls.length, 0);
    const shown = ui.calls.filter(([n]) => n === 'showCheck').map(([, a]) => a);
    assert.equal(shown.length, 1);
    assert.deepEqual(shown[0].items, []);
    assert.deepEqual(shown[0].outside, ['public_html/a.txt']);
    assert.deepEqual(shown[0].range, res.range);

    const t = createT('en');
    const text = renderResult(res, t, { envName: 'stage' });
    assert.ok(text.includes(t('report.outside', { count: 1 })), text);
    assert.ok(text.includes('public_html/a.txt'), text);
  }));

test('N7: an empty range shows no check', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a\n' }, 'one');
    const c2 = await repo.commit({}, 'empty');
    await repo.push('main');
    const ui = createScriptedUi();
    const res = await deploy({ repo, dataDir, spy: spyConnect(createMemoryTransport({ dirs: [WEBROOT] })), ui, rangeArg: `${c1}..${c2}` });
    assert.equal(res.status, 'nothing');
    assert.equal(ui.calls.filter(([n]) => n === 'showCheck').length, 0);
  }));

test('user aborting range choice returns aborted/user without connecting', () =>
  withEnv(async ({ repo, dataDir }) => {
    await repo.commit({ 'a.txt': 'a\n' }, 'one');
    await repo.commit({ 'a.txt': 'b\n' }, 'two');
    await repo.push('main');
    const spy = spyConnect(createMemoryTransport({ dirs: [WEBROOT] }));
    const ui = createScriptedUi(); // chooseRange -> null

    const res = await deploy({ repo, dataDir, spy, ui });

    assert.equal(res.status, 'aborted');
    assert.equal(res.reason, 'user');
    assert.equal(spy.calls.length, 0);
  }));

test('wrong branch is rejected before connecting', () =>
  withEnv(async ({ repo, dataDir }) => {
    await repo.commit({ 'a.txt': 'a\n' }, 'one');
    await repo.push('main');
    await repo.git.run(['checkout', '--quiet', '-b', 'other']);
    const spy = spyConnect(createMemoryTransport({ dirs: [WEBROOT] }));
    await assert.rejects(
      deploy({ repo, dataDir, spy, ui: createScriptedUi(), rangeArg: 'HEAD' }),
      (err) => err instanceof IhadropError && err.code === 'wrong-branch',
    );
    assert.equal(spy.calls.length, 0);
  }));

test('N6: a reversed range is refused (range-not-ancestor) before connecting', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': 'a2\n' }, 'two');
    await repo.push('main');
    const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a2\n' } });
    const spy = spyConnect(transport);
    await assert.rejects(
      deploy({ repo, dataDir, spy, ui: createScriptedUi({ word: 'stage' }), rangeArg: `${c2}..${c1}` }),
      (err) => err instanceof IhadropError && err.code === 'range-not-ancestor'
        && err.params.base === c2 && err.params.head === c1,
    );
    assert.equal(spy.calls.length, 0);
    assert.equal(transport.files.get(at('a.txt')).toString(), 'a2\n');
  }));

test('N6: an unrelated base is refused (range-not-ancestor)', () =>
  withEnv(async ({ repo, dataDir }) => {
    await repo.commit({ 'a.txt': 'a1\n' }, 'one');
    const head = await repo.commit({ 'a.txt': 'a2\n' }, 'two');
    await repo.push('main');
    const tree = (await repo.git.run(['rev-parse', 'HEAD^{tree}'])).trim();
    const orphan = (await repo.git.run(['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', 'orphan'])).trim();
    const spy = spyConnect(createMemoryTransport({ dirs: [WEBROOT] }));
    await assert.rejects(
      deploy({ repo, dataDir, spy, ui: createScriptedUi({ word: 'stage' }), rangeArg: `${orphan}..${head}` }),
      (err) => err instanceof IhadropError && err.code === 'range-not-ancestor',
    );
    assert.equal(spy.calls.length, 0);
  }));

test('missing webroot fails before any write', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': 'a2\n' }, 'two');
    await repo.push('main');
    const transport = createMemoryTransport({ files: { '/var/www/other/a.txt': 'a1\n' } });
    const spy = spyConnect(transport);
    const ui = createScriptedUi({ word: 'stage' });

    await assert.rejects(
      deploy({ repo, dataDir, spy, ui, rangeArg: `${c1}..${c2}` }),
      (err) => {
        assert.ok(err instanceof IhadropError);
        assert.equal(err.code, 'webroot-missing');
        assert.deepEqual(err.params, { webroot: WEBROOT });
        return true;
      },
    );
    assert.deepEqual(transport.ops, []);
    assert.equal(spy.closed, 1);
    assert.equal(ui.calls.some(([n]) => n === 'showCheck'), false);
    assert.equal(await exists(path.join(dataDir, 'backups')), false);
  }));

test('webroot that is a file counts as missing', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': 'a2\n' }, 'two');
    await repo.push('main');
    const transport = createMemoryTransport({ files: { [WEBROOT]: 'oops' } });
    const spy = spyConnect(transport);
    await assert.rejects(
      deploy({ repo, dataDir, spy, ui: createScriptedUi(), rangeArg: `${c1}..${c2}` }),
      (err) => err.code === 'webroot-missing',
    );
    assert.equal(spy.closed, 1);
  }));

test('drift is shown and overwritten only after ui says overwrite', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': 'a2\n' }, 'two');
    await repo.push('main');
    const files = { [at('a.txt')]: 'hotfix\n' };

    // Run 1: user skips the drift -> nothing written, declined lists it, no backup.
    const t1 = createMemoryTransport({ files });
    const spy1 = spyConnect(t1);
    const ui1 = createScriptedUi({ drift: { 'a.txt': 'skip' }, word: 'stage' });
    const r1 = await deploy({ repo, dataDir, spy: spy1, ui: ui1, rangeArg: `${c1}..${c2}` });
    assert.equal(r1.status, 'nothing');
    assert.deepEqual(r1.declined.map((i) => i.path), ['a.txt']);
    assert.deepEqual(mutatingOps(t1), []);
    assert.equal(t1.files.get(at('a.txt')).toString(), 'hotfix\n');
    assert.equal(ui1.calls.find(([n]) => n === 'showCheck')[1].items[0].category, 'drift');
    assert.equal(ui1.calls.some(([n]) => n === 'askConfirmWord'), false);
    assert.equal(spy1.closed, 1);
    assert.equal(await exists(path.join(dataDir, 'backups')), false);

    // Run 2: user looks at the diff, then overwrites.
    const t2 = createMemoryTransport({ files });
    const spy2 = spyConnect(t2);
    let diffs;
    const ui2 = createScriptedUi({
      drift: { 'a.txt': 'overwrite' },
      word: 'stage',
      onResolveDrift: async (item, ctx) => {
        diffs = await ctx.diff();
      },
    });
    const r2 = await deploy({ repo, dataDir, spy: spy2, ui: ui2, rangeArg: `${c1}..${c2}` });
    assert.equal(r2.status, 'done');
    assert.equal(t2.files.get(at('a.txt')).toString(), 'a2\n');
    assert.match(diffs.vsBefore, /^--- server$/m);
    assert.match(diffs.vsBefore, /^\+\+\+ base$/m);
    assert.match(diffs.vsBefore, /^-hotfix$/m);
    assert.match(diffs.vsBefore, /^\+a1$/m);
    assert.match(diffs.vsTarget, /^\+\+\+ target$/m);
    assert.match(diffs.vsTarget, /^\+a2$/m);

    const backup = await loadBackup({ dataDir, project: 'shop', ref: r2.backupId });
    const [entry] = backup.manifest.items;
    assert.equal(entry.decision, 'overwrite');
    assert.equal(entry.category, 'drift');
    assert.equal(entry.result, 'ok');
    assert.equal(await readFile(path.join(backup.dir, entry.backupFile), 'utf8'), 'hotfix\n');
  }));

test('drift with only line endings is overwritten without a question, backed up, counted in the report', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\nx\n', 'b.txt': 'b1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': 'a2\nx\n', 'b.txt': 'b2\n' }, 'two');
    await repo.push('main');
    // a.txt: the base with CRLF (no question); b.txt: other content with CRLF (asked)
    const t = createMemoryTransport({ files: { [at('a.txt')]: 'a1\r\nx\r\n', [at('b.txt')]: 'hotfix\r\n' } });
    const spy = spyConnect(t);
    let diffs;
    const ui = createScriptedUi({
      drift: { 'b.txt': 'overwrite' },
      word: 'stage',
      onResolveDrift: async (item, ctx) => {
        diffs = await ctx.diff();
      },
    });
    const r = await deploy({ repo, dataDir, spy, ui, rangeArg: `${c1}..${c2}` });
    assert.equal(r.status, 'done');
    assert.deepEqual(ui.calls.filter(([n]) => n === 'resolveDrift').map(([, i]) => i.path), ['b.txt']);
    assert.equal(diffs.eolAlso, true);
    assert.match(diffs.vsTarget, /^\+b2$/m);
    assert.equal(ui.calls.find(([n]) => n === 'askConfirmWord')[1].plan.eol, 1);
    assert.equal(t.files.get(at('a.txt')).toString(), 'a2\nx\n');

    const backup = await loadBackup({ dataDir, project: 'shop', ref: r.backupId });
    const a = backup.manifest.items.find((i) => i.path === 'a.txt');
    assert.equal(a.decision, 'eol-only');
    assert.equal(await readFile(path.join(backup.dir, a.backupFile), 'utf8'), 'a1\r\nx\r\n');
    assert.ok(renderResult(r, createT('en')).includes(createT('en')('report.eol-applied', { count: 1 })));
  }));

test('wrong confirm word: nothing written, no backup created', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n', 'd.txt': 'd\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': 'a2\n', 'd.txt': null }, 'two');
    await repo.push('main');
    const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1\n', [at('d.txt')]: 'd\n' } });
    const spy = spyConnect(transport);
    const ui = createScriptedUi({ confirmDeletes: true, word: 'prod' });

    const res = await deploy({ repo, dataDir, spy, ui, rangeArg: `${c1}..${c2}` });

    assert.equal(res.status, 'aborted');
    assert.equal(res.reason, 'word-mismatch');
    assert.equal(res.backupId, undefined);
    assert.deepEqual(transport.ops, []);
    assert.equal(transport.files.get(at('a.txt')).toString(), 'a1\n');
    assert.equal(transport.files.get(at('d.txt')).toString(), 'd\n');
    assert.equal(spy.closed, 1);
    assert.equal(await exists(path.join(dataDir, 'backups')), false);
  }));

test('content is taken from git objects, not working tree', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': 'committed\n', 'n.txt': 'new committed\n' }, 'two');
    await repo.push('main');
    await writeFile(path.join(repo.dir, 'a.txt'), 'dirty working tree\n');
    await writeFile(path.join(repo.dir, 'n.txt'), 'dirty new\n');
    const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1\n' } });
    const spy = spyConnect(transport);

    const res = await deploy({ repo, dataDir, spy, ui: createScriptedUi({ word: 'stage' }), rangeArg: `${c1}..${c2}` });

    assert.equal(res.status, 'done');
    assert.equal(transport.files.get(at('a.txt')).toString(), 'committed\n');
    assert.equal(transport.files.get(at('n.txt')).toString(), 'new committed\n');
  }));

test('reminders: module version bump with upgrade dir, template change', () =>
  withEnv(async ({ repo, dataDir }) => {
    const v = (ver) => `<?php\nclass Foo extends Module {\n  public function __construct() {\n    $this->version = '${ver}';\n  }\n}\n`;
    const base = {
      'modules/foo/foo.php': v('1.0.0'),
      'modules/foo/upgrade/upgrade-1.1.0.php': '<?php\n',
      'themes/x/a.tpl': '<p>old</p>\n',
      'readme.txt': 'r\n',
    };
    const c1 = await repo.commit(base, 'one');
    const c2 = await repo.commit({ 'modules/foo/foo.php': v('1.1.0'), 'themes/x/a.tpl': '<p>new</p>\n', 'readme.txt': 'r2\n' }, 'two');
    await repo.push('main');
    const files = {};
    for (const [p, c] of Object.entries(base)) files[at(p)] = c;
    const transport = createMemoryTransport({ files });
    const spy = spyConnect(transport);

    const res = await deploy({ repo, dataDir, spy, ui: createScriptedUi({ word: 'stage' }), rangeArg: `${c1}..${c2}` });

    assert.equal(res.status, 'done');
    assert.deepEqual(res.reminders, [
      { code: 'module-upgrade', module: 'foo' },
      { code: 'clear-cache', paths: ['themes/x/a.tpl'] },
    ]);
  }));

test('signal aborted before connecting returns aborted/signal without connecting', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': 'a2\n' }, 'two');
    await repo.push('main');
    const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1\n' } });
    const spy = spyConnect(transport);
    const ac = new AbortController();
    ac.abort();

    const res = await deploy({
      repo, dataDir, spy, ui: createScriptedUi({ word: 'stage' }), rangeArg: `${c1}..${c2}`, signal: ac.signal, applyConcurrency: 1,
    });

    assert.equal(res.status, 'aborted');
    assert.equal(res.reason, 'signal');
    assert.equal(spy.calls.length, 0);
    assert.deepEqual(transport.ops, []);
    assert.equal(await exists(path.join(dataDir, 'backups')), false);
  }));

test('aborted signal during check returns aborted/signal and closes transport', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': 'a2\n' }, 'two');
    await repo.push('main');
    const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1\n' } });
    const spy = spyConnect(transport);
    const ac = new AbortController();
    const connect = spy.connect;
    spy.connect = async (...args) => {
      const t = await connect(...args);
      ac.abort(); // Ctrl+C while connecting
      return t;
    };

    const res = await deploy({
      repo, dataDir, spy, ui: createScriptedUi({ word: 'stage' }), rangeArg: `${c1}..${c2}`, signal: ac.signal, applyConcurrency: 1,
    });

    assert.equal(res.status, 'aborted');
    assert.equal(res.reason, 'signal');
    assert.deepEqual(transport.ops, []);
    assert.equal(spy.closed, 1);
    assert.equal(await exists(path.join(dataDir, 'backups')), false);
  }));

// --- T11: recording order and best-effort recording ---

const stageDir = (dataDir) => path.join(dataDir, 'backups', 'shop', 'stage');
const readLog = async (dataDir) => (await readFile(path.join(dataDir, 'backups', 'shop', 'deploys.jsonl'), 'utf8'))
  .trim().split('\n').map((l) => JSON.parse(l));

test('originals and a started manifest exist before the first server mutation', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': 'a2\n' }, 'two');
    await repo.push('main');
    const seen = [];
    const transport = createMemoryTransport({
      files: { [at('a.txt')]: 'a1\n' },
      hooks: {
        beforeWrite: async () => {
          const [id] = await readdir(stageDir(dataDir));
          const dir = path.join(stageDir(dataDir), id);
          seen.push(await readFile(path.join(dir, 'originals', 'a.txt'), 'utf8'));
          seen.push(JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')).status);
        },
      },
    });
    const res = await deploy({
      repo, dataDir, spy: spyConnect(transport), ui: createScriptedUi({ word: 'stage' }), rangeArg: `${c1}..${c2}`,
    });
    assert.equal(res.status, 'done');
    assert.deepEqual(seen, ['a1\n', 'started']);
  }));

// Round 4 I5: per-action records go to journal.jsonl; the merged view (loadBackup) is checked.
test('manifest is updated after each action while the run goes on', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': 'a2\n', 'b.txt': 'b2\n' }, 'two');
    await repo.push('main');
    let snapshot = null;
    const transport = createMemoryTransport({
      files: { [at('a.txt')]: 'a1\n', [at('b.txt')]: 'b1\n' },
      hooks: {
        beforeWrite: async (p) => {
          if (!p.includes('.b.txt.')) return;
          const [id] = await readdir(stageDir(dataDir));
          snapshot = (await loadBackup({ dataDir, project: 'shop', ref: id })).manifest;
        },
      },
    });
    await deploy({
      repo, dataDir, spy: spyConnect(transport), ui: createScriptedUi({ word: 'stage' }), rangeArg: `${c1}..${c2}`,
      applyConcurrency: 1,
    });
    const byPath = Object.fromEntries(snapshot.items.map((i) => [i.path, i]));
    assert.equal(snapshot.status, 'started');
    assert.equal(byPath['a.txt'].result, 'ok');
    assert.equal(byPath['b.txt'].result, 'pending');
  }));

test('failing reminders do not fail a finished deploy', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'modules/foo/foo.php': "<?php $this->version = '1.0.0';\n" }, 'one');
    const c2 = await repo.commit({ 'modules/foo/foo.php': "<?php $this->version = '1.1.0';\n" }, 'two');
    await repo.push('main');
    const transport = createMemoryTransport({ files: { [at('modules/foo/foo.php')]: "<?php $this->version = '1.0.0';\n" } });
    const git = {
      ...repo.git,
      async treeHasPath() {
        throw new Error('git broke');
      },
    };
    const res = await runDeploy({
      git, config: makeConfig(), rangeArg: `${c1}..${c2}`, ui: createScriptedUi({ word: 'stage' }),
      connect: spyConnect(transport).connect, signal: new AbortController().signal, dataDir, now: () => NOW, user: 'deploy',
    });
    assert.equal(res.status, 'done');
    assert.deepEqual(res.reminders, []);
  }));

/** Turns manifest.json into a non-empty directory so the next rename onto it fails. */
async function breakManifest(dataDir) {
  const [id] = await readdir(stageDir(dataDir));
  const file = path.join(stageDir(dataDir), id, 'manifest.json');
  await rm(file);
  await mkdir(file);
  await writeFile(path.join(file, 'block'), 'x');
}

/** Turns journal.jsonl into a non-empty directory so the next append fails. */
async function breakJournal(dataDir) {
  const [id] = await readdir(stageDir(dataDir));
  const file = path.join(stageDir(dataDir), id, 'journal.jsonl');
  await rm(file, { force: true });
  await mkdir(file);
  await writeFile(path.join(file, 'block'), 'x');
}

test('N4: a manifest write failure mid-apply ends in a normal failed report with the backup id', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': 'a2\n', 'b.txt': 'b2\n' }, 'two');
    await repo.push('main');
    const transport = createMemoryTransport({
      files: { [at('a.txt')]: 'a1\n', [at('b.txt')]: 'b1\n' },
      hooks: {
        // round 4 I5: the per-action record is the journal now
        afterWrite: async (p) => {
          if (p.includes('.a.txt.')) await breakJournal(dataDir);
        },
      },
    });
    const res = await deploy({
      repo, dataDir, spy: spyConnect(transport), ui: createScriptedUi({ word: 'stage' }), rangeArg: `${c1}..${c2}`,
      applyConcurrency: 1,
    });
    assert.equal(res.status, 'failed');
    assert.equal(res.reason, 'manifest-write-failed');
    assert.ok(res.backupId);
    // the incremental manifest write failed: nothing more was changed, what was done is verified
    assert.equal(transport.files.get(at('b.txt')).toString(), 'b1\n');
    assert.deepEqual(res.apply.applied.map((a) => a.item.path), ['a.txt']);
    assert.equal(res.verify.ok, true);
    const log = await readLog(dataDir);
    assert.equal(log.length, 1);
    assert.equal(log[0].status, 'failed');

    const t = createT('en');
    const text = renderResult(res, t, { envName: 'stage' });
    assert.ok(text.includes(t('report.failed.manifest-write-failed', { detail: res.apply.manifestError })), text);
    assert.ok(text.includes(t('report.applied', { write: 1, delete: 0 })), text);
    assert.ok(text.includes(t('report.backup', { id: res.backupId, ref: `stage/${res.backupId}` })), text);
    assert.ok(!text.includes(t('cli.unexpected', { message: '' }).trim()), text);
  }));

test('a failing final manifest write does not hide a finished deploy', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': 'a2\n' }, 'two');
    await repo.push('main');
    const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1\n' } });
    const read = transport.read.bind(transport);
    let broken = false;
    transport.read = async (p) => {
      // the first read after the rename is verify's: break the manifest then
      if (!broken && transport.ops.some((o) => o.startsWith('rename '))) {
        broken = true;
        await breakManifest(dataDir);
      }
      return read(p);
    };
    const res = await deploy({
      repo, dataDir, spy: spyConnect(transport), ui: createScriptedUi({ word: 'stage' }), rangeArg: `${c1}..${c2}`,
    });
    assert.equal(res.status, 'done');
    assert.equal(transport.files.get(at('a.txt')).toString(), 'a2\n');
    assert.equal(res.recordErrors.length, 1);
    assert.equal(res.recordErrors[0].what, 'manifest');
    assert.equal(typeof res.recordErrors[0].detail, 'string');
    const log = await readLog(dataDir);
    assert.equal(log[0].status, 'done');
  }));

test('apply error marks result failed and records per-item results in manifest', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': 'a2\n', 'b.txt': 'b2\n' }, 'two');
    await repo.push('main');
    const transport = createMemoryTransport({
      files: { [at('a.txt')]: 'a1\n', [at('b.txt')]: 'b1\n' },
      hooks: {
        beforeWrite: async (p) => {
          if (p.includes('/.a.txt.ihadrop-tmp-')) {
            const err = new Error('EIO: disk');
            err.code = 'EIO';
            throw err;
          }
        },
      },
    });
    const spy = spyConnect(transport);

    const res = await deploy({ repo, dataDir, spy, ui: createScriptedUi({ word: 'stage' }), rangeArg: `${c1}..${c2}` });

    assert.equal(res.status, 'failed');
    assert.deepEqual(res.apply.errors.map((e) => [e.path, e.code]), [['a.txt', 'EIO']]);
    assert.equal(transport.files.get(at('b.txt')).toString(), 'b2\n');
    const backup = await loadBackup({ dataDir, project: 'shop', ref: res.backupId });
    assert.equal(backup.manifest.status, 'failed');
    const byPath = Object.fromEntries(backup.manifest.items.map((i) => [i.path, i]));
    assert.equal(byPath['a.txt'].result, 'error');
    assert.equal(byPath['a.txt'].backupFile, 'originals/a.txt');
    assert.equal(byPath['b.txt'].result, 'ok');
    const [logEntry] = (await readFile(path.join(dataDir, 'backups', 'shop', 'deploys.jsonl'), 'utf8'))
      .trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(logEntry.counts, { write: 1, delete: 0, errors: 1 });
    assert.equal(logEntry.status, 'failed');
  }));

test('abort during apply leaves unreached items pending in manifest', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': 'a2\n', 'b.txt': 'b2\n' }, 'two');
    await repo.push('main');
    const ac = new AbortController();
    const transport = createMemoryTransport({
      files: { [at('a.txt')]: 'a1\n', [at('b.txt')]: 'b1\n' },
      // Ctrl+C while b.txt is being uploaded (a.txt is done by then)
      hooks: { afterWrite: async (p) => (p.includes('.b.txt.') ? ac.abort() : undefined) },
    });
    const spy = spyConnect(transport);

    const res = await deploy({
      repo, dataDir, spy, ui: createScriptedUi({ word: 'stage' }), rangeArg: `${c1}..${c2}`, signal: ac.signal, applyConcurrency: 1,
    });

    assert.equal(res.status, 'aborted');
    assert.equal(res.apply.aborted, true);
    assert.deepEqual(res.apply.notAttempted, ['b.txt']);
    // what was changed before the Ctrl+C is still verified
    assert.deepEqual(res.verify, { ok: true, results: [{ path: 'a.txt', ok: true }] });
    assert.equal(res.reason, 'signal');
    const backup = await loadBackup({ dataDir, project: 'shop', ref: res.backupId });
    assert.equal(backup.manifest.status, 'aborted');
    const byPath = Object.fromEntries(backup.manifest.items.map((i) => [i.path, i]));
    assert.equal(byPath['a.txt'].result, 'ok');
    assert.equal(byPath['b.txt'].result, 'pending');
    assert.equal(byPath['b.txt'].backupFile, 'originals/b.txt');
    // the file being uploaded was not renamed into place, its temp file is gone
    assert.equal(transport.files.get(at('b.txt')).toString(), 'b1\n');
    assert.deepEqual([...transport.files.keys()].sort(), [at('a.txt'), at('b.txt')]);
    assert.equal(spy.closed, 1);
  }));

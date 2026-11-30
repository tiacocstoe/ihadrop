import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runDeploy } from '../../src/engine/deploy.js';
import { buildRollbackChanges, planRollback, runRollback } from '../../src/engine/rollback.js';
import { loadBackup } from '../../src/engine/backup.js';
import { IhadropError } from '../../src/errors.js';
import { makeRepo } from '../helpers/repo.js';
import { createMemoryTransport } from '../helpers/memory-transport.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';

const WEBROOT = '/var/www/example';
const NOW = new Date(2026, 10, 15, 12, 0, 0);
const at = (rel) => `${WEBROOT}/${rel}`;

function makeConfig(webroot = WEBROOT) {
  return {
    project: 'shop',
    localRoot: '.',
    exclude: [],
    env: {
      name: 'stage',
      host: 'example.com',
      port: 22,
      protocol: 'sftp',
      webroot,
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

function spyConnect(transport) {
  const spy = { calls: 0, closed: 0 };
  const origClose = transport.close.bind(transport);
  transport.close = async () => {
    spy.closed += 1;
    return origClose();
  };
  spy.connect = async () => {
    spy.calls += 1;
    return transport;
  };
  return spy;
}

async function deploy({ repo, dataDir, transport, ui, rangeArg, applyConcurrency }) {
  const spy = spyConnect(transport);
  return runDeploy({
    git: repo.git, config: makeConfig(), rangeArg, ui, connect: spy.connect,
    signal: new AbortController().signal, dataDir, now: () => NOW, user: 'deploy', applyConcurrency,
  });
}

function rollback({ dataDir, backup, transport, ui, config = makeConfig() }) {
  const spy = spyConnect(transport);
  return runRollback({
    config, backup, ui, connect: spy.connect, signal: new AbortController().signal,
    dataDir, now: () => NOW, user: 'deploy',
  }).then((res) => ({ res, spy }));
}

// a.txt a1->a2 (overwrite), del.txt deleted, new/n.txt added.
async function deployedSetup(repo, dataDir, { serverFiles } = {}) {
  const c1 = await repo.commit({ 'a.txt': 'a1\n', 'del.txt': 'gone\n' }, 'base');
  const c2 = await repo.commit({ 'a.txt': 'a2\n', 'del.txt': null, 'new/n.txt': 'n\n' }, 'feature');
  await repo.push('main');
  const transport = createMemoryTransport({
    files: serverFiles ?? { [at('a.txt')]: 'a1\n', [at('del.txt')]: 'gone\n' },
  });
  const res = await deploy({
    repo, dataDir, transport, rangeArg: `${c1}..${c2}`,
    ui: createScriptedUi({ confirmDeletes: true, word: 'stage' }),
  });
  assert.equal(res.status, 'done');
  const backup = await loadBackup({ dataDir, project: 'shop', ref: res.backupId });
  return { transport, backup, deployRes: res };
}

test('rollback restores overwritten, removes new and restores deleted files', () =>
  withEnv(async ({ repo, dataDir }) => {
    const { transport, backup } = await deployedSetup(repo, dataDir);
    assert.equal(transport.files.get(at('a.txt')).toString(), 'a2\n');

    const ui = createScriptedUi({ confirmDeletes: true, word: 'stage' });
    const { res, spy } = await rollback({ dataDir, backup, transport, ui });

    assert.equal(res.status, 'done');
    assert.deepEqual(res.unrestorable, []);
    assert.equal(transport.files.get(at('a.txt')).toString(), 'a1\n');
    assert.equal(transport.files.get(at('del.txt')).toString(), 'gone\n');
    assert.equal(transport.files.has(at('new/n.txt')), false);
    assert.equal(res.verify.ok, true);
    assert.equal(spy.closed, 1);
    assert.deepEqual(res.reminders, []);
    assert.deepEqual(ui.calls.find(([n]) => n === 'confirmDeletes')[1], ['new/n.txt']);
    assert.equal(ui.calls.find(([n]) => n === 'askConfirmWord')[1].word, 'stage');
    assert.equal(res.range, null);
  }));

test('rollback on a server without UTF-8 names skips non-ASCII paths with reason', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n', 'zażółć.txt': 'z1\n' }, 'base');
    const c2 = await repo.commit({ 'a.txt': 'a2\n', 'zażółć.txt': 'z2\n' }, 'change');
    await repo.push('main');
    const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1\n', [at('zażółć.txt')]: 'z1\n' } });
    const res = await deploy({
      repo, dataDir, transport, rangeArg: `${c1}..${c2}`, ui: createScriptedUi({ word: 'stage' }),
    });
    assert.equal(res.status, 'done');
    const backup = await loadBackup({ dataDir, project: 'shop', ref: res.backupId });

    const limited = createMemoryTransport({
      files: { [at('a.txt')]: 'a2\n', [at('zażółć.txt')]: 'z2\n' },
      pathSupported: (p) => /^[\x20-\x7e]*$/.test(p),
    });
    const ui = createScriptedUi({ word: 'stage' });
    const { res: rb } = await rollback({ dataDir, backup, transport: limited, ui });
    assert.equal(rb.status, 'done');
    assert.equal(limited.files.get(at('a.txt')).toString(), 'a1\n');
    assert.equal(limited.files.get(at('zażółć.txt')).toString(), 'z2\n');
    assert.deepEqual(rb.skipped, [{ path: 'zażółć.txt', reason: 'server-no-utf8' }]);
    assert.deepEqual(ui.calls.find(([n]) => n === 'showCheck')[1].skipped, [{ path: 'zażółć.txt', reason: 'server-no-utf8' }]);
  }));

test('restoring a deleted file whose target appears with an unknown mode: no chmod with it', () =>
  withEnv(async ({ repo, dataDir }) => {
    // the deploy deletes del.txt (mode 0640 known on that server, kept in the backup)
    const { backup } = await deployedSetup(repo, dataDir, {
      serverFiles: { [at('a.txt')]: 'a1\n', [at('del.txt')]: 'gone\n' },
    });
    const ftpLike = createMemoryTransport({
      files: { [at('a.txt')]: 'a2\n', [at('new/n.txt')]: 'n\n' },
      unknownModes: true,
      hooks: {
        // someone puts del.txt back by hand while the restore is uploading
        async afterWrite(p) {
          if (p.includes('del.txt.ihadrop-tmp')) ftpLike.files.set(at('del.txt'), Buffer.from('by hand\n'));
        },
      },
    });
    const ui = createScriptedUi({ confirmDeletes: true, word: 'stage', concurrent: { 'del.txt': 'overwrite' } });
    const { res } = await rollback({ dataDir, backup, transport: ftpLike, ui });
    assert.equal(res.status, 'done', JSON.stringify(res.apply?.errors));
    assert.equal(ftpLike.files.get(at('del.txt')).toString(), 'gone\n');
  }));

test('server changed after deploy is reported as drift in rollback', () =>
  withEnv(async ({ repo, dataDir }) => {
    const { transport, backup } = await deployedSetup(repo, dataDir);
    transport.files.set(at('a.txt'), Buffer.from('hotfix\n'));

    let diffs;
    const ui = createScriptedUi({
      drift: { 'a.txt': 'skip' },
      confirmDeletes: true,
      word: 'stage',
      onResolveDrift: async (item, ctx) => {
        diffs = await ctx.diff();
      },
    });
    const { res } = await rollback({ dataDir, backup, transport, ui });

    assert.equal(res.status, 'done');
    assert.deepEqual(res.declined.map((i) => i.path), ['a.txt']);
    assert.equal(transport.files.get(at('a.txt')).toString(), 'hotfix\n');
    assert.equal(transport.files.get(at('del.txt')).toString(), 'gone\n');
    assert.equal(diffs.vsBefore, null);
    assert.match(diffs.vsTarget, /^--- server$/m);
    assert.match(diffs.vsTarget, /^\+\+\+ target$/m);
    assert.match(diffs.vsTarget, /^-hotfix$/m);
    assert.match(diffs.vsTarget, /^\+a1$/m);
    const showCheck = ui.calls.find(([n]) => n === 'showCheck')[1];
    assert.equal(showCheck.items.find((i) => i.path === 'a.txt').category, 'drift');
  }));

test('rollback creates its own backup with kind rollback', () =>
  withEnv(async ({ repo, dataDir }) => {
    const { transport, backup, deployRes } = await deployedSetup(repo, dataDir);
    const ui = createScriptedUi({ confirmDeletes: true, word: 'stage' });
    const { res } = await rollback({ dataDir, backup, transport, ui });

    assert.notEqual(res.backupId, deployRes.backupId);
    const rb = await loadBackup({ dataDir, project: 'shop', ref: res.backupId });
    const m = rb.manifest;
    assert.equal(m.kind, 'rollback');
    assert.equal(m.of, backup.id);
    assert.equal('range' in m, false);
    assert.equal(m.status, 'done');
    assert.equal(m.user, 'deploy');
    assert.equal(m.host, 'example.com');
    assert.equal(m.webroot, WEBROOT);
    const byPath = Object.fromEntries(m.items.map((i) => [i.path, i]));
    assert.equal(byPath['a.txt'].remotePath, at('a.txt'));
    assert.equal(byPath['a.txt'].result, 'ok');
    assert.equal(await readFile(path.join(rb.dir, byPath['a.txt'].backupFile), 'utf8'), 'a2\n');
    assert.equal(byPath['new/n.txt'].op, 'delete');
    assert.equal(await readFile(path.join(rb.dir, byPath['new/n.txt'].backupFile), 'utf8'), 'n\n');

    const log = (await readFile(path.join(dataDir, 'backups', 'shop', 'deploys.jsonl'), 'utf8'))
      .trim().split('\n').map((l) => JSON.parse(l));
    const entry = log[log.length - 1];
    assert.equal(entry.kind, 'rollback');
    assert.equal(entry.of, backup.id);
    assert.equal('range' in entry, false);
    assert.deepEqual(entry.counts, { write: 2, delete: 1, errors: 0 });
  }));

test('rollback covers ok, error and pending actions but not skipped items', () =>
  withEnv(async ({ repo, dataDir }) => {
    const manifest = {
      webroot: WEBROOT,
      items: [
        { path: 'ok.txt', op: 'write', before: 'b1', target: 't1', serverBefore: 's1', backupFile: 'originals/ok.txt', result: 'ok' },
        { path: 'skipped.txt', op: null, before: 'b2', target: 't2', serverBefore: 's2', backupFile: null, result: 'skipped' },
        { path: 'err.txt', op: 'write', before: 'b3', target: 't3', serverBefore: 's3', backupFile: 'originals/err.txt', result: 'error' },
        { path: 'pend.txt', op: 'write', before: 'b4', target: 't4', serverBefore: 's4', backupFile: 'originals/pend.txt', result: 'pending' },
        { path: 'cskip.txt', op: 'write', before: 'b5', target: 't5', serverBefore: 's5', backupFile: 'originals/cskip.txt', result: 'skipped' },
      ],
    };
    const changes = buildRollbackChanges({ manifest, backupDir: '/nonexistent' });
    assert.deepEqual(changes.map((c) => c.path), ['ok.txt', 'err.txt', 'pend.txt']);
    assert.equal(changes[0].before, 't1');
    assert.equal(changes[0].target, 's1');
    assert.equal(changes[0].loadBefore, null);

    // End to end: a drift item the user skipped during deploy is not rolled back.
    const c1 = await repo.commit({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': 'a2\n', 'b.txt': 'b2\n' }, 'two');
    await repo.push('main');
    const transport = createMemoryTransport({ files: { [at('a.txt')]: 'hotfix\n', [at('b.txt')]: 'b1\n' } });
    const dres = await deploy({
      repo, dataDir, transport, rangeArg: `${c1}..${c2}`,
      ui: createScriptedUi({ drift: { 'a.txt': 'skip' }, word: 'stage' }),
    });
    assert.equal(dres.status, 'done');
    const backup = await loadBackup({ dataDir, project: 'shop', ref: dres.backupId });
    const ui = createScriptedUi({ word: 'stage' });
    const { res } = await rollback({ dataDir, backup, transport, ui });
    assert.equal(res.status, 'done');
    assert.deepEqual(res.items.map((i) => i.path), ['b.txt']);
    assert.equal(transport.files.get(at('a.txt')).toString(), 'hotfix\n');
    assert.equal(transport.files.get(at('b.txt')).toString(), 'b1\n');
  }));

test('webroot differing from the manifest is rejected before connecting', () =>
  withEnv(async ({ repo, dataDir }) => {
    const { transport, backup } = await deployedSetup(repo, dataDir);
    const before = transport.ops.length;
    const spy = spyConnect(transport);
    await assert.rejects(
      runRollback({
        config: makeConfig('/var/www/other'), backup, ui: createScriptedUi({ word: 'stage' }),
        connect: spy.connect, signal: new AbortController().signal, dataDir, now: () => NOW, user: 'deploy',
      }),
      (err) => err instanceof IhadropError && err.code === 'rollback-webroot-mismatch',
    );
    assert.equal(spy.calls, 0);
    assert.equal(transport.ops.length, before);
  }));

test('item with missing backup file is reported unrestorable and never written empty', () =>
  withEnv(async ({ repo, dataDir }) => {
    const { transport, backup } = await deployedSetup(repo, dataDir);
    const item = backup.manifest.items.find((i) => i.path === 'a.txt');
    item.backupFile = null;

    const ui = createScriptedUi({ confirmDeletes: true, word: 'stage' });
    const { res } = await rollback({ dataDir, backup, transport, ui });

    assert.deepEqual(res.unrestorable, ['a.txt']);
    assert.equal(res.status, 'failed'); // minor 3
    assert.equal(transport.files.get(at('a.txt')).toString(), 'a2\n');
    assert.equal(transport.files.get(at('del.txt')).toString(), 'gone\n');
    assert.deepEqual(res.items.map((i) => i.path).sort(), ['del.txt', 'new/n.txt']);
  }));

test('fix3 M7: a rollback failing on unrestorable files records failed in its manifest and log', () =>
  withEnv(async ({ repo, dataDir }) => {
    const { transport, backup } = await deployedSetup(repo, dataDir);
    backup.manifest.items.find((i) => i.path === 'a.txt').backupFile = null;

    const ui = createScriptedUi({ confirmDeletes: true, word: 'stage' });
    const { res } = await rollback({ dataDir, backup, transport, ui });
    assert.equal(res.status, 'failed');
    assert.equal(res.reason, 'unrestorable');

    const rb = await loadBackup({ dataDir, project: 'shop', ref: res.backupId });
    assert.equal(rb.manifest.status, 'failed');
    assert.deepEqual(rb.manifest.unrestorable, ['a.txt']);
    const log = (await readFile(path.join(dataDir, 'backups', 'shop', 'deploys.jsonl'), 'utf8'))
      .trim().split('\n').map((l) => JSON.parse(l));
    const entry = log[log.length - 1];
    assert.equal(entry.id, res.backupId);
    assert.equal(entry.status, 'failed');
  }));

test('fix3 M7: a deploy manifest carries no unrestorable field', () =>
  withEnv(async ({ repo, dataDir }) => {
    const { backup } = await deployedSetup(repo, dataDir);
    assert.equal('unrestorable' in backup.manifest, false);
  }));

test('minor 3: a rollback with only unrestorable items fails without connecting', () =>
  withEnv(async ({ repo, dataDir }) => {
    const { transport, backup } = await deployedSetup(repo, dataDir);
    const items = backup.manifest.items.map((i) => ({ ...i, backupFile: null }))
      .filter((i) => i.serverBefore !== null);
    const bk = { ...backup, manifest: { ...backup.manifest, items } };
    const { res, spy } = await rollback({ dataDir, backup: bk, transport, ui: createScriptedUi({ word: 'stage' }) });
    assert.deepEqual(res.unrestorable.sort(), ['a.txt', 'del.txt']);
    assert.equal(res.status, 'failed');
    assert.equal(spy.calls, 0);
  }));

test('nothing restorable returns nothing without connecting', () =>
  withEnv(async ({ dataDir }) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ihadrop-bk-'));
    try {
      const backup = { id: 'x', env: 'stage', dir, manifest: { webroot: WEBROOT, host: 'example.com', items: [] } };
      const transport = createMemoryTransport({ dirs: [WEBROOT] });
      const { res, spy } = await rollback({ dataDir, backup, transport, ui: createScriptedUi() });
      assert.equal(res.status, 'nothing');
      assert.deepEqual(res.unrestorable, []);
      assert.equal(spy.calls, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }));

test('manifest path escaping the webroot rejects the whole rollback as corrupt', () =>
  withEnv(async ({ repo, dataDir }) => {
    const { transport, backup } = await deployedSetup(repo, dataDir);
    for (const bad of ['../../etc/x', '/etc/x', 'a/../../x', 'a\\b', 'a//b', './a']) {
      const tampered = {
        ...backup,
        manifest: { ...backup.manifest, items: [...backup.manifest.items, { ...backup.manifest.items[0], path: bad }] },
      };
      const before = transport.ops.length;
      const spy = spyConnect(transport);
      await assert.rejects(
        runRollback({
          config: makeConfig(), backup: tampered, ui: createScriptedUi({ word: 'stage' }), connect: spy.connect,
          signal: new AbortController().signal, dataDir, now: () => NOW, user: 'deploy',
        }),
        (err) => err instanceof IhadropError && err.code === 'backup-manifest-corrupt'
          && err.params.path === path.join(backup.dir, 'manifest.json'),
        bad,
      );
      assert.equal(spy.calls, 0, bad);
      assert.equal(transport.ops.length, before, bad);
    }
  }));

test('backup from another env or host is rejected before connecting', () =>
  withEnv(async ({ repo, dataDir }) => {
    const { transport, backup } = await deployedSetup(repo, dataDir);
    const cases = [
      [{ ...backup, env: 'prod' }, { backupEnv: 'prod', env: 'stage', backupHost: 'example.com', host: 'example.com' }],
      [{ ...backup, manifest: { ...backup.manifest, host: 'other.example.com' } },
        { backupEnv: 'stage', env: 'stage', backupHost: 'other.example.com', host: 'example.com' }],
    ];
    for (const [bk, params] of cases) {
      const spy = spyConnect(transport);
      await assert.rejects(
        runRollback({
          config: makeConfig(), backup: bk, ui: createScriptedUi({ word: 'stage' }), connect: spy.connect,
          signal: new AbortController().signal, dataDir, now: () => NOW, user: 'deploy',
        }),
        (err) => err instanceof IhadropError && err.code === 'rollback-env-mismatch'
          && JSON.stringify(err.params) === JSON.stringify(params),
      );
      assert.equal(spy.calls, 0);
    }
  }));

test('manifest with inconsistent or non-hex oids is corrupt', () =>
  withEnv(async ({ repo, dataDir }) => {
    const { transport, backup } = await deployedSetup(repo, dataDir);
    const items = backup.manifest.items.map((i) => ({ ...i }));
    items[0].target = 'a'.repeat(64); // others are 40 hex
    for (const mutate of [(its) => its, (its) => { its[0].target = 'zz'; return its; }]) {
      const bk = { ...backup, manifest: { ...backup.manifest, items: mutate(items) } };
      const spy = spyConnect(transport);
      await assert.rejects(
        runRollback({
          config: makeConfig(), backup: bk, ui: createScriptedUi({ word: 'stage' }), connect: spy.connect,
          signal: new AbortController().signal, dataDir, now: () => NOW, user: 'deploy',
        }),
        (err) => err instanceof IhadropError && err.code === 'backup-manifest-corrupt',
      );
      assert.equal(spy.calls, 0);
    }
  }));

test('rollback works for a sha256 repository', async () => {
  const repo = await makeRepo({ objectFormat: 'sha256' });
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ihadrop-data-'));
  try {
    const { transport, backup } = await deployedSetup(repo, dataDir);
    assert.equal(backup.manifest.items[0].target.length, 64);
    const { res } = await rollback({
      dataDir, backup, transport, ui: createScriptedUi({ confirmDeletes: true, word: 'stage' }),
    });
    assert.equal(res.status, 'done');
    assert.equal(res.verify.ok, true);
    assert.equal(transport.files.get(at('a.txt')).toString(), 'a1\n');
  } finally {
    await repo.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('missing or escaping backup files are unrestorable before connecting', () =>
  withEnv(async ({ repo, dataDir }) => {
    const { transport, backup } = await deployedSetup(repo, dataDir);
    // del.txt: backup file deleted from disk
    await rm(path.join(backup.dir, 'originals', 'del.txt'));
    // a.txt: backupFile escapes the backup dir (relative, then absolute)
    for (const esc of ['../x', '/etc/passwd']) {
      const items = backup.manifest.items.map((i) => (i.path === 'a.txt' ? { ...i, backupFile: esc } : i));
      const bk = { ...backup, manifest: { ...backup.manifest, items } };
      const ui = createScriptedUi({ confirmDeletes: true, word: 'stage' });
      const { res } = await rollback({ dataDir, backup: bk, transport, ui });
      assert.deepEqual(res.unrestorable.sort(), ['a.txt', 'del.txt'], esc);
      // minor 3: the rest was restored, but the rollback is incomplete
      assert.equal(res.status, 'failed');
      assert.equal(res.verify.ok, true);
      assert.deepEqual(res.items.map((i) => i.path), ['new/n.txt']);
      // put n.txt back for the next iteration
      transport.files.set(at('new/n.txt'), Buffer.from('n\n'));
    }
    assert.equal(transport.files.get(at('a.txt')).toString(), 'a2\n');
    assert.equal(transport.files.has(at('del.txt')), false);
  }));

test('rollback with the signal already aborted does not connect', () =>
  withEnv(async ({ repo, dataDir }) => {
    const { transport, backup } = await deployedSetup(repo, dataDir);
    const before = transport.ops.length;
    const spy = spyConnect(transport);
    const ac = new AbortController();
    ac.abort();
    const res = await runRollback({
      config: makeConfig(), backup, ui: createScriptedUi({ confirmDeletes: true, word: 'stage' }),
      connect: spy.connect, signal: ac.signal, dataDir, now: () => NOW, user: 'deploy',
    });
    assert.equal(res.status, 'aborted');
    assert.equal(res.reason, 'signal');
    assert.equal(spy.calls, 0);
    assert.equal(transport.ops.length, before);
  }));

test('backupFile outside originals/ is unrestorable', () => {
  const manifest = {
    items: [
      { path: 'a.txt', op: 'write', before: null, target: 't', serverBefore: 's', backupFile: 'manifest.json', result: 'ok' },
      { path: 'b.txt', op: 'write', before: null, target: 't', serverBefore: 's', backupFile: 'originals/b.txt', result: 'ok' },
    ],
  };
  const plan = planRollback({ manifest, backupDir: '/nonexistent' });
  assert.deepEqual(plan.unrestorable, ['a.txt']);
  assert.deepEqual(plan.changes.map((c) => c.path), ['b.txt']);
});

// --- C1: rollback in the failure cases it exists for ---

/** Commits a1/b1 -> a2/b2 + new n.txt; server starts at the base. */
async function twoFileSetup(repo) {
  const c1 = await repo.commit({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' }, 'base');
  const c2 = await repo.commit({ 'a.txt': 'a2\n', 'b.txt': 'b2\n', 'n.txt': 'n\n' }, 'feature');
  await repo.push('main');
  return `${c1}..${c2}`;
}

test('crash mid-apply: rollback of the started manifest restores the replaced file, untouched ones are no-ops', () =>
  withEnv(async ({ repo, dataDir }) => {
    const rangeArg = await twoFileSetup(repo);
    let frozen;
    const hang = new Promise((resolve) => {
      frozen = resolve;
    });
    let snapshot = null;
    const transport = createMemoryTransport({
      files: { [at('a.txt')]: 'a1\n', [at('b.txt')]: 'b1\n' },
      hooks: {
        beforeWrite: async (p) => {
          if (!p.includes('.b.txt.')) return;
          // The process "dies" here: freeze the run and capture the server state.
          snapshot = new Map([...transport.files].map(([k, v]) => [k, Buffer.from(v)]));
          frozen();
          await new Promise(() => {});
        },
      },
    });
    // one file at a time: a.txt is done before b.txt starts
    deploy({
      repo, dataDir, transport, rangeArg, ui: createScriptedUi({ word: 'stage' }), applyConcurrency: 1,
    });
    await hang;

    const [id] = (await readdir(path.join(dataDir, 'backups', 'shop', 'stage')));
    const backup = await loadBackup({ dataDir, project: 'shop', ref: id });
    assert.equal(backup.manifest.status, 'started');
    // the incremental write recorded a.txt as done before b.txt started
    const byPath = Object.fromEntries(backup.manifest.items.map((i) => [i.path, i]));
    assert.equal(byPath['a.txt'].result, 'ok');
    assert.equal(byPath['a.txt'].serverBefore, byPath['a.txt'].before);
    assert.equal(byPath['a.txt'].backupFile, 'originals/a.txt');
    assert.equal(byPath['b.txt'].result, 'pending');
    assert.equal(byPath['n.txt'].result, 'pending');
    const server = createMemoryTransport({
      files: Object.fromEntries([...snapshot].map(([k, v]) => [k, v.toString()])),
    });
    assert.equal(server.files.get(at('a.txt')).toString(), 'a2\n');

    const ui = createScriptedUi({ confirmDeletes: true, word: 'stage' });
    const { res } = await rollback({ dataDir, backup, transport: server, ui });

    assert.equal(res.status, 'done');
    assert.equal(server.files.get(at('a.txt')).toString(), 'a1\n');
    assert.equal(server.files.get(at('b.txt')).toString(), 'b1\n');
    assert.equal(server.files.has(at('n.txt')), false);
    assert.equal(ui.calls.filter(([n]) => n === 'resolveDrift').length, 0);
    const cats = Object.fromEntries(res.items.map((i) => [i.path, i.category]));
    assert.deepEqual(cats, { 'a.txt': 'upload', 'b.txt': 'uploaded', 'n.txt': 'deleted' });
    assert.equal(res.verify.ok, true);
  }));

test('rollback after target-removed restores the old file from backup', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n' }, 'base');
    const c2 = await repo.commit({ 'a.txt': 'a2\n' }, 'feature');
    await repo.push('main');
    const base = createMemoryTransport({ files: { [at('a.txt')]: 'a1\n' }, failRename: true });
    let renames = 0;
    const transport = {
      ...base,
      async rename(f, t) {
        renames += 1;
        if (renames >= 2) throw Object.assign(new Error('rename broke'), { code: 'EIO' });
        return base.rename(f, t);
      },
      async write(p, buf, opts) {
        if (p === at('a.txt')) throw Object.assign(new Error('write broke'), { code: 'ENOSPC' });
        return base.write(p, buf, opts);
      },
    };
    const dres = await deploy({
      repo, dataDir, transport, rangeArg: `${c1}..${c2}`, ui: createScriptedUi({ word: 'stage' }),
    });
    assert.equal(dres.status, 'failed');
    assert.equal(dres.apply.errors[0].code, 'target-removed');
    assert.equal(base.files.has(at('a.txt')), false);

    const backup = await loadBackup({ dataDir, project: 'shop', ref: dres.backupId });
    const server = createMemoryTransport({ dirs: [WEBROOT] });
    const ui = createScriptedUi({ drift: { 'a.txt': 'overwrite' }, word: 'stage' });
    const { res } = await rollback({ dataDir, backup, transport: server, ui });
    assert.equal(res.status, 'done');
    assert.equal(server.files.get(at('a.txt')).toString(), 'a1\n');
  }));

// --- C2: concurrent change overwritten during deploy, then rolled back ---

function concurrentUi(mutate, script) {
  const ui = createScriptedUi(script);
  const orig = ui.askConfirmWord.bind(ui);
  ui.askConfirmWord = async (arg) => {
    mutate();
    return orig(arg);
  };
  return ui;
}

test('C2a: created concurrently and overwritten -> rollback restores the concurrent content', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'x.txt': 'x\n' }, 'base');
    const c2 = await repo.commit({ 'a.txt': 'a2\n' }, 'feature');
    await repo.push('main');
    const transport = createMemoryTransport({ dirs: [WEBROOT] });
    const ui = concurrentUi(() => transport.files.set(at('a.txt'), Buffer.from('concurrent\n')),
      { word: 'stage', concurrent: { 'a.txt': 'overwrite' } });
    const dres = await deploy({ repo, dataDir, transport, rangeArg: `${c1}..${c2}`, ui });
    assert.equal(dres.status, 'done');

    const backup = await loadBackup({ dataDir, project: 'shop', ref: dres.backupId });
    const { res } = await rollback({
      dataDir, backup, transport, ui: createScriptedUi({ confirmDeletes: true, word: 'stage' }),
    });
    assert.equal(res.status, 'done');
    assert.equal(transport.files.get(at('a.txt')).toString(), 'concurrent\n');
    assert.equal(res.verify.ok, true);
  }));

test('C2b: modified concurrently and overwritten -> rollback restores the refreshed backup and verifies', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n' }, 'base');
    const c2 = await repo.commit({ 'a.txt': 'a2\n' }, 'feature');
    await repo.push('main');
    const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1\n' } });
    const ui = concurrentUi(() => transport.files.set(at('a.txt'), Buffer.from('hotfix\n')),
      { word: 'stage', concurrent: { 'a.txt': 'overwrite' } });
    const dres = await deploy({ repo, dataDir, transport, rangeArg: `${c1}..${c2}`, ui });
    assert.equal(dres.status, 'done');

    const backup = await loadBackup({ dataDir, project: 'shop', ref: dres.backupId });
    const { res } = await rollback({ dataDir, backup, transport, ui: createScriptedUi({ word: 'stage' }) });
    assert.equal(res.status, 'done');
    assert.equal(transport.files.get(at('a.txt')).toString(), 'hotfix\n');
    assert.equal(res.verify.ok, true);
  }));

test('C2c: vanished concurrently then written -> rollback deletes it', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n' }, 'base');
    const c2 = await repo.commit({ 'a.txt': 'a2\n' }, 'feature');
    await repo.push('main');
    const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1\n' }, dirs: [WEBROOT] });
    const ui = concurrentUi(() => transport.files.delete(at('a.txt')),
      { word: 'stage', concurrent: { 'a.txt': 'overwrite' } });
    const dres = await deploy({ repo, dataDir, transport, rangeArg: `${c1}..${c2}`, ui });
    assert.equal(dres.status, 'done');

    const backup = await loadBackup({ dataDir, project: 'shop', ref: dres.backupId });
    const { res } = await rollback({
      dataDir, backup, transport, ui: createScriptedUi({ confirmDeletes: true, word: 'stage' }),
    });
    assert.deepEqual(res.unrestorable, []);
    assert.equal(res.status, 'done');
    assert.equal(transport.files.has(at('a.txt')), false);
  }));

test('minor 2: the refreshed backup is recorded before the mutation (crash right after the rename)', () =>
  withEnv(async ({ repo, dataDir }) => {
    const c1 = await repo.commit({ 'a.txt': 'a1\n' }, 'base');
    const c2 = await repo.commit({ 'a.txt': 'a2\n' }, 'feature');
    await repo.push('main');
    let snapshot = null;
    const transport = createMemoryTransport({
      files: { [at('a.txt')]: 'a1\n' },
      hooks: {
        beforeWrite: async () => {
          // what is on disk when the server starts being changed
          const [id] = await readdir(path.join(dataDir, 'backups', 'shop', 'stage'));
          const file = path.join(dataDir, 'backups', 'shop', 'stage', id, 'manifest.json');
          // round 4 I5: the refresh is a journal line written before the mutation
          const journal = path.join(path.dirname(file), 'journal.jsonl');
          snapshot = { id, file, text: await readFile(file, 'utf8'), journal, journalText: await readFile(journal, 'utf8') };
        },
      },
    });
    const ui = concurrentUi(() => transport.files.set(at('a.txt'), Buffer.from('hotfix\n')),
      { word: 'stage', concurrent: { 'a.txt': 'overwrite' } });
    const dres = await deploy({ repo, dataDir, transport, rangeArg: `${c1}..${c2}`, ui });
    assert.equal(dres.status, 'done');

    // the process died right after the rename
    await writeFile(snapshot.file, snapshot.text);
    await writeFile(snapshot.journal, snapshot.journalText);
    assert.match(snapshot.journalText, /"result":"pending"/);
    const backup = await loadBackup({ dataDir, project: 'shop', ref: snapshot.id });
    const { res } = await rollback({ dataDir, backup, transport, ui: createScriptedUi({ word: 'stage' }) });
    assert.deepEqual(res.apply.errors, []);
    assert.equal(res.status, 'done');
    assert.equal(transport.files.get(at('a.txt')).toString(), 'hotfix\n');
  }));

test('rollback of a rollback restores the deployed state', () =>
  withEnv(async ({ repo, dataDir }) => {
    const { transport, backup } = await deployedSetup(repo, dataDir);
    const ui1 = createScriptedUi({ confirmDeletes: true, word: 'stage' });
    const { res: r1 } = await rollback({ dataDir, backup, transport, ui: ui1 });
    assert.equal(r1.status, 'done');
    const rb = await loadBackup({ dataDir, project: 'shop', ref: r1.backupId });

    const ui2 = createScriptedUi({ confirmDeletes: true, word: 'stage' });
    const { res: r2 } = await rollback({ dataDir, backup: rb, transport, ui: ui2 });
    assert.equal(r2.status, 'done');
    assert.equal(transport.files.get(at('a.txt')).toString(), 'a2\n');
    assert.equal(transport.files.has(at('del.txt')), false);
    assert.equal(transport.files.get(at('new/n.txt')).toString(), 'n\n');
    const rb2 = await loadBackup({ dataDir, project: 'shop', ref: r2.backupId });
    assert.equal(rb2.manifest.of, rb.id);
  }));

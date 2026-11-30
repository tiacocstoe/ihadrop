import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runDeploy } from '../../src/engine/deploy.js';
import { lastDeployedHead, readDeployLog } from '../../src/engine/backup.js';
import { renderCheck } from '../../src/cli/render.js';
import { createT } from '../../src/i18n/index.js';
import { makeRepo } from '../helpers/repo.js';
import { createMemoryTransport } from '../helpers/memory-transport.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const deployEntry = (id, head, extra = {}) => ({ id, env: 'stage', kind: 'deploy', status: 'done', range: { base: 'x', head }, ...extra });

test('lastDeployedHead: last done deploy of the environment, rollbacks undo theirs', () => {
  assert.equal(lastDeployedHead([], 'stage'), null);
  assert.equal(lastDeployedHead([deployEntry('1', A), deployEntry('2', B)], 'stage'), B);
  assert.equal(lastDeployedHead([deployEntry('1', A), deployEntry('2', B, { env: 'prod' })], 'stage'), A);
  assert.equal(lastDeployedHead([deployEntry('1', A), deployEntry('2', B, { status: 'failed' })], 'stage'), A);
  const rollback = { id: '3', env: 'stage', kind: 'rollback', status: 'done', of: '2' };
  assert.equal(lastDeployedHead([deployEntry('1', A), deployEntry('2', B), rollback], 'stage'), A);
  assert.equal(lastDeployedHead([deployEntry('1', A), deployEntry('2', B), { ...rollback, status: 'failed' }], 'stage'), B);
  // a head that is not an object id is never handed to git
  assert.equal(lastDeployedHead([deployEntry('1', '--evil')], 'stage'), null);
});

test('readDeployLog: missing file is empty, broken lines are left out', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ihadrop-gap-'));
  try {
    assert.deepEqual(await readDeployLog({ dataDir, project: 'shop' }), []);
    await mkdir(path.join(dataDir, 'backups', 'shop'), { recursive: true });
    await writeFile(path.join(dataDir, 'backups', 'shop', 'deploys.jsonl'), '{"id":"1"}\n[1]\n{"id":"2"}\n{"id":"3');
    assert.deepEqual(await readDeployLog({ dataDir, project: 'shop' }), [{ id: '1' }, { id: '2' }]);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('deploy reports a gap between the last logged deployment and the range start', async () => {
  const repo = await makeRepo();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ihadrop-gap-'));
  try {
    const c0 = await repo.commit({ 'keep.txt': 'k\n' }, 'c0');
    const c1 = await repo.commit({ 'f1.txt': '1\n' }, 'c1');
    const c2 = await repo.commit({ 'f2.txt': '2\n' }, 'c2');
    const c3 = await repo.commit({ 'f3.txt': '3\n' }, 'c3');
    const c4 = await repo.commit({ 'f4.txt': '4\n' }, 'c4');
    await repo.push('main');
    const transport = createMemoryTransport({ files: { '/var/www/example/keep.txt': 'k\n' } });
    const config = {
      project: 'shop',
      localRoot: '.',
      exclude: [],
      env: { name: 'stage', host: 'example.com', port: 22, protocol: 'sftp', webroot: '/var/www/example', branch: 'main', confirmWord: 'stage', username: 'deploy' },
    };
    const run = async (rangeArg) => {
      const ui = createScriptedUi({ word: 'stage' });
      const res = await runDeploy({
        git: repo.git, config, rangeArg, ui, connect: async () => transport, signal: new AbortController().signal,
        dataDir, now: () => new Date(2026, 10, 15, 12, 0, 0), user: 'deploy',
      });
      assert.equal(res.status, 'done');
      return { res, shown: ui.calls.find(([n]) => n === 'showCheck')[1] };
    };

    assert.equal((await run(`${c0}..${c1}`)).res.gap, undefined); // no log yet
    assert.equal((await run(`${c1}..${c2}`)).res.gap, undefined); // continues where the last one ended
    const gapped = await run(`${c3}..${c4}`); // c2..c3 was never deployed
    assert.deepEqual(gapped.res.gap, { lastHead: c2, base: c3, commits: 1 });
    assert.deepEqual(gapped.shown.gap, gapped.res.gap);
    const text = renderCheck(gapped.shown, createT('en'));
    assert.ok(text.includes(c2.slice(0, 10)) && text.includes('possible gap'), text);
    // an overlapping (older) range is not a gap
    assert.equal((await run(`${c2}..${c3}`)).res.gap, undefined);
  } finally {
    await repo.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

const shopConfig = {
  project: 'shop',
  localRoot: '.',
  exclude: [],
  env: { name: 'stage', host: 'example.com', port: 22, protocol: 'sftp', webroot: '/var/www/example', branch: 'main', confirmWord: 'stage', username: 'deploy' },
};

/** Runs a deploy with no range argument; the scripted UI aborts at the range question. */
async function rangeQuestion(repo, dataDir) {
  const ui = createScriptedUi({ word: 'stage' });
  const res = await runDeploy({
    git: repo.git, config: shopConfig, ui, connect: async () => createMemoryTransport({ files: {} }),
    signal: new AbortController().signal, dataDir, now: () => new Date(2026, 10, 15, 12, 0, 0), user: 'deploy',
  });
  assert.equal(res.status, 'aborted');
  return ui.calls.find(([n]) => n === 'chooseRange')[1];
}

test('runDeploy passes the last deployed head from deploys.jsonl to chooseRange', async () => {
  const repo = await makeRepo();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ihadrop-gap-'));
  try {
    const c0 = await repo.commit({ 'a.txt': '0\n' }, 'c0');
    const c1 = await repo.commit({ 'a.txt': '1\n' }, 'c1');
    await repo.push('main');
    await mkdir(path.join(dataDir, 'backups', 'shop'), { recursive: true });
    await writeFile(path.join(dataDir, 'backups', 'shop', 'deploys.jsonl'), `${JSON.stringify(deployEntry('1', c0))}\n`);
    const arg = await rangeQuestion(repo, dataDir);
    assert.equal(arg.lastHead, c0);
    assert.equal(arg.suggestion.arg, `${c0}..${c1}`);
  } finally {
    await repo.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('an unreadable deploys.jsonl means no suggestion, not an error', async () => {
  const repo = await makeRepo();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ihadrop-gap-'));
  try {
    await repo.commit({ 'a.txt': '0\n' }, 'c0');
    await repo.push('main');
    await mkdir(path.join(dataDir, 'backups', 'shop', 'deploys.jsonl'), { recursive: true }); // a directory
    const arg = await rangeQuestion(repo, dataDir);
    assert.equal(arg.lastHead, null);
    assert.equal(arg.suggestion, null);
  } finally {
    await repo.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

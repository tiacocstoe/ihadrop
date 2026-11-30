import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp, rm, readFile, stat, writeFile, mkdir,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fetchPaths, FETCH_PATHS_MAX } from '../../src/engine/scan.js';
import { fetchDir, saveScan } from '../../src/engine/scan-store.js';
import { IhadropError } from '../../src/errors.js';
import { createMemoryTransport } from '../helpers/memory-transport.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';

const WEBROOT = '/var/www/example';
const NOW = new Date(2026, 10, 20, 12, 0, 0);
const at = (rel) => `${WEBROOT}/${rel}`;
const SHELL = '<?php\n// x\nfoo();\n';
const INFO = '<?php phpinfo();\n';

function makeConfig(protocol = 'sftp') {
  return {
    project: 'shop',
    localRoot: '.',
    exclude: [],
    env: {
      name: 'stage', host: 'example.com', port: 22, protocol, webroot: WEBROOT, branch: 'main', confirmWord: 'stage', username: 'deploy',
    },
  };
}

function setup({ files = { [at('shell.php')]: SHELL, [at('tools/info.php')]: INFO }, symlinks = {} } = {}) {
  const state = { connected: 0, closed: 0, connectedAtQuestion: null };
  state.transport = createMemoryTransport({ files, symlinks, dirs: [WEBROOT] });
  const origClose = state.transport.close.bind(state.transport);
  state.transport.close = async () => {
    state.closed += 1;
    return origClose();
  };
  state.connect = async () => {
    state.connected += 1;
    return state.transport;
  };
  return state;
}

async function withData(fn, { saved = true } = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ihadrop-fetch-'));
  try {
    let scanId = null;
    if (saved) {
      ({ id: scanId } = await saveScan({
        dataDir,
        project: 'shop',
        env: 'stage',
        now: new Date(2026, 10, 20, 10, 0, 0),
        data: { findings: [{ path: 'shell.php', categories: ['hidden-php', 'php-outside-git'], patterns: [] }], recent: [], counts: {} },
      }));
    }
    await fn({ dataDir, scanId });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

function run({
  dataDir, state, ui, paths, config = makeConfig(), signal = new AbortController().signal,
}) {
  return fetchPaths({
    config, ui, connect: state.connect, signal, dataDir, now: () => NOW, paths,
  });
}

const yes = (state) => createScriptedUi({
  fetchPaths: () => {
    state.connectedAtQuestion = state.connected;
    return true;
  },
});

test('fetch paths: asks before connecting, then reads the named files from the server into the last scan directory', () => withData(async ({ dataDir, scanId }) => {
  const state = setup();
  const ui = yes(state);
  const res = await run({
    dataDir, state, ui, paths: ['shell.php', './tools/info.php', `${WEBROOT}/gone.php`, 'shell.php'],
  });
  assert.equal(state.connectedAtQuestion, 0);
  const q = ui.calls.find(([n]) => n === 'confirmFetchPaths')[1];
  assert.equal(q.scanId, scanId);
  assert.deepEqual(q.items, [
    { path: 'shell.php', categories: ['hidden-php', 'php-outside-git'] },
    { path: 'tools/info.php', categories: null },
    { path: 'gone.php', categories: null },
  ]);
  const dir = fetchDir({ dataDir, project: 'shop', env: 'stage', id: scanId });
  assert.equal(res.status, 'done');
  assert.equal(res.scanId, scanId);
  assert.deepEqual(res.fetched, { dir, files: 2, skipped: [{ path: 'gone.php', reason: 'gone' }] });
  assert.equal(await readFile(path.join(dir, 'files', 'tools', 'info.php'), 'utf8'), INFO);
  assert.equal((await stat(path.join(dir, 'files', 'shell.php'))).mode & 0o777, 0o600);
  const lines = (await readFile(path.join(dir, 'fetched.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.path, l.result, l.categories]), [
    ['shell.php', 'fetched', ['hidden-php', 'php-outside-git']],
    ['tools/info.php', 'fetched', null],
    ['gone.php', 'gone', null],
  ]);
  assert.equal(lines[0].at, NOW.toISOString());
  assert.equal(state.closed, 1);
}));

test('fetch paths: a second fetch of the same file keeps the first copy', () => withData(async ({ dataDir, scanId }) => {
  const dir = fetchDir({ dataDir, project: 'shop', env: 'stage', id: scanId });
  await mkdir(path.join(dir, 'files'), { recursive: true });
  await writeFile(path.join(dir, 'files', 'shell.php'), 'first');
  const state = setup();
  const res = await run({ dataDir, state, ui: yes(state), paths: ['shell.php'] });
  assert.deepEqual(res.fetched.skipped, [{ path: 'shell.php', reason: 'local-conflict' }]);
  assert.equal(await readFile(path.join(dir, 'files', 'shell.php'), 'utf8'), 'first');
}));

test('fetch paths: a symlink is never read', () => withData(async ({ dataDir }) => {
  const state = setup({ files: {}, symlinks: { [at('link.php')]: '/etc/passwd' } });
  const res = await run({ dataDir, state, ui: yes(state), paths: ['link.php'] });
  assert.deepEqual(res.fetched.skipped, [{ path: 'link.php', reason: 'not-a-file' }]);
}));

test('fetch paths: declined or no answer connects to nothing and writes nothing', () => withData(async ({ dataDir, scanId }) => {
  for (const answer of [false, undefined]) {
    const state = setup();
    const res = await run({ dataDir, state, ui: createScriptedUi({ fetchPaths: answer }), paths: ['shell.php'] });
    assert.equal(res.status, 'aborted');
    assert.equal(res.reason, 'user');
    assert.equal(state.connected, 0);
  }
  await assert.rejects(stat(fetchDir({ dataDir, project: 'shop', env: 'stage', id: scanId })), { code: 'ENOENT' });
}));

test('fetch paths: Ctrl+C before the question ends without asking or connecting', () => withData(async ({ dataDir }) => {
  const state = setup();
  const ac = new AbortController();
  ac.abort();
  const ui = yes(state);
  const res = await run({ dataDir, state, ui, paths: ['shell.php'], signal: ac.signal });
  assert.equal(res.reason, 'signal');
  assert.equal(ui.calls.some(([n]) => n === 'confirmFetchPaths'), false);
  assert.equal(state.connected, 0);
}));

test('fetch paths: refused before anything without a saved scan, over FTP, with an unsafe path or too many paths', async () => {
  await withData(async ({ dataDir }) => {
    const state = setup();
    await assert.rejects(run({ dataDir, state, ui: yes(state), paths: ['shell.php'] }),
      (err) => err instanceof IhadropError && err.code === 'fetch-needs-scan' && err.params.env === 'stage');
    assert.equal(state.connected, 0);
  }, { saved: false });
  await withData(async ({ dataDir }) => {
    const state = setup();
    await assert.rejects(run({ dataDir, state, ui: yes(state), paths: ['shell.php'], config: makeConfig('ftp') }),
      (err) => err instanceof IhadropError && err.code === 'scan-needs-sftp');
    for (const bad of ['../x.php', '/etc/passwd', 'a//b.php', '', 'a\\b.php']) {
      await assert.rejects(run({ dataDir, state, ui: yes(state), paths: [bad] }),
        (err) => err instanceof IhadropError && err.code === 'fetch-path-invalid' && err.params.path === bad, bad);
    }
    const many = Array.from({ length: FETCH_PATHS_MAX + 1 }, (_, i) => `f${i}.php`);
    await assert.rejects(run({ dataDir, state, ui: yes(state), paths: many }),
      (err) => err instanceof IhadropError && err.code === 'fetch-too-many' && err.params.max === FETCH_PATHS_MAX);
    assert.equal(state.connected, 0);
  });
});

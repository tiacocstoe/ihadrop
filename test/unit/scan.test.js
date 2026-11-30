import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp, readFile, rm, stat, writeFile, mkdir, access,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AUDIT_SCRIPT_NAME } from '../../src/engine/audit.js';
import { runScan } from '../../src/engine/scan.js';
import { pendingScripts } from '../../src/engine/audit-store.js';
import { fetchDir, loadLatestScan, writeAccepted } from '../../src/engine/scan-store.js';
import { IhadropError } from '../../src/errors.js';
import { gitBlobId } from '../../src/hash.js';
import { makeRepo } from '../helpers/repo.js';
import { createMemoryTransport } from '../helpers/memory-transport.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';

const WEBROOT = '/var/www/example';
const PARENT_SCRIPT = `/var/www/${AUDIT_SCRIPT_NAME}`;
const NOW = new Date(2026, 10, 16, 12, 0, 0);
const OLD = Math.floor(NOW.getTime() / 1000) - 100 * 86400;
const FRESH = Math.floor(NOW.getTime() / 1000) - 86400;
const at = (rel) => `${WEBROOT}/${rel}`;
const H = (s) => gitBlobId(Buffer.from(s), 'sha1');
const BIG = 5 * 1024 * 1024 + 1;

const GIT_INDEX = '<?php // shop\n';
const SHELL = '<?php\n// x\nfoo();\n';
const ACCEPTED = '<?php // ours\n';
const IMG_PHP = 'GIF89a<?php x();';

function makeConfig(protocol = 'sftp') {
  return {
    project: 'shop',
    localRoot: '.',
    exclude: [],
    env: {
      name: 'stage', host: 'example.com', port: protocol === 'sftp' ? 22 : 21, protocol, webroot: WEBROOT,
      branch: 'main', confirmWord: 'stage', username: 'deploy',
    },
  };
}

/** NUL-separated scan-only output as the PHP script prints it with --scan --no-manifest. */
function scanOutput(records) {
  const parts = [];
  for (const r of records) {
    parts.push('S', r.path, String(r.size), String(r.mtime), r.hash ?? '-', r.flags ?? '');
  }
  parts.push('END', String(records.length));
  return Buffer.from(`${parts.join('\0')}\0`);
}

const ok = (stdout) => ({ code: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) });

const RECORDS = [
  { path: 'index.php', size: GIT_INDEX.length, mtime: OLD, hash: H(GIT_INDEX) },
  { path: 'shell.php', size: SHELL.length, mtime: FRESH, hash: H(SHELL), flags: 'eval-decode@3' },
  { path: 'acc.php', size: ACCEPTED.length, mtime: OLD, hash: H(ACCEPTED) },
  { path: 'big.php', size: BIG, mtime: OLD, hash: H('big') },
  { path: 'img/a.jpg', size: 10, mtime: OLD, flags: 'eval-decode@1' },
  { path: 'img/b.jpg', size: IMG_PHP.length, mtime: OLD, flags: 'php-in-image' },
];

const SERVER_FILES = {
  [at('index.php')]: GIT_INDEX,
  [at('shell.php')]: SHELL,
  [at('acc.php')]: ACCEPTED,
  [at('big.php')]: 'big',
  [at('img/a.jpg')]: 'jpegdata!!',
  [at('img/b.jpg')]: IMG_PHP,
};

function setup({
  records = RECORDS, files = SERVER_FILES, symlinks = {}, onRun,
} = {}) {
  const state = { calls: [], closed: 0, reads: [] };
  state.transport = createMemoryTransport({
    files,
    symlinks,
    dirs: [WEBROOT],
    exec: async (argv, opts) => {
      state.calls.push({ argv, opts });
      if (argv[0] === 'echo') return ok('ihadrop-exec-ok\n');
      if (onRun) return onRun(argv, opts);
      return { code: 0, stdout: scanOutput(records), stderr: Buffer.alloc(0) };
    },
  });
  const origRead = state.transport.read.bind(state.transport);
  state.transport.read = async (p) => {
    state.reads.push(p);
    return origRead(p);
  };
  const origClose = state.transport.close.bind(state.transport);
  state.transport.close = async () => {
    state.closed += 1;
    return origClose();
  };
  state.connected = 0;
  state.connect = async () => {
    state.connected += 1;
    return state.transport;
  };
  return state;
}

async function withEnv(fn) {
  const repo = await makeRepo();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ihadrop-scan-'));
  try {
    await repo.commit({ 'index.php': GIT_INDEX, 'a.txt': 'a1\n' }, 'first');
    await repo.push('main');
    await fn({ repo, dataDir });
  } finally {
    await repo.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
}

function scan({
  repo, dataDir, state, ui, config = makeConfig(), signal = new AbortController().signal, fetch = false,
}) {
  return runScan({
    git: repo.git, config, ui, connect: state.connect, signal, dataDir, now: () => NOW, sinceDays: 14, fetch,
  });
}

const accept = (dataDir) => writeAccepted({
  dataDir, project: 'shop', env: 'stage', entries: [{ path: 'acc.php', hash: H(ACCEPTED), acceptedAt: NOW.toISOString() }],
});
const runCall = (state) => state.calls.find((c) => c.argv[0] !== 'echo');
const writesOf = (state) => state.transport.ops.filter((o) => o.startsWith('write'));
const exists = (p) => access(p).then(() => true, () => false);
const modeOf = async (p) => (await stat(p)).mode & 0o777;

for (const protocol of ['ftp', 'ftps']) {
  test(`${protocol} environment: scan-needs-sftp before connecting`, () => withEnv(async ({ repo, dataDir }) => {
    const state = setup();
    await assert.rejects(
      scan({ repo, dataDir, state, ui: createScriptedUi({}), config: makeConfig(protocol) }),
      (err) => err instanceof IhadropError && err.code === 'scan-needs-sftp'
        && err.params.env === 'stage' && err.params.protocol === protocol.toUpperCase(),
    );
    assert.equal(state.connected, 0);
  }));
}

test('mode question after the probe and before consent; no answer uploads nothing', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup();
  const ui = createScriptedUi({ scanMode: null, auditScript: true });
  const res = await scan({ repo, dataDir, state, ui });
  assert.equal(res.status, 'aborted');
  assert.equal(res.reason, 'user');
  assert.equal(res.cleanup, 'not-needed');
  assert.deepEqual(state.transport.ops, []);
  assert.deepEqual(state.calls.map((c) => c.argv[0]), ['echo']);
  assert.deepEqual(ui.calls.map(([n]) => n), ['chooseScanMode']);
  assert.equal(state.closed, 1);
}));

test('Ctrl+C at the mode question: aborted by signal, nothing uploaded', () => withEnv(async ({ repo, dataDir }) => {
  const ac = new AbortController();
  const state = setup();
  const ui = createScriptedUi({ auditScript: true });
  ui.chooseScanMode = async () => {
    ac.abort();
    return null;
  };
  const res = await scan({ repo, dataDir, state, ui, signal: ac.signal });
  assert.equal(res.status, 'aborted');
  assert.equal(res.reason, 'signal');
  assert.deepEqual(state.transport.ops, []);
  assert.equal(runCall(state), undefined);
}));

test('a corrupt accepted list aborts before connecting', () => withEnv(async ({ repo, dataDir }) => {
  const dir = path.join(dataDir, 'scans', 'shop', 'stage');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'accepted.json'), '{nope');
  const state = setup();
  await assert.rejects(
    scan({ repo, dataDir, state, ui: createScriptedUi({ scanMode: 'fast', auditScript: true }) }),
    (err) => err.code === 'accepted-unreadable',
  );
  assert.equal(state.connected, 0);
}));

test('fast mode: --scan --no-manifest, script removed, scan saved with accepted applied', () => withEnv(async ({ repo, dataDir }) => {
  await accept(dataDir);
  const state = setup();
  const ui = createScriptedUi({ scanMode: 'fast', auditScript: true });
  const res = await scan({ repo, dataDir, state, ui });

  assert.equal(res.status, 'done');
  assert.equal(res.mode, 'fast');
  assert.equal(res.cleanup, 'ok');
  assert.equal(res.scriptPath, PARENT_SCRIPT);
  assert.deepEqual(ui.calls.map(([n]) => n), ['chooseScanMode', 'confirmAuditScript']);
  assert.deepEqual(runCall(state).argv, [
    'php', PARENT_SCRIPT, `--root=${WEBROOT}`, '--algo=sha1', '--scan', '--no-manifest',
  ]);
  assert.deepEqual(writesOf(state), [`write ${PARENT_SCRIPT}`]);
  assert.equal(state.transport.files.has(PARENT_SCRIPT), false);
  assert.deepEqual(await pendingScripts({ dataDir, project: 'shop', env: 'stage' }), []);

  const paths = res.report.findings.map((f) => f.path);
  assert.deepEqual(paths.sort(), ['big.php', 'img/a.jpg', 'img/b.jpg', 'shell.php']);
  assert.equal(res.report.counts.accepted, 1);
  assert.deepEqual(res.report.recent.map((f) => f.path), ['shell.php']);
  assert.equal(res.fetched, undefined);
  assert.deepEqual(ui.calls.filter(([n]) => n === 'confirmFetch'), []);

  const latest = await loadLatestScan({ dataDir, project: 'shop', env: 'stage' });
  assert.equal(latest.id, res.scanId);
  assert.equal(latest.data.mode, 'fast');
  assert.deepEqual(latest.data.counts, res.report.counts);
  assert.deepEqual(latest.data.findings.map((f) => f.path), res.report.findings.map((f) => f.path));
  assert.deepEqual(latest.data.ref, res.ref);
  assert.equal(state.closed, 1);
}));

test('deep mode passes --deep', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup();
  const res = await scan({ repo, dataDir, state, ui: createScriptedUi({ scanMode: 'deep', auditScript: true }) });
  assert.equal(res.mode, 'deep');
  assert.deepEqual(runCall(state).argv.slice(4), ['--scan', '--no-manifest', '--deep']);
}));

test('consent refused after the mode: nothing written', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup();
  const res = await scan({ repo, dataDir, state, ui: createScriptedUi({ scanMode: 'fast', auditScript: false }) });
  assert.equal(res.status, 'aborted');
  assert.equal(res.reason, 'user');
  assert.equal(res.mode, 'fast');
  assert.deepEqual(state.transport.ops, []);
}));

test('unparsable output: failed, script still removed, nothing saved', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({ onRun: async () => ok('garbage') });
  const res = await scan({ repo, dataDir, state, ui: createScriptedUi({ scanMode: 'fast', auditScript: true }) });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, 'script-failed');
  assert.equal(res.cleanup, 'ok');
  assert.equal(state.transport.files.has(PARENT_SCRIPT), false);
  assert.equal(await loadLatestScan({ dataDir, project: 'shop', env: 'stage' }), null);
}));

test('the script listing itself from inside the webroot is not a finding', () => withEnv(async ({ repo, dataDir }) => {
  const records = [{ path: AUDIT_SCRIPT_NAME, size: 10, mtime: FRESH, hash: H('s') }];
  const state = setup({ records });
  // The parent is not writable: the script goes into the webroot.
  const write = state.transport.write.bind(state.transport);
  state.transport.write = async (p, buf, opts) => {
    if (p === PARENT_SCRIPT) throw Object.assign(new Error('EACCES'), { code: 'EACCES', created: false });
    return write(p, buf, opts);
  };
  const res = await scan({ repo, dataDir, state, ui: createScriptedUi({ scanMode: 'fast', auditScript: true }) });
  assert.equal(res.status, 'done');
  assert.equal(res.scriptPath, at(AUDIT_SCRIPT_NAME));
  assert.deepEqual(res.report.findings, []);
  assert.deepEqual(res.report.recent, []);
}));

test('fetch: flagged non-accepted files from the server, images only with php-in-image, 5 MB limit', () => withEnv(async ({ repo, dataDir }) => {
  await accept(dataDir);
  const state = setup();
  const ui = createScriptedUi({ scanMode: 'fast', auditScript: true, fetch: true });
  const res = await scan({ repo, dataDir, state, ui, fetch: true });
  assert.equal(res.status, 'done');

  const [[, question]] = ui.calls.filter(([n]) => n === 'confirmFetch');
  assert.deepEqual(question, { count: 2, bytes: SHELL.length + IMG_PHP.length });

  const dir = fetchDir({ dataDir, project: 'shop', env: 'stage', id: res.scanId });
  assert.deepEqual(res.fetched, { dir, files: 2, skipped: [{ path: 'big.php', reason: 'too-large' }] });

  // The report is handed to the UI right before the fetch question.
  const names = ui.calls.map(([n]) => n);
  assert.equal(names.indexOf('showScanReport'), names.indexOf('confirmFetch') - 1);
  const [[, shown]] = ui.calls.filter(([n]) => n === 'showScanReport');
  assert.deepEqual(shown.report, res.report);
  assert.equal(shown.target.host, 'example.com');
  assert.equal(shown.scanId, res.scanId);
  assert.equal(await readFile(path.join(dir, 'files', 'shell.php'), 'utf8'), SHELL);
  assert.equal(await readFile(path.join(dir, 'files', 'img', 'b.jpg'), 'utf8'), IMG_PHP);
  for (const rel of ['big.php', 'acc.php', 'index.php', 'img/a.jpg']) {
    assert.equal(await exists(path.join(dir, 'files', ...rel.split('/'))), false, rel);
  }
  // Read from the server only, and only what is fetched.
  assert.deepEqual(state.reads.sort(), [at('img/b.jpg'), at('shell.php')]);

  for (const d of [dir, path.join(dir, 'files'), path.join(dir, 'files', 'img')]) assert.equal(await modeOf(d), 0o700, d);
  for (const f of ['files/shell.php', 'files/img/b.jpg', 'findings.json']) assert.equal(await modeOf(path.join(dir, f)), 0o600, f);

  const findings = JSON.parse(await readFile(path.join(dir, 'findings.json'), 'utf8'));
  assert.deepEqual(findings.map((f) => f.path), res.report.findings.map((f) => f.path));
  assert.deepEqual(findings.find((f) => f.path === 'shell.php').patterns, [{ name: 'eval-decode', line: 3 }]);
}));

test('fetch: content that changed on the server is read from the server, not git', () => withEnv(async ({ repo, dataDir }) => {
  const changed = '<?php // shop\nbad();\n';
  const records = [{ path: 'index.php', size: changed.length, mtime: OLD, hash: H(changed) }];
  const state = setup({ records, files: { [at('index.php')]: changed } });
  const res = await scan({ repo, dataDir, state, ui: createScriptedUi({ scanMode: 'fast', auditScript: true, fetch: true }), fetch: true });
  assert.equal(res.fetched.files, 1);
  assert.equal(await readFile(path.join(res.fetched.dir, 'files', 'index.php'), 'utf8'), changed);
}));

test('fetch: unsafe or vanished paths are skipped, nothing written outside', () => withEnv(async ({ repo, dataDir }) => {
  const records = [
    { path: 'a/../evil.php', size: 5, mtime: OLD, hash: H('e') },
    { path: 'gone.php', size: 5, mtime: OLD, hash: H('g') },
  ];
  const state = setup({ records, files: {} });
  const res = await scan({ repo, dataDir, state, ui: createScriptedUi({ scanMode: 'fast', auditScript: true, fetch: true }), fetch: true });
  assert.equal(res.fetched.files, 0);
  const byPath = (a, b) => (a.path < b.path ? -1 : 1);
  assert.deepEqual(res.fetched.skipped.sort(byPath), [
    { path: 'a/../evil.php', reason: 'unsafe-path' }, { path: 'gone.php', reason: 'gone' },
  ]);
  assert.deepEqual(state.reads, []);
  assert.equal(await exists(path.join(res.fetched.dir, 'files', 'evil.php')), false);
  assert.equal(await exists(path.join(res.fetched.dir, 'evil.php')), false);
}));

test('fetch declined: nothing written, no fetch directory', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup();
  const res = await scan({ repo, dataDir, state, ui: createScriptedUi({ scanMode: 'fast', auditScript: true, fetch: false }), fetch: true });
  assert.equal(res.status, 'done');
  assert.equal(res.fetched, undefined);
  assert.equal(await exists(fetchDir({ dataDir, project: 'shop', env: 'stage', id: res.scanId })), false);
  assert.deepEqual(state.reads, []);
}));

test('fetch with no findings: no question', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({ records: [RECORDS[0]] });
  const ui = createScriptedUi({ scanMode: 'fast', auditScript: true, fetch: true });
  const res = await scan({ repo, dataDir, state, ui, fetch: true });
  assert.deepEqual(res.report.findings, []);
  assert.deepEqual(ui.calls.filter(([n]) => n === 'confirmFetch'), []);
  assert.equal(res.fetched, undefined);
}));

test('fetch with findings but nothing to download: no report hand-off, no question, nothingToFetch', () => withEnv(async ({ repo, dataDir }) => {
  // an image with a content pattern is a finding, but images are fetched only for php-in-image
  const state = setup({ records: [RECORDS[0], RECORDS[4]] });
  const ui = createScriptedUi({ scanMode: 'fast', auditScript: true, fetch: true });
  const res = await scan({ repo, dataDir, state, ui, fetch: true });
  assert.equal(res.report.findings.length, 1);
  assert.deepEqual(ui.calls.filter(([n]) => n === 'confirmFetch' || n === 'showScanReport'), []);
  assert.equal(res.fetched, undefined);
  assert.deepEqual(res.nothingToFetch, { skipped: [] });
  assert.deepEqual(state.reads, []);
}));

const fetchUi = () => createScriptedUi({ scanMode: 'fast', auditScript: true, fetch: true });

test('fetch never follows a symlink: a .js link outside data dirs is a finding, not fetched', () => withEnv(async ({ repo, dataDir }) => {
  const records = [{ path: 'lib/x.js', size: 20, mtime: OLD, flags: 'link' }];
  const state = setup({ records, files: { '/etc/example-secret': 'secret' }, symlinks: { [at('lib/x.js')]: '/etc/example-secret' } });
  const res = await scan({ repo, dataDir, state, ui: fetchUi(), fetch: true });
  assert.deepEqual(res.report.findings.map((f) => [f.path, f.categories, f.link]), [['lib/x.js', ['js-outside-git'], true]]);
  // nothing else to fetch: no question, the link is named as skipped
  assert.equal(res.fetched, undefined);
  assert.deepEqual(res.nothingToFetch.skipped, [{ path: 'lib/x.js', reason: 'symlink' }]);
  assert.deepEqual(state.reads, []);
  assert.equal(await exists(fetchDir({ dataDir, project: 'shop', env: 'stage', id: res.scanId })), false);
}));

test('fetch: a file replaced by a link after the scan is skipped, never read', () => withEnv(async ({ repo, dataDir }) => {
  const records = [{ path: 'shell.php', size: 5, mtime: OLD, hash: H('x') }];
  const state = setup({ records, files: { '/etc/example-secret': 'secret' }, symlinks: { [at('shell.php')]: '/etc/example-secret' } });
  const res = await scan({ repo, dataDir, state, ui: fetchUi(), fetch: true });
  assert.deepEqual(res.fetched.skipped, [{ path: 'shell.php', reason: 'not-a-file' }]);
  assert.deepEqual(state.reads, []);
}));

test('fetch: a directory replaced by a link after the scan is not entered', () => withEnv(async ({ repo, dataDir }) => {
  const records = [{ path: 'mod/shell.php', size: 6, mtime: OLD, hash: H('x') }];
  const state = setup({
    records, files: { '/srv/other/shell.php': 'secret' }, symlinks: { [at('mod')]: '/srv/other' },
  });
  const res = await scan({ repo, dataDir, state, ui: fetchUi(), fetch: true });
  assert.deepEqual(res.fetched.skipped, [{ path: 'mod/shell.php', reason: 'not-a-file' }]);
  assert.deepEqual(state.reads, []);
}));

test('fetch: a file grown over 5 MB since the scan is skipped before reading', () => withEnv(async ({ repo, dataDir }) => {
  const records = [{ path: 'shell.php', size: 5, mtime: OLD, hash: H('x') }];
  const state = setup({ records, files: { [at('shell.php')]: Buffer.alloc(BIG) } });
  const res = await scan({ repo, dataDir, state, ui: fetchUi(), fetch: true });
  assert.deepEqual(res.fetched.skipped, [{ path: 'shell.php', reason: 'too-large' }]);
  assert.deepEqual(state.reads, []);
}));

test('fetch: a PHP name with an image extension is not an image, fetched in fast mode', () => withEnv(async ({ repo, dataDir }) => {
  const records = [{ path: 'x.php.jpg', size: SHELL.length, mtime: OLD, hash: H(SHELL) }];
  const state = setup({ records, files: { [at('x.php.jpg')]: SHELL } });
  const res = await scan({ repo, dataDir, state, ui: fetchUi(), fetch: true });
  assert.equal(res.fetched.files, 1);
  assert.equal(await readFile(path.join(res.fetched.dir, 'files', 'x.php.jpg'), 'utf8'), SHELL);
}));

test('Ctrl+C at the fetch question: done, reason signal, nothing fetched', () => withEnv(async ({ repo, dataDir }) => {
  const ac = new AbortController();
  const state = setup();
  const ui = fetchUi();
  ui.confirmFetch = async () => {
    ac.abort();
    return false;
  };
  const res = await scan({ repo, dataDir, state, ui, fetch: true, signal: ac.signal });
  assert.equal(res.status, 'done');
  assert.equal(res.reason, 'signal');
  assert.equal(res.fetched, undefined);
  assert.equal(await exists(fetchDir({ dataDir, project: 'shop', env: 'stage', id: res.scanId })), false);
}));

test('Ctrl+C during the fetch: stops, marked interrupted', () => withEnv(async ({ repo, dataDir }) => {
  const ac = new AbortController();
  const state = setup();
  const read = state.transport.read;
  state.transport.read = async (p) => {
    ac.abort();
    return read(p);
  };
  const res = await scan({ repo, dataDir, state, ui: fetchUi(), fetch: true, signal: ac.signal });
  assert.equal(res.status, 'done');
  assert.equal(res.reason, 'signal');
  assert.equal(res.fetched.interrupted, true);
  assert.equal(state.reads.length, 1);
}));

test('Ctrl+C during the read of the last file: everything fetched, not marked interrupted', () => withEnv(async ({ repo, dataDir }) => {
  const ac = new AbortController();
  const records = [{ path: 'x.php.jpg', size: SHELL.length, mtime: OLD, hash: H(SHELL) }];
  const state = setup({ records, files: { [at('x.php.jpg')]: SHELL } });
  const read = state.transport.read;
  state.transport.read = async (p) => {
    ac.abort();
    return read(p);
  };
  const res = await scan({ repo, dataDir, state, ui: fetchUi(), fetch: true, signal: ac.signal });
  assert.equal(res.status, 'done');
  assert.equal(res.reason, 'signal');
  assert.equal(res.fetched.files, 1);
  assert.equal(res.fetched.interrupted, undefined);
}));


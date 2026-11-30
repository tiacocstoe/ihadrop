import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AUDIT_SCRIPT_NAME, runAudit } from '../../src/engine/audit.js';
import { pendingScripts, readAuditFile, recordPendingScript } from '../../src/engine/audit-store.js';
import { executePlan } from '../../src/engine/execute.js';
import { AUDIT_SCRIPT_PATH } from '../../src/engine/manifest.js';
import { IhadropError } from '../../src/errors.js';
import { gitBlobId } from '../../src/hash.js';
import { makeRepo } from '../helpers/repo.js';
import { createMemoryTransport } from '../helpers/memory-transport.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';

const WEBROOT = '/var/www/example';
const PARENT_SCRIPT = `/var/www/${AUDIT_SCRIPT_NAME}`;
const WEBROOT_SCRIPT = `${WEBROOT}/${AUDIT_SCRIPT_NAME}`;
const NOW = new Date(2026, 10, 16, 12, 0, 0);
const at = (rel) => `${WEBROOT}/${rel}`;

function makeConfig({ auditExclude, php } = {}) {
  return {
    project: 'shop',
    localRoot: '.',
    exclude: [],
    ...(auditExclude ? { auditExclude } : {}),
    env: {
      name: 'stage',
      host: 'example.com',
      port: 22,
      protocol: 'sftp',
      webroot: WEBROOT,
      branch: 'main',
      confirmWord: 'stage',
      username: 'deploy',
      ...(php ? { php } : {}),
    },
  };
}

/** NUL-separated manifest output as the PHP script prints it, for `files` (rel path -> content). */
function manifestOutput(files) {
  const parts = [];
  for (const [rel, content] of Object.entries(files)) {
    const buf = Buffer.from(content);
    const norm = Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
    parts.push('F', rel, gitBlobId(buf, 'sha1'), gitBlobId(norm, 'sha1'), String(buf.length));
  }
  parts.push('END', String(Object.keys(files).length));
  return Buffer.from(parts.join('\0') + '\0');
}

const ok = (stdout) => ({ code: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) });

/**
 * Fake server exec: the probe answers like a shell, the PHP run lists the
 * webroot files of the transport (relative paths). `onRun` replaces the run.
 */
function fakeExec(state, { probe = 'ihadrop-exec-ok\n', onRun } = {}) {
  return async (argv, opts) => {
    state.calls.push({ argv, opts });
    if (argv[0] === 'echo') return ok(probe);
    if (onRun) return onRun(argv, opts);
    const files = {};
    for (const [p, buf] of state.transport.files) {
      if (p.startsWith(`${WEBROOT}/`)) files[p.slice(WEBROOT.length + 1)] = buf.toString('latin1');
    }
    return { code: 0, stdout: manifestOutput(files), stderr: Buffer.alloc(0) };
  };
}

function setup({ files = {}, probe, onRun, hooks, noExec = false } = {}) {
  const state = { calls: [], closed: 0 };
  state.transport = createMemoryTransport({
    files, dirs: [WEBROOT], hooks, ...(noExec ? {} : { exec: fakeExec(state, { probe, onRun }) }),
  });
  const origClose = state.transport.close.bind(state.transport);
  state.transport.close = async () => {
    state.closed += 1;
    return origClose();
  };
  state.connect = async () => state.transport;
  return state;
}

async function withEnv(fn) {
  const repo = await makeRepo();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ihadrop-audit-'));
  try {
    await repo.commit({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' }, 'first');
    await repo.push('main');
    await fn({ repo, dataDir });
  } finally {
    await repo.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
}

function audit({ repo, dataDir, state, ui, config = makeConfig(), signal = new AbortController().signal }) {
  return runAudit({ git: repo.git, config, ui, connect: state.connect, signal, dataDir, now: () => NOW });
}

const pending = (dataDir) => pendingScripts({ dataDir, project: 'shop', env: 'stage' });
const writesOf = (state) => state.transport.ops.filter((o) => o.startsWith('write'));
const removesOf = (state) => state.transport.ops.filter((o) => o.startsWith('remove'));
const runCall = (state) => state.calls.find((c) => c.argv[0] !== 'echo');

for (const protocol of ['ftp', 'ftps']) {
  test(`${protocol} environment: audit-needs-sftp before connecting`, () => withEnv(async ({ repo, dataDir }) => {
    const state = setup();
    let connected = 0;
    state.connect = async () => { connected += 1; return state.transport; };
    const config = makeConfig();
    config.env = { ...config.env, protocol, port: 21 };
    await assert.rejects(
      audit({ repo, dataDir, state, ui: createScriptedUi({}), config }),
      (err) => err instanceof IhadropError && err.code === 'audit-needs-sftp'
        && err.params.env === 'stage' && err.params.protocol === protocol.toUpperCase(),
    );
    assert.equal(connected, 0);
  }));
}

test('done: script placed beside the webroot, run, removed, report saved', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({ files: { [at('a.txt')]: 'a1\n', [at('b.txt')]: 'changed\n' } });
  let pendingDuringRun = null;
  const inner = fakeExec(state);
  state.transport.exec = async (argv, opts) => {
    if (argv[0] !== 'echo') pendingDuringRun = await pending(dataDir);
    return inner(argv, opts);
  };
  const ui = createScriptedUi({ auditScript: true });
  const res = await audit({ repo, dataDir, state, ui });

  assert.equal(res.status, 'done');
  assert.equal(res.cleanup, 'ok');
  assert.equal(res.scriptPath, PARENT_SCRIPT);
  assert.deepEqual(res.staleAuditScripts, []);
  assert.deepEqual(res.ref,{ branch: 'main', oid: await repo.git.resolveCommit('refs/remotes/origin/main') });
  assert.equal(res.report.counts.same, 1);
  assert.equal(res.report.counts['foreign-change'], 1);

  // Consent named the path and the target, before anything was written.
  const [[, consent]] = ui.calls.filter(([n]) => n === 'confirmAuditScript');
  assert.equal(consent.path, PARENT_SCRIPT);
  assert.equal(consent.target.host, 'example.com');
  assert.equal(consent.target.webroot, WEBROOT);

  // The script bytes, mode 0600, recorded as pending before the upload.
  assert.deepEqual(state.transport.writes, [{ path: PARENT_SCRIPT, mode: 0o600, exclusive: true }]);
  assert.deepEqual(pendingDuringRun, [PARENT_SCRIPT]);
  assert.deepEqual(state.transport.ops, [`write ${PARENT_SCRIPT}`, `remove ${PARENT_SCRIPT}`]);
  assert.equal(state.transport.files.has(PARENT_SCRIPT), false);
  assert.deepEqual(await pending(dataDir), []);

  // Probe first with a timeout, then php with root and algo.
  assert.deepEqual(state.calls[0].argv, ['echo', 'ihadrop-exec-ok']);
  assert.equal(state.calls[0].opts.timeoutMs, 10000);
  assert.deepEqual(runCall(state).argv, ['php', PARENT_SCRIPT, `--root=${WEBROOT}`, '--algo=sha1']);

  const saved = await readAuditFile(path.join(dataDir, 'audits', 'shop', 'stage', `${res.auditId}.json.gz`));
  assert.deepEqual(saved.ref, res.ref);
  assert.deepEqual(saved.report, res.report);
  assert.equal(saved.target.webroot, WEBROOT);
  assert.equal(saved.at, NOW.toISOString());
  assert.equal(state.closed, 1);
}));

test('the uploaded script is the bytes of the local audit script', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup();
  let uploaded = null;
  const inner = fakeExec(state);
  state.transport.exec = async (argv, opts) => {
    if (argv[0] !== 'echo') uploaded = state.transport.files.get(argv[1]);
    return inner(argv, opts);
  };
  const res = await audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }) });
  assert.equal(res.status, 'done');
  assert.deepEqual(uploaded, await readFile(AUDIT_SCRIPT_PATH));
}));

test('configured php interpreter is used', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup();
  await audit({
    repo, dataDir, state, ui: createScriptedUi({ auditScript: true }), config: makeConfig({ php: '/usr/local/php81/bin/php' }),
  });
  assert.equal(runCall(state).argv[0], '/usr/local/php81/bin/php');
}));

test('exec unavailable: failed before anything is written, no question asked', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({ noExec: true });
  const ui = createScriptedUi({ auditScript: true });
  const res = await audit({ repo, dataDir, state, ui });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, 'exec-unavailable');
  assert.equal(res.cleanup, 'not-needed');
  assert.deepEqual(writesOf(state), []);
  assert.deepEqual(ui.calls.filter(([n]) => n === 'confirmAuditScript'), []);
  assert.deepEqual(await pending(dataDir), []);
  assert.equal(state.closed, 1);
}));

test('a probe with unexpected output counts as exec unavailable', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({ probe: 'This service allows sftp connections only.\n' });
  const res = await audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }) });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, 'exec-unavailable');
  assert.deepEqual(writesOf(state), []);
  assert.equal(runCall(state), undefined);
}));

test('consent refused: nothing written, nothing recorded', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup();
  const res = await audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: false }) });
  assert.equal(res.status, 'aborted');
  assert.equal(res.reason, 'user');
  assert.equal(res.cleanup, 'not-needed');
  assert.deepEqual(state.transport.ops, []);
  assert.deepEqual(await pending(dataDir), []);
  assert.equal(runCall(state), undefined);
}));

test('Ctrl+C during the run: script removed, aborted by signal', () => withEnv(async ({ repo, dataDir }) => {
  const ac = new AbortController();
  const state = setup({
    onRun: async () => {
      ac.abort();
      throw new IhadropError('aborted');
    },
  });
  const res = await audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }), signal: ac.signal });
  assert.equal(res.status, 'aborted');
  assert.equal(res.reason, 'signal');
  assert.equal(res.cleanup, 'ok');
  assert.equal(state.transport.files.has(PARENT_SCRIPT), false);
  assert.deepEqual(removesOf(state), [`remove ${PARENT_SCRIPT}`]);
  assert.deepEqual(await pending(dataDir), []);
  assert.equal(res.auditId, undefined);
}));

test('an unexpected exec error still removes the script, then is thrown', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({
    onRun: async () => {
      throw new IhadropError('exec-timeout');
    },
  });
  await assert.rejects(
    audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }) }),
    (err) => err.code === 'exec-timeout',
  );
  assert.equal(state.transport.files.has(PARENT_SCRIPT), false);
  assert.deepEqual(await pending(dataDir), []);
  assert.equal(state.closed, 1);
}));

test('script failure: failed with stderr (first 2000 chars), script removed', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({
    onRun: async () => ({ code: 255, stdout: Buffer.from('partial'), stderr: Buffer.from('x'.repeat(3000)) }),
  });
  const res = await audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }) });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, 'script-failed');
  assert.equal(res.stderr, 'x'.repeat(2000));
  assert.equal(res.cleanup, 'ok');
  assert.equal(state.transport.files.has(PARENT_SCRIPT), false);
  assert.equal(res.auditId, undefined);
}));

test('an invalid manifest with exit 0 is a script failure', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({ onRun: async () => ok('F\0a.txt\0') });
  const res = await audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }) });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, 'script-failed');
  assert.equal(res.cleanup, 'ok');
}));

test('removal failing: cleanup failed, path stays pending, a deploy check lists it', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({ files: { [at('a.txt')]: 'a1\n' } });
  state.transport.remove = async () => {
    throw new Error('permission denied');
  };
  const res = await audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }) });
  assert.equal(res.status, 'done');
  assert.equal(res.cleanup, 'failed');
  assert.equal(res.scriptPath, PARENT_SCRIPT);
  assert.deepEqual(await pending(dataDir), [PARENT_SCRIPT]);

  const ui = createScriptedUi({ word: 'stage' });
  const oid = (s) => gitBlobId(Buffer.from(s), 'sha1');
  const check = await executePlan({
    changes: [{
      path: 'a.txt', repoPath: 'a.txt', before: oid('a1\n'), target: oid('a2\n'),
      loadBefore: async () => Buffer.from('a1\n'), loadTarget: async () => Buffer.from('a2\n'),
    }],
    transport: state.transport, algo: 'sha1', ui, signal: new AbortController().signal,
    makeDiff: async () => ({ vsBefore: null, vsTarget: null }), dataDir, now: () => NOW, user: 'deploy',
    startedAt: NOW.toISOString(), kind: 'deploy', project: 'shop', env: makeConfig().env, extra: {}, showCheckExtra: {},
  });
  assert.deepEqual(check.staleAuditScripts, [PARENT_SCRIPT]);
  assert.deepEqual(ui.calls.find(([n]) => n === 'showCheck')[1].staleAuditScripts, [PARENT_SCRIPT]);
}));

test('webroot parent not writable: the script goes into the webroot without asking again', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({
    files: { [at('a.txt')]: 'a1\n', [at('b.txt')]: 'b1\n' },
    hooks: {
      beforeWrite: async (p) => {
        if (p === PARENT_SCRIPT) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    },
  });
  const ui = createScriptedUi({ auditScript: true });
  const res = await audit({ repo, dataDir, state, ui });
  assert.equal(res.status, 'done');
  assert.equal(res.scriptPath, WEBROOT_SCRIPT);
  assert.equal(res.cleanup, 'ok');
  assert.equal(ui.calls.filter(([n]) => n === 'confirmAuditScript').length, 1);
  assert.deepEqual(state.transport.writes, [{ path: WEBROOT_SCRIPT, mode: 0o600, exclusive: true }]);
  assert.equal(runCall(state).argv[1], WEBROOT_SCRIPT);
  assert.equal(state.transport.files.has(WEBROOT_SCRIPT), false);
  assert.deepEqual(await pending(dataDir), []);
  // The script itself is not part of the report.
  assert.equal(res.report.files.some((f) => f.path === AUDIT_SCRIPT_NAME), false);
  assert.equal(res.report.counts.same, 2);
}));

test('webroot parent not writable and an existing script in the webroot: stop, nothing removed', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({
    files: { [WEBROOT_SCRIPT]: 'other audit' },
    hooks: {
      beforeWrite: async (p) => {
        if (p === PARENT_SCRIPT) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    },
  });
  await assert.rejects(
    audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }) }),
    (err) => err.code === 'audit-script-exists' && err.params.path === WEBROOT_SCRIPT,
  );
  assert.equal(state.transport.files.get(WEBROOT_SCRIPT).toString(), 'other audit');
  assert.deepEqual(state.transport.ops, []);
  assert.deepEqual(await pending(dataDir), []);
}));

test('an existing script at the chosen path: audit-script-exists, no question, nothing written or removed', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({ files: { [PARENT_SCRIPT]: 'left over' } });
  const ui = createScriptedUi({ auditScript: true });
  await assert.rejects(
    audit({ repo, dataDir, state, ui }),
    (err) => err instanceof IhadropError && err.code === 'audit-script-exists' && err.params.path === PARENT_SCRIPT,
  );
  assert.deepEqual(ui.calls.filter(([n]) => n === 'confirmAuditScript'), []);
  assert.deepEqual(writesOf(state), []);
  assert.deepEqual(removesOf(state), []);
  assert.equal(state.transport.files.get(PARENT_SCRIPT).toString(), 'left over');
  assert.deepEqual(await pending(dataDir), []);
  assert.equal(state.closed, 1);
}));

test('auditExclude: anchored patterns become --skip, bare names --skip-name, ** is not sent', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup();
  await audit({
    repo, dataDir, state, ui: createScriptedUi({ auditScript: true }),
    config: makeConfig({
      auditExclude: ['/img', '*.log', '/var/cache/', '/up?oad', 'cache', 'modules/*/_dev', '/a/**/b', '**', '/', ' '],
    }),
  });
  const argv = runCall(state).argv;
  const skips = argv.filter((a) => a.startsWith('--skip'));
  assert.deepEqual(skips, [
    '--skip=img', '--skip-name=*.log', '--skip=var/cache', '--skip=up?oad', '--skip-name=cache', '--skip=modules/*/_dev',
  ]);
}));

test('webroot "/": the script goes into the webroot', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup();
  const config = makeConfig();
  config.env.webroot = '/';
  const res = await audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }), config });
  assert.equal(res.scriptPath, `/${AUDIT_SCRIPT_NAME}`);
  assert.deepEqual(runCall(state).argv.slice(1, 3), [`/${AUDIT_SCRIPT_NAME}`, '--root=/']);
}));

test('link down during the run: the error carries the script path and a failed cleanup', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({
    onRun: async () => {
      state.transport.dropLink();
      throw Object.assign(new IhadropError('transport-failed', { op: 'exec', detail: 'connection closed' }), { linkDown: true });
    },
  });
  await assert.rejects(
    audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }) }),
    (err) => err.code === 'transport-failed'
      && err.auditCleanup.scriptPath === PARENT_SCRIPT && err.auditCleanup.cleanup === 'failed',
  );
  assert.deepEqual(await pending(dataDir), [PARENT_SCRIPT]);
}));

test('a compare error after a verified removal carries cleanup ok', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({ files: { [at('a.txt')]: 'a1\n' } });
  const git = {
    ...repo.git,
    treeBlobs: async () => {
      throw new Error('boom');
    },
  };
  await assert.rejects(
    runAudit({
      git, config: makeConfig(), ui: createScriptedUi({ auditScript: true }), connect: state.connect,
      signal: new AbortController().signal, dataDir, now: () => NOW,
    }),
    (err) => err.message === 'boom' && err.auditCleanup.scriptPath === PARENT_SCRIPT && err.auditCleanup.cleanup === 'ok',
  );
  assert.equal(state.transport.files.has(PARENT_SCRIPT), false);
  assert.deepEqual(await pending(dataDir), []);
}));

test('a compare error: the server file list was saved before, the error says where', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({ files: { [at('a.txt')]: 'changed\n' } });
  const git = {
    ...repo.git,
    pathHistory: async () => {
      throw new IhadropError('git-failed', { args: 'log', stderr: 'boom' });
    },
  };
  let error;
  await assert.rejects(
    runAudit({
      git, config: makeConfig(), ui: createScriptedUi({ auditScript: true }), connect: state.connect,
      signal: new AbortController().signal, dataDir, now: () => NOW,
    }).catch((err) => {
      error = err;
      throw err;
    }),
    (err) => err.code === 'git-failed',
  );
  assert.equal(path.dirname(error.auditManifest), path.join(dataDir, 'audits', 'shop', 'stage'));
  const saved = await readAuditFile(error.auditManifest);
  assert.deepEqual(saved.manifest.files.map((f) => f.path), ['a.txt']);
  assert.equal(saved.target.webroot, WEBROOT);
  assert.equal(saved.report, undefined);
  assert.equal(error.auditCleanup.cleanup, 'ok');
}));

test('a done audit replaces the saved file list with the report', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({ files: { [at('a.txt')]: 'a1\n' } });
  const res = await audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }) });
  const dir = path.join(dataDir, 'audits', 'shop', 'stage');
  const saved = await readAuditFile(path.join(dir, `${res.auditId}.json.gz`));
  assert.deepEqual(saved.report, res.report);
  assert.equal(saved.manifest, undefined);
  // temp files are `<file>.tmp-<hex>` (older code: `<file>.tmp`)
  assert.deepEqual((await readdir(dir)).filter((f) => /\.tmp(?:-[0-9a-f]+)?$/.test(f)), []);
  assert.ok((await readdir(dir)).includes(`${res.auditId}.json.gz`));
}));

test('script failure: the end of stdout and the exit code are kept for diagnosis', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({
    onRun: async () => ({ code: 2, stdout: Buffer.from(`${'y'.repeat(3000)}E\0\0missing or invalid --root\0`), stderr: Buffer.alloc(0) }),
  });
  const res = await audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }) });
  assert.equal(res.reason, 'script-failed');
  assert.equal(res.exitCode, 2);
  assert.equal(res.stdout.length, 2000);
  assert.ok(res.stdout.endsWith('E  missing or invalid --root'));
  assert.equal(res.stderr, '');
}));

test('script failure with no output at all: empty stdout and stderr, exit code kept', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({ onRun: async () => ({ code: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }) });
  const res = await audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }) });
  assert.equal(res.reason, 'script-failed');
  assert.equal(res.exitCode, 1);
  assert.equal(res.stdout, '');
  assert.equal(res.stderr, '');
}));

test('exclusive create: a file appearing after the last check is never overwritten or removed', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup();
  // The checks before the write see nothing; the file is there when the write comes.
  const lstat = state.transport.lstat.bind(state.transport);
  let hidden = 2;
  state.transport.lstat = async (p) => {
    if (p === PARENT_SCRIPT && hidden > 0) {
      hidden -= 1;
      if (hidden === 0) state.transport.files.set(PARENT_SCRIPT, Buffer.from('someone else'));
      return null;
    }
    return lstat(p);
  };
  await assert.rejects(
    audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }) }),
    (err) => err.code === 'audit-script-exists' && err.params.path === PARENT_SCRIPT && err.auditCleanup === undefined,
  );
  assert.equal(state.transport.files.get(PARENT_SCRIPT).toString(), 'someone else');
  assert.deepEqual(state.transport.ops, []);
  assert.deepEqual(await pending(dataDir), []);
  assert.equal(runCall(state), undefined);
}));

test('a write failing after the create removes our partial file, then tries the webroot', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({
    hooks: {
      afterWrite: async (p) => {
        if (p === PARENT_SCRIPT) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      },
    },
  });
  const res = await audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }) });
  assert.equal(res.status, 'done');
  assert.equal(res.scriptPath, WEBROOT_SCRIPT);
  assert.deepEqual(state.transport.ops, [
    `write ${PARENT_SCRIPT}`, `remove ${PARENT_SCRIPT}`, `write ${WEBROOT_SCRIPT}`, `remove ${WEBROOT_SCRIPT}`,
  ]);
  assert.deepEqual(await pending(dataDir), []);
}));

test('the write failing at both places: error thrown, nothing left, nothing pending', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({
    hooks: {
      beforeWrite: async () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    },
  });
  await assert.rejects(
    audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }) }),
    // Never created: nothing to remove, nothing to report as left.
    (err) => err.code === 'EACCES' && err.auditCleanup.scriptPath === WEBROOT_SCRIPT && err.auditCleanup.cleanup === 'not-needed',
  );
  assert.deepEqual(state.transport.ops, []);
  assert.deepEqual(await pending(dataDir), []);
  assert.equal(runCall(state), undefined);
}));

test('a script left by an earlier run is reported with the question and in the result', () => withEnv(async ({ repo, dataDir }) => {
  await recordPendingScript({ dataDir, project: 'shop', env: 'stage', path: WEBROOT_SCRIPT });
  const state = setup({ files: { [WEBROOT_SCRIPT]: 'left over' } });
  const ui = createScriptedUi({ auditScript: true });
  const res = await audit({ repo, dataDir, state, ui });
  assert.equal(res.status, 'done');
  assert.deepEqual(res.staleAuditScripts, [WEBROOT_SCRIPT]);
  assert.deepEqual(ui.calls.find(([n]) => n === 'confirmAuditScript')[1].staleAuditScripts, [WEBROOT_SCRIPT]);
  assert.equal(state.transport.files.get(WEBROOT_SCRIPT).toString(), 'left over'); // reported, never removed
  assert.deepEqual(await pending(dataDir), [WEBROOT_SCRIPT]);
}));

test('a file appearing while the question is open: audit-script-exists, nothing written or removed', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup();
  const ui = createScriptedUi({ auditScript: true });
  const ask = ui.confirmAuditScript;
  ui.confirmAuditScript = async (arg) => {
    state.transport.files.set(PARENT_SCRIPT, Buffer.from('concurrent audit'));
    return ask(arg);
  };
  await assert.rejects(
    audit({ repo, dataDir, state, ui }),
    (err) => err.code === 'audit-script-exists' && err.params.path === PARENT_SCRIPT,
  );
  assert.deepEqual(state.transport.ops, []);
  assert.equal(state.transport.files.get(PARENT_SCRIPT).toString(), 'concurrent audit');
  assert.deepEqual(await pending(dataDir), []);
}));

test('a corrupt pending record stops the audit before anything happens', () => withEnv(async ({ repo, dataDir }) => {
  const dir = path.join(dataDir, 'audits', 'shop', 'stage', 'pending');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'broken.json'), 'not json');
  const state = setup();
  const ui = createScriptedUi({ auditScript: true });
  await assert.rejects(audit({ repo, dataDir, state, ui }), (err) => err.code === 'audit-pending-invalid');
  assert.deepEqual(state.transport.ops, []);
  assert.deepEqual(ui.calls, []);
  assert.equal(state.calls.length, 0);
}));

test('Ctrl+C before connecting: no connection',() => withEnv(async ({ repo, dataDir }) => {
  const ac = new AbortController();
  ac.abort();
  const state = setup();
  let connected = false;
  state.connect = async () => {
    connected = true;
    return state.transport;
  };
  const res = await audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }), signal: ac.signal });
  assert.equal(res.status, 'aborted');
  assert.equal(res.reason, 'signal');
  assert.equal(connected, false);
}));

// audit --scan: one upload, one run with --scan; the S records come after the manifest records.
const SCAN_MTIME = Math.floor(NOW.getTime() / 1000) - 86400;
function withScanRecords(out, records) {
  const parts = out.toString('utf8').split('\0');
  parts.pop(); // trailing ''
  const count = Number(parts.pop());
  parts.pop(); // END
  for (const r of records) parts.push('S', r.path, String(r.size), String(r.mtime), r.hash, r.flags);
  parts.push('END', String(count + records.length));
  return Buffer.from(`${parts.join('\0')}\0`);
}
const SCAN_RECORDS = [
  { path: 'a.txt', size: 3, mtime: SCAN_MTIME, hash: '-', flags: '' },
  { path: 'shell.php', size: 6, mtime: SCAN_MTIME, hash: gitBlobId(Buffer.from('<?php\n'), 'sha1'), flags: 'eval-decode@1' },
];

test('audit --scan: one upload, one run with --scan, both results saved with the same id', () => withEnv(async ({ repo, dataDir }) => {
  const files = { [at('a.txt')]: 'a1\n', [at('b.txt')]: 'changed\n', [at('shell.php')]: '<?php\n' };
  const config = makeConfig({ auditExclude: ['var/cache'] });

  // Plain audit of the same server, for the expected audit part.
  const plainState = setup({ files });
  const plain = await audit({ repo, dataDir, state: plainState, ui: createScriptedUi({ auditScript: true }), config });
  assert.deepEqual(runCall(plainState).argv, ['php', PARENT_SCRIPT, `--root=${WEBROOT}`, '--algo=sha1', '--skip=var/cache']);

  const state = setup({ files });
  const inner = fakeExec(state);
  state.transport.exec = async (argv, opts) => {
    const out = await inner(argv, opts);
    return argv[0] === 'echo' ? out : { ...out, stdout: withScanRecords(out.stdout, SCAN_RECORDS) };
  };
  const ui = createScriptedUi({ auditScript: true, scanMode: 'deep' });
  const res = await runAudit({
    git: repo.git, config, ui, connect: state.connect, signal: new AbortController().signal, dataDir, now: () => NOW,
    scan: { sinceDays: 14, fetch: false },
  });

  assert.equal(res.status, 'done');
  assert.deepEqual(res.report, plain.report);
  assert.deepEqual(ui.calls.map(([n]) => n), ['chooseScanMode', 'confirmAuditScript']);
  assert.deepEqual(writesOf(state), [`write ${PARENT_SCRIPT}`]);
  assert.equal(state.calls.filter((c) => c.argv[0] !== 'echo').length, 1);
  assert.deepEqual(runCall(state).argv, [
    'php', PARENT_SCRIPT, `--root=${WEBROOT}`, '--algo=sha1', '--skip=var/cache', '--scan', '--deep',
  ]);
  assert.equal(state.transport.files.has(PARENT_SCRIPT), false);

  assert.equal(res.scan.status, 'done');
  assert.equal(res.scan.mode, 'deep');
  assert.equal(res.scan.scanId, res.auditId);
  assert.equal(res.scan.cleanup, 'ok');
  assert.deepEqual(res.scan.report.findings.map((f) => f.path), ['shell.php']);

  // The audit file holds the same manifest as a plain audit would (no S records).
  const savedAudit = await readAuditFile(path.join(dataDir, 'audits', 'shop', 'stage', `${res.auditId}.json.gz`));
  assert.deepEqual(savedAudit.report, plain.report);
  const savedScan = await readAuditFile(path.join(dataDir, 'scans', 'shop', 'stage', `${res.auditId}.json.gz`));
  assert.deepEqual(savedScan.findings.map((f) => f.path), ['shell.php']);
}));

test('audit --scan: no mode chosen aborts both, nothing uploaded', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup();
  const ui = createScriptedUi({ auditScript: true, scanMode: null });
  const res = await runAudit({
    git: repo.git, config: makeConfig(), ui, connect: state.connect, signal: new AbortController().signal, dataDir, now: () => NOW,
    scan: { sinceDays: 14, fetch: false },
  });
  assert.equal(res.status, 'aborted');
  assert.equal(res.reason, 'user');
  assert.equal(res.scan.status, 'aborted');
  assert.equal(res.scan.reason, 'user');
  assert.deepEqual(state.transport.ops, []);
  assert.equal(runCall(state), undefined);
}));

test('audit --scan: script failure fails both, script removed', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({ onRun: async () => ok('garbage') });
  const res = await runAudit({
    git: repo.git, config: makeConfig(), ui: createScriptedUi({ auditScript: true, scanMode: 'fast' }), connect: state.connect,
    signal: new AbortController().signal, dataDir, now: () => NOW, scan: { sinceDays: 14, fetch: false },
  });
  assert.equal(res.status, 'failed');
  assert.equal(res.scan.status, 'failed');
  assert.equal(res.scan.reason, 'script-failed');
  assert.equal(res.scan.cleanup, 'ok');
  assert.equal(state.transport.files.has(PARENT_SCRIPT), false);
}));

test('audit --scan: a failing fetch question after the audit was saved carries auditId', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup({ files: { [at('a.txt')]: 'a1\n', [at('shell.php')]: '<?php\n' } });
  const inner = fakeExec(state);
  state.transport.exec = async (argv, opts) => {
    const out = await inner(argv, opts);
    return argv[0] === 'echo' ? out : { ...out, stdout: withScanRecords(out.stdout, SCAN_RECORDS) };
  };
  const ui = createScriptedUi({ auditScript: true, scanMode: 'fast' });
  ui.confirmFetch = async () => {
    throw new Error('boom');
  };
  let auditId = null;
  await assert.rejects(
    runAudit({
      git: repo.git, config: makeConfig(), ui, connect: state.connect, signal: new AbortController().signal, dataDir, now: () => NOW,
      scan: { sinceDays: 14, fetch: true },
    }),
    (err) => {
      auditId = err.auditId;
      return err.message === 'boom' && err.auditCleanup?.cleanup === 'ok';
    },
  );
  const saved = await readAuditFile(path.join(dataDir, 'audits', 'shop', 'stage', `${auditId}.json.gz`));
  assert.ok(saved.report);
}));

test('an error building the script arguments still removes the script', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup();
  const config = makeConfig();
  config.auditExclude = 5; // not iterable: skipArgs throws
  await assert.rejects(
    audit({ repo, dataDir, state, ui: createScriptedUi({ auditScript: true }), config }),
    (err) => err instanceof TypeError && err.auditCleanup?.cleanup === 'ok',
  );
  assert.equal(state.transport.files.has(PARENT_SCRIPT), false);
  assert.deepEqual(await pending(dataDir), []);
}));

test('plain audit asks no scan mode and has no scan result', () => withEnv(async ({ repo, dataDir }) => {
  const state = setup();
  const ui = createScriptedUi({ auditScript: true, scanMode: 'deep' });
  const res = await audit({ repo, dataDir, state, ui });
  assert.equal(res.scan, undefined);
  assert.deepEqual(ui.calls.filter(([n]) => n === 'chooseScanMode'), []);
}));

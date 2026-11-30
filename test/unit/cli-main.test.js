import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { main } from '../../src/cli/main.js';
import { createT } from '../../src/i18n/index.js';
import { createBackup, listBackups } from '../../src/engine/backup.js';
import { recordPendingScript } from '../../src/engine/audit-store.js';
import { makeRepo } from '../helpers/repo.js';
import { createMemoryTransport } from '../helpers/memory-transport.js';
import { gitBlobId } from '../../src/hash.js';

const WEBROOT = '/var/www/example';
const en = createT('en');
const pl = createT('pl');

function sink(isTTY = false) {
  const s = { isTTY, text: '', write(chunk) { s.text += String(chunk); return true; } };
  return s;
}

function makeIo({ home, cwd, lang = 'en_US.UTF-8', stdinTTY = false, stdoutTTY = false, connect, env = {} }) {
  const stdout = sink(stdoutTTY);
  const stderr = sink();
  const signals = new EventEmitter();
  return {
    stdout,
    stderr,
    signals,
    io: {
      stdin: { isTTY: stdinTTY },
      stdout,
      stderr,
      env: { LANG: lang, ...env },
      cwd,
      homeDir: home,
      platform: 'linux',
      connect,
      signals,
    },
  };
}

/** Repo with .ihadrop.json, a merge of a feature branch pushed to origin, private config in a temp HOME. */
async function setupProject({ host = '127.0.0.1', allowNonInteractive, exec = null } = {}) {
  const repo = await makeRepo();
  const home = await mkdtemp(path.join(tmpdir(), 'ihadrop-home-'));
  const projectCfg = {
    project: 'shop',
    environments: { stage: { host, webroot: WEBROOT, branch: 'main', url: 'https://example.com' } },
  };
  await repo.commit({ '.ihadrop.json': JSON.stringify(projectCfg, null, 2), 'a.txt': 'a1\n' }, 'base');
  await repo.push('main');
  await repo.git.run(['checkout', '--quiet', '-b', 'feat']);
  await repo.commit({ 'a.txt': 'a2\n', 'n.txt': 'n\n' }, 'change');
  await repo.git.run(['checkout', '--quiet', 'main']);
  await repo.merge('feat', 'merge feat');
  await repo.push('main');

  const cfgDir = path.join(home, '.config', 'ihadrop');
  await mkdir(cfgDir, { recursive: true });
  const priv = { environments: { stage: { username: 'deploy', ...(allowNonInteractive === undefined ? {} : { allowNonInteractive }) } } };
  const privPath = path.join(cfgDir, 'shop.json');
  await writeFile(privPath, JSON.stringify(priv));
  await chmod(privPath, 0o600);

  const transport = createMemoryTransport({ files: { [`${WEBROOT}/a.txt`]: 'a1\n' }, dirs: [WEBROOT], exec });
  const spy = { calls: 0 };
  const connect = async () => {
    spy.calls += 1;
    return transport;
  };
  const answers = async (obj) => {
    const file = path.join(home, 'answers.json');
    await writeFile(file, JSON.stringify(obj));
    return file;
  };
  return {
    repo, home, transport, connect, spy, answers,
    dataDir: path.join(home, '.local', 'share', 'ihadrop'),
    async cleanup() {
      await repo.cleanup();
      await rm(home, { recursive: true, force: true });
    },
  };
}

test('--help prints usage and exits 0', async () => {
  const { io, stdout, stderr } = makeIo({ home: tmpdir(), cwd: tmpdir() });
  assert.equal(await main(['--help'], io), 0);
  assert.ok(stdout.text.includes('ihadrop rollback'));
  assert.equal(stderr.text, '');
});

test('--version prints the package version and exits 0', async () => {
  const { io, stdout } = makeIo({ home: tmpdir(), cwd: tmpdir() });
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(await main(['--version'], io), 0);
  assert.equal(stdout.text.trim(), pkg.version);
});

test('usage errors exit 2', async () => {
  for (const argv of [['--yes', 'stage'],['stage', 'A..B', 'extra'], ['rollback', 'a', 'b'], ['--answers'],
    ['prune', '--older-than', '30'], ['prune', '--bogus'], ['config'], ['config', 'logs', 'maybe'], ['stage', '--all']]) {
    const { io, stderr, stdout } = makeIo({ home: tmpdir(), cwd: tmpdir() });
    assert.equal(await main(argv, io), 2, argv.join(' '));
    assert.ok(stderr.text.length > 0);
    assert.equal(stdout.text, '');
  }
});

test('ihadrop without arguments lists the environments of the project', async () => {
  const p = await setupProject();
  try {
    const { io, stdout, stderr } = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main([], io), 0, stderr.text);
    assert.ok(stdout.text.includes(en('envs.header', { project: 'shop' })), stdout.text);
    assert.ok(stdout.text.includes(en('envs.line', {
      name: 'stage', protocol: 'sftp', host: '127.0.0.1', port: 22, webroot: WEBROOT, branch: 'main',
    })), stdout.text);
    assert.ok(stdout.text.includes(en('envs.hint')), stdout.text);
    assert.equal(p.spy.calls, 0);
  } finally {
    await p.cleanup();
  }
});

test('ihadrop without arguments in a repository without config points to ihadrop init', async () => {
  const repo = await makeRepo();
  try {
    const { io, stdout } = makeIo({ home: tmpdir(), cwd: repo.dir, lang: 'pl_PL.UTF-8' });
    assert.equal(await main([], io), 0);
    assert.ok(stdout.text.includes(pl('envs.none')), stdout.text);
  } finally {
    await repo.cleanup();
  }
});

test('ihadrop without arguments outside a git repository says so and shows the usage', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ihadrop-norepo-'));
  try {
    const { io, stdout, stderr } = makeIo({ home: dir, cwd: dir });
    assert.equal(await main([], io), 2);
    assert.ok(stderr.text.includes(en('error.not-a-repo')), stderr.text);
    assert.ok(stderr.text.includes('ihadrop init'), stderr.text);
    assert.equal(stdout.text, '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('unknown env exits 1 with translated message in pl', async () => {
  const p = await setupProject();
  try {
    const { io, stderr } = makeIo({ home: p.home, cwd: p.repo.dir, lang: 'pl_PL.UTF-8', connect: p.connect });
    assert.equal(await main(['nope'], io), 1);
    assert.ok(stderr.text.includes(pl('error.env-unknown', { name: 'nope', known: 'stage' })), stderr.text);
    assert.equal(p.spy.calls, 0);
  } finally {
    await p.cleanup();
  }
});

test('deploy without a TTY and without answers is refused', async () => {
  const p = await setupProject();
  try {
    const { io, stderr } = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect, stdoutTTY: true });
    assert.equal(await main(['stage'], io), 1);
    assert.ok(stderr.text.includes(en('error.not-a-tty')));
    assert.equal(p.spy.calls, 0);
  } finally {
    await p.cleanup();
  }
});

test('answers file refused for a remote host without allowNonInteractive', async () => {
  const p = await setupProject({ host: 'example.com' });
  try {
    const file = await p.answers({ confirmWord: 'stage' });
    const { io, stderr } = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['stage', '--answers', file], io), 1);
    assert.ok(stderr.text.includes(en('error.non-interactive-refused', { env: 'stage', host: 'example.com' })));
    assert.equal(p.spy.calls, 0);
  } finally {
    await p.cleanup();
  }
});

test('deploy with answers file against 127.0.0.1 config exits 0', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers({ confirmWord: 'stage' });
    const { io, stdout, stderr, signals } = makeIo({ home: p.home, cwd: path.join(p.repo.dir), connect: p.connect });
    assert.equal(await main(['stage', '--answers', file], io), 0, stderr.text);
    assert.equal(p.transport.files.get(`${WEBROOT}/a.txt`).toString(), 'a2\n');
    assert.equal(p.transport.files.get(`${WEBROOT}/n.txt`).toString(), 'n\n');
    assert.ok(stdout.text.includes(en('report.done', { write: 2, delete: 0 })), stdout.text);
    assert.ok(stdout.text.includes('https://example.com'));
    assert.equal(stderr.text, '');
    assert.equal(signals.listenerCount('SIGINT'), 0, 'SIGINT handler removed');
  } finally {
    await p.cleanup();
  }
});

test('a command name as the range (ihadrop stage audit) hints at the command order', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers({ confirmWord: 'stage' });
    for (const cmd of ['audit', 'rollback', 'log']) {
      const { io, stderr } = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
      assert.equal(await main(['stage', cmd, '--answers', file], io), 1);
      assert.ok(stderr.text.includes(en('error.commit-unknown', { rev: `${cmd}^` })), stderr.text);
      assert.ok(stderr.text.includes(en('hint.command-order', { command: cmd, env: 'stage' })), stderr.text);
    }
    // an ordinary unknown revision gets no hint
    const { io, stderr } = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['stage', 'nosuchrev', '--answers', file], io), 1);
    assert.ok(!stderr.text.includes(en('hint.command-order', { command: 'nosuchrev', env: 'stage' })));
    assert.equal(p.spy.calls, 0);
  } finally {
    await p.cleanup();
  }
});

test('wrong confirm word in answers exits 3 and changes nothing', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers({ confirmWord: 'prod' });
    const { io, stdout } = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['stage', '--answers', file], io), 3);
    assert.ok(stdout.text.includes(en('report.aborted.word-mismatch')));
    assert.equal(p.transport.files.get(`${WEBROOT}/a.txt`).toString(), 'a1\n');
  } finally {
    await p.cleanup();
  }
});

test('SIGINT aborts the run with exit 3 and the handler is removed', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers({ confirmWord: 'stage' });
    let ctx;
    const connect = async () => {
      ctx.signals.emit('SIGINT');
      assert.equal(ctx.signals.listenerCount('SIGINT'), 0, 'second Ctrl+C falls back to the default');
      return p.transport;
    };
    ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect });
    assert.equal(await main(['stage', '--answers', file], ctx.io), 3);
    assert.ok(ctx.stdout.text.includes(en('report.aborted.signal')));
    assert.equal(p.transport.files.get(`${WEBROOT}/a.txt`).toString(), 'a1\n');
    assert.equal(ctx.signals.listenerCount('SIGINT'), 0);
  } finally {
    await p.cleanup();
  }
});

for (const sig of ['SIGHUP', 'SIGTERM']) {
  test(`N5: ${sig} aborts the run gracefully like SIGINT and all handlers are removed`, async () => {
    const p = await setupProject();
    try {
      const file = await p.answers({ confirmWord: 'stage' });
      let ctx;
      const connect = async () => {
        ctx.signals.emit(sig);
        for (const s of ['SIGINT', 'SIGHUP', 'SIGTERM']) {
          assert.equal(ctx.signals.listenerCount(s), 0, `${s} handler removed after the first signal`);
        }
        return p.transport;
      };
      ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect });
      assert.equal(await main(['stage', '--answers', file], ctx.io), 3);
      assert.ok(ctx.stdout.text.includes(en('report.aborted.signal')));
      assert.equal(p.transport.files.get(`${WEBROOT}/a.txt`).toString(), 'a1\n');
    } finally {
      await p.cleanup();
    }
  });
}

test('N5: signal handlers for SIGINT, SIGHUP and SIGTERM are removed after a normal run', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers({ confirmWord: 'stage' });
    let during = null;
    const ctx = makeIo({
      home: p.home,
      cwd: p.repo.dir,
      connect: async () => {
        during = ['SIGINT', 'SIGHUP', 'SIGTERM'].map((s) => ctx.signals.listenerCount(s));
        return p.transport;
      },
    });
    assert.equal(await main(['stage', '--answers', file], ctx.io), 0);
    assert.deepEqual(during, [1, 1, 1]);
    for (const s of ['SIGINT', 'SIGHUP', 'SIGTERM']) assert.equal(ctx.signals.listenerCount(s), 0, s);
  } finally {
    await p.cleanup();
  }
});

test('N5: a vanished terminal (EPIPE on stdout) cannot crash the run mid-file', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers({ confirmWord: 'stage' });
    const ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    const out = new EventEmitter();
    out.isTTY = false;
    out.write = () => {
      out.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      return false;
    };
    ctx.io.stdout = out;
    assert.equal(await main(['stage', '--answers', file], ctx.io), 0, ctx.stderr.text);
    assert.equal(p.transport.files.get(`${WEBROOT}/a.txt`).toString(), 'a2\n');
    assert.equal(p.transport.files.get(`${WEBROOT}/n.txt`).toString(), 'n\n');
    assert.equal(out.listenerCount('error'), 0, 'error handler removed after the run');
  } finally {
    await p.cleanup();
  }
});

test('SIGINT before the UI exists still interrupts its first prompt', { timeout: 10000 }, async () => {
  const p = await setupProject();
  try {
    // HEAD is not a merge any more, so the engine asks for the range before connecting.
    await p.repo.commit({ 'b.txt': 'b\n' }, 'plain');
    await p.repo.push('main');
    const stdin = new PassThrough();
    stdin.isTTY = true;
    stdin.setRawMode = () => stdin;
    const stdout = new PassThrough();
    stdout.isTTY = true;
    let out = '';
    stdout.on('data', (d) => {
      out += d.toString('utf8');
    });
    const ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    ctx.io.stdin = stdin;
    ctx.io.stdout = stdout;
    ctx.io.env.NO_COLOR = '1';
    const run = main(['stage'], ctx.io);
    ctx.signals.emit('SIGINT'); // before loadConfig/selectUi have run
    assert.equal(await run, 3, ctx.stderr.text + out);
    assert.equal(p.spy.calls, 0);
    assert.ok(out.includes(en('report.aborted.user')) || out.includes(en('report.aborted.signal')), out);
  } finally {
    await p.cleanup();
  }
});

test('unexpected errors print a generic message, stack only with IHADROP_DEBUG', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers({ confirmWord: 'stage' });
    const connect = async () => {
      throw new Error('boom');
    };
    let ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect });
    assert.equal(await main(['stage', '--answers', file], ctx.io), 1);
    assert.ok(ctx.stderr.text.includes(en('cli.unexpected', { message: 'boom' })));
    assert.ok(!/\n\s+at /.test(ctx.stderr.text), 'no stack trace');

    ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect, env: { IHADROP_DEBUG: '1' } });
    assert.equal(await main(['stage', '--answers', file], ctx.io), 1);
    assert.ok(/\n\s+at /.test(ctx.stderr.text), 'stack trace in debug mode');
  } finally {
    await p.cleanup();
  }
});

test('rollback without id lists backups', async () => {
  const p = await setupProject();
  try {
    let ctx = makeIo({ home: p.home, cwd: p.repo.dir });
    assert.equal(await main(['rollback'], ctx.io), 0);
    assert.ok(ctx.stdout.text.includes(en('report.backups.empty', { project: 'shop' })));

    const backup = await createBackup({ dataDir: p.dataDir, project: 'shop', env: 'stage', now: new Date(2026, 10, 15, 12, 0, 0) });
    await backup.writeManifest({ id: backup.id, kind: 'deploy', env: 'stage', startedAt: '2026-11-15T11:00:00.000Z', status: 'done', items: [] });
    ctx = makeIo({ home: p.home, cwd: p.repo.dir });
    assert.equal(await main(['rollback'], ctx.io), 0);
    assert.ok(ctx.stdout.text.includes(`stage/${backup.id}`), ctx.stdout.text);
  } finally {
    await p.cleanup();
  }
});

test('rollback <id> restores the deployed files', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers({ confirmWord: 'stage', confirmDeletes: true });
    let ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['stage', '--answers', file], ctx.io), 0, ctx.stderr.text);
    const [latest] = await listBackups({ dataDir: p.dataDir, project: 'shop' });

    ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['rollback', latest.id, '--answers', file], ctx.io), 0, ctx.stderr.text + ctx.stdout.text);
    assert.equal(p.transport.files.get(`${WEBROOT}/a.txt`).toString(), 'a1\n');
    assert.equal(p.transport.files.has(`${WEBROOT}/n.txt`), false);
  } finally {
    await p.cleanup();
  }
});

// --- audit ---

/** NUL-separated manifest as the PHP script prints it, for `files` (rel path -> content). */
function manifestOutput(files) {
  const parts = [];
  for (const [rel, content] of Object.entries(files)) {
    const buf = Buffer.from(content);
    parts.push('F', rel, gitBlobId(buf, 'sha1'), gitBlobId(buf, 'sha1'), String(buf.length));
  }
  parts.push('END', String(Object.keys(files).length));
  return Buffer.from(parts.join('\0') + '\0');
}

/** Fake SSH exec: answers the probe, the script run lists the server's webroot files. */
function auditExec(get) {
  return async (argv) => {
    if (argv[0] === 'echo') return { code: 0, stdout: Buffer.from(`${argv[1]}\n`), stderr: Buffer.alloc(0) };
    const files = {};
    for (const [p, buf] of get().files) if (p.startsWith(`${WEBROOT}/`)) files[p.slice(WEBROOT.length + 1)] = buf.toString('latin1');
    return { code: 0, stdout: manifestOutput(files), stderr: Buffer.alloc(0) };
  };
}

async function setupAudit(execImpl) {
  const p = await setupProject({ exec: (argv, opts) => (execImpl ?? auditExec(() => p.transport))(argv, opts) });
  return p;
}

const logEvents = async (dataDir) => {
  const dir = path.join(dataDir, 'logs', 'shop');
  const [name] = await readdir(dir);
  return (await readFile(path.join(dir, name), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
};

test('audit without an environment lists the audits of the project', async () => {
  const p = await setupProject();
  try {
    const ctx = makeIo({ home: p.home, cwd: p.repo.dir });
    assert.equal(await main(['audit'], ctx.io), 0, ctx.stderr.text);
    assert.ok(ctx.stdout.text.includes(en('audit.list.empty', { project: 'shop' })), ctx.stdout.text);
  } finally {
    await p.cleanup();
  }
});

test('audit <env> with consent: older line with commit and date, saved, logged, listed', async () => {
  const p = await setupAudit();
  try {
    const file = await p.answers({ auditScript: true });
    let ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['audit', 'stage', '--answers', file], ctx.io), 0, ctx.stderr.text + ctx.stdout.text);
    // a.txt on the server is the version of the "base" commit
    const log = (await p.repo.git.run(['log', '--format=%H %cs %s', 'main'])).trim().split('\n');
    const [commit, date] = log.find((l) => l.endsWith(' base')).split(' ');
    assert.ok(ctx.stdout.text.includes(`a.txt - ${commit.slice(0, 10)} ${date} base`), ctx.stdout.text);
    assert.ok(ctx.stdout.text.includes(`${en('audit.category.missing')} (1):`), ctx.stdout.text);
    assert.ok(ctx.stdout.text.includes(en('audit.cleanup.ok', { path: '/var/www/ihadrop-audit.php' })), ctx.stdout.text);
    assert.equal(p.transport.files.has('/var/www/ihadrop-audit.php'), false);

    const events = await logEvents(p.dataDir);
    assert.deepEqual(events.map((e) => e.type), ['start', 'answer', 'end']);
    assert.equal(events[0].kind, 'audit');
    assert.equal(events[1].question, 'audit-script');
    assert.equal(events[1].answer, true);
    assert.equal(events[2].status, 'done');
    assert.equal(events[2].counts.older, 1);
    assert.equal(events[2].cleanup, 'ok');

    ctx = makeIo({ home: p.home, cwd: p.repo.dir });
    assert.equal(await main(['audit'], ctx.io), 0);
    assert.ok(ctx.stdout.text.includes(`stage/${events[2].auditId}`), ctx.stdout.text);
  } finally {
    await p.cleanup();
  }
});

test('audit <env> without consent exits 3 and writes nothing to the server', async () => {
  const p = await setupAudit();
  try {
    const file = await p.answers({});
    const ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['audit', 'stage', '--answers', file], ctx.io), 3);
    assert.ok(ctx.stdout.text.includes(en('audit.aborted.user')), ctx.stdout.text);
    assert.deepEqual(p.transport.ops, []);
    const events = await logEvents(p.dataDir);
    assert.equal(events.at(-1).status, 'aborted');
    assert.equal(events[1].answer, false);
  } finally {
    await p.cleanup();
  }
});

test('audit <env>: an error after the upload with a failed removal warns with the path', async () => {
  const p = await setupAudit(async (argv) => {
    if (argv[0] === 'echo') return { code: 0, stdout: Buffer.from(`${argv[1]}\n`), stderr: Buffer.alloc(0) };
    throw new Error('boom');
  });
  try {
    p.transport.remove = async () => { throw new Error('denied'); };
    const file = await p.answers({ auditScript: true });
    const ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['audit', 'stage', '--answers', file], ctx.io), 1);
    assert.ok(ctx.stderr.text.includes(en('cli.unexpected', { message: 'boom' })), ctx.stderr.text);
    assert.ok(ctx.stderr.text.includes(en('audit.cleanup.failed', { path: '/var/www/ihadrop-audit.php' })), ctx.stderr.text);
    const events = await logEvents(p.dataDir);
    assert.equal(events.at(-1).type, 'error');
    assert.equal(events.at(-1).auditCleanup.cleanup, 'failed');
  } finally {
    await p.cleanup();
  }
});

test('audit <env>: done but the script could not be removed exits 1 and says the script was left', async () => {
  const p = await setupAudit();
  try {
    p.transport.remove = async () => { throw new Error('denied'); };
    const file = await p.answers({ auditScript: true });
    const ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['audit', 'stage', '--answers', file], ctx.io), 1);
    assert.ok(ctx.stdout.text.includes(en('audit.done.script-left')), ctx.stdout.text);
    assert.ok(!ctx.stdout.text.includes(`${en('audit.done')}\n`), ctx.stdout.text);
    assert.ok(ctx.stdout.text.includes(en('audit.cleanup.failed', { path: '/var/www/ihadrop-audit.php' })), ctx.stdout.text);
    const events = await logEvents(p.dataDir);
    assert.equal(events.at(-1).status, 'done');
    assert.equal(events.at(-1).cleanup, 'failed');
  } finally {
    await p.cleanup();
  }
});

test('audit <env> refused: the log still names scripts left by earlier runs', async () => {
  const p = await setupAudit();
  try {
    const left = `${WEBROOT}/ihadrop-audit.php`;
    p.transport.files.set(left, Buffer.from('left over'));
    await recordPendingScript({ dataDir: p.dataDir, project: 'shop', env: 'stage', path: left });
    const file = await p.answers({});
    const ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['audit', 'stage', '--answers', file], ctx.io), 3);
    const events = await logEvents(p.dataDir);
    assert.equal(events.at(-1).type, 'end');
    assert.equal(events.at(-1).reason, 'user');
    assert.deepEqual(events.at(-1).staleAuditScripts, [left]);
  } finally {
    await p.cleanup();
  }
});

test('rollback of an unknown backup exits 1', async () => {
  const p = await setupProject();
  try {
    const ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['rollback', 'stage/2020-01-01_000000'], ctx.io), 1);
    assert.ok(ctx.stderr.text.includes(en('error.backup-not-found', { ref: 'stage/2020-01-01_000000' })));
  } finally {
    await p.cleanup();
  }
});

test('init without a TTY is refused before any question, nothing is written', async () => {
  const p = await setupProject();
  try {
    const { io, stderr } = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect, stdoutTTY: true });
    assert.equal(await main(['init'], io), 1);
    assert.ok(stderr.text.includes(en('error.not-a-tty')), stderr.text);
    assert.equal(p.spy.calls, 0);
  } finally {
    await p.cleanup();
  }
});

test('init outside a git repository exits 1 with not-a-repo', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ihadrop-norepo-'));
  try {
    const { io, stderr } = makeIo({ home: dir, cwd: dir, stdinTTY: true, stdoutTTY: true });
    assert.equal(await main(['init'], io), 1);
    assert.ok(stderr.text.includes(en('error.not-a-repo')), stderr.text);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('env add takes the interface language from the private config', { timeout: 10000 }, async () => {
  const p = await setupProject();
  try {
    const privPath = path.join(p.home, '.config', 'ihadrop', 'shop.json');
    await writeFile(privPath, JSON.stringify({ language: 'pl', environments: { stage: { username: 'deploy' } } }));
    const stdin = new PassThrough();
    stdin.isTTY = true;
    stdin.setRawMode = () => stdin;
    const stdout = new PassThrough();
    stdout.isTTY = true;
    let out = '';
    stdout.on('data', (d) => {
      out += d.toString('utf8');
    });
    const ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    ctx.io.stdin = stdin;
    ctx.io.stdout = stdout;
    ctx.io.env.NO_COLOR = '1';
    const run = main(['env', 'add'], ctx.io);
    stdin.end(); // end of input: the first question is answered with "abort"
    assert.equal(await run, 3, ctx.stderr.text + out);
    assert.ok(out.includes(pl('wizard.aborted')), out);
    assert.ok(!out.includes(en('wizard.aborted')), out);
  } finally {
    await p.cleanup();
  }
});

test('env without add and env add with too many arguments exit 2', async () => {
  for (const argv of [['env'], ['env', 'list'], ['env', 'add', 'a', 'b'], ['init', 'x']]) {
    const { io, stderr } = makeIo({ home: tmpdir(), cwd: tmpdir() });
    assert.equal(await main(argv, io), 2, argv.join(' '));
    assert.ok(stderr.text.length > 0);
  }
});

test('--answers with init or env add is a usage error', async () => {
  for (const argv of [['init', '--answers', 'a.json'], ['env', 'add', 'x', '--answers', 'a.json']]) {
    const { io, stderr } = makeIo({ home: tmpdir(), cwd: tmpdir(), stdinTTY: true, stdoutTTY: true });
    assert.equal(await main(argv, io), 2, argv.join(' '));
    assert.ok(stderr.text.length > 0);
  }
});

test('--help lists init and env add', async () => {
  const { io, stdout } = makeIo({ home: tmpdir(), cwd: tmpdir() });
  assert.equal(await main(['--help'], io), 0);
  assert.ok(stdout.text.includes('ihadrop init'));
  assert.ok(stdout.text.includes('ihadrop env add [name]'));
});

const SIZE_COMMANDS = ['ihadrop prune', 'ihadrop prune --all'];

async function writePrivate(home, extra) {
  const file = path.join(home, '.config', 'ihadrop', 'shop.json');
  await writeFile(file, JSON.stringify({ environments: { stage: { username: 'deploy' } }, ...extra }));
  await chmod(file, 0o600);
}

test('deploy prints the local data size line with the three commands', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers({ confirmWord: 'stage' });
    const { io, stdout, stderr } = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['stage', '--answers', file], io), 0, stderr.text);
    const line = stdout.text.split('\n').find((l) => l.startsWith('Local ihadrop data:'));
    assert.ok(line, stdout.text);
    for (const c of [...SIZE_COMMANDS, 'ihadrop config logs off']) assert.ok(line.includes(c), line);
    assert.match(line, /\(audits .+, backups .+, logs .+, scans .+\)/);
    assert.ok(stdout.text.indexOf(line) > stdout.text.indexOf('Log of this run:'), stdout.text);
  } finally {
    await p.cleanup();
  }
});

test('the size line is in Polish with a decimal comma', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers({ confirmWord: 'stage' });
    const { io, stdout } = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect, lang: 'pl_PL.UTF-8' });
    io.dataSize = async () => ({
      total: 2048, audits: 512, backups: 512, logs: 512, scans: 512,
    });
    assert.equal(await main(['stage', '--answers', file], io), 0);
    assert.ok(stdout.text.includes('Dane lokalne ihadrop: 2 KB (audyty 512 B, kopie 512 B, logi 512 B, skany 512 B)'), stdout.text);
  } finally {
    await p.cleanup();
  }
});

test('logs off for the project: no log file, report says so, size line suggests switching on', async () => {
  const p = await setupProject();
  try {
    await writePrivate(p.home, { logs: false });
    const file = await p.answers({ confirmWord: 'stage' });
    const { io, stdout, stderr } = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['stage', '--answers', file], io), 0, stderr.text);
    assert.deepEqual(await readdir(path.join(p.dataDir, 'logs')).catch(() => []), []);
    assert.deepEqual(await readdir(path.join(p.dataDir, 'logs', 'shop')).catch(() => []), []);
    assert.ok(stdout.text.includes(en('report.log-off', { command: 'ihadrop config logs on' })), stdout.text);
    assert.equal(stdout.text.includes('Log of this run:'), false);
    assert.ok(stdout.text.includes('ihadrop config logs on'));
    assert.equal(stdout.text.includes('ihadrop config logs off'), false);
    assert.ok(stdout.text.includes('ihadrop prune --all'));
  } finally {
    await p.cleanup();
  }
});

test('ihadrop log still lists a log written before logs were switched off', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers({ confirmWord: 'stage' });
    let ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['stage', '--answers', file], ctx.io), 0, ctx.stderr.text);
    const [name] = await readdir(path.join(p.dataDir, 'logs', 'shop'));
    await writePrivate(p.home, { logs: false });
    ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['log'], ctx.io), 0, ctx.stderr.text);
    assert.ok(ctx.stdout.text.includes(name.replace('.jsonl', '')), ctx.stdout.text);
    assert.equal(ctx.stdout.text.includes('Local ihadrop data'), false);
  } finally {
    await p.cleanup();
  }
});

test('logs off globally: the hints say --all', async () => {
  const p = await setupProject();
  try {
    const g = path.join(p.home, '.config', 'ihadrop', '_global.json');
    await writeFile(g, JSON.stringify({ logs: false }));
    await chmod(g, 0o600);
    const file = await p.answers({ confirmWord: 'stage' });
    const { io, stdout, stderr } = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['stage', '--answers', file], io), 0, stderr.text);
    assert.ok(stdout.text.includes(en('report.log-off', { command: 'ihadrop config logs on --all' })), stdout.text);
    assert.ok(stdout.text.includes('ihadrop config logs on --all'));
    assert.deepEqual(await readdir(path.join(p.dataDir, 'logs', 'shop')).catch(() => []), []);
  } finally {
    await p.cleanup();
  }
});

test('deploy with an invalid _global.json warns on stderr and still logs', async () => {
  const p = await setupProject();
  try {
    const g = path.join(p.home, '.config', 'ihadrop', '_global.json');
    await writeFile(g, JSON.stringify({ colour: 'red' }));
    await chmod(g, 0o600);
    const file = await p.answers({ confirmWord: 'stage' });
    const { io, stdout, stderr } = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['stage', '--answers', file], io), 0, stderr.text);
    assert.ok(stderr.text.includes('run logs stay on'), stderr.text);
    assert.ok(stderr.text.includes(g) && stderr.text.includes('colour'), stderr.text);
    assert.equal((await readdir(path.join(p.dataDir, 'logs', 'shop'))).length, 1);
    assert.ok(stdout.text.includes('Log of this run:'), stdout.text);
  } finally {
    await p.cleanup();
  }
});

test('rollback with a _global.json of wrong permissions warns in Polish and succeeds', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers({ confirmWord: 'stage', confirmDeletes: true });
    let ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['stage', '--answers', file], ctx.io), 0, ctx.stderr.text);
    const [latest] = await listBackups({ dataDir: p.dataDir, project: 'shop' });
    const g = path.join(p.home, '.config', 'ihadrop', '_global.json');
    await writeFile(g, JSON.stringify({ logs: false }));
    await chmod(g, 0o644);
    ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect, lang: 'pl_PL.UTF-8' });
    assert.equal(await main(['rollback', latest.id, '--answers', file], ctx.io), 0, ctx.stderr.text);
    assert.ok(ctx.stderr.text.includes(pl('log.settings-unreadable', { detail: '' }).split('(')[0]), ctx.stderr.text);
    assert.ok(ctx.stderr.text.includes(g), ctx.stderr.text);
    assert.equal(p.transport.files.get(`${WEBROOT}/a.txt`).toString(), 'a1\n');
  } finally {
    await p.cleanup();
  }
});

test('a failing size computation omits the line without failing the run', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers({ confirmWord: 'stage' });
    const { io, stdout, stderr } = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    io.dataSize = async () => { throw new Error('boom'); };
    assert.equal(await main(['stage', '--answers', file], io), 0, stderr.text);
    assert.equal(stdout.text.includes('Local ihadrop data'), false);
    assert.equal(stderr.text, '');
  } finally {
    await p.cleanup();
  }
});

test('a missing data directory (null size) omits the line', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers({ confirmWord: 'stage' });
    const { io, stdout } = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    io.dataSize = async () => null;
    assert.equal(await main(['stage', '--answers', file], io), 0);
    assert.equal(stdout.text.includes('Local ihadrop data'), false);
  } finally {
    await p.cleanup();
  }
});

test('an error after the configuration was loaded prints the size line on stderr', async () => {
  const p = await setupProject({ host: 'example.com' });
  try {
    const file = await p.answers({ confirmWord: 'stage' });
    const { io, stdout, stderr } = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['stage', '--answers', file], io), 1);
    assert.ok(stderr.text.includes('Local ihadrop data:'), stderr.text);
    assert.equal(stdout.text, '');
  } finally {
    await p.cleanup();
  }
});

test('an error before the configuration is loaded prints no size line', async () => {
  const p = await setupProject();
  try {
    const { io, stderr } = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    assert.equal(await main(['nope'], io), 1);
    assert.equal(stderr.text.includes('Local ihadrop data'), false);
  } finally {
    await p.cleanup();
  }
});

test('audit and rollback print the size line, listing commands do not', async () => {
  const p = await setupAudit();
  try {
    const file = await p.answers({ auditScript: true });
    let ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
    await main(['audit', 'stage', '--answers', file], ctx.io);
    assert.ok(ctx.stdout.text.includes('Local ihadrop data:'), ctx.stdout.text);
    for (const argv of [['audit'], ['rollback'], []]) {
      ctx = makeIo({ home: p.home, cwd: p.repo.dir, connect: p.connect });
      await main(argv, ctx.io);
      assert.equal(ctx.stdout.text.includes('Local ihadrop data'), false, argv.join(' '));
    }
  } finally {
    await p.cleanup();
  }
});

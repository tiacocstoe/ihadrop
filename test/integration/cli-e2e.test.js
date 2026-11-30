import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { connectSftp } from '../../src/transport/sftp.js';
import { formatEntry } from '../../src/transport/known-hosts.js';
import { makeRepo } from '../helpers/repo.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';
import { startSftp } from './helpers/sftp-container.js';

const execFileAsync = promisify(execFile);
const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/ihadrop.js');

let srv;
const temps = [];

before(async () => {
  srv = await startSftp();
});

after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
  if (srv) await srv.stop();
});

async function tempDir(prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

const inContainer = (remote) => `/home/test${remote}`;

/** Seeds the server through a separate, pre-trusted HOME (never the CLI's HOME). */
async function seedServer(files) {
  const home = await tempDir('ihadrop-seed-home-');
  await mkdir(path.join(home, '.ssh'), { mode: 0o700 });
  await writeFile(
    path.join(home, '.ssh', 'known_hosts'),
    `${formatEntry(srv.host, srv.port, 'ssh-ed25519', srv.hostKeyB64)}\n`,
  );
  const t = await connectSftp({
    host: srv.host,
    port: srv.port,
    username: srv.username,
    privateKey: srv.privateKeyPath,
    knownHostsPath: path.join(home, '.ssh', 'known_hosts'),
    ui: createScriptedUi(),
    env: {},
    platform: 'linux',
  });
  try {
    for (const [file, content] of Object.entries(files)) {
      await t.mkdirp(path.posix.dirname(file));
      await t.write(file, Buffer.from(content));
    }
  } finally {
    await t.close();
  }
}

/**
 * Repo on branch `stage` whose HEAD is a pushed merge commit (feature: a.txt a1 -> a2,
 * del.txt deleted, new.txt added), project and private config, temp HOME/XDG dirs.
 */
async function fixture(webroot) {
  const repo = await makeRepo();
  temps.push(path.dirname(repo.dir));
  await repo.commit({ 'a.txt': 'a1\n', 'del.txt': 'gone\n' }, 'base');
  await execFileAsync('git', ['checkout', '--quiet', '-b', 'stage'], { cwd: repo.dir });
  await execFileAsync('git', ['checkout', '--quiet', '-b', 'feature'], { cwd: repo.dir });
  await repo.commit({ 'a.txt': 'a2\n', 'del.txt': null, 'new.txt': 'n\n' }, 'feature');
  await execFileAsync('git', ['checkout', '--quiet', 'stage'], { cwd: repo.dir });
  await repo.merge('feature', 'merge feature');
  await repo.push('stage');

  await writeFile(path.join(repo.dir, '.ihadrop.json'), JSON.stringify({
    project: 'shop',
    environments: {
      stage: { host: srv.host, port: srv.port, webroot, branch: 'stage' },
    },
  }));

  const home = await tempDir('ihadrop-home-');
  const configHome = path.join(home, 'config');
  const dataHome = path.join(home, 'data');
  await mkdir(path.join(configHome, 'ihadrop'), { recursive: true });
  await writeFile(
    path.join(configHome, 'ihadrop', 'shop.json'),
    JSON.stringify({
      environments: { stage: { username: srv.username, privateKey: srv.privateKeyPath } },
    }),
    { mode: 0o600 },
  );

  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    XDG_DATA_HOME: dataHome,
    LANG: 'en_US.UTF-8',
  };
  return { repo, home, env };
}

async function writeAnswers(answers) {
  const file = path.join(await tempDir('ihadrop-answers-'), 'answers.json');
  await writeFile(file, JSON.stringify(answers));
  return file;
}

/** Runs the CLI with a non-TTY stdin; resolves with the exit code instead of rejecting. */
async function runCli(fx, args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [BIN, ...args], {
      cwd: fx.repo.dir,
      env: fx.env,
      timeout: 60000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    if (typeof err.code !== 'number') throw err;
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

const cat = (webroot, rel) => srv.exec(['cat', inContainer(`${webroot}/${rel}`)]);
const exists = (webroot, rel) => {
  try {
    srv.exec(['test', '-e', inContainer(`${webroot}/${rel}`)]);
    return true;
  } catch {
    return false;
  }
};

const ANSWERS = { hostKeyFingerprint: undefined, confirmWord: 'stage', confirmDeletes: true };

test('deploy via answers file uploads, verifies and prints backup id', async () => {
  const webroot = '/www/e2e-deploy';
  await seedServer({ [`${webroot}/a.txt`]: 'a1\n', [`${webroot}/del.txt`]: 'gone\n' });
  const fx = await fixture(webroot);
  const answers = await writeAnswers({ ...ANSWERS, hostKeyFingerprint: srv.hostKeyFingerprint });

  const res = await runCli(fx, ['stage', '--answers', answers]);
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.match(res.stdout, /Done: 2 written, 1 deleted, verified on the server\./);
  assert.match(res.stdout, /Backup: \S+ \(undo: ihadrop rollback stage\/\S+\)/);
  assert.equal(cat(webroot, 'a.txt'), 'a2\n');
  assert.equal(cat(webroot, 'new.txt'), 'n\n');
  assert.equal(exists(webroot, 'del.txt'), false);
  assert.equal(
    await readFile(path.join(fx.home, '.ssh', 'known_hosts'), 'utf8'),
    `[127.0.0.1]:2222 ssh-ed25519 ${srv.hostKeyB64}\n`,
  );
});

test('drift without answer aborts with exit 3 and server unchanged', async () => {
  const webroot = '/www/e2e-drift';
  await seedServer({
    [`${webroot}/a.txt`]: 'hand edited on the server\n',
    [`${webroot}/del.txt`]: 'gone\n',
  });
  const fx = await fixture(webroot);
  const answers = await writeAnswers({ ...ANSWERS, hostKeyFingerprint: srv.hostKeyFingerprint });

  const res = await runCli(fx, ['stage', '--answers', answers]);
  assert.equal(res.code, 3, res.stderr + res.stdout);
  assert.match(res.stdout, /Aborted\. Nothing was changed on the server\./);
  assert.equal(cat(webroot, 'a.txt'), 'hand edited on the server\n');
  assert.equal(cat(webroot, 'del.txt'), 'gone\n');
  assert.equal(exists(webroot, 'new.txt'), false);
});

test('stdin redirected without --answers is refused with exit 1', async () => {
  const webroot = '/www/e2e-notty';
  await seedServer({ [`${webroot}/a.txt`]: 'a1\n', [`${webroot}/del.txt`]: 'gone\n' });
  const fx = await fixture(webroot);

  const res = await runCli(fx, ['stage']);
  assert.equal(res.code, 1, res.stderr + res.stdout);
  assert.match(res.stderr, /real terminal/);
  assert.equal(cat(webroot, 'a.txt'), 'a1\n');
  assert.equal(exists(webroot, 'new.txt'), false);
});

test('rollback <id> via answers file restores server', async () => {
  const webroot = '/www/e2e-rollback';
  await seedServer({ [`${webroot}/a.txt`]: 'a1\n', [`${webroot}/del.txt`]: 'gone\n' });
  const fx = await fixture(webroot);
  const answers = await writeAnswers({ ...ANSWERS, hostKeyFingerprint: srv.hostKeyFingerprint });

  const deploy = await runCli(fx, ['stage', '--answers', answers]);
  assert.equal(deploy.code, 0, deploy.stderr + deploy.stdout);
  const id = /undo: ihadrop rollback (\S+)\)/.exec(deploy.stdout)[1];
  assert.equal(cat(webroot, 'a.txt'), 'a2\n');

  const list = await runCli(fx, ['rollback']);
  assert.equal(list.code, 0, list.stderr);
  assert.ok(list.stdout.includes(id.split('/')[1]), list.stdout);

  const rb = await runCli(fx, ['rollback', id, '--answers', answers]);
  assert.equal(rb.code, 0, rb.stderr + rb.stdout);
  assert.equal(cat(webroot, 'a.txt'), 'a1\n');
  assert.equal(cat(webroot, 'del.txt'), 'gone\n');
  assert.equal(exists(webroot, 'new.txt'), false);
});

test('no ihadrop-tmp files left on server after any scenario', () => {
  assert.equal(srv.exec(['find', '/home/test/www', '-name', '*.ihadrop-tmp-*']), '');
});

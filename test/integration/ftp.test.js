import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { makeRepo } from '../helpers/repo.js';
import { startFtp } from './helpers/ftp-container.js';

const execFileAsync = promisify(execFile);
const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/ihadrop.js');
const POLISH = 'zażółć gęślą.txt';
const BINARY = Buffer.from([0, 1, 2, 255, 254, 13, 10, 0]);

let srv;
const temps = [];

before(async () => {
  srv = await startFtp();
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

const inContainer = (webroot, rel) => path.posix.join(srv.containerRoot, webroot, rel);

/** Writes files into the container (exact bytes, owned by `test`). */
function seed(webroot, files) {
  srv.exec(['sh', '-c', 'rm -rf "$0" && mkdir -p "$0"', inContainer(webroot, '')]);
  for (const [rel, content] of Object.entries(files)) {
    const file = inContainer(webroot, rel);
    srv.exec(['sh', '-c', 'mkdir -p "$(dirname "$1")" && printf %s "$0" > "$1"', content, file]);
  }
  srv.exec(['chown', '-R', 'test:test', `${srv.containerRoot}/www`]);
}
const cat = (webroot, rel) => srv.exec(['cat', inContainer(webroot, rel)]);
const exists = (webroot, rel) => {
  try {
    srv.exec(['test', '-e', inContainer(webroot, rel)]);
    return true;
  } catch {
    return false;
  }
};
// Every path under the webroot with its content hash (busybox: no find -printf).
const listing = (webroot) => srv.exec([
  'sh', '-c', 'cd "$0" && find . | sort | while read -r f; do if [ -f "$f" ]; then echo "$f $(md5sum < "$f")"; else echo "$f/"; fi; done',
  inContainer(webroot, ''),
]);

/**
 * Repo on branch `stage`: base has a.txt, del.txt, .htaccess; the change
 * edits a.txt and .htaccess, deletes del.txt, adds a file with spaces and
 * Polish letters and a binary file. Returns the range base..head.
 */
async function fixture({ webroot, protocol = 'ftps', password = srv.password, passwordCommand, home } = {}) {
  const repo = await makeRepo();
  temps.push(path.dirname(repo.dir));
  await execFileAsync('git', ['checkout', '--quiet', '-b', 'stage'], { cwd: repo.dir });
  const base = (await repo.commit({ 'a.txt': 'a1\n', 'del.txt': 'gone\n', '.htaccess': 'h1\n' }, 'base')).trim();
  await writeFile(path.join(repo.dir, 'bin.dat'), BINARY);
  const head = (await repo.commit({
    'a.txt': 'a2\n', 'del.txt': null, '.htaccess': 'h2\n', [`dir with space/${POLISH}`]: 'pl\n',
  }, 'change')).trim();
  await repo.push('stage');

  await writeFile(path.join(repo.dir, '.ihadrop.json'), JSON.stringify({
    project: 'ftpshop',
    environments: {
      stage: { host: srv.host, port: srv.port, protocol, webroot, branch: 'stage', connections: 3 },
    },
  }));
  const homeDir = home ?? await tempDir('ihadrop-ftp-home-');
  const configHome = path.join(homeDir, 'config');
  await mkdir(path.join(configHome, 'ihadrop'), { recursive: true });
  await writeFile(
    path.join(configHome, 'ihadrop', 'ftpshop.json'),
    JSON.stringify({ environments: {
      stage: passwordCommand ? { username: srv.username, passwordCommand } : { username: srv.username, password },
    } }),
    { mode: 0o600 },
  );
  const env = {
    PATH: process.env.PATH, HOME: homeDir, XDG_CONFIG_HOME: configHome, XDG_DATA_HOME: path.join(homeDir, 'data'), LANG: 'en_US.UTF-8',
  };
  return { repo, home: homeDir, configHome, env, range: `${base}..${head}` };
}

async function writeAnswers(answers) {
  const file = path.join(await tempDir('ihadrop-ftp-answers-'), 'answers.json');
  await writeFile(file, JSON.stringify(answers));
  return file;
}

async function runCli(fx, args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [BIN, ...args], {
      cwd: fx.repo.dir, env: fx.env, timeout: 120000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    if (typeof err.code !== 'number') throw err;
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

const SERVER_BEFORE = { 'a.txt': 'a1\n', 'del.txt': 'gone\n', '.htaccess': 'h1\n' };
const answersFor = (over = {}) => writeAnswers({
  confirmDeletes: true, confirmWord: 'stage', hostKeyFingerprint: srv.certFingerprint, ...over,
});

test('ftps deploy: certificate accepted, files uploaded and verified, dotfile seen', async () => {
  const webroot = '/www/deploy';
  seed(webroot, SERVER_BEFORE);
  const fx = await fixture({ webroot });
  const res = await runCli(fx, ['stage', fx.range, '--answers', await answersFor()]);
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.match(res.stdout, /verified on the server/);
  assert.ok(!res.stderr.includes('Warning'), res.stderr);
  assert.equal(cat(webroot, 'a.txt'), 'a2\n');
  assert.equal(cat(webroot, '.htaccess'), 'h2\n');
  assert.equal(cat(webroot, `dir with space/${POLISH}`), 'pl\n');
  assert.deepEqual(Buffer.from(srv.exec(['base64', inContainer(webroot, 'bin.dat')]).replace(/\s/g, ''), 'base64'), BINARY);
  assert.equal(exists(webroot, 'del.txt'), false);
  const known = await readFile(path.join(fx.configHome, 'ihadrop', 'known_certs'), 'utf8');
  assert.equal(known, `127.0.0.1:2121 sha256 ${srv.certFingerprint}\n`);
  assert.equal(srv.exec(['find', `${srv.containerRoot}/www`, '-name', '*.ihadrop-tmp-*']), '');

  // second run over the same range: everything is already there
  const again = await runCli(fx, ['stage', fx.range, '--answers', await answersFor()]);
  assert.equal(again.code, 0, again.stderr + again.stdout);
});

test('ftps drift is detected, overwritten by answer, and rollback restores it', async () => {
  const webroot = '/www/drift';
  seed(webroot, { ...SERVER_BEFORE, '.htaccess': 'edited on the server\n' });
  const fx = await fixture({ webroot });
  const answers = await answersFor({ drift: { '.htaccess': 'overwrite' } });
  const res = await runCli(fx, ['stage', fx.range, '--answers', answers]);
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.match(res.stdout, /\.htaccess/);
  assert.equal(cat(webroot, '.htaccess'), 'h2\n');
  const id = /undo: ihadrop rollback (\S+)\)/.exec(res.stdout)[1];

  const rb = await runCli(fx, ['rollback', id, '--answers', answers]);
  assert.equal(rb.code, 0, rb.stderr + rb.stdout);
  assert.equal(cat(webroot, '.htaccess'), 'edited on the server\n');
  assert.equal(cat(webroot, 'a.txt'), 'a1\n');
  assert.equal(cat(webroot, 'del.txt'), 'gone\n');
  assert.equal(exists(webroot, `dir with space/${POLISH}`), false);
});

test('drift without an answer aborts and leaves the server unchanged', async () => {
  const webroot = '/www/abort';
  seed(webroot, { ...SERVER_BEFORE, 'a.txt': 'hand edited\n' });
  const before = listing(webroot);
  const fx = await fixture({ webroot });
  const res = await runCli(fx, ['stage', fx.range, '--answers', await answersFor()]);
  assert.equal(res.code, 3, res.stderr + res.stdout);
  assert.equal(listing(webroot), before);
});

test('plain ftp works and warns that nothing is encrypted', async () => {
  const webroot = '/www/plain';
  seed(webroot, SERVER_BEFORE);
  const fx = await fixture({ webroot, protocol: 'ftp' });
  const res = await runCli(fx, ['stage', fx.range, '--answers', await answersFor()]);
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.match(res.stdout + res.stderr, /Plain FTP to 127\.0\.0\.1/);
  assert.equal(cat(webroot, 'a.txt'), 'a2\n');
});

test('passwordCommand instead of password in the private file', async () => {
  const webroot = '/www/pwcommand';
  seed(webroot, SERVER_BEFORE);
  const passwordCommand = [process.execPath, '-e', `process.stdout.write(${JSON.stringify(`${srv.password}\n`)})`];
  const fx = await fixture({ webroot, passwordCommand });
  const res = await runCli(fx, ['stage', fx.range, '--answers', await answersFor()]);
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.match(res.stdout + res.stderr, /taken from passwordCommand/);
  assert.ok(!(res.stdout + res.stderr).includes(srv.password));
  assert.equal(cat(webroot, 'a.txt'), 'a2\n');
});

test('audit over ftps is refused before connecting and leaves the webroot unchanged', async () => {
  const webroot = '/www/audit';
  seed(webroot, SERVER_BEFORE);
  const before = listing(webroot);
  const fx = await fixture({ webroot });
  const res = await runCli(fx, ['audit', 'stage', '--answers', await answersFor({ auditScript: true })]);
  assert.equal(res.code, 1, res.stderr + res.stdout);
  assert.match(res.stdout + res.stderr, /uses FTPS, so it cannot be audited/);
  assert.equal(listing(webroot), before);
});

test('wrong password from the private file: the server reply, never the password', async () => {
  const webroot = '/www/badpass';
  seed(webroot, SERVER_BEFORE);
  const fx = await fixture({ webroot, password: 'wrong-pass-123' });
  const res = await runCli(fx, ['stage', fx.range, '--answers', await answersFor()]);
  assert.equal(res.code, 1, res.stderr + res.stdout);
  assert.match(res.stdout + res.stderr, /refused the login of test: 530/);
  assert.ok(!(res.stdout + res.stderr).includes('wrong-pass-123'));
  assert.equal(cat(webroot, 'a.txt'), 'a1\n');
});

test('changed certificate is a hard stop, nothing written', async () => {
  const webroot = '/www/certchange';
  const home = await tempDir('ihadrop-ftp-home-');
  seed(webroot, SERVER_BEFORE);
  const fx = await fixture({ webroot, home });
  const first = await runCli(fx, ['stage', fx.range, '--answers', await answersFor()]);
  assert.equal(first.code, 0, first.stderr + first.stdout);

  await srv.stop();
  srv = await startFtp(); // new container, new self-signed certificate
  seed(webroot, SERVER_BEFORE);
  const before = listing(webroot);
  const res = await runCli(fx, ['stage', fx.range, '--answers', await answersFor()]);
  assert.equal(res.code, 1, res.stderr + res.stdout);
  assert.match(res.stdout + res.stderr, /CERTIFICATE OF 127\.0\.0\.1:2121 HAS CHANGED/);
  assert.equal(listing(webroot), before);
});

test('server allowing one connection per address: deploy works with fewer connections', async () => {
  await srv.stop();
  srv = await startFtp({ maxPerIp: 1 });
  const webroot = '/www/limit';
  seed(webroot, SERVER_BEFORE);
  const fx = await fixture({ webroot });
  const res = await runCli(fx, ['stage', fx.range, '--answers', await answersFor()]);
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.match(res.stdout + res.stderr, /accepted 1 of 3 connections/);
  assert.equal(cat(webroot, 'a.txt'), 'a2\n');
  assert.equal(cat(webroot, `dir with space/${POLISH}`), 'pl\n');
});

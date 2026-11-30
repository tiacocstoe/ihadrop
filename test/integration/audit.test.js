import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { makeRepo } from '../helpers/repo.js';
import { startSftp } from './helpers/sftp-container.js';
import { startSshPhp } from './helpers/ssh-php-container.js';

// The container runs php:7.3-cli-alpine, so the script is also exercised on PHP 7.
// (If that base cannot be pulled, the Dockerfile documents a PHP 8 fallback; PHP 7
// compatibility is then only covered by the syntax rules.)

const execFileAsync = promisify(execFile);
const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/ihadrop.js');

let php;
let sftp;
const temps = [];

before(async () => {
  php = await startSshPhp();
  sftp = await startSftp();
});

after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
  if (php) await php.stop();
  if (sftp) await sftp.stop();
});

async function tempDir(prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

/** Writes a file into the php container's webroot (exact bytes), owned by `test`. */
function put(rel, content) {
  const file = path.posix.join(php.webroot, rel);
  php.exec(['sh', '-c', 'mkdir -p "$(dirname "$1")" && printf %s "$0" > "$1"', content, file]);
}

/** Resets the php container's webroot and home to a clean, writable state. */
function resetServer() {
  php.exec(['chmod', '755', '/home/test']);
  php.exec(['sh', '-c', 'rm -rf /home/test/www /home/test/ihadrop-audit.php && mkdir /home/test/www']);
  php.exec(['chown', '-R', 'test:test', '/home/test']);
}

/** Repo with a pushed branch `stage`: an older version of old.txt and a file the server lacks. */
async function fixture(server, { webroot, withPhp }) {
  const repo = await makeRepo();
  temps.push(path.dirname(repo.dir));
  await repo.commit({
    '.gitignore': 'cache/\n',
    'same.txt': 's\n',
    'crlf.txt': 'l1\nl2\n',
    'old.txt': 'v1\n',
    'foreign.txt': 'f\n',
  }, 'base');
  await repo.commit({ 'old.txt': 'v2\n', 'missing.txt': 'm\n' }, 'second');
  await execFileAsync('git', ['checkout', '--quiet', '-b', 'stage'], { cwd: repo.dir });
  await repo.push('stage');

  await writeFile(path.join(repo.dir, '.ihadrop.json'), JSON.stringify({
    project: 'shop',
    // A literal path, an anchored pattern and a name pattern: the script on
    // the container's PHP 7.3 skips all three itself.
    auditExclude: ['/skipme', 'mod/*/_dev', '*.tmp'],
    environments: {
      stage: {
        host: server.host, port: server.port, webroot, branch: 'stage', ...(withPhp ? { php: server.php } : {}),
      },
    },
  }));

  const home = await tempDir('ihadrop-home-');
  const configHome = path.join(home, 'config');
  const dataHome = path.join(home, 'data');
  await mkdir(path.join(configHome, 'ihadrop'), { recursive: true });
  await writeFile(
    path.join(configHome, 'ihadrop', 'shop.json'),
    JSON.stringify({ environments: { stage: { username: server.username, privateKey: server.privateKeyPath } } }),
    { mode: 0o600 },
  );
  const env = {
    PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: configHome, XDG_DATA_HOME: dataHome, LANG: 'en_US.UTF-8',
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
      cwd: fx.repo.dir, env: fx.env, timeout: 90000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    if (typeof err.code !== 'number') throw err;
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

const leftScripts = () => php.exec(['find', '/home/test', '-name', 'ihadrop-audit.php']);

/** The listed files of one category in the printed report. */
function listed(stdout, header) {
  const lines = stdout.split('\n');
  const at = lines.findIndex((l) => l.startsWith(`${header} (`));
  if (at < 0) return null;
  const out = [];
  for (let i = at + 1; i < lines.length && lines[i].startsWith('  '); i += 1) out.push(lines[i].trim());
  return out;
}

function seedMixedWebroot() {
  put('same.txt', 's\n');
  put('crlf.txt', 'l1\r\nl2\r\n');
  put('old.txt', 'v1\n');
  put('foreign.txt', 'edited on the server\n');
  put('cache/x.txt', 'ignored\n');
  put('extra.txt', 'only here\n');
  put('skipme/y.txt', 'skipped\n');
  put('mod/a/_dev/src.js', 'skipped\n');
  put('mod/a/scratch.tmp', 'skipped\n');
  // missing.txt is not on the server
}

function assertMixedReport(stdout) {
  assert.match(stdout, /Audit done\./);
  assert.deepEqual(listed(stdout, 'only line endings differ'), ['crlf.txt']);
  assert.match(listed(stdout, 'older version from the repository (not deployed)')[0], /^old\.txt - /);
  assert.deepEqual(listed(stdout, 'CHANGED OUTSIDE THE REPOSITORY'), ['foreign.txt']);
  assert.deepEqual(listed(stdout, 'missing on the server'), ['missing.txt']);
  assert.deepEqual(listed(stdout, 'only on the server, not in the repository'), ['extra.txt']);
  assert.ok(!stdout.includes('same.txt'), stdout);
  assert.ok(!stdout.includes('skipme'), stdout);
  assert.ok(!stdout.includes('mod/'), stdout);
  // Skipped on the server, so not even counted as excluded by the comparison:
  // the one excluded entry is the repo's own .gitignore (built-in exclusion).
  const summary = stdout.split('\n').find((l) => l.startsWith('Summary:'));
  assert.ok(summary && summary.endsWith('excluded (exclude, auditExclude): 1'), stdout);
  assert.match(stdout, /Audit saved: stage\//);
}

test('audit via answers file reports every category and leaves no script', async () => {
  resetServer();
  seedMixedWebroot();
  const fx = await fixture(php, { webroot: php.webroot, withPhp: true });
  const answers = await writeAnswers({ hostKeyFingerprint: php.hostKeyFingerprint, auditScript: true });

  const res = await runCli(fx, ['audit', 'stage', '--answers', answers]);
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assertMixedReport(res.stdout);
  assert.match(res.stdout, /Audit script removed from the server \(checked\): \/home\/test\/ihadrop-audit\.php/);
  assert.equal(leftScripts(), '');
});

test('read-only parent: the script goes to the webroot and is still removed', async () => {
  resetServer();
  seedMixedWebroot();
  php.exec(['chmod', '555', '/home/test']);
  try {
    const fx = await fixture(php, { webroot: php.webroot, withPhp: true });
    const answers = await writeAnswers({ hostKeyFingerprint: php.hostKeyFingerprint, auditScript: true });

    const res = await runCli(fx, ['audit', 'stage', '--answers', answers]);
    assert.equal(res.code, 0, res.stderr + res.stdout);
    assertMixedReport(res.stdout);
    assert.match(res.stdout, /Audit script removed from the server \(checked\): \/home\/test\/www\/ihadrop-audit\.php/);
    assert.equal(leftScripts(), '');
  } finally {
    php.exec(['chmod', '755', '/home/test']);
  }
});

test('server without command execution: exec-unavailable, webroot unchanged', async () => {
  // atmoz/sftp: webroot /www in the chroot is /home/test/www in the container
  sftp.exec(['sh', '-c', 'mkdir -p /home/test/www/audit-sftp && printf %s keep > /home/test/www/audit-sftp/a.txt']);
  const before = sftp.exec(['find', '/home/test/www', '-printf', '%p %s %T@\n']);
  const fx = await fixture(sftp, { webroot: '/www/audit-sftp', withPhp: false });
  const answers = await writeAnswers({ hostKeyFingerprint: sftp.hostKeyFingerprint, auditScript: true });

  const res = await runCli(fx, ['audit', 'stage', '--answers', answers]);
  assert.equal(res.code, 1, res.stderr + res.stdout);
  assert.match(res.stdout, /does not allow running commands over SSH/);
  assert.equal(sftp.exec(['find', '/home/test/www', '-printf', '%p %s %T@\n']), before);
  assert.equal(sftp.exec(['find', '/home/test', '-name', 'ihadrop-audit.php']), '');
});

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { runAudit } from '../../src/engine/audit.js';
import { fetchPaths, runScan } from '../../src/engine/scan.js';
import { createConnect } from '../../src/transport/index.js';
import { makeRepo } from '../helpers/repo.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';
import { startSshPhp } from './helpers/ssh-php-container.js';

// The engine is driven through its API with a scripted UI (the TTY checks of the
// CLI are not touched); the server is only the local ssh+php container.

const execFileAsync = promisify(execFile);
const INDEX = '<?php // shop\n';
const SHELL = '<?php\n// x\nfoo();\n';
const EVIL = '<?php\n$a = eval(base64_decode($_POST["x"]));\n';
const HANDLER = 'AddHandler application/x-httpd-php .jpg\n';
const IMG_PHP = 'GIF89a<?php system($_GET["c"]);';

let php;
const temps = [];

before(async () => {
  php = await startSshPhp();
});

after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
  if (php) await php.stop();
});

async function tempDir(prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

/** Writes a file into the php container's webroot (exact bytes). */
function put(rel, content) {
  const file = path.posix.join(php.webroot, rel);
  php.exec(['sh', '-c', 'mkdir -p "$(dirname "$1")" && printf %s "$0" > "$1"', content, file]);
}

function seedWebroot() {
  php.exec(['chmod', '755', '/home/test']);
  php.exec(['sh', '-c', 'rm -rf /home/test/www /home/test/ihadrop-audit.php && mkdir /home/test/www']);
  put('index.php', INDEX);
  put('img/p/shell.php', SHELL);
  put('.htaccess', HANDLER);
  put('img/logo.jpg', IMG_PHP);
  put('img/photo.jpg', 'JPEGDATA');
  put('modules/a/evil.php', EVIL);
  put('readme.txt', 'plain text\n');
  php.exec(['chown', '-R', 'test:test', '/home/test']);
}

async function fixture() {
  const repo = await makeRepo();
  temps.push(path.dirname(repo.dir));
  await repo.commit({ 'index.php': INDEX, 'readme.txt': 'plain text\n' }, 'base');
  await execFileAsync('git', ['checkout', '--quiet', '-b', 'stage'], { cwd: repo.dir });
  await repo.push('stage');
  const homeDir = await tempDir('ihadrop-home-');
  const dataDir = await tempDir('ihadrop-data-');
  const config = {
    project: 'shop',
    localRoot: '.',
    exclude: [],
    env: {
      name: 'stage',
      host: php.host,
      port: php.port,
      protocol: 'sftp',
      webroot: php.webroot,
      branch: 'stage',
      confirmWord: 'stage',
      username: php.username,
      privateKey: php.privateKeyPath,
      php: php.php,
    },
  };
  const connect = createConnect({ homeDir, env: {}, platform: 'linux' });
  return {
    repo, dataDir, config, connect,
  };
}

const ui = (extra = {}) => createScriptedUi({
  hostKey: php.hostKeyFingerprint, auditScript: true, scanMode: 'fast', ...extra,
});

const run = (fx, u, opts = {}) => runScan({
  git: fx.repo.git, config: fx.config, ui: u, connect: fx.connect, dataDir: fx.dataDir, now: () => new Date(), ...opts,
});

const leftScripts = () => php.exec(['find', '/home/test', '-name', 'ihadrop-audit.php']);
const byPath = (report) => new Map(report.findings.map((f) => [f.path, f]));

test('fast scan: categories, standard index.php not reported, script removed', async () => {
  seedWebroot();
  const fx = await fixture();
  const res = await run(fx, ui());
  assert.equal(res.status, 'done');
  assert.equal(res.mode, 'fast');
  assert.equal(res.cleanup, 'ok');
  assert.equal(leftScripts(), '');

  const found = byPath(res.report);
  assert.ok(found.get('img/p/shell.php').categories.includes('executable-in-data-dir'));
  assert.ok(found.get('.htaccess').categories.includes('htaccess-handler'));
  const evil = found.get('modules/a/evil.php');
  assert.ok(evil.categories.includes('php-outside-git'));
  assert.ok(evil.categories.includes('suspicious-pattern'));
  assert.ok(evil.patterns.some((p) => p.name === 'eval-decode'), JSON.stringify(evil.patterns));
  // Identical to git: never reported. Images are not read in fast mode.
  assert.ok(!found.has('index.php'));
  assert.ok(!found.has('readme.txt'));
  assert.ok(!found.has('img/logo.jpg'));
  assert.ok(!found.has('img/photo.jpg'));
});

test('deep scan also reads images', async () => {
  seedWebroot();
  const fx = await fixture();
  const res = await run(fx, ui({ scanMode: 'deep' }));
  assert.equal(res.status, 'done');
  assert.equal(res.mode, 'deep');
  const found = byPath(res.report);
  assert.ok(found.get('img/logo.jpg').categories.includes('php-in-image'));
  assert.ok(!found.has('img/photo.jpg'));
  assert.ok(found.has('img/p/shell.php'));
  assert.equal(leftScripts(), '');
});

test('declined consent puts nothing on the server', async () => {
  seedWebroot();
  const fx = await fixture();
  const res = await run(fx, ui({ auditScript: false }));
  assert.equal(res.status, 'aborted');
  assert.equal(res.cleanup, 'not-needed');
  assert.equal(leftScripts(), '');
});

test('--fetch downloads only the flagged files, after the report', async () => {
  seedWebroot();
  const fx = await fixture();
  const u = ui({ scanMode: 'deep', fetch: true });
  const res = await run(fx, u, { fetch: true });
  assert.equal(res.status, 'done');
  const names = u.calls.map(([n]) => n).filter((n) => ['showScanReport', 'confirmFetch'].includes(n));
  assert.deepEqual(names, ['showScanReport', 'confirmFetch']);

  const files = path.join(res.fetched.dir, 'files');
  const got = [];
  const walk = async (dir, rel) => {
    for (const e of await readdir(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) await walk(dir, r);
      else got.push(r);
    }
  };
  await walk(files, '');
  assert.deepEqual(got.sort(), ['.htaccess', 'img/logo.jpg', 'img/p/shell.php', 'modules/a/evil.php']);
  assert.equal(res.fetched.files, 4);
  assert.equal(await readFile(path.join(files, 'modules/a/evil.php'), 'utf8'), EVIL);
  assert.equal((await stat(path.join(files, 'modules/a/evil.php'))).mode & 0o777, 0o600);
  const list = JSON.parse(await readFile(path.join(res.fetched.dir, 'findings.json'), 'utf8'));
  assert.ok(list.some((f) => f.path === 'img/p/shell.php'));
  assert.equal(leftScripts(), '');
});

test('declining the download fetches nothing', async () => {
  seedWebroot();
  const fx = await fixture();
  const res = await run(fx, ui({ fetch: false }), { fetch: true });
  assert.equal(res.status, 'done');
  assert.equal(res.fetched, undefined);
  assert.ok(res.scanId);
});

test('fetch <env> <path>: after a scan, downloads named files (also not findings) without running anything', async () => {
  seedWebroot();
  const fx = await fixture();
  const scanned = await run(fx, ui({ fetch: false }), { fetch: true });
  assert.equal(scanned.status, 'done');
  const before = php.exec(['find', '/home/test', '-newer', `${php.webroot}/readme.txt`, '-type', 'f']);
  const u = ui({ fetchPaths: true });
  const res = await fetchPaths({
    config: fx.config, ui: u, connect: fx.connect, dataDir: fx.dataDir, now: () => new Date(), paths: ['readme.txt', 'modules/a/evil.php', 'nope.php'],
  });
  assert.equal(res.status, 'done');
  assert.equal(res.scanId, scanned.scanId);
  assert.equal(res.fetched.files, 2);
  assert.deepEqual(res.fetched.skipped, [{ path: 'nope.php', reason: 'gone' }]);
  assert.equal(await readFile(path.join(res.fetched.dir, 'files', 'readme.txt'), 'utf8'), 'plain text\n');
  assert.equal(await readFile(path.join(res.fetched.dir, 'files', 'modules/a/evil.php'), 'utf8'), EVIL);
  // only read: nothing new on the server
  assert.equal(php.exec(['find', '/home/test', '-newer', `${php.webroot}/readme.txt`, '-type', 'f']), before);
  assert.equal(leftScripts(), '');
});

test('audit --scan: one run gives the audit and the scan, same id', async () => {
  seedWebroot();
  const fx = await fixture();
  const res = await runAudit({
    git: fx.repo.git,
    config: fx.config,
    ui: ui(),
    connect: fx.connect,
    dataDir: fx.dataDir,
    now: () => new Date(),
    scan: { sinceDays: 14, fetch: false },
  });
  assert.equal(res.status, 'done');
  assert.ok(res.auditId);
  assert.equal(res.scan.status, 'done');
  assert.equal(res.scan.scanId, res.auditId);
  assert.equal(res.scan.mode, 'fast');
  assert.ok(byPath(res.scan.report).has('img/p/shell.php'));
  // The audit part sees the files that exist only on the server.
  assert.ok(
    res.report.files.some((f) => f.category === 'server-only' && f.path === 'img/p/shell.php'),
    JSON.stringify(res.report.files),
  );
  assert.equal(res.scan.cleanup, 'ok');
  assert.equal(leftScripts(), '');
});

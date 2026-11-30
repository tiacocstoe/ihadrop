import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config.js';
import { createConnect } from '../../src/transport/index.js';
import { runWizard } from '../../src/wizard/run.js';
import { makeRepo } from '../helpers/repo.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';
import { startFtp } from './helpers/ftp-container.js';
import { startSftp } from './helpers/sftp-container.js';

let sftp;
let ftp;
const temps = [];

before(async () => {
  sftp = await startSftp();
  ftp = await startFtp();
});

after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
  if (sftp) await sftp.stop();
  if (ftp) await ftp.stop();
});

/** Fresh repo plus a temp HOME with its own config dir; nothing of the developer's machine is used. */
async function setup() {
  const repo = await makeRepo();
  temps.push(path.dirname(repo.dir));
  await repo.commit({ 'index.php': '<?php\n' }, 'init');
  const homeDir = await mkdtemp(path.join(tmpdir(), 'ihadrop-wizard-home-'));
  temps.push(homeDir);
  await mkdir(path.join(homeDir, '.ssh'), { mode: 0o700 });
  const env = { XDG_CONFIG_HOME: path.join(homeDir, 'config') };
  return { repo, homeDir, env };
}

function runIn(ctx, ui, extra = {}) {
  return runWizard({
    kind: 'init',
    git: ctx.repo.git,
    cwd: ctx.repo.dir,
    homeDir: ctx.homeDir,
    env: ctx.env,
    platform: 'linux',
    ui,
    connect: createConnect({ homeDir: ctx.homeDir, env: ctx.env, platform: 'linux' }),
    ...extra,
  });
}

const choicesAsked = (ui) => ui.calls.filter(([n]) => n === 'askChoice').map(([, a]) => a.question);
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));

function sftpFields(webroot) {
  return {
    project: 'wizshop',
    localRoot: '.',
    exclude: '-',
    env: 'stage',
    protocol: 'sftp',
    host: sftp.host,
    port: String(sftp.port),
    webroot,
    branch: 'stage',
    url: '-',
    username: sftp.username,
    privateKey: sftp.privateKeyPath,
  };
}

test('sftp: unknown host key accepted, webroot ok, files written, saved config connects', async () => {
  const ctx = await setup();
  const ui = createScriptedUi({
    hostKey: sftp.hostKeyFingerprint,
    fields: sftpFields(sftp.webroot),
    choices: { probe: 'yes', save: 'yes' },
  });
  const res = await runIn(ctx, ui);
  assert.equal(res.status, 'saved');
  assert.equal(res.protocol, 'sftp');
  assert.equal(res.gitExclude, 'added');

  assert.equal(ui.calls.filter(([n]) => n === 'confirmHostKey').length, 1);
  assert.deepEqual(choicesAsked(ui), ['probe', 'save']);
  assert.ok(ui.calls.some(([n, a]) => n === 'notice' && a.code === 'wizard-probe-ok'));
  assert.match(
    await readFile(path.join(ctx.homeDir, '.ssh', 'known_hosts'), 'utf8'),
    new RegExp(`^\\[127\\.0\\.0\\.1\\]:${sftp.port} ssh-ed25519 `),
  );

  const project = await readJson(res.projectFile);
  assert.equal(project.project, 'wizshop');
  assert.equal(project.environments.stage.host, sftp.host);
  assert.equal(project.environments.stage.webroot, sftp.webroot);
  const priv = await readJson(res.privatePath);
  assert.equal(priv.environments.stage.username, sftp.username);
  assert.equal(priv.environments.stage.privateKey, sftp.privateKeyPath);
  assert.equal(priv.environments.stage.password, undefined);
  assert.equal((await stat(res.privatePath)).mode & 0o777, 0o600);
  assert.match(await readFile(path.join(ctx.repo.dir, '.git', 'info', 'exclude'), 'utf8'), /\.ihadrop\.json/);

  const cfg = await loadConfig({
    repoRoot: ctx.repo.dir, envName: 'stage', homeDir: ctx.homeDir, env: ctx.env, platform: 'linux',
  });
  const transport = await createConnect({ homeDir: ctx.homeDir, env: ctx.env, platform: 'linux' })(
    cfg.env, createScriptedUi(),
  );
  try {
    assert.equal((await transport.stat(sftp.webroot)).type, 'dir');
  } finally {
    await transport.close();
  }
});

test('sftp: missing webroot is reported, fixed, then probe passes', async () => {
  const ctx = await setup();
  const ui = createScriptedUi({
    hostKey: sftp.hostKeyFingerprint,
    fields: { ...sftpFields('/www/does-not-exist'), webroot: ['/www/does-not-exist', sftp.webroot] },
    choices: { probe: 'yes', 'webroot-missing': 'fix', save: 'yes' },
  });
  const res = await runIn(ctx, ui);
  assert.equal(res.status, 'saved');
  assert.deepEqual(choicesAsked(ui), ['probe', 'webroot-missing', 'save']);
  const missing = ui.calls.find(([n, a]) => n === 'askChoice' && a.question === 'webroot-missing')[1];
  assert.equal(missing.params.state, 'missing');
  assert.equal((await readJson(res.projectFile)).environments.stage.webroot, sftp.webroot);
});

test('ftps: certificate asked, wrong password fails, fix with the right one, password saved from the auth field', async () => {
  const ctx = await setup();
  const ui = createScriptedUi({
    hostKey: ftp.certFingerprint,
    fields: {
      project: 'wizftp',
      localRoot: '.',
      exclude: '-',
      env: 'stage',
      protocol: 'ftps',
      host: [ftp.host, ''],
      port: [String(ftp.port), ''],
      webroot: ftp.webroot,
      branch: 'stage',
      url: '-',
      username: [ftp.username, ''],
      password: ['wrongpass', ftp.password],
      'password-repeat': ['wrongpass', ftp.password],
    },
    choices: { probe: 'yes', 'probe-failed': 'fix', save: 'yes' },
  });
  const res = await runIn(ctx, ui);
  assert.equal(res.status, 'saved');
  assert.equal(res.protocol, 'ftps');
  assert.deepEqual(choicesAsked(ui), ['probe', 'probe-failed', 'save']);
  assert.equal(ui.calls.filter(([n]) => n === 'confirmHostKey').length, 1);

  const failed = ui.calls.find(([n, a]) => n === 'askChoice' && a.question === 'probe-failed')[1];
  assert.ok(failed.params.error.code, 'the failure carries an error code');
  const passwordAsks = ui.calls.filter(([n, a]) => n === 'askField' && a.field === 'password').map(([, a]) => a);
  assert.equal(passwordAsks[0].keepsPrevious, undefined);
  assert.equal(passwordAsks[1].keepsPrevious, true);

  const priv = await readJson(res.privatePath);
  assert.equal(priv.environments.stage.password, ftp.password);
  assert.equal(priv.environments.stage.privateKey, undefined);
  assert.equal((await stat(res.privatePath)).mode & 0o777, 0o600);
  // the summary never shows the password
  const summaries = ui.calls.filter(([n]) => n === 'showWizardSummary').map(([, a]) => JSON.stringify(a));
  assert.ok(summaries.every((s) => !s.includes(ftp.password) && !s.includes('wrongpass')));

  const cfg = await loadConfig({
    repoRoot: ctx.repo.dir, envName: 'stage', homeDir: ctx.homeDir, env: ctx.env, platform: 'linux',
  });
  const transport = await createConnect({ homeDir: ctx.homeDir, env: ctx.env, platform: 'linux' })(
    cfg.env, createScriptedUi(),
  );
  try {
    assert.equal((await transport.stat(ftp.webroot)).type, 'dir');
  } finally {
    await transport.close();
  }
});

test('writes nothing when the user declines to save', async () => {
  const ctx = await setup();
  const ui = createScriptedUi({
    hostKey: sftp.hostKeyFingerprint,
    fields: sftpFields(sftp.webroot),
    choices: { probe: 'yes', save: 'no' },
  });
  const res = await runIn(ctx, ui);
  assert.equal(res.status, 'aborted');
  await assert.rejects(stat(path.join(ctx.repo.dir, '.ihadrop.json')), { code: 'ENOENT' });
  await assert.rejects(stat(path.join(ctx.homeDir, 'config', 'ihadrop', 'wizshop.json')), { code: 'ENOENT' });
});

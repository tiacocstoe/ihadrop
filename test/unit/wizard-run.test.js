import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config.js';
import { configDir } from '../../src/dirs.js';
import { IhadropError } from '../../src/errors.js';
import { createGit } from '../../src/git.js';
import { runWizard } from '../../src/wizard/run.js';
import { createMemoryTransport } from '../helpers/memory-transport.js';
import { makeRepo } from '../helpers/repo.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';

const platform = process.platform;

async function setup({ commit = { 'index.php': '<?php' } } = {}) {
  const repo = await makeRepo();
  if (commit !== null) await repo.commit(commit, 'initial');
  const homeDir = await mkdtemp(path.join(tmpdir(), 'ihadrop-wizrun-home-'));
  const env = {};
  const cfgDir = configDir({ homeDir, env, platform });
  return {
    repo, homeDir, env, cfgDir,
    projectFile: path.join(repo.dir, '.ihadrop.json'),
    privatePath: (name) => path.join(cfgDir, `${name}.json`),
    excludeFile: path.join(repo.dir, '.git', 'info', 'exclude'),
    async writePrivate(name, obj) {
      await mkdir(cfgDir, { recursive: true, mode: 0o700 });
      const file = path.join(cfgDir, `${name}.json`);
      await writeFile(file, JSON.stringify(obj, null, 2) + '\n');
      await chmod(file, 0o600);
      return file;
    },
    async cleanup() {
      await repo.cleanup();
      await rm(homeDir, { recursive: true, force: true });
    },
  };
}

// Answers for an init that takes every suggestion and fills what has none.
function initFields(extra = {}) {
  return {
    project: '', localRoot: '', exclude: '', auditExclude: '', env: '', protocol: '',
    host: 'example.com', port: '', webroot: '/var/www/example', branch: '', url: '',
    username: 'deploy', privateKey: '', password: '', 'password-repeat': '',
    ...extra,
  };
}

function run(s, ui, extra = {}) {
  return runWizard({
    kind: 'init', git: s.repo.git, cwd: s.repo.dir, homeDir: s.homeDir, env: s.env, platform, ui,
    connect: async () => { throw new Error('connect not expected'); },
    ...extra,
  });
}

const fieldCalls = (ui, field) => ui.calls.filter(([m, a]) => m === 'askField' && a.field === field).map(([, a]) => a);
const choiceCalls = (ui, q) => ui.calls.filter(([m, a]) => m === 'askChoice' && a.question === q).map(([, a]) => a);
const notices = (ui) => ui.calls.filter(([m]) => m === 'notice').map(([, a]) => a.code);

async function snapshot(files) {
  const out = {};
  for (const f of files) {
    try {
      const st = await stat(f);
      out[f] = { text: await readFile(f, 'utf8'), mtime: st.mtimeMs };
    } catch {
      out[f] = null;
    }
  }
  return out;
}

const exampleProject = {
  project: 'example-shop',
  localRoot: '.',
  exclude: [],
  environments: { prod: { host: 'example.com', port: 2222, webroot: '/var/www/example', branch: 'main' } },
};

async function setupEnvAdd(s, { project = exampleProject } = {}) {
  await mkdir(path.join(s.homeDir, '.ssh'), { recursive: true });
  await writeFile(path.join(s.homeDir, '.ssh', 'id_example'), 'key');
  await writeFile(s.projectFile, JSON.stringify(project, null, 2) + '\n');
  await s.writePrivate('example-shop', { environments: { prod: { username: 'deploy', privateKey: '~/.ssh/id_example' } } });
}

test('init with suggestions saves a loadable configuration', async () => {
  const s = await setup();
  try {
    const ui = createScriptedUi({ fields: initFields(), choices: { probe: 'no', save: 'yes' } });
    const res = await run(s, ui);
    assert.equal(res.status, 'saved');
    assert.equal(res.envName, 'prod');
    assert.equal(res.protocol, 'sftp');
    assert.equal(res.projectFile, s.projectFile);
    assert.equal(res.privatePath, s.privatePath('work'));
    assert.equal(res.gitExclude, 'added');
    const cfg = await loadConfig({ repoRoot: s.repo.dir, envName: 'prod', homeDir: s.homeDir, env: s.env, platform });
    assert.equal(cfg.project, 'work');
    assert.equal(cfg.env.host, 'example.com');
    assert.equal(cfg.env.port, 22);
    assert.equal(cfg.env.branch, 'main');
    assert.equal(cfg.env.username, 'deploy');
    assert.equal(fieldCalls(ui, 'project')[0].suggestion, 'work');
    assert.equal(fieldCalls(ui, 'env')[0].suggestion, 'prod');
    assert.equal(fieldCalls(ui, 'auditExclude').length, 0);
    const [[, summary]] = ui.calls.filter(([m]) => m === 'showWizardSummary');
    assert.equal(summary.envName, 'prod');
    assert.equal(summary.gitExclude, 'will-add');
    assert.equal(summary.replacesPrivateEntry, false);
    assert.match(await readFile(s.excludeFile, 'utf8'), /^\/\.ihadrop\.json$/m);
  } finally {
    await s.cleanup();
  }
});

test('invalid answers are asked again with an error', async () => {
  const s = await setup();
  try {
    const ui = createScriptedUi({
      fields: initFields({
        env: ['audit', 'prune', 'config', 'bad name', ''],
        port: ['99999', 'abc', ''],
        webroot: ['relative/path', '/', '/var/www/example'],
        privateKey: ['~/.ssh/nope', 'relative/key', ''],
      }),
      choices: { probe: 'no', save: 'yes' },
    });
    const res = await run(s, ui);
    assert.equal(res.status, 'saved');
    const errors = (field) => fieldCalls(ui, field).map((a) => a.error?.code ?? null);
    assert.deepEqual(errors('env'), [null, 'wizard-env-reserved', 'wizard-env-reserved', 'wizard-env-reserved', 'wizard-name-invalid']);
    assert.deepEqual(errors('port'), [null, 'wizard-port-invalid', 'wizard-port-invalid']);
    assert.deepEqual(errors('webroot'), [null, 'wizard-webroot-relative', 'wizard-webroot-root']);
    assert.deepEqual(errors('privateKey'), [null, 'wizard-key-missing', 'wizard-key-not-absolute']);
  } finally {
    await s.cleanup();
  }
});

test('required fields without an answer are asked again', async () => {
  const s = await setup();
  try {
    const ui = createScriptedUi({
      fields: initFields({ host: ['', 'example.com'], username: ['  ', 'deploy'] }),
      choices: { probe: 'no', save: 'yes' },
    });
    assert.equal((await run(s, ui)).status, 'saved');
    assert.equal(fieldCalls(ui, 'host')[1].error.code, 'wizard-field-required');
    assert.equal(fieldCalls(ui, 'username')[1].error.code, 'wizard-field-required');
  } finally {
    await s.cleanup();
  }
});

test('env add refuses a name that already exists', async () => {
  const s = await setup();
  try {
    await setupEnvAdd(s);
    const ui = createScriptedUi({
      fields: initFields({ env: ['prod', 'stage'], host: '', username: '', privateKey: '' }),
      choices: { probe: 'no', save: 'yes' },
    });
    const res = await run(s, ui, { kind: 'env-add' });
    assert.equal(res.status, 'saved');
    assert.equal(res.envName, 'stage');
    assert.deepEqual(fieldCalls(ui, 'env')[1].error, { code: 'wizard-env-exists', params: { name: 'prod' } });
  } finally {
    await s.cleanup();
  }
});

test('env add with a name argument skips the question; an invalid argument is asked again', async () => {
  const s = await setup();
  try {
    await setupEnvAdd(s);
    const ui = createScriptedUi({ fields: initFields({ host: '', username: '', privateKey: '' }), choices: { probe: 'no', save: 'yes' } });
    assert.equal((await run(s, ui, { kind: 'env-add', envName: 'stage' })).envName, 'stage');
    assert.equal(fieldCalls(ui, 'env').length, 0);

    const ui2 = createScriptedUi({ fields: initFields({ env: ['test'], host: '', username: '', privateKey: '' }), choices: { probe: 'no', save: 'yes' } });
    assert.equal((await run(s, ui2, { kind: 'env-add', envName: 'stage' })).envName, 'test');
    assert.deepEqual(fieldCalls(ui2, 'env')[0].error, { code: 'wizard-env-exists', params: { name: 'stage' } });
  } finally {
    await s.cleanup();
  }
});

test('password and its repeat must match', async () => {
  const s = await setup();
  try {
    const ui = createScriptedUi({
      fields: initFields({ protocol: 'ftps', password: ['secret1', 'secret2'], 'password-repeat': ['other', 'secret2'] }),
      choices: { probe: 'no', save: 'yes' },
    });
    assert.equal((await run(s, ui)).status, 'saved');
    const pw = fieldCalls(ui, 'password');
    assert.equal(pw.length, 2);
    assert.equal(pw[0].hidden, true);
    assert.equal(pw[1].error.code, 'wizard-password-mismatch');
    const priv = JSON.parse(await readFile(s.privatePath('work'), 'utf8'));
    assert.equal(priv.environments.prod.password, 'secret2');
    const [[, summary]] = ui.calls.filter(([m]) => m === 'showWizardSummary');
    assert.equal(summary.privateObj.environments.prod.password, '***');
    assert.equal(fieldCalls(ui, 'port')[0].suggestion, '21');
  } finally {
    await s.cleanup();
  }
});

test('init adopts an existing private file of the same name', async () => {
  const s = await setup();
  try {
    await s.writePrivate('work', {
      language: 'pl',
      environments: { old: { username: 'keep' }, prod: { username: 'olduser' } },
    });
    const ui = createScriptedUi({ fields: initFields({ username: '' }), choices: { 'adopt-private': 'yes', probe: 'no', save: 'yes' } });
    const res = await run(s, ui);
    assert.equal(res.status, 'saved');
    assert.deepEqual(choiceCalls(ui, 'adopt-private')[0].params, { name: 'work', envs: 'old, prod' });
    assert.equal(fieldCalls(ui, 'username')[0].suggestion, 'olduser');
    const [[, summary]] = ui.calls.filter(([m]) => m === 'showWizardSummary');
    assert.equal(summary.replacesPrivateEntry, true);
    const priv = JSON.parse(await readFile(s.privatePath('work'), 'utf8'));
    assert.equal(priv.language, 'pl');
    assert.deepEqual(priv.environments.old, { username: 'keep' });
    assert.deepEqual(priv.environments.prod, { username: 'olduser' });
  } finally {
    await s.cleanup();
  }
});

test('init: refusing the existing private file asks for another project name', async () => {
  const s = await setup();
  try {
    const before = await s.writePrivate('work', { environments: { prod: { username: 'other' } } });
    const snap = await snapshot([before]);
    const ui = createScriptedUi({ fields: initFields({ project: ['', 'example-shop'] }), choices: { 'adopt-private': 'no', probe: 'no', save: 'yes' } });
    const res = await run(s, ui);
    assert.equal(res.status, 'saved');
    assert.equal(res.privatePath, s.privatePath('example-shop'));
    assert.deepEqual(fieldCalls(ui, 'project')[1].error, { code: 'wizard-project-taken', params: { name: 'work' } });
    assert.deepEqual(await snapshot([before]), snap);
  } finally {
    await s.cleanup();
  }
});

test('env add suggests from the existing environment', async () => {
  const s = await setup();
  try {
    await setupEnvAdd(s);
    const ui = createScriptedUi({ fields: initFields({ host: '', username: '', privateKey: '' }), choices: { probe: 'no', save: 'yes' } });
    const res = await run(s, ui, { kind: 'env-add' });
    assert.equal(res.status, 'saved');
    const sug = (f) => fieldCalls(ui, f)[0].suggestion;
    assert.equal(sug('env'), 'stage');
    assert.equal(sug('protocol'), 'sftp');
    assert.equal(sug('host'), 'example.com');
    assert.equal(sug('port'), '2222');
    assert.equal(sug('username'), 'deploy');
    assert.equal(sug('privateKey'), '~/.ssh/id_example');
    assert.equal(fieldCalls(ui, 'project').length, 0);
    const cfg = await loadConfig({ repoRoot: s.repo.dir, envName: 'stage', homeDir: s.homeDir, env: s.env, platform });
    assert.equal(cfg.env.port, 2222);
    assert.equal(cfg.env.privateKey, path.join(s.homeDir, '.ssh', 'id_example'));
    const project = JSON.parse(await readFile(s.projectFile, 'utf8'));
    assert.deepEqual(Object.keys(project.environments), ['prod', 'stage']);
  } finally {
    await s.cleanup();
  }
});

test('a suggested key that does not exist here is not offered', async () => {
  const s = await setup();
  try {
    await setupEnvAdd(s);
    await rm(path.join(s.homeDir, '.ssh', 'id_example'));
    const ui = createScriptedUi({ fields: initFields({ host: '', username: '', privateKey: '' }), choices: { probe: 'no', save: 'yes' } });
    assert.equal((await run(s, ui, { kind: 'env-add' })).status, 'saved');
    assert.equal(fieldCalls(ui, 'privateKey')[0].suggestion, undefined);
    await writeFile(path.join(s.homeDir, '.ssh', 'id_ed25519'), 'key');
    const ui2 = createScriptedUi({ fields: initFields({ env: 'test', host: '', username: '', privateKey: '' }), choices: { probe: 'no', save: 'yes' } });
    assert.equal((await run(s, ui2, { kind: 'env-add' })).status, 'saved');
    assert.equal(fieldCalls(ui2, 'privateKey')[0].suggestion, '~/.ssh/id_ed25519');
  } finally {
    await s.cleanup();
  }
});

test('env add: another host or protocol gets the default port', async () => {
  const s = await setup();
  try {
    await setupEnvAdd(s);
    const ui = createScriptedUi({ fields: initFields({ host: 'other.example.com', username: '', privateKey: '' }), choices: { probe: 'no', save: 'yes' } });
    await run(s, ui, { kind: 'env-add' });
    assert.equal(fieldCalls(ui, 'port')[0].suggestion, '22');
  } finally {
    await s.cleanup();
  }
});

test('preconditions', async () => {
  const s = await setup();
  const outside = await mkdtemp(path.join(tmpdir(), 'ihadrop-wizrun-norepo-'));
  try {
    const ui = createScriptedUi({});
    await assert.rejects(run(s, ui, { git: createGit(outside), cwd: outside }), { code: 'not-a-repo' });
    await assert.rejects(run(s, ui, { kind: 'env-add' }), { code: 'config-missing' });
    await writeFile(s.projectFile, '{}');
    await assert.rejects(run(s, ui), { code: 'wizard-config-exists' });
    await assert.rejects(run(s, ui, { kind: 'env-add' }), { code: 'config-invalid' });
    assert.deepEqual(ui.calls, []);
  } finally {
    await rm(outside, { recursive: true, force: true });
    await s.cleanup();
  }
});

test('abort at any point before the write changes nothing', async () => {
  const cases = [
    ['first field', { fields: initFields({ env: null }) }],
    ['password', { fields: initFields({ protocol: 'ftp', password: null }) }],
    ['probe-failed', { fields: initFields({ host: '', username: '', privateKey: '' }), choices: { probe: 'yes', 'probe-failed': null } }],
    ['save', { fields: initFields({ host: '', username: '', privateKey: '' }), choices: { probe: 'no', save: null } }],
    ['save no', { fields: initFields({ host: '', username: '', privateKey: '' }), choices: { probe: 'no', save: 'no' } }],
  ];
  for (const [name, script] of cases) {
    const s = await setup();
    try {
      await setupEnvAdd(s);
      const files = [s.projectFile, s.privatePath('example-shop'), s.excludeFile];
      const before = await snapshot(files);
      const ui = createScriptedUi(script);
      const connect = async () => { throw new IhadropError('connect-failed', { detail: 'refused' }); };
      const res = await run(s, ui, { kind: 'env-add', connect });
      assert.equal(res.status, 'aborted', name);
      assert.deepEqual(await snapshot(files), before, name);
    } finally {
      await s.cleanup();
    }
  }
});

test('init abort at the first field creates nothing', async () => {
  const s = await setup();
  try {
    const files = [s.projectFile, s.privatePath('work'), s.excludeFile];
    const before = await snapshot(files);
    const ui = createScriptedUi({ fields: initFields({ project: null }) });
    assert.equal((await run(s, ui)).status, 'aborted');
    assert.deepEqual(await snapshot(files), before);
  } finally {
    await s.cleanup();
  }
});

function askedAfter(ui, method, question) {
  const i = ui.calls.findIndex(([m, a]) => m === method && a.question === question);
  return ui.calls.slice(i + 1).filter(([m]) => m === 'askField').map(([, a]) => a.field);
}

test('probe: connection failure then fix re-asks only the connection fields', async () => {
  const s = await setup();
  try {
    const seen = [];
    const connect = async (envConfig) => {
      seen.push(envConfig);
      if (seen.length === 1) throw new IhadropError('connect-failed', { detail: 'refused' });
      return createMemoryTransport({ files: { '/var/www/example/index.php': '<?php' } });
    };
    await mkdir(path.join(s.homeDir, '.ssh'), { recursive: true });
    await writeFile(path.join(s.homeDir, '.ssh', 'id_ed25519'), 'key');
    const ui = createScriptedUi({
      fields: initFields({ host: ['wrong.example.com', 'example.com'] }),
      choices: { probe: 'yes', 'probe-failed': 'fix', save: 'yes' },
    });
    const res = await run(s, ui, { connect });
    assert.equal(res.status, 'saved');
    assert.deepEqual(askedAfter(ui, 'askChoice', 'probe-failed'), ['host', 'port', 'username', 'privateKey']);
    assert.deepEqual(choiceCalls(ui, 'probe-failed')[0].options, ['fix', 'save', 'abort']);
    assert.equal(seen.length, 2);
    assert.equal(seen[1].host, 'example.com');
    assert.equal(seen[1].name, 'prod');
    assert.equal(seen[1].webroot, '/var/www/example');
    assert.equal(seen[1].privateKey, path.join(s.homeDir, '.ssh', 'id_ed25519'));
    assert.ok(notices(ui).includes('wizard-probe-ok'));
    assert.ok(!notices(ui).includes('wizard-no-index-php'));
    const priv = JSON.parse(await readFile(s.privatePath('work'), 'utf8'));
    assert.equal(priv.environments.prod.privateKey, '~/.ssh/id_ed25519');
  } finally {
    await s.cleanup();
  }
});

test('probe: connection failure then save anyway saves', async () => {
  const s = await setup();
  try {
    const connect = async () => { throw new IhadropError('connect-failed', { detail: 'refused' }); };
    const ui = createScriptedUi({ fields: initFields(), choices: { probe: 'yes', 'probe-failed': 'save', save: 'yes' } });
    assert.equal((await run(s, ui, { connect })).status, 'saved');
    assert.equal(choiceCalls(ui, 'probe-failed')[0].params.error.code, 'connect-failed');
  } finally {
    await s.cleanup();
  }
});

test('probe: a host key problem offers only fix and abort', async () => {
  const s = await setup();
  try {
    const connect = async () => { throw new IhadropError('host-key-rejected', { host: 'example.com' }); };
    const ui = createScriptedUi({ fields: initFields(), choices: { probe: 'yes', 'probe-host-key': 'abort' } });
    assert.equal((await run(s, ui, { connect })).status, 'aborted');
    assert.deepEqual(choiceCalls(ui, 'probe-host-key')[0].options, ['fix', 'abort']);
    assert.equal(choiceCalls(ui, 'probe-failed').length, 0);
  } finally {
    await s.cleanup();
  }
});

test('probe: missing webroot then fix re-asks only the webroot and probes again', async () => {
  const s = await setup();
  try {
    let calls = 0;
    const connect = async () => {
      calls += 1;
      return createMemoryTransport({ dirs: ['/var/www/other'] });
    };
    const ui = createScriptedUi({
      fields: initFields({ webroot: ['/var/www/example', '/var/www/other'] }),
      choices: { probe: 'yes', 'webroot-missing': 'fix', save: 'yes' },
    });
    const res = await run(s, ui, { connect });
    assert.equal(res.status, 'saved');
    assert.equal(calls, 2);
    assert.deepEqual(askedAfter(ui, 'askChoice', 'webroot-missing'), ['webroot']);
    assert.deepEqual(choiceCalls(ui, 'webroot-missing')[0].options, ['fix', 'save', 'abort']);
    assert.deepEqual(choiceCalls(ui, 'webroot-missing')[0].params, { webroot: '/var/www/example', state: 'missing' });
    assert.ok(notices(ui).includes('wizard-no-index-php'));
    const project = JSON.parse(await readFile(s.projectFile, 'utf8'));
    assert.equal(project.environments.prod.webroot, '/var/www/other');
  } finally {
    await s.cleanup();
  }
});

test('repository without origin: one notice, the flow continues', async () => {
  const s = await setup();
  try {
    await s.repo.git.run(['remote', 'remove', 'origin']);
    const ui = createScriptedUi({ fields: initFields(), choices: { probe: 'no', save: 'yes' } });
    assert.equal((await run(s, ui)).status, 'saved');
    assert.deepEqual(notices(ui).filter((c) => c === 'wizard-no-origin'), ['wizard-no-origin']);
  } finally {
    await s.cleanup();
  }
});

test('run from a subdirectory writes into the repository root', async () => {
  const s = await setup({ commit: { 'sub/a.txt': 'a' } });
  try {
    const sub = path.join(s.repo.dir, 'sub');
    const ui = createScriptedUi({ fields: initFields(), choices: { probe: 'no', save: 'yes' } });
    const res = await run(s, ui, { git: createGit(sub), cwd: sub });
    assert.equal(res.status, 'saved');
    assert.equal(res.projectFile, s.projectFile);
    assert.equal(fieldCalls(ui, 'project')[0].suggestion, 'work');
    await stat(s.projectFile);
    assert.match(await readFile(s.excludeFile, 'utf8'), /^\/\.ihadrop\.json$/m);
  } finally {
    await s.cleanup();
  }
});

test('repository without commits and without origin, run from a subdirectory', async () => {
  const s = await setup({ commit: null });
  try {
    await s.repo.git.run(['remote', 'remove', 'origin']);
    const sub = path.join(s.repo.dir, 'sub');
    await mkdir(sub);
    const ui = createScriptedUi({ fields: initFields(), choices: { probe: 'no', save: 'yes' } });
    const res = await run(s, ui, { git: createGit(sub), cwd: sub });
    assert.equal(res.status, 'saved');
    assert.equal(res.projectFile, s.projectFile);
    assert.deepEqual(notices(ui).filter((c) => c === 'wizard-no-origin'), ['wizard-no-origin']);
    assert.equal(fieldCalls(ui, 'branch')[0].suggestion, 'main');
    const cfg = await loadConfig({ repoRoot: s.repo.dir, envName: 'prod', homeDir: s.homeDir, env: s.env, platform });
    assert.equal(cfg.env.branch, 'main');
  } finally {
    await s.cleanup();
  }
});

// A UI whose username answer first changes a file the wizard read at the start
// (another wizard, a hand edit).
function uiChangingFiles(kind, change) {
  const fields = initFields({ host: kind === 'init' ? 'example.com' : '', username: async () => { await change(); return kind === 'init' ? 'deploy' : ''; } });
  return createScriptedUi({ fields, choices: { probe: 'no', save: 'yes' } });
}

test('init: a project file created during the wizard is not overwritten', async () => {
  const s = await setup();
  try {
    const ui = uiChangingFiles('init', () => writeFile(s.projectFile, '{"mine":1}'));
    await assert.rejects(run(s, ui), { code: 'wizard-files-changed' });
    assert.equal(await readFile(s.projectFile, 'utf8'), '{"mine":1}');
    await assert.rejects(stat(s.privatePath('work')), { code: 'ENOENT' });
  } finally {
    await s.cleanup();
  }
});

test('init: a private file created during the wizard is not overwritten', async () => {
  const s = await setup();
  try {
    const ui = uiChangingFiles('init', () => s.writePrivate('work', { environments: { other: { username: 'x' } } }));
    await assert.rejects(run(s, ui), (e) => e.code === 'wizard-files-changed' && e.params.path === s.privatePath('work'));
    assert.deepEqual(JSON.parse(await readFile(s.privatePath('work'), 'utf8')).environments, { other: { username: 'x' } });
    await assert.rejects(stat(s.projectFile), { code: 'ENOENT' });
  } finally {
    await s.cleanup();
  }
});

test('init: a private file created while the project questions are asked is not overwritten', async () => {
  const s = await setup();
  try {
    const created = { environments: { other: { username: 'x' } } };
    const fields = initFields({
      localRoot: async () => {
        await s.writePrivate('work', created);
        return '';
      },
    });
    const ui = createScriptedUi({ fields, choices: { probe: 'no', save: 'yes' } });
    await assert.rejects(run(s, ui), (e) => e.code === 'wizard-files-changed' && e.params.path === s.privatePath('work'));
    assert.deepEqual(JSON.parse(await readFile(s.privatePath('work'), 'utf8')), created);
    await assert.rejects(stat(s.projectFile), { code: 'ENOENT' });
  } finally {
    await s.cleanup();
  }
});

test('env add: a private file edited during the wizard is not overwritten', async () => {
  const s = await setup();
  try {
    await setupEnvAdd(s);
    const edited = { language: 'pl', environments: { prod: { username: 'someone-else' } } };
    const ui = uiChangingFiles('env-add', () => s.writePrivate('example-shop', edited));
    await assert.rejects(run(s, ui, { kind: 'env-add' }), { code: 'wizard-files-changed' });
    assert.deepEqual(JSON.parse(await readFile(s.privatePath('example-shop'), 'utf8')), edited);
  } finally {
    await s.cleanup();
  }
});

test('env add: a project file edited during the wizard is not overwritten', async () => {
  const s = await setup();
  try {
    await setupEnvAdd(s);
    const edited = JSON.stringify({ ...exampleProject, exclude: ['x'] }, null, 2) + '\n';
    const ui = uiChangingFiles('env-add', () => writeFile(s.projectFile, edited));
    await assert.rejects(run(s, ui, { kind: 'env-add' }), (e) => e.code === 'wizard-files-changed' && e.params.path === s.projectFile);
    assert.equal(await readFile(s.projectFile, 'utf8'), edited);
  } finally {
    await s.cleanup();
  }
});

test('ftp: plain warning right after the protocol, empty password not saved, probe password not stored', async () => {
  const s = await setup();
  try {
    const connect = async (envConfig, ui) => {
      assert.equal(envConfig.password, undefined);
      await ui.askSecret({ kind: 'password' });
      return createMemoryTransport({ files: { '/var/www/example/index.php': '' } });
    };
    const ui = createScriptedUi({ fields: initFields({ protocol: 'ftp' }), choices: { probe: 'yes', save: 'yes' }, secret: 'typed' });
    assert.equal((await run(s, ui, { connect })).status, 'saved');
    const i = ui.calls.findIndex(([m, a]) => m === 'askField' && a.field === 'protocol');
    assert.equal(ui.calls[i + 1][0], 'notice');
    assert.equal(ui.calls[i + 1][1].code, 'wizard-ftp-plain');
    assert.equal(fieldCalls(ui, 'password-repeat').length, 0);
    const priv = JSON.parse(await readFile(s.privatePath('work'), 'utf8'));
    assert.deepEqual(priv.environments.prod, { username: 'deploy' });
    const project = JSON.parse(await readFile(s.projectFile, 'utf8'));
    assert.equal(project.environments.prod.protocol, 'ftp');
  } finally {
    await s.cleanup();
  }
});

test('"-" means none for privateKey, exclude, auditExclude and url', async () => {
  const s = await setup({ commit: { 'config/defines.inc.php': '<?php', CLAUDE: 'x', 'docs/a.md': 'a' } });
  try {
    await mkdir(path.join(s.homeDir, '.ssh'), { recursive: true });
    await writeFile(path.join(s.homeDir, '.ssh', 'id_ed25519'), 'key');
    const ui = createScriptedUi({
      fields: initFields({ privateKey: '-', exclude: '-', auditExclude: ' - ', url: '-' }),
      choices: { 'show-audit-exclude': 'yes', probe: 'no', save: 'yes' },
    });
    assert.equal((await run(s, ui)).status, 'saved');
    assert.equal(fieldCalls(ui, 'privateKey')[0].suggestion, '~/.ssh/id_ed25519');
    assert.deepEqual(fieldCalls(ui, 'exclude')[0].suggestion, ['/docs']);
    const project = JSON.parse(await readFile(s.projectFile, 'utf8'));
    assert.deepEqual(project.exclude, []);
    assert.deepEqual(project.auditExclude, []);
    assert.ok(!('url' in project.environments.prod));
    const priv = JSON.parse(await readFile(s.privatePath('work'), 'utf8'));
    assert.deepEqual(priv.environments.prod, { username: 'deploy' });
  } finally {
    await s.cleanup();
  }
});

test('key suggestion: the key used most across private files, not the first env key', async () => {
  const s = await setup();
  try {
    await mkdir(path.join(s.homeDir, '.ssh'), { recursive: true });
    for (const k of ['a', 'b']) await writeFile(path.join(s.homeDir, '.ssh', k), 'key');
    await writeFile(s.projectFile, JSON.stringify(exampleProject, null, 2) + '\n');
    await s.writePrivate('example-shop', { environments: { prod: { username: 'deploy', privateKey: '~/.ssh/a' } } });
    await s.writePrivate('other-one', { environments: { prod: { username: 'x', privateKey: '~/.ssh/b' } } });
    await s.writePrivate('other-two', { environments: { stage: { username: 'x', privateKey: '~/.ssh/b' } } });
    const ui = createScriptedUi({ fields: initFields({ host: '', username: '', privateKey: '' }), choices: { probe: 'no', save: 'yes' } });
    assert.equal((await run(s, ui, { kind: 'env-add' })).status, 'saved');
    assert.equal(fieldCalls(ui, 'privateKey')[0].suggestion, '~/.ssh/b');
  } finally {
    await s.cleanup();
  }
});

test('key suggestion: a leftover private entry of the same name comes first', async () => {
  const s = await setup();
  try {
    await mkdir(path.join(s.homeDir, '.ssh'), { recursive: true });
    for (const k of ['a', 'b', 'c']) await writeFile(path.join(s.homeDir, '.ssh', k), 'key');
    await writeFile(s.projectFile, JSON.stringify(exampleProject, null, 2) + '\n');
    await s.writePrivate('example-shop', { environments: {
      prod: { username: 'deploy', privateKey: '~/.ssh/b' }, stage: { username: 'left', privateKey: '~/.ssh/c' },
    } });
    await s.writePrivate('other-one', { environments: { prod: { username: 'x', privateKey: '~/.ssh/b' } } });
    const ui = createScriptedUi({ fields: initFields({ host: '', username: '', privateKey: '' }), choices: { probe: 'no', save: 'yes' } });
    assert.equal((await run(s, ui, { kind: 'env-add', envName: 'stage' })).status, 'saved');
    assert.equal(fieldCalls(ui, 'privateKey')[0].suggestion, '~/.ssh/c');
    assert.equal(fieldCalls(ui, 'username')[0].suggestion, 'left');
  } finally {
    await s.cleanup();
  }
});

test('env add over a leftover ftp entry with passwordCommand keeps it and asks no password; the probe uses it', async () => {
  const s = await setup();
  try {
    await writeFile(s.projectFile, JSON.stringify(exampleProject, null, 2) + '\n');
    const passwordCommand = ['pass', 'show', 'example/stage'];
    await s.writePrivate('example-shop', { environments: {
      prod: { username: 'deploy' }, stage: { username: 'left', passwordCommand },
    } });
    const seen = [];
    const connect = async (envConfig) => {
      seen.push(envConfig);
      return createMemoryTransport({ files: { '/var/www/example/index.php': '' } });
    };
    const ui = createScriptedUi({
      fields: initFields({ protocol: 'ftp', host: '', username: '' }), choices: { probe: 'yes', save: 'yes' },
    });
    assert.equal((await run(s, ui, { kind: 'env-add', envName: 'stage', connect })).status, 'saved');
    assert.equal(fieldCalls(ui, 'password').length, 0);
    assert.deepEqual(seen.map((e) => e.passwordCommand), [passwordCommand]);
    const priv = JSON.parse(await readFile(s.privatePath('example-shop'), 'utf8'));
    assert.deepEqual(priv.environments.stage, { username: 'left', passwordCommand });
  } finally {
    await s.cleanup();
  }
});

test('env add over a leftover sftp entry with passwordCommand keeps it next to the asked key', async () => {
  const s = await setup();
  try {
    await setupEnvAdd(s);
    const passwordCommand = ['pass', 'show', 'example/stage'];
    await s.writePrivate('example-shop', { environments: {
      prod: { username: 'deploy', privateKey: '~/.ssh/id_example' }, stage: { username: 'left', passwordCommand },
    } });
    const ui = createScriptedUi({ fields: initFields({ host: '', username: '' }), choices: { probe: 'no', save: 'yes' } });
    assert.equal((await run(s, ui, { kind: 'env-add', envName: 'stage' })).status, 'saved');
    const priv = JSON.parse(await readFile(s.privatePath('example-shop'), 'utf8'));
    assert.deepEqual(priv.environments.stage, { username: 'left', privateKey: '~/.ssh/id_example', passwordCommand });
  } finally {
    await s.cleanup();
  }
});

test('ftp probe: fix keeps the password typed before on Enter; one connection; no duplicate ftp-plain', async () => {
  const s = await setup();
  try {
    const seen = [];
    const connect = async (envConfig, ui) => {
      seen.push(envConfig);
      ui.notice({ code: 'ftp-plain', params: { host: envConfig.host } });
      if (seen.length === 1) throw new IhadropError('connect-failed', { detail: 'refused' });
      return createMemoryTransport({ files: { '/var/www/example/index.php': '' } });
    };
    const ui = createScriptedUi({
      fields: initFields({ protocol: 'ftp', password: ['secret', ''], 'password-repeat': ['secret'] }),
      choices: { probe: 'yes', 'probe-failed': 'fix', save: 'yes' },
    });
    assert.equal((await run(s, ui, { connect })).status, 'saved');
    assert.equal(seen.length, 2);
    assert.equal(seen[1].password, 'secret');
    assert.equal(seen[1].connections, 1);
    assert.equal(fieldCalls(ui, 'password')[1].keepsPrevious, true);
    assert.equal(fieldCalls(ui, 'password-repeat').length, 1);
    assert.ok(!notices(ui).includes('ftp-plain'));
    assert.deepEqual(notices(ui).filter((c) => c === 'wizard-ftp-plain'), ['wizard-ftp-plain']);
    const priv = JSON.parse(await readFile(s.privatePath('work'), 'utf8'));
    assert.equal(priv.environments.prod.password, 'secret');
    const project = JSON.parse(await readFile(s.projectFile, 'utf8'));
    assert.equal(project.environments.prod.connections, undefined);
  } finally {
    await s.cleanup();
  }
});

test('a project file that cannot be checked is an error, not "missing"', { skip: platform === 'win32' }, async () => {
  const s = await setup();
  try {
    await symlink('.ihadrop.json', s.projectFile); // a link to itself: stat gives ELOOP
    await assert.rejects(run(s, createScriptedUi({})), { code: 'ELOOP' });
  } finally {
    await s.cleanup();
  }
});

test('env add: same host but ftps suggests port 21', async () => {
  const s = await setup();
  try {
    await setupEnvAdd(s);
    const ui = createScriptedUi({ fields: initFields({ protocol: 'ftps', host: '', username: '' }), choices: { probe: 'no', save: 'yes' } });
    assert.equal((await run(s, ui, { kind: 'env-add' })).status, 'saved');
    assert.equal(fieldCalls(ui, 'port')[0].suggestion, '21');
  } finally {
    await s.cleanup();
  }
});

test('an aborted signal mid-flow aborts without writing', async () => {
  const s = await setup();
  try {
    await setupEnvAdd(s);
    const files = [s.projectFile, s.privatePath('example-shop'), s.excludeFile];
    const before = await snapshot(files);
    const ac = new AbortController();
    const fields = initFields({ username: '', privateKey: '' });
    fields.host = () => { ac.abort(); return ''; };
    const ui = createScriptedUi({ fields, choices: { probe: 'no', save: 'yes' } });
    assert.equal((await run(s, ui, { kind: 'env-add', signal: ac.signal })).status, 'aborted');
    assert.equal(fieldCalls(ui, 'port').length, 0);
    assert.deepEqual(await snapshot(files), before);
  } finally {
    await s.cleanup();
  }
});

test('probe: host key problem then fix re-asks the connection fields and probes again', async () => {
  const s = await setup();
  try {
    let calls = 0;
    const connect = async () => {
      calls += 1;
      if (calls === 1) throw new IhadropError('host-key-changed', { host: 'example.com' });
      return createMemoryTransport({ files: { '/var/www/example/index.php': '' } });
    };
    const ui = createScriptedUi({ fields: initFields(), choices: { probe: 'yes', 'probe-host-key': 'fix', save: 'yes' } });
    assert.equal((await run(s, ui, { connect })).status, 'saved');
    assert.equal(calls, 2);
    assert.deepEqual(askedAfter(ui, 'askChoice', 'probe-host-key'), ['host', 'port', 'username', 'privateKey']);
  } finally {
    await s.cleanup();
  }
});

test('probe: an aborted connection aborts the wizard without writing', async () => {
  const s = await setup();
  try {
    await setupEnvAdd(s);
    const files = [s.projectFile, s.privatePath('example-shop'), s.excludeFile];
    const before = await snapshot(files);
    const connect = async () => { throw new IhadropError('aborted'); };
    const ui = createScriptedUi({ fields: initFields({ host: '', username: '', privateKey: '' }), choices: { probe: 'yes', save: 'yes' } });
    assert.equal((await run(s, ui, { kind: 'env-add', connect })).status, 'aborted');
    assert.equal(ui.calls.filter(([m]) => m === 'askChoice').length, 1);
    assert.deepEqual(await snapshot(files), before);
  } finally {
    await s.cleanup();
  }
});

test('PrestaShop: auditExclude is offered after asking whether to show it', async () => {
  const s = await setup({ commit: { 'config/defines.inc.php': '<?php', 'admin123/ajax-tab.php': '<?php' } });
  try {
    const ui = createScriptedUi({ fields: initFields(), choices: { 'show-audit-exclude': 'yes', probe: 'no', save: 'yes' } });
    assert.equal((await run(s, ui)).status, 'saved');
    const [ask] = choiceCalls(ui, 'show-audit-exclude');
    assert.equal(ask.params.count, 11);
    const [field] = fieldCalls(ui, 'auditExclude');
    assert.ok(field.suggestion.includes('/admin123/backups'));
    const project = JSON.parse(await readFile(s.projectFile, 'utf8'));
    assert.deepEqual(project.auditExclude, field.suggestion);

    const s2 = await setup({ commit: { 'config/defines.inc.php': '<?php' } });
    try {
      const ui2 = createScriptedUi({ fields: initFields({ exclude: '/a, /b ,' }), choices: { 'show-audit-exclude': 'no', probe: 'no', save: 'yes' } });
      assert.equal((await run(s2, ui2)).status, 'saved');
      assert.equal(fieldCalls(ui2, 'auditExclude').length, 0);
      const p2 = JSON.parse(await readFile(s2.projectFile, 'utf8'));
      assert.equal(p2.auditExclude.length, 9);
      assert.deepEqual(p2.exclude, ['/a', '/b']);
    } finally {
      await s2.cleanup();
    }
  } finally {
    await s.cleanup();
  }
});

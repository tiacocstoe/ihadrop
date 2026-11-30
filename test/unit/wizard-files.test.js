import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config.js';
import { configDir } from '../../src/dirs.js';
import { buildConfig, readWizardState, writeConfig } from '../../src/wizard/files.js';
import { makeRepo } from '../helpers/repo.js';

const posix = process.platform !== 'win32';

async function setup() {
  const repo = await makeRepo();
  const homeDir = await mkdtemp(path.join(tmpdir(), 'ihadrop-wiz-home-'));
  const env = {};
  const platform = process.platform;
  const toplevel = repo.dir;
  const privatePath = path.join(configDir({ homeDir, env, platform }), 'example-shop.json');
  return {
    repo, homeDir, env, platform, toplevel, privatePath,
    projectFile: path.join(toplevel, '.ihadrop.json'),
    async cleanup() {
      await repo.cleanup();
      await rm(homeDir, { recursive: true, force: true });
    },
  };
}

const initArgs = {
  project: { project: 'example-shop', localRoot: '.', exclude: [], auditExclude: [] },
  envName: 'stage',
  envProject: { host: 'stage.example.com', port: 22, protocol: 'sftp', webroot: '/var/www/example', branch: 'develop', url: undefined },
  envPrivate: { username: 'deploy', privateKey: '~/.ssh/id_example' },
};

test('readWizardState: nothing exists gives nulls', async () => {
  const s = await setup();
  try {
    const st = await readWizardState({ toplevel: s.toplevel, homeDir: s.homeDir, env: s.env, platform: s.platform, projectName: 'example-shop' });
    assert.equal(st.projectFile, s.projectFile);
    assert.equal(st.projectRaw, null);
    assert.equal(st.privatePath, s.privatePath);
    assert.equal(st.privateRaw, null);
  } finally {
    await s.cleanup();
  }
});

test('readWizardState: private file with open permissions is refused', { skip: !posix }, async () => {
  const s = await setup();
  try {
    await mkdir(path.dirname(s.privatePath), { recursive: true });
    await writeFile(s.privatePath, '{}');
    await chmod(s.privatePath, 0o644);
    await assert.rejects(
      readWizardState({ toplevel: s.toplevel, homeDir: s.homeDir, env: s.env, platform: s.platform, projectName: 'example-shop' }),
      { code: 'private-config-permissions' },
    );
  } finally {
    await s.cleanup();
  }
});

test('readWizardState: invalid JSON gives config-invalid', async () => {
  const s = await setup();
  try {
    await writeFile(s.projectFile, '{ nope');
    await assert.rejects(
      readWizardState({ toplevel: s.toplevel, homeDir: s.homeDir, env: s.env, platform: s.platform }),
      { code: 'config-invalid' },
    );
    await rm(s.projectFile);
    await mkdir(path.dirname(s.privatePath), { recursive: true });
    await writeFile(s.privatePath, '{ nope', { mode: 0o600 });
    await assert.rejects(
      readWizardState({ toplevel: s.toplevel, homeDir: s.homeDir, env: s.env, platform: s.platform, projectName: 'example-shop' }),
      { code: 'config-invalid' },
    );
  } finally {
    await s.cleanup();
  }
});

test('init round trip: buildConfig + writeConfig + loadConfig', async () => {
  const s = await setup();
  try {
    const st = await readWizardState({ toplevel: s.toplevel, homeDir: s.homeDir, env: s.env, platform: s.platform, projectName: 'example-shop' });
    const { projectObj, privateObj } = buildConfig({ projectRaw: st.projectRaw, privateRaw: st.privateRaw, ...initArgs });
    // defaults omitted
    assert.deepEqual(projectObj.environments.stage, { host: 'stage.example.com', webroot: '/var/www/example', branch: 'develop' });
    const res = await writeConfig({
      git: s.repo.git, projectFile: st.projectFile, privatePath: st.privatePath, projectObj, privateObj, platform: s.platform,
    });
    assert.equal(res.gitExclude, 'added');
    const cfg = await loadConfig({ repoRoot: s.toplevel, envName: 'stage', homeDir: s.homeDir, env: s.env, platform: s.platform });
    assert.equal(cfg.env.host, 'stage.example.com');
    assert.equal(cfg.env.username, 'deploy');
    assert.equal(cfg.env.branch, 'develop');
    assert.equal(cfg.env.privateKey, path.join(s.homeDir, '.ssh/id_example'));
    if (posix) {
      assert.equal((await stat(s.privatePath)).mode & 0o777, 0o600);
      assert.equal((await stat(path.dirname(s.privatePath))).mode & 0o777, 0o700);
    }
  } finally {
    await s.cleanup();
  }
});

test('buildConfig writes passwordCommand after password keys, before allowNonInteractive', () => {
  const { privateObj } = buildConfig({
    projectRaw: null,
    privateRaw: null,
    ...initArgs,
    envPrivate: { allowNonInteractive: true, passwordCommand: ['pass', 'show', 'x'], privateKey: '~/.ssh/id', username: 'deploy' },
  });
  assert.deepEqual(Object.keys(privateObj.environments.stage), ['username', 'privateKey', 'passwordCommand', 'allowNonInteractive']);
});

test('buildConfig keeps non-default port and protocol, rejects invalid result', () => {
  const { projectObj } = buildConfig({
    projectRaw: null,
    privateRaw: null,
    ...initArgs,
    envProject: { ...initArgs.envProject, protocol: 'ftps', port: 990, connections: 3 },
    envPrivate: { username: 'deploy', password: 'x' },
  });
  assert.equal(projectObj.environments.stage.protocol, 'ftps');
  assert.equal(projectObj.environments.stage.port, 990);
  assert.throws(
    () => buildConfig({ projectRaw: null, privateRaw: null, ...initArgs, envProject: { ...initArgs.envProject, webroot: 'relative' } }),
    { code: 'config-invalid' },
  );
});

test('env add round trip keeps order, language and other entries', async () => {
  const s = await setup();
  try {
    const projectRaw = {
      localRoot: '.',
      project: 'example-shop',
      environments: {
        prod: { webroot: '/var/www/example', branch: 'main', host: 'example.com', confirmWord: 'PROD' },
      },
    };
    const privateRaw = {
      language: 'pl',
      environments: { prod: { username: 'deploy' }, old: { username: 'gone' } },
    };
    await writeFile(s.projectFile, JSON.stringify(projectRaw, null, 2));
    await mkdir(path.dirname(s.privatePath), { recursive: true });
    await writeFile(s.privatePath, JSON.stringify(privateRaw, null, 2), { mode: 0o600 });
    if (posix) await chmod(s.privatePath, 0o600);

    const st = await readWizardState({ toplevel: s.toplevel, homeDir: s.homeDir, env: s.env, platform: s.platform });
    assert.equal(st.privatePath, s.privatePath);
    const { projectObj, privateObj } = buildConfig({
      projectRaw: st.projectRaw,
      privateRaw: st.privateRaw,
      envName: 'stage',
      envProject: { host: 'stage.example.com', webroot: '/var/www/example', branch: 'develop' },
      envPrivate: { username: 'deploy' },
    });
    await writeConfig({
      git: s.repo.git, projectFile: st.projectFile, privatePath: st.privatePath, projectObj, privateObj, platform: s.platform,
    });

    const p = JSON.parse(await readFile(s.projectFile, 'utf8'));
    assert.deepEqual(Object.keys(p), ['localRoot', 'project', 'environments']);
    assert.deepEqual(Object.keys(p.environments), ['prod', 'stage']);
    assert.deepEqual(p.environments.prod, projectRaw.environments.prod);
    assert.deepEqual(Object.keys(p.environments.prod), ['webroot', 'branch', 'host', 'confirmWord']);
    const q = JSON.parse(await readFile(s.privatePath, 'utf8'));
    assert.equal(q.language, 'pl');
    assert.deepEqual(Object.keys(q.environments), ['prod', 'old', 'stage']);
    assert.equal((await readFile(s.projectFile, 'utf8')).endsWith('}\n'), true);
    if (posix) assert.equal((await stat(s.privatePath)).mode & 0o777, 0o600);
  } finally {
    await s.cleanup();
  }
});

test('writeConfig: failing project file rename leaves it untouched and reports both paths', async () => {
  const s = await setup();
  try {
    const { projectObj, privateObj } = buildConfig({ projectRaw: null, privateRaw: null, ...initArgs });
    await writeFile(s.projectFile, 'ORIGINAL');
    const fsImpl = {
      ...fs,
      rename: async (from, to) => {
        if (to === s.projectFile) throw new Error('boom');
        return fs.rename(from, to);
      },
    };
    await assert.rejects(
      writeConfig({ git: s.repo.git, projectFile: s.projectFile, privatePath: s.privatePath, projectObj, privateObj, platform: s.platform, fsImpl }),
      (e) => e.code === 'wizard-write-failed'
        && e.params.failed === s.projectFile
        && e.params.written.length === 1 && e.params.written[0] === s.privatePath
        && /boom/.test(e.params.detail),
    );
    assert.equal(await readFile(s.projectFile, 'utf8'), 'ORIGINAL');
    assert.equal(JSON.parse(await readFile(s.privatePath, 'utf8')).environments.stage.username, 'deploy');
    assert.deepEqual((await fs.readdir(s.toplevel)).filter((n) => n.includes('tmp')), []);
  } finally {
    await s.cleanup();
  }
});

async function excludeLines(s) {
  const file = path.join(s.toplevel, '.git', 'info', 'exclude');
  try {
    return (await readFile(file, 'utf8')).split('\n').filter((l) => l === '/.ihadrop.json');
  } catch {
    return [];
  }
}

async function write(s) {
  const { projectObj, privateObj } = buildConfig({ projectRaw: null, privateRaw: null, ...initArgs });
  return writeConfig({ git: s.repo.git, projectFile: s.projectFile, privatePath: s.privatePath, projectObj, privateObj, platform: s.platform });
}

test('.git/info/exclude gets the project file once', async () => {
  const s = await setup();
  try {
    assert.equal((await write(s)).gitExclude, 'added');
    assert.equal((await write(s)).gitExclude, 'ignored');
    assert.equal((await excludeLines(s)).length, 1);
  } finally {
    await s.cleanup();
  }
});

test('.gitignore already ignoring the file leaves exclude untouched', async () => {
  const s = await setup();
  try {
    await writeFile(path.join(s.toplevel, '.gitignore'), '.ihadrop.json\n');
    assert.equal((await write(s)).gitExclude, 'ignored');
    assert.deepEqual(await excludeLines(s), []);
  } finally {
    await s.cleanup();
  }
});

test('a tracked project file leaves exclude untouched', async () => {
  const s = await setup();
  try {
    await s.repo.commit({ '.ihadrop.json': '{}' }, 'add config');
    assert.equal((await write(s)).gitExclude, 'tracked');
    assert.deepEqual(await excludeLines(s), []);
  } finally {
    await s.cleanup();
  }
});

test('writeConfig: a failing git exclude after both files were written is reported, not thrown', async () => {
  const s = await setup();
  try {
    const { projectObj, privateObj } = buildConfig({ projectRaw: null, privateRaw: null, ...initArgs });
    const git = { run: async () => { throw new Error('git boom'); } };
    const res = await writeConfig({ git, projectFile: s.projectFile, privatePath: s.privatePath, projectObj, privateObj, platform: s.platform });
    assert.equal(res.gitExclude, 'failed');
    assert.match(res.gitExcludeDetail, /git boom/);
    assert.equal(JSON.parse(await readFile(s.projectFile, 'utf8')).project, 'example-shop');
    assert.equal(JSON.parse(await readFile(s.privatePath, 'utf8')).environments.stage.username, 'deploy');
  } finally {
    await s.cleanup();
  }
});

test('writeConfig: a file is counted as written once renamed, even if the directory sync fails', async () => {
  const s = await setup();
  try {
    const { projectObj, privateObj } = buildConfig({ projectRaw: null, privateRaw: null, ...initArgs });
    const fsImpl = {
      ...fs,
      open: async (p, ...rest) => {
        if (p === path.dirname(s.privatePath)) throw Object.assign(new Error('sync boom'), { code: 'EIO' });
        return fs.open(p, ...rest);
      },
    };
    await assert.rejects(
      writeConfig({ git: s.repo.git, projectFile: s.projectFile, privatePath: s.privatePath, projectObj, privateObj, platform: s.platform, fsImpl }),
      // Not "could not write": the file is in place, only its sync to disk is unconfirmed.
      (e) => e.code === 'wizard-sync-failed' && e.params.file === s.privatePath
        && e.params.written.length === 1 && e.params.written[0] === s.privatePath
        && /sync boom/.test(e.params.detail),
    );
    assert.equal(JSON.parse(await readFile(s.privatePath, 'utf8')).environments.stage.username, 'deploy');
    await assert.rejects(stat(s.projectFile), { code: 'ENOENT' });
  } finally {
    await s.cleanup();
  }
});

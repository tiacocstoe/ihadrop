import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createBackup } from '../../src/engine/backup.js';
import { buildChanges } from '../../src/engine/changes.js';
import { resolveRange } from '../../src/engine/range.js';
import { loadConfig, validateProjectConfig } from '../../src/config.js';
import { configDir } from '../../src/dirs.js';
import { renderBackups, renderError } from '../../src/cli/render.js';
import { createT, detectLang } from '../../src/i18n/index.js';
import { IhadropError } from '../../src/errors.js';
import { makeRepo } from '../helpers/repo.js';

// Round 4: m1, m10, m14, m18, U1-U6.

const t = createT('en');
const tPl = createT('pl');

test('m1: a new backups/<project>/<env> chain is made durable in each parent', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ihadrop-m1-'));
  const events = [];
  const fsi = {
    ...fs,
    open: async (p, ...rest) => {
      const h = await fs.open(p, ...rest);
      return {
        writeFile: (d) => h.writeFile(d),
        sync: async () => {
          if ((await h.stat()).isDirectory()) events.push(`dirsync:${path.basename(p)}`);
          return h.sync();
        },
        stat: () => h.stat(),
        close: () => h.close(),
      };
    },
  };
  const b = await createBackup({ dataDir, project: 'shop', env: 'stage', now: new Date(2026, 10, 15, 9, 0, 0), fsImpl: fsi, platform: 'linux' });
  for (const d of [path.basename(dataDir), 'backups', 'shop', 'stage']) assert.ok(events.includes(`dirsync:${d}`), `${d}: ${events}`);
  assert.equal((await fs.stat(b.dir)).isDirectory(), true);
  // an existing chain is not synced again (only the env dir that gets the new entry)
  events.length = 0;
  await createBackup({ dataDir, project: 'shop', env: 'stage', now: new Date(2026, 10, 15, 9, 0, 1), fsImpl: fsi, platform: 'linux' });
  assert.deepEqual(events, ['dirsync:stage']);
});

test('m10: a copy (status C) is the add of the new path only', async () => {
  const oid = 'a'.repeat(40);
  const git = {
    async diffRaw() {
      return [{ status: 'C', oldMode: '100644', newMode: '100644', oldOid: oid, newOid: oid, oldPath: 'a.txt', path: 'b.txt' }];
    },
    async catBlob() {
      return Buffer.from('content\n');
    },
    async blobSizes(oids) {
      return new Map(oids.map((o) => [o, 8]));
    },
  };
  const res = await buildChanges({ git, base: 'x', head: 'y' });
  assert.deepEqual(res.changes.map((c) => [c.path, c.before, c.target]), [['b.txt', null, oid]]);
  assert.deepEqual(res.skipped, []);
});

test('m14: the backup list shows startedAt in local time, like the ids', () => {
  const started = '2026-11-15T11:00:00.000Z';
  const d = new Date(started);
  const p = (n) => String(n).padStart(2, '0');
  const local = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  const text = renderBackups([{ id: 'x', env: 'stage', kind: 'deploy', status: 'done', startedAt: started }], t, { project: 'shop' });
  assert.ok(text.includes(local), text);
  assert.ok(!text.includes(started), text);
});

test('m18: detectLang order is config, LC_ALL, LC_MESSAGES, LANGUAGE (first entry), LANG', () => {
  assert.equal(detectLang({ env: { LC_MESSAGES: 'pl_PL.UTF-8', LANG: 'en_US' } }), 'pl');
  assert.equal(detectLang({ env: { LC_ALL: 'en_US', LC_MESSAGES: 'pl_PL' } }), 'en');
  assert.equal(detectLang({ env: { LANGUAGE: 'pl:en', LANG: 'en_US' } }), 'pl');
  assert.equal(detectLang({ env: { LANGUAGE: 'en:pl', LANG: 'pl_PL' } }), 'en');
  assert.equal(detectLang({ env: { LC_MESSAGES: 'en_US', LANGUAGE: 'pl' } }), 'en');
  assert.equal(detectLang({ configLang: 'en', env: { LC_MESSAGES: 'pl_PL' } }), 'en');
  assert.equal(detectLang({ env: { LANGUAGE: '', LANG: 'pl_PL' } }), 'pl');
});

// --- U1-U6: messages that say what is wrong and what to do ---

const projectJson = () => ({
  project: 'example-shop',
  environments: { stage: { host: 'stage.example.com', webroot: '/var/www/example', branch: 'develop' } },
});

async function setup({ project = projectJson(), priv }) {
  const root = await mkdtemp(path.join(tmpdir(), 'ihadrop-u-'));
  const repoRoot = path.join(root, 'repo');
  const homeDir = path.join(root, 'home');
  await mkdir(repoRoot);
  await mkdir(homeDir);
  if (project !== null) await writeFile(path.join(repoRoot, '.ihadrop.json'), JSON.stringify(project));
  const ctx = { repoRoot, homeDir, env: {}, platform: 'linux' };
  const file = path.join(configDir(ctx), 'example-shop.json');
  if (priv !== null && priv !== undefined) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(priv));
    await chmod(file, 0o600);
  }
  return { ...ctx, file, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const caught = async (p) => p.then(() => assert.fail('expected an error'), (e) => e);

test('U1: a missing project file says where, gives a template and the required fields', async () => {
  const s = await setup({ project: null });
  try {
    const err = await caught(loadConfig({ ...s, envName: 'stage' }));
    assert.equal(err.code, 'config-missing');
    for (const tr of [t, tPl]) {
      const text = renderError(err, tr);
      assert.ok(text.includes(path.join(s.repoRoot, '.ihadrop.json')), text);
      assert.ok(text.includes('.ihadrop.example.json'), text);
      for (const f of ['"project"', '"localRoot"', '"exclude"', '"environments"', '"host"', '"port"', '"protocol"', '"webroot"', '"branch"']) {
        assert.ok(text.includes(f), `${f}: ${text}`);
      }
    }
  } finally {
    await s.cleanup();
  }
});

test('U2: a missing private file shows the path, a template for the env and chmod 600', async () => {
  const s = await setup({ priv: null });
  try {
    const err = await caught(loadConfig({ ...s, envName: 'stage' }));
    assert.equal(err.code, 'private-config-missing');
    assert.equal(err.params.env, 'stage');
    for (const tr of [t, tPl]) {
      const text = renderError(err, tr);
      assert.ok(text.includes(s.file), text);
      assert.ok(text.includes('{"environments": {"stage": {"username": "...", "privateKey": "~/.ssh/id_ed25519"}}}'), text);
      assert.ok(text.includes(`chmod 600 ${s.file}`), text);
    }
  } finally {
    await s.cleanup();
  }
});

test('U3: private file without the env, or without username: dedicated codes with the template', async () => {
  const a = await setup({ priv: { environments: {} } });
  const b = await setup({ priv: { environments: { stage: { privateKey: '~/.ssh/id' } } } });
  try {
    const noEnv = await caught(loadConfig({ ...a, envName: 'stage' }));
    assert.equal(noEnv.code, 'private-env-missing');
    assert.deepEqual(noEnv.params, { env: 'stage', path: a.file });
    const noUser = await caught(loadConfig({ ...b, envName: 'stage' }));
    assert.equal(noUser.code, 'private-field-missing');
    assert.deepEqual(noUser.params, { env: 'stage', field: 'username', path: b.file });
    for (const tr of [t, tPl]) {
      for (const err of [noEnv, noUser]) {
        const text = renderError(err, tr);
        assert.ok(text.includes('"stage": {"username": "..."'), text);
      }
      assert.ok(renderError(noUser, tr).includes('username'));
    }
  } finally {
    await a.cleanup();
    await b.cleanup();
  }
});

test('U4: a project env without a required field names the env and the field', () => {
  for (const field of ['host', 'webroot', 'branch']) {
    const p = projectJson();
    delete p.environments.stage[field];
    const err = (() => {
      try {
        validateProjectConfig(p, { path: '/repo/.ihadrop.json' });
      } catch (e) {
        return e;
      }
      return null;
    })();
    assert.equal(err?.code, 'env-field-missing', field);
    assert.deepEqual(err.params, { path: '/repo/.ihadrop.json', env: 'stage', field });
    for (const tr of [t, tPl]) {
      const text = renderError(err, tr);
      assert.ok(text.includes('stage') && text.includes(field), text);
    }
  }
});

test('U6: password-not-allowed says only a stored password is refused and the prompt still works', () => {
  const en = renderError(new IhadropError('password-not-allowed', { env: 'stage' }), t);
  assert.match(en, /private (config|file)/);
  assert.match(en, /prompt/);
  assert.match(en, /key/);
  const pl = renderError(new IhadropError('password-not-allowed', { env: 'stage' }), tPl);
  assert.match(pl, /pliku prywatnym|konfiguracji prywatnej/);
  assert.match(pl, /zapyta|pytanie|zapytanie/);
});

async function withRepo(fn) {
  const repo = await makeRepo();
  try {
    await fn(repo);
  } finally {
    await repo.cleanup();
  }
}

const uiAnswering = (calls) => ({
  async chooseRange(arg) {
    calls.push(arg);
    return null;
  },
});

test('U5: the range question tells behind (pull) from ahead (push) and diverged', () =>
  withRepo(async (repo) => {
    const c1 = await repo.commit({ 'a.txt': '1\n' }, 'one');
    const c2 = await repo.commit({ 'a.txt': '2\n' }, 'two');
    await repo.push('main');
    await repo.git.run(['reset', '--quiet', '--hard', c1]);
    await repo.git.fetch('origin', 'main');
    let calls = [];
    await resolveRange({ git: repo.git, branch: 'main', ui: uiAnswering(calls) });
    assert.equal(calls[0].sync, 'behind');
    assert.equal(calls[0].branch, 'main');

    await repo.git.run(['reset', '--quiet', '--hard', c2]);
    await repo.commit({ 'a.txt': '3\n' }, 'three');
    calls = [];
    await resolveRange({ git: repo.git, branch: 'main', ui: uiAnswering(calls) });
    assert.equal(calls[0].sync, 'ahead');

    await repo.git.run(['reset', '--quiet', '--hard', c1]);
    await repo.commit({ 'b.txt': 'x\n' }, 'other');
    calls = [];
    await resolveRange({ git: repo.git, branch: 'main', ui: uiAnswering(calls) });
    assert.equal(calls[0].sync, 'diverged');

    await repo.git.run(['reset', '--quiet', '--hard', c2]);
    calls = [];
    await resolveRange({ git: repo.git, branch: 'main', ui: uiAnswering(calls) });
    assert.equal(calls[0].sync, undefined); // in sync, just not a merge
  }));

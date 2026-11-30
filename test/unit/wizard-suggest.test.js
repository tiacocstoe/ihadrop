import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SAFE_NAME } from '../../src/engine/backup.js';
import {
  detectPrestaShop,
  envDefaults,
  prestashopAuditExclude,
  suggestBranch,
  suggestEnvName,
  suggestExclude,
  suggestPrivateKey,
  suggestProjectName,
} from '../../src/wizard/suggest.js';
import { makeRepo } from '../helpers/repo.js';

async function withRepo(fn) {
  const repo = await makeRepo();
  try {
    await fn(repo);
  } finally {
    await repo.cleanup();
  }
}

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ihadrop-suggest-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('suggestProjectName gives a SAFE_NAME-compatible name', () => {
  assert.equal(suggestProjectName('/x/My Shop'), 'My-Shop');
  assert.equal(suggestProjectName('/x/-shop'), 'shop');
  assert.equal(suggestProjectName('/x/sklep ąę'), 'sklep');
  assert.equal(suggestProjectName('/x/ąę'), 'project');
  assert.equal(suggestProjectName('/x/example-shop.pl'), 'example-shop.pl');
  for (const name of ['/x/My Shop', '/x/-shop', '/x/example-shop.pl', '/x/ąę']) {
    assert.match(suggestProjectName(name), SAFE_NAME);
  }
});

test('listTree returns tracked paths, null for an unknown ref', () =>
  withRepo(async (repo) => {
    assert.equal(await repo.git.listTree('HEAD'), null);
    await repo.commit({ 'a.txt': '1', 'd/b.txt': '2' }, 'one');
    assert.deepEqual((await repo.git.listTree('HEAD')).sort(), ['a.txt', 'd/b.txt']);
    assert.equal(await repo.git.listTree('nope'), null);
  }));

test('suggestExclude lists present entries in canonical order (HEAD or working directory)', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'CLAUDE.md': 'x', 'src/a.php': '<?php' }, 'one');
    await writeFile(path.join(repo.dir, 'docker-compose.yml'), 'x');
    assert.deepEqual(await suggestExclude({ git: repo.git, toplevel: repo.dir }), ['CLAUDE.md', 'docker-compose.yml']);
  }));

test('suggestExclude matches directories in HEAD and in the working directory', () =>
  withRepo(async (repo) => {
    await repo.commit({ 'docs/a.md': 'x' }, 'one');
    await mkdir(path.join(repo.dir, '_dev'));
    assert.deepEqual(await suggestExclude({ git: repo.git, toplevel: repo.dir }), ['/docs', '/_dev']);
  }));

test('detectPrestaShop finds the admin directory', async () => {
  await withRepo(async (repo) => {
    await repo.commit({ 'config/defines.inc.php': '<?php', 'adm123/ajax-tab.php': '<?php' }, 'ps');
    assert.deepEqual(await detectPrestaShop(repo.git), { prestashop: true, adminDir: 'adm123' });
  });
  await withRepo(async (repo) => {
    await repo.commit({ 'classes/PrestaShopAutoload.php': '<?php', 'panel-cb/get-file-admin.php': '<?php' }, 'ps');
    assert.deepEqual(await detectPrestaShop(repo.git), { prestashop: true, adminDir: 'panel-cb' });
  });
});

test('detectPrestaShop: plain repository and repository without commits', async () => {
  await withRepo(async (repo) => {
    await repo.commit({ 'index.php': '<?php' }, 'plain');
    assert.deepEqual(await detectPrestaShop(repo.git), { prestashop: false, adminDir: null });
  });
  await withRepo(async (repo) => {
    assert.deepEqual(await detectPrestaShop(repo.git), { prestashop: false, adminDir: null });
  });
});

test('prestashopAuditExclude adds admin subdirectories only when known', () => {
  const base = ['/img/p', '/img/tmp', '/cache', '/var/cache', '/var/logs', '/log', '/upload', '/download', '.DS_Store'];
  assert.deepEqual(prestashopAuditExclude(null), base);
  assert.deepEqual(prestashopAuditExclude('adm123'), [...base, '/adm123/backups', '/adm123/autoupgrade']);
});

test('suggestEnvName: prod unless taken', () => {
  assert.equal(suggestEnvName([]), 'prod');
  assert.equal(suggestEnvName(['stage']), 'prod');
  assert.equal(suggestEnvName(['prod']), 'stage');
});

test('suggestBranch: prod prefers an origin main/master, others origin same name or current branch', async () => {
  await withRepo(async (repo) => {
    await repo.commit({ a: '1' }, 'one');
    await repo.git.run(['branch', '-m', 'master']);
    await repo.push('master');
    assert.equal(await suggestBranch({ git: repo.git, envName: 'prod' }), 'master');
    assert.equal(await suggestBranch({ git: repo.git, envName: 'production' }), 'master');
  });
  await withRepo(async (repo) => {
    await repo.commit({ a: '1' }, 'one');
    await repo.git.run(['checkout', '-q', '-b', 'stage']);
    await repo.push('stage');
    await repo.git.run(['checkout', '-q', 'main']);
    assert.equal(await suggestBranch({ git: repo.git, envName: 'stage' }), 'stage');
    assert.equal(await suggestBranch({ git: repo.git, envName: 'dev' }), 'main');
  });
  await withRepo(async (repo) => {
    await repo.commit({ a: '1' }, 'one');
    await repo.git.run(['checkout', '-q', '-b', 'feature']);
    assert.equal(await suggestBranch({ git: repo.git, envName: 'dev' }), 'feature');
    // prod with no origin branch: a local main
    assert.equal(await suggestBranch({ git: repo.git, envName: 'prod' }), 'main');
  });
});

test('suggestPrivateKey: most frequent key, skipping invalid files', () =>
  withTmp(async (dir) => {
    const env = (key) => JSON.stringify({ environments: { prod: { username: 'u', privateKey: key } } });
    await writeFile(path.join(dir, 'one.json'), env('~/.ssh/a'));
    await writeFile(path.join(dir, 'two.json'), env('~/.ssh/b'));
    await writeFile(path.join(dir, 'three.json'), JSON.stringify({ environments: { prod: { username: 'u', privateKey: '~/.ssh/a' }, stage: { username: 'u' } } }));
    await writeFile(path.join(dir, 'bad.json'), '{ nope');
    assert.equal(await suggestPrivateKey({ configDir: dir, homeDir: '/home/example' }), '~/.ssh/a');
  }));

test('suggestPrivateKey falls back to default keys, then null', () =>
  withTmp(async (dir) => {
    const home = path.join(dir, 'home');
    await mkdir(path.join(home, '.ssh'), { recursive: true });
    const configDir = path.join(dir, 'missing');
    assert.equal(await suggestPrivateKey({ configDir, homeDir: home }), null);
    await writeFile(path.join(home, '.ssh', 'id_rsa'), 'k');
    assert.equal(await suggestPrivateKey({ configDir, homeDir: home }), '~/.ssh/id_rsa');
    await writeFile(path.join(home, '.ssh', 'id_ed25519'), 'k');
    assert.equal(await suggestPrivateKey({ configDir, homeDir: home }), '~/.ssh/id_ed25519');
  }));

test('envDefaults: null or non-object entries are treated as empty', () => {
  const projectEnvs = { stage: null };
  const privateEnvs = { stage: 'x', prod: null };
  assert.deepEqual(envDefaults({ projectEnvs, privateEnvs, envName: 'prod' }), {
    protocol: undefined, host: undefined, port: undefined, username: undefined, privateKey: undefined,
  });
  assert.deepEqual(envDefaults({ projectEnvs: { stage: { host: 'h' } }, privateEnvs: { stage: null }, envName: 'dev' }).host, 'h');
});

test('envDefaults: leftover private entry wins for login and key, host and protocol from the first project env', () => {
  const projectEnvs = { stage: { protocol: 'ftps', host: 'stage.example.com', port: 990, webroot: '/var/www/example' } };
  const privateEnvs = {
    stage: { username: 'stage-user', privateKey: '~/.ssh/s' },
    prod: { username: 'old-user', privateKey: '~/.ssh/old' },
  };
  assert.deepEqual(envDefaults({ projectEnvs, privateEnvs, envName: 'prod' }), {
    protocol: 'ftps', host: 'stage.example.com', port: 990, username: 'old-user', privateKey: '~/.ssh/old',
  });
  assert.deepEqual(envDefaults({ projectEnvs, privateEnvs, envName: 'dev' }), {
    protocol: 'ftps', host: 'stage.example.com', port: 990, username: 'stage-user', privateKey: '~/.ssh/s',
  });
  assert.deepEqual(envDefaults({ projectEnvs: {}, privateEnvs: {}, envName: 'prod' }), {
    protocol: undefined, host: undefined, port: undefined, username: undefined, privateKey: undefined,
  });
});

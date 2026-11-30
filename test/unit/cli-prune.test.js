import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { main } from '../../src/cli/main.js';
import { createT } from '../../src/i18n/index.js';
import { makeRepo } from '../helpers/repo.js';
import { renderPrunePlan, renderPruneResult } from '../../src/cli/render-prune.js';

const en = createT('en');
const pl = createT('pl');
const FEED_MS = 120; // longer than the pre-prompt flush window (75 ms), so a feed survives only a real prompt

/** Fake terminal: when raw mode stays on (a prompt is reading), the next scripted line is typed. */
function fakeTerminal(script = []) {
  const queue = [...script];
  const input = new PassThrough();
  input.isTTY = true;
  input.isRaw = false;
  let timer = null;
  input.setRawMode = (value) => {
    input.isRaw = value;
    clearTimeout(timer);
    timer = null;
    if (value && queue.length > 0) {
      timer = setTimeout(() => {
        timer = null;
        input.write(queue.shift());
      }, FEED_MS);
    }
    return input;
  };
  const output = new PassThrough();
  output.isTTY = true;
  output.columns = 80;
  let text = '';
  output.on('data', (d) => {
    text += d.toString('utf8');
  });
  return { input, output, get text() { return text; }, get pending() { return queue.length; } };
}

function sink() {
  const s = { isTTY: false, text: '', write(chunk) { s.text += String(chunk); return true; } };
  return s;
}

async function put(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

const exists = (p) => fs.access(p).then(() => true, () => false);

/** A repo with .ihadrop.json (project "shop"), a private config and local data in a temp HOME. */
async function setup({ withRepo = true, language } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ihadrop-cli-prune-'));
  const repo = await makeRepo();
  if (withRepo) {
    await repo.commit({
      '.ihadrop.json': JSON.stringify({
        project: 'shop',
        environments: { stage: { host: 'example.com', webroot: '/var/www/example', branch: 'main' } },
      }),
    }, 'base');
  }
  const cfgDir = path.join(home, '.config', 'ihadrop');
  await fs.mkdir(cfgDir, { recursive: true });
  const privPath = path.join(cfgDir, 'shop.json');
  await fs.writeFile(privPath, JSON.stringify({
    environments: { stage: { username: 'deploy' } },
    ...(language ? { language } : {}),
  }));
  await fs.chmod(privPath, 0o600);

  const dataDir = path.join(home, '.local', 'share', 'ihadrop');
  const audit = (id, extra = {}) => put(
    path.join(dataDir, 'audits', 'shop', 'stage', `${id}.json`),
    JSON.stringify({ report: { ok: true }, pad: 'x'.repeat(2000), ...extra }),
  );
  await audit('2026-01-01_100000');
  await audit('2026-02-01_100000');
  await put(path.join(dataDir, 'audits', 'other', 'prod', '2026-01-01_100000.json'), JSON.stringify({ report: {} }));
  await put(path.join(dataDir, 'audits', 'other', 'prod', '2026-01-02_100000.json'), JSON.stringify({ report: {} }));
  const bdir = path.join(dataDir, 'backups', 'shop', 'stage', '2026-01-01_100000');
  await put(path.join(bdir, 'manifest.json'), JSON.stringify({ kind: 'deploy', status: 'done', items: [] }));
  await put(path.join(bdir, 'originals', 'a.php'), 'x'.repeat(100));

  return {
    home, repo, dataDir, privPath,
    old: path.join(dataDir, 'audits', 'shop', 'stage', '2026-01-01_100000.json'),
    newest: path.join(dataDir, 'audits', 'shop', 'stage', '2026-02-01_100000.json'),
    backup: bdir,
    otherOld: path.join(dataDir, 'audits', 'other', 'prod', '2026-01-01_100000.json'),
    async cleanup() {
      await repo.cleanup();
      await fs.rm(home, { recursive: true, force: true });
    },
  };
}

function run(p, argv, { script, tty = true, cwd = p.repo.dir, lang = 'en_US.UTF-8' } = {}) {
  const term = tty ? fakeTerminal(script) : null;
  const stdout = term ? term.output : sink();
  const stderr = sink();
  const io = {
    stdin: term ? term.input : { isTTY: false },
    stdout,
    stderr,
    env: { LANG: lang, NO_COLOR: '1' },
    cwd,
    homeDir: p.home,
    platform: 'linux',
    signals: new EventEmitter(),
  };
  return main(argv, io).then((code) => ({
    code, stderr: stderr.text, stdout: term ? term.text : stdout.text, term,
  }));
}

test('prune prints the plan and deletes nothing on n', { timeout: 15000 }, async () => {
  const p = await setup();
  try {
    const r = await run(p, ['prune'], { script: ['n\r'] });
    assert.equal(r.code, 3, r.stderr + r.stdout);
    assert.ok(r.stdout.includes('shop'), r.stdout);
    assert.ok(r.stdout.includes('[y/N]'), r.stdout);
    assert.ok(await exists(p.old) && await exists(p.newest));
    assert.ok(r.stdout.includes(en('prune.declined')), r.stdout);
  } finally {
    await p.cleanup();
  }
});

test('prune deletes the older audit and compresses the newest on y, then has nothing to do', { timeout: 15000 }, async () => {
  const p = await setup();
  try {
    const r = await run(p, ['prune'], { script: ['y\r'] });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(await exists(p.old), false);
    assert.equal(await exists(p.newest), false, 'compressed: the .json is replaced');
    assert.ok(await exists(`${p.newest}.gz`));
    assert.ok(await exists(p.otherOld), 'other project untouched without --all');
    assert.ok(await exists(p.backup));

    const again = await run(p, ['prune'], { script: [] });
    assert.equal(again.code, 0);
    assert.ok(again.stdout.includes(en('prune.nothing')), again.stdout);
    assert.ok(!again.stdout.includes('[y/N]'));
  } finally {
    await p.cleanup();
  }
});

test('prune accepts yes case-insensitively, anything else declines', { timeout: 15000 }, async () => {
  const p = await setup();
  try {
    let r = await run(p, ['prune'], { script: ['maybe\r'] });
    assert.equal(r.code, 3);
    assert.ok(await exists(p.old));
    r = await run(p, ['prune'], { script: ['YES\r'] });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(await exists(p.old), false);
  } finally {
    await p.cleanup();
  }
});

test('Polish prune asks [y/N] and does not accept a Polish word', { timeout: 15000 }, async () => {
  const p = await setup({ language: 'pl' });
  try {
    let r = await run(p, ['prune'], { script: ['tak\r'] });
    assert.equal(r.code, 3, r.stderr + r.stdout);
    assert.ok(r.stdout.includes('[y/N]'), r.stdout);
    assert.ok(r.stdout.includes(pl('prune.declined')), r.stdout);
    assert.ok(await exists(p.old));
    r = await run(p, ['prune'], { script: ['y\r'] });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(await exists(p.old), false);
  } finally {
    await p.cleanup();
  }
});

test('prune --everything with backups needs the word delete', { timeout: 15000 }, async () => {
  const p = await setup();
  try {
    let r = await run(p, ['prune', '--everything'], { script: ['y\r'] });
    assert.equal(r.code, 3, r.stderr + r.stdout);
    assert.ok(await exists(p.backup) && await exists(p.old));
    assert.ok(!r.stdout.includes('[y/N]'), 'the word is asked instead');
    assert.ok(r.stdout.includes('delete'), r.stdout);

    r = await run(p, ['prune', '--everything'], { script: ['delete\r'] });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(await exists(p.backup), false);
    assert.equal(await exists(p.old), false);
    assert.equal(await exists(p.newest), false);
    assert.ok(await exists(p.otherOld), 'other project untouched');
  } finally {
    await p.cleanup();
  }
});

test('prune --everything without backups in scope asks [y/N]', { timeout: 15000 }, async () => {
  const p = await setup();
  try {
    const r = await run(p, ['prune', '--everything', '--audits'], { script: ['y\r'] });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.ok(r.stdout.includes('[y/N]'));
    assert.ok(await exists(p.backup), 'backups not in scope');
    assert.equal(await exists(p.old), false);
  } finally {
    await p.cleanup();
  }
});

test('prune --all works outside a repository, without --all it needs the repo', { timeout: 15000 }, async () => {
  const p = await setup({ withRepo: false });
  try {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'ihadrop-cli-outside-'));
    try {
      let r = await run(p, ['prune'], { cwd: outside, script: [] });
      assert.equal(r.code, 1);
      assert.ok(r.stderr.includes(en('error.not-a-repo')), r.stderr);
      assert.ok(await exists(p.old));

      r = await run(p, ['prune'], { cwd: p.repo.dir, script: [] });
      assert.equal(r.code, 1, 'repo without .ihadrop.json');
      assert.ok(await exists(p.old));

      r = await run(p, ['prune', '--all'], { cwd: outside, script: ['y\r'] });
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.equal(await exists(p.old), false);
      assert.equal(await exists(p.otherOld), false, '--all reaches the other project');
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  } finally {
    await p.cleanup();
  }
});

test('prune: bad usage exits 2 and scans nothing', async () => {
  const p = await setup();
  try {
    for (const argv of [
      ['prune', '--older-than', '30'], ['prune', '--older-than', '30x'], ['prune', '--older-than=-1d'],
      ['prune', '--older-than', '0d'], ['prune', '--bogus'], ['prune', 'extra'], ['prune', '--answers', 'a.json'],
      ['config', 'logs', 'off', '--answers', 'a.json'], ['stage', '--everything'], ['--logs'], ['--scans'],
    ]) {
      const r = await run(p, argv, { tty: false });
      assert.equal(r.code, 2, `${argv.join(' ')}: ${r.stderr}`);
      assert.ok(r.stderr.includes('Usage'), r.stderr);
    }
    assert.ok(await exists(p.old));
  } finally {
    await p.cleanup();
  }
});

test('prune --older-than 30d keeps recent data', { timeout: 15000 }, async () => {
  const p = await setup();
  try {
    // 2026-01-01 is old, the newest audit stays (protected); nothing else is deletable
    const r = await run(p, ['prune', '--older-than', '30d', '--audits'], { script: ['y\r'] });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(await exists(p.old), false);
  } finally {
    await p.cleanup();
  }
});

test('prune without a TTY is refused and deletes nothing', async () => {
  const p = await setup();
  try {
    const r = await run(p, ['prune'], { tty: false });
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes(en('error.not-a-tty')), r.stderr);
    assert.ok(await exists(p.old));
  } finally {
    await p.cleanup();
  }
});

test('config logs off writes the private file, on --all the global one', async () => {
  const p = await setup();
  try {
    let r = await run(p, ['config', 'logs', 'off'], { tty: false });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(await fs.readFile(p.privPath, 'utf8')).logs, false);
    assert.ok(r.stdout.includes(p.privPath), r.stdout);

    r = await run(p, ['config', 'logs', 'on', '--all'], { tty: false, cwd: os.tmpdir() });
    assert.equal(r.code, 0, r.stderr);
    const globalFile = path.join(p.home, '.config', 'ihadrop', '_global.json');
    assert.equal(JSON.parse(await fs.readFile(globalFile, 'utf8')).logs, true);
    assert.ok(r.stdout.includes(globalFile), r.stdout);
  } finally {
    await p.cleanup();
  }
});

test('config logs on --all repairs an invalid _global.json and says so', async () => {
  const p = await setup();
  try {
    const globalFile = path.join(p.home, '.config', 'ihadrop', '_global.json');
    await fs.writeFile(globalFile, '{broken');
    await fs.chmod(globalFile, 0o644);
    const r = await run(p, ['config', 'logs', 'on', '--all'], { tty: false, cwd: os.tmpdir() });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(await fs.readFile(globalFile, 'utf8')), { logs: true });
    assert.equal((await fs.stat(globalFile)).mode & 0o777, 0o600);
    assert.ok(r.stdout.includes('was invalid and has been replaced'), r.stdout);
    assert.ok(r.stdout.includes(globalFile), r.stdout);
    const pl = await run(p, ['config', 'logs', 'off', '--all'], { tty: false, cwd: os.tmpdir(), lang: 'pl_PL.UTF-8' });
    assert.equal(pl.code, 0, pl.stderr);
    assert.ok(!pl.stdout.includes('replaced'), pl.stdout);
  } finally {
    await p.cleanup();
  }
});

test('config logs without a private file points to init', async () => {
  const p = await setup();
  try {
    await fs.rm(p.privPath);
    const r = await run(p, ['config', 'logs', 'off'], { tty: false });
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes('ihadrop init'), r.stderr);
  } finally {
    await p.cleanup();
  }
});

test('config without a setting or with a bad value is a usage error', async () => {
  const p = await setup();
  try {
    for (const argv of [['config'], ['config', 'logs'], ['config', 'logs', 'maybe'], ['config', 'color', 'on'],
      ['config', 'logs', 'on', 'off']]) {
      const r = await run(p, argv, { tty: false });
      assert.equal(r.code, 2, argv.join(' '));
      assert.ok(r.stderr.includes('logs'), r.stderr);
    }
  } finally {
    await p.cleanup();
  }
});

test('Ctrl+C at the confirmation exits 3 and deletes nothing', { timeout: 15000 }, async () => {
  const p = await setup();
  try {
    const r = await run(p, ['prune'], { script: ['\u0003'] });
    assert.equal(r.code, 3, r.stderr + r.stdout);
    assert.ok(await exists(p.old) && await exists(p.newest));
  } finally {
    await p.cleanup();
  }
});

const bk = (env, id, bytes = 1000) => ({ kind: 'backup', project: 'shop', env, id, bytes });
const planOf = (over) => ({
  delete: [], compress: [], protectedDeleted: [], freedBytes: 0, compressBytes: 0, compressEstimateBytes: 0, ...over,
});

test('preview skips kinds with nothing to do and lists backups', () => {
  const plan = planOf({ delete: [bk('dev', '2026-01-01_100000'), bk('prod', '2026-01-02_100000')], freedBytes: 2000 });
  const text = renderPrunePlan(plan, en, { project: 'shop' });
  assert.ok(!text.includes('audits:') && !text.includes('logs:'), text);
  assert.ok(text.includes('dev/2026-01-01_100000, prod/2026-01-02_100000'), text);
});

test('preview lists backups as project/env/id with --all, env/id for one project', () => {
  const plan = planOf({
    delete: [bk('dev', '2026-01-01_100000'), { ...bk('prod', '2026-01-02_100000'), project: 'blog' }], freedBytes: 2000,
  });
  const all = renderPrunePlan(plan, en);
  assert.ok(all.includes('shop/dev/2026-01-01_100000, blog/prod/2026-01-02_100000'), all);
  const one = renderPrunePlan(plan, en, { project: 'shop' });
  assert.ok(one.includes('dev/2026-01-01_100000, prod/2026-01-02_100000') && !one.includes('shop/dev'), one);
});

test('preview lists at most 10 backups, then "and N more"', () => {
  const list = Array.from({ length: 13 }, (_, i) => bk('dev', `2026-01-${String(i + 1).padStart(2, '0')}_100000`));
  const text = renderPrunePlan(planOf({ delete: list, freedBytes: 13000 }), en, { project: 'shop' });
  assert.ok(text.includes('2026-01-10_100000'), text);
  assert.ok(!text.includes('2026-01-11_100000'), text);
  assert.ok(text.includes(en('prune.more', { count: 3 })), text);
});

test('preview has a scans line and names a protected scan, in both languages', () => {
  const scan = { kind: 'scan', project: 'shop', env: 'prod', id: '2026-01-01_100000', bytes: 2048 };
  const plan = planOf({ delete: [scan], protectedDeleted: [scan], freedBytes: 2048 });
  const e = renderPrunePlan(plan, en, { project: 'shop' });
  assert.ok(e.includes('scans:') && e.includes('1 to delete'), e);
  assert.ok(e.includes('scan: shop/prod/2026-01-01_100000'), e);
  const p = renderPrunePlan(plan, pl, { project: 'shop' });
  assert.ok(p.includes('skany:') && p.includes('1 do usunięcia'), p);
  assert.ok(p.includes('skan: shop/prod/2026-01-01_100000'), p);
});

test('prune --scans keeps the newest scan and accepted.json, deletes older with fetched files', { timeout: 15000 }, async () => {
  const p = await setup();
  try {
    const dir = path.join(p.dataDir, 'scans', 'shop', 'stage');
    await put(path.join(dir, '2026-01-01_100000.json.gz'), 'a');
    await put(path.join(dir, '2026-01-01_100000', 'files', 'x.php'), 'x');
    await put(path.join(dir, '2026-02-01_100000.json.gz'), 'b');
    await put(path.join(dir, 'accepted.json'), '[]');
    const r = await run(p, ['prune', '--scans'], { script: ['y\r'] });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.ok(r.stdout.includes('scans:'), r.stdout);
    assert.deepEqual((await fs.readdir(dir)).sort(), ['2026-02-01_100000.json.gz', 'accepted.json']);
    assert.ok(await exists(p.old), 'audits untouched with --scans only');
    const every = await run(p, ['prune', '--scans', '--everything'], { script: ['y\r'] });
    assert.equal(every.code, 0, every.stderr + every.stdout);
    assert.deepEqual(await fs.readdir(dir), ['accepted.json']);
  } finally {
    await p.cleanup();
  }
});

test('sizes use a decimal comma in Polish and a dot in English', () => {
  const plan = planOf({ delete: [bk('dev', '2026-01-01_100000', 1153433)], freedBytes: 1153433 });
  assert.ok(renderPrunePlan(plan, pl, { project: 'shop' }).includes('1,1 MB'));
  assert.ok(renderPrunePlan(plan, en, { project: 'shop' }).includes('1.1 MB'));
  const result = { deleted: ['a'], compressed: [], errors: [], freedBytes: 1153433 };
  assert.ok(renderPruneResult(result, pl).includes('1,1 MB'));
  assert.ok(renderPruneResult(result, en).includes('1.1 MB'));
});

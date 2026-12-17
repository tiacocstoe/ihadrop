import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { main } from '../../src/cli/main.js';
import { renderScan, renderScans } from '../../src/cli/render-scan.js';
import { createT } from '../../src/i18n/index.js';
import { gitBlobId } from '../../src/hash.js';
import { saveScan, writeAccepted } from '../../src/engine/scan-store.js';
import { makeRepo } from '../helpers/repo.js';
import { createMemoryTransport } from '../helpers/memory-transport.js';

const WEBROOT = '/var/www/example';
const en = createT('en');
const pl = createT('pl');
const ESC = '\u001b';
const H = (s) => gitBlobId(Buffer.from(s), 'sha1');
const FEED_MS = 120;
const target = { username: 'deploy', host: 'example.com', port: 22, webroot: WEBROOT, env: 'stage' };
const NOW = new Date();
const RECENT = new Date(NOW.getTime() - 86400000);

// --- renderScan ---

function finding(p, categories, extra = {}) {
  return {
    path: p, categories, patterns: [], size: 1200, mtime: RECENT, hash: H(p), link: false, weight: 50, ...extra,
  };
}

function counts(over = {}) {
  return {
    files: 100, contentChecked: 40, notReadSize: 0, notReadSizePaths: [], notRead: [], patternError: [], links: [], accepted: 0, acceptedMissing: [], ...over,
  };
}

function scanResult(findings = [], over = {}) {
  return {
    status: 'done',
    mode: 'fast',
    scanId: '2026-11-18_120000',
    report: { findings, recent: [], counts: counts() },
    cleanup: 'ok',
    scriptPath: '/var/www/ihadrop-audit.php',
    target,
    ref: { branch: 'main', oid: 'a'.repeat(40) },
    ...over,
  };
}

const OPTS = { sinceDays: 14, scanDir: '/home/example/.local/share/ihadrop/scans/shop/stage' };

test('renderScan with findings: categories, patterns name:line, size, the --fetch hint and the limits', () => {
  const out = renderScan(scanResult([
    finding('img/x.php', ['executable-in-data-dir', 'suspicious-pattern'], { patterns: [{ name: 'eval-decode', line: 3 }], weight: 100 }),
    finding(`modules/a/${ESC}]0;evil.php`, ['php-outside-git'], { weight: 30 }),
  ]), en, OPTS);
  assert.ok(out.includes(en('scan.done')), out);
  assert.ok(out.includes('img/x.php'), out);
  assert.ok(out.includes(en('scan.category.executable-in-data-dir')), out);
  assert.ok(out.includes('eval-decode:3'), out);
  assert.ok(out.includes('1.2 KB') || out.includes('1.2 kB'), out);
  assert.ok(!out.includes(ESC), 'no raw ESC from the server');
  assert.ok(out.includes('ihadrop scan stage --fetch'), out);
  assert.ok(out.includes('ihadrop scan stage --accept'), out);
  assert.ok(out.includes('findings.json'), out);
  assert.ok(out.includes(en('scan.limits.header')), out);
  assert.ok(out.includes(en('scan.limits.images')), out);
  assert.ok(out.includes(en('scan.saved', { env: 'stage', id: '2026-11-18_120000' })), out);
  // worst first
  assert.ok(out.indexOf('img/x.php') < out.indexOf('evil.php'), out);
});

test('renderScan without findings: no hint, the limits section still there (en and pl)', () => {
  for (const t of [en, pl]) {
    const out = renderScan(scanResult([]), t, OPTS);
    assert.ok(out.includes(t('scan.findings.none')), out);
    assert.ok(!out.includes('--fetch'), out);
    assert.ok(!out.includes('--accept'), out);
    for (const k of ['header', 'database', 'outside', 'git', 'images', 'multiline', 'text', 'files-match', 'special-files', 'noise']) {
      assert.ok(out.includes(t(`scan.limits.${k}`)), `${k}: ${out}`);
    }
    assert.ok(!out.includes(t('scan.limits.short-tag')), 'fast mode: images are not read at all');
    assert.ok(!out.includes(t('scan.limits.fetch-window')), 'no fetch, no download window');
    const deep = renderScan(scanResult([], { mode: 'deep' }), t, { ...OPTS, fetchRequested: true });
    for (const k of ['header', 'database', 'outside', 'git', 'short-tag', 'multiline', 'text', 'files-match', 'special-files', 'noise', 'fetch-window']) {
      assert.ok(deep.includes(t(`scan.limits.${k}`)), `deep ${k}: ${deep}`);
    }
    assert.ok(!deep.includes(t('scan.limits.images')), 'deep mode reads images');
  }
});

test('renderScan folds a directory of at least 5 single-category findings, never one with patterns', () => {
  const many = Array.from({ length: 6 }, (_, i) => finding(`modules/evil/f${i}.php`, ['php-outside-git'], { weight: 30 }));
  const out = renderScan(scanResult([...many, finding('override/a.php', ['php-outside-git'], { weight: 30 })]), en, OPTS);
  assert.ok(out.includes(en('audit.group', { dir: 'modules', count: 6 })), out);
  assert.ok(!out.includes('f3.php'), out);
  assert.ok(out.includes('override/a.php'), out);

  const withPattern = many.map((f, i) => (i === 0 ? { ...f, categories: ['php-outside-git', 'suspicious-pattern'], patterns: [{ name: 'long-line', line: 1 }] } : f));
  const out2 = renderScan(scanResult(withPattern), en, OPTS);
  assert.ok(out2.includes('modules/evil/f0.php'), out2);
});

test('renderScan: a long-line hit alone does not stop folding, the folded line counts it', () => {
  const many = Array.from({ length: 6 }, (_, i) => finding(`var/old/f${i}.php`, ['executable-in-data-dir'], { weight: 100 }));
  const weak = many.map((f, i) => (i < 2 ? { ...f, categories: ['executable-in-data-dir', 'suspicious-pattern'], patterns: [{ name: 'long-line', line: 9 }] } : f));
  const out = renderScan(scanResult(weak), en, OPTS);
  assert.ok(out.includes(en('scan.group-weak', { dir: 'var', count: 6, weak: 2 })), out);
  assert.ok(!out.includes('f0.php'), out);

  const strong = weak.map((f, i) => (i === 0 ? { ...f, patterns: [{ name: 'long-line', line: 9 }, { name: 'eval-decode', line: 3 }] } : f));
  const out2 = renderScan(scanResult(strong), en, OPTS);
  assert.ok(out2.includes('var/old/f0.php'), out2);

  const onlyPattern = Array.from({ length: 6 }, (_, i) => finding(`modules/m/f${i}.php`, ['suspicious-pattern'], { patterns: [{ name: 'long-line', line: 1 }] }));
  const out3 = renderScan(scanResult(onlyPattern), en, OPTS);
  assert.ok(out3.includes('modules/m/f3.php'), out3);
});

test('renderScan: recent by day, accepted counts and missing accepted files', () => {
  const r = scanResult([], {
    report: {
      findings: [],
      recent: [finding('js/new.js', ['recent'])],
      counts: counts({ accepted: 3, acceptedMissing: ['gone.php'], notReadSize: 2, notRead: ['locked.php'] }),
    },
  });
  const out = renderScan(r, en, OPTS);
  assert.ok(out.includes(en('scan.recent.header', { days: 14, count: 1 })), out);
  assert.ok(out.includes('js/new.js'), out);
  assert.ok(out.includes(en('scan.accepted', { count: 3 })), out);
  assert.ok(out.includes(en('scan.accepted-missing', { count: 1 })), out);
  assert.ok(out.includes('gone.php'), out);
  assert.ok(out.includes('locked.php'), out);
});

test('renderScan lists the text files over 1 MB, folded by directory when there are many', () => {
  const big = ['big/a.txt', 'cache/x.json', 'logs/1.txt', 'logs/2.txt', 'logs/3.txt', 'logs/4.txt', 'logs/5.txt'];
  const out = renderScan(scanResult([], { report: { findings: [], recent: [], counts: counts({ notReadSize: 7, notReadSizePaths: big }) } }), en, OPTS);
  assert.ok(out.includes(en('scan.not-read-size', { count: 7 })), out);
  assert.ok(out.includes('  big/a.txt'), out);
  assert.ok(out.includes('  cache/x.json'), out);
  assert.ok(out.includes(en('audit.group', { dir: 'logs', count: 5 })), out);
  assert.ok(!out.includes('logs/1.txt'), out);

  const old = renderScan(scanResult([], { report: { findings: [], recent: [], counts: counts({ notReadSize: 2, notReadSizePaths: undefined }) } }), en, OPTS);
  assert.ok(old.includes(en('scan.not-read-size', { count: 2 })), old);
});

test('renderScan after a fetch: the folder, findings.json and the --accept example; interrupted says incomplete', () => {
  const dir = `${OPTS.scanDir}/2026-11-18_120000`;
  const r = scanResult([finding('a.php', ['php-outside-git'])], { fetched: { dir, files: 1, skipped: [{ path: 'big.php', reason: 'too-large' }] } });
  const out = renderScan(r, en, { ...OPTS, fetchRequested: true });
  assert.ok(out.includes(en('scan.fetched', { count: 1, dir: path.join(dir, 'files') })), out);
  assert.ok(out.includes(path.join(dir, 'findings.json')), out);
  assert.ok(out.includes('ihadrop scan stage --accept'), out);
  assert.ok(!out.includes('ihadrop scan stage --fetch'), out);
  assert.ok(out.includes('big.php'), out);
  assert.ok(out.includes(en('scan.limits.fetch-window')), out);

  const cut = renderScan({ ...r, reason: 'signal', fetched: { ...r.fetched, interrupted: true } }, en, { ...OPTS, fetchRequested: true });
  assert.ok(cut.includes(en('scan.fetched.interrupted', { count: 1, dir: path.join(dir, 'files') })), cut);
});

test('renderScan part body / tail split the report for the fetch question', () => {
  const r = scanResult([finding('a.php', ['php-outside-git'])]);
  const body = renderScan(r, en, { ...OPTS, part: 'body' });
  assert.ok(body.includes('a.php') && body.includes(en('scan.limits.header')), body);
  assert.ok(!body.includes(en('scan.saved', { env: 'stage', id: r.scanId })), body);
  const tail = renderScan({ ...r, fetched: { dir: '/x', files: 1, skipped: [] } }, en, { ...OPTS, part: 'tail', fetchRequested: true });
  assert.ok(!tail.includes(en('scan.limits.header')), tail);
  assert.ok(!tail.includes(en('scan.category.php-outside-git')), tail);
  assert.ok(tail.includes(en('scan.saved', { env: 'stage', id: r.scanId })), tail);
});

test('renderScans lists saved scans with their findings count', () => {
  assert.ok(renderScans([], en, { project: 'shop' }).includes(en('scan.list.empty', { project: 'shop' })));
  const out = renderScans([{ env: 'stage', id: '2026-11-18_120000', findings: 2, mode: 'deep' }], en, { project: 'shop' });
  assert.ok(out.includes('stage/2026-11-18_120000'), out);
  assert.ok(out.includes(en('scan.list.findings', { count: 2 })), out);
});

test('reserved names in the messages include scan (en and pl)', () => {
  for (const t of [en, pl]) {
    assert.ok(t('error.env-name-reserved', { path: 'p', name: 'x' }).includes('scan'));
    assert.ok(t('error.wizard-env-reserved', { name: 'x' }).includes('scan'));
  }
});

test('--help lists scan and audit --scan (en and pl)', async () => {
  for (const t of [en, pl]) {
    assert.ok(t('cli.usage').includes('ihadrop scan'));
    assert.ok(t('cli.usage').includes('--scan'));
    assert.ok(t('cli.usage').includes('--accept'));
    assert.ok(t('cli.usage').includes('"--"'));
  }
});

// --- main ---

function sink(isTTY = false) {
  const s = { isTTY, text: '', write(chunk) { s.text += String(chunk); return true; } };
  return s;
}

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
  return { input, output, get text() { return text; } };
}

/** NUL-separated script output: manifest records (unless scanOnly) then S records. */
function scriptOutput({ files, records, scanOnly }) {
  const parts = [];
  let n = 0;
  if (!scanOnly) {
    for (const [rel, content] of Object.entries(files)) {
      const buf = Buffer.from(content);
      parts.push('F', rel, gitBlobId(buf, 'sha1'), gitBlobId(buf, 'sha1'), String(buf.length));
      n += 1;
    }
  }
  for (const r of records) {
    parts.push('S', r.path, String(r.size), String(r.mtime), r.hash ?? '-', r.flags ?? '');
    n += 1;
  }
  parts.push('END', String(n));
  return Buffer.from(`${parts.join('\0')}\0`);
}

const MTIME = Math.floor(RECENT.getTime() / 1000);
const SHELL = '<?php eval(x);\n';
const FINDING_RECORDS = [
  { path: 'a.txt', size: 3, mtime: MTIME },
  { path: 'shell.php', size: SHELL.length, mtime: MTIME, hash: H(SHELL), flags: 'eval-decode@1' },
];
const CLEAN_RECORDS = [{ path: 'a.txt', size: 3, mtime: MTIME }];

async function setupProject({ records = FINDING_RECORDS } = {}) {
  const repo = await makeRepo();
  const home = await mkdtemp(path.join(tmpdir(), 'ihadrop-cli-scan-'));
  const projectCfg = { project: 'shop', environments: { stage: { host: '127.0.0.1', webroot: WEBROOT, branch: 'main' } } };
  await repo.commit({ '.ihadrop.json': JSON.stringify(projectCfg, null, 2), 'a.txt': 'a1\n' }, 'base');
  await repo.push('main');
  const cfgDir = path.join(home, '.config', 'ihadrop');
  await mkdir(cfgDir, { recursive: true });
  const privPath = path.join(cfgDir, 'shop.json');
  await writeFile(privPath, JSON.stringify({ environments: { stage: { username: 'deploy' } } }));
  await chmod(privPath, 0o600);

  const state = { records };
  const transport = createMemoryTransport({
    files: { [`${WEBROOT}/a.txt`]: 'a1\n', [`${WEBROOT}/shell.php`]: SHELL },
    dirs: [WEBROOT],
    exec: async (argv) => {
      if (argv[0] === 'echo') return { code: 0, stdout: Buffer.from(`${argv[1]}\n`), stderr: Buffer.alloc(0) };
      const files = { 'a.txt': 'a1\n' };
      return {
        code: 0,
        stdout: scriptOutput({ files, records: argv.includes('--scan') ? state.records : [], scanOnly: argv.includes('--no-manifest') }),
        stderr: Buffer.alloc(0),
      };
    },
  });
  const spy = { calls: 0 };
  return {
    repo,
    home,
    transport,
    state,
    spy,
    connect: async () => {
      spy.calls += 1;
      return transport;
    },
    dataDir: path.join(home, '.local', 'share', 'ihadrop'),
    async answers(obj) {
      const file = path.join(home, 'answers.json');
      await writeFile(file, JSON.stringify(obj));
      return file;
    },
    async cleanup() {
      await repo.cleanup();
      await rm(home, { recursive: true, force: true });
    },
  };
}

function run(p, argv, { script, tty = false, lang = 'en_US.UTF-8' } = {}) {
  const term = tty ? fakeTerminal(script) : null;
  const stdout = term ? term.output : sink();
  const stderr = sink();
  const io = {
    stdin: term ? term.input : { isTTY: false },
    stdout,
    stderr,
    env: { LANG: lang, NO_COLOR: '1' },
    cwd: p.repo.dir,
    homeDir: p.home,
    platform: 'linux',
    connect: p.connect,
    signals: new EventEmitter(),
  };
  return main(argv, io).then((code) => ({ code, stderr: stderr.text, stdout: term ? term.text : stdout.text }));
}

const logEvents = async (dataDir) => {
  const dir = path.join(dataDir, 'logs', 'shop');
  const names = (await readdir(dir)).sort();
  return (await readFile(path.join(dir, names.at(-1)), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
};

const SCAN_ANSWERS = { scanMode: 'fast', auditScript: true };

test('scan <env> with findings exits 4 with the --fetch hint, saved, logged as kind scan', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers(SCAN_ANSWERS);
    const r = await run(p, ['scan', 'stage', '--answers', file]);
    assert.equal(r.code, 4, r.stderr + r.stdout);
    assert.ok(r.stdout.includes('shell.php'), r.stdout);
    assert.ok(r.stdout.includes('eval-decode:1'), r.stdout);
    assert.ok(r.stdout.includes('ihadrop scan stage --fetch'), r.stdout);
    assert.ok(r.stdout.includes(en('scan.limits.header')), r.stdout);
    assert.ok(r.stdout.includes(en('audit.cleanup.ok', { path: '/var/www/ihadrop-audit.php' })), r.stdout);
    assert.match(r.stdout, /\(audits .+, backups .+, logs .+, scans .+\)/);
    const events = await logEvents(p.dataDir);
    assert.equal(events[0].kind, 'scan');
    const end = events.at(-1);
    assert.equal(end.type, 'end');
    assert.equal(end.status, 'done');
    assert.equal(end.findings, 1);
    assert.equal(end.counts.files, 2);
    assert.ok(end.scanId);
    assert.ok(events.some((e) => e.question === 'scan-mode' && e.answer === 'fast'), JSON.stringify(events));

    const list = await run(p, ['scan']);
    assert.equal(list.code, 0, list.stderr);
    assert.ok(list.stdout.includes(`stage/${end.scanId}`), list.stdout);
    const logId = (await readdir(path.join(p.dataDir, 'logs', 'shop'))).sort()[0].slice(0, -'.jsonl'.length);
    const log = await run(p, ['log', logId]);
    assert.ok(log.stdout.includes(en('log.end.scan-done', { id: end.scanId, count: 1 })), log.stdout);
  } finally {
    await p.cleanup();
  }
});

test('scan <env> without findings exits 0 with no hint', async () => {
  const p = await setupProject({ records: CLEAN_RECORDS });
  try {
    const file = await p.answers(SCAN_ANSWERS);
    const r = await run(p, ['scan', 'stage', '--answers', file]);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.ok(r.stdout.includes(en('scan.findings.none')), r.stdout);
    assert.ok(!r.stdout.includes('--fetch'), r.stdout);
    assert.ok(r.stdout.includes(en('scan.limits.header')), r.stdout);
  } finally {
    await p.cleanup();
  }
});

test('scan <env>: no mode chosen exits 3, nothing uploaded', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers({ auditScript: true });
    const r = await run(p, ['scan', 'stage', '--answers', file]);
    assert.equal(r.code, 3, r.stderr + r.stdout);
    assert.ok(r.stdout.includes(en('scan.aborted.user')), r.stdout);
    assert.ok(!p.transport.ops.some((o) => o.startsWith('write')), p.transport.ops.join(','));
  } finally {
    await p.cleanup();
  }
});

test('scan usage errors exit 2', async () => {
  const p = await setupProject();
  try {
    for (const argv of [
      ['scan', 'stage', '--since', '30x'], ['scan', '--fetch'], ['scan', 'stage', '--accept'], ['scan', 'stage', 'x'],
      ['scan', 'stage', '--scan'], ['stage', '--fetch'], ['audit', 'stage', '--accept', 'x'], ['audit', '--scan'],
      ['scan', 'stage', '--accept', 'a', '--fetch'], ['scan', 'stage', '--accept', 'a', '--unaccept', 'b'], ['audit', 'stage', '--fetch'],
      ['scan', 'stage', '--fetch', 'a.php'], ['audit', 'stage', '--scan', '--fetch', 'a.php'],
      ['fetch'], ['fetch', 'stage'], ['fetch', 'stage', 'a.php', '--answers', 'x.json'], ['fetch', 'stage', 'a.php', '--fetch'],
      ['fetch', 'stage', 'a.php', '--since', '3d'],
    ]) {
      const r = await run(p, argv);
      assert.equal(r.code, 2, `${argv.join(' ')}: ${r.stderr}`);
      assert.equal(p.spy.calls, 0);
    }
  } finally {
    await p.cleanup();
  }
});

test('scan <env> --since 30d is accepted', async () => {
  const p = await setupProject({ records: CLEAN_RECORDS });
  try {
    const file = await p.answers(SCAN_ANSWERS);
    const r = await run(p, ['scan', 'stage', '--since', '30d', '--answers', file]);
    assert.equal(r.code, 0, r.stderr + r.stdout);
  } finally {
    await p.cleanup();
  }
});

test('scan <env> --fetch in a terminal: report shown once before the question, then downloaded with the next step', { timeout: 20000 }, async () => {
  const p = await setupProject();
  try {
    // mode Enter (fast), consent y, fetch y
    const r = await run(p, ['scan', 'stage', '--fetch'], { tty: true, script: ['\r', 'y\r', 'y\r'] });
    assert.equal(r.code, 4, r.stderr + r.stdout);
    const header = en('scan.limits.header');
    assert.equal(r.stdout.split(header).length - 1, 1, r.stdout);
    assert.ok(r.stdout.indexOf(header) < r.stdout.indexOf('[y/N]'), r.stdout);
    assert.ok(r.stdout.includes('findings.json'), r.stdout);
    assert.ok(r.stdout.includes('ihadrop scan stage --accept'), r.stdout);
    assert.ok(!r.stdout.includes('ihadrop scan stage --fetch'), r.stdout);
    const scanDir = path.join(p.dataDir, 'scans', 'shop', 'stage');
    const [id] = (await readdir(scanDir)).filter((n) => !n.includes('.'));
    assert.equal(await readFile(path.join(scanDir, id, 'files', 'shell.php'), 'utf8'), SHELL);
    const events = await logEvents(p.dataDir);
    assert.ok(events.some((e) => e.question === 'fetch' && e.answer === true), JSON.stringify(events));
    assert.equal(events.at(-1).fetched.files, 1);
  } finally {
    await p.cleanup();
  }
});

test('scan <env> --fetch with an answers file never downloads, the report is printed once', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers(SCAN_ANSWERS);
    const r = await run(p, ['scan', 'stage', '--fetch', '--answers', file]);
    assert.equal(r.code, 4, r.stderr + r.stdout);
    assert.equal(r.stdout.split(en('scan.limits.header')).length - 1, 1, r.stdout);
    assert.ok(r.stdout.includes(en('scan.fetch.declined')), r.stdout);
  } finally {
    await p.cleanup();
  }
});

// --- accept / unaccept ---

async function seedScan(p) {
  const findings = [
    finding('img/p/1/x.php', ['executable-in-data-dir'], { hash: H('x'), weight: 100 }),
    finding('img/p/2/y.php', ['executable-in-data-dir', 'suspicious-pattern'], { hash: H('y'), patterns: [{ name: 'eval-decode', line: 2 }], weight: 100 }),
    finding('img/p/3/z.jpg', ['suspicious-pattern'], { hash: null, patterns: [{ name: 'long-line', line: 1 }] }),
    finding('img/pa.php', ['executable-in-data-dir'], { hash: H('pa'), weight: 100 }),
    finding('mod.php', ['php-outside-git'], { hash: H('mod'), weight: 30 }),
  ];
  return saveScan({
    dataDir: p.dataDir, project: 'shop', env: 'stage', now: new Date(), data: { target, mode: 'fast', findings, recent: [], counts: counts() },
  });
}

test('fetch <env> <path>...: lists the paths, y downloads them into the last scan folder, logged as kind fetch', { timeout: 15000 }, async () => {
  const p = await setupProject();
  try {
    const { id } = await seedScan(p);
    const r = await run(p, ['fetch', 'stage', 'mod.php', './a.txt', 'gone.php'], { tty: true, script: ['y\r'] });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.ok(r.stdout.includes(en('prompt.fetch-paths.header', { id })), r.stdout);
    assert.ok(r.stdout.includes(`mod.php - ${en('scan.category.php-outside-git')}`), r.stdout);
    assert.ok(r.stdout.includes(`a.txt - ${en('prompt.fetch-paths.not-finding')}`), r.stdout);
    assert.ok(r.stdout.includes(`gone.php - ${en('scan.skip.gone')}`), r.stdout);
    assert.ok(r.stdout.includes('fetched.jsonl'), r.stdout);
    const dir = path.join(p.dataDir, 'scans', 'shop', 'stage', id);
    assert.equal(await readFile(path.join(dir, 'files', 'a.txt'), 'utf8'), 'a1\n');
    assert.equal(p.spy.calls, 1);
    const events = await logEvents(p.dataDir);
    assert.equal(events[0].kind, 'fetch');
    assert.deepEqual(events[0].paths, ['mod.php', './a.txt', 'gone.php']);
    assert.ok(events.some((e) => e.question === 'fetch-paths' && e.answer === true), JSON.stringify(events));
    assert.equal(events.at(-1).fetched.files, 1);
    const logId = (await readdir(path.join(p.dataDir, 'logs', 'shop'))).sort().at(-1).replace(/\.jsonl$/, '');
    const shown = await run(p, ['log', logId]);
    assert.ok(shown.stdout.includes(en('log.fetch-path', { path: './a.txt' })), shown.stdout);
    assert.ok(shown.stdout.includes(en('log.kind.fetch')), shown.stdout);
    assert.ok(shown.stdout.includes('gone.php - gone'), shown.stdout);
  } finally {
    await p.cleanup();
  }
});

test('fetch <env> <path>: n connects to nothing (exit 3); without a saved scan it is an error; "stage fetch" hints the order', { timeout: 15000 }, async () => {
  const p = await setupProject();
  try {
    let r = await run(p, ['fetch', 'stage', 'a.txt'], { tty: true, script: [] });
    assert.equal(r.code, 1, r.stderr + r.stdout);
    assert.ok(r.stderr.includes('ihadrop scan stage'), r.stderr);
    await seedScan(p);
    r = await run(p, ['fetch', 'stage', 'a.txt'], { tty: true, script: ['n\r'] });
    assert.equal(r.code, 3, r.stderr + r.stdout);
    assert.ok(r.stdout.includes(en('fetch-paths.aborted.user')), r.stdout);
    assert.equal(p.spy.calls, 0);
    // `ihadrop stage fetch x` (command after the env) is read as a deploy range and gets the order hint
    r = await run(p, ['stage', 'fetch'], { tty: true, script: [] });
    assert.ok(r.stderr.includes('ihadrop fetch stage'), r.stderr);
  } finally {
    await p.cleanup();
  }
});

const readAcceptedFile = async (p) => JSON.parse(await readFile(path.join(p.dataDir, 'scans', 'shop', 'stage', 'accepted.json'), 'utf8'));
const acceptedExists = (p) => readAcceptedFile(p).then(() => true, () => false);

test('scan <env> --accept img/p previews, y writes only the findings under it, no-hash ones are named', { timeout: 15000 }, async () => {
  const p = await setupProject();
  try {
    await seedScan(p);
    const r = await run(p, ['scan', 'stage', '--accept', 'img/p'], { tty: true, script: ['y\r'] });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.ok(r.stdout.includes('img/p/2/y.php'), r.stdout);
    assert.ok(r.stdout.includes('eval-decode:2'), r.stdout);
    assert.ok(r.stdout.includes(en('scan.accept.no-hash', { count: 1 })), r.stdout);
    assert.ok(r.stdout.includes('img/p/3/z.jpg'), r.stdout);
    const list = await readAcceptedFile(p);
    assert.deepEqual(list.map((e) => e.path).sort(), ['img/p/1/x.php', 'img/p/2/y.php']);
    assert.equal(list[0].hash, H(list[0].path === 'img/p/1/x.php' ? 'x' : 'y'));
    assert.ok(typeof list[0].acceptedAt === 'string');
    assert.equal(p.spy.calls, 0, 'offline');
  } finally {
    await p.cleanup();
  }
});

test('scan <env> --accept: n writes nothing; no TTY is refused; no match is an error', { timeout: 15000 }, async () => {
  const p = await setupProject();
  try {
    await seedScan(p);
    let r = await run(p, ['scan', 'stage', '--accept', 'img/p'], { tty: true, script: ['n\r'] });
    assert.equal(r.code, 3, r.stderr + r.stdout);
    assert.equal(await acceptedExists(p), false);
    r = await run(p, ['scan', 'stage', '--accept', 'img/p']);
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes(en('error.not-a-tty')), r.stderr);
    assert.equal(await acceptedExists(p), false);
    r = await run(p, ['scan', 'stage', '--accept', 'nothing/here'], { tty: true, script: [] });
    assert.equal(r.code, 1, r.stdout);
    assert.ok(r.stderr.includes('nothing/here'), r.stderr);
  } finally {
    await p.cleanup();
  }
});

test('scan <env> --accept without a saved scan says so', { timeout: 15000 }, async () => {
  const p = await setupProject();
  try {
    const r = await run(p, ['scan', 'stage', '--accept', 'img'], { tty: true, script: [] });
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes(en('error.scan-none', { env: 'stage' })), r.stderr);
  } finally {
    await p.cleanup();
  }
});

test('scan <env> --unaccept removes matching entries after y, keeps the rest', { timeout: 15000 }, async () => {
  const p = await setupProject();
  try {
    const at = '2026-11-01T10:00:00.000Z';
    await writeAccepted({
      dataDir: p.dataDir, project: 'shop', env: 'stage', entries: [
        { path: 'img/a.php', hash: H('a'), acceptedAt: at }, { path: 'keep.php', hash: H('k'), acceptedAt: at, note: 'ours' },
      ],
    });
    let r = await run(p, ['scan', 'stage', '--unaccept', 'img/'], { tty: true, script: ['n\r'] });
    assert.equal(r.code, 3, r.stderr + r.stdout);
    assert.equal((await readAcceptedFile(p)).length, 2);
    r = await run(p, ['scan', 'stage', '--unaccept', 'img/'], { tty: true, script: ['yes\r'] });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.ok(r.stdout.includes('img/a.php'), r.stdout);
    assert.deepEqual(await readAcceptedFile(p), [{ path: 'keep.php', hash: H('k'), acceptedAt: at, note: 'ours' }]);
  } finally {
    await p.cleanup();
  }
});

// --- audit ---

test('plain audit ends with the last-scan hint: none yet, then today', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers(SCAN_ANSWERS);
    let r = await run(p, ['audit', 'stage', '--answers', file]);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.ok(r.stdout.includes(en('scan.last.none', { env: 'stage' })), r.stdout);
    await seedScan(p);
    r = await run(p, ['audit', 'stage', '--answers', file]);
    assert.ok(r.stdout.includes(en('scan.last.today', { env: 'stage' })), r.stdout);
  } finally {
    await p.cleanup();
  }
});

test('audit <env> --scan: one run, both reports, exit code is the worse of both (4)', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers(SCAN_ANSWERS);
    const r = await run(p, ['audit', 'stage', '--scan', '--answers', file]);
    assert.equal(r.code, 4, r.stderr + r.stdout);
    assert.ok(r.stdout.includes(en('audit.done')), r.stdout);
    assert.ok(r.stdout.includes(en('scan.section')), r.stdout);
    assert.ok(r.stdout.includes('eval-decode:1'), r.stdout);
    assert.ok(!r.stdout.includes(en('scan.last.none', { env: 'stage' })), r.stdout);
    const events = await logEvents(p.dataDir);
    assert.equal(events[0].kind, 'audit');
    assert.equal(events.at(-1).scan.findings, 1);
  } finally {
    await p.cleanup();
  }
});

test('audit <env> --scan without findings exits 0; aborted at the mode exits 3', async () => {
  const p = await setupProject({ records: CLEAN_RECORDS });
  try {
    let file = await p.answers(SCAN_ANSWERS);
    let r = await run(p, ['audit', 'stage', '--scan', '--answers', file]);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    file = await p.answers({ auditScript: true });
    r = await run(p, ['audit', 'stage', '--scan', '--answers', file]);
    assert.equal(r.code, 3, r.stderr + r.stdout);
  } finally {
    await p.cleanup();
  }
});

test('audit <env> --scan: an error in the scan part says the audit was saved', async () => {
  const p = await setupProject();
  try {
    const file = await p.answers(SCAN_ANSWERS);
    // the scans directory is a dangling link: the accepted list reads as missing, saving the scan fails after the
    // audit was saved (also for root, as in CI; a read-only directory would not stop root)
    const scanDir = path.join(p.dataDir, 'scans', 'shop', 'stage');
    await mkdir(path.dirname(scanDir), { recursive: true });
    await symlink(path.join(p.dataDir, 'missing', 'dir'), scanDir);
    const r = await run(p, ['audit', 'stage', '--scan', '--answers', file]);
    assert.equal(r.code, 1, r.stderr + r.stdout);
    const audits = await readdir(path.join(p.dataDir, 'audits', 'shop', 'stage'));
    const id = audits[0].replace(/\.json(\.gz)?$/, '');
    assert.ok(r.stderr.includes(en('scan.audit-saved', { env: 'stage', id })), r.stderr);
  } finally {
    await p.cleanup();
  }
});

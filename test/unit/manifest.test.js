import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, symlink, readFile, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitBlobId } from '../../src/hash.js';
import { AUDIT_SCRIPT_PATH, parseManifest } from '../../src/engine/manifest.js';
import { skipArgs } from '../../src/engine/audit.js';
import { compileExclude } from '../../src/paths.js';

let hasPhp = true;
try {
  execFileSync('php', ['-v'], { stdio: 'ignore' });
} catch {
  hasPhp = false;
}

function runScript(args) {
  const res = spawnSync('php', [AUDIT_SCRIPT_PATH, ...args], { maxBuffer: 64 * 1024 * 1024 });
  return { status: res.status, stdout: res.stdout };
}

async function tmp() {
  return mkdtemp(path.join(tmpdir(), 'ihadrop-manifest-'));
}

test('script: hashes equal git blob ids, raw and CRLF-normalized', { skip: !hasPhp }, async () => {
  const dir = await tmp();
  try {
    const files = {
      'a.txt': Buffer.from('x\n'),
      'crlf.txt': Buffer.from('a\r\nb\r\n'),
      'bin.dat': randomBytes(3 * 1024 * 1024),
      'sp ace ł.txt': Buffer.from('spaces\n'),
      'sub/deep.php': Buffer.from('<?php\n'),
      // CR at the end of the first 1 MiB chunk, LF at the start of the next
      'edge.txt': Buffer.concat([Buffer.alloc(1024 * 1024 - 1, 0x61), Buffer.from('\r\nrest\r\n')]),
    };
    await mkdir(path.join(dir, 'sub'));
    for (const [name, buf] of Object.entries(files)) await writeFile(path.join(dir, name), buf);

    const { status, stdout } = runScript([`--root=${dir}`, '--algo=sha1']);
    assert.equal(status, 0);
    const { files: recs, end } = parseManifest(stdout);
    assert.equal(end.count, recs.length);
    assert.equal(recs.length, Object.keys(files).length);
    for (const [name, buf] of Object.entries(files)) {
      const r = recs.find((x) => x.path === name);
      assert.ok(r, name);
      assert.equal(r.type, 'file');
      assert.equal(r.size, buf.length);
      assert.equal(r.raw, gitBlobId(buf, 'sha1'));
      const normBuf = Buffer.from(buf.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
      assert.equal(r.norm, gitBlobId(normBuf, 'sha1'), name);
    }
    const crlf = recs.find((x) => x.path === 'crlf.txt');
    assert.equal(crlf.norm, gitBlobId(Buffer.from('a\nb\n'), 'sha1'));
    assert.notEqual(crlf.raw, crlf.norm);
    const a = recs.find((x) => x.path === 'a.txt');
    assert.equal(a.norm, a.raw);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('script: sha256 repos get sha256 blob ids', { skip: !hasPhp }, async () => {
  const dir = await tmp();
  try {
    await writeFile(path.join(dir, 'a.txt'), 'x\r\n');
    const { status, stdout } = runScript([`--root=${dir}`, '--algo=sha256']);
    assert.equal(status, 0);
    const { files } = parseManifest(stdout);
    assert.equal(files[0].raw, gitBlobId(Buffer.from('x\r\n'), 'sha256'));
    assert.equal(files[0].norm, gitBlobId(Buffer.from('x\n'), 'sha256'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('script: symlinks are listed as L and never followed; .git and --skip dirs are not entered', { skip: !hasPhp }, async () => {
  const dir = await tmp();
  try {
    await mkdir(path.join(dir, 'real'));
    await writeFile(path.join(dir, 'real', 'f.txt'), 'f');
    await mkdir(path.join(dir, '.git'));
    await writeFile(path.join(dir, '.git', 'HEAD'), 'ref');
    await mkdir(path.join(dir, 'var', 'cache'), { recursive: true });
    await writeFile(path.join(dir, 'var', 'cache', 'c.txt'), 'c');
    await writeFile(path.join(dir, 'var', 'keep.txt'), 'k');
    await symlink(path.join(dir, 'real'), path.join(dir, 'link-dir'));
    await symlink('nowhere', path.join(dir, 'broken'));

    const { status, stdout } = runScript([`--root=${dir}`, '--skip=var/cache']);
    assert.equal(status, 0);
    const { files, end } = parseManifest(stdout);
    const byPath = Object.fromEntries(files.map((f) => [f.path, f.type]));
    assert.deepEqual(byPath, {
      'real/f.txt': 'file',
      'var/keep.txt': 'file',
      'link-dir': 'link',
      broken: 'link',
    });
    assert.equal(end.count, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('script: --skip and --skip-name leave out exactly what compileExclude excludes', { skip: !hasPhp }, async () => {
  const dir = await tmp();
  const patterns = ['/docs', 'modules/*/_dev', '.DS_Store', '*.log', '/themes/t/_dev/', 'cach?', '/a?c/x', 'ł*'];
  const paths = [
    'docs/a.md', 'docsx/keep.md', 'modules/a/_dev/x.js', 'modules/a/keep.php', 'modules/b/_dev/deep/y.js',
    'modules/_dev/keep.txt', 'x/.DS_Store', '.DS_Store', 'log/app.log', 'a.log.txt', 'themes/t/_dev/s.scss',
    'themes/t/keep.css', 'var/cache/c.txt', 'var/caches/keep.txt', 'abc/x/f.txt', 'abc/y/keep.txt', 'ab/x/keep.txt',
    'łódź/f.txt', 'zł/keep.txt', 'symlinked',
  ];
  try {
    for (const p of paths) {
      if (p === 'symlinked') continue;
      await mkdir(path.dirname(path.join(dir, p)), { recursive: true });
      await writeFile(path.join(dir, p), p);
    }
    await symlink('nowhere', path.join(dir, 'x', 'app.log'));
    const args = skipArgs(patterns);
    const { status, stdout } = runScript([`--root=${dir}`, ...args]);
    assert.equal(status, 0);
    const listed = parseManifest(stdout).files.map((f) => f.path).sort();
    const isExcluded = compileExclude(patterns);
    const expected = paths.filter((p) => p !== 'symlinked' && !isExcluded(p)).sort();
    assert.deepEqual(listed, expected);
    assert.ok(expected.includes('modules/_dev/keep.txt') && expected.includes('ab/x/keep.txt'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('script: a file name with a newline survives the round trip', { skip: !hasPhp }, async () => {
  const dir = await tmp();
  try {
    await writeFile(path.join(dir, 'a\nb.txt'), 'x');
    const { status, stdout } = runScript([`--root=${dir}`]);
    assert.equal(status, 0);
    const { files } = parseManifest(stdout);
    assert.equal(files.length, 1);
    assert.equal(files[0].path, 'a\nb.txt');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('script: missing --root exits 2 with an E record', { skip: !hasPhp }, () => {
  const { status, stdout } = runScript([]);
  assert.equal(status, 2);
  const parts = stdout.toString('utf8').split('\0');
  assert.equal(parts[0], 'E');
  assert.equal(parts[1], '');
  assert.ok(parts[2].length > 0);
});

test('script: an argument error is also written to stderr', { skip: !hasPhp }, () => {
  const res = spawnSync('php', [AUDIT_SCRIPT_PATH, '--root=/nonexistent/example'], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /missing or invalid --root/);
});

test('script: stops at once when nobody reads its output any more', { skip: !hasPhp }, async () => {
  const dir = await tmp();
  try {
    // Far more output than a pipe buffer holds: the script blocks until read.
    const names = Array.from({ length: 3000 }, (_, i) => `file-${String(i).padStart(5, '0')}.txt`);
    await Promise.all(names.map((n) => writeFile(path.join(dir, n), n)));
    const child = spawn('php', [AUDIT_SCRIPT_PATH, `--root=${dir}`], { stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    await new Promise((resolve) => child.stdout.once('data', resolve));
    const closedAt = Date.now();
    child.stdout.destroy(); // the reading end goes away, like a closed SSH channel
    const code = await exited;
    assert.equal(code, 3, 'the script must stop on a failed write, not finish the scan');
    assert.ok(Date.now() - closedAt < 5000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('script: refuses to run outside the CLI', async () => {
  const src = await readFile(AUDIT_SCRIPT_PATH, 'utf8');
  const body = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*(\/\/|#).*$/gm, '');
  const first = body.replace(/^\s*<\?php\s*/, '').trimStart();
  assert.ok(first.startsWith("if (PHP_SAPI !== 'cli') { http_response_code(404); exit(1); }"), first.slice(0, 120));
  assert.ok(src.includes('ihadrop audit script - temporary, uploaded and removed by "ihadrop audit". If you find it on a server, a run was interrupted: it is safe to delete. https://github.com/tiacocstoe/ihadrop'));
});

test('parseManifest: rejects output without the END marker or with a wrong count', () => {
  const nul = (...p) => Buffer.from(p.join('\0') + '\0');
  const code = { code: 'audit-manifest-invalid' };
  assert.throws(() => parseManifest(nul('L', 'x')), code);
  assert.throws(() => parseManifest(nul('L', 'x', 'END', '2')), code);
  assert.throws(() => parseManifest(nul('F', 'x', 'r', 'n')), code);
  assert.throws(() => parseManifest(nul('Q', 'x', 'END', '1')), code);
  assert.throws(() => parseManifest(nul('F', 'x', 'r', 'n', 'abc', 'END', '1')), code);
  const ok = parseManifest(nul('L', 'x', 'E', 'y', 'denied', 'END', '2'));
  assert.deepEqual(ok, {
    files: [
      { path: 'x', type: 'link' },
      { path: 'y', type: 'error', detail: 'denied' },
    ],
    scan: [],
    end: { count: 2 },
  });
});

test('parseManifest: S records go to scan, with flags and line numbers', () => {
  const nul = (...p) => Buffer.from(p.join('\0') + '\0');
  const m = parseManifest(nul(
    'F', 'x.php', 'aa', 'aa', '3',
    'S', 'x.php', '3', '1700000000', 'aa', 'eval-decode@3,long-line@7,not-read-size',
    'S', 'a.jpg', '10', '1700000001', '-', '',
    'END', '3',
  ));
  assert.equal(m.files.length, 1);
  assert.deepEqual(m.scan, [
    {
      path: 'x.php', size: 3, mtime: 1700000000, hash: 'aa',
      flags: [{ name: 'eval-decode', line: 3 }, { name: 'long-line', line: 7 }, { name: 'not-read-size', line: null }],
    },
    { path: 'a.jpg', size: 10, mtime: 1700000001, hash: null, flags: [] },
  ]);
  assert.deepEqual(parseManifest(nul('S', 'd', '-', '-', '-', 'not-read', 'END', '1')).scan, [
    { path: 'd', size: null, mtime: null, hash: null, flags: [{ name: 'not-read', line: null }] },
  ]);
  const code = { code: 'audit-manifest-invalid' };
  assert.throws(() => parseManifest(nul('S', 'x', '1', '2', '-', '', 'END', '0')), code);
  assert.throws(() => parseManifest(nul('S', 'x', 'a', '2', '-', '', 'END', '1')), code);
  assert.throws(() => parseManifest(nul('S', 'x', '1', 'b', '-', '', 'END', '1')), code);
  assert.throws(() => parseManifest(nul('S', 'x', '1', '2', '-', 'bad@x', 'END', '1')), code);
  assert.throws(() => parseManifest(nul('S', 'x', '1', '2', '-', 'END', '1')), code);
});

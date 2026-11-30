import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm, symlink, chmod } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitBlobId } from '../../src/hash.js';
import { AUDIT_SCRIPT_PATH, parseManifest } from '../../src/engine/manifest.js';
import { PLAIN_TREE, PLAIN_EXPECTED, plainExpectedBytes } from '../fixtures/plain-audit-expected.js';

// Fixtures are short constructed snippets that exercise one construct each.

let hasPhp = true;
try {
  execFileSync('php', ['-v'], { stdio: 'ignore' });
} catch {
  hasPhp = false;
}

function runScript(args, script = AUDIT_SCRIPT_PATH) {
  const res = spawnSync('php', [script, ...args], { maxBuffer: 64 * 1024 * 1024 });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr.toString('utf8') };
}

async function tree(files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ihadrop-scan-'));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
  return dir;
}

/** Runs `--scan --no-manifest` (plus extra args) on a tree and returns the scan records by path. */
async function scanOf(files, extra = []) {
  const dir = await tree(files);
  try {
    const { status, stdout, stderr } = runScript([`--root=${dir}`, '--scan', '--no-manifest', ...extra]);
    assert.equal(status, 0, stderr);
    const m = parseManifest(stdout);
    return Object.fromEntries(m.scan.map((s) => [s.path, s]));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const flagsOf = (rec) => rec.flags.map((f) => (f.line === null ? f.name : `${f.name}@${f.line}`));

const STD_INDEX = `<?php
/**
 * Copyright since 2007 Example Contributors
 * License: example
 */
header('Expires: Mon, 26 Jul 1997 05:00:00 GMT');
header('Last-Modified: ' . gmdate('D, d M Y H:i:s') . ' GMT');

header('Cache-Control: no-store, no-cache, must-revalidate');
header('Cache-Control: post-check=0, pre-check=0', false);
header('Pragma: no-cache');

header('Location: ../');
exit;
`;

/** The plain-audit fixture tree; returns its directory and whether the mode-000 entries are unreadable. */
async function plainTree() {
  const dir = await tree(PLAIN_TREE);
  await symlink('nowhere', path.join(dir, 'link'));
  const asRoot = process.getuid?.() === 0;
  if (asRoot) {
    await rm(path.join(dir, 'locked.txt'));
    await rm(path.join(dir, 'lockeddir'), { recursive: true });
  } else {
    await chmod(path.join(dir, 'locked.txt'), 0);
    await chmod(path.join(dir, 'lockeddir'), 0);
  }
  return { dir, withLocked: !asRoot };
}

async function rmPlainTree(dir) {
  await chmod(path.join(dir, 'lockeddir'), 0o755).catch(() => {});
  await rm(dir, { recursive: true, force: true });
}

test('scan: plain audit output is byte-for-byte the recorded output of the script before the scan modes', { skip: !hasPhp }, async () => {
  const { dir, withLocked } = await plainTree();
  try {
    for (const { args, records } of PLAIN_EXPECTED) {
      const b = runScript([`--root=${dir}`, ...args]);
      assert.equal(b.status, 0);
      assert.equal(b.stdout.toString('utf8'), plainExpectedBytes(records, withLocked).toString('utf8'), args.join(' '));
    }
  } finally {
    await rmPlainTree(dir);
  }
});

test('scan: with --scan the F/L/E records are exactly the plain audit ones; links and unreadable entries are flagged', { skip: !hasPhp }, async () => {
  const { dir, withLocked } = await plainTree();
  await symlink('nowhere', path.join(dir, 'var', 'cache', 'cl'));
  await mkdir(path.join(dir, 'var', 'cache', 'sub'));
  await writeFile(path.join(dir, 'var', 'cache', 'locked.php'), '<?php\n');
  if (withLocked) {
    await chmod(path.join(dir, 'var', 'cache', 'sub'), 0);
    await chmod(path.join(dir, 'var', 'cache', 'locked.php'), 0);
  }
  try {
    const { args, records } = PLAIN_EXPECTED[1];
    const res = runScript([`--root=${dir}`, '--scan', ...args]);
    assert.equal(res.status, 0);
    const m = parseManifest(res.stdout);
    const plain = parseManifest(plainExpectedBytes(records, withLocked)).files;
    assert.deepEqual(m.files, plain);
    const by = Object.fromEntries(m.scan.map((s) => [s.path, s]));
    assert.deepEqual(flagsOf(by.link), ['link']);
    assert.deepEqual(flagsOf(by['var/cache/cl']), ['link']);
    // nested .git directories are walked by the scan, the root one is not
    assert.ok(by['mod/m/.git/config']);
    assert.ok(!by['.git/HEAD']);
    assert.ok(!m.files.some((f) => f.path.includes('.git')));
    if (withLocked) {
      assert.deepEqual(flagsOf(by['locked.txt']), ['not-read']);
      assert.deepEqual(flagsOf(by.lockeddir), ['not-read']);
      assert.equal(by.lockeddir.size, null);
      assert.deepEqual(flagsOf(by['var/cache/sub']), ['not-read']);
      assert.deepEqual(flagsOf(by['var/cache/locked.php']), ['not-read']);
      assert.equal(by['var/cache/locked.php'].hash, null);
    }
  } finally {
    await chmod(path.join(dir, 'var', 'cache', 'sub'), 0o755).catch(() => {});
    await rmPlainTree(dir);
  }
});

test('scan: matching stays linear on long lines without PCRE JIT', { skip: !hasPhp }, async () => {
  const filler = 'eval(a);'.repeat(110000); // about 900 KB, one line, many eval( and no decoder
  const sgFiller = "$f = $_GET['f']; $g(1);".repeat(40000);
  const dir = await tree({
    'a.min.js': filler,
    'b.min.js': `${filler}base64_decode(x)`,
    'c.min.js': `eval(x)\n${'a'.repeat(900000)}\nbase64_decode(y)`,
    'd.min.js': sgFiller,
    'e.min.js': `${sgFiller}$f(2);`,
    'f.min.js': `${'system(a'.repeat(110000)}$_GET`,
  });
  try {
    const res = spawnSync('php', ['-d', 'pcre.jit=0', AUDIT_SCRIPT_PATH, `--root=${dir}`, '--scan', '--no-manifest'], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(res.status, 0, res.stderr.toString());
    const by = Object.fromEntries(parseManifest(res.stdout).scan.map((s) => [s.path, flagsOf(s)]));
    assert.deepEqual(by['a.min.js'], []);
    assert.deepEqual(by['b.min.js'], ['eval-decode@1']);
    assert.deepEqual(by['c.min.js'], []);
    assert.deepEqual(by['d.min.js'], []);
    assert.deepEqual(by['e.min.js'], ['superglobal-call@1']);
    assert.deepEqual(by['f.min.js'], ['exec-input@1']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('scan: an unreadable root gives the E record, not an S record with an empty path', { skip: !hasPhp || process.getuid?.() === 0 }, async () => {
  const dir = await tree({ 'a.txt': 'a' });
  await chmod(dir, 0);
  try {
    for (const extra of [['--scan'], ['--scan', '--no-manifest']]) {
      const res = runScript([`--root=${dir}`, ...extra]);
      assert.equal(res.status, 0);
      const m = parseManifest(res.stdout);
      assert.deepEqual(m.files, [{ path: '', type: 'error', detail: 'cannot read directory' }], extra.join(' '));
      assert.deepEqual(m.scan, []);
    }
  } finally {
    await chmod(dir, 0o755);
    await rm(dir, { recursive: true, force: true });
  }
});

test('scan: a PCRE error during matching becomes the pattern-error flag', { skip: !hasPhp }, async () => {
  const dir = await tree({ 'e.php': `<?php\n${'eval(x'.repeat(200)}\n` });
  try {
    const res = spawnSync('php', ['-d', 'pcre.jit=0', '-d', 'pcre.backtrack_limit=2', AUDIT_SCRIPT_PATH, `--root=${dir}`, '--scan', '--no-manifest']);
    assert.equal(res.status, 0, res.stderr.toString());
    const m = parseManifest(res.stdout);
    assert.ok(flagsOf(m.scan[0]).includes('pattern-error'), flagsOf(m.scan[0]).join());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('scan: --no-manifest lists every file with size, mtime and a hash only for code files', { skip: !hasPhp }, async () => {
  const dir = await tree({
    'a.jpg': 'jpeg',
    'x.php': '<?php echo 1;\n',
    'img/p/y.php': '<?php\n',
    'app.js': 'var a;\n',
    '.htaccess': 'Options -Indexes\n',
    '.user.ini': 'memory_limit=1G\n',
    'x.php.jpg': 'jpeg',
    'README.txt': 'hi\n',
    '.git/HEAD': 'ref',
  });
  try {
    const { status, stdout } = runScript([`--root=${dir}`, '--scan', '--no-manifest', '--skip=img/p']);
    assert.equal(status, 0);
    const m = parseManifest(stdout);
    assert.deepEqual(m.files, []);
    assert.equal(m.end.count, m.scan.length);
    const by = Object.fromEntries(m.scan.map((s) => [s.path, s]));
    assert.deepEqual(Object.keys(by).sort(), ['.htaccess', '.user.ini', 'README.txt', 'a.jpg', 'app.js', 'img/p/y.php', 'x.php', 'x.php.jpg']);
    assert.equal(by['a.jpg'].hash, null);
    assert.equal(by['README.txt'].hash, null);
    assert.equal(by['x.php'].hash, gitBlobId(Buffer.from('<?php echo 1;\n'), 'sha1'));
    assert.equal(by['img/p/y.php'].hash, gitBlobId(Buffer.from('<?php\n'), 'sha1'));
    assert.equal(by['app.js'].hash, gitBlobId(Buffer.from('var a;\n'), 'sha1'));
    assert.ok(by['.htaccess'].hash && by['.user.ini'].hash && by['x.php.jpg'].hash);
    assert.equal(by['x.php'].size, 14);
    assert.ok(Math.abs(by['x.php'].mtime - Date.now() / 1000) < 120);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('scan: with the manifest, F records only outside --skip, S records for every file', { skip: !hasPhp }, async () => {
  const dir = await tree({ 'a.jpg': 'jpeg', 'x.php': '<?php\n', 'img/p/1.jpg': 'j', 'img/p/s.php': '<?php\n' });
  try {
    const { status, stdout } = runScript([`--root=${dir}`, '--scan', '--skip=img/p', '--algo=sha256']);
    assert.equal(status, 0);
    const m = parseManifest(stdout);
    assert.deepEqual(m.files.map((f) => f.path).sort(), ['a.jpg', 'x.php']);
    assert.deepEqual(m.scan.map((s) => s.path).sort(), ['a.jpg', 'img/p/1.jpg', 'img/p/s.php', 'x.php']);
    assert.equal(m.end.count, 6);
    const x = m.scan.find((s) => s.path === 'x.php');
    assert.equal(x.hash, m.files.find((f) => f.path === 'x.php').raw);
    assert.equal(m.scan.find((s) => s.path === 'img/p/s.php').hash, gitBlobId(Buffer.from('<?php\n'), 'sha256'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('scan: --deep and --no-manifest need --scan', { skip: !hasPhp }, async () => {
  const dir = await tree({ 'a.txt': 'a' });
  try {
    assert.equal(runScript([`--root=${dir}`, '--deep']).status, 2);
    assert.equal(runScript([`--root=${dir}`, '--no-manifest']).status, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('scan: content patterns hit constructed samples and leave honest code alone', { skip: !hasPhp }, async () => {
  const s = await scanOf({
    'eval.php': '<?php\n// note\n@eval(base64_decode($x));\n',
    'decode.php': '<?php\n$y = base64_decode($x);\n',
    'assert.php': "<?php\n$a = 1;\n\nassert(str_rot13($x));\n",
    'sys.php': "<?php\nsystem($_POST['c']);\n",
    'ls.php': "<?php\nexec('ls');\n$r = curl_exec($ch);\n$db->exec($_GET['q']);\n",
    'call.php': "<?php\n$_REQUEST['f']($_REQUEST['a']);\n",
    'via.php': "<?php\n$f = $_GET['f']; $f($_GET['a']);\n",
    'arr.php': "<?php\n$v = $_GET['a'];\nfoo($_POST['b']);\n",
    'names.php': "<?php\n$a = 1;\n$l = get_defined_functions();\n$h = hash('crc32b', $n);\n",
    'names-only.php': '<?php\n$l = get_defined_functions();\n',
    'xor.php': "<?php\n$s = pack(\"H*\", '6162') ^ $k;\n",
    'pack-only.php': "<?php\n$s = pack('H*', '6162');\nif (preg_match('/^a/', $s)) {}\n",
    'long.php': `<?php\n$a = '${'a'.repeat(3001)}';\n`,
    'ok-long.php': `<?php\n$a = '${'a'.repeat(2990)}';\n`,
    'x.min.js': `var a='${'a'.repeat(3001)}';\n`,
    'long.js': `var a='${'a'.repeat(3001)}';\n`,
    'var/cache/gen.php': `<?php\n$a = '${'a'.repeat(3001)}';\n`,
    'themes/t/assets/cache/bottom-1.js': `var a='${'a'.repeat(3001)}';\n`,
    'evil.css': 'a{}\n/* */ eval(gzinflate($z));\n',
  });
  assert.deepEqual(flagsOf(s['eval.php']), ['eval-decode@3']);
  assert.deepEqual(flagsOf(s['decode.php']), []);
  assert.deepEqual(flagsOf(s['assert.php']), ['eval-decode@4']);
  assert.deepEqual(flagsOf(s['sys.php']), ['exec-input@2']);
  assert.deepEqual(flagsOf(s['ls.php']), []);
  assert.deepEqual(flagsOf(s['call.php']), ['superglobal-call@2']);
  assert.deepEqual(flagsOf(s['via.php']), ['superglobal-call@2']);
  assert.deepEqual(flagsOf(s['arr.php']), []);
  assert.deepEqual(flagsOf(s['names.php']), ['dynamic-function-names@3']);
  assert.deepEqual(flagsOf(s['names-only.php']), []);
  assert.deepEqual(flagsOf(s['xor.php']), ['xor-pack@2']);
  assert.deepEqual(flagsOf(s['pack-only.php']), []);
  assert.deepEqual(flagsOf(s['long.php']), ['long-line@2']);
  assert.deepEqual(flagsOf(s['ok-long.php']), []);
  assert.deepEqual(flagsOf(s['x.min.js']), []);
  assert.deepEqual(flagsOf(s['long.js']), ['long-line@1']);
  assert.deepEqual(flagsOf(s['var/cache/gen.php']), []);
  assert.deepEqual(flagsOf(s['themes/t/assets/cache/bottom-1.js']), []);
  assert.deepEqual(flagsOf(s['evil.css']), ['eval-decode@2']);
  // a content hit on a non-code file also yields the blob hash; clean non-code files stay unhashed
  assert.equal(s['evil.css'].hash, gitBlobId(Buffer.from('a{}\n/* */ eval(gzinflate($z));\n'), 'sha1'));
});

test('scan: loader patterns (include on an expression, ~ on decoded text, filter chains, binary header, byte XOR)', { skip: !hasPhp }, async () => {
  const s = await scanOf({
    // a stored ZIP entry with a PHP loader: binary header, then the code
    'zip.php': Buffer.concat([Buffer.from('PK\x03\x04\x14\x00\x00\x00', 'latin1'),
      Buffer.from("<?=('');ob_clean().exit(require_once~urldecode('%'.\"8f%\".'97').__file__.\"/\".~\"\\x95\\x88\");?>\n")]),
    'gif.php': 'GIF89a<?php echo 1;\n',
    'inc-decode.php': "<?php\n\ninclude(base64_decode('YS5waHA='));\n",
    'inc-stream.php': "<?php\nrequire 'php://input';\n",
    'tilde.php': "<?php\n$n = ~\"\\x95\\x88\";\n",
    'tilde-fn.php': "<?php\n$a = 1;\n$p = ~rawurldecode($x);\n",
    'chain.php': "<?php\n$u = 'php://filter/string.rot13|convert.base64-decode/resource=x';\n",
    'xor-b64.php': "<?php\n$d = base64_decode($v);\nfor ($i = 0; $i < $n; $i++) { $o .= chr(ord($d[$i]) ^ ord($k[$i % $l])); }\n",
    // honest code that must not hit
    'req.php': "<?php\nrequire_once __DIR__ . '/a.php';\ninclude dirname(__FILE__) . '/b.php';\nrequire $file;\nrequire_once 'phar://' . __DIR__ . '/x.phar/boot.php';\n$this->include($x);\n",
    'regex.php': "<?php\npreg_match('~^a~', $s); $m = E_ALL & ~E_NOTICE; $b = $a & ~$c;\n",
    'encode.php': "<?php\n$u = 'php://filter/read=convert.base64-encode/resource=x';\n",
    'xor-only.php': "<?php\n$o = chr(ord($a[$i]) ^ ord($b[$i]));\n",
    'zip-later.php': '<?php\n$magic = "PK\\x03\\x04";\n',
    'not-php.zip': 'PK\x03\x04',
  });
  assert.deepEqual(flagsOf(s['zip.php']), ['include-expr@1', 'tilde-decode@1', 'binary-header@1']);
  assert.deepEqual(flagsOf(s['gif.php']), ['binary-header@1']);
  assert.deepEqual(flagsOf(s['inc-decode.php']), ['include-expr@3']);
  assert.deepEqual(flagsOf(s['inc-stream.php']), ['include-expr@2']);
  assert.deepEqual(flagsOf(s['tilde.php']), ['tilde-decode@2']);
  assert.deepEqual(flagsOf(s['tilde-fn.php']), ['tilde-decode@3']);
  assert.deepEqual(flagsOf(s['chain.php']), ['filter-chain@2']);
  assert.deepEqual(flagsOf(s['xor-b64.php']), ['xor-decode@3']);
  for (const p of ['req.php', 'regex.php', 'encode.php', 'xor-only.php', 'zip-later.php', 'not-php.zip']) {
    assert.deepEqual(flagsOf(s[p]), [], p);
  }
});

test('scan: a deep php-in-image hit also carries the blob hash, a clean image does not', { skip: !hasPhp }, async () => {
  const bad = Buffer.from("GIF89a<?= system($_GET['c']); ?>");
  const deep = await scanOf({ 'bad.gif': bad, 'ok.gif': Buffer.from('GIF89a') }, ['--deep']);
  assert.equal(deep['bad.gif'].hash, gitBlobId(bad, 'sha1'));
  assert.equal(deep['ok.gif'].hash, null);
});

test('scan: .htaccess and .user.ini rules, standard index.php and blocking .htaccess', { skip: !hasPhp }, async () => {
  const s = await scanOf({
    'h1/.htaccess': '# x\nAddHandler application/x-httpd-php .jpg\n',
    'h2/.htaccess': 'php_value auto_prepend_file /tmp/example\n',
    'h3/.htaccess': 'php_flag engine on\n',
    'h4/.htaccess': 'AddType font/ttf .ttf\nSetHandler none\n',
    'deny/.htaccess': '# Apache 2.2\n<IfModule !mod_authz_core.c>\n  Order deny,allow\n  Deny from all\n</IfModule>\n',
    'deny2/.htaccess': 'Require all denied\n',
    'mixed/.htaccess': 'Deny from all\nAddHandler application/x-httpd-php .png\n',
    'h5/.htaccess': 'AddHandler application/x-httpd-ea-php74 .php .php7 .phtml\n',
    'h6/.htaccess': '<IfModule mod_proxy_fcgi.c>\n<FilesMatch \\.php$>\n  SetHandler "proxy:unix:/run/php/example.sock|fcgi://localhost"\n</FilesMatch>\n</IfModule>\n',
    'h7/.htaccess': '# x\nSetHandler application/x-httpd-php\n',
    'h8/.htaccess': '<FilesMatch "\\.(jpg|php)$">\nSetHandler application/x-httpd-php\n</FilesMatch>\n',
    'h9/.htaccess': 'ForceType application/x-httpd-php\n',
    'h10/.htaccess': 'AddType application/x-httpd-php .php .txt\n',
    'h11/.htaccess': '<FilesMatch \\.php$>\nphp_value auto_append_file /tmp/example\n</FilesMatch>\n',
    'h12/.htaccess': '<Files *.php>\nSetHandler application/x-httpd-php\n</Files>\n',
    'h13/.htaccess': 'AddHandler application/x-httpd-php5 .gif\n',
    'deny3/.htaccess': 'Order allow,deny\nAllow from all\n',
    'deny4/.htaccess': '<Files *.tpl>\nDeny from all\n</Files>\nRewriteEngine on\n',
    'deny5/.htaccess': '# block\n\n<IfModule mod_php7.c>\n  php_flag engine off\n</IfModule>\n<IfModule mod_authz_core.c>\n  Require all denied\n</IfModule>\n',
    'u1/.user.ini': '; x\nauto_prepend_file = /tmp/example.php\n',
    'u2/.user.ini': 'memory_limit = 512M\nauto_prepend_file =\n',
    'index.php': STD_INDEX,
    'm/index.php': "<?php\nheader(\"Location: ../../\");\nexit;\n",
    'bad/index.php': STD_INDEX.replace('exit;', 'eval($_POST[\'a\']);\nexit;'),
    'trick/index.php': "<?php\nheader('Expires: /*'); system('id'); header('*/');\nheader('Location: ../');\nexit;\n",
    'other.php': STD_INDEX,
  });
  assert.deepEqual(flagsOf(s['h1/.htaccess']), ['htaccess-handler@2']);
  assert.deepEqual(flagsOf(s['h2/.htaccess']), ['htaccess-handler@1']);
  assert.deepEqual(flagsOf(s['h3/.htaccess']), ['htaccess-handler@1']);
  assert.deepEqual(flagsOf(s['h4/.htaccess']), []);
  assert.deepEqual(flagsOf(s['deny/.htaccess']), ['std-htaccess-deny']);
  assert.deepEqual(flagsOf(s['deny2/.htaccess']), ['std-htaccess-deny']);
  assert.deepEqual(flagsOf(s['mixed/.htaccess']), ['htaccess-handler@2']);
  assert.deepEqual(flagsOf(s['h5/.htaccess']), []);
  assert.deepEqual(flagsOf(s['h6/.htaccess']), []);
  assert.deepEqual(flagsOf(s['h7/.htaccess']), ['htaccess-handler@2']);
  assert.deepEqual(flagsOf(s['h8/.htaccess']), ['htaccess-handler@2']);
  assert.deepEqual(flagsOf(s['h9/.htaccess']), ['htaccess-handler@1']);
  assert.deepEqual(flagsOf(s['h10/.htaccess']), ['htaccess-handler@1']);
  assert.deepEqual(flagsOf(s['h11/.htaccess']), ['htaccess-handler@2']);
  assert.deepEqual(flagsOf(s['h12/.htaccess']), []);
  assert.deepEqual(flagsOf(s['h13/.htaccess']), ['htaccess-handler@1']);
  assert.deepEqual(flagsOf(s['deny3/.htaccess']), []);
  assert.deepEqual(flagsOf(s['deny4/.htaccess']), []);
  assert.deepEqual(flagsOf(s['deny5/.htaccess']), ['std-htaccess-deny']);
  assert.deepEqual(flagsOf(s['u1/.user.ini']), ['user-ini@2']);
  assert.deepEqual(flagsOf(s['u2/.user.ini']), []);
  assert.deepEqual(flagsOf(s['index.php']), ['std-index']);
  assert.deepEqual(flagsOf(s['m/index.php']), ['std-index']);
  assert.ok(!flagsOf(s['bad/index.php']).includes('std-index'));
  assert.deepEqual(flagsOf(s['trick/index.php']), []);
  assert.deepEqual(flagsOf(s['other.php']), []);
});

/** Random bytes with the high bit set: no newline, no printable ASCII, no "<". */
function noise(n) {
  const b = randomBytes(n);
  for (let i = 0; i < n; i++) b[i] |= 0x80;
  return b;
}

test('scan: PHP in an image only with --deep, also across the read-chunk boundary', { skip: !hasPhp }, async () => {
  const chunk = 64 * 1024;
  const inj = "<?= system($_GET['c']); ?>";
  const files = {
    'a.jpg': Buffer.concat([Buffer.from([0xff, 0xd8, 0x0a, 0x0a]), Buffer.from('<?php echo 1; ?>')]),
    // "<?p" ends the first 64 KB chunk, "hp" starts the next one
    'edge.png': Buffer.concat([Buffer.alloc(chunk - 3, 0x41), Buffer.from('<?php'), Buffer.alloc(10, 0x41)]),
    'short.GIF': Buffer.from("GIF89a<?= system($_GET['c']); ?>"),
    'clean.jpg': Buffer.alloc(3 * chunk, 0x3c),
    // compressed-looking data (no newlines, no printable runs) with bare "<?=" sequences
    'noise.jpg': Buffer.concat([noise(1000), Buffer.from('<?=\x00\x9f'), noise(chunk), Buffer.from('<?='), noise(5000)]),
    'inj.jpg': Buffer.concat([noise(1000), Buffer.from(inj), noise(1000)]),
    // injection split right after "<?" and after "<?= sys" at the 64 KB chunk boundary
    'edge2.jpg': Buffer.concat([noise(chunk - 2), Buffer.from(inj), noise(100)]),
    'edge7.jpg': Buffer.concat([noise(chunk - 7), Buffer.from(inj), noise(100)]),
  };
  const fast = await scanOf(files);
  for (const name of Object.keys(files)) assert.deepEqual(flagsOf(fast[name]), [], name);
  const deep = await scanOf(files, ['--deep']);
  assert.deepEqual(flagsOf(deep['a.jpg']), ['php-in-image@3']);
  assert.deepEqual(flagsOf(deep['edge.png']), ['php-in-image@1']);
  assert.deepEqual(flagsOf(deep['short.GIF']), ['php-in-image@1']);
  assert.deepEqual(flagsOf(deep['clean.jpg']), []);
  assert.deepEqual(flagsOf(deep['noise.jpg']), []);
  assert.deepEqual(flagsOf(deep['inj.jpg']), ['php-in-image@1']);
  assert.deepEqual(flagsOf(deep['edge2.jpg']), ['php-in-image@1']);
  assert.deepEqual(flagsOf(deep['edge7.jpg']), ['php-in-image@1']);
});

test('scan: text files over 1 MB are not read', { skip: !hasPhp }, async () => {
  const s = await scanOf({
    'big.php': Buffer.concat([Buffer.from('<?php eval(base64_decode($x));\n'), Buffer.alloc(2 * 1024 * 1024, 0x0a)]),
    'big.jpg': Buffer.alloc(2 * 1024 * 1024, 0x41),
  });
  assert.deepEqual(flagsOf(s['big.php']), ['not-read-size']);
  assert.ok(s['big.php'].hash);
  assert.deepEqual(flagsOf(s['big.jpg']), []);
});

const padLines = (prefix, bytes) => `${prefix} ${'x'.repeat(70)}\n`.repeat(Math.ceil(bytes / 73));

test('scan: .htaccess and .user.ini over 1 MB are still checked line by line', { skip: !hasPhp }, async () => {
  const fpm = '<FilesMatch "\\.php$">\nSetHandler "proxy:unix:/run/php/example.sock|fcgi://localhost"\n</FilesMatch>\n';
  const padding = padLines('#', 1.1 * 1024 * 1024);
  const s = await scanOf({
    'img/p/.htaccess': `AddHandler application/x-httpd-php .jpg\n${padding}`,
    'late/.htaccess': `${fpm}${padding}SetHandler application/x-httpd-php\n`,
    'fpm/.htaccess': `${fpm}${padding}`,
    'giant/.htaccess': `${'#'.repeat(2 * 1024 * 1024)}\nAddHandler application/x-httpd-php .png\n`,
    '.user.ini': `auto_prepend_file = /var/www/example/x.php\n${padLines(';', 1.1 * 1024 * 1024)}`,
    'ok/.user.ini': `${padLines(';', 1.1 * 1024 * 1024)}memory_limit = 128M\n`,
  });
  const late = 4 + padding.split('\n').length - 1;
  assert.deepEqual(flagsOf(s['img/p/.htaccess']), ['htaccess-handler@1', 'not-read-size']);
  assert.deepEqual(flagsOf(s['late/.htaccess']), [`htaccess-handler@${late}`, 'not-read-size']);
  assert.deepEqual(flagsOf(s['fpm/.htaccess']), ['not-read-size']);
  assert.deepEqual(flagsOf(s['giant/.htaccess']), ['htaccess-handler@2', 'not-read-size']);
  assert.deepEqual(flagsOf(s['.user.ini']), ['user-ini@1', 'not-read-size']);
  assert.deepEqual(flagsOf(s['ok/.user.ini']), ['not-read-size']);
  assert.ok(s['img/p/.htaccess'].hash);
});

test('scan: superglobal-call stays fast on many unclosed brackets without PCRE JIT', { skip: !hasPhp }, async () => {
  // About 900 KB on one line: every "$_GET[" would scan to the far "]" and fail on "x".
  const dir = await tree({ 'g.min.js': `${'$_GET['.repeat(150000)}]x(` });
  try {
    const start = Date.now();
    const res = spawnSync('php', ['-d', 'pcre.jit=0', AUDIT_SCRIPT_PATH, `--root=${dir}`, '--scan', '--no-manifest'], { maxBuffer: 64 * 1024 * 1024 });
    const ms = Date.now() - start;
    assert.equal(res.status, 0, res.stderr.toString());
    assert.deepEqual(flagsOf(parseManifest(res.stdout).scan[0]), []);
    assert.ok(ms < 5000, `took ${ms} ms`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

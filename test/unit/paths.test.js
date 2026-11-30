import test from 'node:test';
import assert from 'node:assert/strict';
import { compileExclude, remotePathFor, toLocalRel } from '../../src/paths.js';
import { IhadropError } from '../../src/errors.js';

test('exclude: bare name matches any segment', () => {
  const m = compileExclude(['.git', 'CLAUDE*.md']);
  assert.ok(m('a/.git/x'));
  assert.ok(m('CLAUDE.local.md'));
  assert.ok(!m('src/claude.md'));
  assert.ok(!m('src/gitx/a'));
});

test('exclude: trailing slash is ignored', () => {
  const m = compileExclude(['node_modules/']);
  assert.ok(m('a/node_modules/b.js'));
});

test('exclude: anchored pattern matches path and directory prefix', () => {
  const m = compileExclude(['var/cache']);
  assert.ok(m('var/cache'));
  assert.ok(m('var/cache/x/y'));
  assert.ok(!m('a/var/cache'));
  assert.ok(!m('var/cachex/y'));
});

test('exclude: ** spans segments, * and ? stay within a segment', () => {
  const m = compileExclude(['a/**/z.txt', 'img/*.jpg', 'f?.php']);
  assert.ok(m('a/z.txt'));
  assert.ok(m('a/b/c/z.txt'));
  assert.ok(!m('b/a/z.txt'));
  assert.ok(m('img/x.jpg'));
  assert.ok(!m('img/sub/x.jpg'));
  assert.ok(m('f1.php'));
  assert.ok(!m('f12.php'));
});

test('exclude: empty pattern list matches nothing', () => {
  assert.ok(!compileExclude([])('a'));
});

test('toLocalRel strips localRoot and rejects outside paths', () => {
  assert.equal(toLocalRel('public_html/a.php', 'public_html'), 'a.php');
  assert.equal(toLocalRel('public_htmlx/a.php', 'public_html'), null);
  assert.equal(toLocalRel('other/a.php', 'public_html'), null);
  assert.equal(toLocalRel('a/b.php', '.'), 'a/b.php');
});

test('toLocalRel normalizes localRoot spelling', () => {
  assert.equal(toLocalRel('public_html/a', './public_html'), 'a');
  assert.equal(toLocalRel('public_html/a', 'public_html/'), 'a');
  assert.equal(toLocalRel('public_html/a', './public_html/'), 'a');
  assert.equal(toLocalRel('a/b', './'), 'a/b');
  assert.equal(toLocalRel('a/b', ''), 'a/b');
  assert.equal(toLocalRel('a/b', '.'), 'a/b');
});

test('exclude: bare ** and **/ match everything', () => {
  assert.ok(compileExclude(['**'])('a/b'));
  assert.ok(compileExclude(['**/'])('x'));
});

test('remotePathFor joins with posix separators', () => {
  assert.equal(remotePathFor('/var/www/example', 'a/b.php'), '/var/www/example/a/b.php');
  assert.equal(remotePathFor('/var/www/example/', 'a.php'), '/var/www/example/a.php');
});

test('remotePathFor refuses any path that leaves the webroot (path-outside-webroot)', () => {
  for (const bad of ['../x.php', 'a/../../x.php', '..', '.', '', 'a/..']) {
    assert.throws(
      () => remotePathFor('/var/www/example', bad),
      (err) => err instanceof IhadropError && err.code === 'path-outside-webroot'
        && err.params.webroot === '/var/www/example',
      JSON.stringify(bad),
    );
  }
  // a sibling directory that merely shares the prefix is outside too
  assert.throws(() => remotePathFor('/var/www/example', '../example2/x'), { code: 'path-outside-webroot' });
});

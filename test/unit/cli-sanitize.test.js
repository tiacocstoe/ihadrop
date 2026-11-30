import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeT, visible, visibleLine } from '../../src/cli/sanitize.js';

const c = (...codes) => String.fromCharCode(...codes);

test('visible escapes C0 controls except newline and tab, DEL and C1 controls', () => {
  assert.equal(visible(`a${c(0x1b)}[31mb`), 'a\\x1b[31mb');
  assert.equal(visible(`x${c(0x07)}y${c(0x0d)}z${c(0x00)}`), 'x\\x07y\\x0dz\\x00');
  assert.equal(visible(`del${c(0x7f)}`), 'del\\x7f');
  assert.equal(visible(`csi${c(0x9b)}2J${c(0x80)}${c(0x9f)}`), 'csi\\x9b2J\\x80\\x9f');
  assert.equal(visible('line1\n\tline2'), 'line1\n\tline2');
  assert.equal(visible('zażółć gęślą jaźń'), 'zażółć gęślą jaźń');
  assert.equal(visible(''), '');
});

const BS = '\\';

test('minor 4: bidi controls are escaped by both variants', () => {
  const rlo = c(0x202e);
  const lri = c(0x2066);
  for (const fn of [visible, visibleLine]) {
    assert.equal(fn(`a${rlo}b${c(0x202a)}${lri}${c(0x2069)}`), `a${BS}u202eb${BS}u202a${BS}u2066${BS}u2069`, fn.name);
  }
  // neighbours of the ranges stay as they are
  assert.equal(visible(`${c(0x2029)}${c(0x202f)}${c(0x2065)}${c(0x206a)}`), `${c(0x2029)}${c(0x202f)}${c(0x2065)}${c(0x206a)}`);
});

test('minor 4: visibleLine also escapes newline and tab (single-line fields)', () => {
  assert.equal(visibleLine('a\nb\tc'), `a${BS}x0ab${BS}x09c`);
  assert.equal(visibleLine(`x${c(0x1b)}`), `x${BS}x1b`);
  assert.equal(visible('a\nb\tc'), 'a\nb\tc');
});

test('minor 4: safeT uses the single-line variant for parameters', () => {
  const st = safeT((key, params) => params.path);
  assert.equal(st('k', { path: 'a\nfake line' }), `a${BS}x0afake line`);
});

test('visible turns non-strings into strings', () => {
  assert.equal(visible(42), '42');
  assert.equal(visible(null), 'null');
});

test('safeT sanitizes string params, keeps the trusted template and other values', () => {
  const t = (key, params) => `${key}:${params?.path}:${params?.count}`;
  const st = safeT(t);
  assert.equal(st('k', { path: `p${c(0x1b)}`, count: 3 }), 'k:p\\x1b:3');
  assert.equal(st('k'), 'k:undefined:undefined');
});

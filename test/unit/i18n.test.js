import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectLang, createT } from '../../src/i18n/index.js';
import en from '../../src/i18n/en.js';
import pl from '../../src/i18n/pl.js';

const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

function listJs(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listJs(full));
    else if (name.endsWith('.js')) out.push(full);
  }
  return out;
}

const placeholders = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test('detectLang precedence', () => {
  assert.equal(detectLang({ configLang: 'pl', env: { LANG: 'en_US.UTF-8' } }), 'pl');
  assert.equal(detectLang({ configLang: 'en', env: { LANG: 'pl_PL.UTF-8' } }), 'en');
  assert.equal(detectLang({ env: { LC_ALL: 'pl_PL.UTF-8', LANG: 'en_US' } }), 'pl');
  assert.equal(detectLang({ env: { LC_ALL: 'en_US', LANG: 'pl_PL' } }), 'en');
  assert.equal(detectLang({ env: { LANG: 'pl_PL.UTF-8' } }), 'pl');
  assert.equal(detectLang({ env: { LANG: 'de_DE.UTF-8' } }), 'en');
  assert.equal(detectLang({ env: {} }), 'en');
});

test('createT substitutes params', () => {
  const t = createT('en');
  assert.equal(
    t('error.wrong-branch', { current: 'a', expected: 'b' }),
    'Current branch is a, environment requires b.',
  );
  assert.equal(createT('pl')('category.upload'), 'do wgrania');
  assert.equal(t('category.upload'), 'to upload');
});

test('createT falls back to en, then to the key', () => {
  const key = 'test.only-en';
  en[key] = 'only {x}';
  try {
    assert.equal(createT('pl')(key, { x: 1 }), 'only 1');
  } finally {
    delete en[key];
  }
  assert.equal(createT('pl')('no.such.key'), 'no.such.key');
  assert.equal(createT('en')('no.such.key'), 'no.such.key');
});

test('en and pl have the same keys and the same placeholders', () => {
  assert.deepEqual(Object.keys(pl).sort(), Object.keys(en).sort());
  for (const key of Object.keys(en)) {
    assert.deepEqual(placeholders(pl[key]), placeholders(en[key]), key);
  }
});

test('every IhadropError code used in src has error.<code> in en', () => {
  for (const file of listJs(srcDir)) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/new IhadropError\(\s*'([a-z0-9-]+)'/g)) {
      assert.ok(en[`error.${m[1]}`], `missing error.${m[1]} (used in ${file})`);
      assert.ok(pl[`error.${m[1]}`], `missing pl error.${m[1]}`);
    }
  }
});

// en dash (U+2013) and em dash (U+2014), built from code points so this file stays free of them.
const DASHES = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);

test('no en dash or em dash in any message', () => {
  for (const catalog of [en, pl]) {
    for (const [key, value] of Object.entries(catalog)) {
      assert.ok(!DASHES.test(value), key);
    }
  }
});

test('count messages read correctly for 1 (no "1 files")', () => {
  for (const lang of ['en', 'pl']) {
    const t = createT(lang);
    const keys = [
      'scan.hint.fetch', 'log.answer.fetch', 'prompt.scan.fetch-ask', 'scan.fetched', 'scan.fetched.interrupted',
      'log.scan.fetched', 'scan.accept.done', 'scan.unaccept.done',
    ];
    for (const key of keys) {
      const text = t(key, {
        env: 'stage', dir: '/d', answer: 'yes', size: '1 KB', count: 1,
      });
      assert.ok(!/\b1 (flagged|zgłoszon|files|plik)/.test(text), `${lang} ${key}: ${text}`);
    }
  }
  assert.match(createT('en')('scan.hint.fetch', { env: 'e', dir: '/d', count: 1 }), /flagged files: 1/);
  assert.match(createT('pl')('log.answer.fetch', { count: 1, answer: 'tak' }), /\(1\)/);
});

test('cli.usage: command descriptions start in one column in both languages', () => {
  for (const [lang, dict] of [['en', en], ['pl', pl]]) {
    const commands = dict['cli.usage'].split('\n\n')[0].split('\n').slice(1);
    for (const line of commands) {
      const m = /^ {2}(ihadrop.*?) {2,}(\S.*)$/.exec(line);
      assert.ok(m, `${lang}: ${line}`);
      // Commands too long for the column are followed by two spaces only.
      if (m[1].length <= 29) assert.equal(line.indexOf(m[2]), 33, `${lang}: ${line}`);
    }
  }
});

test('prompt.scan.fetch-ask does not repeat its words', () => {
  for (const [lang, word] of [['en', /flagged/g], ['pl', /zgłoszonych/g]]) {
    const text = createT(lang)('prompt.scan.fetch-ask', { count: 3, size: '2 KB' });
    assert.equal(text.match(word).length, 1, `${lang}: ${text}`);
    assert.ok(text.includes('3') && text.includes('2 KB') && text.includes('[y/N]'), `${lang}: ${text}`);
  }
});

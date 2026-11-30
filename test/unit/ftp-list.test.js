import { test } from 'node:test';
import assert from 'node:assert/strict';
import ftp from 'basic-ftp';
import { findEntry, isAsciiPath, statFromInfo } from '../../src/transport/ftp-list.js';

// Real basic-ftp parsing, so the test covers what the library hands us.
const parse = (lines) => ftp.parseList(lines.join('\r\n'));

test('unix LIST: file, dir, symlink, spaces and Polish letters', () => {
  const list = parse([
    'drwxr-xr-x   3 user group   4096 Nov 17 10:00 .',
    'drwxr-xr-x   9 user group   4096 Nov 17 10:00 ..',
    '-rw-r--r--   1 user group   1234 Nov 17 10:00 zażółć gęślą.txt',
    'drwxr-xr-x   2 user group   4096 Nov 17 10:00 my dir',
    'lrwxrwxrwx   1 user group     11 Nov 17 10:00 link -> target.txt',
    '-rwxr-x---   1 user group      7 Nov 17 10:00 run.sh',
  ]);
  assert.deepEqual(statFromInfo(findEntry(list, 'zażółć gęślą.txt')), { type: 'file', mode: 0o644, size: 1234 });
  assert.deepEqual(statFromInfo(findEntry(list, 'my dir')), { type: 'dir', mode: 0o755, size: 4096 });
  assert.equal(statFromInfo(findEntry(list, 'link')).type, 'other');
  assert.equal(statFromInfo(findEntry(list, 'run.sh')).mode, 0o750);
  assert.equal(findEntry(list, 'target.txt'), null);
});

test('MLSD with unix.mode gives the mode', () => {
  const list = parse(['type=file;size=5;modify=20261117100000;UNIX.mode=0755; run.sh']);
  assert.deepEqual(statFromInfo(findEntry(list, 'run.sh')), { type: 'file', mode: 0o755, size: 5 });
});

test('MLSD without unix.mode: mode is null', () => {
  const list = parse(['type=file;size=5;modify=20261117100000; a.txt', 'type=dir;modify=20261117100000; sub']);
  assert.deepEqual(statFromInfo(findEntry(list, 'a.txt')), { type: 'file', mode: null, size: 5 });
  assert.equal(statFromInfo(findEntry(list, 'sub')).type, 'dir');
});

test('missing name is null; . and .. never match', () => {
  const list = parse([
    'drwxr-xr-x   3 user group   4096 Nov 17 10:00 .',
    'drwxr-xr-x   9 user group   4096 Nov 17 10:00 ..',
  ]);
  assert.equal(findEntry(list, 'nope'), null);
  assert.equal(findEntry(list, '.'), null);
  assert.equal(findEntry(list, '..'), null);
});

test('isAsciiPath: printable ASCII only', () => {
  assert.equal(isAsciiPath('/www/a b.txt'), true);
  assert.equal(isAsciiPath('/www/zażółć.txt'), false);
  assert.equal(isAsciiPath('/www/tab\there'), false);
});

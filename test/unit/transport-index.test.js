import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createConnect } from '../../src/transport/index.js';
import { createAnswersUi } from '../../src/cli/ui-answers.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';
import { createT } from '../../src/i18n/index.js';

const env = (protocol, over = {}) => ({
  host: 'h.example.com', port: protocol === 'sftp' ? 22 : 21, protocol, username: 'deploy',
  privateKey: '/k', password: 'pw', connections: 3, ...over,
});

test('createConnect dispatches by protocol', async () => {
  const seen = [];
  const connectors = {
    sftp: async (args) => seen.push(['sftp', args]),
    ftp: async (args) => seen.push(['ftp', args]),
  };
  const connect = createConnect({ homeDir: '/home/u', env: {}, platform: 'linux', connectors });
  await connect(env('sftp'), {});
  await connect(env('ftps', { passwordFile: '/home/u/.config/ihadrop/shop.json' }), {});
  await connect(env('ftp', { connections: 1 }), {});
  assert.deepEqual(seen.map(([k]) => k), ['sftp', 'ftp', 'ftp']);
  assert.equal(seen[0][1].knownHostsPath, path.join('/home/u', '.ssh', 'known_hosts'));
  const ftps = seen[1][1];
  assert.equal(ftps.protocol, 'ftps');
  assert.equal(ftps.password, 'pw');
  assert.equal(ftps.passwordFile, '/home/u/.config/ihadrop/shop.json');
  assert.equal(ftps.connections, 3);
  assert.equal(ftps.certsPath, path.join('/home/u', '.config', 'ihadrop', 'known_certs'));
  assert.equal(seen[2][1].connections, 1);
});

test('answers UI: notice writes a line; a certificate is accepted by its fingerprint', async () => {
  let out = '';
  const ui = createAnswersUi({ hostKeyFingerprint: 'SHA256:cert' }, { output: { write: (s) => { out += s; } }, t: createT('en') });
  ui.notice({ code: 'ftp-plain', params: { host: 'h.example.com' } });
  assert.ok(out.includes(createT('en')('notice.ftp-plain', { host: 'h.example.com' })));
  assert.equal(await ui.confirmHostKey({ keyType: 'tls-cert', fingerprint: 'SHA256:cert' }), true);
  assert.equal(await ui.confirmHostKey({ keyType: 'tls-cert', fingerprint: 'SHA256:other' }), false);
});

test('scripted UI records notices', () => {
  const ui = createScriptedUi();
  ui.notice({ code: 'ftp-plain', params: {} });
  assert.deepEqual(ui.calls.at(-1), ['notice', { code: 'ftp-plain', params: {} }]);
});

test('passwordCommand reaches both connectors', async () => {
  const seen = [];
  const connectors = {
    sftp: async (args) => seen.push(args),
    ftp: async (args) => seen.push(args),
  };
  const connect = createConnect({ homeDir: '/home/u', env: {}, platform: 'linux', connectors });
  const passwordCommand = ['pass', 'show', 'example'];
  await connect(env('sftp', { passwordCommand }), {});
  await connect(env('ftps', { password: undefined, passwordCommand }), {});
  assert.deepEqual(seen.map((a) => a.passwordCommand), [passwordCommand, passwordCommand]);
});

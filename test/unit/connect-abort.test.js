import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { connectSftp } from '../../src/transport/sftp.js';
import { connectOrAbort } from '../../src/engine/execute.js';
import { IhadropError } from '../../src/errors.js';

function hangingClient() {
  const client = Object.assign(new EventEmitter(), {
    destroyed: 0,
    connect() {}, // never answers: a server that stalls
    destroy() {
      client.destroyed += 1;
    },
    end() {},
  });
  return client;
}

const options = (extra) => ({
  host: '127.0.0.1', port: 2222, username: 'deploy', knownHostsPath: '/nonexistent/ihadrop/known_hosts',
  ui: {}, env: {}, platform: 'linux', ...extra,
});

test('an abort signal ends a pending connection attempt at once', async () => {
  const timeouts = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const before = timeouts();
  const client = hangingClient();
  const ac = new AbortController();
  const pending = connectSftp(options({ signal: ac.signal, createClient: () => client }));
  setImmediate(() => ac.abort());
  await assert.rejects(pending, (e) => e instanceof IhadropError && e.code === 'aborted');
  assert.equal(client.destroyed, 1);
  assert.equal(timeouts(), before, 'the connect timer must not stay armed');
});

test('an already aborted signal never opens a connection', async () => {
  const ac = new AbortController();
  ac.abort();
  let created = 0;
  await assert.rejects(
    connectSftp(options({ signal: ac.signal, createClient: () => { created += 1; return hangingClient(); } })),
    (e) => e.code === 'aborted',
  );
  assert.equal(created, 0);
});

test('connectOrAbort: null after an abort, other failures propagate, the signal is passed on', async () => {
  const ac = new AbortController();
  let seen;
  const transport = {};
  assert.equal(await connectOrAbort(async (_env, _ui, opts) => { seen = opts; return transport; }, {}, {}, ac.signal), transport);
  assert.equal(seen.signal, ac.signal);
  await assert.rejects(connectOrAbort(async () => { throw new IhadropError('auth-failed'); }, {}, {}, ac.signal), (e) => e.code === 'auth-failed');
  ac.abort();
  assert.equal(await connectOrAbort(async () => { throw new IhadropError('auth-failed'); }, {}, {}, ac.signal), null);
});

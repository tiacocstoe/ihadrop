import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IhadropError } from '../../src/errors.js';
import { probeConnection } from '../../src/wizard/probe.js';
import { createMemoryTransport } from '../helpers/memory-transport.js';

const envConfig = { protocol: 'sftp', host: 'example.com', webroot: '/var/www/example' };

function withTransport(transport) {
  let closed = 0;
  const wrapped = { ...transport, async close() { closed += 1; } };
  return { connect: async () => wrapped, closedCount: () => closed };
}

test('webroot with index.php is ok', async () => {
  const t = createMemoryTransport({ files: { '/var/www/example/index.php': '<?php' } });
  const c = withTransport(t);
  const res = await probeConnection({ connect: c.connect, envConfig });
  assert.deepEqual(res, { ok: true, webroot: 'ok', indexPhp: true });
  assert.equal(c.closedCount(), 1);
  assert.deepEqual(t.ops, []);
});

test('webroot without index.php', async () => {
  const t = createMemoryTransport({ dirs: ['/var/www/example'] });
  const res = await probeConnection({ connect: withTransport(t).connect, envConfig });
  assert.deepEqual(res, { ok: true, webroot: 'ok', indexPhp: false });
});

test('webroot that is a file is not-dir', async () => {
  const t = createMemoryTransport({ files: { '/var/www/example': 'x' } });
  const res = await probeConnection({ connect: withTransport(t).connect, envConfig });
  assert.deepEqual(res, { ok: true, webroot: 'not-dir', indexPhp: false });
});

test('missing webroot', async () => {
  const t = createMemoryTransport();
  const res = await probeConnection({ connect: withTransport(t).connect, envConfig });
  assert.deepEqual(res, { ok: true, webroot: 'missing', indexPhp: false });
});

test('only stat is called on the transport', async () => {
  const t = createMemoryTransport({ files: { '/var/www/example/index.php': '' } });
  const calls = [];
  const spy = new Proxy(t, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== 'function') return v;
      return (...args) => { calls.push(String(prop)); return v.apply(target, args); };
    },
  });
  await probeConnection({ connect: async () => spy, envConfig });
  assert.deepEqual([...new Set(calls)].sort(), ['close', 'stat']);
});

for (const [code, kind] of [
  ['host-key-rejected', 'host-key'],
  ['host-key-changed', 'host-key'],
  ['host-key-type-unknown', 'host-key'],
  ['cert-rejected', 'host-key'],
  ['cert-changed', 'host-key'],
  ['ftp-auth-failed', 'connect'],
  ['aborted', 'aborted'],
]) {
  test(`connect error ${code} gives kind ${kind}`, async () => {
    const error = new IhadropError(code);
    const res = await probeConnection({ connect: async () => { throw error; }, envConfig });
    assert.deepEqual(res, { ok: false, kind, error });
  });
}

test('a plain error is wrapped as connect-failed with host and port', async () => {
  const res = await probeConnection({
    connect: async () => { throw new Error('boom'); },
    envConfig: { ...envConfig, port: 2222 },
  });
  assert.equal(res.error.code, 'connect-failed');
  assert.deepEqual(res.error.params, { host: 'example.com', port: 2222, detail: 'boom' });
});

test('aborted signal gives kind aborted whatever the error', async () => {
  const ac = new AbortController();
  ac.abort();
  const error = new IhadropError('connect-failed');
  const res = await probeConnection({ connect: async () => { throw error; }, envConfig, signal: ac.signal });
  assert.equal(res.kind, 'aborted');
});

test('transport is closed when stat fails', async () => {
  const t = createMemoryTransport({ statErrors: { '/var/www/example': 'EACCES' } });
  const c = withTransport(t);
  const res = await probeConnection({ connect: c.connect, envConfig });
  assert.equal(res.ok, false);
  assert.equal(res.kind, 'connect');
  assert.equal(c.closedCount(), 1);
});

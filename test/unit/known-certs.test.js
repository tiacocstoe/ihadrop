import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { appendKnownCert, certVerdict, readKnownCerts } from '../../src/transport/known-certs.js';

const NOW = new Date('2026-11-17T12:00:00Z');
const cert = (over = {}) => ({
  fingerprint: 'SHA256:aaaa',
  subjectNames: ['ssd5.example.net'],
  validTo: new Date('2027-01-01T00:00:00Z'),
  ...over,
});
const tls = (over = {}) => ({
  host: 'shop.example.com', port: 21, authorized: false, authorizationError: null, cert: cert(), now: NOW, ...over,
});

test('trusted chain with a matching name is ok without any entry', () => {
  assert.deepEqual(certVerdict(tls({ authorized: true }), ''), { kind: 'ok' });
});

test('trusted chain, name mismatch: asks and remembers the name', () => {
  const v = certVerdict(tls({ authorizationError: 'ERR_TLS_CERT_ALTNAME_INVALID' }), '');
  assert.equal(v.kind, 'ask');
  assert.deepEqual(v.remember, { host: 'shop.example.com', port: 21, name: 'ssd5.example.net' });
});

test('remembered name survives a renewed certificate (new fingerprint)', () => {
  const known = 'shop.example.com:21 name ssd5.example.net\n';
  const v = certVerdict(tls({ authorizationError: 'ERR_TLS_CERT_ALTNAME_INVALID', cert: cert({ fingerprint: 'SHA256:new' }) }), known);
  assert.deepEqual(v, { kind: 'ok' });
});

test('remembered name, certificate for another name: changed (hard stop)', () => {
  const known = 'shop.example.com:21 name ssd5.example.net\n';
  const v = certVerdict(tls({ authorizationError: 'ERR_TLS_CERT_ALTNAME_INVALID', cert: cert({ subjectNames: ['evil.example.org'] }) }), known);
  assert.deepEqual(v, { kind: 'changed' });
});

test('host pinned by fingerprint, now a publicly trusted cert for another name: changed, not a question', () => {
  const known = 'shop.example.com:21 sha256 SHA256:selfsigned\n';
  const v = certVerdict(tls({ authorizationError: 'ERR_TLS_CERT_ALTNAME_INVALID', cert: cert({ subjectNames: ['attacker.example.org'] }) }), known);
  assert.deepEqual(v, { kind: 'changed' });
});

test('host remembered by name, now a self-signed cert: changed, not a question', () => {
  const known = 'shop.example.com:21 name ssd5.example.net\n';
  const v = certVerdict(tls({ authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT' }), known);
  assert.deepEqual(v, { kind: 'changed' });
});

test('a fully trusted certificate with the right name is ok even when another entry exists', () => {
  const known = 'shop.example.com:21 sha256 SHA256:selfsigned\n';
  assert.deepEqual(certVerdict(tls({ authorized: true }), known), { kind: 'ok' });
});

test('a name entry for another port does not count', () => {
  const known = 'shop.example.com:990 name ssd5.example.net\n';
  assert.equal(certVerdict(tls({ authorizationError: 'ERR_TLS_CERT_ALTNAME_INVALID' }), known).kind, 'ask');
});

test('untrusted chain: asks and remembers the fingerprint', () => {
  const v = certVerdict(tls({ authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT' }), '');
  assert.equal(v.kind, 'ask');
  assert.deepEqual(v.remember, { host: 'shop.example.com', port: 21, fingerprint: 'SHA256:aaaa' });
});

test('untrusted chain, remembered fingerprint matches: ok', () => {
  const known = 'shop.example.com:21 sha256 SHA256:aaaa\n';
  assert.deepEqual(certVerdict(tls({ authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT' }), known), { kind: 'ok' });
});

test('untrusted chain, another fingerprint than remembered: changed', () => {
  const known = 'shop.example.com:21 sha256 SHA256:old\n';
  assert.deepEqual(certVerdict(tls({ authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT' }), known), { kind: 'changed' });
});

test('remembered self-signed certificate past its date: ok-expired', () => {
  const known = 'shop.example.com:21 sha256 SHA256:aaaa\n';
  const expired = cert({ validTo: new Date('2026-01-01T00:00:00Z') });
  assert.deepEqual(certVerdict(tls({ authorizationError: 'CERT_HAS_EXPIRED', cert: expired }), known), { kind: 'ok-expired' });
  assert.deepEqual(certVerdict(tls({ authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT', cert: expired }), known), { kind: 'ok-expired' });
});

test('expired certificate that is not remembered: ask every time, nothing remembered', () => {
  const expired = cert({ validTo: new Date('2026-01-01T00:00:00Z') });
  assert.deepEqual(certVerdict(tls({ authorizationError: 'CERT_HAS_EXPIRED', cert: expired }), ''), { kind: 'ask-each-time' });
});

test('comments and blank lines are ignored', () => {
  const known = '# accepted certificates\n\nshop.example.com:21 sha256 SHA256:aaaa\n';
  assert.deepEqual(certVerdict(tls({ authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT' }), known), { kind: 'ok' });
});

test('append creates the file with mode 0600 and round-trips', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ihadrop-certs-'));
  try {
    const file = path.join(dir, 'sub', 'known_certs');
    assert.equal(await readKnownCerts(file), '');
    await appendKnownCert(file, { host: 'shop.example.com', port: 21, fingerprint: 'SHA256:aaaa' });
    await appendKnownCert(file, { host: 'other.example.com', port: 2121, name: 'ssd5.example.net' });
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
    const text = await readKnownCerts(file);
    assert.equal(text, await readFile(file, 'utf8'));
    assert.deepEqual(certVerdict(tls({ authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT' }), text), { kind: 'ok' });
    assert.deepEqual(certVerdict(tls({
      host: 'other.example.com', port: 2121, authorizationError: 'ERR_TLS_CERT_ALTNAME_INVALID',
    }), text), { kind: 'ok' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

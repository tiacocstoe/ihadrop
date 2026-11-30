import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  fingerprint, formatEntry, hasHashedEntries, hostKeyAlgorithms, hostPattern, keyTypeOf, knownKeyTypes, lookupHostKey,
  serverHostKeyRestriction,
} from '../../src/transport/known-hosts.js';
import { IhadropError } from '../../src/errors.js';

/** Builds an SSH public key blob: string type + string payload. */
function blob(type, payload) {
  const t = Buffer.from(type);
  const p = Buffer.from(payload);
  const out = Buffer.alloc(8 + t.length + p.length);
  out.writeUInt32BE(t.length, 0);
  t.copy(out, 4);
  out.writeUInt32BE(p.length, 4 + t.length);
  p.copy(out, 8 + t.length);
  return out;
}

const ED_A = blob('ssh-ed25519', 'a'.repeat(32)).toString('base64');
const ED_B = blob('ssh-ed25519', 'b'.repeat(32)).toString('base64');
const RSA = blob('ssh-rsa', 'r'.repeat(64)).toString('base64');

function hashed(pattern) {
  const salt = randomBytes(20);
  const mac = createHmac('sha1', salt).update(pattern).digest();
  return `|1|${salt.toString('base64')}|${mac.toString('base64')}`;
}

test('hostPattern uses bare host for port 22 and [host]:port otherwise', () => {
  assert.equal(hostPattern('example.com', 22), 'example.com');
  assert.equal(hostPattern('example.com', 2222), '[example.com]:2222');
});

test('keyTypeOf reads the first SSH string of the blob', () => {
  assert.equal(keyTypeOf(Buffer.from(ED_A, 'base64')), 'ssh-ed25519');
  assert.equal(keyTypeOf(Buffer.from(RSA, 'base64')), 'ssh-rsa');
});

test('plain, comma-listed and [host]:port entries match', () => {
  assert.equal(lookupHostKey(`example.com ssh-ed25519 ${ED_A}\n`, 'example.com', 22, 'ssh-ed25519', ED_A), 'match');
  const listed = `# comment\n\nother.example.com,example.com,192.0.2.1 ssh-ed25519 ${ED_A} user@box\n`;
  assert.equal(lookupHostKey(listed, 'example.com', 22, 'ssh-ed25519', ED_A), 'match');
  assert.equal(lookupHostKey(listed, '192.0.2.1', 22, 'ssh-ed25519', ED_A), 'match');
  const ported = `[example.com]:2222 ssh-ed25519 ${ED_A}\n`;
  assert.equal(lookupHostKey(ported, 'example.com', 2222, 'ssh-ed25519', ED_A), 'match');
  // a bare entry does not cover a non-standard port, nor the other way round
  assert.equal(lookupHostKey(`example.com ssh-ed25519 ${ED_A}\n`, 'example.com', 2222, 'ssh-ed25519', ED_A), 'unknown');
  assert.equal(lookupHostKey(ported, 'example.com', 22, 'ssh-ed25519', ED_A), 'unknown');
  assert.equal(lookupHostKey(listed, 'example.org', 22, 'ssh-ed25519', ED_A), 'unknown');
  assert.equal(lookupHostKey('', 'example.com', 22, 'ssh-ed25519', ED_A), 'unknown');
});

test('wildcard and negated patterns', () => {
  const text = `*.example.com,!bad.example.com ssh-ed25519 ${ED_A}\n`;
  assert.equal(lookupHostKey(text, 'www.example.com', 22, 'ssh-ed25519', ED_A), 'match');
  assert.equal(lookupHostKey(text, 'bad.example.com', 22, 'ssh-ed25519', ED_B), 'unknown');
  assert.equal(lookupHostKey(text, 'www.example.com', 22, 'ssh-ed25519', ED_B), 'mismatch');
});

test('hashed |1| entry matches', () => {
  const text = `${hashed('example.com')} ssh-ed25519 ${ED_A}\n${hashed('[example.com]:2222')} ssh-ed25519 ${ED_B}\n`;
  assert.equal(lookupHostKey(text, 'example.com', 22, 'ssh-ed25519', ED_A), 'match');
  assert.equal(lookupHostKey(text, 'example.com', 2222, 'ssh-ed25519', ED_B), 'match');
  assert.equal(lookupHostKey(text, 'example.com', 2222, 'ssh-ed25519', ED_A), 'mismatch');
  assert.equal(lookupHostKey(text, 'example.org', 22, 'ssh-ed25519', ED_A), 'unknown');
});

test('same type different key is mismatch; other type only is unknown', () => {
  const text = `example.com ssh-ed25519 ${ED_A}\n`;
  assert.equal(lookupHostKey(text, 'example.com', 22, 'ssh-ed25519', ED_B), 'mismatch');
  assert.equal(lookupHostKey(`example.com ssh-rsa ${RSA}\n`, 'example.com', 22, 'ssh-ed25519', ED_A), 'unknown');
  // several keys of one type: any matching one is enough
  const two = `example.com ssh-ed25519 ${ED_B}\nexample.com ssh-ed25519 ${ED_A}\n`;
  assert.equal(lookupHostKey(two, 'example.com', 22, 'ssh-ed25519', ED_A), 'match');
});

test('@revoked entry yields mismatch, @cert-authority is ignored', () => {
  const text = `example.com ssh-ed25519 ${ED_A}\n@revoked example.com ssh-ed25519 ${ED_A}\n`;
  assert.equal(lookupHostKey(text, 'example.com', 22, 'ssh-ed25519', ED_A), 'mismatch');
  const revokedOther = `example.com ssh-ed25519 ${ED_A}\n@revoked example.com ssh-ed25519 ${ED_B}\n`;
  assert.equal(lookupHostKey(revokedOther, 'example.com', 22, 'ssh-ed25519', ED_A), 'match');
  const ca = `@cert-authority example.com ssh-ed25519 ${ED_B}\n`;
  assert.equal(lookupHostKey(ca, 'example.com', 22, 'ssh-ed25519', ED_A), 'unknown');
});

test('host names are case-insensitive, also for hashed entries', () => {
  assert.equal(hostPattern('Example.COM', 22), 'example.com');
  assert.equal(hostPattern('Example.COM', 2222), '[example.com]:2222');
  const hashedText = `${hashed('example.com')} ssh-ed25519 ${ED_A}\n`;
  assert.equal(lookupHostKey(hashedText, 'Example.com', 22, 'ssh-ed25519', ED_B), 'mismatch');
  assert.equal(lookupHostKey(hashedText, 'Example.com', 22, 'ssh-ed25519', ED_A), 'match');
  const plainText = `example.com ssh-ed25519 ${ED_A}\n`;
  assert.equal(lookupHostKey(plainText, 'Example.com', 22, 'ssh-ed25519', ED_B), 'mismatch');
  assert.equal(formatEntry('Example.com', 22, 'ssh-ed25519', ED_A), `example.com ssh-ed25519 ${ED_A}`);
});

test('fingerprint format SHA256 without padding', () => {
  const key = Buffer.from(ED_A, 'base64');
  const expected = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
  assert.equal(fingerprint(key), expected);
  assert.match(fingerprint(key), /^SHA256:[A-Za-z0-9+/]{43}$/);
});

test('a hashed entry hides the host and still matches; hashed files are detected', () => {
  const line = formatEntry('Example.com', 2222, 'ssh-ed25519', ED_A, { hashed: true });
  assert.match(line, /^\|1\|[A-Za-z0-9+/=]+\|[A-Za-z0-9+/=]+ ssh-ed25519 /);
  assert.ok(!line.includes('example.com'));
  assert.equal(lookupHostKey(line, 'example.com', 2222, 'ssh-ed25519', ED_A), 'match');
  assert.equal(lookupHostKey(line, 'example.com', 22, 'ssh-ed25519', ED_A), 'unknown');
  assert.notEqual(line, formatEntry('Example.com', 2222, 'ssh-ed25519', ED_A, { hashed: true })); // fresh salt
  assert.equal(hasHashedEntries(`# c\n${line}\n`), true);
  assert.equal(hasHashedEntries(`example.com ssh-ed25519 ${ED_A}\n`), false);
  assert.equal(hasHashedEntries(''), false);
});

test('formatEntry round-trips through lookupHostKey', () => {
  const line = formatEntry('example.com', 2222, 'ssh-ed25519', ED_A);
  assert.equal(line, `[example.com]:2222 ssh-ed25519 ${ED_A}`);
  assert.equal(lookupHostKey(`${line}\n`, 'example.com', 2222, 'ssh-ed25519', ED_A), 'match');
});

test('knownKeyTypes lists the key types known for the host, ignoring revoked, CA and other hosts', () => {
  const text = [
    `example.com ssh-rsa ${RSA}`,
    `# example.com ecdsa-sha2-nistp256 AAAA`,
    `@revoked example.com ecdsa-sha2-nistp384 AAAA`,
    `@cert-authority example.com ecdsa-sha2-nistp521 AAAA`,
    `other.example.com ssh-ed25519 ${ED_A}`,
    `${hashed('example.com')} ssh-ed25519 ${ED_B}`,
    `example.com ssh-rsa ${RSA}`,
    `[example.com]:2222 ssh-dss AAAA`,
  ].join('\n');
  assert.deepEqual(knownKeyTypes(text, 'example.com', 22), ['ssh-rsa', 'ssh-ed25519']);
  assert.deepEqual(knownKeyTypes(text, 'example.com', 2222), ['ssh-dss']);
  assert.deepEqual(knownKeyTypes(text, 'new.example.com', 22), []);
  assert.deepEqual(knownKeyTypes('', 'example.com', 22), []);
});

test('hostKeyAlgorithms maps known_hosts key types to ssh2 server host key algorithms', () => {
  assert.deepEqual(hostKeyAlgorithms(['ssh-ed25519']), ['ssh-ed25519']);
  assert.deepEqual(hostKeyAlgorithms(['ssh-rsa']), ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa']);
  assert.deepEqual(
    hostKeyAlgorithms(['ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521']),
    ['ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521'],
  );
  assert.deepEqual(hostKeyAlgorithms(['ssh-dss']), ['ssh-dss']);
  assert.deepEqual(hostKeyAlgorithms(['ssh-rsa', 'ssh-ed25519']), ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa', 'ssh-ed25519']);
  // types ssh2 cannot verify are dropped (the caller then refuses to connect)
  assert.deepEqual(hostKeyAlgorithms(['sk-ssh-ed25519@openssh.com']), []);
  assert.deepEqual(hostKeyAlgorithms([]), []);
});

test('serverHostKeyRestriction: null for an unknown host, known algorithms otherwise, hard stop when none usable', () => {
  assert.equal(serverHostKeyRestriction('', 'example.com', 22), null);
  assert.deepEqual(
    serverHostKeyRestriction(`example.com ssh-rsa ${RSA}\n`, 'example.com', 22),
    ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'],
  );
  assert.throws(
    () => serverHostKeyRestriction('example.com sk-ssh-ed25519@openssh.com AAAA\n', 'example.com', 22),
    (err) => err instanceof IhadropError && err.code === 'host-key-type-unknown'
      && err.params.host === 'example.com' && err.params.types === 'sk-ssh-ed25519@openssh.com',
  );
});

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { IhadropError } from '../errors.js';

// known_hosts key type -> ssh2 server host key algorithms that prove it.
const ALGORITHMS_BY_KEY_TYPE = {
  'ssh-ed25519': ['ssh-ed25519'],
  'ecdsa-sha2-nistp256': ['ecdsa-sha2-nistp256'],
  'ecdsa-sha2-nistp384': ['ecdsa-sha2-nistp384'],
  'ecdsa-sha2-nistp521': ['ecdsa-sha2-nistp521'],
  'ssh-rsa': ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'],
  'ssh-dss': ['ssh-dss'],
};

/**
 * known_hosts host pattern (lowercase): bare host for port 22, `[host]:port` otherwise.
 * @param {string} host
 * @param {number} port
 */
export function hostPattern(host, port) {
  // OpenSSH lowercases host names before hashing and comparing.
  const h = host.toLowerCase();
  return port === 22 ? h : `[${h}]:${port}`;
}

/**
 * Key type of an SSH public key blob (its first SSH string).
 * @param {Buffer} keyBuf
 */
export function keyTypeOf(keyBuf) {
  const len = keyBuf.readUInt32BE(0);
  return keyBuf.subarray(4, 4 + len).toString('latin1');
}

/**
 * OpenSSH style fingerprint: `SHA256:` + unpadded base64.
 * @param {Buffer} keyBuf
 */
export function fingerprint(keyBuf) {
  return `SHA256:${createHash('sha256').update(keyBuf).digest('base64').replace(/=+$/, '')}`;
}

/**
 * @param {{ hashed?: boolean, salt?: Buffer }} [opts] hashed: write the host
 *   as `|1|salt|hmac` like OpenSSH's HashKnownHosts (salt: tests only)
 * @returns {string} the known_hosts line for this host and key (no newline)
 */
export function formatEntry(host, port, keyType, keyB64, { hashed = false, salt = randomBytes(20) } = {}) {
  const pattern = hostPattern(host, port);
  if (!hashed) return `${pattern} ${keyType} ${keyB64}`;
  const hmac = createHmac('sha1', salt).update(pattern).digest('base64');
  return `|1|${salt.toString('base64')}|${hmac} ${keyType} ${keyB64}`;
}

/** Does this known_hosts content contain hashed host entries? */
export function hasHashedEntries(text) {
  return text.split(/\r?\n/).some((line) => line.trimStart().startsWith('|1|'));
}

function globMatch(glob, value) {
  const re = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${re}$`, 'i').test(value);
}

function hashedMatch(entry, pattern) {
  const parts = entry.split('|'); // ['', '1', salt, hmac]
  if (parts.length !== 4 || parts[1] !== '1') return false;
  const salt = Buffer.from(parts[2], 'base64');
  const expected = Buffer.from(parts[3], 'base64');
  const actual = createHmac('sha1', salt).update(pattern).digest();
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Does the hosts field of a known_hosts line cover this pattern? */
function hostsMatch(field, pattern) {
  if (field.startsWith('|')) return hashedMatch(field, pattern);
  let matched = false;
  for (const entry of field.split(',')) {
    if (entry.startsWith('!')) {
      if (globMatch(entry.slice(1), pattern)) return false;
    } else if (globMatch(entry, pattern)) {
      matched = true;
    }
  }
  return matched;
}

/** Plain (non-comment, non-CA, non-revoked) entries of known_hosts covering the pattern. */
function* plainEntries(text, pattern) {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const fields = line.split(/\s+/);
    if (fields[0].startsWith('@') || fields.length < 3) continue;
    const [hosts, type, key] = fields;
    if (hostsMatch(hosts, pattern)) yield { type, key };
  }
}

/**
 * Key types known_hosts trusts for this host (unique, in file order).
 * @returns {string[]}
 */
export function knownKeyTypes(text, host, port) {
  const types = [];
  for (const { type } of plainEntries(text, hostPattern(host, port))) {
    if (!types.includes(type)) types.push(type);
  }
  return types;
}

/**
 * ssh2 `algorithms.serverHostKey` list for the given known key types; types
 * ssh2 cannot verify are dropped.
 * @param {string[]} types
 */
export function hostKeyAlgorithms(types) {
  return types.flatMap((type) => ALGORITHMS_BY_KEY_TYPE[type] ?? []);
}

/**
 * Like OpenSSH: a host known with some key types may only prove itself with
 * one of them, so a changed key can never pass as "unknown type, ask the
 * user". Null for a host without entries (the user confirms a new key).
 * Throws `host-key-type-unknown` when the host has entries but none of them
 * can be verified.
 * @returns {string[]|null}
 */
export function serverHostKeyRestriction(text, host, port) {
  const types = knownKeyTypes(text, host, port);
  if (types.length === 0) return null;
  const algorithms = hostKeyAlgorithms(types);
  if (algorithms.length === 0) throw new IhadropError('host-key-type-unknown', { host, types: types.join(', ') });
  return algorithms;
}

/**
 * Looks the server key up in known_hosts content. A revoked matching key or a
 * different key of the same type for this host is a mismatch; a key of
 * another type only is unknown.
 *
 * @param {string} text known_hosts content
 * @returns {'match'|'mismatch'|'unknown'}
 */
export function lookupHostKey(text, host, port, keyType, keyB64) {
  const pattern = hostPattern(host, port);
  let match = false;
  let mismatch = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const fields = line.split(/\s+/);
    let marker = null;
    if (fields[0].startsWith('@')) marker = fields.shift();
    if (marker === '@cert-authority' || fields.length < 3) continue;
    const [hosts, type, key] = fields;
    if (!hostsMatch(hosts, pattern)) continue;
    if (marker === '@revoked') {
      if (type === keyType && key === keyB64) return 'mismatch';
      continue;
    }
    if (marker !== null || type !== keyType) continue;
    if (key === keyB64) match = true;
    else mismatch = true;
  }
  if (match) return 'match';
  return mismatch ? 'mismatch' : 'unknown';
}

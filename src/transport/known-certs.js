import { mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';

// Node's code when the chain is trusted but the certificate is for another name.
const NAME_MISMATCH = 'ERR_TLS_CERT_ALTNAME_INVALID';
const EXPIRED = 'CERT_HAS_EXPIRED';

/** Parses `known_certs`: `host:port name <name>` / `host:port sha256 <fingerprint>`. */
function entriesFor(knownText, host, port) {
  const key = `${host}:${port}`;
  const names = [];
  const fingerprints = [];
  for (const raw of knownText.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const [k, kind, value] = line.split(/\s+/);
    if (k !== key || value === undefined) continue;
    if (kind === 'name') names.push(value);
    else if (kind === 'sha256') fingerprints.push(value);
  }
  return { names, fingerprints };
}

/**
 * What to do with the certificate an FTPS server presented.
 * - trusted chain and matching name: `ok`;
 * - trusted chain, only the name differs: a remembered accepted name lets
 *   renewals through;
 * - untrusted chain (self-signed, unknown CA): a remembered fingerprint lets
 *   it through (`ok-expired` past its date);
 * - a host with any remembered entry that none of the above matches:
 *   `changed` (hard stop, never a question);
 * - a host with no entry: `ask` (remembering the name or the fingerprint),
 *   or `ask-each-time` for an expired certificate.
 * @param {{ host: string, port: number, authorized: boolean, authorizationError: string|null,
 *   cert: { fingerprint: string, subjectNames: string[], validTo: Date }, now?: Date }} tls
 * @param {string} knownText content of known_certs ('' when missing)
 * @returns {{ kind: 'ok'|'ok-expired'|'ask'|'ask-each-time'|'changed', remember?: object }}
 */
export function certVerdict({ host, port, authorized, authorizationError, cert, now = new Date() }, knownText) {
  if (authorized) return { kind: 'ok' };
  const { names, fingerprints } = entriesFor(knownText, host, port);
  const expired = authorizationError === EXPIRED || cert.validTo.getTime() < now.getTime();
  const nameOnly = authorizationError === NAME_MISMATCH && !expired;
  if (nameOnly && names.some((n) => cert.subjectNames.includes(n))) return { kind: 'ok' };
  if (fingerprints.includes(cert.fingerprint)) return { kind: expired ? 'ok-expired' : 'ok' };
  // A remembered host whose certificate matches none of its entries is a
  // hard stop: a question would let any other certificate in with one "yes".
  if (names.length + fingerprints.length > 0) return { kind: 'changed' };
  if (nameOnly) return { kind: 'ask', remember: { host, port, name: cert.subjectNames[0] ?? '' } };
  if (expired) return { kind: 'ask-each-time' };
  return { kind: 'ask', remember: { host, port, fingerprint: cert.fingerprint } };
}

/** Content of known_certs, '' when the file does not exist. */
export async function readKnownCerts(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return '';
    throw err;
  }
}

/** Appends one accepted certificate (by name or by fingerprint); creates the file 0600. */
export async function appendKnownCert(file, { host, port, name, fingerprint }) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const line = name !== undefined ? `${host}:${port} name ${name}\n` : `${host}:${port} sha256 ${fingerprint}\n`;
  const fh = await open(file, 'a', 0o600);
  try {
    await fh.appendFile(line, 'utf8');
  } finally {
    await fh.close();
  }
}

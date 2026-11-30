import net from 'node:net';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import ftp from 'basic-ftp';
import { IhadropError } from '../errors.js';
import { findEntry, statFromInfo } from './ftp-list.js';
import { appendKnownCert, certVerdict, readKnownCerts } from './known-certs.js';

const { FTPError } = ftp;

// basic-ftp closes the connection when the server sends nothing for this
// long (control replies and data transfers alike): nothing hangs forever.
export const FTP_TIMEOUT_MS = 30000;

// Replies meaning "the server does not know this command".
const NOT_IMPLEMENTED = new Set([500, 502, 504]);
// Data channel trouble while the control connection lives on.
const DATA_CHANNEL = new Set([425, 426]);

/** Node's colon-hex SHA-256 as `SHA256:<base64>`, like OpenSSH host keys. */
function fingerprintOf(hex) {
  const b64 = Buffer.from(String(hex).replaceAll(':', ''), 'hex').toString('base64').replace(/=+$/, '');
  return `SHA256:${b64}`;
}

function subjectNamesOf(cert) {
  const names = String(cert.subjectaltname ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('DNS:'))
    .map((s) => s.slice(4));
  const cn = cert.subject?.CN;
  if (typeof cn === 'string' && cn !== '' && !names.includes(cn)) names.push(cn);
  return names;
}

function describeName(name) {
  if (!name || typeof name !== 'object') return '';
  return Object.entries(name).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('+') : v}`).join(', ');
}

/**
 * Checks the server certificate on the TLS-upgraded control socket, before
 * any login data is sent. Asks the user when known_certs has no answer.
 * @returns {Promise<string>} the certificate fingerprint
 */
async function verifyCertificate({ socket, host, port, certsPath, ui, trustedCert }) {
  const peer = socket.getPeerCertificate();
  const fingerprint = fingerprintOf(peer.fingerprint256);
  // Accepted by the first connection of this run: the pool's other
  // connections (and reconnects) never ask again. Any other certificate that
  // the system does not fully trust is a hard stop for them, never a
  // question (a prompt there would run outside the engine's question order).
  if (trustedCert !== undefined) {
    if (trustedCert === fingerprint || socket.authorized === true) return fingerprint;
    throw new IhadropError('cert-changed', { host, port, fingerprint, file: certsPath });
  }
  const validTo = new Date(peer.valid_to);
  const cert = { fingerprint, subjectNames: subjectNamesOf(peer), validTo };
  const verdict = certVerdict({
    host, port, authorized: socket.authorized === true, authorizationError: socket.authorizationError ?? null, cert,
  }, await readKnownCerts(certsPath));
  if (verdict.kind === 'ok') return fingerprint;
  if (verdict.kind === 'ok-expired') {
    ui.notice?.({ code: 'cert-expired', params: { host, validTo: peer.valid_to } });
    return fingerprint;
  }
  if (verdict.kind === 'changed') throw new IhadropError('cert-changed', { host, port, fingerprint, file: certsPath });
  const accepted = await ui.confirmHostKey({
    host,
    port,
    keyType: 'tls-cert',
    fingerprint,
    subject: describeName(peer.subject),
    issuer: describeName(peer.issuer),
    validTo: peer.valid_to,
    names: cert.subjectNames.join(', '),
    reason: socket.authorizationError ?? '',
  });
  if (accepted !== true) throw new IhadropError('cert-rejected', { host, port });
  if (verdict.remember) await appendKnownCert(certsPath, verdict.remember);
  return fingerprint;
}

/**
 * basic-ftp opens every data connection with the control connection's TLS
 * options (no CA check, ours is done by hand). A data connection that does
 * not resume the control session must present the very certificate accepted
 * for the control connection; anything else is destroyed before data flows.
 * @param {object} ctx basic-ftp FtpContext (`client.ftp`)
 * @param {string} certFingerprint accepted control certificate
 */
function guardDataChannel(ctx, certFingerprint) {
  const desc = Object.getOwnPropertyDescriptor(ctx, 'dataSocket')
    ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ctx) ?? {}, 'dataSocket');
  let plain = ctx.dataSocket; // test doubles keep a plain property
  const read = desc?.get ? () => desc.get.call(ctx) : () => plain;
  const write = desc?.set ? (s) => desc.set.call(ctx, s) : (s) => {
    plain = s;
  };
  const check = (sock) => {
    if (sock.isSessionReused?.() === true) return; // only the holder of the control session can resume it
    let fingerprint = null;
    try {
      fingerprint = fingerprintOf(sock.getPeerCertificate()?.fingerprint256 ?? '');
    } catch {
      // no certificate: fails the comparison below
    }
    if (fingerprint !== certFingerprint) {
      sock.destroy(new Error('the data connection presented another TLS certificate than the control connection'));
    }
  };
  Object.defineProperty(ctx, 'dataSocket', {
    configurable: true,
    enumerable: true,
    get: read,
    set(sock) {
      write(sock);
      if (sock && typeof sock.getPeerCertificate === 'function') sock.once('secureConnect', () => check(sock));
    },
  });
}

/**
 * Opens one FTP/FTPS control connection: connect, explicit TLS with the
 * certificate check (ftps), login, binary mode. Nothing is sent in clear
 * when `protocol` is ftps: a server without TLS is an error, never a fallback.
 *
 * @param {{ host: string, port: number, protocol: 'ftp'|'ftps', username: string, password: string,
 *   certsPath: string, ui: object, signal?: AbortSignal, trustedCert?: string,
 *   createClient?: () => object }} p
 * @returns {Promise<object>} FtpConn
 */
export async function openFtpConnection({
  host, port, protocol, username, password, certsPath, ui, signal, trustedCert,
  createClient = () => new ftp.Client(FTP_TIMEOUT_MS), tlsTimeoutMs = FTP_TIMEOUT_MS,
}) {
  if (signal?.aborted) throw new IhadropError('aborted');
  const client = createClient();
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => {
      client.close();
      reject(new IhadropError('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => {});

  const setup = async () => {
    let certFingerprint = null;
    try {
      await client.connect(host, port);
    } catch (err) {
      throw new IhadropError('connect-failed', { host, port, detail: err?.message ?? String(err) });
    }
    if (protocol === 'ftps') {
      try {
        // SNI carries host names only (RFC 6066); Node warns about an IP.
        const sni = net.isIP(host) === 0 ? { servername: host } : {};
        // basic-ftp has no time limit on the TLS handshake after AUTH TLS: a
        // silent server would hang the run until Ctrl+C.
        let timer;
        const limit = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`TLS negotiation timed out after ${Math.round(tlsTimeoutMs / 1000)} s`)), tlsTimeoutMs);
        });
        try {
          await Promise.race([client.useTLS({ host, ...sni, rejectUnauthorized: false }), limit]);
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        if (err instanceof FTPError) throw new IhadropError('ftps-unavailable', { host, port, detail: err.message });
        throw new IhadropError('connect-failed', { host, port, detail: err?.message ?? String(err) });
      }
      certFingerprint = await verifyCertificate({ socket: client.ftp.socket, host, port, certsPath, ui, trustedCert });
      guardDataChannel(client.ftp, certFingerprint);
    }
    // plain ftp: the pool warns once per run (connectFtp)
    await client.sendIgnoringError('OPTS UTF8 ON');
    try {
      await client.login(username, password);
    } catch (err) {
      if (err instanceof FTPError) {
        // The reply text only: 530 can mean a wrong password or a connection limit.
        throw Object.assign(new IhadropError('ftp-auth-failed', { host, username, detail: err.message }), { ftpCode: err.code });
      }
      throw new IhadropError('connect-failed', { host, port, detail: err?.message ?? String(err) });
    }
    await client.useDefaultSettings();
    const features = await client.features();
    return wrapConnection(client, { certFingerprint, utf8: features.has('UTF8'), mlst: features.has('MLST') });
  };

  try {
    return await Promise.race([setup(), aborted]);
  } catch (err) {
    client.close();
    if (signal?.aborted) throw new IhadropError('aborted');
    throw err;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Per-connection operations over one basic-ftp client. Exported for tests. */
export function wrapConnection(client, { certFingerprint, utf8, mlst }) {
  const fail = (op, p, err) => {
    if (err instanceof IhadropError) return err;
    return Object.assign(
      new IhadropError('transport-failed', { op, path: p, detail: err?.message ?? String(err) }),
      err instanceof FTPError ? { ftpCode: err.code } : {},
      client.closed ? { linkDown: true } : {},
    );
  };
  // A repeat that cannot do harm: the control connection is alive and the
  // data channel failed (425/426, or a socket/TLS error on it).
  const transient = (err) => {
    if (client.closed) return false;
    if (err instanceof FTPError) return DATA_CHANNEL.has(err.code);
    return /timeout|ECONNRESET|ECONNREFUSED|EPIPE|socket|TLS|data connection/i.test(err?.message ?? '');
  };
  const run = async (op, p, fn, { retry = false } = {}) => {
    if (client.closed) throw fail(op, p, new Error('connection closed'));
    try {
      return await fn();
    } catch (err) {
      if (retry && transient(err)) {
        try {
          return await fn();
        } catch (again) {
          throw fail(op, p, again);
        }
      }
      throw fail(op, p, err);
    }
  };
  // Lists the parent of `p` and finds `p` in it. A parent that cannot be
  // listed is "missing" only when its own parent confirms that.
  const statViaParent = async (p) => {
    const parent = path.posix.dirname(p);
    if (parent === p) return { type: 'dir', mode: null, size: 0 }; // the root
    let list;
    try {
      list = await run('stat', p, () => client.list(parent), { retry: true });
    } catch (err) {
      if (err.ftpCode !== 550) throw err;
      const up = await statViaParent(parent);
      if (up === null || up.type !== 'dir') return null;
      throw err;
    }
    const info = findEntry(list, path.posix.basename(p));
    if (info !== null) return statFromInfo(info);
    // A listing can leave out a file the server has (unreadable directory
    // listed as empty, hidden entries, truncated output): SIZE asks for the
    // file itself, so "missing" is never concluded from the listing alone.
    try {
      const res = await run('stat', p, () => client.send(`SIZE ${p}`));
      const size = Number.parseInt(String(res.message).replace(/^\d{3}\s*/, ''), 10);
      return { type: 'file', mode: null, size: Number.isFinite(size) ? size : 0 };
    } catch (err) {
      if (err.ftpCode === 550 || err.ftpCode === 501) return null;
      throw err;
    }
  };

  const stat = async (p) => {
    if (mlst) {
      try {
        const res = await run('stat', p, () => client.send(`MLST ${p}`));
        const line = String(res.message).split(/\r?\n/).find((l) => l.startsWith(' '));
        if (line !== undefined) {
          const [info] = ftp.parseList(line.trim());
          if (info) return statFromInfo(info);
        }
      } catch (err) {
        // 550 is ambiguous (missing or denied): the parent listing decides.
        if (err.ftpCode !== 550) throw err;
      }
    }
    return statViaParent(p);
  };

  const conn = {
    certFingerprint,
    utf8,
    chmodUnsupported: false,
    get closed() {
      return client.closed === true;
    },
    stat,
    async read(p) {
      if (client.closed) throw fail('read', p, new Error('connection closed'));
      const download = async () => {
        const chunks = [];
        const sink = new Writable({
          write(chunk, _enc, cb) {
            chunks.push(chunk);
            cb();
          },
        });
        await client.downloadTo(sink, p);
        return Buffer.concat(chunks);
      };
      try {
        return await run('read', p, download, { retry: true });
      } catch (err) {
        // 550 for a missing file and for a denied one alike: never call a file missing unchecked.
        if (err.ftpCode === 550 && (await stat(p)) === null) return null;
        throw err;
      }
    },
    async write(p, buf, { mode, exclusive = false } = {}) {
      if (exclusive) {
        throw Object.assign(
          new IhadropError('transport-failed', { op: 'write', path: p, detail: 'exclusive create is not available over FTP' }),
          { created: false },
        );
      }
      await run('write', p, () => client.uploadFrom(Readable.from([buf]), p), { retry: true });
      if (Number.isInteger(mode)) await conn.chmod(p, mode);
    },
    remove(p) {
      return run('remove', p, () => client.remove(p));
    },
    async chmod(p, mode) {
      if (conn.chmodUnsupported) return;
      try {
        await run('chmod', p, () => client.send(`SITE CHMOD ${mode.toString(8)} ${p}`));
      } catch (err) {
        if (NOT_IMPLEMENTED.has(err.ftpCode)) {
          conn.chmodUnsupported = true;
          return;
        }
        throw err;
      }
    },
    async rename(from, to) {
      // RNFR and RNTO apart: only a refused RNTO (the source was accepted)
      // can mean "the target exists"; a refused RNFR is a plain error.
      await run('rename', from, () => client.send(`RNFR ${from}`));
      try {
        await run('rename', from, () => client.send(`RNTO ${to}`));
      } catch (err) {
        if (err.ftpCode >= 450 && err.ftpCode < 600 && !err.linkDown) {
          let exists = false;
          try {
            exists = (await stat(to)) !== null;
          } catch {
            // unknown: not marked, the rename error stands
          }
          if (exists) err.cannotOverwrite = true;
        }
        throw err;
      }
    },
    mkdir(p) {
      return run('mkdirp', p, () => client.send(`MKD ${p}`));
    },
    noop() {
      return run('noop', '', () => client.send('NOOP'));
    },
    close() {
      client.close();
    },
  };
  return conn;
}

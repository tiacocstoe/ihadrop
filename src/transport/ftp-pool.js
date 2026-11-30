import path from 'node:path';
import { IhadropError } from '../errors.js';
import { openFtpConnection } from './ftp.js';
import { isAsciiPath } from './ftp-list.js';
import { passwordFromCommand } from './password-command.js';

// An idle connection says NOOP this often, so servers that drop idle
// clients (often after 300 s) keep it while the user answers a question.
export const KEEPALIVE_MS = 45000;
const PASSWORD_TRIES = 3;
// Failures of an extra pool connection that only make the pool smaller.
const TOLERATED = new Set(['ftp-auth-failed', 'connect-failed']);

const linkDownError = (op, p, detail) => Object.assign(
  new IhadropError('transport-failed', { op, path: p, detail }),
  { linkDown: true },
);

/**
 * FTP/FTPS Transport over a pool of `connections` control connections.
 * The first connection is opened alone (password and certificate
 * questions), the others in parallel after it with the same password and
 * the certificate it accepted. The engine sees one Transport; each
 * operation waits for a free connection (FIFO).
 *
 * @param {{ host: string, port: number, protocol: 'ftp'|'ftps', username: string, password?: string,
 *   passwordFile?: string, passwordCommand?: string[],
 *   connections: number, certsPath: string, ui: object, signal?: AbortSignal, open?: Function }} p
 * @returns {Promise<object>} Transport (+ pathSupported)
 */
export async function connectFtp({
  host, port, protocol, username, password, passwordFile, passwordCommand, connections, certsPath, ui, signal,
  open = openFtpConnection,
}) {
  const target = `${username}@${host}`;
  const openWith = (pw, trustedCert) => open({
    host, port, protocol, username, password: pw, certsPath, ui, signal, trustedCert,
  });
  if (protocol === 'ftp') ui.notice?.({ code: 'ftp-plain', params: { host } });

  // First connection: the configured password, or the one from passwordCommand,
  // or one typed (up to 3 tries; also after the command's password is refused).
  let fromCommand = passwordCommand
    ? await passwordFromCommand({ argv: passwordCommand, target, ui, signal })
    : null;
  let pw = password;
  let first;
  for (let attempt = 0; ;) {
    const usingCommand = fromCommand !== null;
    if (usingCommand) {
      pw = fromCommand;
    } else if (password === undefined) {
      attempt += 1;
      pw = await ui.askSecret({ kind: 'password', target, attempt });
      if (pw === null || pw === undefined || pw === '') {
        throw new IhadropError('ftp-auth-failed', { host, username, detail: 'no password given' });
      }
    }
    try {
      first = await openWith(pw, undefined);
      break;
    } catch (err) {
      if (usingCommand && err?.code === 'ftp-auth-failed') {
        ui.notice?.({ code: 'password-command-rejected', params: { target } });
        fromCommand = null;
        continue;
      }
      const retry = password === undefined && err?.code === 'ftp-auth-failed' && attempt < PASSWORD_TRIES;
      if (retry) continue;
      if (password !== undefined && passwordFile !== undefined && err?.code === 'ftp-auth-failed') {
        // The password came from a file: say which one, it may be outdated.
        throw Object.assign(new IhadropError('ftp-auth-failed-file', { ...err.params, file: passwordFile }), { ftpCode: err.ftpCode });
      }
      throw err;
    }
  }
  const trustedCert = first.certFingerprint ?? undefined;

  const slots = [{ conn: first, busy: false, lastUsed: Date.now() }];
  const closeAll = () => {
    for (const s of slots) s.conn.close();
  };
  const extra = await Promise.allSettled(Array.from({ length: connections - 1 }, () => openWith(pw, trustedCert)));
  for (const r of extra) if (r.status === 'fulfilled') slots.push({ conn: r.value, busy: false, lastUsed: Date.now() });
  if (signal?.aborted) {
    closeAll();
    throw new IhadropError('aborted');
  }
  // Only a refused login or connection (a per-user/per-address limit) makes
  // the pool smaller; anything else (another certificate above all) stops.
  const fatal = extra.find((r) => r.status === 'rejected' && !TOLERATED.has(r.reason?.code));
  if (fatal) {
    closeAll();
    throw fatal.reason;
  }
  if (slots.length < connections) {
    ui.notice?.({ code: 'ftp-pool-reduced', params: { opened: slots.length, wanted: connections } });
  }

  let down = false;
  let closed = false;
  let chmodNoticed = false;
  const waiting = [];

  const acquire = () => {
    const free = slots.find((s) => !s.busy);
    if (free) {
      free.busy = true;
      return Promise.resolve(free);
    }
    return new Promise((resolve) => waiting.push(resolve));
  };
  const release = (slot) => {
    slot.lastUsed = Date.now();
    const next = waiting.shift();
    if (next) next(slot);
    else slot.busy = false;
  };

  const keepalive = setInterval(() => {
    for (const slot of slots) {
      if (slot.busy || slot.conn.closed || Date.now() - slot.lastUsed < KEEPALIVE_MS) continue;
      slot.busy = true;
      slot.conn.noop().catch(() => {
        // a dropped idle connection is reopened before its next operation
      }).finally(() => release(slot));
    }
  }, KEEPALIVE_MS);
  keepalive.unref?.();

  const use = async (op, p, fn) => {
    if (down || closed) throw linkDownError(op, p, 'connection closed');
    const slot = await acquire();
    try {
      if (down || closed) throw linkDownError(op, p, 'connection closed');
      if (slot.conn.closed) {
        // Closed by the server while idle: one reconnect with the same data.
        try {
          slot.conn = await openWith(pw, trustedCert);
        } catch (err) {
          down = true;
          throw linkDownError(op, p, `reconnect failed: ${err?.params?.detail ?? err?.message ?? err}`);
        }
      }
      try {
        return await fn(slot.conn);
      } catch (err) {
        if (err?.linkDown === true) down = true;
        throw err;
      } finally {
        if (slot.conn.chmodUnsupported && !chmodNoticed) {
          chmodNoticed = true;
          ui.notice?.({ code: 'ftp-no-chmod', params: { host } });
        }
      }
    } finally {
      release(slot);
    }
  };

  const stat = (p) => use('stat', p, (c) => c.stat(p));

  return {
    stat,
    // FTP cannot tell stat from lstat; a symlink is 'other' in both.
    lstat: stat,
    read: (p) => use('read', p, (c) => c.read(p)),
    write: (p, buf, opts) => use('write', p, (c) => c.write(p, buf, opts)),
    remove: (p) => use('remove', p, (c) => c.remove(p)),
    chmod: (p, mode) => use('chmod', p, (c) => c.chmod(p, mode)),
    rename: (from, to) => use('rename', from, (c) => c.rename(from, to)),
    async mkdirp(p) {
      const missing = [];
      let cur = p;
      for (;;) {
        const st = await stat(cur);
        if (st !== null) {
          if (st.type !== 'dir') throw new IhadropError('transport-failed', { op: 'mkdirp', path: cur, detail: 'not a directory' });
          break;
        }
        missing.unshift(cur);
        const parent = path.posix.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      for (const dir of missing) {
        try {
          await use('mkdirp', dir, (c) => c.mkdir(dir));
        } catch (err) {
          // created concurrently is fine; anything else is a failure
          if (err?.linkDown === true) throw err;
          const st = await stat(dir);
          if (st === null || st.type !== 'dir') throw err;
        }
      }
    },
    async exec() {
      throw new IhadropError('exec-unavailable', { detail: 'FTP has no command execution' });
    },
    /** False when the server lacks UTF8 and the path has non-ASCII characters. */
    pathSupported(p) {
      return first.utf8 === true || isAsciiPath(p);
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(keepalive);
      closeAll();
    },
  };
}

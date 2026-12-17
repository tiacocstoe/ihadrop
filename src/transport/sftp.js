import fs from 'node:fs/promises';
import path from 'node:path';
import ssh2 from 'ssh2';
import { IhadropError, isEnoent } from '../errors.js';
import { passwordFromCommand } from './password-command.js';
import {
  fingerprint, formatEntry, hasHashedEntries, keyTypeOf, knownKeyTypes, lookupHostKey, serverHostKeyRestriction,
} from './known-hosts.js';

const { Client, utils } = ssh2;
const NO_SUCH_FILE = utils.sftp.STATUS_CODE.NO_SUCH_FILE;
const FAILURE = utils.sftp.STATUS_CODE.FAILURE;
const PASSPHRASE_TRIES = 3;
// Covers TCP connect, banner and key exchange up to host key verification.
// Interactive prompts (host key, passphrase, password) are not timed.
const CONNECT_TIMEOUT_MS = 30000;
const WINDOWS_OPENSSH_AGENT = '\\\\.\\pipe\\openssh-ssh-agent';
const ALL_AUTH_FAILED ='All configured authentication methods failed';

/**
 * Calls `cb(value)` once with the async result; a rejection or a throw from
 * `cb` itself is routed to `onError` (also at most once overall).
 */
function once(promise, cb, onError) {
  let called = false;
  promise
    .then((value) => {
      called = true;
      cb(value);
    })
    .catch((err) => {
      onError(err);
      if (!called) {
        called = true;
        try {
          cb(false);
        } catch {
          // the connection is failing already; the error is recorded
        }
      }
    });
}

async function readKnownHosts(file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    if (isEnoent(err)) return '';
    throw new IhadropError('known-hosts-unreadable', { path: file, detail: err.message });
  }
}

async function appendKnownHost(file, { host, port, keyType, keyB64 }) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const text = await readKnownHosts(file);
  // A file that hides its host names (HashKnownHosts) keeps hiding them.
  const line = formatEntry(host, port, keyType, keyB64, { hashed: hasHashedEntries(text) });
  const sep = text === '' || text.endsWith('\n') ? '' : '\n';
  await fs.appendFile(file, `${sep}${line}\n`, { mode: 0o600 });
}

/** ssh2 auth for a password: plain, or answering every keyboard-interactive prompt. */
function passwordAuth(username, password, methodsLeft) {
  if (methodsLeft.includes('password')) return { type: 'password', username, password };
  return {
    type: 'keyboard-interactive',
    username,
    prompt: (_name, _instructions, _lang, prompts, finish) => finish(prompts.map(() => password)),
  };
}

/**
 * Ordered authentication attempts: the configured key file, then the agent,
 * then an interactive password (password or keyboard-interactive, only when
 * the server offers one of them). Each step's `next(methodsLeft)` yields an
 * ssh2 auth object or null (skip). Secrets live only in memory.
 * With `passwordCommand`, its password is tried before the prompt.
 * Exported for unit tests.
 */
export function authSteps({ username, host, privateKey, passwordCommand, ui, env, platform, state, signal }) {
  const steps = [];
  // Windows: the OpenSSH agent service (named pipe, or SSH_AUTH_SOCK when
  // set) first, then Pageant. An agent that is not running is skipped by ssh2.
  const agents = platform === 'win32'
    ? [env.SSH_AUTH_SOCK || WINDOWS_OPENSSH_AGENT, 'pageant']
    : [env.SSH_AUTH_SOCK].filter(Boolean);
  if (privateKey) {
    steps.push({
      methods: ['publickey'],
      next: async () => {
        let keyData;
        try {
          keyData = await fs.readFile(privateKey);
        } catch (err) {
          state.fatal = new IhadropError('key-unreadable', { path: privateKey, detail: err.message });
          return null;
        }
        const parsed = utils.parseKey(keyData);
        if (!(parsed instanceof Error)) return { type: 'publickey', username, key: keyData };
        if (!/passphrase/i.test(parsed.message)) {
          state.fatal = new IhadropError('key-unreadable', { path: privateKey, detail: parsed.message });
          return null;
        }
        for (let i = 0; i < PASSPHRASE_TRIES; i += 1) {
          // attempt > 1 lets the UI say that the previous passphrase was wrong
          const passphrase = await ui.askSecret({ kind: 'passphrase', target: privateKey, attempt: i + 1 });
          if (passphrase === null || passphrase === undefined) return null;
          if (!(utils.parseKey(keyData, passphrase) instanceof Error)) {
            return { type: 'publickey', username, key: keyData, passphrase };
          }
        }
        return null;
      },
    });
  }
  for (const agent of agents) {
    steps.push({ methods: ['publickey'], next: async () => ({ type: 'agent', username, agent }) });
  }
  const target = `${username}@${host}`;
  if (passwordCommand) {
    steps.push({
      methods: ['password', 'keyboard-interactive'],
      next: async (methodsLeft) => {
        const password = await passwordFromCommand({ argv: passwordCommand, target, ui, signal });
        if (password === null) return null;
        state.commandPasswordTried = true;
        return passwordAuth(username, password, methodsLeft);
      },
    });
  }
  // Any step after the command's password means the server refused it: said
  // once, before the prompt or when no method is left.
  const reportRejected = () => {
    if (!state.commandPasswordTried || state.commandRejectedReported) return;
    state.commandRejectedReported = true;
    ui.notice?.({ code: 'password-command-rejected', params: { target } });
  };
  steps.push({
    methods: ['password', 'keyboard-interactive'],
    next: async (methodsLeft) => {
      reportRejected();
      const password = await ui.askSecret({ kind: 'password', target });
      if (password === null || password === undefined) return null;
      return passwordAuth(username, password, methodsLeft);
    },
  });
  steps.username = username;
  steps.onExhausted = reportRejected;
  return steps;
}

/**
 * ssh2 authHandler over `steps`. The first call (no method list yet) sends a
 * "none" request, so that every later step knows which methods the server
 * offers: nothing is asked for a method the server does not take.
 * Exported for unit tests.
 */
export function makeAuthHandler(steps, state) {
  let index = 0;
  return (methodsLeft, _partial, callback) => {
    once((async () => {
      if (!Array.isArray(methodsLeft)) {
        if (index === 0 && state.fatal === null && !steps.probed) {
          steps.probed = true;
          return { type: 'none', username: steps.username };
        }
        methodsLeft = [];
      }
      while (index < steps.length && state.fatal === null) {
        const step = steps[index];
        index += 1;
        if (!step.methods.some((m) => methodsLeft.includes(m))) continue;
        const auth = await step.next(methodsLeft);
        if (auth !== null) return auth;
      }
      if (state.fatal === null) steps.onExhausted?.();
      return false;
    })(), callback, (err) => {
      state.fatal ??= err;
    });
    return undefined;
  };
}

/**
 * Quotes `argv` for a POSIX shell: every element in single quotes, `'` as `'\''`.
 * @param {string[]} argv
 * @returns {string}
 */
export function quoteArgv(argv) {
  return argv.map((a) => `'${String(a).replaceAll("'", "'\\''")}'`).join(' ');
}

// Files the engine may read at a time. Reading one file takes several round
// trips (lstat, open, fstat, read, close), so on a real link the time goes
// into waiting: 32 was about 4 times faster than 8 (3000 files, 30-60 ms round
// trip). More would be faster still, but every file is an open handle on the
// server and its content in memory here.
const READ_CONCURRENCY = 32;

/**
 * Transport over an ssh2 SFTP session. Exported for unit tests with a fake
 * `sftp`; the engine gets it through connectSftp.
 */
export function wrapSftp(client, sftp, state) {
  // ssh2 silently drops requests on a closed channel and never calls back, so
  // after the link died (keepalive gave up, channel or connection closed)
  // every operation fails at once instead of hanging.
  const down = () => state.closed === true || state.linkDown === true;
  // ssh2 fails the pending requests of a dying channel with this message (no status code).
  const dying = (err) => err?.code === undefined && err?.message === 'No response from server';
  // The SFTP status code (e.g. 4 = FAILURE) is kept as `sftpStatus`; an error
  // caused by a dead link is flagged `linkDown` (the engine stops on it).
  const fail = (op, p, err) => {
    if (dying(err)) state.linkDown = true;
    return Object.assign(
      new IhadropError('transport-failed', { op, path: p, detail: err?.message ?? String(err) }),
      { sftpStatus: err?.code },
      down() ? { linkDown: true } : {},
    );
  };
  const linkDown = (op, p) => fail(op, p, new Error('connection closed'));
  sftp.on?.('close', () => {
    state.linkDown = true;
  });
  const call = (op, p, fn) => new Promise((resolve, reject) => {
    if (down()) {
      reject(linkDown(op, p));
      return;
    }
    fn((err, value) => (err ? reject(fail(op, p, err)) : resolve(value)));
  });
  const rawStatWith = (op) => (p) => new Promise((resolve, reject) => {
    if (down()) {
      reject(linkDown(op, p));
      return;
    }
    sftp[op](p, (err, st) => {
      if (!err) resolve(st);
      else if (err.code === NO_SUCH_FILE) resolve(null);
      else reject(fail(op, p, err));
    });
  });
  const rawStat = rawStatWith('stat');
  const rawLstat = rawStatWith('lstat');
  const typeOf = (st) => {
    if (st.isFile()) return 'file';
    if (st.isDirectory()) return 'dir';
    return 'other'; // includes symlinks seen by lstat
  };
  const shape = (st) => (st === null ? null : { type: typeOf(st), mode: st.mode & 0o7777, size: st.size });
  const writeExclusive = (p, buf, mode) => new Promise((resolve, reject) => {
    if (down()) {
      reject(Object.assign(linkDown('write', p), { created: false }));
      return;
    }
    sftp.open(p, 'wx', mode === undefined ? {} : { mode }, (openErr, handle) => {
      if (openErr) {
        reject(Object.assign(fail('write', p, openErr), { created: false }));
        return;
      }
      const created = (err) => reject(Object.assign(fail('write', p, err), { created: true }));
      // ssh2 splits a long write into packets itself.
      sftp.write(handle, buf, 0, buf.length, 0, (writeErr) => {
        if (writeErr) {
          sftp.close(handle, () => created(writeErr));
          return;
        }
        sftp.close(handle, (closeErr) => (closeErr ? created(closeErr) : resolve()));
      });
    });
  });

  return {
    readConcurrency: READ_CONCURRENCY,
    async stat(p) {
      return shape(await rawStat(p));
    },
    // Does not follow a symlink: the engine inspects target paths with this.
    async lstat(p) {
      return shape(await rawLstat(p));
    },
    read(p) {
      return new Promise((resolve, reject) => {
        if (down()) {
          reject(linkDown('read', p));
          return;
        }
        sftp.readFile(p, (err, buf) => {
          if (!err) resolve(buf);
          else if (err.code === NO_SUCH_FILE) resolve(null);
          else reject(fail('read', p, err));
        });
      });
    },
    // `mode` is applied when the file is created (the server's umask still applies).
    // `exclusive`: create only, never open an existing file (SFTP open with
    // CREAT|EXCL). Its errors carry `created`: false when the open failed (so
    // whatever is at `p` is not ours), true when the file was created and a
    // later step failed. SFTPv3 has no "exists" status: lstat tells.
    write(p, buf, { mode, exclusive = false } = {}) {
      if (exclusive) return writeExclusive(p, buf, mode);
      return call('write', p, (cb) => (mode === undefined
        ? sftp.writeFile(p, buf, cb)
        : sftp.writeFile(p, buf, { mode }, cb)));
    },
    remove(p) {
      return call('remove', p, (cb) => sftp.unlink(p, cb));
    },
    chmod(p, mode) {
      return call('chmod', p, (cb) => sftp.chmod(p, mode, cb));
    },
    /**
     * Replaces `to`. A failure is marked `cannotOverwrite` only when the
     * server lacks posix-rename, the plain SFTP rename (which may refuse an
     * existing target) failed with the generic status FAILURE and the target
     * does exist: then the caller may remove the target and rename again.
     * Every other failure (permission denied, no such file, ...) is final.
     */
    async rename(from, to) {
      if (down()) throw linkDown('rename', from);
      try {
        // posix-rename replaces an existing target atomically
        await call('rename', from, (cb) => sftp.ext_openssh_rename(from, to, cb));
        return;
      } catch (err) {
        if (err instanceof IhadropError) throw err;
        // thrown synchronously: the server lacks the extension
      }
      try {
        await call('rename', from, (cb) => sftp.rename(from, to, cb));
      } catch (err) {
        if (err.sftpStatus !== FAILURE) throw err;
        let exists = false;
        try {
          exists = (await rawLstat(to)) !== null;
        } catch {
          // unknown: not marked, the rename error stands
        }
        if (exists) err.cannotOverwrite = true;
        throw err;
      }
    },
    async mkdirp(p) {
      const missing = [];
      let cur = p;
      for (;;) {
        const st = await rawStat(cur);
        if (st !== null) {
          if (!st.isDirectory()) throw fail('mkdirp', cur, new Error('not a directory'));
          break;
        }
        missing.unshift(cur);
        const parent = path.posix.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      for (const dir of missing) {
        try {
          await call('mkdirp', dir, (cb) => sftp.mkdir(dir, cb));
        } catch (err) {
          // created concurrently is fine; anything else is a failure
          const st = await rawStat(dir);
          if (st === null || !st.isDirectory()) throw err;
        }
      }
    },
    /**
     * Runs `argv` on the server over the SSH connection (a shell command line
     * built by quoteArgv). Rejects `exec-unavailable` when the channel cannot
     * be opened, `aborted` on `signal`, `exec-timeout` after `timeoutMs`.
     */
    exec(argv, { signal, timeoutMs } = {}) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new IhadropError('aborted'));
          return;
        }
        if (down()) {
          reject(linkDown('exec', argv[0]));
          return;
        }
        let settled = false;
        let timer = null;
        let stream = null;
        const finish = (err, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          if (err) {
            try {
              stream?.close();
            } catch {
              // the channel is gone already
            }
            reject(err);
          } else {
            resolve(value);
          }
        };
        function onAbort() {
          finish(new IhadropError('aborted'));
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        client.exec(quoteArgv(argv), (err, s) => {
          if (err) {
            finish(new IhadropError('exec-unavailable', { detail: err.message }));
            return;
          }
          stream = s;
          if (settled) {
            // aborted while the channel was opening
            try {
              s.close();
            } catch {
              // the channel is gone already
            }
            return;
          }
          const out = [];
          const errOut = [];
          let code = null;
          s.on('data', (chunk) => out.push(chunk));
          s.stderr.on('data', (chunk) => errOut.push(chunk));
          s.on('exit', (c) => {
            code = typeof c === 'number' ? c : null;
          });
          s.on('error', (e) => finish(fail('exec', argv[0], e)));
          s.on('close', () => {
            if (down() && !settled && code === null) {
              finish(linkDown('exec', argv[0]));
              return;
            }
            finish(null, { code, stdout: Buffer.concat(out), stderr: Buffer.concat(errOut) });
          });
        });
        if (timeoutMs !== undefined) {
          timer = setTimeout(() => finish(new IhadropError('exec-timeout')), timeoutMs);
        }
      });
    },
    close() {
      return new Promise((resolve) => {
        if (state.closed) return resolve();
        client.once('close', () => resolve());
        client.end();
      });
    },
  };
}

// A dead link must end in errors, not hang: ssh2 closes the connection after
// keepaliveCountMax unanswered keepalives, failing the pending SFTP requests.
const KEEPALIVE_INTERVAL_MS = 10000;
const KEEPALIVE_COUNT_MAX = 3;

/**
 * ssh2 connect options. `serverHostKey` (from serverHostKeyRestriction)
 * limits the host key algorithms the server may use; null leaves ssh2's defaults.
 */
export function connectConfig({ host, port, username, hostVerifier, authHandler, serverHostKey }) {
  return {
    host,
    port,
    username,
    hostVerifier,
    authHandler,
    readyTimeout: 0, // ssh2's timer would include the human prompts; see CONNECT_TIMEOUT_MS
    keepaliveInterval: KEEPALIVE_INTERVAL_MS,
    keepaliveCountMax: KEEPALIVE_COUNT_MAX,
    ...(serverHostKey ? { algorithms: { serverHostKey } } : {}),
  };
}

/**
 * Opens an SFTP connection with known_hosts verification and returns a Transport.
 * `privateKey` is a path to the key file.
 *
 * @param {{ host: string, port: number, username: string, privateKey?: string, passwordCommand?: string[],
 *   knownHostsPath: string, ui: object, env: object, platform: string, signal?: AbortSignal,
 *   createClient?: () => object }} p
 * @returns {Promise<object>} Transport
 */
export async function connectSftp({
  host, port, username, privateKey, passwordCommand, knownHostsPath, ui, env, platform, signal,
  createClient = () => new Client(),
}) {
  // Ctrl+C while connecting (also while the server stalls during login, which
  // no timer covers) ends the attempt at once with `aborted`.
  if (signal?.aborted) throw new IhadropError('aborted');
  // Known host: only its known key types may be negotiated (throws when none usable).
  const knownText = await readKnownHosts(knownHostsPath);
  const knownTypes = knownKeyTypes(knownText, host, port);
  const serverHostKey = serverHostKeyRestriction(knownText, host, port);
  const typeUnknown = () => new IhadropError('host-key-type-unknown', { host, types: knownTypes.join(', ') });

  const state = { fatal: null, closed: false, linkDown: false, connectTimer: null };
  const client = createClient(); // injectable for unit tests only

  const hostVerifier = (key, verify) => {
    clearTimeout(state.connectTimer); // key exchange reached; prompts are not timed
    once((async () => {
      const keyType = keyTypeOf(key);
      const keyB64 = key.toString('base64');
      const fp = fingerprint(key);
      const verdict = lookupHostKey(await readKnownHosts(knownHostsPath), host, port, keyType, keyB64);
      if (verdict === 'match') return true;
      if (verdict === 'mismatch') {
        state.fatal = new IhadropError('host-key-changed', { host, fingerprint: fp });
        return false;
      }
      if (serverHostKey !== null) {
        // The host is known, but not with this key: never downgrade to a prompt.
        state.fatal = typeUnknown();
        return false;
      }
      if (await ui.confirmHostKey({ host, port, keyType, fingerprint: fp }) === true) {
        await appendKnownHost(knownHostsPath, { host, port, keyType, keyB64 });
        return true;
      }
      state.fatal = new IhadropError('host-key-rejected', { host, fingerprint: fp });
      return false;
    })(), verify, (err) => {
      state.fatal ??= err;
    });
  };

  const steps = authSteps({ username, host, privateKey, passwordCommand, ui, env, platform, state, signal });

  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(state.connectTimer);
      signal?.removeEventListener('abort', onAbort);
      if (err) {
        client.destroy();
        reject(err);
      } else {
        resolve(value);
      }
    };
    function onAbort() {
      settle(new IhadropError('aborted'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    state.connectTimer = setTimeout(() => {
      settle(new IhadropError('connect-failed', { host, port, detail: 'timed out' }));
    }, CONNECT_TIMEOUT_MS);
    client.on('error', (err) => {
      // ssh2 reports a failed agent or key signature and then tries the next
      // method itself; only the final failure ends the attempt.
      if (err.level === 'agent') return;
      if (err.level === 'client-authentication' && err.message !== ALL_AUTH_FAILED) return;
      if (state.fatal) settle(state.fatal);
      else if (serverHostKey !== null && err.level === 'handshake' && /host key/i.test(err.message)) {
        settle(typeUnknown()); // the server offers none of the known key types
      }
      else if (err.message === ALL_AUTH_FAILED) settle(new IhadropError('auth-failed', { host, username }));
      else settle(new IhadropError('connect-failed', { host, port, detail: err.message }));
    });
    client.on('close', () => {
      state.closed = true;
      settle(state.fatal ?? new IhadropError('connect-failed', { host, port, detail: 'connection closed' }));
    });
    client.on('ready', () => {
      client.sftp((err, sftp) => {
        if (err) settle(new IhadropError('connect-failed', { host, port, detail: err.message }));
        else settle(null, wrapSftp(client, sftp, state));
      });
    });
    try {
      client.connect(connectConfig({
        host, port, username, hostVerifier, authHandler: makeAuthHandler(steps, state), serverHostKey,
      }));
    } catch (err) {
      // e.g. invalid options: settle clears the connect timer and destroys the client
      settle(new IhadropError('connect-failed', { host, port, detail: err?.message ?? String(err) }));
    }
  });
}

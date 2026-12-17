import path from 'node:path';
import { IhadropError } from '../../src/errors.js';

function fsError(code, message) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

/** Makes the reads of `transport` take a moment and records the most of them under way at once (`max`). */
export function trackReads(transport) {
  const seen = { now: 0, max: 0 };
  const { read } = transport;
  transport.read = async (p) => {
    seen.now += 1;
    seen.max = Math.max(seen.max, seen.now);
    await new Promise((resolve) => setImmediate(resolve));
    seen.now -= 1;
    return read(p);
  };
  return seen;
}

/**
 * In-memory Transport that behaves like a real server for the contract:
 * missing read -> null, parent directories must exist for write/rename,
 * remove of a missing file throws, every mutating op is recorded in `ops`.
 * `symlinks` maps a link path to its target: stat/read follow it, lstat
 * reports it as type 'other'. Mutating a link is not modelled (the engine
 * must never do it).
 */
export function createMemoryTransport({
  files = {}, dirs = [], modes = {}, symlinks = {}, failRename = false, renameErrors = {}, readErrors = {}, statErrors = {},
  hooks = {}, exec = null, unknownModes = false, pathSupported = null,
} = {}) {
  const linkMap = new Map(Object.entries(symlinks)); // link path -> absolute target
  const fileMap = new Map();
  const modeMap = new Map(Object.entries(modes));
  const dirSet = new Set(dirs.map((d) => path.posix.normalize(d)));
  const ops = [];
  const writes = []; // { path, mode } per write call; mode undefined when not given
  for (const [p, content] of Object.entries(files)) fileMap.set(p, Buffer.from(content));

  const isDir = (p) => {
    if (p === '/' || dirSet.has(p)) return true;
    const prefix = p.endsWith('/') ? p : `${p}/`;
    for (const f of fileMap.keys()) if (f.startsWith(prefix)) return true;
    for (const d of dirSet) if (d.startsWith(prefix)) return true;
    return false;
  };
  // Bad joins in the engine must surface: only absolute, normalized paths are accepted.
  const valid = (p) => {
    if (typeof p !== 'string' || !p.startsWith('/') || (p !== '/' && p.endsWith('/')) || path.posix.normalize(p) !== p) {
      throw fsError('EINVAL', `invalid path ${p}`);
    }
    checkLink(p);
    return p;
  };
  // dropLink() simulates a dead connection: every later operation fails like
  // the SFTP transport does then (error flagged `linkDown`).
  let down = false;
  const checkLink = (p) => {
    if (down) throw Object.assign(fsError('ECONNRESET', `connection closed ${p}`), { linkDown: true });
  };
  const checkReadError = (p) => {
    if (Object.hasOwn(readErrors, p)) throw fsError(readErrors[p], p);
  };
  const checkStatError = (p) => {
    if (Object.hasOwn(statErrors, p)) throw fsError(statErrors[p], p);
  };
  const requireParent = (p) => {
    const parent = path.posix.dirname(p);
    if (fileMap.has(parent)) throw fsError('ENOTDIR', `parent is a file ${parent}`);
    if (!isDir(parent)) throw fsError('ENOENT', `no such directory ${parent}`);
  };

  // unknownModes: like an FTP server that reports no permissions (mode null).
  const statOf = (p) => {
    if (fileMap.has(p)) return { type: 'file', mode: unknownModes ? null : modeMap.get(p) ?? 0o644, size: fileMap.get(p).length };
    if (isDir(p)) return { type: 'dir', mode: unknownModes ? null : 0o755, size: 0 };
    return null;
  };
  // Symlinks are one level deep: the target is a plain file/dir path.
  const follow = (p) => (linkMap.has(p) ? linkMap.get(p) : p);
  // Any mutation of a link path is an engine bug: fail loudly.
  const noLink = (p) => {
    if (linkMap.has(p)) throw fsError('EPERM', `symlink would be mutated ${p}`);
  };

  return {
    files: fileMap,
    symlinks: linkMap,
    ops,
    writes,
    dropLink() {
      down = true;
    },
    // Only with the option (like the FTP transport); absent = every path works.
    ...(pathSupported ? { pathSupported } : {}),
    // stat follows a symlink (null when it dangles), lstat reports it as 'other'.
    async stat(p) {
      valid(p);
      checkStatError(p);
      return statOf(follow(p));
    },
    async lstat(p) {
      valid(p);
      checkStatError(p);
      if (linkMap.has(p)) return { type: 'other', mode: 0o777, size: 0 };
      return statOf(p);
    },
    async read(p) {
      valid(p);
      checkReadError(p);
      const buf = fileMap.get(follow(p));
      return buf === undefined ? null : Buffer.from(buf);
    },
    // Like SFTP open: `mode` applies only when the file is created.
    // `exclusive` like the SFTP transport: never opens an existing entry (EEXIST),
    // errors carry `created` (false before the file exists, true after).
    async write(p, buf, { mode, exclusive = false } = {}) {
      try {
        valid(p);
        if (exclusive && (fileMap.has(p) || linkMap.has(p) || isDir(p))) throw fsError('EEXIST', p);
        noLink(p);
        await hooks.beforeWrite?.(p);
        requireParent(p);
        if (isDir(p) && !fileMap.has(p)) throw fsError('EISDIR', p);
      } catch (err) {
        if (exclusive && err !== null && typeof err === 'object') err.created = false;
        throw err;
      }
      if (!fileMap.has(p) && mode !== undefined) modeMap.set(p, mode);
      fileMap.set(p, Buffer.from(buf));
      ops.push(`write ${p}`);
      writes.push(exclusive ? { path: p, mode, exclusive } : { path: p, mode });
      try {
        await hooks.afterWrite?.(p);
      } catch (err) {
        if (exclusive && err !== null && typeof err === 'object') err.created = true;
        throw err;
      }
    },
    async remove(p) {
      valid(p);
      noLink(p);
      if (!fileMap.has(p)) throw fsError('ENOENT', p);
      fileMap.delete(p);
      modeMap.delete(p);
      ops.push(`remove ${p}`);
    },
    async mkdirp(p) {
      valid(p);
      if (fileMap.has(p)) throw fsError('EEXIST', p);
      for (let cur = path.posix.dirname(p); cur !== '/'; cur = path.posix.dirname(cur)) {
        if (fileMap.has(cur)) throw fsError('ENOTDIR', cur);
      }
      for (let cur = p; cur !== '/'; cur = path.posix.dirname(cur)) dirSet.add(cur);
      ops.push(`mkdirp ${p}`);
    },
    async chmod(p, mode) {
      valid(p);
      noLink(p);
      if (!fileMap.has(p)) throw fsError('ENOENT', p);
      modeMap.set(p, mode);
      ops.push(`chmod ${p} ${mode.toString(8)}`);
    },
    async rename(from, to) {
      valid(from);
      valid(to);
      noLink(from);
      noLink(to);
      if (!fileMap.has(from)) throw fsError('ENOENT', from);
      requireParent(to);
      if (isDir(to)) throw fsError('EISDIR', to);
      if (Object.hasOwn(renameErrors, to)) throw fsError(renameErrors[to], to);
      if (failRename && fileMap.has(to)) {
        // A server that cannot rename over an existing file (see the Transport contract).
        throw Object.assign(fsError('EEXIST', to), { cannotOverwrite: true });
      }
      fileMap.set(to, fileMap.get(from));
      fileMap.delete(from);
      if (modeMap.has(from)) {
        modeMap.set(to, modeMap.get(from));
        modeMap.delete(from);
      } else {
        modeMap.delete(to);
      }
      ops.push(`rename ${from} -> ${to}`);
    },
    // `exec` option: async (argv, { signal, timeoutMs }) => { code, stdout, stderr }
    async exec(argv, opts = {}) {
      checkLink(argv[0]);
      if (exec === null) throw new IhadropError('exec-unavailable', { detail: 'not configured' });
      return exec(argv, opts);
    },
    async close() {},
  };
}

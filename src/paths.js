import path from 'node:path';
import { IhadropError } from './errors.js';

/**
 * Strips localRoot from a repo path.
 * @param {string} repoPath path relative to the repo root (posix separators)
 * @param {string} localRoot '.' (whole repo) or a directory relative to the repo root
 * @returns {string|null} path relative to localRoot, null when outside it
 */
export function toLocalRel(repoPath, localRoot) {
  const root = path.posix.normalize(localRoot === '' ? '.' : localRoot).replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (root === '.' || root === '') return repoPath;
  const prefix = `${root}/`;
  if (!repoPath.startsWith(prefix)) return null;
  const rel = repoPath.slice(prefix.length);
  return rel === '' ? null : rel;
}

function segmentRegex(glob) {
  let re = '';
  for (const ch of glob) {
    if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  }
  // `u`: `?` is one character also outside the BMP, as in the audit script.
  return new RegExp(`^${re}$`, 'u');
}

function compileOne(raw) {
  let pattern = raw.trim().replace(/\/+$/, '');
  if (pattern === '') return null;
  const anchored = pattern.includes('/');
  pattern = pattern.replace(/^\/+/, '');
  if (pattern === '') return null;
  const segs = pattern.split('/').filter((s) => s !== '');
  const matchers = segs.map((s) => (s === '**' ? null : segmentRegex(s)));

  if (!anchored) {
    const re = matchers[0];
    if (re === null) return () => true; // bare ** matches everything
    return (pathSegs) => pathSegs.some((s) => re.test(s));
  }

  // Anchored: must match the beginning of the path; trailing path segments (directory prefix) are allowed.
  const match = (pi, si, pathSegs) => {
    if (pi === matchers.length) return true;
    if (matchers[pi] === null) {
      for (let k = si; k <= pathSegs.length; k++) {
        if (match(pi + 1, k, pathSegs)) return true;
      }
      return false;
    }
    return si < pathSegs.length && matchers[pi].test(pathSegs[si]) && match(pi + 1, si + 1, pathSegs);
  };
  return (pathSegs) => match(0, 0, pathSegs);
}

/**
 * Compiles simplified gitignore-like patterns.
 * @param {string[]} patterns
 * @returns {(rel: string) => boolean}
 */
export function compileExclude(patterns) {
  const matchers = (patterns ?? []).map(compileOne).filter(Boolean);
  return (rel) => {
    const segs = rel.split('/').filter((s) => s !== '');
    return matchers.some((m) => m(segs));
  };
}

/**
 * Remote absolute path for a localRoot-relative path. Belt and braces behind
 * the unsafe-path filter of buildChanges: the result must lie strictly
 * inside the webroot, otherwise `path-outside-webroot` is thrown.
 * @returns {string}
 */
export function remotePathFor(webroot, rel) {
  const root = path.posix.normalize(webroot).replace(/\/+$/, '');
  const full = path.posix.join(root, rel);
  if (!full.startsWith(`${root}/`)) throw new IhadropError('path-outside-webroot', { path: String(rel), webroot });
  return full;
}

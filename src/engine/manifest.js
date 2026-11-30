import { fileURLToPath } from 'node:url';
import { IhadropError } from '../errors.js';

/** Absolute local path of the PHP script that produces the manifest. */
export const AUDIT_SCRIPT_PATH = fileURLToPath(new URL('./audit-script.php', import.meta.url));

function invalid(detail) {
  return new IhadropError('audit-manifest-invalid', { detail });
}

function parseFlags(p, s) {
  if (s === '') return [];
  return s.split(',').map((f) => {
    const m = /^([a-z0-9-]+)(?:@(\d+))?$/.exec(f);
    if (!m) throw invalid(`bad flag for ${p}: ${f}`);
    return { name: m[1], line: m[2] === undefined ? null : Number(m[2]) };
  });
}

/**
 * Parses the NUL-separated stdout of the audit script.
 *
 * Records: `F raw norm size` (file), `L` (symlink), `E message` (unreadable),
 * each after its relative path; the output ends with `END <count>`.
 * With `--scan` the script adds an `S size mtime hash flags` record for every
 * entry it sees (hash `-` when not computed, flags `name@line` or bare `name`,
 * comma-separated; size and mtime `-` for an entry that could not be stat'ed
 * or a directory that could not be read, flagged `not-read`; symlinks are
 * flagged `link`); the count covers them too.
 *
 * @param {Buffer} buf
 * @returns {{
 *   files: Array<{ path: string, type: 'file'|'link'|'error', raw?: string, norm?: string, size?: number, detail?: string }>,
 *   scan: Array<{ path: string, size: number|null, mtime: number|null, hash: string|null, flags: Array<{ name: string, line: number|null }> }>,
 *   end: { count: number },
 * }}
 * @throws {IhadropError} audit-manifest-invalid when the end marker is missing, the count is wrong or a record is malformed
 */
export function parseManifest(buf) {
  const parts = buf.toString('utf8').split('\0');
  // Output ends with a NUL, so the last element is the empty remainder.
  if (parts.pop() !== '') throw invalid('truncated output');
  const files = [];
  const scan = [];
  let i = 0;
  const take = (n) => {
    if (i + n > parts.length) throw invalid('truncated record');
    const r = parts.slice(i, i + n);
    i += n;
    return r;
  };
  while (i < parts.length) {
    const [tag] = take(1);
    if (tag === 'END') {
      const [raw] = take(1);
      if (!/^\d+$/.test(raw)) throw invalid(`bad end count: ${raw}`);
      const count = Number(raw);
      if (i !== parts.length) throw invalid('data after the end marker');
      const records = files.length + scan.length;
      if (count !== records) throw invalid(`count ${count} does not match ${records} records`);
      return { files, scan, end: { count } };
    }
    if (tag === 'S') {
      const [p, size, mtime, hash, flags] = take(5);
      if (size !== '-' && !/^\d+$/.test(size)) throw invalid(`bad size for ${p}`);
      if (mtime !== '-' && !/^\d+$/.test(mtime)) throw invalid(`bad mtime for ${p}`);
      if (hash !== '-' && !/^[0-9a-f]+$/.test(hash)) throw invalid(`bad hash for ${p}`);
      scan.push({
        path: p,
        size: size === '-' ? null : Number(size),
        mtime: mtime === '-' ? null : Number(mtime),
        hash: hash === '-' ? null : hash,
        flags: parseFlags(p, flags),
      });
      continue;
    }
    if (tag === 'F') {
      const [p, raw, norm, size] = take(4);
      if (!/^\d+$/.test(size)) throw invalid(`bad size for ${p}`);
      files.push({ path: p, type: 'file', raw, norm, size: Number(size) });
    } else if (tag === 'L') {
      const [p] = take(1);
      files.push({ path: p, type: 'link' });
    } else if (tag === 'E') {
      const [p, detail] = take(2);
      files.push({ path: p, type: 'error', detail });
    } else {
      throw invalid(`unknown record type: ${tag}`);
    }
  }
  throw invalid('missing end marker');
}

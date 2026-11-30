import { compileExclude, toLocalRel } from '../paths.js';
import { isSafeRelPath } from './backup.js';

// The project file itself is never deployed (built-in exclusion).
const PROJECT_FILE = '.ihadrop.json';
// Repository plumbing that has no business in a webroot: excluded always, on
// top of the project's `exclude` (listed as excluded like any other).
export const BUILTIN_EXCLUDE = ['.gitignore', '.gitattributes', '.gitmodules', '/.gitlab-ci.yml', '/.github', '/.gitlab'];
const SYMLINK = '120000';
const SUBMODULE = '160000';
const EXECUTABLE = '100755';
// The LFS spec keeps pointer files under 1024 bytes.
const LFS_POINTER_MAX = 1024;
const LFS_PREFIX =Buffer.from('version https://git-lfs.github.com/spec/v1');

function isLfsPointer(buf) {
  return buf.length >= LFS_PREFIX.length && buf.subarray(0, LFS_PREFIX.length).equals(LFS_PREFIX);
}

/**
 * True when a checked item became executable in git in this range
 * (`execBit`) but the upload will not give it the bit: a new file gets the
 * server's default mode and an existing one keeps its mode. The human has to
 * chmod it; the tool only says so.
 * @param {{ execBit?: boolean, target: string|null, server: { mode: number }|null }} item
 */
export function lacksExecBit(item) {
  if (item.execBit !== true || item.target === null) return false;
  return !item.server || !Number.isInteger(item.server.mode) || (item.server.mode & 0o111) === 0;
}

/**
 * Builds the filtered change list for base..head. A change whose file is
 * executable at head but was not at base (added as 100755, or the bit was
 * set together with a content change) carries `execBit: true`.
 * @returns {Promise<{ changes: object[], outside: string[], excluded: string[],
 *   skipped: Array<{ path: string, reason: 'symlink'|'submodule'|'lfs'|'mode-only'|'non-utf8-path'|'non-utf8-rename'|'unsafe-path' }> }>}
 */
export async function buildChanges({ git, base, head, localRoot = '.', exclude = [] }) {
  const userExcluded = compileExclude([...BUILTIN_EXCLUDE, ...exclude]);
  const isExcluded = (rel) => rel === PROJECT_FILE || userExcluded(rel);
  const all = await git.diffRaw(base, head);
  const outside = [];
  const skipped = [];

  // A name that is not valid UTF-8 cannot be mapped to a server path reliably.
  const entries = [];
  for (const e of all) {
    if (!e.nonUtf8) {
      entries.push(e);
      continue;
    }
    // A rename is skipped as a whole: the side with the bad name as
    // non-utf8-path, the other side as non-utf8-rename, so neither half is
    // deployed and neither disappears from the report.
    const sides = e.status === 'R'
      ? [[e.oldPath, e.oldPathNonUtf8 === true], [e.path, e.pathNonUtf8 === true]]
      : [[e.path, e.status === 'C' ? e.pathNonUtf8 === true : true]];
    for (const [p, bad] of sides) {
      const rel = toLocalRel(p, localRoot);
      if (rel === null) outside.push(p);
      else skipped.push({ path: rel, reason: bad ? 'non-utf8-path' : 'non-utf8-rename' });
    }
  }

  // One record per repo path; a rename contributes a delete and an add, which may merge with other entries.
  const records = new Map();
  const rec = (p) => {
    if (!records.has(p)) records.set(p, { path: p, before: null, target: null, oldMode: null, newMode: null });
    return records.get(p);
  };
  const del = (p, oid, mode) => {
    const r = rec(p);
    r.before = oid;
    r.oldMode = mode;
  };
  const add = (p, oid, mode) => {
    const r = rec(p);
    r.target = oid;
    r.newMode = mode;
  };

  for (const e of entries) {
    if (e.status === 'R') {
      del(e.oldPath, e.oldOid, e.oldMode);
      add(e.path, e.newOid, e.newMode);
    } else if (e.status === 'C') {
      // A copy leaves its source as it is: only the new path is added.
      add(e.path, e.newOid, e.newMode);
    } else {
      // A, D, M and T (type change) all describe a single path.
      if (e.oldOid !== null || e.status !== 'A') del(e.path, e.oldOid, e.oldMode);
      if (e.newOid !== null || e.status !== 'D') add(e.path, e.newOid, e.newMode);
    }
  }

  const changes = [];
  const excluded = [];
  // An LFS pointer is a small text file: only small blobs are read to look
  // for one, and their sizes come from a single git call.
  const HEX = /^[0-9a-f]+$/;
  const probes = [...new Set([...records.values()].map((r) => r.target ?? r.before).filter((o) => o !== null && HEX.test(o)))];
  const sizes = await git.blobSizes(probes);

  for (const r of records.values()) {
    // A crafted tree can hold `..`, empty segments, `\` or `:` in names: such
    // a path could leave the webroot or could not be backed up and rolled
    // back, so it is never deployed. Repo path and local path are both checked.
    if (!isSafeRelPath(r.path)) {
      skipped.push({ path: r.path, reason: 'unsafe-path' });
      continue;
    }
    const rel = toLocalRel(r.path, localRoot);
    if (rel === null) {
      outside.push(r.path);
      continue;
    }
    if (!isSafeRelPath(rel)) {
      skipped.push({ path: rel, reason: 'unsafe-path' });
      continue;
    }
    if (isExcluded(rel)) {
      excluded.push(rel);
      continue;
    }

    const modes = [r.oldMode, r.newMode];
    if (modes.includes(SYMLINK)) {
      skipped.push({ path: rel, reason: 'symlink' });
      continue;
    }
    if (modes.includes(SUBMODULE)) {
      skipped.push({ path: rel, reason: 'submodule' });
      continue;
    }
    if (r.before !== null && r.before === r.target) {
      skipped.push({ path: rel, reason: 'mode-only' });
      continue;
    }

    const probe = r.target ?? r.before;
    if (probe !== null && (sizes.get(probe) ?? Infinity) <= LFS_POINTER_MAX && isLfsPointer(await git.catBlob(probe))) {
      skipped.push({ path: rel, reason: 'lfs' });
      continue;
    }

    const { before, target } = r;
    changes.push({
      path: rel,
      repoPath: r.path,
      before,
      target,
      loadBefore: before === null ? null : () => git.catBlob(before),
      loadTarget: target === null ? null : () => git.catBlob(target),
      ...(target !== null && r.newMode === EXECUTABLE && r.oldMode !== EXECUTABLE ? { execBit: true } : {}),
    });
  }

  return { changes, outside, excluded, skipped };
}

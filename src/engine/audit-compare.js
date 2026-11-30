import path from 'node:path';
import { gitBlobId } from '../hash.js';
import { compileExclude } from '../paths.js';
import { isSafeRelPath } from './backup.js';
import { BUILTIN_EXCLUDE } from './changes.js';
import { mapLimit } from './pool.js';

/** Report categories, in the order the files are listed. */
export const AUDIT_CATEGORIES = [
  'same', 'eol-only', 'older', 'off-branch', 'foreign-change', 'missing', 'ignored', 'server-only', 'link', 'unreadable', 'excluded',
];
const ORDER = new Map(AUDIT_CATEGORIES.map((c, i) => [c, i]));
const SYMLINK = '120000';
const SUBMODULE = '160000';
const GIT_LIMIT = 8;

function toLf(buf) {
  return Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
}

/**
 * Compares the server manifest with the tree of `ref` under `localRoot`.
 * Paths in the manifest and in the result are relative to localRoot.
 * Excluded paths are only counted, not listed.
 * @param {{ git: object, ref: string, localRoot?: string, exclude?: string[], auditExclude?: string[],
 *   manifest: { files: Array<{ path: string, type: 'file'|'link'|'error', raw?: string, norm?: string, size?: number, detail?: string }> },
 *   algo: 'sha1'|'sha256' }} options
 * @returns {Promise<{ counts: Record<string, number>, files: Array<{ path: string, category: string,
 *   server?: { raw: string, norm: string, size: number }, repo?: { oid: string },
 *   origin?: { commit: string, date: string, subject: string, onBranch: boolean, branches?: string[], refDate?: string|null },
 *   detail?: string, under?: string }> }>}
 *   `origin.onBranch`: the matching commit is the audited ref or one of its ancestors
 *   (category 'older'); when false (category 'off-branch') `branches` are the refs
 *   that contain it and `refDate` the date of the path's last change on the ref.
 *   `under`: a repo file below a server directory the script reported as a symlink
 *   (category 'link') or as unreadable (category 'unreadable'), so not known to be missing.
 */
export async function compareManifest({ git, ref, localRoot = '.', exclude = [], auditExclude = [], manifest, algo }) {
  const isExcluded = compileExclude([...BUILTIN_EXCLUDE, '.ihadrop.json', ...exclude, ...auditExclude]);
  const root = path.posix.normalize(localRoot || '.').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  const toRepoPath = (rel) => (root === '.' || root === '' ? rel : `${root}/${rel}`);

  const repo = await git.treeBlobs(ref, localRoot);
  // Many files usually share one commit (a module from one branch): one lookup per commit.
  const refsCache = new Map();
  const refsOf = (commit) => {
    if (!refsCache.has(commit)) refsCache.set(commit, git.refsContaining(commit));
    return refsCache.get(commit);
  };
  const counts = Object.fromEntries(AUDIT_CATEGORIES.map((c) => [c, 0]));
  const files = [];
  const add = (entry) => {
    counts[entry.category] += 1;
    if (entry.category !== 'excluded') files.push(entry);
  };

  const both = [];
  const serverOnly = [];
  const onServer = new Set();
  for (const rec of manifest.files) {
    onServer.add(rec.path);
    if (isExcluded(rec.path)) {
      add({ path: rec.path, category: 'excluded' });
    } else if (rec.type === 'link') {
      add({ path: rec.path, category: 'link' });
    } else if (rec.type === 'error') {
      add({ path: rec.path, category: 'unreadable', detail: rec.detail });
    } else {
      const server = { raw: rec.raw, norm: rec.norm, size: rec.size };
      const blob = repo.get(rec.path);
      if (blob) both.push({ path: rec.path, server, blob });
      else serverOnly.push({ path: rec.path, server });
    }
  }

  // The script does not descend into a directory it cannot read or that is a
  // symlink: repo files below one are not known to be missing.
  const notListed = new Map();
  for (const rec of manifest.files) {
    if (rec.path !== '' && (rec.type === 'link' || rec.type === 'error')) notListed.set(rec.path, rec.type);
  }
  const coveringDir = (rel) => {
    for (let d = path.posix.dirname(rel); d !== '.' && d !== '/' && d !== ''; d = path.posix.dirname(d)) {
      if (notListed.has(d)) return d;
    }
    return null;
  };

  for (const [rel, { mode, oid }] of repo) {
    if (onServer.has(rel)) continue;
    if (isExcluded(rel)) {
      add({ path: rel, category: 'excluded' });
      continue;
    }
    if (mode === SYMLINK || mode === SUBMODULE) continue;
    const dir = coveringDir(rel);
    if (dir === null) add({ path: rel, category: 'missing', repo: { oid } });
    else add({ path: rel, category: notListed.get(dir) === 'link' ? 'link' : 'unreadable', repo: { oid }, under: dir });
  }

  const results = await mapLimit(both, GIT_LIMIT, async ({ path: rel, server, blob }) => {
    const entry = { path: rel, server, repo: { oid: blob.oid } };
    if (server.raw === blob.oid) return { ...entry, category: 'same' };
    // A submodule entry is a commit, not a blob: there is nothing to read.
    if (blob.mode !== SUBMODULE && gitBlobId(toLf(await git.catBlob(blob.oid)), algo) === server.norm) {
      return { ...entry, category: 'eol-only' };
    }
    const history = await git.pathHistory(toRepoPath(rel));
    const hit = history.find((h) => h.oid === server.raw || h.oid === server.norm);
    if (!hit) return { ...entry, category: 'foreign-change' };
    const origin = { commit: hit.commit, date: hit.date, subject: hit.subject };
    if (await git.isAncestor(hit.commit, ref)) return { ...entry, category: 'older', origin: { ...origin, onBranch: true } };
    // A version from a branch never merged into the audited ref (a hotfix, a
    // feature deployed from another branch) may be newer or older than the
    // ref's: deploying the ref would overwrite it either way.
    const [branches, refDate] = await Promise.all([refsOf(hit.commit), git.lastChangeDate(ref, toRepoPath(rel))]);
    return { ...entry, category: 'off-branch', origin: { ...origin, onBranch: false, branches, refDate } };
  });
  results.forEach(add);

  // A path that could leave the repo (`..`, `\`, ...) is never handed to git.
  const askable = serverOnly.filter((f) => isSafeRelPath(f.path));
  const ignored = await git.ignoredPaths(askable.map((f) => toRepoPath(f.path)));
  for (const f of serverOnly) {
    const category = isSafeRelPath(f.path) && ignored.has(toRepoPath(f.path)) ? 'ignored' : 'server-only';
    add({ path: f.path, category, server: f.server });
  }

  files.sort((a, b) => ORDER.get(a.category) - ORDER.get(b.category) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { counts, files };
}

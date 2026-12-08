import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { IhadropError } from './errors.js';

const MAX_BUFFER = 1024 * 1024 * 1024;
const ZERO_OID = /^0+$/;

// Inherited variables that would point git at another repository or object
// store; the working directory alone decides the repository.
const STRIPPED_ENV = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CEILING_DIRECTORIES',
];

// Replace refs could swap the content of a blob id: never honour them.
function gitEnv(extra = {}) {
  const env = { ...process.env, LC_ALL: 'C', GIT_NO_REPLACE_OBJECTS: '1', ...extra };
  for (const key of STRIPPED_ENV) delete env[key];
  return env;
}

// diffNoIndex compares server bytes with git bytes: no user or system config
// (autocrlf, eol, attributes drivers, ...) may change what it shows.
const NEUTRAL_CONFIG_ENV = { GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull, GIT_CONFIG_NOSYSTEM: '1' };
const NEUTRAL_CONFIG_ARGS = ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '-c', 'core.safecrlf=false'];

const utf8 = new TextDecoder('utf-8', { fatal: true });
const lossy = new TextDecoder('utf-8');

/** @returns {{ text: string, valid: boolean }} the path as text; invalid UTF-8 shown with U+FFFD */
function decodePath(buf) {
  try {
    return { text: utf8.decode(buf), valid: true };
  } catch {
    return { text: lossy.decode(buf), valid: false };
  }
}

/** Splits a NUL-separated buffer into its fields (the trailing empty field included). */
function splitNul(buf) {
  const out = [];
  let start = 0;
  for (let i = buf.indexOf(0, start); i !== -1; i = buf.indexOf(0, start)) {
    out.push(buf.subarray(start, i));
    start = i + 1;
  }
  out.push(buf.subarray(start));
  return out;
}

/**
 * Thin wrapper over the git CLI (execFile, no shell) bound to a working directory.
 * @param {string} cwd
 */
export function createGit(cwd) {
  /**
   * @param {string[]} args
   * @param {{ input?: Buffer, buffer?: boolean, okCodes?: number[] }} [options]
   * @returns {Promise<string|Buffer>}
   */
  function run(args, options = {}) {
    return exec(args, options).then((r) => r.stdout);
  }

  /** Like run, but also reports the exit code (one of okCodes). */
  function exec(args, { input, buffer = false, okCodes = [0], env } = {}) {
    return new Promise((resolve, reject) => {
      const child = execFile(
        'git',
        args,
        { cwd, encoding: 'buffer', maxBuffer: MAX_BUFFER, env: gitEnv(env) },
        (err, stdout, stderr) => {
          const code = err ? err.code : 0;
          if (!err || (typeof code === 'number' && okCodes.includes(code))) {
            resolve({ stdout: buffer ? stdout : stdout.toString('utf8'), code });
            return;
          }
          const text = stderr && stderr.length ? stderr.toString('utf8') : err.message;
          reject(new IhadropError('git-failed', { args: args.join(' '), stderr: text.trim() }));
        },
      );
      if (input !== undefined) child.stdin.end(input);
      else child.stdin.end();
    });
  }

  const text = async (args, options) => (await run(args, options)).trim();

  return {
    run,

    toplevel: () => text(['rev-parse', '--show-toplevel']),

    /** @returns {Promise<string|null>} null on detached HEAD */
    async currentBranch() {
      const out = await text(['symbolic-ref', '--short', '-q', 'HEAD'], { okCodes: [0, 1] });
      return out || null;
    },

    // --end-of-options: config- or user-derived names are never read as options.
    async fetch(remote, branch) {
      try {
        await run(['fetch', '--quiet', '--end-of-options', remote, branch]);
      } catch (err) {
        if (err instanceof IhadropError && err.code === 'git-failed') {
          throw new IhadropError('fetch-failed', { remote, branch });
        }
        throw err;
      }
    },

    /** @returns {Promise<string|null>} */
    async resolveCommit(rev) {
      const out = await text(['rev-parse', '--verify', '-q', '--end-of-options', `${rev}^{commit}`], { okCodes: [0, 1] });
      return out || null;
    },

    async parents(oid) {
      const out = await text(['rev-list', '--parents', '-n', '1', oid]);
      return out.split(' ').slice(1);
    },

    async isAncestor(a, b) {
      const { code } = await exec(['merge-base', '--is-ancestor', '--end-of-options', a, b], { okCodes: [0, 1] });
      return code === 0;
    },

    /** Short names of the branches, remote-tracking branches and tags that contain `commit`, sorted. */
    async refsContaining(commit) {
      const out = await text(['for-each-ref', '--format=%(refname:short)', `--contains=${commit}`, 'refs/heads', 'refs/remotes', 'refs/tags']);
      return out.split('\n').filter((l) => l !== '' && !l.endsWith('/HEAD')).sort();
    },

    /** Commit date (YYYY-MM-DD) of the last change of `repoPath` on `ref`, null when the ref never had it. */
    async lastChangeDate(ref, repoPath) {
      const out = await text(['--literal-pathspecs', 'log', '-1', '--format=%cs', '--end-of-options', ref, '--', repoPath]);
      return out === '' ? null : out;
    },

    /**
     * Paths are decoded from the raw bytes; an entry with a path that is not
     * valid UTF-8 gets `nonUtf8: true` (its path is shown with U+FFFD), and
     * `pathNonUtf8` / `oldPathNonUtf8` say which side is affected.
     * @returns {Promise<Array<{status: string, oldMode: string, newMode: string,
     *   oldOid: string|null, newOid: string|null, path: string, oldPath?: string, nonUtf8?: true,
     *   pathNonUtf8?: true, oldPathNonUtf8?: true}>>}
     */
    async diffRaw(base, head) {
      const out = await run(['diff', '--raw', '-z', '-M', '--no-abbrev', '--end-of-options', base, head], { buffer: true });
      const tokens = splitNul(out);
      const entries = [];
      let i = 0;
      while (i < tokens.length && tokens[i].length > 0) {
        const [oldMode, newMode, oldOid, newOid, statusField] = tokens[i].toString('latin1').slice(1).split(' ');
        const status = statusField[0];
        const entry = {
          status,
          oldMode,
          newMode,
          oldOid: ZERO_OID.test(oldOid) ? null : oldOid,
          newOid: ZERO_OID.test(newOid) ? null : newOid,
        };
        const paths = status === 'R' || status === 'C' ? [tokens[i + 1], tokens[i + 2]] : [tokens[i + 1]];
        const decoded = paths.map(decodePath);
        if (decoded.length === 2) {
          entry.oldPath = decoded[0].text;
          if (!decoded[0].valid) entry.oldPathNonUtf8 = true;
        }
        entry.path = decoded[decoded.length - 1].text;
        if (!decoded[decoded.length - 1].valid) entry.pathNonUtf8 = true;
        if (decoded.some((d) => !d.valid)) entry.nonUtf8 = true;
        i += 1 + paths.length;
        entries.push(entry);
      }
      return entries;
    },

    /**
     * Every blob under `localRoot` at `ref`, keyed by path relative to it.
     * Symlinks (120000) and submodules (160000) are included with their mode.
     * @param {string} ref
     * @param {string} localRoot `.` or a directory inside the repository
     * @returns {Promise<Map<string, { oid: string, mode: string }>>}
     */
    async treeBlobs(ref, localRoot) {
      const root = localRoot === '.' || localRoot === '' ? '' : localRoot.replace(/\/+$/, '');
      const args = ['ls-tree', '-r', '-z', '--full-tree', '--end-of-options', ref];
      if (root) args.push('--', `${root}/`);
      const out = await run(args, { buffer: true });
      const prefix = root ? `${root}/` : '';
      const blobs = new Map();
      for (const token of splitNul(out)) {
        if (token.length === 0) continue;
        // "<mode> SP <type> SP <oid> TAB <path>"
        const tab = token.indexOf(9);
        const [mode, , oid] = token.subarray(0, tab).toString('latin1').split(' ');
        const full = decodePath(token.subarray(tab + 1)).text;
        if (full.startsWith(prefix)) blobs.set(full.slice(prefix.length), { oid, mode });
      }
      return blobs;
    },

    /**
     * Every blob this path had in any commit of a branch, remote-tracking
     * branch or tag (not refs/stash or other refs), newest first.
     * @param {string} repoPath path relative to the repository root
     * @returns {Promise<Array<{ oid: string, commit: string, date: string, subject: string }>>}
     */
    async pathHistory(repoPath) {
      // No user-given revision arguments, so there is nothing for --end-of-options to
      // protect; the path sits after `--`. Each commit starts with a 0x01 marker.
      const out = await run(
        // --literal-pathspecs: `*`, `?` or a leading `:` in a name are not magic.
        // --full-history -m: keep versions from the side of a merge git would otherwise drop.
        ['--literal-pathspecs', 'log', '--branches', '--remotes', '--tags', '--full-history', '-m', '-z', '--format=%x01%H%x00%P%x00%cs%x00%s', '--raw', '--no-abbrev', '--', repoPath],
        { buffer: true },
      );
      // One entry per blob, named after the commit that brought that version:
      // the oldest non-merge commit with it (git lists newest first). A merge
      // (it repeats the side's blob with -m) only when no plain commit has it,
      // e.g. a version made while resolving a conflict.
      const history = [];
      const byOid = new Map();
      for (const chunk of out.toString('utf8').split('\x01')) {
        if (chunk === '') continue;
        // commit, parents, date, subject, then ":<oldmode> <newmode> <oldoid> <newoid> <status>", path, ...
        const [commit, parents, date, subject, ...rest] = chunk.split('\0');
        const merge = parents.trim().split(/\s+/).length > 1;
        for (const field of rest) {
          const meta = field.replace(/^\n/, '');
          if (!meta.startsWith(':')) continue;
          const newOid = meta.slice(1).split(' ')[3];
          if (!newOid || ZERO_OID.test(newOid)) continue;
          const known = byOid.get(newOid);
          if (!known) {
            const entry = { oid: newOid, commit, date, subject };
            byOid.set(newOid, { entry, merge });
            history.push(entry);
          } else if (!merge || known.merge) {
            // Older than what we have: a plain commit always wins over a merge.
            Object.assign(known.entry, { commit, date, subject });
            known.merge = merge;
          }
        }
      }
      return history;
    },

    /**
     * Which of these repository paths git ignores (tracked or not).
     * @param {string[]} repoPaths
     * @returns {Promise<Set<string>>}
     */
    async ignoredPaths(repoPaths) {
      if (repoPaths.length === 0) return new Set();
      const input = Buffer.from(`${repoPaths.join('\0')}\0`);
      const { stdout } = await exec(['check-ignore', '-z', '--stdin', '--no-index'], { input, buffer: true, okCodes: [0, 1] });
      return new Set(splitNul(stdout).filter((b) => b.length > 0).map((b) => decodePath(b).text));
    },

    catBlob: (oid) => run(['cat-file', 'blob', oid], { buffer: true }),

    /**
     * Sizes of blobs in one git call. Ids that are missing or not blobs
     * (e.g. a submodule commit) are left out of the map.
     * @param {string[]} oids
     * @returns {Promise<Map<string, number>>}
     */
    async blobSizes(oids) {
      const sizes = new Map();
      if (oids.length === 0) return sizes;
      const out = await run(['cat-file', '--batch-check'], { input: Buffer.from(`${oids.join('\n')}\n`) });
      for (const line of out.split('\n')) {
        const [oid, type, size] = line.split(' ');
        if (type === 'blob' && /^\d+$/.test(size ?? '')) sizes.set(oid, Number(size));
      }
      return sizes;
    },

    /** Number of commits in `from..to`. */
    async countCommits(from, to) {
      return Number(await text(['rev-list', '--count', '--end-of-options', `${from}..${to}`]));
    },

    /**
     * Commits in `from..to`, newest first: at most `max` of them, and how many there are in all.
     * @returns {Promise<{ list: Array<{ oid: string, subject: string }>, total: number }>}
     */
    async rangeCommits(from, to, max = 20) {
      const out = await run(['log', '-n', String(max), '-z', '--format=%H%x00%s', '--end-of-options', `${from}..${to}`]);
      const tokens = out.split('\0');
      const list = [];
      // -z: oid, subject, oid, subject, ... each NUL-terminated
      for (let i = 0; i + 1 < tokens.length; i += 2) list.push({ oid: tokens[i], subject: tokens[i + 1] });
      const total = Number(await text(['rev-list', '--count', '--end-of-options', `${from}..${to}`]));
      return { list, total };
    },

    objectFormat: () => text(['rev-parse', '--show-object-format']),

    async recentCommits(n = 10) {
      const out = await run(['log', '-n', String(n), '-z', '--format=%H%x00%P%x00%s']);
      const tokens = out.split('\0');
      // git log lists children before parents, so a first-parent commit among
      // the newest n has fewer than n chain descendants: the same n suffices.
      const firstParents = out === ''
        ? new Set()
        : new Set((await text(['rev-list', '--first-parent', '-n', String(n), 'HEAD'])).split('\n').filter(Boolean));
      const commits = [];
      // With -z every field and every record is NUL-terminated: oid, parents, subject, oid, ...
      for (let i = 0; i + 2 < tokens.length; i += 3) {
        const oid = tokens[i];
        const parents = tokens[i + 1] === '' ? 0 : tokens[i + 1].split(' ').length;
        commits.push({ oid, subject: tokens[i + 2], parents, firstParent: firstParents.has(oid) });
      }
      return commits;
    },

    /**
     * Paths of all tracked files at `ref`.
     * @returns {Promise<string[]|null>} null when `ref` does not resolve
     */
    async listTree(ref) {
      const { code } = await exec(['rev-parse', '--verify', '-q', '--end-of-options', `${ref}^{tree}`], { okCodes: [0, 1] });
      if (code !== 0) return null;
      const out = await run(['ls-tree', '-r', '-z', '--name-only', '--full-tree', '--end-of-options', ref], { buffer: true });
      return splitNul(out).filter((b) => b.length > 0).map((b) => decodePath(b).text);
    },

    async treeHasPath(commit, filePath) {
      const out = await text(['ls-tree', commit, '--', filePath]);
      return out !== '';
    },

    /**
     * Unified diff of two buffers (null = empty side, labelled /dev/null).
     * `ignoreCrAtEol`: a CR at the end of a line is not a difference.
     * @returns {Promise<string>} empty string when identical
     */
    async diffNoIndex(a, b, { labelA, labelB, ignoreCrAtEol = false }) {
      const dir = await mkdtemp(path.join(tmpdir(), 'ihadrop-diff-'));
      try {
        await writeFile(path.join(dir, 'a'), a ?? Buffer.alloc(0));
        await writeFile(path.join(dir, 'b'), b ?? Buffer.alloc(0));
        const tmpGit = createGit(dir);
        const raw = await tmpGit.run(
          // the user's external diff drivers and textconv filters never run here
          [...NEUTRAL_CONFIG_ARGS, 'diff', '--no-index', '--no-color', '--no-prefix', '--no-ext-diff', '--no-textconv',
            ...(ignoreCrAtEol ? ['--ignore-cr-at-eol'] : []), '--', 'a', 'b'],
          { okCodes: [0, 1], env: NEUTRAL_CONFIG_ENV },
        );
        const nameA = a === null ? '/dev/null' : labelA;
        const nameB = b === null ? '/dev/null' : labelB;
        return relabel(raw, nameA, nameB);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

// Replaces the temp file names in the diff header (everything before the first hunk).
function relabel(diff, nameA, nameB) {
  if (diff === '') return diff;
  const lines = diff.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('@@')) break;
    if (line.startsWith('diff --git ')) lines[i] = `diff --git ${nameA} ${nameB}`;
    else if (line.startsWith('--- ')) lines[i] = `--- ${nameA}`;
    else if (line.startsWith('+++ ')) lines[i] = `+++ ${nameB}`;
    else if (line.startsWith('Binary files ')) lines[i] = `Binary files ${nameA} and ${nameB} differ`;
  }
  return lines.join('\n');
}

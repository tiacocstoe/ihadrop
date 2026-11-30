import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createGit } from '../../src/git.js';

const execFileAsync = promisify(execFile);

// Keep test commits independent of the developer's global git configuration.
const SAFE_CONFIG = [
  '-c', 'commit.gpgsign=false',
  '-c', 'core.autocrlf=false',
  '-c', `core.hooksPath=${devNull}`,
];

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', [...SAFE_CONFIG, ...args], {
    cwd,
    env: { ...process.env, LC_ALL: 'C' },
    maxBuffer: 1024 * 1024 * 1024,
  });
  return stdout.trim();
}

/**
 * Creates a throwaway repo (branch main) with a bare `origin` remote.
 * @param {{ objectFormat?: 'sha1'|'sha256' }} [options]
 */
export async function makeRepo({ objectFormat = 'sha1' } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'ihadrop-repo-'));
  const dir = path.join(root, 'work');
  const origin = path.join(root, 'origin.git');
  const fmt = `--object-format=${objectFormat}`;
  try {
    await mkdir(dir);
    await git(root, ['init', '--quiet', '-b', 'main', fmt, dir]);
    await git(root, ['init', '--quiet', '--bare', '-b', 'main', fmt, origin]);
    await git(dir, ['config', 'user.name', 'Test']);
    await git(dir, ['config', 'user.email', 'test@example.com']);
    await git(dir, ['remote', 'add', 'origin', origin]);
  } catch (err) {
    await rm(root, { recursive: true, force: true });
    throw err;
  }

  return {
    dir,
    origin,
    git: createGit(dir),
    /** Writes/deletes files (null = delete), commits everything, returns the commit oid. */
    async commit(files, msg) {
      for (const [name, content] of Object.entries(files)) {
        const full = path.join(dir, name);
        if (content === null) {
          await rm(full, { force: true });
        } else {
          await mkdir(path.dirname(full), { recursive: true });
          await writeFile(full, content);
        }
      }
      await git(dir, ['add', '-A']);
      await git(dir, ['commit', '--quiet', '--allow-empty', '-m', msg]);
      return git(dir, ['rev-parse', 'HEAD']);
    },
    /**
     * Commits one file whose name is given as raw bytes (e.g. not valid
     * UTF-8), on top of the current index. Returns the commit oid.
     */
    async commitRawPath(nameBytes, content, msg) {
      const g = createGit(dir);
      const oid = (await g.run(['hash-object', '-w', '--stdin'], { input: Buffer.from(content) })).trim();
      const entry = Buffer.concat([Buffer.from(`100644 ${oid}\t`), nameBytes, Buffer.from([0])]);
      await g.run(['update-index', '-z', '--index-info'], { input: entry });
      await g.run([...SAFE_CONFIG, 'commit', '--quiet', '-m', msg]);
      return (await g.run(['rev-parse', 'HEAD'])).trim();
    },
    /**
     * Creates a commit from a hand-crafted tree, bypassing git's own name
     * checks (e.g. an entry named `..`). `tree` maps entry names to file
     * content (string) or to a nested tree object. Moves `main` to the new
     * commit and returns its oid.
     */
    async commitCraftedTree(tree, msg, parent) {
      const g = createGit(dir);
      const hexLen = (await g.run(['rev-parse', '--show-object-format'])).trim() === 'sha256' ? 64 : 40;
      const write = async (node) => {
        const entries = [];
        for (const [name, value] of Object.entries(node)) {
          const isTree = typeof value !== 'string';
          const oid = isTree
            ? await write(value)
            : (await g.run(['hash-object', '-w', '--stdin'], { input: Buffer.from(value) })).trim();
          if (oid.length !== hexLen) throw new Error('unexpected oid length');
          entries.push(Buffer.concat([Buffer.from(`${isTree ? '40000' : '100644'} ${name}\0`), Buffer.from(oid, 'hex')]));
        }
        const input = Buffer.concat(entries);
        return (await g.run(['hash-object', '-t', 'tree', '-w', '--stdin', '--literally'], { input })).trim();
      };
      const root = await write(tree);
      const args = [...SAFE_CONFIG, 'commit-tree', root, '-m', msg];
      if (parent) args.push('-p', parent);
      const oid = (await g.run(args)).trim();
      await g.run(['update-ref', 'refs/heads/main', oid]);
      return oid;
    },
    /** Merges `branch` into the current branch with a merge commit, returns its oid. */
    async merge(branch, msg) {
      await git(dir, ['merge', '--quiet', '--no-ff', '-m', msg, branch]);
      return git(dir, ['rev-parse', 'HEAD']);
    },
    async push(branch) {
      await git(dir, ['push', '--quiet', 'origin', branch]);
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

import path from 'node:path';
import { lacksExecBit } from './changes.js';

const MODULE_MAIN = /^modules\/([^/]+)\/([^/]+)\.php$/;
const VERSION = /\$this->version\s*=\s*['"]([^'"]+)['"]/;
const CACHE_EXT = /\.(tpl|twig|ya?ml)$/;
const CACHE_PREFIXES = ['themes/', 'config/', 'app/config/'];

async function versionOf(load) {
  if (!load) return null;
  const m = VERSION.exec((await load()).toString('utf8'));
  return m ? m[1] : null;
}

/**
 * Post-deploy reminders (text only, no action) from the applied actions.
 * Paths are localRoot-relative; the upgrade directory is looked up in the repo at `head`.
 *
 * @param {{ git: { treeHasPath: (commit: string, p: string) => Promise<boolean> }, head: string,
 *   localRoot: string, applied: Array<{ op: 'write'|'delete', item: object }> }} p
 * @returns {Promise<Array<{ code: 'module-upgrade', module: string } | { code: 'clear-cache', paths: string[] }
 *   | { code: 'chmod-exec', paths: string[] }>>}
 */
export async function computeReminders({ git, head, localRoot, applied }) {
  const reminders = [];
  const modules = new Set();
  const cachePaths = [];
  const execPaths = [];

  for (const { op, item } of applied) {
    const rel = item.path;
    if (op === 'write' && lacksExecBit(item)) execPaths.push(rel);
    if (CACHE_EXT.test(rel) || CACHE_PREFIXES.some((p) => rel.startsWith(p))) cachePaths.push(rel);

    const m = op === 'write' ? MODULE_MAIN.exec(rel) : null;
    if (!m || m[1] !== m[2] || modules.has(m[1])) continue;
    const before = await versionOf(item.loadBefore);
    const target = await versionOf(item.loadTarget);
    if (before === null || target === null || before === target) continue;
    const upgradeDir = path.posix.join(localRoot, 'modules', m[1], 'upgrade');
    if (await git.treeHasPath(head, upgradeDir)) {
      modules.add(m[1]);
      reminders.push({ code: 'module-upgrade', module: m[1] });
    }
  }

  if (cachePaths.length > 0) reminders.push({ code: 'clear-cache', paths: cachePaths });
  if (execPaths.length > 0) reminders.push({ code: 'chmod-exec', paths: execPaths });
  return reminders;
}

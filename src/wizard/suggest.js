import { access, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

// Entries the wizard offers for the project `exclude`, in this order.
const EXCLUDE_CANDIDATES = ['CLAUDE.md', '/.claude', '/docs', '/_dev', '/.docker', 'docker-compose.yml'];
const PRESTASHOP_MARKERS = ['config/defines.inc.php', 'classes/PrestaShopAutoload.php'];
const ADMIN_MARKERS = ['ajax-tab.php', 'get-file-admin.php'];
const PRESTASHOP_AUDIT_EXCLUDE = ['/img/p', '/img/tmp', '/cache', '/var/cache', '/var/logs', '/log', '/upload', '/download', '.DS_Store'];
const DEFAULT_KEYS = ['id_ed25519', 'id_rsa'];

/** A name that satisfies SAFE_NAME (project names end up in paths). */
export function suggestProjectName(toplevel) {
  const name = path.basename(toplevel)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/-+$/, '');
  return name === '' ? 'project' : name;
}

async function exists(fsImpl, file) {
  try {
    await fsImpl.access(file);
    return true;
  } catch {
    return false;
  }
}

/** Candidate excludes present in HEAD or in the working directory. */
export async function suggestExclude({ git, toplevel, fsImpl = { access } }) {
  const tree = (await git.listTree('HEAD')) ?? [];
  const found = [];
  for (const entry of EXCLUDE_CANDIDATES) {
    const rel = entry.replace(/^\//, '');
    const inTree = tree.some((p) => p === rel || p.startsWith(`${rel}/`));
    if (inTree || (await exists(fsImpl, path.join(toplevel, rel)))) found.push(entry);
  }
  return found;
}

/** The (renamed) admin directory: the top-level directory holding an admin marker file, or null. Pure. */
export function findAdminDir(paths) {
  for (const file of paths) {
    const parts = file.split('/');
    if (parts.length === 2 && ADMIN_MARKERS.includes(parts[1])) return parts[0];
  }
  return null;
}

/** Recognises a PrestaShop checkout and its (renamed) admin directory from tracked files in HEAD. */
export async function detectPrestaShop(git) {
  const tree = (await git.listTree('HEAD')) ?? [];
  const prestashop = PRESTASHOP_MARKERS.some((m) => tree.includes(m));
  if (!prestashop) return { prestashop: false, adminDir: null };
  return { prestashop, adminDir: findAdminDir(tree) };
}

export function prestashopAuditExclude(adminDir) {
  return adminDir ? [...PRESTASHOP_AUDIT_EXCLUDE, `/${adminDir}/backups`, `/${adminDir}/autoupgrade`] : [...PRESTASHOP_AUDIT_EXCLUDE];
}

export function suggestEnvName(existing) {
  return existing.includes('prod') ? 'stage' : 'prod';
}

async function branchesUnder(git, prefix) {
  const out = await git.run(['for-each-ref', '--format=%(refname)', '--', prefix]);
  return out.split('\n').filter(Boolean).map((r) => r.slice(prefix.length));
}

/** prod/production: main or master (origin first, then local); others: same-named origin branch; else the current branch. */
export async function suggestBranch({ git, envName }) {
  const remote = await branchesUnder(git, 'refs/remotes/origin/');
  if (envName === 'prod' || envName === 'production') {
    const local = await branchesUnder(git, 'refs/heads/');
    for (const list of [remote, local]) {
      for (const name of ['main', 'master']) if (list.includes(name)) return name;
    }
  } else if (remote.includes(envName)) {
    return envName;
  }
  return git.currentBranch();
}

/** The privateKey used by most environments across the user's private configs, as written. */
export async function suggestPrivateKey({ configDir, homeDir, fsImpl = { readFile, readdir, access } }) {
  const counts = new Map();
  let files = [];
  try {
    files = (await fsImpl.readdir(configDir)).filter((f) => f.endsWith('.json'));
  } catch {
    // no config directory yet
  }
  for (const file of files) {
    try {
      const envs = JSON.parse(await fsImpl.readFile(path.join(configDir, file), 'utf8'))?.environments;
      if (envs === null || typeof envs !== 'object') continue;
      for (const env of Object.values(envs)) {
        const key = env?.privateKey;
        if (typeof key === 'string' && key !== '') counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    } catch {
      // unreadable or invalid file
    }
  }
  let best = null;
  for (const [key, n] of counts) if (best === null || n > counts.get(best)) best = key;
  if (best !== null) return best;
  for (const name of DEFAULT_KEYS) {
    if (await exists(fsImpl, path.join(homeDir, '.ssh', name))) return `~/.ssh/${name}`;
  }
  return null;
}

/** Prompt defaults: login and key from a leftover private entry, the rest from the first existing environment. */
export function envDefaults({ projectEnvs, privateEnvs, envName }) {
  // Entries come from files that may hold anything: only objects count.
  const entry = (v) => (v !== null && typeof v === 'object' ? v : {});
  const [firstName] = Object.keys(projectEnvs);
  const first = firstName === undefined ? {} : entry(projectEnvs[firstName]);
  const firstPrivate = firstName === undefined ? {} : entry(privateEnvs[firstName]);
  const leftover = Object.hasOwn(privateEnvs, envName) ? entry(privateEnvs[envName]) : {};
  return {
    protocol: first.protocol,
    host: first.host ?? firstPrivate.host,
    port: first.port ?? firstPrivate.port,
    username: leftover.username ?? firstPrivate.username,
    privateKey: leftover.privateKey ?? firstPrivate.privateKey,
  };
}

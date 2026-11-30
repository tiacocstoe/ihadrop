import { findAdminDir } from '../wizard/suggest.js';

const PHP_EXT = new Set(['php', 'phtml', 'phar', 'php3', 'php4', 'php5', 'php7', 'php8', 'phps', 'inc']);
// Extensions the server script reads for content rules (spec, "Raport").
const TEXT_EXT = new Set(['js', 'ini', 'html', 'htm', 'tpl', 'twig', 'txt', 'css', 'json', 'xml', 'svg']);
const STATE_FLAGS = new Set(['not-read-size', 'not-read', 'link', 'pattern-error']);
// Flags that are not named patterns: states, recognitions and the rules that are categories of their own.
const NOT_PATTERNS = new Set([...STATE_FLAGS, 'std-index', 'std-htaccess-deny', 'php-in-image', 'htaccess-handler', 'user-ini']);
// Unknown (future) flag names count as patterns rather than being dropped.
const isPattern = (name) => !NOT_PATTERNS.has(name);

const DATA_DIRS = ['img', 'upload', 'download', 'mails', 'translations'];
const GENERATED = [/^var\/cache(\/|$)/, /^cache\/smarty\/compile(\/|$)/, /^cache\/smarty\/cache(\/|$)/, /^cache\/cachefs(\/|$)/, /^themes\/[^/]+\/cache(\/|$)/, /^themes\/[^/]+\/assets\/cache(\/|$)/];

/** Higher is worse. A file's weight is the maximum over its categories. */
const WEIGHTS = {
  'changed-since-accepted': 100,
  'executable-in-data-dir': 100,
  'hidden-php': 85,
  'php-in-template-dir': 85,
  'htaccess-handler': 80,
  'user-ini': 70,
  'php-in-image': 60,
  'suspicious-pattern': 50,
  symlink: 45,
  'php-outside-git': 30,
  'js-outside-git': 20,
  recent: 10,
};

const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);

/** PHP-executable name: any extension segment from the list, so `x.php.jpg` counts; case-insensitive. */
export function isPhpPath(p) {
  const segs = baseName(p).toLowerCase().split('.');
  return segs.slice(1).some((s) => PHP_EXT.has(s));
}

/** Directories PrestaShop regenerates; no structural rules there (content rules still apply). */
export function isGeneratedDir(p) {
  return GENERATED.some((re) => re.test(p));
}

/** The data directory a path sits in (as a path prefix), or null. Entries must be inside the directory. */
export function dataDirOf(p, adminDir) {
  const parts = p.split('/');
  if (parts.length < 2) return null;
  const [a, b, c] = parts;
  if (DATA_DIRS.includes(a)) return a;
  if (a === 'cache') return b === 'cachefs' || (b === 'smarty' && c === 'compile') ? null : 'cache';
  if (a === 'var') return b === 'cache' ? null : 'var';
  if (adminDir && a === adminDir && parts.length > 2 && ['backups', 'import', 'export'].includes(b)) return `${a}/${b}`;
  if (a === 'modules' && parts.length > 3 && c === 'logs') return `modules/${b}/logs`;
  return null;
}

// Hidden PHP files that developer tools create (lowercase names).
const DEV_HIDDEN_PHP = new Set(['.php-cs-fixer.php', '.php-cs-fixer.dist.php', '.phpstorm.meta.php']);

/** A PHP name that starts with a dot (hidden from a plain `ls`), except known dev tool configs. */
export function isHiddenPhp(p) {
  const base = baseName(p);
  return base.startsWith('.') && !DEV_HIDDEN_PHP.has(base.toLowerCase());
}

/** Directories that hold only templates: `<admin>/themes/`, `themes/<t>/templates/`, `modules/<m>/views/templates/`. */
export function isTemplateDir(p, adminDir) {
  if (adminDir && p.startsWith(`${adminDir}/themes/`)) return true;
  return /^themes\/[^/]+\/templates\//.test(p) || /^modules\/[^/]+\/views\/templates\//.test(p);
}

function isCodeFile(p) {
  const base = baseName(p).toLowerCase();
  return isPhpPath(p) || base.endsWith('.js') || base === '.htaccess' || base === '.user.ini';
}

function isTextChecked(p) {
  const base = baseName(p).toLowerCase();
  if (isPhpPath(p) || base === '.htaccess') return true;
  const dot = base.lastIndexOf('.');
  return dot >= 0 && TEXT_EXT.has(base.slice(dot + 1));
}

const oidOf = (v) => (typeof v === 'string' ? v : v?.oid);

function finding(r, categories) {
  return {
    path: r.path,
    categories,
    patterns: r.flags.filter((f) => isPattern(f.name)).map((f) => ({ name: f.name, line: f.line })),
    size: r.size,
    mtime: r.mtime === null ? null : new Date(r.mtime * 1000),
    hash: r.hash,
    // A symlink on the server: its content is never fetched (reading would follow it).
    link: r.flags.some((f) => f.name === 'link'),
    weight: categories.length === 0 ? 0 : Math.max(...categories.map((c) => WEIGHTS[c])),
  };
}

/**
 * Turns scan records into findings. Pure: no I/O.
 *
 * `tree` maps server-relative paths to blob oids (values may also be the
 * `{ oid, mode }` objects `git.treeBlobs` returns; it already strips localRoot).
 * `accepted` maps path to the accepted hash.
 *
 * Counts: `files` all records; `contentChecked` text-like records that were
 * read without a state flag; `notReadSize`/`notReadSizePaths` text over the
 * size limit; `notRead` and `patternError` paths that were not (fully) checked;
 * `accepted` records matching an accepted hash; `acceptedMissing` accepted
 * paths the scan did not see.
 *
 * `recent` lists non-accepted code files outside git or differing from it
 * with an mtime within `sinceDays`, except in generated directories (they are
 * rewritten constantly, so they would drown the section).
 */
export function classifyScan({ records, tree, accepted, now, sinceDays }) {
  const adminDir = findAdminDir(tree.keys()) ?? findAdminDir(records.map((r) => r.path));
  const cutoff = now.getTime() / 1000 - sinceDays * 86400;
  const counts = {
    files: records.length, contentChecked: 0, notReadSize: 0, notReadSizePaths: [], notRead: [], patternError: [], links: [], accepted: 0, acceptedMissing: [],
  };
  const findings = [];
  const recent = [];
  const seen = new Set();

  for (const r of records) {
    seen.add(r.path);
    const names = new Set(r.flags.map((f) => f.name));
    if (names.has('not-read')) counts.notRead.push(r.path);
    if (names.has('pattern-error')) counts.patternError.push(r.path);
    if (names.has('not-read-size')) {
      counts.notReadSize++;
      counts.notReadSizePaths.push(r.path);
    }
    if (isTextChecked(r.path) && ![...names].some((n) => STATE_FLAGS.has(n))) counts.contentChecked++;

    const categories = [];
    let skip = false;
    const acceptedHash = accepted.get(r.path);
    if (acceptedHash !== undefined) {
      if (r.hash !== null && r.hash === acceptedHash) {
        counts.accepted++;
        skip = true;
      } else {
        categories.push('changed-since-accepted');
      }
    }
    // Tracked and identical to git (hash known): out of scope for every rule.
    const entry = tree.get(r.path);
    const treeOid = oidOf(entry);
    if (treeOid !== undefined && r.hash !== null && r.hash === treeOid) skip = true;
    // A symlink git tracks as a symlink (mode 120000) is expected.
    if (names.has('link') && typeof entry === 'object' && entry?.mode === '120000') skip = true;
    if (skip) continue;

    const php = isPhpPath(r.path);
    const generated = isGeneratedDir(r.path);
    const stdIndex = names.has('std-index');
    const dataDir = dataDirOf(r.path, adminDir);

    if (names.has('link') && (dataDir !== null || php)) categories.push('symlink');
    if (!generated && !stdIndex) {
      if (php && isHiddenPhp(r.path)) categories.push('hidden-php');
      if (php && isTemplateDir(r.path, adminDir)) categories.push('php-in-template-dir');
      if (php && dataDir !== null) categories.push('executable-in-data-dir');
      else if (php) categories.push('php-outside-git');
      else if (baseName(r.path).toLowerCase().endsWith('.js')) categories.push('js-outside-git');
    }
    if (names.has('htaccess-handler')) categories.push('htaccess-handler');
    if (names.has('user-ini')) categories.push('user-ini');
    if (names.has('php-in-image')) categories.push('php-in-image');
    if ([...names].some(isPattern)) categories.push('suspicious-pattern');

    if (categories.length > 0) findings.push(finding(r, categories));
    else if (names.has('link')) counts.links.push(r.path);
    if (!generated && !stdIndex && r.mtime !== null && r.mtime >= cutoff && isCodeFile(r.path)) recent.push(finding(r, ['recent']));
  }

  for (const p of accepted.keys()) if (!seen.has(p)) counts.acceptedMissing.push(p);

  const byWeight = (a, b) => b.weight - a.weight || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  findings.sort(byWeight);
  recent.sort((a, b) => (b.mtime?.getTime() ?? 0) - (a.mtime?.getTime() ?? 0) || byWeight(a, b));
  return { findings, recent, counts };
}

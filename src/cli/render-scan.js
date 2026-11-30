import path from 'node:path';
import { DEFAULT_SINCE_DAYS, planFetch } from '../engine/scan.js';
import { painter, targetLine } from './render.js';
import { GROUP_MIN } from './render-audit.js';
import { formatSize } from './render-prune.js';
import { safeT, visibleLine } from './sanitize.js';

// Paths, pattern names, details and server output come from the server or
// from files on disk: printed through `visibleLine` or as `safeT` parameters.

/** Categories in the order of their weight (scan-classify WEIGHTS); a finding is listed under the first it has. */
export const SCAN_CATEGORIES = [
  'changed-since-accepted', 'executable-in-data-dir', 'hidden-php', 'php-in-template-dir', 'htaccess-handler', 'user-ini', 'php-in-image',
  'suspicious-pattern', 'symlink', 'php-outside-git', 'js-outside-git',
];
const ALARM = new Set(['changed-since-accepted', 'executable-in-data-dir', 'hidden-php', 'php-in-template-dir', 'htaccess-handler', 'user-ini', 'php-in-image']);
const MIXED = Symbol('mixed');
// Patterns that also hit ordinary generated or bundled code: alone they do not stop folding.
const WEAK_PATTERNS = new Set(['long-line']);

const short = (oid) => (typeof oid === 'string' ? oid.slice(0, 10) : '-');
const done = (lines) => (lines.length === 0 ? '' : `${lines.join('\n')}\n`);
const list = (v) => (Array.isArray(v) ? v : []);
const strings = (v) => list(v).filter((x) => typeof x === 'string');

function section(lines, header, entries) {
  if (entries.length === 0) return;
  lines.push(header);
  for (const entry of entries) lines.push(`  ${entry}`);
}

const p2 = (n) => String(n).padStart(2, '0');
/** A Date or a date string (a saved scan) as local `YYYY-MM-DD HH:MM`; '-' when unknown. */
function localTime(value) {
  const d = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  if (d === null || Number.isNaN(d.getTime())) return { day: '-', time: '-' };
  return { day: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`, time: `${p2(d.getHours())}:${p2(d.getMinutes())}` };
}

const primaryOf = (f) => SCAN_CATEGORIES.find((c) => list(f.categories).includes(c)) ?? null;
const label = (t, c) => (SCAN_CATEGORIES.includes(c) ? t(`scan.category.${c}`) : visibleLine(String(c)));

/** `name:line, ...` of a finding's content patterns. */
function patternText(f) {
  return list(f.patterns)
    .filter((x) => x !== null && typeof x === 'object')
    .map((x) => (x.line === null || x.line === undefined ? visibleLine(String(x.name)) : `${visibleLine(String(x.name))}:${visibleLine(String(x.line))}`))
    .join(', ');
}

/**
 * One finding: path, the categories other than `skip`, patterns with line
 * numbers, mtime (local date and time) and size. `t` must be a safeT translator.
 */
export function findingLine(f, t, { decimal = '.', skip = null } = {}) {
  const extras = list(f.categories).filter((c) => c !== skip).map((c) => label(t, c));
  const patterns = patternText(f);
  if (patterns !== '') extras.push(t('scan.patterns', { list: patterns }));
  const { day, time } = localTime(f.mtime);
  const size = Number.isFinite(f.size) ? formatSize(f.size, decimal) : '-';
  return `${visibleLine(String(f.path))}${extras.length > 0 ? ` (${extras.join('; ')})` : ''} - ${day} ${time}, ${size}`;
}

/**
 * Directory folding as in the audit report: a directory whose findings (at
 * least GROUP_MIN) all have one single category and no pattern is one line.
 * A weak pattern (WEAK_PATTERNS) alone does not stop folding when the file has
 * a structural category: the folded line counts those hits. Anything with
 * another pattern or several structural categories is always listed.
 */
function folding(findings) {
  const cat = new Map();
  const size = new Map();
  const weak = new Map();
  for (const f of findings) {
    const c = foldCategory(f);
    const hasWeak = list(f.patterns).length > 0;
    const segs = String(f.path).split('/');
    for (let i = 1; i < segs.length; i++) {
      const dir = segs.slice(0, i).join('/');
      const known = cat.get(dir);
      cat.set(dir, known === undefined || known === c ? c : MIXED);
      size.set(dir, (size.get(dir) ?? 0) + 1);
      if (hasWeak) weak.set(dir, (weak.get(dir) ?? 0) + 1);
    }
  }
  return (f, category) => {
    const segs = String(f.path).split('/');
    for (let i = 1; i < segs.length; i++) {
      const dir = segs.slice(0, i).join('/');
      if (cat.get(dir) === category && size.get(dir) >= GROUP_MIN) return { dir, count: size.get(dir), weak: weak.get(dir) ?? 0 };
    }
    return null;
  };
}

/** The one category a finding folds under, or MIXED when it must be listed on its own. */
function foldCategory(f) {
  const patterns = list(f.patterns);
  if (patterns.some((p) => !WEAK_PATTERNS.has(p?.name))) return MIXED;
  const categories = list(f.categories).filter((c) => patterns.length === 0 || c !== 'suspicious-pattern');
  return categories.length === 1 ? categories[0] : MIXED;
}

/** Plain paths, a directory with at least GROUP_MIN of them folded into one line. */
function foldedPaths(paths, t) {
  const items = paths.map((p) => ({ path: p, categories: ['path'], patterns: [] }));
  const groupOf = folding(items);
  const entries = [];
  const shown = new Set();
  for (const f of items) {
    const group = groupOf(f, 'path');
    if (group === null) entries.push(visibleLine(f.path));
    else if (!shown.has(group.dir)) {
      shown.add(group.dir);
      entries.push(t('audit.group', { dir: visibleLine(group.dir), count: group.count }));
    }
  }
  return entries;
}

function findingsLines(findings, t, paint, decimal) {
  const lines = [];
  if (findings.length === 0) {
    lines.push(t('scan.findings.none'));
    return lines;
  }
  lines.push(paint('bold', t('scan.findings.header', { count: findings.length })));
  const groupOf = folding(findings);
  const known = SCAN_CATEGORIES.map((c) => [c, findings.filter((f) => primaryOf(f) === c)]);
  const unknown = findings.filter((f) => primaryOf(f) === null);
  for (const [category, files] of known) {
    if (files.length === 0) continue;
    const header = `${label(t, category)} (${files.length}):`;
    const entries = [];
    const shown = new Set();
    for (const f of files) {
      const group = groupOf(f, category);
      if (group === null) entries.push(findingLine(f, t, { decimal, skip: category }));
      else if (!shown.has(group.dir)) {
        shown.add(group.dir);
        entries.push(group.weak > 0
          ? t('scan.group-weak', { dir: group.dir, count: group.count, weak: group.weak })
          : t('audit.group', { dir: group.dir, count: group.count }));
      }
    }
    section(lines, ALARM.has(category) ? paint(['bold', 'red'], header) : paint('bold', header), entries);
  }
  section(lines, '?:', unknown.map((f) => findingLine(f, t, { decimal })));
  return lines;
}

/** Recently changed code grouped by local day, newest first (as the engine sorts it). */
function recentLines(recent, t, sinceDays) {
  const lines = [];
  if (recent.length === 0) return lines;
  lines.push(t('scan.recent.header', { days: sinceDays, count: recent.length }));
  let day = null;
  for (const f of recent) {
    const at = localTime(f.mtime);
    if (at.day !== day) {
      day = at.day;
      lines.push(`  ${day}:`);
    }
    lines.push(`    ${at.time} ${visibleLine(String(f.path))}`);
  }
  return lines;
}

/** The fixed "what this scan does not check" section (every report with a scan). */
function limitLines(t, { mode, fetch }) {
  const keys = [
    'database', 'outside', 'git', ...(mode === 'deep' ? ['short-tag'] : ['images']), 'multiline', 'text', 'files-match', 'special-files', 'noise',
    ...(fetch ? ['fetch-window'] : []),
  ];
  return [t('scan.limits.header'), ...keys.map((k) => `  ${t(`scan.limits.${k}`)}`)];
}

function bodyLines(result, t, paint, { decimal, sinceDays, fetchRequested }) {
  const report = result.report;
  const c = report.counts ?? {};
  const findings = list(report.findings);
  const lines = [t('scan.counts', { files: c.files ?? 0, checked: c.contentChecked ?? 0, findings: findings.length })];
  if (c.notReadSize > 0) {
    const entries = foldedPaths(strings(c.notReadSizePaths), t);
    if (entries.length === 0) lines.push(t('scan.not-read-size', { count: c.notReadSize }));
    else section(lines, t('scan.not-read-size', { count: c.notReadSize }), entries);
  }
  section(lines, paint('yellow', t('scan.not-read', { count: strings(c.notRead).length })), strings(c.notRead).map(visibleLine));
  section(lines, paint('yellow', t('scan.pattern-error', { count: strings(c.patternError).length })), strings(c.patternError).map(visibleLine));
  if (strings(c.links).length > 0) lines.push(t('scan.links', { count: strings(c.links).length }));
  lines.push(...findingsLines(findings, t, paint, decimal));
  lines.push(...recentLines(list(report.recent), t, sinceDays));
  if (c.accepted > 0) lines.push(t('scan.accepted', { count: c.accepted }));
  section(lines, paint('yellow', t('scan.accepted-missing', { count: strings(c.acceptedMissing).length })),
    strings(c.acceptedMissing).map(visibleLine));
  lines.push(...limitLines(t, { mode: result.mode, fetch: fetchRequested || result.fetched !== undefined }));
  return lines;
}

function statusLine(result, t, paint) {
  switch (result.status) {
    case 'done':
      if (result.cleanup === 'failed') return paint(['bold', 'red'], t('scan.done.script-left'));
      if (result.reason === 'signal') return paint('yellow', t('scan.done.signal'));
      return paint('green', t('scan.done'));
    case 'aborted':
      return t(result.reason === 'signal' ? 'scan.aborted.signal' : 'scan.aborted.user');
    default:
      if (result.reason === 'exec-unavailable') {
        return paint(['bold', 'red'], t('scan.failed.exec-unavailable', { detail: String(result.detail ?? '-') }));
      }
      return paint(['bold', 'red'], t(result.reason === 'script-failed' ? 'scan.failed.script-failed' : 'scan.failed'));
  }
}

const skippedLines = (skipped, t) => list(skipped)
  .filter((s) => s !== null && typeof s === 'object')
  .map((s) => {
    const reason = t(`scan.skip.${s.reason}`);
    return `${visibleLine(String(s.path))} - ${reason === `scan.skip.${s.reason}` ? visibleLine(String(s.reason)) : reason}`;
  });

/** What was downloaded (or why not) and the natural next step. */
function nextStepLines(result, t, paint, { fetchRequested, scanDir }) {
  const lines = [];
  const findings = list(result.report?.findings);
  if (result.status !== 'done' || findings.length === 0) return lines;
  const env = String(result.target?.env ?? '-');
  if (result.fetched) {
    const files = path.join(result.fetched.dir, 'files');
    const params = { count: result.fetched.files, dir: files };
    lines.push(result.fetched.interrupted ? paint(['bold', 'red'], t('scan.fetched.interrupted', params)) : t('scan.fetched', params));
    const skipped = skippedLines(result.fetched.skipped, t);
    section(lines, t('scan.fetch.skipped', { count: skipped.length }), skipped);
    lines.push(t('scan.fetched.next', { dir: files, list: path.join(result.fetched.dir, 'findings.json'), env }));
    return lines;
  }
  if (result.nothingToFetch) {
    lines.push(t('scan.fetch.nothing'));
    const skipped = skippedLines(result.nothingToFetch.skipped, t);
    section(lines, t('scan.fetch.skipped', { count: skipped.length }), skipped);
    lines.push(t('scan.hint.accept', { env }));
    return lines;
  }
  if (fetchRequested) {
    lines.push(t('scan.fetch.declined'));
    lines.push(t('scan.hint.accept', { env }));
    return lines;
  }
  const count = planFetch(findings).files.length;
  lines.push(count > 0 ? t('scan.hint.fetch', { env, count, dir: String(scanDir ?? '-') }) : t('scan.hint.accept', { env }));
  return lines;
}

/**
 * Report of `ihadrop scan <env>` (a runScan result) or of the scan part of
 * `audit --scan` (`inAudit`: no status, target or cleanup lines, those are
 * in the audit report; nothing when the run ended before the scan).
 *
 * `part`: 'all'; 'body' (target, mode, counts, findings, recent, accepted,
 * limits: shown before the fetch question); 'tail' (status, fetch result,
 * next step, saved id, cleanup: after it).
 *
 * @param {object} result ScanResult
 * @param {{ color?: boolean, part?: 'all'|'body'|'tail', fetchRequested?: boolean, sinceDays?: number,
 *   scanDir?: string, inAudit?: boolean }} [opts] `scanDir`: where `--fetch` puts the content
 */
export function renderScan(result, rawT, {
  color = false, part = 'all', fetchRequested = false, sinceDays = DEFAULT_SINCE_DAYS, scanDir, inAudit = false,
} = {}) {
  const t = safeT(rawT);
  const paint = painter(color);
  const decimal = rawT('prune.decimal');
  const head = part !== 'tail';
  const tail = part !== 'body';
  const lines = [];
  if (inAudit) {
    if (!result.report) return '';
    if (head) lines.push(paint('bold', t('scan.section')));
  } else {
    if (tail) lines.push(statusLine(result, t, paint));
    if (head && result.target) lines.push(paint('bold', targetLine(result.target, t)));
  }
  if (head && result.mode) lines.push(t(result.mode === 'deep' ? 'scan.mode.deep' : 'scan.mode.fast'));
  if (head && !inAudit && result.ref) lines.push(t('audit.ref', { branch: String(result.ref.branch ?? '-'), oid: short(result.ref.oid) }));
  if (tail && !inAudit) {
    const stale = strings(result.staleAuditScripts);
    section(lines, paint(['bold', 'red'], t('audit.stale', { count: stale.length })), stale.map(visibleLine));
  }
  if (head && result.report) lines.push(...bodyLines(result, t, paint, { decimal, sinceDays, fetchRequested }));
  if (!tail) return done(lines);

  if (!inAudit) {
    if (result.detail && result.reason !== 'exec-unavailable') lines.push(t('audit.detail', { detail: String(result.detail) }));
    for (const [key, text] of [['audit.stderr', result.stderr], ['audit.stdout', result.stdout]]) {
      if (typeof text === 'string' && text !== '') section(lines, t(key), text.replace(/\n$/, '').split('\n').map(visibleLine));
    }
    if (result.reason === 'script-failed' && typeof result.exitCode === 'number' && result.exitCode !== 0) {
      const silent = !result.stderr && !result.stdout;
      lines.push(t(silent ? 'audit.hint.php-silent' : 'audit.hint.php', { code: result.exitCode }));
    }
  }
  lines.push(...nextStepLines(result, t, paint, { fetchRequested, scanDir }));
  if (result.scanId) lines.push(t('scan.saved', { id: String(result.scanId), env: String(result.target?.env ?? '-') }));
  if (!inAudit) {
    const p = String(result.scriptPath ?? '-');
    if (result.cleanup === 'failed') lines.push(paint(['bold', 'red'], t('audit.cleanup.failed', { path: p })));
    else if (result.cleanup === 'ok' && result.scriptPath) lines.push(t('audit.cleanup.ok', { path: p }));
  }
  return done(lines);
}

/**
 * Lines before the `fetch <env> <path>...` question: the target, the scan whose
 * directory gets the files, and every path with its categories in that scan
 * or a note that it is not a finding there.
 */
export function fetchPathsLines({ scanId, items, target }, rawT) {
  const t = safeT(rawT);
  const lines = [];
  if (target) lines.push(targetLine(target, t));
  lines.push(t('prompt.fetch-paths.header', { id: String(scanId) }));
  for (const i of list(items)) {
    const cats = Array.isArray(i.categories) ? i.categories.map((c) => label(t, c)).join(', ') : null;
    lines.push(`  ${visibleLine(String(i.path))} - ${cats ?? t('prompt.fetch-paths.not-finding')}`);
  }
  return lines;
}

/** Report of `ihadrop fetch <env> <path>...` (a fetchPaths result). */
export function renderFetchPaths(result, rawT, { color = false } = {}) {
  const t = safeT(rawT);
  const paint = painter(color);
  const lines = [];
  if (result.status !== 'done') {
    lines.push(t(result.reason === 'signal' ? 'fetch-paths.aborted.signal' : 'fetch-paths.aborted.user'));
    return done(lines);
  }
  if (result.target) lines.push(paint('bold', targetLine(result.target, t)));
  const f = result.fetched;
  const files = path.join(f.dir, 'files');
  const params = { count: f.files, dir: files };
  lines.push(f.interrupted ? paint(['bold', 'red'], t('scan.fetched.interrupted', params)) : t('scan.fetched', params));
  const skipped = skippedLines(f.skipped, t);
  section(lines, t('scan.fetch.skipped', { count: skipped.length }), skipped);
  lines.push(t('fetch-paths.next', { dir: files, list: path.join(f.dir, 'fetched.jsonl') }));
  return done(lines);
}

/**
 * Saved scans of the project for `ihadrop scan` (from listScans; fields come
 * from files on disk).
 * @param {Array<{ env: string, id: string, findings: number|null, mode: * }>} scans
 */
export function renderScans(scans, rawT, { project }) {
  const t = safeT(rawT);
  if (scans.length === 0) return done([t('scan.list.empty', { project }), t('scan.list.hint')]);
  const lines = [t('scan.list.header')];
  for (const s of scans) {
    const n = Number.isInteger(s.findings) ? s.findings : null;
    const cells = [`${s.env}/${s.id}`.padEnd(32), String(s.mode ?? '-').padEnd(5),
      n === null ? '-' : n === 0 ? t('scan.list.clean') : t('scan.list.findings', { count: n })];
    lines.push(`  ${visibleLine(cells.join(' '))}`);
  }
  lines.push(t('scan.list.hint'));
  return done(lines);
}

/**
 * Calendar days since a saved scan (0 = today) from its `at`, else from its id
 * (`YYYY-MM-DD_HHMMSS`, local time); null when neither is usable.
 */
export function scanAgeDays({ at, id }, now) {
  let d = typeof at === 'string' ? new Date(at) : null;
  if (d === null || Number.isNaN(d.getTime())) {
    const m = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})/.exec(String(id));
    d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) : null;
  }
  if (d === null || Number.isNaN(d.getTime())) return null;
  // calendar days in local time: yesterday evening is 1 day ago, not today
  const midnight = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  return Math.max(0, Math.round((midnight(now) - midnight(d)) / 86400000));
}

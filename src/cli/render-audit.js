import path from 'node:path';
import { AUDIT_SCRIPT_NAME } from '../engine/audit.js';
import { auditCountsText, painter, targetLine } from './render.js';
import { safeT, visibleLine } from './sanitize.js';

// Paths, details, stderr and commit subjects come from the server or the
// repository: printed through `visibleLine` or as `safeT` parameters only.

/** Categories listed file by file, in this order; the rest is only counted. */
const LISTED = ['older', 'off-branch', 'foreign-change', 'missing', 'server-only', 'eol-only', 'unreadable', 'link'];
const HEADER_STYLE = { 'foreign-change': ['bold', 'red'], 'server-only': ['bold', 'yellow'], older: 'yellow', 'off-branch': 'yellow' };
/** Branches named in an off-branch line; the rest is a count. */
const BRANCHES_SHOWN = 3;

/** Categories whose files are folded into one line per directory that holds only them. */
const GROUPED = new Set(['foreign-change', 'missing', 'server-only', 'eol-only']);
/** Smallest directory shown as one line instead of file by file. */
export const GROUP_MIN = 5;
const MIXED = Symbol('mixed');

const short = (oid) => (typeof oid === 'string' ? oid.slice(0, 10) : '-');

/**
 * For each directory: the one category all its files in the report have
 * (or MIXED), and how many files it holds. Excluded files are not in the
 * report and do not count.
 */
function directoryCategories(files) {
  const cat = new Map();
  const size = new Map();
  for (const f of files) {
    const segs = String(f.path).split('/');
    for (let i = 1; i < segs.length; i++) {
      const dir = segs.slice(0, i).join('/');
      const known = cat.get(dir);
      if (known === undefined) cat.set(dir, f.category);
      else if (known !== f.category) cat.set(dir, MIXED);
      size.set(dir, (size.get(dir) ?? 0) + 1);
    }
  }
  return { cat, size };
}

/**
 * Lines of one category: a directory whose files (at least GROUP_MIN) all
 * fall in this category is one line, the topmost such directory wins.
 */
function groupedLines(files, category, dirs, t, line) {
  if (!GROUPED.has(category)) return files.map(line);
  const lines = [];
  const shown = new Set();
  for (const f of files) {
    const segs = String(f.path).split('/');
    let group = null;
    for (let i = 1; i < segs.length && group === null; i++) {
      const dir = segs.slice(0, i).join('/');
      if (dirs.cat.get(dir) === category && dirs.size.get(dir) >= GROUP_MIN) group = dir;
    }
    if (group === null) {
      lines.push(line(f));
    } else if (!shown.has(group)) {
      shown.add(group);
      lines.push(t('audit.group', { dir: group, count: dirs.size.get(group) }));
    }
  }
  return lines;
}
const done = (lines) => `${lines.join('\n')}\n`;

function section(lines, header, entries) {
  if (entries.length === 0) return;
  lines.push(header);
  for (const entry of entries) lines.push(`  ${entry}`);
}

function fileLine(f, t, branch) {
  if ((f.category === 'older' || f.category === 'off-branch') && f.origin) {
    const o = f.origin;
    const line = `${visibleLine(f.path)} - ${visibleLine(short(o.commit))} ${visibleLine(String(o.date ?? '-'))} ${visibleLine(String(o.subject ?? ''))}`;
    if (f.category === 'off-branch') {
      const names = Array.isArray(o.branches) ? o.branches.filter((b) => typeof b === 'string') : [];
      const shown = names.slice(0, BRANCHES_SHOWN).join(', ') + (names.length > BRANCHES_SHOWN ? ` +${names.length - BRANCHES_SHOWN}` : '');
      return `${line} ${t('audit.off-branch.detail', { branches: shown || '-', branch, date: String(o.refDate ?? '-') })}`;
    }
    // Saved audits from before onBranch existed have no marker.
    return o.onBranch === false ? `${line} ${t('audit.older.off-branch', { branch })}` : line;
  }
  if (typeof f.under === 'string') {
    const key = f.category === 'link' ? 'audit.under.link' : 'audit.under.unreadable';
    return `${visibleLine(f.path)} - ${t(key, { dir: f.under })}`;
  }
  if (f.category === 'unreadable' && f.detail) return `${visibleLine(f.path)} - ${visibleLine(String(f.detail))}`;
  return visibleLine(f.path);
}

function statusLine(result, t, paint) {
  switch (result.status) {
    case 'done':
      // Not a green success while the script may still be on the server.
      if (result.cleanup === 'failed') return paint(['bold', 'red'], t('audit.done.script-left'));
      return paint('green', t('audit.done'));
    case 'aborted':
      return t(result.reason === 'signal' ? 'audit.aborted.signal' : 'audit.aborted.user');
    default:
      if (result.reason === 'exec-unavailable') {
        return paint(['bold', 'red'], t('audit.failed.exec-unavailable', { detail: String(result.detail ?? '-') }));
      }
      return paint(['bold', 'red'], t(result.reason === 'script-failed' ? 'audit.failed.script-failed' : 'audit.failed'));
  }
}

/** The removal of the audit script: checked (plain line) or failed (bold red, remove by hand). */
function cleanupLines({ scriptPath, cleanup }, t, paint) {
  const p = String(scriptPath ?? '-');
  if (cleanup === 'failed') return [paint(['bold', 'red'], t('audit.cleanup.failed', { path: p }))];
  if (cleanup === 'ok' && scriptPath) return [t('audit.cleanup.ok', { path: p })];
  return [];
}

/**
 * Report of `ihadrop audit <env>`: status, target, compared ref, scripts left
 * by earlier runs, counts, the differing files per category (`same`,
 * `ignored`, `excluded` only counted; a directory holding only files of one
 * category is one line), the saved id and the script's removal.
 * @param {object} result runAudit result
 * @param {{ color?: boolean }} [opts]
 */
export function renderAudit(result, rawT, { color = false } = {}) {
  const t = safeT(rawT);
  const paint = painter(color);
  const lines = [statusLine(result, t, paint)];
  if (result.target) lines.push(paint('bold', targetLine(result.target, t)));
  if (result.ref) lines.push(t('audit.ref', { branch: String(result.ref.branch ?? '-'), oid: short(result.ref.oid) }));

  const stale = result.staleAuditScripts ?? [];
  section(lines, paint(['bold', 'red'], t('audit.stale', { count: stale.length })), stale.map(visibleLine));

  const report = result.report;
  if (report) {
    const branch = `origin/${String(result.ref?.branch ?? '-')}`;
    const line = (f) => fileLine(f, t, branch);
    // Labels are trusted templates, counts are numbers: the summary is built unescaped.
    lines.push(rawT('report.summary', { counts: auditCountsText(report.counts, t) }));
    const dirs = directoryCategories(report.files);
    for (const category of LISTED) {
      const files = report.files.filter((f) => f.category === category);
      if (files.length === 0) continue;
      const header = `${t(`audit.category.${category}`)} (${files.length}):`;
      section(lines, HEADER_STYLE[category] ? paint(HEADER_STYLE[category], header) : header, groupedLines(files, category, dirs, t, line));
    }
  }

  if (result.detail && result.reason !== 'exec-unavailable') lines.push(t('audit.detail', { detail: String(result.detail) }));
  if (typeof result.stderr === 'string' && result.stderr !== '') {
    section(lines, t('audit.stderr'), result.stderr.replace(/\n$/, '').split('\n').map(visibleLine));
  }
  if (typeof result.stdout === 'string' && result.stdout !== '') {
    section(lines, t('audit.stdout'), result.stdout.replace(/\n$/, '').split('\n').map(visibleLine));
  }
  // A script that did not even start right: the usual cause is a `php` that is not the CLI binary.
  if (result.reason === 'script-failed' && typeof result.exitCode === 'number' && result.exitCode !== 0) {
    const silent = !result.stderr && !result.stdout;
    lines.push(t(silent ? 'audit.hint.php-silent' : 'audit.hint.php', { code: result.exitCode }));
  }
  if (result.auditId) lines.push(t('audit.saved', { id: String(result.auditId), env: String(result.target?.env ?? '-') }));
  lines.push(...cleanupLines(result, t, paint));
  return done(lines);
}

/**
 * The removal of the audit script for an error thrown by runAudit
 * (`err.auditCleanup`); '' when there is none.
 * @param {{ scriptPath: string, cleanup: 'ok'|'failed' }|undefined} info
 * @param {{ color?: boolean }} [opts]
 */
export function renderAuditCleanup(info, rawT, { color = false } = {}) {
  if (info === null || typeof info !== 'object') return '';
  const lines = cleanupLines(info, safeT(rawT), painter(color));
  return lines.length === 0 ? '' : done(lines);
}

/**
 * What the consent question shows: target, what the script does, where it
 * goes (and the webroot fallback), scripts left by earlier runs.
 * @param {{ path: string, target: object, staleAuditScripts?: string[] }} arg
 * @param {(format: string|string[], text: string) => string} paint
 * @returns {string[]} lines, translated and sanitized
 */
export function auditScriptLines({ path: scriptPath, target, staleAuditScripts = [] }, rawT, paint = (f, s) => s) {
  const t = safeT(rawT);
  const lines = [];
  if (target) lines.push(paint('bold', targetLine(target, t)));
  lines.push(t('prompt.audit.intro', { name: AUDIT_SCRIPT_NAME }));
  const dir = path.posix.dirname(String(scriptPath));
  const webroot = String(target?.webroot ?? '-');
  const inWebroot = dir === path.posix.normalize(webroot).replace(/\/+$/, '');
  lines.push(inWebroot
    ? t('prompt.audit.where-webroot', { path: String(scriptPath) })
    : t('prompt.audit.where', { path: String(scriptPath), dir, webroot }));
  if (staleAuditScripts.length > 0) {
    lines.push(paint(['bold', 'red'], t('audit.stale', { count: staleAuditScripts.length })));
    for (const p of staleAuditScripts) lines.push(`  ${visibleLine(p)}`);
  }
  return lines;
}

/**
 * Saved audits of the project for `ihadrop audit` (from listAudits; fields
 * come from files on disk).
 * @param {Array<{ env: string, id: string, ref: *, counts: * }>} list
 */
export function renderAudits(list, rawT, { project }) {
  const t = safeT(rawT);
  if (list.length === 0) return done([t('audit.list.empty', { project }), t('audit.list.hint')]);
  const lines = [t('audit.list.header')];
  for (const a of list) {
    const ref = a.ref !== null && typeof a.ref === 'object' ? `${String(a.ref.branch ?? '-')} ${short(a.ref.oid)}` : '-';
    const differ = auditCountsText(a.counts, t, { skip: ['same', 'ignored', 'excluded'] });
    const known = a.counts !== null && typeof a.counts === 'object';
    const cells = [`${a.env}/${a.id}`.padEnd(32), ref.padEnd(24), !known ? '-' : differ === '' ? t('audit.list.clean') : differ];
    lines.push(`  ${visibleLine(cells.join(' '))}`);
  }
  lines.push(t('audit.list.hint'));
  return done(lines);
}

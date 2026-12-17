import { styleText } from 'node:util';
import { IhadropError } from '../errors.js';
import { AUDIT_CATEGORIES } from '../engine/audit-compare.js';
import { lacksExecBit } from '../engine/changes.js';
import { safeT, visible, visibleLine } from './sanitize.js';

// Every engine-provided string is printed through `visible` (or as a
// parameter of a `safeT` translation): it may come from a repository, a
// server or a manifest file and must not drive the terminal.

const CATEGORIES = ['upload', 'new', 'delete', 'uploaded', 'deleted', 'drift'];
const KNOWN_APPLY_CODES = new Set(['not-a-file', 'apply-failed', 'target-removed', 'content-hash-mismatch']);

/** Wraps text in terminal styles only when color output is wanted. */
export function painter(color) {
  return (format, text) => (color ? styleText(format, text, { validateStream: false }) : text);
}

const short = (oid) => (typeof oid === 'string' ? oid.slice(0, 10) : String(oid));

function section(lines, header, entries) {
  if (entries.length === 0) return;
  lines.push(header);
  for (const entry of entries) lines.push(`  ${entry}`);
}

const done = (lines) => `${lines.join('\n')}\n`;

/** Drift that decide takes to the target without a question (only line endings differ). */
const isEolAuto = (i) => i.category === 'drift' && i.drift?.reason === 'content' && i.drift.eolOnly === true;

/**
 * Server check summary: counts, files per category, drift with reason (and a
 * line-ending hint), then outside/excluded/skipped sections.
 * @param {{ range: object|null, items: object[], outside: string[], excluded: string[], skipped: object[] }} data
 */
export function renderCheck(data, rawT, { color = false } = {}) {
  const t = safeT(rawT);
  const paint = painter(color);
  const lines = [];
  // A rollback says so, with rollback-specific category names.
  const rollback = data.kind === 'rollback';
  const label = (c) => t(rollback ? `category.rollback.${c}` : `category.${c}`);
  if (data.rollbackOf) lines.push(paint('bold', t('report.rollback-of', { id: data.rollbackOf })));
  if (data.target) lines.push(paint('bold', targetLine(data.target, t)));
  if (data.range) {
    const ends = { base: short(data.range.base), head: short(data.range.head) };
    lines.push(t('report.range', ends));
    if (data.range.typedBase === true) lines.push(paint('yellow', t('report.range.base-excluded', ends)));
  }
  for (const l of commitLines(data.commits, t)) lines.push(l);
  if (data.gap) {
    lines.push(paint(['bold', 'yellow'], t('report.gap', {
      last: short(data.gap.lastHead), base: short(data.gap.base), count: data.gap.commits,
    })));
  }
  // What a rollback cannot restore is said before any question is asked.
  const unrestorable = data.unrestorable ?? [];
  section(lines, paint(['bold', 'red'], t('report.unrestorable', { count: unrestorable.length })),
    unrestorable.map((p) => paint('red', visibleLine(p))));

  const items = data.items ?? [];
  if (items.length === 0) {
    lines.push(t('report.no-files'));
  } else {
    // Labels are trusted templates and the counts are numbers: they are
    // translated first and painted after, then put into the summary template
    // unescaped (safeT would turn the colour codes into visible garbage).
    // Drift where only line endings differ is taken to the target without a
    // question (decide): counted and listed apart from the drift that asks.
    const eolAuto = items.filter(isEolAuto);
    const asked = items.filter((i) => !isEolAuto(i));
    const counts = CATEGORIES
      .map((c) => [c, asked.filter((i) => i.category === c).length])
      .filter(([, n]) => n > 0)
      .map(([c, n]) => (c === 'drift' ? paint(['bold', 'red'], `${label(c)}: ${n}`) : `${label(c)}: ${n}`));
    if (eolAuto.length > 0) counts.push(`${t('report.eol-auto.label')}: ${eolAuto.length}`);
    lines.push(rawT('report.summary', { counts: counts.join(', ') }));
    section(lines, paint('yellow', t('report.eol-auto', { count: eolAuto.length })), eolAuto.map((i) => visibleLine(i.path)));
    for (const category of CATEGORIES) {
      const inCategory = asked.filter((i) => i.category === category);
      if (inCategory.length === 0) continue;
      const header = `${label(category)} (${inCategory.length}):`;
      if (category !== 'drift') {
        section(lines, header, inCategory.map((i) => visibleLine(i.path)));
        continue;
      }
      section(lines, paint(['bold', 'red'], header), inCategory.map((i) => {
        const reason = i.drift ? t(`drift.${i.drift.reason}`) : '';
        const hint = i.drift?.eolOnly ? ` (${t('report.drift.eol-hint')})` : '';
        return `${paint('red', visibleLine(i.path))} - ${reason}${hint}`;
      }));
    }
  }

  const stale = data.staleTmp ?? [];
  section(lines, paint(['bold', 'yellow'], t('report.stale-tmp', { count: stale.length })),
    stale.map((s) => `${visibleLine(s.path)} (${visibleLine(s.id)})`));
  const staleAudit = data.staleAuditScripts ?? [];
  section(lines, paint(['bold', 'red'], t('audit.stale', { count: staleAudit.length })), staleAudit.map(visibleLine));
  if (data.pendingInvalid) lines.push(paint(['bold', 'yellow'], t('audit.pending-invalid', { file: String(data.pendingInvalid) })));

  // Said before any decision: the upload does not set the executable bit.
  const noExec = items.filter((i) => i.category !== 'deleted' && lacksExecBit(i));
  section(lines, paint('yellow', t('report.exec-bit', { count: noExec.length })), noExec.map((i) => visibleLine(i.path)));

  filteredSections(lines, data, t);
  return done(lines);
}

/**
 * The range's commits, newest first (`short oid  subject`), and how many more
 * there are. Subjects come from the repository: escaped. `t` must be a safeT translator.
 * @param {{ list: Array<{ oid: string, subject: string }>, total: number }|undefined} commits
 */
function commitLines(commits, t) {
  if (!commits || typeof commits !== 'object' || !Array.isArray(commits.list)) return [];
  const list = commits.list.filter((c) => c !== null && typeof c === 'object' && typeof c.oid === 'string');
  const total = Number.isInteger(commits.total) && commits.total >= list.length ? commits.total : list.length;
  if (total === 0) return [];
  const lines = [t('report.commits', { count: total })];
  for (const c of list) lines.push(`  ${visibleLine(c.oid.slice(0, 10))} ${visibleLine(String(c.subject ?? ''))}`);
  if (total > list.length) lines.push(`  ${t('report.commits.more', { count: total - list.length })}`);
  return lines;
}

/**
 * Non-zero audit counts as `label: n, ...` in the category order (unknown
 * categories and non-numbers, e.g. from a damaged file, are left out).
 * `t` must be a safeT translator.
 * @param {Record<string, number>|undefined} counts
 * @param {{ skip?: string[] }} [opts] categories left out
 */
export function auditCountsText(counts, t, { skip = [] } = {}) {
  if (counts === null || typeof counts !== 'object') return '';
  return AUDIT_CATEGORIES
    .filter((c) => !skip.includes(c) && Number.isInteger(counts[c]) && counts[c] > 0)
    .map((c) => `${t(`audit.category.${c}`)}: ${counts[c]}`)
    .join(', ');
}

/** `Target: user@host:port webroot (env)`; `t` must be a safeT translator. */
export function targetLine(target, t) {
  return t('report.target', {
    username: String(target.username ?? '-'),
    host: String(target.host ?? '-'),
    port: String(target.port ?? '-'),
    webroot: String(target.webroot ?? '-'),
    env: String(target.env ?? '-'),
  });
}

/**
 * The line of a progress event that stays on the screen (a write or delete
 * with its number, the start of the verification); null for the others.
 * `t` must be a safeT translator.
 */
export function progressLine(event, t) {
  if (event.type === 'verify-start') return t('prompt.progress.verify-start', { total: event.total });
  if (event.type !== 'write' && event.type !== 'delete') return null;
  const number = event.total === undefined ? '' : `[${event.index}/${event.total}] `;
  return `  ${number}${t(`prompt.progress.${event.type}`, { path: event.path })}`;
}

/**
 * Lines shown right before the confirm word: the target and the plan (with
 * the number of files a rollback cannot restore). Already translated and sanitized.
 * @param {{ plan: object, target?: object }} p
 */
export function confirmLines({ plan, target }, rawT) {
  const t = safeT(rawT);
  const lines = [];
  if (target) lines.push(targetLine(target, t));
  let planLine = t('prompt.plan', plan);
  if ((plan.eol ?? 0) > 0) planLine += ` ${t('prompt.plan.eol', { count: plan.eol })}`;
  if ((plan.unrestorable ?? 0) > 0) planLine += ` ${t('prompt.plan.unrestorable', { count: plan.unrestorable })}`;
  lines.push(planLine);
  return lines;
}

/** Files left out of the deployment: outside localRoot, excluded, skipped (with reason). */
function filteredSections(lines, data, t) {
  section(lines, t('report.outside', { count: data.outside?.length ?? 0 }), (data.outside ?? []).map(visibleLine));
  section(lines, t('report.excluded', { count: data.excluded?.length ?? 0 }), (data.excluded ?? []).map(visibleLine));
  section(lines, t('report.skipped', { count: data.skipped?.length ?? 0 }),
    (data.skipped ?? []).map((s) => `${visibleLine(s.path)} (${t(`report.skipped.${s.reason}`)})`));
}

function applyError(e, t, ref) {
  const params = { path: e.path, code: e.code, detail: e.detail, tmp: e.tmp ?? '-', backupFile: e.backupFile ?? '-', ref };
  return KNOWN_APPLY_CODES.has(e.code) ? t(`report.error.${e.code}`, params) : t('report.error.raw', params);
}

// Errors after which the server file was certainly left untouched, for error
// records without the `mutationAttempted` flag.
const UNTOUCHED_CODES = new Set(['not-a-file', 'content-hash-mismatch']);
const mayHaveChanged = (e) => (typeof e.mutationAttempted === 'boolean' ? e.mutationAttempted : !UNTOUCHED_CODES.has(e.code));

/**
 * Report lines (already translated, through safeT) for every file a run
 * changed or may have changed: files now missing on the server first
 * (target-removed, prominent), applied actions, then errors after which the
 * target may have been touched (`mutationAttempted`; an error without the
 * flag counts as possibly changed).
 */
function changedLines(result, t, paint) {
  const apply = result.apply;
  const opOf = new Map((result.actions ?? []).map((a) => [a.item.path, a.op]));
  const removed = apply.errors.filter((e) => e.code === 'target-removed')
    .map((e) => paint(['bold', 'red'], t('report.changed.target-removed', { path: e.path })));
  const lines = apply.applied.map((a) => t(`report.changed.${a.op === 'delete' ? 'delete' : 'write'}`, { path: a.item.path }));
  for (const e of apply.errors) {
    if (e.code === 'target-removed' || !mayHaveChanged(e)) continue;
    const op = opOf.get(e.path) === 'delete' ? 'delete' : 'write';
    lines.push(t(`report.changed.${op}-error`, { path: e.path }));
  }
  return [...removed, ...lines];
}

function statusLine(result, t, paint) {
  const unrestorable = result.unrestorable ?? [];
  switch (result.status) {
    case 'nothing':
      if (result.declined.length > 0) return t('report.nothing.declined', { count: result.declined.length });
      if (result.items.length > 0) return t('report.nothing.up-to-date');
      if (unrestorable.length > 0) return t('report.nothing.restored-none');
      return t('report.nothing.no-changes');
    case 'aborted':
      if (result.reason === 'verify-interrupted') return paint(['bold', 'yellow'], t('report.aborted.verify-interrupted'));
      if (result.apply) return paint(['bold', 'red'], t('report.aborted.partial'));
      return t(`report.aborted.${result.reason ?? 'user'}`);
    case 'done': {
      const applied = result.apply?.applied ?? [];
      return paint('green', t('report.done', {
        write: applied.filter((a) => a.op === 'write').length,
        delete: applied.filter((a) => a.op === 'delete').length,
      }));
    }
    default:
      if (result.reason === 'local-failure-before-changes') {
        return paint(['bold', 'red'], t('report.failed.local-failure-before-changes', { detail: result.localError ?? '-' }));
      }
      if (result.reason === 'link-down') return paint(['bold', 'red'], t('report.failed.link-down'));
      if (result.reason === 'manifest-write-failed') {
        return paint(['bold', 'red'], t('report.failed.manifest-write-failed', { detail: result.apply?.manifestError ?? '-' }));
      }
      return paint(['bold', 'red'], t('report.failed'));
  }
}

/**
 * Final report of a deploy or rollback run.
 * @param {object} result runDeploy/runRollback result
 * @param {{ envName?: string, url?: string, color?: boolean }} [ctx]
 */
export function renderResult(result, rawT, { envName, url, color = false } = {}) {
  const t = safeT(rawT);
  const paint = painter(color);
  const lines = [statusLine(result, t, paint)];
  const ref = result.backupId ? (envName ? `${envName}/${result.backupId}` : result.backupId) : '-';
  const apply = result.apply;

  if (apply) {
    const eolApplied = apply.applied.filter((a) => a.decision === 'eol-only').length;
    if (eolApplied > 0) lines.push(t('report.eol-applied', { count: eolApplied }));
    if (result.status !== 'done') {
      lines.push(t('report.applied', {
        write: apply.applied.filter((a) => a.op === 'write').length,
        delete: apply.applied.filter((a) => a.op === 'delete').length,
      }));
      // The status line points at "the files below": list them, op + path.
      // Not after a complete upload: as in a done run, the counts are enough.
      if (result.reason !== 'verify-interrupted') {
        const changed = changedLines(result, t, paint);
        section(lines, t('report.changed', { count: changed.length }), changed);
      }
    }
    const notAttempted = apply.notAttempted ?? [];
    section(lines, t('report.not-attempted', { count: notAttempted.length }), notAttempted.map(visibleLine));
    section(lines, t('report.concurrent-skipped', { count: apply.skipped.length }),
      apply.skipped.map((a) => visibleLine(a.item.path)));
    section(lines, paint(['bold', 'red'], t('report.errors', { count: apply.errors.length })),
      apply.errors.map((e) => paint('red', applyError(e, t, ref))));
    section(lines, paint(['bold', 'red'], t('report.leftovers', { count: apply.leftovers.length })),
      apply.leftovers.map((p) => paint(['bold', 'red'], visibleLine(p))));
  }
  if (result.verify?.interrupted) lines.push(paint('yellow', t('report.verify.interrupted', result.verify.interrupted)));
  const failedChecks = (result.verify?.results ?? []).filter((r) => !r.ok);
  section(lines, paint(['bold', 'red'], t('report.verify.failed', { count: failedChecks.length })),
    failedChecks.map((r) => paint('red', t(`report.verify.${r.code}`, { path: r.path }))));

  section(lines, t('report.declined', { count: result.declined.length }), result.declined.map((i) => visibleLine(i.path)));
  // Nothing was checked: the filtered lists are the whole story.
  if (result.status === 'nothing' && result.items.length === 0) filteredSections(lines, result, t);
  const unrestorable = result.unrestorable ?? [];
  section(lines, paint(['bold', 'red'], t('report.unrestorable', { count: unrestorable.length })),
    unrestorable.map((p) => paint('red', visibleLine(p))));

  // The run itself finished; only the local record of it failed.
  for (const r of result.recordErrors ?? []) {
    lines.push(paint(['bold', 'red'], t(`report.record-failed.${r.what}`, { detail: r.detail })));
  }

  if (result.backupId) lines.push(t('report.backup', { id: result.backupId, ref }));

  if (result.reminders.length > 0) {
    lines.push(t('report.reminders'));
    for (const r of result.reminders) {
      const params = Array.isArray(r.paths) ? { count: r.paths.length } : { module: r.module };
      lines.push(`  ${paint('yellow', t(`reminder.${r.code}`, params))}`);
      if (r.code === 'chmod-exec') for (const p of r.paths) lines.push(`    ${visibleLine(p)}`);
    }
  }
  // Something changed on the server: point at the site so the user checks it.
  if (url && (apply?.applied.length ?? 0) > 0) lines.push(t('reminder.url', { url }));
  return done(lines);
}

/**
 * One-line (or, with debug, multi-line) error message for the user.
 * @param {unknown} err
 * @param {{ debug?: boolean }} [opts]
 */
export function renderError(err, rawT, { debug = false } = {}) {
  const t = safeT(rawT);
  let text;
  if (err instanceof IhadropError) {
    const params = {};
    for (const [k, v] of Object.entries(err.params ?? {})) params[k] = Array.isArray(v) ? (v.length === 0 ? t('error.list-empty') : v.join(', ')) : v;
    text = t(`error.${err.code}`, params);
  } else {
    text = t('cli.unexpected', { message: err?.message ?? String(err) });
  }
  if (debug && err?.stack) text += `\n${visible(err.stack)}`;
  return text;
}

/** ISO time as local `YYYY-MM-DD HH:MM:SS` (backup ids use local time too); other values as they are. */
function localTime(value) {
  const d = typeof value === 'string' ? new Date(value) : null;
  if (d === null || Number.isNaN(d.getTime())) return String(value ?? '-');
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** List of the project's run logs for `ihadrop log`. */
export function renderRunLogs(list, rawT, { project }) {
  const t = safeT(rawT);
  if (list.length === 0) return done([t('log.list.empty', { project })]);
  const lines = [t('log.list.header')];
  for (const r of list) {
    // fields come from log files on disk
    const cells = [String(r.id).padEnd(20), String(r.env ?? '-').padEnd(12), String(r.kind ?? '-').padEnd(9),
      String(r.status ?? '-').padEnd(11), r.backupId ? `${r.env ?? '-'}/${r.backupId}` : '-'];
    lines.push(`  ${visibleLine(cells.join(' '))}`);
  }
  lines.push(t('log.list.hint'));
  return done(lines);
}

const yesNo = (t, v) => t(v === true ? 'log.yes' : 'log.no');
const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
// Log entries are objects with a string path; anything else (a damaged or edited line) is left out.
const withPath = (v) => (Array.isArray(v) ? v.filter((x) => x !== null && typeof x === 'object' && typeof x.path === 'string') : []);

/**
 * A translation whose key is built from log data: a value this version does
 * not know (damaged file, newer version) is shown as it is, not as a raw key.
 */
function tData(t, key, params, value) {
  const text = t(key, params);
  return text === key ? visibleLine(String(value)) : text;
}

/** Human-readable text of one run log (events from readRunLog), in the UI language. */
export function renderRunLog(events, rawT, { id } = {}) {
  const t = safeT(rawT);
  const lines = [];
  if (id) lines.push(t('log.header', { id }));
  const at = (e) => localTime(e.at);
  const line = (e, text) => lines.push(`${at(e)}  ${text}`);
  const sub = (header, entries) => section(lines, `                     ${header}`, entries.map((x) => `                     ${x}`));
  const label = (c, rollback) => (CATEGORIES.includes(c)
    ? t(rollback ? `category.rollback.${c}` : `category.${c}`)
    : visibleLine(String(c)));
  // A file line is written when its turn comes; a stop right after it leaves
  // the file untouched. The end event says which ones were not attempted.
  const endEvent = events.findLast((e) => e.type === 'end');
  const notAttempted = new Set(strings(endEvent?.notAttempted));
  let kind = null;
  let env = null;
  let ended = false;

  for (const e of events) {
    switch (e.type) {
      case 'start': {
        kind = e.kind;
        env = typeof e.env === 'string' ? e.env : null;
        line(e, t('log.start', {
          kind: t(['rollback', 'audit', 'scan', 'fetch'].includes(e.kind) ? `log.kind.${e.kind}` : 'log.kind.deploy'),
          env: String(e.env ?? '-'),
          username: String(e.username ?? '-'),
          host: String(e.host ?? '-'),
          port: String(e.port ?? '-'),
          webroot: String(e.webroot ?? '-'),
        }));
        lines.push(`                     ${t('log.start.who', {
          user: String(e.user ?? '-'), version: String(e.version ?? '-'), mode: t(e.mode === 'answers' ? 'log.mode.answers' : 'log.mode.tty'),
        })}`);
        if (e.of) lines.push(`                     ${t('report.rollback-of', { id: String(e.of) })}`);
        if (e.rangeArg) lines.push(`                     ${t('log.range-arg', { range: String(e.rangeArg) })}`);
        for (const p of strings(e.paths)) lines.push(`                     ${t('log.fetch-path', { path: p })}`);
        break;
      }
      case 'check': {
        const items = withPath(e.items);
        const rollback = kind === 'rollback';
        const counts = CATEGORIES.map((c) => [c, items.filter((i) => i.category === c).length])
          .filter(([, n]) => n > 0).map(([c, n]) => `${label(c, rollback)}: ${n}`).join(', ');
        line(e, items.length > 0 ? t('log.check', { counts }) : t('report.no-files'));
        if (e.range) lines.push(`                     ${t('report.range', { base: short(e.range.base), head: short(e.range.head) })}`);
        for (const l of commitLines(e.commits, t)) lines.push(`                     ${l}`);
        if (e.gap) {
          lines.push(`                     ${t('report.gap', { last: short(e.gap.lastHead), base: short(e.gap.base), count: Number(e.gap.commits) || 0 })}`);
        }
        for (const i of items) {
          const reason = i.drift ? ` - ${tData(t, `drift.${i.drift}`, {}, i.drift)}${i.eolOnly ? ` (${t('report.drift.eol-hint')}${i.eolSide ? `, ${t('log.eol-auto')}` : ''})` : ''}` : '';
          lines.push(`                     ${label(i.category, rollback)}: ${visibleLine(i.path)}${reason}`);
        }
        const outside = strings(e.outside).length;
        const excluded = strings(e.excluded).length;
        const skipped = Array.isArray(e.skipped) ? e.skipped.length : 0;
        if (outside + excluded + skipped > 0) lines.push(`                     ${t('log.filtered', { outside, excluded, skipped })}`);
        const stale = withPath(e.staleTmp);
        sub(t('report.stale-tmp', { count: stale.length }), stale.map((s) => visibleLine(s.path)));
        sub(t('audit.stale', { count: strings(e.staleAuditScripts).length }), strings(e.staleAuditScripts).map(visibleLine));
        if (e.pendingInvalid) lines.push(`                     ${t('audit.pending-invalid', { file: String(e.pendingInvalid) })}`);
        sub(t('report.unrestorable', { count: strings(e.unrestorable).length }), strings(e.unrestorable).map(visibleLine));
        break;
      }
      case 'answer':
        line(e, answerText(e, t));
        if (e.question === 'deletes') for (const p of strings(e.paths)) lines.push(`                     ${visibleLine(p)}`);
        if (e.question === 'audit-script') {
          sub(t('audit.stale', { count: strings(e.staleAuditScripts).length }), strings(e.staleAuditScripts).map(visibleLine));
        }
        break;
      case 'notice':
        line(e, t('log.notice', {
          text: tData(t, `notice.${e.code}`, e.params !== null && typeof e.params === 'object' ? e.params : {}, e.code),
        }));
        break;
      case 'file':
        line(e, t(e.op === 'delete' ? 'prompt.progress.delete' : 'prompt.progress.write', { path: String(e.path) })
          + (notAttempted.has(e.path) ? ` ${t('log.file.not-attempted')}` : ''));
        break;
      case 'verify':
        line(e, t('log.verify', { total: Number(e.total) || 0 }));
        break;
      case 'end': {
        ended = true;
        if (kind === 'fetch') {
          fetchEndLines(e, t, line, lines);
          break;
        }
        if (kind === 'audit' || kind === 'scan') {
          auditEndLines(e, t, line, lines, kind);
          break;
        }
        // The upload was complete, only its verification was stopped.
        const onlyVerify = e.status === 'aborted' && e.reason === 'verify-interrupted';
        line(e, onlyVerify ? t('log.end.verify-interrupted')
          : t(`log.end.${['done', 'nothing', 'aborted', 'failed'].includes(e.status) ? e.status : 'failed'}`,
            { reason: e.reason ? ` (${String(e.reason)})` : '' }));
        const vi = e.verifyInterrupted;
        if (vi !== null && typeof vi === 'object') {
          lines.push(`                     ${t('report.verify.interrupted', { checked: Number(vi.checked) || 0, total: Number(vi.total) || 0 })}`);
        }
        const applied = withPath(e.applied);
        const eolApplied = applied.filter((a) => a.eolOnly === true).length;
        if (eolApplied > 0) lines.push(`                     ${t('report.eol-applied', { count: eolApplied })}`);
        // After a clean run every listed file was changed; "possibly" only fits a failed or stopped one.
        sub(t(e.status === 'done' || onlyVerify ? 'log.changed.done' : 'report.changed', { count: applied.length }),
          applied.map((a) => t(a.op === 'delete' ? 'report.changed.delete' : 'report.changed.write', { path: a.path })
            + (a.eolOnly === true ? ` (${t('report.drift.eol-hint')})` : '')));
        const errors = withPath(e.errors);
        sub(t('report.errors', { count: errors.length }), errors.map((x) => t('report.error.raw', {
          path: String(x.path), code: String(x.code), detail: String(x.detail),
        }) + (x.mutationAttempted === true ? ` ${t('log.may-have-changed')}` : '')));
        sub(t('report.not-attempted', { count: strings(e.notAttempted).length }), strings(e.notAttempted).map(visibleLine));
        sub(t('report.concurrent-skipped', { count: strings(e.concurrentSkipped).length }), strings(e.concurrentSkipped).map(visibleLine));
        sub(t('report.leftovers', { count: strings(e.leftovers).length }), strings(e.leftovers).map(visibleLine));
        const vf = withPath(e.verifyFailed);
        sub(t('report.verify.failed', { count: vf.length }),
          vf.map((r) => tData(t, `report.verify.${r.code}`, { path: r.path }, `${r.path}: ${r.code}`)));
        sub(t('report.declined', { count: strings(e.declined).length }), strings(e.declined).map(visibleLine));
        sub(t('report.unrestorable', { count: strings(e.unrestorable).length }), strings(e.unrestorable).map(visibleLine));
        if (e.localError) lines.push(`                     ${t('report.failed.local-failure-before-changes', { detail: String(e.localError) })}`);
        for (const r of Array.isArray(e.recordErrors) ? e.recordErrors.filter((x) => x !== null && typeof x === 'object') : []) {
          lines.push(`                     ${t(`report.record-failed.${r.what === 'log' ? 'log' : 'manifest'}`, { detail: String(r.detail) })}`);
        }
        if (e.backupId) {
          const ref = env ? `${env}/${e.backupId}` : String(e.backupId);
          lines.push(`                     ${t('report.backup', { id: String(e.backupId), ref })}`);
        }
        const reminders = Array.isArray(e.reminders) ? e.reminders.filter((r) => r !== null && typeof r === 'object') : [];
        sub(t('report.reminders'), reminders.flatMap((r) => {
          const paths = strings(r.paths);
          const params = Array.isArray(r.paths) ? { count: paths.length } : { module: String(r.module ?? '-') };
          const text = tData(t, `reminder.${r.code}`, params, r.code);
          return r.code === 'chmod-exec' ? [text, ...paths.map((p) => `  ${visibleLine(p)}`)] : [text];
        }));
        break;
      }
      case 'error': {
        ended = true;
        const text = e.code === 'unexpected'
          ? t('cli.unexpected', { message: String(e.message ?? '') })
          : renderError(new IhadropError(String(e.code), e.params && typeof e.params === 'object' ? e.params : {}), rawT);
        line(e, `${t('log.error')} ${text}${e.aborted ? ` ${t('error.aborted')}` : ''}`);
        const cleanup = e.auditCleanup !== null && typeof e.auditCleanup === 'object' ? e.auditCleanup : null;
        if (cleanup?.cleanup === 'failed') {
          lines.push(`                     ${t('audit.cleanup.failed', { path: String(cleanup.scriptPath ?? '-') })}`);
        }
        break;
      }
      default:
        break; // unknown event (newer version): left out
    }
  }
  if (!ended) lines.push(t('log.unfinished'));
  return done(lines);
}

/** The end of a `fetch <env> <path>...` run in the log: status, where the files went, what was skipped. */
function fetchEndLines(e, t, line, lines) {
  const indent = (text) => lines.push(`                     ${text}`);
  if (e.status !== 'done') {
    line(e, t(`log.end.${e.status === 'aborted' ? 'aborted' : 'failed'}`, { reason: e.reason ? ` (${String(e.reason)})` : '' }));
    return;
  }
  const f = e.fetched !== null && typeof e.fetched === 'object' ? e.fetched : {};
  line(e, t('log.end.fetch-done', { count: Number(f.files) || 0, dir: String(f.dir ?? '-') }));
  if (f.interrupted) indent(t('log.scan.interrupted'));
  const skipped = Array.isArray(f.skipped) ? f.skipped.filter((s) => s !== null && typeof s === 'object') : [];
  if (skipped.length > 0) {
    indent(t('scan.fetch.skipped', { count: skipped.length }));
    for (const s of skipped) indent(`  ${visibleLine(String(s.path))} - ${visibleLine(String(s.reason))}`);
  }
}

/** The scan part of a logged end event: saved id, findings, what was downloaded. */
function scanEndLines(s, t, indent) {
  if (s === null || typeof s !== 'object') return;
  if (s.scanId) indent(t('log.end.scan-part', { id: String(s.scanId), count: Number(s.findings) || 0 }));
  const f = s.fetched;
  if (f !== null && typeof f === 'object') {
    indent(t('log.scan.fetched', { count: Number(f.files) || 0, dir: String(f.dir ?? '-') }));
    if (f.interrupted) indent(t('log.scan.interrupted'));
  }
}

/** The end of an audit or scan run in the log: status, counts, saved id, the script's removal. */
function auditEndLines(e, t, line, lines, kind = 'audit') {
  const indent = (text) => lines.push(`                     ${text}`);
  if (e.status === 'done' && kind === 'scan') {
    line(e, t('log.end.scan-done', { id: String(e.scanId ?? '-'), count: Number(e.findings) || 0 }));
    const f = e.fetched;
    if (f !== null && typeof f === 'object') scanEndLines({ fetched: f }, t, indent);
  } else if (e.status === 'done') line(e, t('log.end.audit-done', { id: String(e.auditId ?? '-') }));
  else {
    line(e, t(`log.end.${['aborted', 'failed'].includes(e.status) ? e.status : 'failed'}`,
      { reason: e.reason ? ` (${String(e.reason)})` : '' }));
  }
  if (kind === 'audit') {
    const counts = auditCountsText(e.counts, t);
    if (counts !== '') indent(t('report.summary', { counts }));
    scanEndLines(e.scan, t, indent);
  }
  if (e.detail) indent(t('audit.detail', { detail: String(e.detail) }));
  if (typeof e.stderr === 'string' && e.stderr !== '') {
    indent(t('audit.stderr'));
    for (const l of e.stderr.replace(/\n$/, '').split('\n')) indent(`  ${visibleLine(l)}`);
  }
  if (typeof e.stdout === 'string' && e.stdout !== '') {
    indent(t('audit.stdout'));
    for (const l of e.stdout.replace(/\n$/, '').split('\n')) indent(`  ${visibleLine(l)}`);
  }
  const stale = Array.isArray(e.staleAuditScripts) ? e.staleAuditScripts.filter((p) => typeof p === 'string') : [];
  if (stale.length > 0) {
    indent(t('audit.stale', { count: stale.length }));
    for (const p of stale) indent(`  ${visibleLine(p)}`);
  }
  if (e.cleanup === 'ok' && e.scriptPath) indent(t('audit.cleanup.ok', { path: String(e.scriptPath) }));
  if (e.cleanup === 'failed') indent(t('audit.cleanup.failed', { path: String(e.scriptPath ?? '-') }));
}

function answerText(e, t) {
  const choice = (a) => (['overwrite', 'skip', 'abort'].includes(a) ? t(`prompt.label.${a}`) : t('log.no-answer'));
  switch (e.question) {
    case 'range':
      return typeof e.answer === 'string' ? t('log.answer.range', { range: e.answer }) : t('log.answer.range-none');
    case 'host-key':
      return t(e.keyType === 'tls-cert' ? 'log.answer.tls-cert' : 'log.answer.host-key', {
        host: String(e.host), port: String(e.port), fingerprint: String(e.fingerprint), answer: yesNo(t, e.answer),
      });
    case 'secret':
      return t(e.kind === 'passphrase' ? 'log.answer.passphrase' : 'log.answer.password', { given: yesNo(t, e.given) });
    case 'drift':
      return t('log.answer.drift', { path: String(e.path), answer: choice(e.answer) });
    case 'deletes':
      return t('log.answer.deletes', { count: strings(e.paths).length, answer: yesNo(t, e.answer) });
    case 'confirm-word': {
      const plan = e.plan && typeof e.plan === 'object' ? e.plan : {};
      const params = { write: Number(plan.write) || 0, delete: Number(plan.delete) || 0, skip: Number(plan.skip) || 0 };
      const key = e.answer === 'match' ? 'log.answer.word-match' : e.answer === 'mismatch' ? 'log.answer.word-mismatch' : 'log.answer.word-none';
      return t(key, params);
    }
    case 'concurrent':
      return t('log.answer.concurrent', { path: String(e.path), answer: choice(e.answer) });
    case 'audit-script':
      return t('log.answer.audit-script', { path: String(e.path), answer: yesNo(t, e.answer) });
    case 'scan-mode':
      return t('log.answer.scan-mode', { answer: e.answer === 'fast' || e.answer === 'deep' ? e.answer : t('log.no-answer') });
    case 'fetch':
      return t('log.answer.fetch', { count: Number(e.count) || 0, answer: yesNo(t, e.answer) });
    case 'fetch-paths':
      return t('log.answer.fetch-paths', { count: strings(e.paths).length, answer: yesNo(t, e.answer) });
    default:
      return t('log.answer.other');
  }
}

/** List of the project's backups for `ihadrop rollback`. */
export function renderBackups(list, rawT, { project }) {
  const t = safeT(rawT);
  if (list.length === 0) return done([t('report.backups.empty', { project })]);
  const lines = [t('report.backups.header')];
  for (const b of list) {
    // kind, status and startedAt come from manifest files on disk
    const cells = [`${b.env}/${b.id}`.padEnd(32), String(b.kind ?? '-').padEnd(9), String(b.status ?? '-').padEnd(8),
      localTime(b.startedAt)];
    lines.push(`  ${visibleLine(cells.join(' '))}`);
  }
  lines.push(t('report.backups.hint'));
  return done(lines);
}

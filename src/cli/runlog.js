import fs from 'node:fs/promises';
import path from 'node:path';
import { IhadropError, isEnoent } from '../errors.js';
import { DIR_MODE, FILE_MODE, SAFE_NAME, formatId } from '../engine/backup.js';

// Per-run log: one JSON event per line, written as the run goes, so a run
// that is killed still shows what happened up to that point. The events are
// language neutral; `ihadrop log <id>` renders them (render.js). Secrets are
// never written: for a passphrase or password only the fact that it was
// asked (and answered) is recorded.

const ID_RE = /^\d{4}-\d{2}-\d{2}_\d{6}(?:-\d+)?$/;

export function logsDir(dataDir, project) {
  return path.join(dataDir, 'logs', project);
}

/**
 * Creates the log file of a new run. Writes are queued and never throw: the
 * first failure is kept in `failure` (the run goes on, the report says so).
 *
 * @param {{ dataDir: string, project: string, now: () => Date, fsImpl?: object }} p
 * @returns {Promise<{ id: string, file: string, write: (event: object) => void,
 *   flush: () => Promise<void>, failure: () => string|null }>}
 */
export async function openRunLog({ dataDir, project, now, fsImpl = fs }) {
  if (!SAFE_NAME.test(project)) throw new IhadropError('log-path-invalid', { path: project });
  const dir = logsDir(dataDir, project);
  await fsImpl.mkdir(dir, { recursive: true, mode: DIR_MODE });
  const base = formatId(now());
  let id;
  let file;
  for (let n = 1; ; n += 1) {
    id = n === 1 ? base : `${base}-${n}`;
    file = path.join(dir, `${id}.jsonl`);
    try {
      // exclusive create: two runs started in the same second get two files
      const handle = await fsImpl.open(file, 'wx', FILE_MODE);
      await handle.close();
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
  }

  let tail = Promise.resolve();
  let firstFailure = null;
  const write = (event) => {
    const line = `${JSON.stringify({ at: now().toISOString(), ...event })}\n`;
    tail = tail.then(() => fsImpl.appendFile(file, line, { mode: FILE_MODE })).catch((err) => {
      firstFailure ??= err?.message ?? String(err);
    });
  };
  return {
    id,
    file,
    write,
    flush: () => tail,
    failure: () => firstFailure,
  };
}

/** Item fields worth keeping in the log (no file contents). */
function itemSummary(i) {
  return {
    path: i.path,
    category: i.category,
    ...(i.drift ? { drift: i.drift.reason, ...(i.drift.eolOnly ? { eolOnly: true, ...(i.drift.eolSide ? { eolSide: i.drift.eolSide } : {}) } : {}) } : {}),
  };
}

/** The check as logged: target, range, every item with its category, the filtered lists. */
function checkEvent(data) {
  return {
    type: 'check',
    ...(data.target ? { target: data.target } : {}),
    ...(data.range ? { range: { base: data.range.base, head: data.range.head } } : {}),
    ...(data.commits ? { commits: { list: data.commits.list.map((c) => ({ oid: c.oid, subject: c.subject })), total: data.commits.total } } : {}),
    ...(data.rollbackOf ? { rollbackOf: data.rollbackOf } : {}),
    items: (data.items ?? []).map(itemSummary),
    outside: data.outside ?? [],
    excluded: data.excluded ?? [],
    skipped: (data.skipped ?? []).map((s) => ({ path: s.path, reason: s.reason })),
    ...(data.gap ? { gap: data.gap } : {}),
    ...((data.staleTmp ?? []).length > 0 ? { staleTmp: data.staleTmp } : {}),
    ...((data.staleAuditScripts ?? []).length > 0 ? { staleAuditScripts: data.staleAuditScripts } : {}),
    ...(data.pendingInvalid !== undefined ? { pendingInvalid: data.pendingInvalid } : {}),
    ...((data.unrestorable ?? []).length > 0 ? { unrestorable: data.unrestorable } : {}),
  };
}

/**
 * Wraps a UI so that every question and its answer, the check, every
 * write/delete start and the start of the verification are logged. The
 * answers themselves are unchanged.
 * @param {object} ui
 * @param {{ write: (event: object) => void }} log
 */
export function loggingUi(ui, log) {
  const answer = (question, fields, value) => {
    log.write({ type: 'answer', question, ...fields, answer: value ?? null });
    return value;
  };
  return {
    ...ui,
    async chooseRange(arg) {
      const value = await ui.chooseRange(arg);
      const suggested = typeof arg.suggestion?.arg === 'string';
      return answer('range', {
        reason: arg.reason, ...(arg.sync ? { sync: arg.sync } : {}), suggested, accepted: suggested && value === arg.suggestion.arg,
      }, value);
    },
    async confirmHostKey(arg) {
      const { host, port, keyType, fingerprint } = arg;
      return answer('host-key', { host, port, keyType, fingerprint }, await ui.confirmHostKey(arg));
    },
    async askSecret(arg) {
      const value = await ui.askSecret(arg);
      // never the secret itself
      log.write({ type: 'answer', question: 'secret', kind: arg.kind, attempt: arg.attempt ?? 1, given: typeof value === 'string' });
      return value;
    },
    async showCheck(data) {
      log.write(checkEvent(data));
      return ui.showCheck(data);
    },
    async resolveDrift(item, ctx) {
      return answer('drift', { path: item.path, reason: item.drift?.reason ?? null }, await ui.resolveDrift(item, ctx));
    },
    async confirmDeletes(paths) {
      return answer('deletes', { paths }, await ui.confirmDeletes(paths));
    },
    async askConfirmWord(arg) {
      const typed = await ui.askConfirmWord(arg);
      // what was typed is not needed, only whether it matched
      const value = typeof typed !== 'string' ? null : typed.trim() === arg.word ? 'match' : 'mismatch';
      log.write({ type: 'answer', question: 'confirm-word', plan: arg.plan, ...(arg.target ? { target: arg.target } : {}), answer: value });
      return typed;
    },
    async resolveConcurrentChange(item, ctx = {}) {
      return answer('concurrent', { path: item.path, op: ctx.op ?? null }, await ui.resolveConcurrentChange(item, ctx));
    },
    async confirmAuditScript(arg) {
      const stale = arg.staleAuditScripts ?? [];
      return answer('audit-script', { path: arg.path, ...(stale.length > 0 ? { staleAuditScripts: stale } : {}) },
        await ui.confirmAuditScript(arg));
    },
    async chooseScanMode() {
      return answer('scan-mode', {}, await ui.chooseScanMode());
    },
    async confirmFetch(arg) {
      return answer('fetch', { count: arg.count, bytes: arg.bytes }, await ui.confirmFetch(arg));
    },
    async confirmFetchPaths(arg) {
      return answer('fetch-paths', { scanId: arg.scanId, paths: arg.items.map((i) => i.path) }, await ui.confirmFetchPaths(arg));
    },
    notice(arg) {
      log.write({ type: 'notice', code: arg.code, params: arg.params ?? {} });
      return ui.notice?.(arg);
    },
    async progress(event) {
      if (event.type === 'write' || event.type === 'delete') log.write({ type: 'file', op: event.type, path: event.path });
      if (event.type === 'verify-start') log.write({ type: 'verify', total: event.total });
      return ui.progress(event);
    },
  };
}

/** The end of a run as logged, from a runDeploy/runRollback result. */
export function endEvent(result) {
  const apply = result.apply;
  return {
    type: 'end',
    status: result.status,
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.backupId ? { backupId: result.backupId } : {}),
    ...(result.range ? { range: { base: result.range.base, head: result.range.head } } : {}),
    applied: (apply?.applied ?? []).map((a) => ({ op: a.op, path: a.item.path, ...(a.decision === 'eol-only' ? { eolOnly: true } : {}) })),
    errors: (apply?.errors ?? []).map((e) => ({
      path: e.path, code: e.code, detail: e.detail, mutationAttempted: e.mutationAttempted ?? null, ...(e.tmp ? { tmp: e.tmp } : {}),
    })),
    notAttempted: apply?.notAttempted ?? [],
    concurrentSkipped: (apply?.skipped ?? []).map((a) => a.item.path),
    leftovers: apply?.leftovers ?? [],
    verifyFailed: (result.verify?.results ?? []).filter((r) => !r.ok).map((r) => ({ path: r.path, code: r.code })),
    ...(result.verify?.interrupted ? { verifyInterrupted: result.verify.interrupted } : {}),
    declined: (result.declined ?? []).map((i) => i.path),
    ...((result.unrestorable ?? []).length > 0 ? { unrestorable: result.unrestorable } : {}),
    ...(result.localError ? { localError: result.localError } : {}),
    ...((result.recordErrors ?? []).length > 0 ? { recordErrors: result.recordErrors } : {}),
    ...((result.reminders ?? []).length > 0 ? {
      reminders: result.reminders.map((r) => ({
        code: r.code, ...(r.module !== undefined ? { module: r.module } : {}), ...(Array.isArray(r.paths) ? { paths: r.paths } : {}),
      })),
    } : {}),
  };
}

/**
 * The end of an audit run as logged, from a runAudit result: the outcome,
 * the counts (not the file list: that is in the saved audit) and whether
 * the script's removal was checked.
 */
export function auditEndEvent(result) {
  return {
    type: 'end',
    status: result.status,
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.auditId ? { auditId: result.auditId } : {}),
    ...(result.report?.counts ? { counts: result.report.counts } : {}),
    cleanup: result.cleanup,
    ...(result.scriptPath ? { scriptPath: result.scriptPath } : {}),
    ...(result.detail ? { detail: result.detail } : {}),
    ...(typeof result.exitCode === 'number' ? { exitCode: result.exitCode } : {}),
    ...(result.stderr ? { stderr: result.stderr } : {}),
    ...(result.stdout ? { stdout: result.stdout } : {}),
    // Also when the run ended early (refused, no exec): the log is the trail of left scripts.
    ...((result.staleAuditScripts ?? []).length > 0 ? { staleAuditScripts: result.staleAuditScripts } : {}),
    // audit --scan: the scan part
    ...(result.scan ? { scan: scanSummary(result.scan) } : {}),
  };
}

/**
 * The scan part as logged: mode, saved id, number of findings, the counts
 * as numbers (path lists only as their length; the paths are in the saved
 * scan) and what was downloaded. No content, no finding paths.
 */
function scanSummary(scan) {
  const c = scan.report?.counts;
  const counts = c ? Object.fromEntries(Object.entries(c).map(([k, v]) => [k, Array.isArray(v) ? v.length : v])) : undefined;
  const f = scan.fetched;
  return {
    ...(scan.mode ? { mode: scan.mode } : {}),
    ...(scan.scanId ? { scanId: scan.scanId } : {}),
    ...(scan.report ? { findings: scan.report.findings.length } : {}),
    ...(counts ? { counts } : {}),
    ...(f ? {
      fetched: {
        dir: f.dir, files: f.files, skipped: f.skipped.length, ...(f.interrupted ? { interrupted: true } : {}),
      },
    } : {}),
  };
}

/**
 * The end of a scan run as logged, from a runScan result: like an audit's
 * end (status, removal of the script, script output on failure) with the
 * scan summary instead of the audit counts.
 */
export function scanEndEvent(result) {
  return { ...auditEndEvent({ ...result, report: undefined }), ...scanSummary(result) };
}

/** The end of `fetch <env> <path>...` as logged: status, the scan whose directory got the files, the outcome per file. */
export function fetchEndEvent(result) {
  const f = result.fetched;
  return {
    type: 'end',
    status: result.status,
    ...(result.reason ? { reason: result.reason } : {}),
    scanId: result.scanId,
    ...(f ? {
      fetched: {
        dir: f.dir, files: f.files, skipped: f.skipped, ...(f.interrupted ? { interrupted: true } : {}),
      },
    } : {}),
  };
}

/**
 * An error that ended the run, as logged (code and params, or the message),
 * with the audit script's removal when the error came after its upload.
 */
export function errorEvent(err, { aborted }) {
  const c = err?.auditCleanup;
  const cleanup = c ? { auditCleanup: { scriptPath: c.scriptPath, cleanup: c.cleanup } } : {};
  if (err instanceof IhadropError) return { type: 'error', code: err.code, params: err.params ?? {}, aborted, ...cleanup };
  return { type: 'error', code: 'unexpected', message: err?.message ?? String(err), aborted, ...cleanup };
}

/** Reads one log: its events; a last line cut short by a crash is left out. */
export async function readRunLog({ dataDir, project, id }) {
  if (!SAFE_NAME.test(project) || typeof id !== 'string' || !ID_RE.test(id)) {
    throw new IhadropError('log-not-found', { id: String(id) });
  }
  let text;
  try {
    text = await fs.readFile(path.join(logsDir(dataDir, project), `${id}.jsonl`), 'utf8');
  } catch (err) {
    if (isEnoent(err)) throw new IhadropError('log-not-found', { id });
    throw err;
  }
  const events = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    try {
      const e = JSON.parse(line);
      if (e !== null && typeof e === 'object' && !Array.isArray(e)) events.push(e);
    } catch {
      // cut short by a crash, or damaged: the rest is still shown
    }
  }
  return events;
}

const CHUNK = 64 * 1024;

const parseEvent = (line) => {
  try {
    const e = JSON.parse(line);
    return e !== null && typeof e === 'object' && !Array.isArray(e) ? e : null;
  } catch {
    return null;
  }
};

/**
 * The first and the last complete line of a log file, read in chunks from
 * both ends: a long log is never read whole. The last line is the one
 * before the final newline (a line cut short by a crash has none).
 */
async function firstAndLastLine(file) {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    if (size === 0) return { first: null, last: null };
    const read = async (pos, len) => {
      const buf = Buffer.alloc(len);
      const { bytesRead } = await handle.read(buf, 0, len, pos);
      return buf.subarray(0, bytesRead);
    };
    // first line: forward until a newline
    let head = Buffer.alloc(0);
    let nl = -1;
    while (nl === -1 && head.length < size) {
      head = Buffer.concat([head, await read(head.length, Math.min(CHUNK, size - head.length))]);
      nl = head.indexOf(0x0a);
    }
    const first = nl === -1 ? null : head.subarray(0, nl).toString('utf8');
    // last line: backward from the final newline to the one before it
    const end = (await read(size - 1, 1))[0] === 0x0a ? size - 1 : -1;
    let last = null;
    if (end > 0) {
      // `tail` holds the bytes [start, end); no newline left: the file has one line
      let tail = Buffer.alloc(0);
      let start = end;
      let prev = -1;
      while (prev === -1 && start > 0) {
        const len = Math.min(CHUNK, start);
        start -= len;
        tail = Buffer.concat([await read(start, len), tail]);
        prev = tail.lastIndexOf(0x0a);
      }
      last = tail.subarray(prev + 1).toString('utf8');
    }
    return { first, last };
  } finally {
    await handle.close();
  }
}

/**
 * The project's run logs, newest first: id, kind, env and how it ended.
 * Only the first event (start) and the last one (end/error) of each log are read.
 * @returns {Promise<Array<{ id: string, kind?: string, env?: string, status: string, backupId?: string }>>}
 */
export async function listRunLogs({ dataDir, project }) {
  if (!SAFE_NAME.test(project)) return [];
  const dir = logsDir(dataDir, project);
  let names;
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const id = name.slice(0, -'.jsonl'.length);
    if (!ID_RE.test(id)) continue;
    let lines;
    try {
      lines = await firstAndLastLine(path.join(dir, name));
    } catch {
      continue;
    }
    const first = lines.first === null ? null : parseEvent(lines.first);
    const start = first?.type === 'start' ? first : {};
    const lastEvent = lines.last === null ? null : parseEvent(lines.last);
    // the end or error event is always written last; anything else: the run
    // is going on or was killed
    const last = lastEvent?.type === 'end' || lastEvent?.type === 'error' ? lastEvent : undefined;
    const status = last === undefined ? 'unfinished' : last.type === 'end' ? String(last.status) : last.aborted ? 'aborted' : 'error';
    out.push({
      id,
      ...(typeof start.kind === 'string' ? { kind: start.kind } : {}),
      ...(typeof start.env === 'string' ? { env: start.env } : {}),
      status,
      ...(typeof last?.backupId === 'string' ? { backupId: last.backupId } : {}),
    });
  }
  out.sort((a, b) => b.id.localeCompare(a.id, 'en', { numeric: true }));
  return out;
}

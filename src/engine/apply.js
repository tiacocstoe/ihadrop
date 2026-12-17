import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { gitBlobId } from '../hash.js';
import { errorDetail } from '../errors.js';
import { mapLimit } from './pool.js';

/**
 * Looks at what is on the server right now. Transport errors propagate (the
 * caller records them as a per-file error); they are never read as "missing".
 * `oid` is null for a missing path, and a symbol-like marker string for a
 * non-file (directory/other) so it can never equal a real blob id.
 */
async function inspect(transport, remotePath, algo) {
  // lstat: a symlink is a non-file and is never followed or replaced.
  const st = await transport.lstat(remotePath);
  if (st === null) return { oid: null, type: null, mode: null, content: null };
  if (st.type !== 'file') return { oid: `not-a-file:${st.type}`, type: st.type, mode: st.mode, content: null };
  const content = await transport.read(remotePath);
  // read() is null only when the file does not exist: it vanished after stat.
  if (content === null) return { oid: null, type: null, mode: null, content: null };
  return { oid: gitBlobId(content, algo), type: 'file', mode: st.mode, content };
}

/**
 * Permission bits a missing file is created with: a rollback re-creating a
 * deleted file knows the mode it had (`createMode`); otherwise null (server default).
 */
function createModeOf(item) {
  const m = item.createMode;
  return Number.isInteger(m) && m >= 0 && m <= 0o777 ? m : null;
}

/** Uploads the new content to a temp file next to the target (the target is not touched). */
async function uploadTmp({ transport, remotePath, buf, mode, tmpRef, onTmp }) {
  const dir = path.posix.dirname(remotePath);
  const base = path.posix.basename(remotePath);
  await transport.mkdirp(dir);
  const tmp = path.posix.join(dir, `.${base}.ihadrop-tmp-${randomBytes(8).toString('hex')}`);
  // The name is recorded before the file exists, so a run killed during the
  // upload leaves a trace of what it may have left behind.
  try {
    await onTmp(tmp);
  } catch (err) {
    throw Object.assign(new Error('temp file name could not be recorded'), { recordFailed: true, cause: err });
  }
  tmpRef.tmp = tmp;
  // The temp file is created with the target's mode so it is never more
  // exposed than the file it replaces; chmod stays as a safety net (servers
  // apply their umask at creation).
  await transport.write(tmp, buf, mode !== null ? { mode } : {});
  if (mode !== null) await transport.chmod(tmp, mode);
}

/** Moves the temp file over the target. From here on the target may change. */
async function commitTmp({ transport, remotePath, buf, mode, tmpRef, state }) {
  const tmp = tmpRef.tmp;
  state.mutationAttempted = true;
  try {
    await transport.rename(tmp, remotePath);
    tmpRef.tmp = null; // renamed away, nothing to clean up
    return;
  } catch (renameErr) {
    // Only a server that cannot rename over an existing file gets the
    // remove+rename fallback (the transport marks that case), and only when
    // the target is really a regular file. Any other rename error is a
    // per-file error. A failing lstat must not mask the original rename error.
    if (renameErr?.cannotOverwrite !== true) throw renameErr;
    let st;
    try {
      st = await transport.lstat(remotePath);
    } catch {
      throw renameErr;
    }
    if (st === null || st.type !== 'file') throw renameErr;
  }
  await transport.remove(remotePath);
  try {
    await transport.rename(tmp, remotePath);
    tmpRef.tmp = null;
  } catch (secondErr) {
    // The target is gone now: non-atomic direct write beats a missing file.
    try {
      await transport.write(remotePath, buf, mode !== null ? { mode } : {});
      if (mode !== null) await transport.chmod(remotePath, mode);
    } catch (directErr) {
      tmpRef.keep = true; // tmp holds the only copy of the new content
      const err = new Error(`target removed and could not be restored: ${secondErr?.message ?? secondErr}; direct write: ${directErr?.message ?? directErr}`);
      err.code = 'target-removed';
      err.tmp = tmp;
      if (secondErr?.linkDown === true || directErr?.linkDown === true) err.linkDown = true;
      throw err;
    }
  }
}

/**
 * Applies one action. Returns `{ kind: 'applied'|'skipped'|'abort'|'error'|'record-failed'|'not-started' }`
 * with the backup file, the server oid and mode seen right before the
 * mutation (`serverBefore`, `serverMode`). They stay at their check-time
 * values until a recheck (and, after a concurrent change, the refreshed
 * backup) succeeded, so they always describe the same server content.
 *
 * 'abort' is only the human's "quit" at a concurrent-change question.
 * 'not-started' means the run was stopped (`halted()`: Ctrl+C, a quit, a dead
 * link or a failed record, here or in another file) before the target was
 * touched; a temp file already uploaded is removed. `ui` answers STOPPED
 * instead of asking or printing once the run is stopped.
 */
async function applyOne({
  action, transport, backup, ui, algo, backupFile: initialBackup, leftovers, onRefresh, onTmp, halted,
  interrupted = () => false,
}) {
  const { item } = action;
  const tmpRef = { tmp: null, keep: false };
  const state = {
    backupFile: initialBackup,
    serverBefore: item.server?.oid ?? null,
    serverMode: item.server?.mode ?? null,
    mutationAttempted: false,
  };
  const known = () => ({ backupFile: state.backupFile, serverBefore: state.serverBefore, serverMode: state.serverMode });

  /**
   * Compares the server with the state the backup describes. A change is
   * put to the human; "overwrite" refreshes the backup and records it before
   * anything is mutated. Returns `{ current }` to go on or `{ outcome }`.
   */
  async function recheck() {
    const current = await inspect(transport, item.remotePath, algo);
    if (current.type !== null && current.type !== 'file') {
      // A non-file is never overwritten or removed here.
      const err = new Error(`${item.remotePath} is not a regular file (${current.type})`);
      err.code = 'not-a-file';
      throw err;
    }
    if (current.oid === state.serverBefore) return { current };
    // `op` lets the UI say that "overwrite" on a delete action deletes the changed file.
    const answer = await ui.resolveConcurrentChange(item, { op: action.op });
    if (answer === STOPPED) return { outcome: { kind: 'not-started' } };
    if (answer === 'skip') return { outcome: { kind: 'skipped', ...known() } };
    if (answer !== 'overwrite') return { outcome: { kind: 'abort', ...known() } };
    // "overwrite", but the run was stopped while the question was open.
    if (halted()) return { outcome: { kind: 'not-started' } };
    state.backupFile = current.type === 'file' ? await backup.saveOriginal(item.path, current.content) : null;
    state.serverBefore = current.oid;
    state.serverMode = current.type === 'file' ? current.mode : null;
    // Record the refreshed state before the server is touched, so a crash
    // during the mutation leaves a record that matches the backup file.
    try {
      await onRefresh({ path: item.path, ...known() });
    } catch (err) {
      return { outcome: { kind: 'record-failed', error: err } };
    }
    return { current };
  }

  try {
    const first = await recheck();
    if (first.outcome) return first.outcome;
    const current = first.current;

    if (action.op === 'delete') {
      if (current.oid === null) {
        // Gone already (overwrite approved after it vanished): nothing to remove.
        return { kind: 'applied', ...known() };
      }
      // Stopped before this file was touched: it is left as it is.
      if ((await ui.progress({ type: 'delete', path: item.path })) === STOPPED || halted()) return { kind: 'not-started' };
      state.mutationAttempted = true;
      await transport.remove(item.remotePath);
      return { kind: 'applied', ...known() };
    }

    let buf;
    try {
      buf = await item.loadTarget();
    } catch (err) {
      // Ctrl+C also kills the git child that reads the content: a stop, not
      // an error. Any other stop (another file's dead link or failed record)
      // does not touch git, so a failure here is a real error.
      if (interrupted()) return { kind: 'not-started' };
      throw err;
    }
    // What reaches the server must be exactly the planned blob.
    if (gitBlobId(buf, algo) !== item.target) {
      const err = new Error(`content of ${item.path} does not hash to ${item.target}`);
      err.code = 'content-hash-mismatch';
      throw err;
    }
    if ((await ui.progress({ type: 'write', path: item.path })) === STOPPED || halted()) return { kind: 'not-started' };
    const mode = current.type === 'file' ? current.mode : createModeOf(item);
    await uploadTmp({
      transport, remotePath: item.remotePath, buf, mode, tmpRef, onTmp: (tmp) => onTmp({ path: item.path, tmp }),
    });

    // Stopped during the upload: the target is not read again (a full read
    // and hash, or an error on a dead link); the temp file is removed below.
    if (halted()) return { kind: 'not-started' };
    // The upload may take long: look again right before the rename.
    const second = await recheck();
    if (second.outcome) return second.outcome;
    const now = second.current;
    let finalMode = mode;
    // A mode the server does not report (some FTP servers) is never applied.
    if (now.type === 'file' && Number.isInteger(now.mode) && now.mode !== mode) {
      finalMode = now.mode;
      await transport.chmod(tmpRef.tmp, finalMode);
    }
    // Last point before the target changes: a run stopped during the upload
    // leaves the target as it was (the temp file is removed below).
    if (halted()) return { kind: 'not-started' };
    await commitTmp({ transport, remotePath: item.remotePath, buf, mode: finalMode, tmpRef, state });
    return { kind: 'applied', ...known() };
  } catch (err) {
    if (err?.recordFailed === true) return { kind: 'record-failed', error: err.cause };
    return {
      kind: 'error',
      ...known(),
      error: {
        path: item.path,
        code: typeof err?.code === 'string' ? err.code : 'apply-failed',
        detail: errorDetail(err),
        ...(tmpRef.keep ? { tmp: tmpRef.tmp } : {}),
        backupFile: state.backupFile,
        serverBefore: state.serverBefore,
        mutationAttempted: state.mutationAttempted,
        ...(err?.linkDown === true ? { linkDown: true } : {}),
      },
    };
  } finally {
    if (tmpRef.keep) {
      leftovers.push(tmpRef.tmp);
    } else if (tmpRef.tmp !== null) {
      try {
        if ((await transport.lstat(tmpRef.tmp)) !== null) await transport.remove(tmpRef.tmp);
      } catch {
        leftovers.push(tmpRef.tmp);
      }
    }
  }
}

const RESULT_OF = { applied: 'ok', skipped: 'skipped', error: 'error', abort: 'skipped' };

// Files uploaded at a time. The SFTP channel pipelines the requests; more
// than a few gives little and multiplies what is in flight when a run stops.
export const APPLY_CONCURRENCY = 4;

// What the shared UI answers instead of asking or printing once the run is stopped.
const STOPPED = Symbol('stopped');

/** Runs the given functions one at a time, in call order; a failure does not block the next. */
function serial() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };
}

/** Ancestor directories of a relative posix path, nearest first (`a/b/c` -> `a/b`, `a`). */
function ancestors(p) {
  const out = [];
  for (let d = path.posix.dirname(p); d !== '.' && d !== '/'; d = path.posix.dirname(d)) out.push(d);
  return out;
}

/**
 * Orders actions on related paths (`x` and `x/y`, or the same path): each
 * action gets the runs of the earlier related ones to wait for. Linear in
 * the number of actions times the path depth.
 */
function relatedPaths() {
  const lastAt = new Map(); // path -> run of the latest earlier action on exactly that path
  const inside = new Map(); // directory -> runs of earlier actions on paths inside it
  return {
    /** Runs of earlier actions related to `p`. */
    before(p) {
      const deps = [];
      for (const q of [p, ...ancestors(p)]) if (lastAt.has(q)) deps.push(lastAt.get(q));
      deps.push(...(inside.get(p) ?? []));
      return deps;
    },
    add(p, run) {
      lastAt.set(p, run);
      for (const d of ancestors(p)) {
        if (!inside.has(d)) inside.set(d, []);
        inside.get(d).push(run);
      }
    },
  };
}

/** The error as recorded in the manifest/journal. */
function recordedError(e) {
  return {
    code: e.code,
    detail: e.detail,
    ...(e.tmp !== undefined ? { tmp: e.tmp } : {}),
    mutationAttempted: e.mutationAttempted,
  };
}

/**
 * Applies confirmed actions: recheck, temp file, recheck again, rename for
 * writes; remove for deletes. Never throws for per-file transport failures.
 *
 * Up to `concurrency` files are worked on at a time, started in action
 * order. Three things stay strictly one at a time: questions to the human and
 * progress lines (a worker waits there before its first mutation), the record
 * callbacks (journal lines), and files whose paths are related (`x` and
 * `x/y`): such a file starts only after the earlier one finished. Results are
 * returned in action order.
 *
 * A stop (Ctrl+C, "quit" at a concurrent-change question, a dead link, a
 * failed record) changes nothing more on the server: no new file starts, a
 * question or progress line still waiting is not shown, and a file whose
 * upload is under way is not renamed into place (its temp file is removed).
 * Every file whose target was not touched is listed in `notAttempted`,
 * including the one the human quit at; it stays 'pending' in the record
 * unless it was answered "quit" (then 'skipped', reason 'user-abort').
 * Only a mutation already sent to the server (a rename, a remove) completes.
 * All started work is awaited before this returns or throws.
 *
 * `errors[].code` is the transport error code when the error has one
 * (e.g. 'EIO', 'ENOENT'), otherwise 'apply-failed'; `detail` is the message;
 * `mutationAttempted` says whether the target itself may have been changed.
 * `backupFiles` maps item.path -> relative backup file saved by the caller.
 * Applied and errored entries carry `backupFile` and `serverBefore` (the
 * server's oid right before the mutation, null when the path was missing).
 *
 * The first error flagged `linkDown` (the connection is gone) stops the run
 * with `linkDown: true`; a failed record with `manifestFailed: true`.
 *
 * `onActionDone({ path, result: 'ok'|'error'|'skipped', reason?, backupFile,
 * serverBefore, serverMode, error?, leftovers })` is awaited after every
 * finished action (the caller records it there; calls never overlap).
 * If it throws, the run stops and returns what it has with
 * `manifestFailed: true` and `manifestError`: without a record of what was
 * done nothing more is changed. `onRefresh({ path, backupFile, serverBefore,
 * serverMode })` is awaited after a concurrent-change refresh of the backup
 * and before the mutation; if it throws, the action is not applied and the
 * run stops the same way. `onTmp({ path, tmp })` is awaited before a temp
 * file is created on the server (same rule when it throws).
 *
 * @returns {Promise<{applied: object[], skipped: object[], errors: object[], leftovers: string[],
 *   aborted: boolean, notAttempted: string[], linkDown?: true, manifestFailed?: true, manifestError?: string}>}
 */
export async function apply({
  actions, transport, backup, ui, algo, signal, backupFiles = new Map(), onActionDone = async () => {},
  onRefresh = async () => {}, onTmp = async () => {}, concurrency = APPLY_CONCURRENCY,
}) {
  const outs = new Array(actions.length); // per action: what applyOne returned (undefined: never started)
  const leftovers = [];
  // First reason to stop: 'abort' | 'link-down' | 'record-failed'.
  let stop = null;
  let manifestError;
  const halt = (reason) => {
    stop ??= reason;
  };
  const halted = () => stop !== null || signal?.aborted === true;

  // The one gate for questions and progress lines: when its turn comes after
  // the run was stopped, nothing is asked or printed (the caller gets STOPPED).
  const uiTurn = serial();
  const gated = (fn) => uiTurn(() => (halted() ? STOPPED : fn()));
  const recordTurn = serial();
  // Numbered when shown, so the numbers go up by one. A file that needs no
  // change (skipped, gone already) has no line: the last number may be below the total.
  let shown = 0;
  const numbered = (event) => {
    shown += 1;
    return { ...event, index: shown, total: actions.length };
  };
  const sharedUi = {
    // "quit" stops the run the moment it is given: a file waiting for its
    // turn right behind this question must not be touched any more.
    resolveConcurrentChange: (...args) => gated(async () => {
      const answer = await ui.resolveConcurrentChange(...args);
      if (answer !== 'overwrite' && answer !== 'skip') halt('abort');
      return answer;
    }),
    progress: (event) => gated(() => ui.progress(numbered(event))),
  };
  const recorded = (fn) => (arg) => recordTurn(() => fn(arg));
  const record = { onRefresh: recorded(onRefresh), onTmp: recorded(onTmp), onActionDone: recorded(onActionDone) };

  async function runOne(i, earlier) {
    const action = actions[i];
    // `x` before `x/y` (or the other way round): never at the same time. A
    // failed earlier run does not fail this one (apply reports that failure).
    await Promise.allSettled(earlier);
    if (halted()) {
      outs[i] = { kind: 'not-started' };
      return;
    }
    const own = [];
    const out = await applyOne({
      action, transport, backup, ui: sharedUi, algo, backupFile: backupFiles.get(action.item.path) ?? null,
      leftovers: own, onRefresh: record.onRefresh, onTmp: record.onTmp, halted,
      interrupted: () => signal?.aborted === true,
    });
    leftovers.push(...own);
    outs[i] = out;
    if (out.kind === 'not-started') return;
    if (out.kind === 'record-failed') {
      manifestError ??= errorDetail(out.error);
      halt('record-failed');
      return;
    }
    try {
      await record.onActionDone({
        path: action.item.path,
        result: RESULT_OF[out.kind],
        ...(out.kind === 'abort' ? { reason: 'user-abort' } : {}),
        backupFile: out.backupFile,
        serverBefore: out.serverBefore,
        serverMode: out.serverMode,
        ...(out.kind === 'error' ? { error: recordedError(out.error) } : {}),
        leftovers: own,
      });
    } catch (err) {
      // Without a record of what was done nothing more is changed.
      manifestError ??= errorDetail(err);
      halt('record-failed');
      return;
    }
    // The connection is gone: every further operation would fail too.
    if (out.kind === 'error' && out.error.linkDown === true) halt('link-down');
  }

  // mapLimit starts the runs in action order and synchronously, so each run
  // is registered before the next one looks for related earlier runs. It
  // awaits every started run, also when one of them throws.
  const related = relatedPaths();
  await mapLimit(actions, concurrency, (action, i) => {
    // An unexpected failure (outside the per-file error handling) stops the
    // other files as well; it is thrown once the files in flight have settled.
    const run = runOne(i, related.before(action.item.path)).catch((err) => {
      halt('failed');
      throw err;
    });
    related.add(action.item.path, run);
    return run;
  }, { shouldStop: halted });

  const applied = [];
  const skipped = [];
  const errors = [];
  const notAttempted = [];
  actions.forEach((action, i) => {
    const out = outs[i];
    // Every target left untouched: never started, stopped in time, a failed
    // record before the mutation, or the file the human quit at.
    if (out === undefined || ['not-started', 'record-failed', 'abort'].includes(out.kind)) {
      notAttempted.push(action.item.path);
    } else if (out.kind === 'applied') {
      applied.push({ ...action, backupFile: out.backupFile, serverBefore: out.serverBefore });
    } else if (out.kind === 'skipped') {
      skipped.push(action);
    } else if (out.kind === 'error') {
      errors.push(out.error);
    }
  });
  const aborted = stop === 'abort' || (signal?.aborted === true && notAttempted.length > 0);
  return {
    applied,
    skipped,
    errors,
    leftovers,
    aborted,
    notAttempted,
    ...(stop === 'link-down' ? { linkDown: true } : {}),
    ...(stop === 'record-failed' ? { manifestFailed: true, manifestError } : {}),
  };
}

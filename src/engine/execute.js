import { IhadropError, errorDetail } from '../errors.js';
import { check } from './check.js';
import { decide } from './decide.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createBackup, findStaleTmp } from './backup.js';
import { pendingScripts } from './audit-store.js';
import { apply } from './apply.js';
import { verify } from './verify.js';
import { remotePathFor } from '../paths.js';

/**
 * Manifest item list. `outcome` maps item.path -> the action's record
 * ({ result, backupFile, serverBefore, serverMode, reason?, error?, verify? });
 * items without an action are recorded as skipped.
 */
function manifestItems(items, actions, outcome) {
  const byPath = new Map(actions.map((a) => [a.item.path, a]));
  return items.map((item) => {
    const action = byPath.get(item.path);
    const out = action ? outcome.get(item.path) : null;
    return {
      path: item.path,
      remotePath: item.remotePath,
      category: item.category,
      op: action ? action.op : null,
      decision: action ? action.decision : 'skip',
      before: item.before,
      target: item.target,
      serverBefore: out ? out.serverBefore : item.server?.oid ?? null,
      serverMode: out ? out.serverMode ?? null : item.server?.mode ?? null,
      backupFile: out?.backupFile ?? null,
      result: out ? out.result : 'skipped',
      ...(out?.reason !== undefined ? { reason: out.reason } : {}),
      ...(out?.error !== undefined ? { error: out.error } : {}),
      ...(out?.verify !== undefined ? { verify: out.verify } : {}),
    };
  });
}

/** The verification as recorded in the manifest and the journal (without the per-file results). */
function verifySummary({ ok, results, interrupted }) {
  return { ok, failed: results.filter((r) => !r.ok).length, ...(interrupted ? { interrupted } : {}) };
}

/**
 * Opens the connection. Ctrl+C while it is being opened (the transport then
 * rejects with `aborted`, or with whatever the cancelled prompt led to) is
 * an abort, not an error: null is returned and nothing was changed.
 * @returns {Promise<object|null>} the transport, null when aborted
 */
export async function connectOrAbort(connect, env, ui, signal) {
  try {
    return await connect(env, ui, { signal });
  } catch (err) {
    if (signal?.aborted) return null;
    throw err;
  }
}

/**
 * Splits off the changes whose server path the transport cannot handle
 * (an FTP server without UTF-8 names and a non-ASCII path). A transport
 * without `pathSupported` (SFTP) handles every path.
 * @returns {{ kept: object[], unsupported: Array<{ path: string, reason: 'server-no-utf8' }> }}
 */
export function splitServerPaths(changes, transport, webroot) {
  if (typeof transport.pathSupported !== 'function') return { kept: changes, unsupported: [] };
  const kept = [];
  const unsupported = [];
  for (const change of changes) {
    if (transport.pathSupported(remotePathFor(webroot, change.path))) kept.push(change);
    else unsupported.push({ path: change.path, reason: 'server-no-utf8' });
  }
  return { kept, unsupported };
}

/**
 * Temp files that earlier, interrupted runs recorded for this environment
 * and that still exist under this webroot. Read-only and advisory: the files
 * are only reported (the human removes them); any failure means "none".
 * @returns {Promise<Array<{ id: string, path: string }>>}
 */
async function staleTmpOnServer({ transport, dataDir, project, env }) {
  try {
    const root = `${path.posix.normalize(env.webroot).replace(/\/+$/, '')}/`;
    const found = [];
    for (const entry of await findStaleTmp({ dataDir, project, env: env.name })) {
      if (!entry.path.startsWith(root)) continue;
      if ((await transport.lstat(entry.path)) !== null) found.push(entry);
    }
    return found;
  } catch {
    return [];
  }
}

/**
 * Audit scripts whose removal was never confirmed (see runAudit) and that
 * still exist on the server. Read-only: they are only reported. Throws
 * (e.g. `audit-pending-invalid` for a corrupt record).
 * @returns {Promise<string[]>}
 */
export async function staleAuditScripts({ transport, dataDir, project, env }) {
  const found = [];
  for (const p of await pendingScripts({ dataDir, project, env: env.name })) {
    if ((await transport.lstat(p)) !== null) found.push(p);
  }
  return found;
}

/**
 * staleAuditScripts for the deploy check, advisory: a failure means "none",
 * but a corrupt pending record is surfaced as `pendingInvalid` (the file),
 * since the warning is the only trace of a left script.
 * @returns {Promise<{ paths: string[], pendingInvalid?: string }>}
 */
async function staleAuditScriptsAdvisory(args) {
  try {
    return { paths: await staleAuditScripts(args) };
  } catch (err) {
    if (err instanceof IhadropError && err.code === 'audit-pending-invalid') {
      return { paths: [], pendingInvalid: err.params.file };
    }
    return { paths: [] };
  }
}

/** Runs `fn`; a failure is recorded in `sink` instead of thrown. */
async function bestEffort(sink, what, fn) {
  try {
    await fn();
  } catch (err) {
    sink.push({ what, detail: err?.message ?? String(err) });
  }
}

/**
 * Shared tail of a deploy and a rollback: server check, human decisions,
 * backup of the server state, apply, verify, manifest, journal and log. The
 * caller owns the transport (connect/close). Returns data only; never prints.
 *
 * Record keeping: the full manifest is written (fsynced) once before the
 * first server mutation ('started') and once at the end (final status). In
 * between every action outcome and every concurrent-change refresh is one
 * fsynced line in the backup's journal.jsonl (a refresh before its mutation);
 * loadBackup merges the journal over the manifest.
 *
 * `extra` is merged into the manifest and the log entry (`{ range }` for a
 * deploy, `{ of }` for a rollback). `showCheckExtra` is merged into the
 * `ui.showCheck` argument next to `items`, `target` and `unrestorable`.
 * `unrestorable` (rollback only): paths that cannot be restored; shown before
 * any decision, counted in the confirm plan; non-empty makes a run that
 * would be 'done' end 'failed' (reason 'unrestorable') and is recorded in the manifest.
 * `applyConcurrency`: files uploaded at a time (default APPLY_CONCURRENCY).
 *
 * @returns {Promise<{ status: 'nothing'|'aborted'|'done'|'failed', reason?: string, items: object[],
 *   actions: object[], declined: object[], backupId?: string, apply?: object, verify?: object,
 *   localError?: string }>}
 */
export async function executePlan({
  changes, transport, algo, ui, signal, makeDiff, dataDir, now, user, startedAt,
  kind, project, env, extra, showCheckExtra, unrestorable = [], applyConcurrency,
}) {
  const result = { status: 'nothing', items: [], actions: [], declined: [] };
  // Where the changes go, shown before every decision (I7).
  const target = { username: env.username, host: env.host, port: env.port, webroot: env.webroot, env: env.name };

  // Progress is cosmetic: a failing renderer must not break the check or the verification.
  const onProgress = async (event) => {
    try {
      await ui.progress(event);
    } catch {
      // not shown
    }
  };

  const st = await transport.stat(env.webroot);
  if (st === null || st.type !== 'dir') throw new IhadropError('webroot-missing', { webroot: env.webroot });

  try {
    result.items = await check({
      changes,
      transport,
      webroot: env.webroot,
      algo,
      signal,
      onProgress,
    });
  } catch (err) {
    if (err instanceof IhadropError && err.code === 'aborted') {
      return { ...result, status: 'aborted', reason: 'signal' };
    }
    throw err;
  }

  const staleTmp = await staleTmpOnServer({ transport, dataDir, project, env });
  if (staleTmp.length > 0) result.staleTmp = staleTmp;
  const stale = await staleAuditScriptsAdvisory({ transport, dataDir, project, env });
  const auditWarnings = {
    ...(stale.paths.length > 0 ? { staleAuditScripts: stale.paths } : {}),
    ...(stale.pendingInvalid !== undefined ? { pendingInvalid: stale.pendingInvalid } : {}),
  };
  Object.assign(result, auditWarnings);

  await ui.showCheck({
    ...showCheckExtra, target, unrestorable, items: result.items,
    ...(staleTmp.length > 0 ? { staleTmp } : {}),
    ...auditWarnings,
  });

  const decision = await decide({
    items: result.items, ui, confirmWord: env.confirmWord, signal, makeDiff, target, unrestorable: unrestorable.length,
  });
  result.declined = decision.skipped;
  if (decision.status === 'aborted') return { ...result, status: 'aborted', reason: decision.reason };
  if (decision.status !== 'confirmed') return { ...result, status: 'nothing' };
  const actions = decision.actions;
  result.actions = actions;

  // Per action: the record of what happened to it (see manifestItems).
  const outcome = new Map();
  let backup;
  const manifest = (status, finishedAt, applyResult, verifyResult) => ({
    id: backup.id,
    kind,
    project,
    env: env.name,
    user,
    host: env.host,
    webroot: env.webroot,
    startedAt,
    ...(finishedAt ? { finishedAt } : {}),
    ...extra,
    status,
    ...(unrestorable.length > 0 ? { unrestorable } : {}),
    ...((applyResult?.leftovers.length ?? 0) > 0 ? { leftovers: applyResult.leftovers } : {}),
    ...(verifyResult ? { verify: verifySummary(verifyResult) } : {}),
    items: manifestItems(result.items, actions, outcome),
  });

  // Everything up to here is local: a failure means nothing was changed on the server.
  try {
    backup = await createBackup({ dataDir, project, env: env.name, now: now() });
    const backupFiles = new Map();
    for (const { item } of actions) {
      if (item.server !== null) backupFiles.set(item.path, await backup.saveOriginal(item.path, item.server.content));
    }
    for (const { item } of actions) {
      outcome.set(item.path, {
        result: 'pending',
        backupFile: backupFiles.get(item.path) ?? null,
        serverBefore: item.server?.oid ?? null,
        serverMode: item.server?.mode ?? null,
      });
    }
    await backup.writeManifest(manifest('started'));
  } catch (err) {
    // Nothing was changed on the server, so this backup describes no run: it
    // must not show up in the backup list as a half-made entry.
    if (backup) await fs.rm(backup.dir, { recursive: true, force: true }).catch(() => {});
    return { ...result, status: 'failed', reason: 'local-failure-before-changes', localError: errorDetail(err) };
  }
  result.backupId = backup.id;
  const backupFiles = new Map([...outcome].filter(([, o]) => o.backupFile !== null).map(([p, o]) => [p, o.backupFile]));

  const logEntry = (status, finishedAt, applyResult) => ({
    id: backup.id,
    env: env.name,
    kind,
    user,
    startedAt,
    finishedAt,
    ...extra,
    counts: {
      write: (applyResult?.applied ?? []).filter((a) => a.op === 'write').length,
      delete: (applyResult?.applied ?? []).filter((a) => a.op === 'delete').length,
      errors: applyResult?.errors.length ?? 0,
    },
    status,
  });

  const onActionDone = async ({ path, leftovers, ...record }) => {
    outcome.set(path, record);
    await backup.appendJournal({ type: 'item', path, ...record, ...(leftovers.length > 0 ? { leftovers } : {}) });
  };
  // Concurrent change refreshed the backup: record it before the mutation.
  const onRefresh = async ({ path, backupFile, serverBefore, serverMode }) => {
    const record = { result: 'pending', backupFile, serverBefore, serverMode };
    outcome.set(path, record);
    await backup.appendJournal({ type: 'item', path, ...record });
  };

  const onTmp = ({ path: itemPath, tmp }) => backup.appendJournal({ type: 'tmp', path: itemPath, tmp });

  let applyResult;
  let verifyResult;
  try {
    applyResult = await apply({
      actions, transport, backup, ui, algo, signal, backupFiles, onActionDone, onRefresh, onTmp,
      ...(applyConcurrency !== undefined ? { concurrency: applyConcurrency } : {}),
    });
    // Ctrl+C during the upload stops the upload: what was changed by then is
    // still verified. Only a Ctrl+C given from here on stops the verification.
    verifyResult = await verify({
      applied: applyResult.applied, transport, algo, onProgress, ...(signal?.aborted ? {} : { signal }),
    });
  } catch (err) {
    // Unexpected failure mid-run: record what is known, best effort, then rethrow.
    const finishedAt = now().toISOString();
    const ignored = []; // the original error is more important
    await bestEffort(ignored, 'manifest', () => backup.writeManifest(manifest('failed', finishedAt, applyResult)));
    await bestEffort(ignored, 'log', () => backup.appendLog(logEntry('failed', finishedAt, applyResult)));
    throw err;
  }
  result.apply = applyResult;
  result.verify = verifyResult;
  for (const r of verifyResult.results) {
    const o = outcome.get(r.path);
    if (o) o.verify = r.ok ? 'ok' : r.code;
  }

  // A verification that was only cut short is an abort, not a failure.
  const verifyInterrupted = verifyResult.interrupted !== undefined;
  const failed = applyResult.errors.length > 0 || applyResult.leftovers.length > 0 || verifyResult.results.some((r) => !r.ok)
    || applyResult.manifestFailed === true || applyResult.linkDown === true;
  // Files a rollback could not restore make it incomplete; an abort stays an abort.
  const incomplete = unrestorable.length > 0;
  const status = failed ? 'failed' : applyResult.aborted || verifyInterrupted ? 'aborted' : incomplete ? 'failed' : 'done';
  const finishedAt = now().toISOString();
  // The server has been changed already: a local recording failure must not
  // hide the outcome. It is reported next to it instead.
  const recordErrors = [];
  const verifyLine = { type: 'verify', ...verifySummary(verifyResult), results: verifyResult.results };
  // The final manifest below carries the same data; this line only helps if that write fails.
  await bestEffort([], 'journal', () => backup.appendJournal(verifyLine));
  await bestEffort(recordErrors, 'manifest', () => backup.writeManifest(manifest(status, finishedAt, applyResult, verifyResult)));
  await bestEffort(recordErrors, 'log', () => backup.appendLog(logEntry(status, finishedAt, applyResult)));
  if (recordErrors.length > 0) result.recordErrors = recordErrors;

  result.status = status;
  // apply aborts on the signal or on an "abort" answer to a concurrent change.
  // 'verify-interrupted': the upload was complete, only the verification was stopped.
  if (status === 'aborted') result.reason = !applyResult.aborted ? 'verify-interrupted' : signal?.aborted ? 'signal' : 'user';
  if (status === 'failed' && !failed) result.reason = 'unrestorable';
  if (applyResult.linkDown === true) result.reason = 'link-down';
  // apply stopped because the record could not be written (it may be stale).
  if (applyResult.manifestFailed === true) result.reason = 'manifest-write-failed';
  return result;
}

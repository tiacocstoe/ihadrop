import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { IhadropError } from '../errors.js';
import { createGit } from '../git.js';
import { connectOrAbort, executePlan, splitServerPaths } from './execute.js';
import { isSafeRelPath } from './backup.js';

// diffNoIndex only needs the `git` binary and works in its own temp dir; the
// cwd of this instance is irrelevant, so rollback needs no repository.
const diffGit = createGit(tmpdir());

const corrupt = (backupDir) => new IhadropError('backup-manifest-corrupt', {
  path: path.join(backupDir, 'manifest.json'),
});

async function readable(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/** Resolves a manifest backupFile inside backupDir/originals; null otherwise. */
function backupFilePath(backupDir, backupFile) {
  if (typeof backupFile !== 'string' || !backupFile.startsWith('originals/')) return null;
  const full = path.resolve(backupDir, ...backupFile.split('/'));
  const rel = path.relative(path.resolve(backupDir, 'originals'), full);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return full;
}

// Results of actions that may have touched the server: 'ok', 'error' (it may
// have failed half way, e.g. target-removed) and 'pending' (the run died
// before recording it). The rollback check decides per file: server still in
// the pre-deploy state -> no-op, in the deployed state -> restore, else drift.
const ROLLBACK_RESULTS = new Set(['ok', 'error', 'pending']);

/**
 * Turns the manifest's actions that may have changed the server into reverse
 * changes. Items whose server content must be restored but have no usable
 * backup file are not included; their paths are returned in `unrestorable`.
 *
 * @returns {{ changes: object[], unrestorable: string[], files: Map<string, string> }}
 */
export function planRollback({ manifest, backupDir }) {
  const changes = [];
  const unrestorable = [];
  const files = new Map(); // item.path -> absolute backup file that must exist
  for (const item of manifest.items ?? []) {
    if (item.op === null || item.op === undefined || !ROLLBACK_RESULTS.has(item.result)) continue;
    // Manifest JSON is untrusted input: a path must never leave the webroot.
    if (!isSafeRelPath(item.path)) throw corrupt(backupDir);
    const change = {
      path: item.path,
      repoPath: item.path,
      before: item.target ?? null,
      target: item.serverBefore ?? null,
      loadBefore: null,
      loadTarget: null,
    };
    // Mode the file had on the server: used when it must be re-created (I8).
    if (Number.isInteger(item.serverMode) && item.serverMode >= 0) change.createMode = item.serverMode & 0o777;
    if (change.target !== null) {
      const file = backupFilePath(backupDir, item.backupFile);
      if (file === null) {
        unrestorable.push(item.path);
        continue;
      }
      change.loadTarget = () => fs.readFile(file);
      files.set(item.path, file);
    }
    changes.push(change);
  }
  return { changes, unrestorable, files };
}

/** @returns {object[]} Reverse changes (see planRollback). */
export function buildRollbackChanges({ manifest, backupDir }) {
  return planRollback({ manifest, backupDir }).changes;
}

/**
 * Object format of the manifest's oids (40 hex = sha1, 64 = sha256). Every
 * non-null oid must be hex of one consistent length, otherwise the manifest is corrupt.
 */
function algoOf(manifest, backupDir) {
  let length = null;
  for (const item of manifest.items ?? []) {
    for (const oid of [item.before, item.target, item.serverBefore]) {
      if (oid === null || oid === undefined) continue;
      if (typeof oid !== 'string' || !/^[0-9a-f]+$/.test(oid) || (oid.length !== 40 && oid.length !== 64)) {
        throw corrupt(backupDir);
      }
      if (length !== null && oid.length !== length) throw corrupt(backupDir);
      length = oid.length;
    }
  }
  return length === 64 ? 'sha256' : 'sha1';
}

/** Diff of the server content against the backup copy; there is no "base" side. */
async function rollbackDiff(item) {
  const server = item.server ? item.server.content : null;
  const vsTarget = item.loadTarget
    ? await diffGit.diffNoIndex(server, await item.loadTarget(), { labelA: 'server', labelB: 'target' })
    : null;
  return { vsBefore: null, vsTarget };
}

/**
 * Rolls a deployment back from its backup copy: no git, no branch checks.
 * Goes through the same check, human decisions, backup, apply and verify as a
 * deploy and writes its own manifest (`kind: 'rollback'`, `of: <id>`).
 *
 * @param {{ config: object, backup: {id: string, dir: string, manifest: object}, ui: object,
 *   connect: (envConfig: object, ui: object) => Promise<object>, signal?: AbortSignal,
 *   dataDir: string, now: () => Date, user: string }} p
 * @returns {Promise<object>} like runDeploy plus `unrestorable: string[]`; `range` is null
 */
export async function runRollback({ config, backup, ui, connect, signal, dataDir, now, user, applyConcurrency }) {
  const env = config.env;
  const { manifest } = backup;
  // Stage and prod often share a webroot path, so env and host are compared too.
  if (backup.env !== env.name || manifest.host !== env.host) {
    throw new IhadropError('rollback-env-mismatch', {
      backupEnv: backup.env, env: env.name, backupHost: manifest.host, host: env.host,
    });
  }
  if (env.webroot !== manifest.webroot) {
    throw new IhadropError('rollback-webroot-mismatch', { expected: manifest.webroot, actual: env.webroot });
  }
  const startedAt = now().toISOString();
  const result = {
    status: 'nothing',
    range: null,
    outside: [],
    excluded: [],
    skipped: [],
    items: [],
    actions: [],
    declined: [],
    reminders: [],
    unrestorable: [],
  };

  const algo = algoOf(manifest, backup.dir);
  const plan = planRollback({ manifest, backupDir: backup.dir });
  const unrestorable = [...plan.unrestorable];
  const changes = [];
  for (const change of plan.changes) {
    const file = plan.files.get(change.path);
    // A backup file that vanished from disk is reported now, not as an untyped error mid-run.
    if (file !== undefined && !(await readable(file))) unrestorable.push(change.path);
    else changes.push(change);
  }
  result.unrestorable = unrestorable;
  // Files that cannot be restored make the rollback incomplete: it fails
  // (exit 1) even when everything else went well. An abort stays an abort.
  const incomplete = (r) => (unrestorable.length > 0 && (r.status === 'done' || r.status === 'nothing')
    ? Object.assign(r, { status: 'failed', reason: 'unrestorable' })
    : r);
  if (changes.length === 0) return incomplete(result);

  // Ctrl+C before connecting: do not open a connection at all.
  if (signal?.aborted) return { ...result, status: 'aborted', reason: 'signal' };
  const transport = await connectOrAbort(connect, env, ui, signal);
  if (transport === null) return { ...result, status: 'aborted', reason: 'signal' };
  try {
    // Paths the server cannot name (FTP without UTF-8) are listed as skipped.
    const split = splitServerPaths(changes, transport, env.webroot);
    result.skipped = split.unsupported;
    const executed = await executePlan({
      changes: split.kept,
      transport,
      algo,
      ui,
      signal,
      makeDiff: rollbackDiff,
      dataDir,
      now,
      user,
      startedAt,
      kind: 'rollback',
      applyConcurrency,
      project: config.project,
      env,
      extra: { of: backup.id },
      showCheckExtra: { kind: 'rollback', rollbackOf: backup.id, range: null, outside: [], excluded: [], skipped: split.unsupported },
      // executePlan decides the final status itself, before the final manifest and log write.
      unrestorable,
    });
    return incomplete(Object.assign(result, executed));
  } finally {
    try {
      await transport.close();
    } catch {
      // a failing close must not mask the run's result or error
    }
  }
}

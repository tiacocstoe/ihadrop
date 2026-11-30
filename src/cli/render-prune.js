import { safeT } from './sanitize.js';

/** Bytes as `812 B`, `1.1 MB`, ... (binary units, one decimal from KB up). */
export function formatSize(bytes, decimal = '.') {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  const num = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${String(num).replace('.', decimal)} ${units[i]}`;
}

const MAX_LISTED = 10;

const sum = (list) => list.reduce((s, e) => s + e.bytes, 0);
const isAudit = (e) => e.kind === 'audit' || e.kind === 'audit-duplicate' || e.kind === 'audit-tmp';

/**
 * The preview of a prune plan: a line per kind (audit leftovers count as
 * audits), protected data that will be deleted too, the total to free.
 * @param {object} plan planPrune result
 * @param {Function} rawT
 * @param {{ project?: string }} [opts] omitted: all projects
 * @returns {string} text ending with a newline
 */
export function renderPrunePlan(plan, rawT, { project } = {}) {
  const t = safeT(rawT);
  const lines = [project === undefined ? t('prune.header.all') : t('prune.header.project', { project })];
  const auditDel = plan.delete.filter(isAudit);
  const backups = plan.delete.filter((e) => e.kind === 'backup');
  const logs = plan.delete.filter((e) => e.kind === 'log');
  const size = (n) => formatSize(n, rawT('prune.decimal'));
  if (plan.compress.length > 0 || auditDel.length > 0) {
    lines.push(t('prune.line.audits', {
      compress: plan.compress.length,
      before: size(plan.compressBytes),
      after: size(plan.compressBytes - plan.compressEstimateBytes),
      delete: auditDel.length,
      size: size(sum(auditDel)),
    }));
  }
  if (backups.length > 0) {
    // with --all the same env/id can exist in several projects
    const names = backups.slice(0, MAX_LISTED)
      .map((b) => (project === undefined ? `${b.project}/${b.env}/${b.id}` : `${b.env}/${b.id}`));
    if (backups.length > MAX_LISTED) names.push(t('prune.more', { count: backups.length - MAX_LISTED }));
    lines.push(t('prune.line.backups', { count: backups.length, list: names.join(', '), size: size(sum(backups)) }));
  }
  if (logs.length > 0) lines.push(t('prune.line.logs', { count: logs.length, size: size(sum(logs)) }));
  const scans = plan.delete.filter((e) => e.kind === 'scan' || e.kind === 'scan-tmp' || e.kind === 'scan-fetch-orphan');
  if (scans.length > 0) lines.push(t('prune.line.scans', { count: scans.length, size: size(sum(scans)) }));
  if (plan.protectedDeleted.length > 0) {
    lines.push(t('prune.protected.header', { count: plan.protectedDeleted.length }));
    for (const e of plan.protectedDeleted) {
      const name = [e.project, e.env, e.id].filter((x) => typeof x === 'string' && x !== '').join('/');
      lines.push(t('prune.protected.line', { kind: t(`prune.kind.${e.kind}`), name }));
    }
  }
  lines.push(t('prune.total', { size: size(plan.freedBytes + plan.compressEstimateBytes) }));
  return `${lines.join('\n')}\n`;
}

/**
 * What a prune run did: counts, the freed space, each failed entry, a note
 * when it was interrupted.
 * @param {{deleted: string[], compressed: string[], errors: Array<{path: string, detail: string}>, freedBytes: number}} result
 * @param {Function} rawT
 * @param {{ aborted?: boolean }} [opts]
 * @returns {string} text ending with a newline
 */
export function renderPruneResult(result, rawT, { aborted = false } = {}) {
  const t = safeT(rawT);
  const lines = [t('prune.result', {
    deleted: result.deleted.length, compressed: result.compressed.length, size: formatSize(result.freedBytes, rawT('prune.decimal')),
  })];
  for (const e of result.errors) lines.push(t('prune.result.error', { path: e.path, detail: e.detail }));
  if (aborted) lines.push(t('prune.result.aborted'));
  return `${lines.join('\n')}\n`;
}

import { checkBranch, checkHead, checkRangeOrder, resolveRange } from './range.js';
import { buildChanges } from './changes.js';
import { connectOrAbort, executePlan, splitServerPaths } from './execute.js';
import { computeReminders } from './reminders.js';
import { lastDeployedHead, readDeployLog } from './backup.js';

/** Diff of the server content against the base and target sides, for the drift prompt. */
function diffMaker(git) {
  return async (item) => {
    const server = item.server ? item.server.content : null;
    const side = async (load, labelB) => (load
      ? git.diffNoIndex(server, await load(), { labelA: 'server', labelB })
      : null);
    return {
      vsBefore: await side(item.loadBefore, 'base'),
      vsTarget: await side(item.loadTarget, 'target'),
    };
  };
}

/**
 * Head of the last deployment to the environment that this machine's log
 * knows, when this repo has that commit. Advisory: any failure means null.
 * @returns {Promise<string|null>}
 */
async function lastHeadFor({ git, dataDir, project, envName }) {
  try {
    const lastHead = lastDeployedHead(await readDeployLog({ dataDir, project }), envName);
    if (lastHead === null) return null;
    return (await git.resolveCommit(lastHead)) === lastHead ? lastHead : null;
  } catch {
    return null;
  }
}

/**
 * Commits between the last deployment this machine's log knows for the
 * environment and the start of this range: files changed only there would
 * never reach the server. Advisory (the log is local and other people deploy
 * too): any failure, an unknown commit or an overlapping range means "no gap".
 * @returns {Promise<{ lastHead: string, base: string, commits: number }|null>}
 */
async function findGap({ git, lastHead, base }) {
  try {
    if (lastHead === null || lastHead === base) return null;
    if (!(await git.isAncestor(lastHead, base))) return null;
    const commits = await git.countCommits(lastHead, base);
    return commits > 0 ? { lastHead, base, commits } : null;
  } catch {
    return null;
  }
}

// Commits shown with the check; more are counted, not listed.
const RANGE_COMMITS_SHOWN = 20;

/** The range's commits for the check (advisory: a failure shows none). */
async function rangeCommits(git, range) {
  try {
    return await git.rangeCommits(range.base, range.head, RANGE_COMMITS_SHOWN);
  } catch {
    return null;
  }
}

/**
 * Full deployment run: branch and range checks, server check, human decisions,
 * backup, apply, verify, manifest and log. Returns data only; never prints.
 *
 * @param {{ git: object, config: object, rangeArg?: string, ui: object,
 *   connect: (envConfig: object, ui: object) => Promise<object>, signal?: AbortSignal,
 *   dataDir: string, now: () => Date, user: string }} p
 * @returns {Promise<{ status: 'nothing'|'aborted'|'done'|'failed', reason?: string, range: object|null,
 *   outside: string[], excluded: string[], skipped: object[], items: object[], actions: object[],
 *   declined: object[], backupId?: string, apply?: object, verify?: object, reminders: object[] }>}
 */
export async function runDeploy({ git, config, rangeArg, ui, connect, signal, dataDir, now, user, applyConcurrency }) {
  const env = config.env;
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
  };

  await checkBranch({ git, branch: env.branch });
  await git.fetch('origin', env.branch);
  const lastHead = await lastHeadFor({ git, dataDir, project: config.project, envName: env.name });
  const range = await resolveRange({ git, rangeArg, branch: env.branch, ui, lastHead });
  if (range === null) return { ...result, status: 'aborted', reason: 'user' };
  result.range = range;
  await checkRangeOrder({ git, range });
  await checkHead({ git, branch: env.branch, head: range.head });

  const built = await buildChanges({
    git, base: range.base, head: range.head, localRoot: config.localRoot, exclude: config.exclude,
  });
  result.outside = built.outside;
  result.excluded = built.excluded;
  result.skipped = built.skipped;
  // Which commits the range holds, so a range typed one commit short is seen before anything is confirmed.
  const commits = await rangeCommits(git, range);
  if (built.changes.length === 0) {
    // Nothing to deploy, but say why (e.g. a wrong localRoot puts everything outside).
    if (result.outside.length + result.excluded.length + result.skipped.length > 0) {
      await ui.showCheck({
        range, ...(commits ? { commits } : {}), items: [], outside: result.outside, excluded: result.excluded, skipped: result.skipped,
      });
    }
    return result;
  }

  const gap = await findGap({ git, lastHead, base: range.base });
  if (gap) result.gap = gap;

  const algo = await git.objectFormat();
  // Ctrl+C before connecting: do not open a connection at all.
  if (signal?.aborted) return { ...result, status: 'aborted', reason: 'signal' };
  const transport = await connectOrAbort(connect, env, ui, signal);
  if (transport === null) return { ...result, status: 'aborted', reason: 'signal' };
  try {
    // Paths the server cannot name (FTP without UTF-8) are listed as skipped.
    const split = splitServerPaths(built.changes, transport, env.webroot);
    result.skipped = [...result.skipped, ...split.unsupported];
    const executed = await executePlan({
      changes: split.kept,
      transport,
      algo,
      ui,
      signal,
      makeDiff: diffMaker(git),
      dataDir,
      now,
      user,
      startedAt,
      kind: 'deploy',
      applyConcurrency,
      project: config.project,
      env,
      extra: { range },
      showCheckExtra: {
        range, ...(commits ? { commits } : {}), outside: result.outside, excluded: result.excluded, skipped: result.skipped,
        ...(gap ? { gap } : {}),
      },
    });
    Object.assign(result, executed);

    if (executed.apply) {
      try {
        result.reminders = await computeReminders({
          git, head: range.head, localRoot: config.localRoot, applied: executed.apply.applied,
        });
      } catch {
        // Reminders are advisory: they must never hide the result of a deploy.
        result.reminders = [];
      }
    }
    return result;
  } finally {
    try {
      await transport.close();
    } catch {
      // a failing close must not mask the run's result or error
    }
  }
}

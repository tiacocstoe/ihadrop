import { IhadropError } from '../errors.js';

/**
 * Parses a user-supplied range: `A..B` or a single commit `X` (meaning `X^..X`).
 * Endpoints starting with `-` are rejected so a value can never reach git as an option.
 * @param {string} arg
 * @returns {{ base: string, head: string }}
 */
export function parseRangeArg(arg) {
  const invalid = () => new IhadropError('range-invalid', { arg });
  if (typeof arg !== 'string' || arg.includes('...')) throw invalid();
  const parts = arg.split('..');
  if (parts.length > 2) throw invalid();
  for (const part of parts) {
    if (part === '' || part.startsWith('-')) throw invalid();
  }
  if (parts.length === 1) return { base: `${parts[0]}^`, head: parts[0] };
  return { base: parts[0], head: parts[1] };
}

// The full ref name: a local branch or tag called `origin/<branch>` can never be meant.
const originRef = (branch) => `refs/remotes/origin/${branch}`;

async function resolveRev(git, rev) {
  const oid = await git.resolveCommit(rev);
  if (oid === null) throw new IhadropError('commit-unknown', { rev });
  return oid;
}

// `typedBase`: the range was typed as A..B, which leaves A itself out; the
// check says so, since one commit short is an easy slip.
async function resolveParsed(git, arg) {
  const { base, head } = parseRangeArg(arg);
  const range = { base: await resolveRev(git, base), head: await resolveRev(git, head) };
  return arg.includes('..') ? { ...range, typedBase: true } : range;
}

/**
 * What the deploy log says about origin: `upToDate` when the last deployed
 * head is origin itself, a `suggestion` lastHead..origin when it is an
 * ancestor of origin and the local branch is at origin. Advisory: an unknown
 * commit or any git failure means neither.
 */
async function logHint(git, { lastHead, head, originHead }) {
  const none = { suggestion: null, upToDate: false };
  if (typeof lastHead !== 'string' || originHead === null) return none;
  try {
    if ((await git.resolveCommit(lastHead)) !== lastHead) return none;
    if (lastHead === originHead) return { suggestion: null, upToDate: true };
    // Only with the local branch at origin: behind or ahead, the user is told to
    // pull or push first, and a suggestion ending at origin would leave local commits out.
    if (head !== originHead) return none;
    if (!(await git.isAncestor(lastHead, originHead))) return none;
    const commits = await git.countCommits(lastHead, originHead);
    return { suggestion: { arg: `${lastHead}..${originHead}`, base: lastHead, head: originHead, commits }, upToDate: false };
  } catch {
    return none;
  }
}

/**
 * Determines the commit range to deploy. `lastHead`: head of the last
 * deployment to the environment from the local log (null when unknown).
 * @returns {Promise<{ base: string, head: string } | null>} null when the user aborted
 */
export async function resolveRange({ git, rangeArg, branch, ui, lastHead = null }) {
  if (rangeArg !== undefined && rangeArg !== null) return resolveParsed(git, rangeArg);

  const head = await resolveRev(git, 'HEAD');
  const parents = await git.parents(head);
  const isMerge = parents.length >= 2;
  const originHead = await git.resolveCommit(originRef(branch));
  const pushedMerge = isMerge && head === originHead;
  // The last merge is the default only while the log agrees (or knows nothing).
  if (pushedMerge && (lastHead === null || lastHead === parents[0])) return { base: parents[0], head };

  const reason = pushedMerge ? 'log-differs' : isMerge ? 'not-at-origin' : 'not-merge';
  const { suggestion, upToDate } = await logHint(git, { lastHead, head, originHead });
  // Local branch out of step with origin: tell the user to pull or to push.
  let sync;
  if (originHead !== null && head !== originHead) {
    if (await git.isAncestor(head, originHead)) sync = 'behind';
    else if (await git.isAncestor(originHead, head)) sync = 'ahead';
    else sync = 'diverged';
  }
  const answer = await ui.chooseRange({
    recent: await git.recentCommits(10), reason, branch, ...(sync ? { sync } : {}), lastHead, suggestion, upToDate,
  });
  if (answer === null || answer === undefined) return null;
  // The suggestion's base is already deployed: leaving it out is the point, not a slip.
  if (suggestion !== null && answer === suggestion.arg) return { base: suggestion.base, head: suggestion.head };
  return resolveParsed(git, answer);
}

/**
 * Requires `base` to be an ancestor of `head`: a reversed or unrelated range
 * would silently deploy an older state. Going back is done by committing a revert.
 */
export async function checkRangeOrder({ git, range }) {
  if (!(await git.isAncestor(range.base, range.head))) {
    throw new IhadropError('range-not-ancestor', { base: range.base, head: range.head });
  }
}

/** Requires being on the expected branch (not detached). */
export async function checkBranch({ git, branch }) {
  const current = await git.currentBranch();
  if (current === null) throw new IhadropError('detached-head');
  if (current !== branch) throw new IhadropError('wrong-branch', { current, expected: branch });
}

/** Requires the range head to be on the local branch and already pushed to origin. */
export async function checkHead({ git, branch, head }) {
  if (!(await git.isAncestor(head, 'HEAD'))) throw new IhadropError('head-not-on-branch');
  if (!(await git.isAncestor(head, originRef(branch)))) {
    throw new IhadropError('head-not-pushed', { branch });
  }
}

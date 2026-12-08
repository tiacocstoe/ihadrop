/**
 * Diff of the server content against one side for the drift prompt. A CR at
 * the end of a line is ignored, so a file saved with other line endings is
 * not shown as changed on every line; `eolAlso` says that the line endings
 * differ as well (the diff without that option would differ).
 *
 * @param {object} git createGit instance (diffNoIndex)
 * @param {Buffer|null} server
 * @param {(() => Promise<Buffer|null>)|null|undefined} load the other side
 * @param {string} labelB
 * @returns {Promise<{ text: string, eolAlso: boolean }|null>} null when the side cannot be loaded
 */
export async function sideDiff(git, server, load, labelB) {
  if (typeof load !== 'function') return null;
  const other = await load();
  const labels = { labelA: 'server', labelB };
  const text = await git.diffNoIndex(server, other, { ...labels, ignoreCrAtEol: true });
  // One side uses CRLF and the other not, or the option hid a difference
  // (mixed line endings, a CR only on some unchanged lines).
  // A missing side (new or deleted file) has no line endings to compare.
  if (server === null || other === null) return { text, eolAlso: false };
  const crlf = (buf) => buf.includes('\r\n');
  const eolAlso = crlf(server) !== crlf(other) || (await git.diffNoIndex(server, other, labels)) !== text;
  return { text, eolAlso };
}

/** `{ vsBefore, vsTarget, eolAlso }` from two sideDiff results (see ui.resolveDrift). */
export function driftDiffResult(before, target) {
  return {
    vsBefore: before?.text ?? null,
    vsTarget: target?.text ?? null,
    eolAlso: before?.eolAlso === true || target?.eolAlso === true,
  };
}

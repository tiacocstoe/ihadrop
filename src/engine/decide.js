const aborted = (reason) => ({ status: 'aborted', reason, actions: [], skipped: [] });

/**
 * Collects the human decisions that gate every change: drift items one by one,
 * then deletions as a group, then the confirm word. Nothing is returned as an
 * action unless it passed through here. Every UI answer is validated; anything
 * unexpected is treated as the safe choice (abort / do not delete / reject).
 *
 * @returns {Promise<{status: 'confirmed'|'aborted'|'nothing', reason?: 'user'|'word-mismatch'|'signal', actions: object[], skipped: object[]}>}
 */
export async function decide({ items, ui, confirmWord, signal, makeDiff, target, unrestorable = 0 }) {
  const actions = [];
  const skipped = [];
  let skippedDrift = 0;

  // Phase 1: plain categories; drift items are resolved in item order below.
  // `slots` keeps the original order of actions regardless of drift answers.
  const slots = [];
  for (const item of items) {
    if (item.category === 'upload' || item.category === 'new') {
      slots.push({ item, op: 'write', decision: 'auto' });
    } else if (item.category === 'delete') {
      slots.push({ item, op: 'delete', decision: 'auto' });
    } else if (item.category === 'drift' && item.drift?.reason === 'content' && item.drift.eolOnly === true) {
      // Only line endings differ from the base or the target (text files):
      // taken to the target without a question, backed up and logged like
      // any overwrite, counted in the plan. The confirm word still gates it.
      slots.push({ item, op: item.target === null ? 'delete' : 'write', decision: 'eol-only' });
    } else if (item.category === 'drift') {
      slots.push({ item, drift: true });
    }
    // 'uploaded' / 'deleted': nothing to do, not asked about, not "skipped".
  }

  for (const slot of slots) {
    if (!slot.drift) continue;
    if (signal?.aborted) return aborted('signal');
    const { item } = slot;
    const options = item.drift.reason === 'not-a-file'
      ? ['diff', 'skip', 'abort']
      : ['diff', 'overwrite', 'skip', 'abort'];
    const answer = await ui.resolveDrift(item, { options, diff: () => makeDiff(item) });
    if (signal?.aborted) return aborted('signal');

    const valid = options.includes(answer) && ['overwrite', 'skip', 'abort'].includes(answer);
    if (!valid || answer === 'abort') return aborted('user');
    if (answer === 'skip') {
      skipped.push(item);
      skippedDrift += 1;
      slot.drop = true;
    } else {
      slot.op = item.target === null ? 'delete' : 'write';
      slot.decision = 'overwrite';
    }
  }

  for (const slot of slots) {
    if (slot.drop) continue;
    actions.push({ item: slot.item, op: slot.op, decision: slot.decision });
  }

  let declinedDeletes = 0;
  const deleteActions = actions.filter((a) => a.op === 'delete');
  let finalActions = actions;
  if (deleteActions.length > 0) {
    if (signal?.aborted) return aborted('signal');
    const confirmed = await ui.confirmDeletes(deleteActions.map((a) => a.item.path));
    if (signal?.aborted) return aborted('signal');
    if (confirmed !== true) {
      declinedDeletes = deleteActions.length;
      for (const a of deleteActions) skipped.push(a.item);
      finalActions = actions.filter((a) => a.op !== 'delete');
    }
  }

  if (finalActions.length === 0) {
    if (signal?.aborted) return aborted('signal');
    return { status: 'nothing', actions: [], skipped };
  }

  if (signal?.aborted) return aborted('signal');
  const eolCount = finalActions.filter((a) => a.decision === 'eol-only').length;
  const plan = {
    write: finalActions.filter((a) => a.op === 'write').length,
    delete: finalActions.filter((a) => a.op === 'delete').length,
    skip: skippedDrift + declinedDeletes,
    // files taken to the target without a question because only line endings differed
    ...(eolCount > 0 ? { eol: eolCount } : {}),
    // a rollback that cannot restore everything says so at the confirm word
    ...(unrestorable > 0 ? { unrestorable } : {}),
  };
  const word = await ui.askConfirmWord({ plan, word: confirmWord, ...(target ? { target } : {}) });
  if (signal?.aborted) return aborted('signal');
  if (typeof word !== 'string') return aborted('user');
  if (word.trim() !== confirmWord) return aborted('word-mismatch');

  return { status: 'confirmed', actions: finalActions, skipped };
}

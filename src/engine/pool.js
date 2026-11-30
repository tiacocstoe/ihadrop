/**
 * Runs `fn(item, index)` over `items` with at most `limit` calls in flight.
 * Calls start in index order and results keep the order of `items`.
 *
 * Nothing new is started after the first failure or once `shouldStop()`
 * returns true; the calls already running are always awaited before this
 * returns or throws, so nothing is left running behind the caller's back.
 * After a failure the first error is thrown; after a stop the results of
 * items never started are undefined.
 *
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} fn
 * @param {{ shouldStop?: () => boolean }} [options]
 * @returns {Promise<Array<R|undefined>>}
 */
export async function mapLimit(items, limit, fn, { shouldStop = () => false } = {}) {
  const results = new Array(items.length);
  let next = 0;
  let failed = false;
  let firstError;
  const worker = async () => {
    while (!failed && next < items.length && !shouldStop()) {
      const index = next;
      next += 1;
      try {
        results[index] = await fn(items[index], index);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
        }
      }
    }
  };
  const count = Math.max(1, Math.min(Number.isInteger(limit) ? limit : 1, items.length));
  await Promise.all(Array.from({ length: count }, worker));
  if (failed) throw firstError;
  return results;
}

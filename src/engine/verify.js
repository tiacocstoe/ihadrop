import { gitBlobId } from '../hash.js';
import { readConcurrencyOf } from './check.js';
import { mapLimit } from './pool.js';

// lstat: what is at the path itself counts, a symlink is never followed.
async function verifyOne({ item, op }, transport, algo) {
  const st = await transport.lstat(item.remotePath);
  if (op === 'delete') return st === null ? null : 'still-exists';
  if (st === null || st.type !== 'file') return 'content-mismatch';
  const buf = await transport.read(item.remotePath);
  return buf !== null && gitBlobId(buf, algo) === item.target ? null : 'content-mismatch';
}

/**
 * Re-reads the server after apply: written files must hash to the target,
 * deleted paths must be gone. Transport errors become `verify-read-failed`.
 *
 * `onProgress` (must not throw) gets `{ type: 'verify-start', total }` once,
 * `{ type: 'verify', done, total }` after every file and `{ type: 'verify-end' }`;
 * nothing when `applied` is empty.
 *
 * Once `signal` is aborted no further file is checked (the reads under way
 * are awaited). If files were left out, `ok` is false, `results` has only the
 * checked ones and `interrupted` says how many that was.
 *
 * @returns {Promise<{ok: boolean, results: {path: string, ok: boolean, code?: 'content-mismatch'|'still-exists'|'verify-read-failed'}[],
 *   interrupted?: {checked: number, total: number}}>}
 */
export async function verify({ applied, transport, algo, signal, onProgress }) {
  const total = applied.length;
  let done = 0;
  if (total > 0) onProgress?.({ type: 'verify-start', total });
  const all = await mapLimit(applied, readConcurrencyOf(transport), async (entry) => {
    const path = entry.item.path;
    let code;
    try {
      code = await verifyOne(entry, transport, algo);
    } catch {
      code = 'verify-read-failed';
    }
    done += 1;
    onProgress?.({ type: 'verify', done, total });
    return code === null ? { path, ok: true } : { path, ok: false, code };
  }, { shouldStop: () => signal?.aborted === true });
  if (total > 0) onProgress?.({ type: 'verify-end' });
  const results = all.filter((r) => r !== undefined);
  const interrupted = results.length < total;
  return {
    ok: !interrupted && results.every((r) => r.ok),
    results,
    ...(interrupted ? { interrupted: { checked: results.length, total } } : {}),
  };
}

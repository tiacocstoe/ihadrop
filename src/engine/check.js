import { classify } from './classify.js';
import { IhadropError } from '../errors.js';
import { gitBlobId } from '../hash.js';
import { remotePathFor } from '../paths.js';
import { mapLimit } from './pool.js';

// The check and the verification only read, so running them in parallel
// changes their speed, not their result. A transport that can take more reads
// at a time than this says so in `readConcurrency`.
const READ_CONCURRENCY = 8;

/** Files read from the server at a time. */
export const readConcurrencyOf = (transport) => transport.readConcurrency ?? READ_CONCURRENCY;

export function normalizeEol(buf) {
  return Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
}

// git's own text heuristic: a NUL byte in the first 8000 bytes means binary.
const TEXT_PROBE = 8000;
export function isText(buf) {
  return !buf.subarray(0, TEXT_PROBE).includes(0);
}

/**
 * Which side the server content equals once CRLF is turned into LF on both
 * sides (as the audit compares): 'target' first (the server already has the
 * target's lines), then 'before'; null when neither, or when the server or
 * that side is not text. Only sides that can be loaded (non-null loader) take
 * part; a rollback change has `before` set but no `loadBefore`, so it is not compared.
 * @returns {Promise<'target'|'before'|null>}
 */
async function eolOnlySide(change, content, algo) {
  if (!isText(content)) return null;
  const normalized = gitBlobId(normalizeEol(content), algo);
  for (const [side, oid, load] of [['target', change.target, change.loadTarget], ['before', change.before, change.loadBefore]]) {
    if (oid === null || typeof load !== 'function') continue;
    const blob = await load();
    if (blob !== null && isText(blob) && gitBlobId(normalizeEol(blob), algo) === normalized) return side;
  }
  return null;
}

/**
 * Reads the server state of every change and classifies it (several
 * files at a time, see readConcurrencyOf; the result keeps the order of `changes`).
 * `server.content` is null for an item classified 'uploaded'.
 * Transport errors other than "not found" propagate: an error must never be
 * mistaken for a missing file.
 *
 * @returns {Promise<object[]>} Items (see Shared Types)
 */
export async function check({ changes, transport, webroot, algo, signal, onProgress }) {
  return mapLimit(changes, readConcurrencyOf(transport), async (change) => {
    if (signal?.aborted) throw new IhadropError('aborted');
    const remotePath = remotePathFor(webroot, change.path);
    // lstat: a symlink is 'other' (not-a-file drift), never followed.
    const st = await transport.lstat(remotePath);

    let server = null;
    let notAFile = false;
    if (st !== null) {
      if (st.type !== 'file') {
        notAFile = true;
      } else {
        const content = await transport.read(remotePath);
        if (content !== null) server = { oid: gitBlobId(content, algo), content, mode: st.mode };
      }
    }

    const item = { ...change, remotePath, server };
    if (notAFile) {
      item.category = 'drift';
      item.drift = { reason: 'not-a-file', eolOnly: false };
    } else {
      item.category = classify({ before: change.before, target: change.target, server: server?.oid ?? null });
      if (item.category === 'drift') {
        if (server === null) {
          item.drift = { reason: 'missing', eolOnly: false };
        } else {
          const side = await eolOnlySide(change, server.content, algo);
          // eolSide: the side the file is taken back to without a question (see decide)
          item.drift = side === null ? { reason: 'content', eolOnly: false } : { reason: 'content', eolOnly: true, eolSide: side };
        }
      }
    }
    // Nothing will be done to a file that is already in its target state:
    // its content is not needed again (no backup, no diff), so it is not kept.
    if (server !== null && item.category === 'uploaded') server.content = null;
    onProgress?.({ type: 'check', path: change.path });
    return item;
  });
}

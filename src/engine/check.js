import { classify } from './classify.js';
import { IhadropError } from '../errors.js';
import { gitBlobId } from '../hash.js';
import { remotePathFor } from '../paths.js';
import { mapLimit } from './pool.js';

// Read-only requests are pipelined over the one SFTP channel. The check only
// reads, so running it in parallel changes its speed, not its result.
export const CHECK_CONCURRENCY = 8;

function normalizeEol(buf) {
  return Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
}

/**
 * True when the server content equals the before or target side once CRLF is
 * turned into LF. Only sides that can be loaded (non-null loader) take part;
 * a rollback change has `before` set but no `loadBefore`, so it is not compared.
 */
function isEolOnly(change, content, algo) {
  const normalized = gitBlobId(normalizeEol(content), algo);
  const beforeComparable = change.before !== null && change.loadBefore !== null && change.loadBefore !== undefined;
  const targetComparable = change.target !== null && change.loadTarget !== null && change.loadTarget !== undefined;
  return (beforeComparable && normalized === change.before) || (targetComparable && normalized === change.target);
}

/**
 * Reads the server state of every change and classifies it (up to
 * `concurrency` files at a time; the result keeps the order of `changes`).
 * `server.content` is null for an item classified 'uploaded'.
 * Transport errors other than "not found" propagate: an error must never be
 * mistaken for a missing file.
 *
 * @returns {Promise<object[]>} Items (see Shared Types)
 */
export async function check({ changes, transport, webroot, algo, signal, onProgress, concurrency = CHECK_CONCURRENCY }) {
  return mapLimit(changes, concurrency, async (change) => {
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
        item.drift = server === null
          ? { reason: 'missing', eolOnly: false }
          : { reason: 'content', eolOnly: isEolOnly(change, server.content, algo) };
      }
    }
    // Nothing will be done to a file that is already in its target state:
    // its content is not needed again (no backup, no diff), so it is not kept.
    if (server !== null && item.category === 'uploaded') server.content = null;
    onProgress?.({ type: 'check', path: change.path });
    return item;
  });
}

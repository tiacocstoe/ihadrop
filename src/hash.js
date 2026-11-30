import { createHash } from 'node:crypto';

/**
 * Git blob object id for the given bytes, computed in JS without git.
 * Matches `git hash-object` for the repository's object format.
 *
 * @param {Buffer} buf
 * @param {'sha1'|'sha256'} algo
 * @returns {string} hex object id
 */
export function gitBlobId(buf, algo) {
  return createHash(algo)
    .update(`blob ${buf.length}\0`)
    .update(buf)
    .digest('hex');
}

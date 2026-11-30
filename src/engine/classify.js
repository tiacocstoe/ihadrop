/**
 * Classifies a file by comparing the server's blob id with the expected
 * "before" and "target" ids. Used for deploy and rollback alike.
 *
 * @param {{ before: string|null, target: string|null, server: string|null }} ids
 * @returns {'upload'|'new'|'delete'|'uploaded'|'deleted'|'drift'}
 */
export function classify({ before, target, server }) {
  if (server === target) return target === null ? 'deleted' : 'uploaded';
  if (server === before) {
    if (target === null) return 'delete';
    return before === null ? 'new' : 'upload';
  }
  return 'drift';
}

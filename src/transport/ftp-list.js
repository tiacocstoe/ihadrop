import ftp from 'basic-ftp';

const { FileType } = ftp;

/**
 * Turns a basic-ftp FileInfo (from MLSD/MLST or LIST) into the Transport
 * stat shape. A symlink is 'other' (FTP cannot tell stat from lstat
 * reliably, and the engine never deploys onto a link). The mode is null
 * when the server does not report permissions.
 * @param {import('basic-ftp').FileInfo} info
 * @returns {{ type: 'file'|'dir'|'other', mode: number|null, size: number }}
 */
export function statFromInfo(info) {
  let type = 'other';
  if (info.type === FileType.File) type = 'file';
  else if (info.type === FileType.Directory) type = 'dir';
  const perm = info.permissions;
  const mode = perm && [perm.user, perm.group, perm.world].every(Number.isInteger)
    ? (perm.user << 6) | (perm.group << 3) | perm.world
    : null;
  return { type, mode, size: Number.isFinite(info.size) ? info.size : 0 };
}

/**
 * The entry called `name` in a directory listing, or null. `.` and `..`
 * never match. Some LIST formats leave `name -> target` in a symlink's name.
 * @param {import('basic-ftp').FileInfo[]} list
 * @param {string} name
 */
export function findEntry(list, name) {
  if (name === '.' || name === '..') return null;
  for (const info of list) {
    let entryName = info.name;
    if (info.type === FileType.SymbolicLink && entryName.includes(' -> ')) {
      entryName = entryName.slice(0, entryName.indexOf(' -> '));
    }
    if (entryName === name) return info;
  }
  return null;
}

/** True when every character is printable ASCII (0x20-0x7e). */
export function isAsciiPath(p) {
  return /^[\x20-\x7e]*$/.test(p);
}

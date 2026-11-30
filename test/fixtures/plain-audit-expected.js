// Output of the audit script before the scan modes (commit 38b6f93) on the
// tree below, recorded so that the plain audit output can be checked
// byte-for-byte without git history. Records are joined with NUL bytes.

/** Files of the tree; `link` is a symlink to `nowhere`, `locked.txt` and `lockeddir` get mode 000. */
export const PLAIN_TREE = {
  'a.txt': 'x\n',
  'crlf.php': '<?php\r\necho 1;\r\n',
  'img/p/1.jpg': 'jpeg',
  'img/x.php': '<?php echo 1;\n',
  'var/cache/c.txt': 'c',
  'logs/app.log': 'log',
  '.git/HEAD': 'ref',
  'mod/m/.git/config': 'x',
  'locked.txt': 'secret',
  'lockeddir/f.txt': 'f',
};

/** Paths whose records exist only when the test does not run as root. */
export const PLAIN_LOCKED = ['locked.txt', 'lockeddir'];

export const PLAIN_EXPECTED = [
  {
    args: [],
    records: [
      ['F', 'a.txt', '587be6b4c3f93f93c489c0111bba5596147a26cb', '587be6b4c3f93f93c489c0111bba5596147a26cb', '2'],
      ['F', 'crlf.php', 'a13c0d0ae9b4e65a41eca7879a8185f7b2857b6c', '20f148847444dbe02f080141215cbf164195cdbd', '16'],
      ['F', 'img/p/1.jpg', '967210971534032c94d70499cd0de9d68418d347', '967210971534032c94d70499cd0de9d68418d347', '4'],
      ['F', 'img/x.php', 'c8ab8e0e325892f86ed0e23aa8b86432a6717656', 'c8ab8e0e325892f86ed0e23aa8b86432a6717656', '14'],
      ['L', 'link'],
      ['E', 'locked.txt', 'cannot read file'],
      ['E', 'lockeddir', 'cannot read directory'],
      ['F', 'logs/app.log', 'fbf828d63ac1b89f21069ac3a3b55a28924071c0', 'fbf828d63ac1b89f21069ac3a3b55a28924071c0', '3'],
      ['F', 'var/cache/c.txt', '3410062ba67c5ed59b854387a8bc0ec012479368', '3410062ba67c5ed59b854387a8bc0ec012479368', '1'],
    ],
  },
  {
    args: ['--algo=sha256', '--skip=var/cache', '--skip-name=*.log'],
    records: [
      ['F', 'a.txt', '14f5162e2fe3d240d0d37aaab0f90e4af9a7cfa79639f3bab005b5bfb4174d9f', '14f5162e2fe3d240d0d37aaab0f90e4af9a7cfa79639f3bab005b5bfb4174d9f', '2'],
      ['F', 'crlf.php', '38fd79bb40f74510d34bad0ba1e70496dfc7c97c893049691f7d4dd1a0c01947', '1ba3f72ee70d63dcce430be8257dd393cc407471ddf8a85e690cab8d53c20fad', '16'],
      ['F', 'img/p/1.jpg', 'efbb7284d6b1f8e1e360337525af0fe67ec24b958335be088e79dcece3dd20f4', 'efbb7284d6b1f8e1e360337525af0fe67ec24b958335be088e79dcece3dd20f4', '4'],
      ['F', 'img/x.php', '4f2cf6a00237aa2d4e7b9ee694655f88067ba723fd2aea062b56fcf94c8ac6eb', '4f2cf6a00237aa2d4e7b9ee694655f88067ba723fd2aea062b56fcf94c8ac6eb', '14'],
      ['L', 'link'],
      ['E', 'locked.txt', 'cannot read file'],
      ['E', 'lockeddir', 'cannot read directory'],
    ],
  },
];

/** The expected stdout bytes, without the locked entries when running as root. */
export function plainExpectedBytes(records, withLocked) {
  const kept = records.filter((r) => withLocked || !PLAIN_LOCKED.includes(r[1]));
  return Buffer.from([...kept.flat(), 'END', String(kept.length)].join('\0') + '\0');
}

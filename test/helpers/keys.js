import ssh2 from 'ssh2';

/**
 * ssh2.utils.generateKeyPairSync with a check: now and then (about one
 * ed25519 key in 128) ssh2 writes a key that drops a leading zero byte
 * (a 31-byte public key) and that it cannot parse back itself, which made
 * tests with keys fail at random. Such a pair is generated again.
 * @param {string} type
 * @param {object} [opts] passed to generateKeyPairSync (passphrase, cipher, bits)
 * @returns {{ private: string, public: string }}
 */
export function generateKeyPair(type, opts) {
  for (let i = 0; i < 20; i += 1) {
    const pair = ssh2.utils.generateKeyPairSync(type, opts);
    const priv = ssh2.utils.parseKey(pair.private, opts?.passphrase);
    const pub = ssh2.utils.parseKey(pair.public);
    if (!(priv instanceof Error) && !(pub instanceof Error) && priv.getPublicSSH().equals(pub.getPublicSSH())) return pair;
  }
  throw new Error(`no valid ${type} key pair after 20 tries`);
}

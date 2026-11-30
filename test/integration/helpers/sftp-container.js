import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fingerprint } from '../../../src/transport/known-hosts.js';
import { generateKeyPair } from '../../helpers/keys.js';

const execFileAsync = promisify(execFile);
const NAME = 'ihadrop-test-sftp';
// Safety: the test server is only ever this local container.
const HOST = '127.0.0.1';
const PORT = 2222;
export const PASSPHRASE = 'test-passphrase';
// A second user that logs in with a password only (no keys mounted).
export const PASSWORD_USER = 'pwuser';
export const PASSWORD = 'test-password';

const docker = (args) => execFileAsync('docker', args, { encoding: 'utf8' });

async function removeStale() {
  try {
    await docker(['rm', '-f', NAME]);
  } catch {
    // no such container
  }
}

/** Resolves when the port answers with an SSH banner. */
function sshBanner() {
  return new Promise((resolve) => {
    const sock = net.connect(PORT, HOST);
    let data = '';
    const done = (ok) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(1000, () => done(false));
    sock.on('data', (chunk) => {
      data += chunk.toString('latin1');
      if (data.startsWith('SSH-')) done(true);
    });
    sock.on('error', () => done(false));
    sock.on('close', () => done(data.startsWith('SSH-')));
  });
}

async function waitReady(deadlineMs = 30000) {
  const end = Date.now() + deadlineMs;
  while (Date.now() < end) {
    if (await sshBanner()) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`SFTP container did not become ready on ${HOST}:${PORT}`);
}

/**
 * Starts atmoz/sftp on 127.0.0.1:2222 with a fresh ed25519 test key (plus an
 * encrypted second key, passphrase PASSPHRASE). Webroot is /www inside the
 * chroot, /home/test/www in the container.
 */
export async function startSftp() {
  const keyDir = await mkdtemp(path.join(tmpdir(), 'ihadrop-sftp-keys-'));
  const plain = generateKeyPair('ed25519');
  const enc = generateKeyPair('ed25519', { passphrase: PASSPHRASE, cipher: 'aes256-ctr' });
  const privateKeyPath = path.join(keyDir, 'id');
  const pubPath = path.join(keyDir, 'id.pub');
  const encryptedKeyPath = path.join(keyDir, 'enc');
  const encPubPath = path.join(keyDir, 'enc.pub');
  await writeFile(privateKeyPath, plain.private, { mode: 0o600 });
  // trailing newline: the image concatenates key files into authorized_keys
  await writeFile(pubPath, `${plain.public}\n`, { mode: 0o644 });
  await writeFile(encryptedKeyPath, enc.private, { mode: 0o600 });
  await writeFile(encPubPath, `${enc.public}\n`, { mode: 0o644 });

  await removeStale();
  await docker([
    'run', '-d', '--rm', '--name', NAME,
    '-p', `${HOST}:${PORT}:22`,
    '-v', `${pubPath}:/home/test/.ssh/keys/id.pub:ro`,
    '-v', `${encPubPath}:/home/test/.ssh/keys/enc.pub:ro`,
    'atmoz/sftp', 'test::1001::www', `${PASSWORD_USER}:${PASSWORD}:1002::www`,
  ]);

  const exec = (args) => execFileSync('docker', ['exec', NAME, ...args], { encoding: 'utf8' });
  try {
    await waitReady();
    const pub = exec(['cat', '/etc/ssh/ssh_host_ed25519_key.pub']).trim().split(/\s+/);
    const rsaPub = exec(['cat', '/etc/ssh/ssh_host_rsa_key.pub']).trim().split(/\s+/);
    return {
      rsaHostKeyB64: rsaPub[1],
      host: HOST,
      port: PORT,
      username: 'test',
      privateKeyPath,
      encryptedKeyPath,
      webroot: '/www',
      hostKeyB64: pub[1],
      hostKeyFingerprint: fingerprint(Buffer.from(pub[1], 'base64')),
      exec,
      async stop() {
        await removeStale();
        await rm(keyDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    await removeStale();
    await rm(keyDir, { recursive: true, force: true });
    throw err;
  }
}

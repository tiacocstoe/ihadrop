import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fingerprint } from '../../../src/transport/known-hosts.js';
import { generateKeyPair } from '../../helpers/keys.js';

const execFileAsync = promisify(execFile);
const NAME = 'ihadrop-test-sshphp';
const IMAGE = 'ihadrop-test-sshphp';
// Safety: the test server is only ever this local container.
const HOST = '127.0.0.1';
const PORT = 2223;
const DOCKERFILE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../docker/audit');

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
  throw new Error(`ssh+php container did not become ready on ${HOST}:${PORT}`);
}

let built = false;

/** Builds the image once per process (docker's layer cache makes later runs fast). */
async function buildImage() {
  if (built) return;
  await docker(['build', '-q', '-t', IMAGE, DOCKERFILE_DIR]);
  built = true;
}

/**
 * Starts the ssh+php image on 127.0.0.1:2223 with a fresh ed25519 test key.
 * Login user `test` (shell /bin/sh), webroot /home/test/www, PHP at /usr/local/bin/php.
 */
export async function startSshPhp() {
  await buildImage();
  const keyDir = await mkdtemp(path.join(tmpdir(), 'ihadrop-sshphp-keys-'));
  const pair = generateKeyPair('ed25519');
  const privateKeyPath = path.join(keyDir, 'id');
  const pubPath = path.join(keyDir, 'id.pub');
  await writeFile(privateKeyPath, pair.private, { mode: 0o600 });
  await writeFile(pubPath, `${pair.public}\n`, { mode: 0o644 });

  await removeStale();
  await docker([
    'run', '-d', '--rm', '--name', NAME,
    '-p', `${HOST}:${PORT}:22`,
    '-v', `${pubPath}:/etc/ssh/test_authorized_keys:ro`,
    IMAGE,
  ]);

  const exec = (args) => execFileSync('docker', ['exec', NAME, ...args], { encoding: 'utf8' });
  try {
    await waitReady();
    const pub = exec(['cat', '/etc/ssh/ssh_host_ed25519_key.pub']).trim().split(/\s+/);
    return {
      host: HOST,
      port: PORT,
      username: 'test',
      privateKeyPath,
      webroot: '/home/test/www',
      php: '/usr/local/bin/php',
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

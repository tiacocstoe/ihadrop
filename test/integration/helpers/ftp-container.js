import { execFile, execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const NAME = 'ihadrop-test-ftp';
const IMAGE = 'ihadrop-test-ftp';
// Safety: the test server is only ever this local container.
const HOST = '127.0.0.1';
const PORT = 2121;
const PASV = '21100-21110';
const DOCKERFILE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../docker/ftp');

const docker = (args) => execFileAsync('docker', args, { encoding: 'utf8' });

async function removeStale() {
  try {
    await docker(['rm', '-f', NAME]);
  } catch {
    // no such container
  }
}

/** Resolves when the port answers with an FTP 220 greeting. */
function greeting() {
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
      if (data.startsWith('220')) done(true);
    });
    sock.on('error', () => done(false));
    sock.on('close', () => done(data.startsWith('220')));
  });
}

async function waitReady(deadlineMs = 30000) {
  const end = Date.now() + deadlineMs;
  while (Date.now() < end) {
    if (await greeting()) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`ftp container did not become ready on ${HOST}:${PORT}`);
}

let built = false;

async function buildImage() {
  if (built) return;
  await docker(['build', '-q', '-t', IMAGE, DOCKERFILE_DIR]);
  built = true;
}

/** Fingerprint as ihadrop shows it: `SHA256:<base64 without padding>`. */
function certFingerprint(pem) {
  const hex = new X509Certificate(pem).fingerprint256.replaceAll(':', '');
  return `SHA256:${Buffer.from(hex, 'hex').toString('base64').replace(/=+$/, '')}`;
}

/**
 * Starts vsftpd on 127.0.0.1:2121 (passive ports 21100-21110) with a new
 * self-signed certificate. User `test` / `testpass`; FTP webroot `/www`
 * (`/home/test/www` in the container). `maxPerIp` limits connections per
 * address (0 = none).
 */
export async function startFtp({ maxPerIp = 0 } = {}) {
  await buildImage();
  await removeStale();
  await docker([
    'run', '-d', '--rm', '--name', NAME,
    '-e', `MAX_PER_IP=${maxPerIp}`,
    '-p', `${HOST}:${PORT}:21`,
    '-p', `${HOST}:${PASV}:${PASV}`,
    IMAGE,
  ]);
  const exec = (args) => execFileSync('docker', ['exec', NAME, ...args], { encoding: 'utf8' });
  try {
    await waitReady();
    const pem = exec(['cat', '/etc/vsftpd/cert.pem']);
    return {
      host: HOST,
      port: PORT,
      username: 'test',
      password: 'testpass',
      webroot: '/www',
      containerRoot: '/home/test',
      certFingerprint: certFingerprint(pem),
      exec,
      async stop() {
        await removeStale();
      },
    };
  } catch (err) {
    await removeStale();
    throw err;
  }
}

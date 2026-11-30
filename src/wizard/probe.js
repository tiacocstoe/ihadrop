import path from 'node:path';
import { IhadropError } from '../errors.js';

const HOST_KEY_CODES = new Set([
  'host-key-rejected',
  'host-key-changed',
  'host-key-type-unknown',
  'cert-rejected',
  'cert-changed',
]);

function failure(err, signal, envConfig) {
  const error = err instanceof IhadropError
    ? err
    : new IhadropError('connect-failed', { host: envConfig.host, port: envConfig.port, detail: err?.message ?? String(err) });
  let kind = 'connect';
  if (signal?.aborted || error.code === 'aborted') kind = 'aborted';
  else if (HOST_KEY_CODES.has(error.code)) kind = 'host-key';
  return { ok: false, kind, error };
}

/**
 * Checks the connection and the webroot without changing anything on the
 * server: only `stat` is called. The transport is always closed.
 * @param {{ connect: Function, envConfig: object, ui?: object, signal?: AbortSignal }} args
 * @returns {Promise<{ ok: true, webroot: 'ok'|'missing'|'not-dir', indexPhp: boolean }
 *   | { ok: false, kind: 'host-key'|'connect'|'aborted', error: IhadropError }>}
 */
export async function probeConnection({ connect, envConfig, ui, signal }) {
  let transport;
  try {
    transport = await connect(envConfig, ui, { signal });
  } catch (err) {
    return failure(err, signal, envConfig);
  }
  try {
    const root = await transport.stat(envConfig.webroot);
    if (!root) return { ok: true, webroot: 'missing', indexPhp: false };
    if (root.type !== 'dir') return { ok: true, webroot: 'not-dir', indexPhp: false };
    const index = await transport.stat(path.posix.join(envConfig.webroot, 'index.php'));
    return { ok: true, webroot: 'ok', indexPhp: index?.type === 'file' };
  } catch (err) {
    return failure(err, signal, envConfig);
  } finally {
    try {
      await transport.close();
    } catch {
      // a failed close does not change the probe result
    }
  }
}

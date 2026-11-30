import path from 'node:path';
import { configDir } from '../dirs.js';
import { connectFtp } from './ftp-pool.js';
import { connectSftp } from './sftp.js';

/**
 * Connect factory for the engine: `(envConfig, ui, { signal }) => Promise<Transport>`.
 * Picks the transport by `envConfig.protocol` (sftp, ftps, ftp).
 * An aborted `signal` ends a pending connection attempt with the error `aborted`.
 * @param {{ homeDir: string, env: object, platform: string,
 *   connectors?: { sftp?: Function, ftp?: Function } }} ctx `connectors` only for tests
 */
export function createConnect({ homeDir, env, platform, connectors = {} }) {
  const sftp = connectors.sftp ?? connectSftp;
  const ftp = connectors.ftp ?? connectFtp;
  const knownHostsPath = path.join(homeDir, '.ssh', 'known_hosts');
  const certsPath = path.join(configDir({ homeDir, env, platform }), 'known_certs');
  return (envConfig, ui, { signal } = {}) => {
    if (envConfig.protocol === 'ftp' || envConfig.protocol === 'ftps') {
      return ftp({
        host: envConfig.host,
        port: envConfig.port,
        protocol: envConfig.protocol,
        username: envConfig.username,
        password: envConfig.password,
        passwordFile: envConfig.passwordFile,
        passwordCommand: envConfig.passwordCommand,
        connections: envConfig.connections,
        certsPath,
        ui,
        signal,
      });
    }
    return sftp({
      host: envConfig.host,
      port: envConfig.port,
      username: envConfig.username,
      privateKey: envConfig.privateKey,
      passwordCommand: envConfig.passwordCommand,
      knownHostsPath,
      ui,
      env,
      platform,
      signal,
    });
  };
}

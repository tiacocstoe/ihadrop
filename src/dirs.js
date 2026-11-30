import path from 'node:path';

/**
 * Per-user configuration directory.
 * Linux/macOS: $XDG_CONFIG_HOME/ihadrop or ~/.config/ihadrop; Windows: %APPDATA%\ihadrop.
 * @param {{ homeDir: string, env: object, platform: string }} ctx
 * @returns {string}
 */
export function configDir({ homeDir, env, platform }) {
  if (platform === 'win32') {
    const base = env.APPDATA || path.win32.join(homeDir, 'AppData', 'Roaming');
    return path.win32.join(base, 'ihadrop');
  }
  const base = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  return path.join(base, 'ihadrop');
}

/**
 * Per-user data directory (backups).
 * Linux/macOS: $XDG_DATA_HOME/ihadrop or ~/.local/share/ihadrop; Windows: %LOCALAPPDATA%\ihadrop.
 * @param {{ homeDir: string, env: object, platform: string }} ctx
 * @returns {string}
 */
export function dataDir({ homeDir, env, platform }) {
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.win32.join(homeDir, 'AppData', 'Local');
    return path.win32.join(base, 'ihadrop');
  }
  const base = env.XDG_DATA_HOME || path.join(homeDir, '.local', 'share');
  return path.join(base, 'ihadrop');
}

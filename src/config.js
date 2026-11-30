import fs from 'node:fs/promises';
import path from 'node:path';
import { IhadropError, isEnoent } from './errors.js';
import { configDir } from './dirs.js';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export { NAME_RE as ENV_NAME_RE };
const SECRET_KEYS = new Set(['username', 'user', 'password', 'passwordCommand', 'privateKey', 'passphrase']);
const PROTOCOLS = ['sftp', 'ftp', 'ftps'];

function invalid(path, detail) {
  return new IhadropError('config-invalid', { path, detail });
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function findSecretKey(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findSecretKey(item);
      if (found) return found;
    }
    return null;
  }
  if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (SECRET_KEYS.has(key)) return key;
      const found = findSecretKey(child);
      if (found) return found;
    }
  }
  return null;
}

const PROJECT_KEYS = ['project', 'localRoot', 'exclude', 'auditExclude', 'environments'];
const PROJECT_ENV_KEYS = ['host', 'port', 'protocol', 'webroot', 'branch', 'confirmWord', 'url', 'php', 'connections'];
const DEFAULT_PORT = { sftp: 22, ftp: 21, ftps: 21 };
// FTP does one operation per connection; the pool opens this many by default.
const DEFAULT_FTP_CONNECTIONS = 3;
const MAX_FTP_CONNECTIONS = 10;
// command names: `ihadrop rollback`, `ihadrop log`, `ihadrop audit`, `ihadrop init`, `ihadrop env`,
// `ihadrop prune`, `ihadrop config`, `ihadrop scan`
export const RESERVED_ENV_NAMES = new Set(['rollback', 'log', 'audit', 'init', 'env', 'prune', 'config', 'scan', 'fetch']);
const PRIVATE_KEYS = ['language', 'environments', 'logs'];
const PRIVATE_ENV_KEYS = ['username', 'host', 'port', 'privateKey', 'password', 'passwordCommand', 'allowNonInteractive'];

// A misspelled key (e.g. "excludes", "privatekey") must not be ignored
// silently: the setting it was meant to be would not apply.
function checkKeys(obj, allowed, p, where) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw invalid(p, `unknown key "${where}${key}" (allowed: ${allowed.join(', ')})`);
    }
  }
}

function checkPort(port, p, where) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw invalid(p, `${where}.port must be an integer 1-65535`);
  }
}

/**
 * Pure validation of the shared project file content. Fills defaults.
 * @param {unknown} obj parsed .ihadrop.json
 * @param {{ path: string }} ctx
 * @returns {{ project: string, localRoot: string, exclude: string[], auditExclude: string[],
 *   environments: Record<string, object> }}
 */
export function validateProjectConfig(obj, { path: p }) {
  if (!isObject(obj)) throw invalid(p, 'top level must be an object');
  const secret = findSecretKey(obj);
  if (secret) throw new IhadropError('secret-in-project', { key: secret });
  checkKeys(obj, PROJECT_KEYS, p, '');

  if (typeof obj.project !== 'string' || !NAME_RE.test(obj.project)) {
    throw invalid(p, 'project must match ' + NAME_RE);
  }
  const localRoot = obj.localRoot === undefined ? '.' : obj.localRoot;
  if (typeof localRoot !== 'string' || localRoot === '') {
    throw invalid(p, 'localRoot must be a non-empty string');
  }
  if (localRoot.startsWith('/') || localRoot.split('/').includes('..')) {
    throw invalid(p, 'localRoot must be a relative path inside the repository');
  }
  if (localRoot.includes('\\')) {
    throw invalid(p, 'localRoot must use / as the separator');
  }
  const exclude = obj.exclude === undefined ? [] : obj.exclude;
  if (!Array.isArray(exclude) || !exclude.every((e) => typeof e === 'string')) {
    throw invalid(p, 'exclude must be an array of strings');
  }
  const auditExclude = obj.auditExclude === undefined ? [] : obj.auditExclude;
  if (!Array.isArray(auditExclude) || !auditExclude.every((e) => typeof e === 'string')) {
    throw invalid(p, 'auditExclude must be an array of strings');
  }
  if (!isObject(obj.environments) || Object.keys(obj.environments).length === 0) {
    throw invalid(p, 'environments must be a non-empty object');
  }

  const environments = {};
  for (const [name, raw] of Object.entries(obj.environments)) {
    if (!NAME_RE.test(name)) throw invalid(p, `environment name "${name}" is not allowed`);
    if (RESERVED_ENV_NAMES.has(name)) throw new IhadropError('env-name-reserved', { path: p, name });
    if (!isObject(raw)) throw invalid(p, `environments.${name} must be an object`);
    if ('allowNonInteractive' in raw) {
      throw invalid(p, `environments.${name}.allowNonInteractive is allowed only in the private config`);
    }
    checkKeys(raw, PROJECT_ENV_KEYS, p, `environments.${name}.`);
    for (const key of ['host', 'webroot', 'branch']) {
      if (raw[key] === undefined || raw[key] === '') {
        throw new IhadropError('env-field-missing', { path: p, env: name, field: key });
      }
      if (typeof raw[key] !== 'string') throw invalid(p, `environments.${name}.${key} must be a string`);
    }
    if (!path.posix.isAbsolute(raw.webroot)) {
      throw invalid(p, `environments.${name}.webroot must be an absolute posix path`);
    }
    if (path.posix.normalize(raw.webroot) === '/') {
      throw invalid(p, `environments.${name}.webroot cannot be the server root /`);
    }
    const protocol = raw.protocol === undefined ? 'sftp' : raw.protocol;
    if (!PROTOCOLS.includes(protocol)) {
      throw invalid(p, `environments.${name}.protocol must be one of ${PROTOCOLS.join('|')}`);
    }
    const port = raw.port === undefined ? DEFAULT_PORT[protocol] : raw.port;
    checkPort(port, p, `environments.${name}`);
    let connections;
    if (protocol === 'sftp') {
      if (raw.connections !== undefined) {
        throw invalid(p, `environments.${name}.connections is only for ftp and ftps`);
      }
    } else {
      connections = raw.connections === undefined ? DEFAULT_FTP_CONNECTIONS : raw.connections;
      if (!Number.isInteger(connections) || connections < 1 || connections > MAX_FTP_CONNECTIONS) {
        throw invalid(p, `environments.${name}.connections must be an integer 1-${MAX_FTP_CONNECTIONS}`);
      }
    }
    const confirmWord = raw.confirmWord === undefined ? name : raw.confirmWord;
    if (typeof confirmWord !== 'string' || confirmWord === '') {
      throw invalid(p, `environments.${name}.confirmWord must be a non-empty string`);
    }
    // The typed answer is trimmed, so such a word could never be matched.
    if (confirmWord.trim() !== confirmWord) {
      throw invalid(p, `environments.${name}.confirmWord must not start or end with whitespace`);
    }
    if (raw.url !== undefined && typeof raw.url !== 'string') {
      throw invalid(p, `environments.${name}.url must be a string`);
    }
    // PHP interpreter for `ihadrop audit` (absent: `php` from the server's PATH)
    if (raw.php !== undefined && (typeof raw.php !== 'string' || raw.php === '')) {
      throw invalid(p, `environments.${name}.php must be a non-empty string`);
    }
    environments[name] = {
      host: raw.host,
      port,
      protocol,
      webroot: raw.webroot,
      branch: raw.branch,
      confirmWord,
      url: raw.url,
      php: raw.php,
      connections,
    };
  }
  return { project: obj.project, localRoot, exclude, auditExclude, environments };
}

function expandHome(p, homeDir) {
  if (p === '~') return homeDir;
  if (p.startsWith('~/')) return path.join(homeDir, p.slice(2));
  return p;
}

/**
 * Pure validation of the private (per-user) file content.
 * @param {unknown} obj parsed private config
 * @param {{ path: string, project: ReturnType<typeof validateProjectConfig>, homeDir?: string }} ctx
 * @returns {{ language: string|undefined, logs: boolean|undefined, environments: Record<string, object> }}
 */
export function validatePrivateConfig(obj, { path: p, project, homeDir = '' }) {
  if (!isObject(obj)) throw invalid(p, 'top level must be an object');
  checkKeys(obj, PRIVATE_KEYS, p, '');
  if (obj.language !== undefined && typeof obj.language !== 'string') {
    throw invalid(p, 'language must be a string');
  }
  if (obj.logs !== undefined && typeof obj.logs !== 'boolean') {
    throw invalid(p, 'logs must be a boolean');
  }
  if (obj.environments !== undefined && !isObject(obj.environments)) {
    throw invalid(p, 'environments must be an object');
  }
  const environments = {};
  for (const [name, raw] of Object.entries(obj.environments ?? {})) {
    // hasOwn: prototype keys such as "constructor" are never environments
    const known = Object.hasOwn(project.environments, name) ? project.environments[name] : null;
    if (!known) continue; // not part of this project, ignore
    if (!isObject(raw)) throw invalid(p, `environments.${name} must be an object`);
    checkKeys(raw, PRIVATE_ENV_KEYS, p, `environments.${name}.`);
    if (raw.username === undefined || raw.username === '') {
      throw new IhadropError('private-field-missing', { env: name, field: 'username', path: p });
    }
    if (typeof raw.username !== 'string') throw invalid(p, `environments.${name}.username must be a string`);
    if (raw.host !== undefined && (typeof raw.host !== 'string' || raw.host === '')) {
      throw invalid(p, `environments.${name}.host must be a non-empty string`);
    }
    if (raw.port !== undefined) checkPort(raw.port, p, `environments.${name}`);
    for (const key of ['privateKey', 'password']) {
      if (raw[key] !== undefined && (typeof raw[key] !== 'string' || raw[key] === '')) {
        throw invalid(p, `environments.${name}.${key} must be a non-empty string`);
      }
    }
    const privateKey = raw.privateKey === undefined ? undefined : expandHome(raw.privateKey, homeDir);
    // A relative path would depend on the directory ihadrop is started from.
    if (privateKey !== undefined && !path.posix.isAbsolute(privateKey) && !path.win32.isAbsolute(privateKey)) {
      throw invalid(p, `environments.${name}.privateKey must be an absolute path or start with ~/`);
    }
    let passwordCommand;
    if (raw.passwordCommand !== undefined) {
      const cmd = raw.passwordCommand;
      if (!Array.isArray(cmd) || cmd.length === 0 || !cmd.every((a) => typeof a === 'string' && a !== '')) {
        throw invalid(p, `environments.${name}.passwordCommand must be a non-empty array of non-empty strings`);
      }
      if (raw.password !== undefined) {
        throw invalid(p, `environments.${name}: password and passwordCommand cannot be used together`);
      }
      // only the program path: the arguments are passed as written
      passwordCommand = [expandHome(cmd[0], homeDir), ...cmd.slice(1)];
    }
    if (raw.password !== undefined && known.protocol === 'sftp') {
      throw new IhadropError('password-not-allowed', { env: name });
    }
    if (privateKey !== undefined && known.protocol !== 'sftp') {
      throw invalid(p, `environments.${name}.privateKey is not used by ${known.protocol} (use password)`);
    }
    if (raw.allowNonInteractive !== undefined && typeof raw.allowNonInteractive !== 'boolean') {
      throw invalid(p, `environments.${name}.allowNonInteractive must be a boolean`);
    }
    environments[name] = {
      username: raw.username,
      host: raw.host,
      port: raw.port,
      privateKey,
      password: raw.password,
      passwordCommand,
      allowNonInteractive: raw.allowNonInteractive === true,
    };
  }
  return { language: obj.language, logs: obj.logs, environments };
}

/**
 * Rejects a private config readable by group/others (skipped on Windows).
 * @param {number} mode fs mode bits
 * @param {string} platform
 * @param {string} file
 */
export function assertPrivatePermissions(mode, platform, file) {
  if (platform !== 'win32' && (mode & 0o077) !== 0) {
    throw new IhadropError('private-config-permissions', { path: file });
  }
}

async function readJson(file, missingError) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (isEnoent(err)) throw missingError;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw invalid(file, err.message);
  }
}

/**
 * Reads and validates `.ihadrop.json` from the repo root.
 * @param {string} repoRoot
 */
export async function loadProjectConfig(repoRoot) {
  const file = path.join(repoRoot, '.ihadrop.json');
  const obj = await readJson(file, new IhadropError('config-missing', { path: file }));
  return validateProjectConfig(obj, { path: file });
}

/**
 * The interface language from the private config, for the commands that do
 * not load an environment (`ihadrop log`, the backup list). Best effort:
 * a missing, unreadable, too open or invalid file gives undefined (the
 * language then comes from the environment variables); the commands that
 * load an environment still validate the file fully.
 * @param {{ project: string, homeDir: string, env: object, platform: string }} ctx
 * @returns {Promise<string|undefined>}
 */
export async function loadLanguage({ project, homeDir, env, platform }) {
  const file = path.join(configDir({ homeDir, env, platform }), `${project}.json`);
  try {
    assertPrivatePermissions((await fs.stat(file)).mode, platform, file);
    const obj = JSON.parse(await fs.readFile(file, 'utf8'));
    return isObject(obj) && typeof obj.language === 'string' ? obj.language : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Loads project + private configuration for one environment.
 * @param {{ repoRoot: string, envName: string, homeDir: string, env: object, platform: string }} ctx
 */
export async function loadConfig({ repoRoot, envName, homeDir, env, platform }) {
  const project = await loadProjectConfig(repoRoot);
  const projectEnv = Object.hasOwn(project.environments, envName) ? project.environments[envName] : null;
  if (!projectEnv) {
    throw new IhadropError('env-unknown', {
      name: envName,
      known: Object.keys(project.environments).join(', '),
    });
  }
  const privatePath = path.join(configDir({ homeDir, env, platform }), `${project.project}.json`);
  let st;
  try {
    st = await fs.stat(privatePath);
  } catch (err) {
    if (isEnoent(err)) throw new IhadropError('private-config-missing', { path: privatePath, env: envName });
    throw err;
  }
  assertPrivatePermissions(st.mode, platform, privatePath);
  const raw = await readJson(privatePath, new IhadropError('private-config-missing', { path: privatePath, env: envName }));
  const priv = validatePrivateConfig(raw, { path: privatePath, project, homeDir });
  const privEnv = Object.hasOwn(priv.environments, envName) ? priv.environments[envName] : null;
  if (!privEnv) throw new IhadropError('private-env-missing', { env: envName, path: privatePath });

  return {
    project: project.project,
    localRoot: project.localRoot,
    exclude: project.exclude,
    auditExclude: project.auditExclude,
    language: priv.language,
    privatePath,
    env: {
      name: envName,
      host: privEnv.host ?? projectEnv.host,
      port: privEnv.port ?? projectEnv.port,
      protocol: projectEnv.protocol,
      webroot: projectEnv.webroot,
      branch: projectEnv.branch,
      confirmWord: projectEnv.confirmWord,
      url: projectEnv.url,
      php: projectEnv.php,
      connections: projectEnv.connections,
      username: privEnv.username,
      privateKey: privEnv.privateKey,
      password: privEnv.password,
      // where a stored password came from, for a refused login
      passwordFile: privEnv.password === undefined ? undefined : privatePath,
      passwordCommand: privEnv.passwordCommand,
      allowNonInteractive: privEnv.allowNonInteractive,
    },
  };
}

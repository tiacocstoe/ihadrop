import fs from 'node:fs/promises';
import path from 'node:path';
import { IhadropError, isEnoent } from './errors.js';
import { assertPrivatePermissions } from './config.js';
import { configDir } from './dirs.js';
import { DIR_MODE, FILE_MODE } from './engine/backup.js';
import { writeAtomic } from './wizard/files.js';

// Global (all projects) settings live next to the private project files. The
// name cannot clash with a project: project names must start with a letter or
// digit.
export const GLOBAL_FILE = '_global.json';
const GLOBAL_KEYS = ['logs'];

function invalid(file, detail) {
  return new IhadropError('config-invalid', { path: file, detail });
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** @returns {Promise<object|null>} parsed object, null when the file does not exist */
async function readSettingsFile(file, platform) {
  let st;
  try {
    st = await fs.stat(file);
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
  assertPrivatePermissions(st.mode, platform, file);
  let obj;
  try {
    obj = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (isEnoent(err)) return null;
    throw invalid(file, err.message);
  }
  if (!isObject(obj)) throw invalid(file, 'top level must be an object');
  return obj;
}

function checkLogs(obj, file) {
  if (obj.logs !== undefined && typeof obj.logs !== 'boolean') throw invalid(file, 'logs must be a boolean');
}

/**
 * The global settings file. Missing file gives {}.
 * @param {{ homeDir: string, env: object, platform: string }} ctx
 * @returns {Promise<{ logs?: boolean }>}
 */
export async function readGlobalSettings({ homeDir, env, platform }) {
  const file = path.join(configDir({ homeDir, env, platform }), GLOBAL_FILE);
  const obj = await readSettingsFile(file, platform);
  if (obj === null) return {};
  for (const key of Object.keys(obj)) {
    if (!GLOBAL_KEYS.includes(key)) {
      throw invalid(file, `unknown key "${key}" (allowed: ${GLOBAL_KEYS.join(', ')})`);
    }
  }
  checkLogs(obj, file);
  return obj.logs === undefined ? {} : { logs: obj.logs };
}

/**
 * Whether run logs are written: `logs` of the private project file, else of
 * the global file, else true. A missing private file is fine.
 * @param {{ project: string, homeDir: string, env: object, platform: string }} ctx
 * @returns {Promise<boolean>}
 */
export async function logsEnabled(ctx) {
  return (await logsSetting(ctx)).enabled;
}

/**
 * Like logsEnabled, plus where the value comes from: the private project
 * file, the global file or the default.
 * @returns {Promise<{ enabled: boolean, source: 'project'|'global'|'default' }>}
 */
export async function logsSetting({ project, homeDir, env, platform }) {
  const file = path.join(configDir({ homeDir, env, platform }), `${project}.json`);
  const priv = await readSettingsFile(file, platform);
  if (priv !== null) {
    checkLogs(priv, file);
    if (priv.logs !== undefined) return { enabled: priv.logs, source: 'project' };
  }
  const global = await readGlobalSettings({ homeDir, env, platform });
  if (global.logs !== undefined) return { enabled: global.logs, source: 'global' };
  return { enabled: true, source: 'default' };
}

/**
 * Sets the logs switch for one project (the private file must exist) or for
 * all projects (the global file is created when missing).
 * @param {{ value: boolean, scope: 'project'|'all', project?: string, homeDir: string, env: object, platform: string }} ctx
 * @returns {Promise<{ file: string, replaced: boolean }>} `replaced`: the global file was invalid and was replaced
 */
export async function setLogs({ value, scope, project, homeDir, env, platform }) {
  const dir = configDir({ homeDir, env, platform });
  let file;
  let obj;
  let replaced = false;
  if (scope === 'project') {
    file = path.join(dir, `${project}.json`);
    obj = await readSettingsFile(file, platform);
    if (obj === null) throw new IhadropError('settings-private-missing', { path: file });
  } else {
    file = path.join(dir, GLOBAL_FILE);
    // The global file holds nothing but `logs`: when it is unreadable or
    // invalid (bad JSON, unknown key, wrong type, open permissions) it is
    // replaced instead of blocking the repair.
    try {
      obj = await readGlobalSettings({ homeDir, env, platform });
    } catch (err) {
      if (!(err instanceof IhadropError)) throw err;
      obj = {};
      replaced = true;
    }
  }
  // an existing key keeps its place, a new one goes last
  const next = { ...obj, logs: value };
  await fs.mkdir(dir, { recursive: true, mode: DIR_MODE });
  await writeAtomic(fs, file, JSON.stringify(next, null, 2) + '\n', FILE_MODE, platform);
  return { file, replaced };
}

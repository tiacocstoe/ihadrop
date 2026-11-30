import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { IhadropError, isEnoent } from '../errors.js';
import {
  ENV_NAME_RE, assertPrivatePermissions, validatePrivateConfig, validateProjectConfig,
} from '../config.js';
import { configDir } from '../dirs.js';
import { DIR_MODE, FILE_MODE, syncDir, writeSynced } from '../engine/backup.js';

const PROJECT_FILE_NAME = '.ihadrop.json';
const PROJECT_FILE_MODE = 0o644;
// Key order of an environment in the files, as in the documentation.
const PROJECT_ENV_ORDER = ['host', 'port', 'protocol', 'webroot', 'branch', 'confirmWord', 'url', 'php', 'connections'];
const PRIVATE_ENV_ORDER = ['username', 'host', 'port', 'privateKey', 'password', 'passwordCommand', 'allowNonInteractive'];
const DEFAULT_PORT = { sftp: 22, ftp: 21, ftps: 21 };

function invalid(file, detail) {
  return new IhadropError('config-invalid', { path: file, detail });
}

/** @returns {Promise<{ text: string|null, obj: unknown }>} text null when the file does not exist */
async function readJsonIfExists(file) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (isEnoent(err)) return { text: null, obj: null };
    throw err;
  }
  try {
    return { text, obj: JSON.parse(text) };
  } catch (err) {
    throw invalid(file, err.message);
  }
}

/**
 * Reads what exists of the two config files of the project.
 * `projectName` is for init (no project file yet); with a project file its
 * `project` is used. An existing private file is checked for permissions and
 * JSON syntax, and fully validated when the project file exists.
 * The texts as read (null: no file) let the caller check right before writing
 * that nothing changed meanwhile.
 * @returns {Promise<{ projectFile: string, projectRaw: object|null, projectText: string|null,
 *   privatePath: string|null, privateRaw: object|null, privateText: string|null }>}
 */
export async function readWizardState({ toplevel, homeDir, env, platform, projectName }) {
  const projectFile = path.join(toplevel, PROJECT_FILE_NAME);
  const { text: projectText, obj: projectRaw } = await readJsonIfExists(projectFile);
  let project = null;
  if (projectRaw !== null) project = validateProjectConfig(projectRaw, { path: projectFile });
  const base = { projectFile, projectRaw, projectText };

  const name = project ? project.project : projectName;
  if (name === undefined) return { ...base, privatePath: null, privateRaw: null, privateText: null };
  if (typeof name !== 'string' || !ENV_NAME_RE.test(name)) {
    throw invalid(projectFile, 'project must match ' + ENV_NAME_RE);
  }
  const privatePath = path.join(configDir({ homeDir, env, platform }), `${name}.json`);
  let st;
  try {
    st = await fs.stat(privatePath);
  } catch (err) {
    if (isEnoent(err)) return { ...base, privatePath, privateRaw: null, privateText: null };
    throw err;
  }
  assertPrivatePermissions(st.mode, platform, privatePath);
  const { text: privateText, obj: privateRaw } = await readJsonIfExists(privatePath);
  if (project !== null) validatePrivateConfig(privateRaw, { path: privatePath, project, homeDir });
  return { ...base, privatePath, privateRaw, privateText };
}

/** Copies `src` with its keys in `order` (undefined values dropped), unknown keys last. */
function ordered(src, order) {
  const out = {};
  for (const key of order) if (src[key] !== undefined) out[key] = src[key];
  for (const key of Object.keys(src)) if (!(key in out) && src[key] !== undefined) out[key] = src[key];
  return out;
}

function dropUndefined(src) {
  return Object.fromEntries(Object.entries(src).filter(([, v]) => v !== undefined));
}

/**
 * The two file contents after adding one environment. Existing content keeps
 * its keys and their order; the new environment goes last. Both results are
 * validated. `homeDir` only serves the check of a `~/` private key path.
 * @returns {{ projectObj: object, privateObj: object }}
 */
export function buildConfig({
  projectRaw, privateRaw, project, envName, envProject, envPrivate, homeDir = '/',
}) {
  const projectEnv = ordered(envProject, PROJECT_ENV_ORDER);
  if (projectEnv.protocol === 'sftp') delete projectEnv.protocol;
  if (projectEnv.port === DEFAULT_PORT[envProject.protocol ?? 'sftp']) delete projectEnv.port;

  const projectObj = projectRaw
    ? { ...projectRaw, environments: { ...projectRaw.environments, [envName]: projectEnv } }
    : { ...dropUndefined(project), environments: { [envName]: projectEnv } };
  const privateObj = {
    ...(privateRaw ?? {}),
    environments: { ...(privateRaw?.environments ?? {}), [envName]: ordered(envPrivate, PRIVATE_ENV_ORDER) },
  };

  const validated = validateProjectConfig(projectObj, { path: PROJECT_FILE_NAME });
  validatePrivateConfig(privateObj, { path: `${validated.project}.json`, project: validated, homeDir });
  return { projectObj, privateObj };
}

// `onRenamed` runs right after the rename: from then on the file is in place,
// even if syncing its directory fails.
export async function writeAtomic(fsi, file, data, mode, platform, onRenamed = () => {}) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${crypto.randomBytes(4).toString('hex')}`);
  try {
    await writeSynced(fsi, tmp, data, 'wx');
    await fsi.chmod(tmp, mode);
    await fsi.rename(tmp, file);
  } catch (err) {
    await fsi.rm(tmp, { force: true });
    throw err;
  }
  onRenamed();
  await syncDir(fsi, dir, platform);
}

async function existingMode(fsi, file) {
  try {
    return (await fsi.stat(file)).mode & 0o777;
  } catch (err) {
    if (isEnoent(err)) return PROJECT_FILE_MODE;
    throw err;
  }
}

/**
 * Whether git already ignores or tracks the project file. `git` must run in
 * the directory of `projectFile` (the repository root).
 * @returns {Promise<'ignored'|'tracked'|null>}
 */
export async function gitExcludeStatus({ git, projectFile }) {
  const name = path.basename(projectFile);
  // git.run does not expose the exit code, so the answer is read from stdout
  // (the path is printed when ignored / tracked, nothing otherwise).
  if ((await git.run(['check-ignore', '--', name], { okCodes: [0, 1] })).trim() !== '') return 'ignored';
  const tracked = (await git.run(['ls-files', '--error-unmatch', '--', name], { okCodes: [0, 1] })).trim();
  return tracked !== '' ? 'tracked' : null;
}

/** Adds `/.ihadrop.json` to .git/info/exclude unless git already ignores or tracks it. */
async function ensureGitExclude({ git, projectFile, fsi, platform }) {
  const name = path.basename(projectFile);
  const status = await gitExcludeStatus({ git, projectFile });
  if (status !== null) return status;

  const rel = (await git.run(['rev-parse', '--git-path', 'info/exclude'])).trim();
  const file = path.resolve(path.dirname(projectFile), rel);
  let text = '';
  try {
    text = await fsi.readFile(file, 'utf8');
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  const prefix = text === '' || text.endsWith('\n') ? '' : '\n';
  await fsi.mkdir(path.dirname(file), { recursive: true });
  await writeAtomic(fsi, file, `${text}${prefix}/${name}\n`, await existingMode(fsi, file), platform);
  return 'added';
}

/**
 * Writes the private file, then the project file (each tmp + rename in its
 * own directory), then keeps the project file out of git when it is not
 * versioned. `fsImpl` and `platform` exist for tests.
 * A failure to update .git/info/exclude does not undo the written files: it is
 * returned as `gitExclude: 'failed'` with `gitExcludeDetail`.
 * @returns {Promise<{ gitExclude: 'added'|'ignored'|'tracked'|'failed', gitExcludeDetail?: string }>}
 */
export async function writeConfig({
  git, projectFile, privatePath, projectObj, privateObj, platform = process.platform, fsImpl = fs,
}) {
  const fsi = fsImpl;
  const written = [];
  let current = privatePath;
  try {
    await fsi.mkdir(path.dirname(privatePath), { recursive: true, mode: DIR_MODE });
    await writeAtomic(fsi, privatePath, JSON.stringify(privateObj, null, 2) + '\n', FILE_MODE, platform, () => written.push(privatePath));
    current = projectFile;
    await writeAtomic(
      fsi, projectFile, JSON.stringify(projectObj, null, 2) + '\n', await existingMode(fsi, projectFile), platform,
      () => written.push(projectFile),
    );
  } catch (err) {
    const detail = err?.message ?? String(err);
    // Renamed into place, only the directory sync failed: the file is there.
    if (written.includes(current)) throw new IhadropError('wizard-sync-failed', { written, file: current, detail });
    throw new IhadropError('wizard-write-failed', { written, failed: current, detail });
  }
  try {
    return { gitExclude: await ensureGitExclude({ git, projectFile, fsi, platform }) };
  } catch (err) {
    return { gitExclude: 'failed', gitExcludeDetail: err?.message ?? String(err) };
  }
}

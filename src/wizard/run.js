import fs from 'node:fs/promises';
import path from 'node:path';
import { IhadropError, isEnoent } from '../errors.js';
import { ENV_NAME_RE, RESERVED_ENV_NAMES, validatePrivateConfig, validateProjectConfig } from '../config.js';
import { configDir } from '../dirs.js';
import { createGit } from '../git.js';
import { buildConfig, gitExcludeStatus, readWizardState, writeConfig } from './files.js';
import { probeConnection } from './probe.js';
import {
  detectPrestaShop, envDefaults, prestashopAuditExclude, suggestBranch, suggestEnvName, suggestExclude,
  suggestPrivateKey, suggestProjectName,
} from './suggest.js';

const PROJECT_FILE_NAME = '.ihadrop.json';
const PROTOCOLS = ['sftp', 'ftps', 'ftp'];
const DEFAULT_PORT = { sftp: 22, ftp: 21, ftps: 21 };
const YES_NO = ['yes', 'no'];
// Last key candidates when the suggested ones do not exist on this machine.
const DEFAULT_KEYS = ['~/.ssh/id_ed25519', '~/.ssh/id_rsa'];

// Thrown inside the flow when the user aborts (null answer, "abort", "no"
// to saving, interrupt); runWizard turns it into { status: 'aborted' }.
class Aborted extends Error {}

const fieldError = (code, params = {}) => ({ error: { code, params } });
const ok = (value) => ({ value });

async function findToplevel(git) {
  try {
    return await git.toplevel();
  } catch (err) {
    if (err instanceof IhadropError && err.code === 'git-failed') throw new IhadropError('not-a-repo', {});
    throw err;
  }
}

// The answer that means "none" for the optional fields (privateKey, exclude, auditExclude, url).
const NONE = '-';

/** The text of a file, or null when it does not exist. */
async function readText(file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

async function exists(file) {
  try {
    await fs.stat(file);
    return true;
  } catch (err) {
    if (isEnoent(err)) return false;
    throw err;
  }
}

function parseName(field) {
  return (v) => {
    if (v === '') return fieldError('wizard-field-required', { field });
    if (!ENV_NAME_RE.test(v)) return fieldError('wizard-name-invalid', { name: v });
    return ok(v);
  };
}

function parseRequired(field) {
  return (v) => (v === '' ? fieldError('wizard-field-required', { field }) : ok(v));
}

// '' with a list suggestion arrives as the array itself; typed text replaces it; '-' is the empty list.
function parseList(v) {
  if (Array.isArray(v)) return ok(v);
  if (v === NONE) return ok([]);
  return ok(v.split(',').map((s) => s.trim()).filter((s) => s !== ''));
}

const parseOptional = (v) => ok(v === '' || v === NONE ? undefined : v);

function parseLocalRoot(v) {
  if (v === '') return fieldError('wizard-field-required', { field: 'localRoot' });
  if (v.startsWith('/') || v.includes('\\') || v.split('/').includes('..')) {
    return fieldError('wizard-localroot-invalid', { localRoot: v });
  }
  return ok(v);
}

function parseProtocol(v) {
  const p = v.toLowerCase();
  return PROTOCOLS.includes(p) ? ok(p) : fieldError('wizard-protocol-invalid', { protocol: v });
}

function parsePort(v) {
  const n = /^\d+$/.test(v) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) return fieldError('wizard-port-invalid', { port: v });
  return ok(n);
}

function parseWebroot(v) {
  if (v === '') return fieldError('wizard-field-required', { field: 'webroot' });
  if (!path.posix.isAbsolute(v)) return fieldError('wizard-webroot-relative', { webroot: v });
  if (path.posix.normalize(v) === '/') return fieldError('wizard-webroot-root', { webroot: v });
  return ok(v);
}

function expandHome(p, homeDir) {
  if (p === '~') return homeDir;
  if (p.startsWith('~/')) return path.join(homeDir, p.slice(2));
  return p;
}

function parsePrivateKey(homeDir) {
  return async (v) => {
    if (v === '' || v === NONE) return ok(undefined); // ssh agent or a password typed at deploy time
    const full = expandHome(v, homeDir);
    if (!path.posix.isAbsolute(full) && !path.win32.isAbsolute(full)) {
      return fieldError('wizard-key-not-absolute', { path: v });
    }
    try {
      if ((await fs.stat(full)).isFile()) return ok(v);
    } catch {
      // reported below
    }
    return fieldError('wizard-key-missing', { path: v });
  };
}

/** The private object as shown in the summary: every password replaced by `***`. */
function maskPasswords(privateObj) {
  const environments = {};
  for (const [name, entry] of Object.entries(privateObj.environments ?? {})) {
    environments[name] = entry !== null && typeof entry === 'object' && entry.password !== undefined
      ? { ...entry, password: '***' }
      : entry;
  }
  return { ...privateObj, environments };
}

/**
 * The interactive configuration wizard (`ihadrop init`, `ihadrop env add`).
 * Asks through `ui`, prints nothing itself, writes only after the user agreed
 * to save. Precondition failures throw IhadropError.
 * @param {{ kind: 'init'|'env-add', envName?: string, git?: object, cwd: string, homeDir: string,
 *   env: object, platform: string, ui: object, connect: Function, signal?: AbortSignal }} args
 * @returns {Promise<{ status: 'saved'|'aborted', projectFile?: string, privatePath?: string,
 *   envName?: string, protocol?: 'sftp'|'ftps'|'ftp', gitExclude?: 'added'|'ignored'|'tracked'|'failed',
 *   gitExcludeDetail?: string }>}
 */
export async function runWizard({
  kind, envName: envNameArg, git, cwd, homeDir, env, platform, ui, connect, signal,
}) {
  const toplevel = await findToplevel(git ?? createGit(cwd));
  // Every git question below concerns the repository root, whatever the cwd.
  const rootGit = createGit(toplevel);
  const projectFile = path.join(toplevel, PROJECT_FILE_NAME);

  let state = null;
  // What the files held when read; checked again right before writing.
  let projectText = null;
  if (kind === 'init') {
    if (await exists(projectFile)) throw new IhadropError('wizard-config-exists', { path: projectFile });
  } else {
    state = await readWizardState({ toplevel, homeDir, env, platform });
    projectText = state.projectText;
    if (state.projectRaw === null) throw new IhadropError('config-missing', { path: projectFile });
  }

  const checkSignal = () => {
    if (signal?.aborted) throw new Aborted();
  };

  /** Asks one field until `parse` accepts it; '' takes the suggestion. */
  async function ask({ field, suggestion, hidden = false, keepsPrevious = false, error, parse }) {
    let err = error;
    for (;;) {
      checkSignal();
      const arg = { field };
      if (suggestion !== undefined && suggestion !== null) arg.suggestion = suggestion;
      if (hidden) arg.hidden = true;
      if (keepsPrevious) arg.keepsPrevious = true;
      if (err) arg.error = err;
      const answer = await ui.askField(arg);
      if (answer === null || answer === undefined) throw new Aborted();
      const text = hidden ? answer : answer.trim();
      const res = await parse(text === '' && arg.suggestion !== undefined ? arg.suggestion : text);
      if (!res.error) return res.value;
      err = res.error;
    }
  }

  async function choose(question, options, params) {
    checkSignal();
    const arg = { question, options };
    if (params) arg.params = params;
    const answer = await ui.askChoice(arg);
    if (!options.includes(answer)) throw new Aborted();
    return answer;
  }

  try {
    const remotes = (await rootGit.run(['remote'])).split('\n').map((r) => r.trim());
    if (!remotes.includes('origin')) ui.notice({ code: 'wizard-no-origin', params: {} });

    const projectRaw = state?.projectRaw ?? null;
    let privateRaw = state?.privateRaw ?? null;
    let privatePath = state?.privatePath ?? null;
    // Taken in the same read as privateRaw: a change during the questions is caught before writing.
    let privateText = state?.privateText ?? null;
    let projectBase = null;

    if (kind === 'init') {
      let suggestion = suggestProjectName(toplevel);
      let error;
      let name;
      for (;;) {
        name = await ask({ field: 'project', suggestion, error, parse: parseName('project') });
        const st = await readWizardState({ toplevel, homeDir, env, platform, projectName: name });
        privatePath = st.privatePath;
        privateRaw = st.privateRaw;
        privateText = st.privateText;
        if (privateRaw === null) break;
        // No project environments yet: this checks the structure of the file only.
        validatePrivateConfig(privateRaw, { path: privatePath, project: { environments: {} }, homeDir });
        const envs = Object.keys(privateRaw.environments ?? {}).join(', ');
        if ((await choose('adopt-private', YES_NO, { name, envs })) === 'yes') break;
        suggestion = undefined;
        error = { code: 'wizard-project-taken', params: { name } };
      }
      const localRoot = await ask({ field: 'localRoot', suggestion: '.', parse: parseLocalRoot });
      const exclude = await ask({
        field: 'exclude', suggestion: await suggestExclude({ git: rootGit, toplevel }), parse: parseList,
      });
      let auditExclude;
      const ps = await detectPrestaShop(rootGit);
      if (ps.prestashop) {
        auditExclude = prestashopAuditExclude(ps.adminDir);
        if ((await choose('show-audit-exclude', YES_NO, { count: auditExclude.length })) === 'yes') {
          auditExclude = await ask({ field: 'auditExclude', suggestion: auditExclude, parse: parseList });
        }
      }
      projectBase = { project: name, localRoot, exclude, auditExclude };
    }

    const projectEnvs = projectRaw?.environments ?? {};
    const privateEnvs = privateRaw?.environments ?? {};

    const parseEnvName = (v) => {
      const res = parseName('env')(v);
      if (res.error) return res;
      if (RESERVED_ENV_NAMES.has(v)) return fieldError('wizard-env-reserved', { name: v });
      if (Object.hasOwn(projectEnvs, v)) return fieldError('wizard-env-exists', { name: v });
      return res;
    };
    let envName;
    const argCheck = envNameArg === undefined ? null : parseEnvName(envNameArg);
    if (argCheck && !argCheck.error) {
      envName = argCheck.value;
    } else {
      envName = await ask({
        field: 'env', suggestion: suggestEnvName(Object.keys(projectEnvs)), error: argCheck?.error, parse: parseEnvName,
      });
    }

    const defaults = envDefaults({ projectEnvs, privateEnvs, envName });
    // A passwordCommand of a leftover private entry of this name is kept (the
    // wizard never asks for one); with it, no password is asked.
    const leftCommand = Object.hasOwn(privateEnvs, envName) ? privateEnvs[envName]?.passwordCommand : undefined;
    const keptCommand = Array.isArray(leftCommand) && leftCommand.length > 0
      && leftCommand.every((x) => typeof x === 'string' && x !== '') ? leftCommand : undefined;
    const hasOtherEnv = Object.keys(projectEnvs).length > 0;
    const otherProtocol = defaults.protocol ?? (hasOtherEnv ? 'sftp' : undefined);
    const portSuggestion = (protocol, host) => (
      defaults.port !== undefined && protocol === otherProtocol && host === defaults.host
        ? defaults.port
        : DEFAULT_PORT[protocol]);

    const a = { protocol: await ask({ field: 'protocol', suggestion: otherProtocol ?? 'sftp', parse: parseProtocol }) };
    if (a.protocol === 'ftp') ui.notice({ code: 'wizard-ftp-plain', params: {} });

    const askHost = (suggestion) => ask({ field: 'host', suggestion, parse: parseRequired('host') });
    const askPort = (suggestion) => ask({ field: 'port', suggestion: String(suggestion), parse: parsePort });
    const askWebroot = (suggestion) => ask({ field: 'webroot', suggestion, parse: parseWebroot });
    const askUsername = (suggestion) => ask({ field: 'username', suggestion, parse: parseRequired('username') });
    // `previous`: the password typed before (re-asked after a failed probe); '' keeps it.
    async function askPassword(previous) {
      let error;
      for (;;) {
        const password = await ask({
          field: 'password', hidden: true, keepsPrevious: previous !== undefined, error, parse: ok,
        });
        if (password === '') return previous; // none: asked at every run instead
        const repeat = await ask({ field: 'password-repeat', hidden: true, parse: ok });
        if (repeat === password) return password;
        error = { code: 'wizard-password-mismatch', params: {} };
      }
    }
    async function askAuth(keySuggestion) {
      if (a.protocol === 'sftp') {
        a.privateKey = await ask({ field: 'privateKey', suggestion: keySuggestion, parse: parsePrivateKey(homeDir) });
      } else if (keptCommand === undefined) {
        a.password = await askPassword(a.password);
      }
    }

    a.host = await askHost(defaults.host);
    a.port = await askPort(portSuggestion(a.protocol, a.host));
    a.webroot = await askWebroot(undefined);
    a.branch = await ask({
      field: 'branch', suggestion: await suggestBranch({ git: rootGit, envName }), parse: parseRequired('branch'),
    });
    a.url = await ask({ field: 'url', parse: parseOptional });
    a.username = await askUsername(defaults.username);
    let keySuggestion;
    if (a.protocol === 'sftp') {
      // A leftover entry of this name first, then the key used most across the
      // user's private files, then the default keys; only keys that exist here.
      const candidates = [
        Object.hasOwn(privateEnvs, envName) ? privateEnvs[envName]?.privateKey : undefined,
        await suggestPrivateKey({ configDir: configDir({ homeDir, env, platform }), homeDir }),
        ...DEFAULT_KEYS,
      ];
      for (const key of candidates) {
        if (typeof key === 'string' && key !== '' && !(await parsePrivateKey(homeDir)(key)).error) {
          keySuggestion = key;
          break;
        }
      }
    }
    await askAuth(keySuggestion);

    const build = () => buildConfig({
      projectRaw,
      privateRaw,
      project: projectBase,
      envName,
      envProject: { host: a.host, port: a.port, protocol: a.protocol, webroot: a.webroot, branch: a.branch, url: a.url },
      envPrivate: { username: a.username, privateKey: a.privateKey, password: a.password, passwordCommand: keptCommand },
      homeDir,
    });
    const replacesPrivateEntry = Object.hasOwn(privateEnvs, envName);
    const excludeState = (await gitExcludeStatus({ git: rootGit, projectFile })) ?? 'will-add';
    const summarize = async (built) => {
      await ui.showWizardSummary({
        projectObj: built.projectObj,
        privateObj: maskPasswords(built.privateObj),
        envName,
        replacesPrivateEntry,
        gitExclude: excludeState,
      });
    };
    // The environment as loadConfig would return it, for the connection test.
    const probeEnv = ({ projectObj, privateObj }) => {
      const project = validateProjectConfig(projectObj, { path: projectFile });
      const priv = validatePrivateConfig(privateObj, { path: privatePath, project, homeDir });
      const pe = project.environments[envName];
      const ve = priv.environments[envName];
      return {
        name: envName,
        host: ve.host ?? pe.host,
        port: ve.port ?? pe.port,
        protocol: pe.protocol,
        webroot: pe.webroot,
        branch: pe.branch,
        confirmWord: pe.confirmWord,
        url: pe.url,
        php: pe.php,
        // the probe only connects, stats and closes: one FTP connection is enough
        connections: pe.protocol === 'sftp' ? undefined : 1,
        username: ve.username,
        privateKey: ve.privateKey,
        password: ve.password,
        passwordCommand: ve.passwordCommand,
      };
    };

    // The transport's plain FTP warning was already given as wizard-ftp-plain.
    const probeUi = Object.create(ui, {
      notice: { value: (n) => (n?.code === 'ftp-plain' ? undefined : ui.notice(n)) },
    });

    let built = build();
    await summarize(built);
    if ((await choose('probe', YES_NO)) === 'yes') {
      for (;;) {
        checkSignal();
        const res = await probeConnection({ connect, envConfig: probeEnv(built), ui: probeUi, signal });
        let action;
        if (!res.ok) {
          if (res.kind === 'aborted') throw new Aborted();
          const error = { code: res.error.code, params: res.error.params };
          action = res.kind === 'host-key'
            ? await choose('probe-host-key', ['fix', 'abort'], { error })
            : await choose('probe-failed', ['fix', 'save', 'abort'], { error });
          if (action === 'fix') {
            a.host = await askHost(a.host);
            a.port = await askPort(a.port);
            a.username = await askUsername(a.username);
            await askAuth(a.privateKey);
          }
        } else if (res.webroot !== 'ok') {
          action = await choose('webroot-missing', ['fix', 'save', 'abort'], { webroot: a.webroot, state: res.webroot });
          if (action === 'fix') a.webroot = await askWebroot(a.webroot);
        } else {
          ui.notice({ code: 'wizard-probe-ok', params: { host: a.host, webroot: a.webroot } });
          if (!res.indexPhp) ui.notice({ code: 'wizard-no-index-php', params: { webroot: a.webroot } });
          break;
        }
        if (action === 'abort') throw new Aborted();
        if (action === 'save') break;
        built = build();
        await summarize(built);
      }
    }

    if ((await choose('save', YES_NO)) !== 'yes') throw new Aborted();
    checkSignal();
    // The session can be long (a probe, a slow typist): another wizard or a
    // hand edit may have changed what was read at the start.
    const changed = [];
    if (kind === 'init' ? await exists(projectFile) : (await readText(projectFile)) !== projectText) changed.push(projectFile);
    if ((await readText(privatePath)) !== privateText) changed.push(privatePath);
    if (changed.length > 0) throw new IhadropError('wizard-files-changed', { path: changed.join(', ') });
    const { gitExclude, gitExcludeDetail } = await writeConfig({
      git: rootGit, projectFile, privatePath, projectObj: built.projectObj, privateObj: built.privateObj, platform,
    });
    return {
      status: 'saved', projectFile, privatePath, envName, protocol: a.protocol, gitExclude, gitExcludeDetail,
    };
  } catch (err) {
    if (err instanceof Aborted) return { status: 'aborted' };
    throw err;
  }
}

import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, loadLanguage, loadProjectConfig } from '../config.js';
import { dataDir as resolveDataDir } from '../dirs.js';
import { createGit } from '../git.js';
import { createT, detectLang } from '../i18n/index.js';
import { runDeploy } from '../engine/deploy.js';
import { runRollback } from '../engine/rollback.js';
import { listBackups, loadBackup } from '../engine/backup.js';
import { runAudit } from '../engine/audit.js';
import { listAudits } from '../engine/audit-store.js';
import { DEFAULT_SINCE_DAYS, fetchPaths, runScan } from '../engine/scan.js';
import {
  listScans, loadLatestScan, readAcceptedEntries, writeAccepted,
} from '../engine/scan-store.js';
import {
  findingLine, renderFetchPaths, renderScan, renderScans, scanAgeDays,
} from './render-scan.js';
import { createConnect } from '../transport/index.js';
import { selectUi } from './select-ui.js';
import { renderBackups, renderError, renderResult, renderRunLog, renderRunLogs } from './render.js';
import { renderAudit, renderAuditCleanup, renderAudits } from './render-audit.js';
import { safeT, visibleLine } from './sanitize.js';
import {
  auditEndEvent, endEvent, errorEvent, fetchEndEvent, listRunLogs, loggingUi, openRunLog, readRunLog, scanEndEvent,
} from './runlog.js';
import { errorDetail, IhadropError } from '../errors.js';
import { createTtyUi } from './ui-tty.js';
import { runWizard } from '../wizard/run.js';
import { dataSize, executePrune, planPrune, scanData } from '../engine/prune.js';
import { logsSetting, setLogs } from '../settings.js';
import { formatSize, renderPrunePlan, renderPruneResult } from './render-prune.js';

const require = createRequire(import.meta.url);
const VERSION = require('../../package.json').version;

export const EXIT = {
  ok: 0, error: 1, usage: 2, aborted: 3, findings: 4,
};

const STATUS_EXIT = { done: EXIT.ok, nothing: EXIT.ok, aborted: EXIT.aborted, failed: EXIT.error };

/**
 * Exit code of a scan (also the scan part of `audit --scan`): 1 failed or the
 * script may be left, 3 aborted or interrupted (also during the download),
 * 4 done with findings, 0 done without.
 */
function scanExit(r) {
  if (r.status === 'failed' || r.cleanup === 'failed') return EXIT.error;
  if (r.status === 'aborted' || r.reason === 'signal') return EXIT.aborted;
  if (r.status !== 'done') return EXIT.error;
  return (r.report?.findings?.length ?? 0) > 0 ? EXIT.findings : EXIT.ok;
}

// Which exit code wins when two parts end differently: 1, then 3, then 4, then 0.
const EXIT_RANK = new Map([[EXIT.error, 3], [EXIT.aborted, 2], [EXIT.findings, 1], [EXIT.ok, 0]]);
const worseExit = (a, b) => ((EXIT_RANK.get(a) ?? 3) >= (EXIT_RANK.get(b) ?? 3) ? a : b);

class UsageError extends Error {}

const COMMANDS = ['rollback', 'log', 'audit', 'scan', 'fetch'];

// Options of `prune` (all) and `config` (--all only); other commands refuse them.
const SCOPED_FLAGS = ['all', 'logs', 'audits', 'backups', 'scans', 'everything', 'older-than'];
// Options of `scan` and `audit` (checked per command below); other commands refuse them.
const SCAN_FLAGS = ['fetch', 'since', 'accept', 'unaccept', 'scan'];
const OLDER_THAN = /^[1-9][0-9]*d$/;
// Typed to confirm a prune that deletes backups (same in every language).
const DELETE_WORD = 'delete';

const ABORT_SIGNALS = ['SIGINT', 'SIGHUP', 'SIGTERM'];
const IGNORED_STREAM_ERRORS = new Set(['EPIPE', 'EIO', 'ERR_STREAM_DESTROYED']);

function parse(argv, t) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        answers: { type: 'string' },
        help: { type: 'boolean' },
        version: { type: 'boolean' },
        // `prune` and `config` only (checked below)
        all: { type: 'boolean' },
        logs: { type: 'boolean' },
        audits: { type: 'boolean' },
        backups: { type: 'boolean' },
        scans: { type: 'boolean' },
        everything: { type: 'boolean' },
        'older-than': { type: 'string' },
        // `scan <env>` and `audit <env> --scan` only (checked below)
        fetch: { type: 'boolean' },
        since: { type: 'string' },
        accept: { type: 'boolean' },
        unaccept: { type: 'boolean' },
        scan: { type: 'boolean' },
      },
    });
  } catch (err) {
    throw new UsageError(err.message);
  }
  const { values, positionals } = parsed;
  if (values.help || values.version) return { values, command: null };
  const used = SCOPED_FLAGS.filter((f) => values[f] !== undefined);
  const scanUsed = SCAN_FLAGS.filter((f) => values[f] !== undefined);
  if (scanUsed.length > 0 && !['scan', 'audit'].includes(positionals[0])) {
    throw new UsageError(t('cli.flag-scope', { flag: `--${scanUsed[0]}` }));
  }
  const sinceDays = () => {
    if (values.since === undefined) return DEFAULT_SINCE_DAYS;
    if (!OLDER_THAN.test(values.since)) throw new UsageError(t('cli.since-invalid'));
    return Number.parseInt(values.since, 10);
  };
  if (positionals[0] === 'prune') {
    if (positionals.length > 1) throw new UsageError(t('cli.prune-usage'));
    if (values.answers !== undefined) throw new UsageError(t('cli.prune-no-answers'));
    let olderThanDays = null;
    if (values['older-than'] !== undefined) {
      if (!OLDER_THAN.test(values['older-than'])) throw new UsageError(t('cli.older-than-invalid'));
      olderThanDays = Number.parseInt(values['older-than'], 10);
    }
    const picked = ['logs', 'audits', 'backups', 'scans'].filter((k) => values[k]);
    return {
      values,
      command: {
        kind: 'prune',
        all: values.all === true,
        kinds: new Set(picked.length > 0 ? picked : ['logs', 'audits', 'backups', 'scans']),
        olderThanDays,
        everything: values.everything === true,
      },
    };
  }
  if (positionals[0] === 'config') {
    if (values.answers !== undefined) throw new UsageError(t('cli.prune-no-answers'));
    const bad = used.find((f) => f !== 'all');
    if (bad) throw new UsageError(t('cli.flag-scope', { flag: `--${bad}` }));
    const [, key, value, ...rest] = positionals;
    if (key !== 'logs' || (value !== 'on' && value !== 'off') || rest.length > 0) throw new UsageError(t('cli.config-usage'));
    return { values, command: { kind: 'config', value: value === 'on', all: values.all === true } };
  }
  if (used.length > 0) throw new UsageError(t('cli.flag-scope', { flag: `--${used[0]}` }));
  if (positionals.length === 0) return { values, command: { kind: 'envs' } };
  if (positionals[0] === 'init') {
    if (positionals.length > 1) throw new UsageError(t('cli.too-many-args'));
    if (values.answers !== undefined) throw new UsageError(t('cli.wizard-no-answers'));
    return { values, command: { kind: 'init' } };
  }
  if (positionals[0] === 'env') {
    if (positionals[1] !== 'add' || positionals.length > 3) throw new UsageError(t('cli.env-usage'));
    if (values.answers !== undefined) throw new UsageError(t('cli.wizard-no-answers'));
    return { values, command: { kind: 'env-add', envName: positionals[2] } };
  }
  if (positionals[0] === 'scan') {
    const envName = positionals[1];
    if (values.scan !== undefined) throw new UsageError(t('cli.flag-scope', { flag: '--scan' }));
    if (envName === undefined) {
      if (scanUsed.length > 0) throw new UsageError(t('cli.scan-usage'));
      return { values, command: { kind: 'scan-list' } };
    }
    if (values.accept || values.unaccept) {
      if ((values.accept && values.unaccept) || values.fetch !== undefined || values.since !== undefined || values.answers !== undefined) {
        throw new UsageError(t('cli.accept-alone'));
      }
      const paths = positionals.slice(2);
      if (paths.length === 0) throw new UsageError(t('cli.accept-paths'));
      return { values, command: { kind: 'scan-accept', envName, paths, remove: values.unaccept === true } };
    }
    if (positionals.length > 2) throw new UsageError(t('cli.scan-usage'));
    return {
      values, command: { kind: 'scan', envName, fetch: values.fetch === true, sinceDays: sinceDays() },
    };
  }
  if (positionals[0] === 'fetch') {
    // `fetch <env> <path>...`: only the named files, no scan; a human at a terminal confirms.
    if (values.answers !== undefined) throw new UsageError(t('cli.fetch-no-answers'));
    if (positionals.length < 3) throw new UsageError(t('cli.fetch-usage'));
    return { values, command: { kind: 'fetch', envName: positionals[1], paths: positionals.slice(2) } };
  }
  if (positionals.length > 2) throw new UsageError(t('cli.too-many-args'));
  if (positionals[0] === 'rollback') {
    return { values, command: { kind: 'rollback', ref: positionals[1] } };
  }
  if (positionals[0] === 'log') {
    return { values, command: { kind: 'log', id: positionals[1] } };
  }
  if (positionals[0] === 'audit') {
    // --fetch and --since belong to the scan part: only with --scan and an environment.
    const bad = scanUsed.find((f) => ['accept', 'unaccept'].includes(f) || positionals[1] === undefined || values.scan === undefined);
    if (bad) throw new UsageError(t('cli.flag-scope', { flag: `--${bad}` }));
    const scan = values.scan ? { fetch: values.fetch === true, sinceDays: sinceDays() } : null;
    return { values, command: { kind: 'audit', envName: positionals[1], scan } };
  }
  return { values, command: { kind: 'deploy', envName: positionals[0], rangeArg: positionals[1] } };
}

/** What the wizard wrote and the next step; the audit hint only for sftp (the only protocol audit supports). */
function wizardSavedText(res, t) {
  const lines = [
    t('wizard.saved', { env: res.envName }),
    t('wizard.saved.project', { file: res.projectFile }),
    t('wizard.saved.private', { file: res.privatePath }),
  ];
  if (res.gitExclude === 'added') lines.push(t('wizard.saved.exclude'));
  if (res.gitExclude === 'failed') lines.push(t('wizard.saved.exclude-failed', { detail: res.gitExcludeDetail }));
  lines.push(t('wizard.next', { env: res.envName }));
  if (res.protocol === 'sftp') lines.push(t('wizard.next.audit', { env: res.envName }));
  return `${lines.join('\n')}\n`;
}

/**
 * `ihadrop` without arguments: the environments of this project, or where to
 * start. Outside a git repository: a usage error with the help text.
 */
async function listEnvironments({ cwd, homeDir, env, platform, stdout, stderr, t }) {
  let root;
  try {
    root = await createGit(cwd).toplevel();
  } catch (err) {
    if (err?.code !== 'git-failed') throw err;
    stderr.write(`${t('error.not-a-repo')}\n\n${t('cli.usage')}\n`);
    return EXIT.usage;
  }
  let project;
  try {
    project = await loadProjectConfig(root);
  } catch (err) {
    if (err?.code !== 'config-missing') throw err;
    stdout.write(`${t('envs.none')}\n`);
    return EXIT.ok;
  }
  const lt = createT(detectLang({ configLang: await loadLanguage({ project: project.project, homeDir, env, platform }), env }));
  const lines = [lt('envs.header', { project: visibleLine(project.project) })];
  for (const [name, e] of Object.entries(project.environments)) {
    lines.push(lt('envs.line', {
      name: visibleLine(name), protocol: e.protocol, host: visibleLine(e.host), port: e.port,
      webroot: visibleLine(e.webroot), branch: visibleLine(e.branch),
    }));
  }
  lines.push(lt('envs.hint'));
  stdout.write(`${lines.join('\n')}\n`);
  return EXIT.ok;
}

/** `img/p`, `./img/p/` and `img/p/` all name the same path; '' or '.' is the whole webroot. */
function normalizeArg(arg) {
  const a = String(arg).replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  return a === '.' ? '' : a;
}

/** A path matches a file argument exactly or lies under a directory argument. */
const matchesAny = (p, args) => args.some((a) => a === '' || p === a || p.startsWith(`${a}/`));

/**
 * `ihadrop scan <env> --accept|--unaccept <path>...`: offline, on the last
 * saved scan (accept) or the accepted list (unaccept). Shows what changes,
 * asks [y/N] (y or yes only) and writes the accepted list.
 * @returns {Promise<number>} exit code: 0 written, 3 declined
 */
async function changeAccepted({
  command, config, dataDir, ui, stdout, t: rawT, now,
}) {
  const t = safeT(rawT);
  const store = { dataDir, project: config.project, env: config.env.name };
  const env = config.env.name;
  const args = command.paths.map(normalizeArg);
  // Read (and refuse a corrupt list) before anything is asked.
  const entries = await readAcceptedEntries(store);
  const decimal = rawT('prune.decimal');
  const out = (lines) => stdout.write(`${lines.join('\n')}\n`);
  const confirmed = async (key) => {
    const answer = await ui.askLine(t(key));
    return answer !== null && ['y', 'yes'].includes(answer.trim().toLowerCase());
  };

  if (command.remove) {
    const gone = entries.filter((e) => matchesAny(e.path, args));
    if (gone.length === 0) throw new IhadropError('unaccept-no-match', { env, paths: command.paths });
    out([t('scan.unaccept.header', { env, count: gone.length }),
      ...gone.map((e) => `  ${t('scan.unaccept.line', { path: e.path, at: String(e.acceptedAt ?? '-') })}`)]);
    if (!await confirmed('scan.unaccept.ask')) {
      out([t('scan.accept.declined')]);
      return EXIT.aborted;
    }
    await writeAccepted({ ...store, entries: entries.filter((e) => !gone.includes(e)) });
    out([t('scan.unaccept.done', { count: gone.length })]);
    return EXIT.ok;
  }

  const latest = await loadLatestScan(store);
  if (latest === null) throw new IhadropError('scan-none', { env });
  const findings = (Array.isArray(latest.data?.findings) ? latest.data.findings : [])
    .filter((f) => f !== null && typeof f === 'object' && typeof f.path === 'string');
  const matched = findings.filter((f) => matchesAny(f.path, args));
  const hashed = (f) => typeof f.hash === 'string' && f.hash !== '';
  const take = matched.filter(hashed);
  const noHash = matched.filter((f) => !hashed(f));
  if (noHash.length > 0) {
    out([t('scan.accept.no-hash', { count: noHash.length }), ...noHash.map((f) => `  ${findingLine(f, t, { decimal })}`)]);
  }
  if (take.length === 0) throw new IhadropError('accept-no-match', { env, id: latest.id, paths: command.paths });
  out([t('scan.accept.header', { env, id: latest.id, count: take.length }), ...take.map((f) => `  ${findingLine(f, t, { decimal })}`)]);
  if (!await confirmed('scan.accept.ask')) {
    out([t('scan.accept.declined')]);
    return EXIT.aborted;
  }
  const at = now().toISOString();
  const byPath = new Map(entries.map((e) => [e.path, e]));
  for (const f of take) {
    const old = byPath.get(f.path);
    byPath.set(f.path, { path: f.path, hash: f.hash, acceptedAt: at, ...(typeof old?.note === 'string' ? { note: old.note } : {}) });
  }
  await writeAccepted({ ...store, entries: [...byPath.values()] });
  out([t('scan.accept.done', { count: take.length })]);
  return EXIT.ok;
}

/** The end of a plain audit: when this environment was last scanned, and the command. Never fails. */
async function lastScanLine(config, { dataDir, now, t: rawT }) {
  const t = safeT(rawT);
  const env = config.env.name;
  try {
    const latest = await loadLatestScan({ dataDir, project: config.project, env });
    if (latest === null) return `${t('scan.last.none', { env })}\n`;
    const days = scanAgeDays({ at: latest.data?.at, id: latest.id }, now());
    if (days === null) return '';
    return `${days === 0 ? t('scan.last.today', { env }) : t('scan.last.days', { env, days })}\n`;
  } catch {
    return '';
  }
}

function currentUser() {
  try {
    return os.userInfo().username || 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * CLI entry point. Never throws; returns the process exit code:
 * 0 done/nothing/list/help/version, 1 error or failed run (also a failed audit), 2 usage error,
 * 3 aborted by the user (also an audit without consent).
 *
 * @param {string[]} argv arguments without node and script
 * @param {{ stdin: object, stdout: object, stderr: object, env: object, cwd: string, homeDir: string,
 *   platform: string, connect?: Function, signals?: import('node:events').EventEmitter }} io
 *   `signals` receives the SIGINT/SIGHUP/SIGTERM listeners (default: process).
 * @returns {Promise<number>}
 */
export async function main(argv, io) {
  const { stdin, stdout, stderr, env, cwd, homeDir, platform } = io;
  const signals = io.signals ?? process;
  const debug = Boolean(env.IHADROP_DEBUG);
  const color = stdout.isTTY === true && env.NO_COLOR === undefined;
  let t = createT(detectLang({ env }));

  let parsed;
  try {
    parsed = parse(argv, t);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    stderr.write(`${t('cli.usage-error', { detail: err.message })}\n\n${t('cli.usage')}\n`);
    return EXIT.usage;
  }
  if (parsed.values.help) {
    stdout.write(`${t('cli.usage')}\n`);
    return EXIT.ok;
  }
  if (parsed.values.version) {
    stdout.write(`${require('../../package.json').version}\n`);
    return EXIT.ok;
  }

  const { command, values } = parsed;
  const controller = new AbortController();
  let ui = null;
  let runLog = null;
  // Set once the configuration is known: the project of the run and whether
  // (and why) run logs are off.
  let runProject = null;
  let logsOff = false;
  let logsSource = 'default';
  const switchOnCommand = () => (logsSource === 'global' ? 'ihadrop config logs on --all' : 'ihadrop config logs on');
  // One line with the size of the local data and the commands to clean it up
  // or to switch run logs off/on. Never fails and never delays the run
  // noticeably: an error while counting means no line.
  const sizeLine = async () => {
    if (runProject === null) return '';
    try {
      const size = await (io.dataSize ?? dataSize)(resolveDataDir({ homeDir, env, platform }));
      if (size === null || size === undefined) return '';
      const fmt = (n) => formatSize(n, t('prune.decimal'));
      const hint = logsOff
        ? t('report.data-hint-on', { command: switchOnCommand() })
        : t('report.data-hint-off');
      return `${t('report.data-size', {
        total: fmt(size.total), audits: fmt(size.audits), backups: fmt(size.backups), logs: fmt(size.logs), scans: fmt(size.scans), hint,
      })}\n`;
    } catch {
      return '';
    }
  };
  // Where the log of this run is, and whether writing it failed (after all writes are done).
  const logLines = async () => {
    if (!runLog) return logsOff ? `${t('report.log-off', { command: switchOnCommand() })}\n` : '';
    await runLog.flush();
    const failure = runLog.failure();
    return failure === null ? `${t('report.log', { id: runLog.id })}\n` : `${t('report.log-failed', { detail: failure })}\n`;
  };
  // The first Ctrl+C, hangup (terminal closed) or SIGTERM aborts the run
  // gracefully and unblocks a pending prompt. All handlers are removed right
  // away, so a second signal falls back to Node's default (exit).
  const removeSignalHandlers = () => {
    for (const s of ABORT_SIGNALS) signals.off(s, onSigint);
  };
  const onSigint = () => {
    removeSignalHandlers();
    controller.abort();
    ui?.interrupt?.();
  };
  for (const s of ABORT_SIGNALS) signals.on(s, onSigint);
  // A vanished terminal must not crash the run mid-file: write errors such as
  // EPIPE/EIO on stdout/stderr are swallowed while the run lasts.
  const onStreamError = (err) => {
    if (!IGNORED_STREAM_ERRORS.has(err?.code)) throw err;
  };
  for (const s of [stdout, stderr]) s.on?.('error', onStreamError);

  try {
    if (command.kind === 'init' || command.kind === 'env-add') {
      // Before any question; the wizard writes no run log.
      if (stdin?.isTTY !== true || stdout?.isTTY !== true) throw new IhadropError('not-a-tty');
      if (command.kind === 'env-add') {
        // The language of the private config, as for the other commands; best
        // effort: runWizard reports real configuration errors itself.
        try {
          const project = await loadProjectConfig(await createGit(cwd).toplevel());
          t = createT(detectLang({ configLang: await loadLanguage({ project: project.project, homeDir, env, platform }), env }));
        } catch {
          // keep the language of the environment
        }
      }
      ui = createTtyUi({ input: stdin, output: stdout, t, color, onInterrupt: onSigint });
      if (controller.signal.aborted) ui.interrupt();
      const res = await runWizard({
        kind: command.kind,
        envName: command.envName,
        cwd,
        homeDir,
        env,
        platform,
        ui,
        connect: io.connect ?? createConnect({ homeDir, env, platform }),
        signal: controller.signal,
      });
      if (res.status !== 'saved') {
        stdout.write(`${t('wizard.aborted')}\n`);
        return EXIT.aborted;
      }
      stdout.write(wizardSavedText(res, t));
      return EXIT.ok;
    }
    if (command.kind === 'envs') return await listEnvironments({ cwd, homeDir, env, platform, stdout, stderr, t });
    if (command.kind === 'prune' || command.kind === 'config') {
      // The project of the repository (language from its private config), or
      // none with --all: then the language comes from LANG.
      let project;
      if (!command.all) {
        let root;
        try {
          root = await createGit(cwd).toplevel();
        } catch (err) {
          if (err?.code === 'git-failed') throw new IhadropError('not-a-repo', {});
          throw err;
        }
        project = (await loadProjectConfig(root)).project;
        t = createT(detectLang({ configLang: await loadLanguage({ project, homeDir, env, platform }), env }));
      }
      if (command.kind === 'config') {
        const { file, replaced } = await setLogs({
          value: command.value, scope: command.all ? 'all' : 'project', project, homeDir, env, platform,
        });
        const state = t(command.value ? 'config.state.on' : 'config.state.off');
        stdout.write(`${command.all
          ? t('config.logs.all', { state, file: visibleLine(file) })
          : t('config.logs.project', { state, project: visibleLine(project), file: visibleLine(file) })}\n`);
        if (replaced) stdout.write(`${t('config.logs.replaced', { file: visibleLine(file) })}\n`);
        return EXIT.ok;
      }
      if (stdin?.isTTY !== true || stdout?.isTTY !== true) throw new IhadropError('not-a-tty');
      const pruneDir = resolveDataDir({ homeDir, env, platform });
      const inventory = await scanData({ dataDir: pruneDir, projects: project === undefined ? undefined : [project] });
      const plan = planPrune({
        inventory, kinds: command.kinds, olderThanDays: command.olderThanDays, everything: command.everything, now: new Date(),
      });
      if (plan.delete.length === 0 && plan.compress.length === 0) {
        stdout.write(`${t('prune.nothing')}\n`);
        return EXIT.ok;
      }
      stdout.write(renderPrunePlan(plan, t, { project }));
      ui = createTtyUi({ input: stdin, output: stdout, t, color, onInterrupt: onSigint });
      if (controller.signal.aborted) ui.interrupt();
      // Own yes check: y or yes in every language (keys are English), never a translated word.
      const needWord = command.everything && plan.touchesBackups;
      const answer = await ui.askLine(needWord ? t('prune.ask-word', { word: DELETE_WORD }) : t('prune.ask'));
      const confirmed = answer !== null && (needWord
        ? answer.trim() === DELETE_WORD
        : ['y', 'yes'].includes(answer.trim().toLowerCase()));
      if (!confirmed) {
        stdout.write(`${t('prune.declined')}\n`);
        return EXIT.aborted;
      }
      const result = await executePrune({ plan, signal: controller.signal });
      stdout.write(renderPruneResult(result, t, { aborted: controller.signal.aborted }));
      if (result.errors.length > 0) return EXIT.error;
      return controller.signal.aborted ? EXIT.aborted : EXIT.ok;
    }
    const git = createGit(cwd);
    const repoRoot = await git.toplevel();
    const dataDir = resolveDataDir({ homeDir, env, platform });
    const connect = io.connect ?? createConnect({ homeDir, env, platform });
    const answersPath = values.answers === undefined ? undefined : path.resolve(cwd, values.answers);
    const common = { dataDir, now: () => new Date(), user: currentUser(), signal: controller.signal, connect };

    // The run log starts once the configuration is known (project and
    // target), before any question: also a run refused or aborted later
    // leaves a record. It never stops a run; failures are reported.
    // From here on in the language of the private config.
    const useLanguage = (configLang) => {
      t = createT(detectLang({ configLang, env }));
    };
    const startLog = async (config, kind, extra) => {
      // A broken settings file must not stop a deploy, rollback or audit:
      // warn and keep the logs on (`ihadrop config logs on --all` repairs it).
      let setting = { enabled: true, source: 'default' };
      try {
        setting = await logsSetting({ project: config.project, homeDir, env, platform });
      } catch (err) {
        if (!(err instanceof IhadropError)) throw err;
        stderr.write(`${t('log.settings-unreadable', { detail: renderError(err, t) })}\n`);
      }
      runProject = config.project;
      logsSource = setting.source;
      if (!setting.enabled) {
        logsOff = true;
        return;
      }
      try {
        runLog = await openRunLog({ dataDir, project: config.project, now: common.now });
      } catch (err) {
        stderr.write(`${t('log.open-failed', { detail: errorDetail(err) })}\n`);
        return;
      }
      runLog.write({
        type: 'start', kind, project: config.project, env: config.env.name,
        username: config.env.username, host: config.env.host, port: config.env.port, webroot: config.env.webroot,
        user: common.user, version: VERSION, mode: answersPath === undefined ? 'tty' : 'answers', ...extra,
      });
    };

    const pickUi = async (config) => {
      ui = await selectUi({
        envConfig: config.env,
        answersPath,
        stdin,
        stdout,
        readFile: fs.readFile,
        t,
        color,
        onInterrupt: onSigint,
      });
      // Ctrl+C before the UI existed: its first prompt must not wait for an answer.
      if (controller.signal.aborted) ui.interrupt?.();
      if (runLog) ui = loggingUi(ui, runLog);
      return ui;
    };

    let result;
    let config;
    const loadProjectWithLanguage = async () => {
      const project = await loadProjectConfig(repoRoot);
      useLanguage(await loadLanguage({ project: project.project, homeDir, env, platform }));
      return project;
    };
    if (command.kind === 'log') {
      const project = await loadProjectWithLanguage();
      if (command.id === undefined) {
        stdout.write(renderRunLogs(await listRunLogs({ dataDir, project: project.project }), t, { project: project.project }));
      } else {
        stdout.write(renderRunLog(await readRunLog({ dataDir, project: project.project, id: command.id }), t, { id: command.id }));
      }
      return EXIT.ok;
    }
    if (command.kind === 'scan-list') {
      const project = await loadProjectWithLanguage();
      stdout.write(renderScans(await listScans({ dataDir, project: project.project }), t, { project: project.project }));
      return EXIT.ok;
    }
    if (command.kind === 'scan-accept') {
      config = await loadConfig({ repoRoot, envName: command.envName, homeDir, env, platform });
      useLanguage(config.language);
      if (stdin?.isTTY !== true || stdout?.isTTY !== true) throw new IhadropError('not-a-tty');
      ui = createTtyUi({ input: stdin, output: stdout, t, color, onInterrupt: onSigint });
      if (controller.signal.aborted) ui.interrupt();
      return await changeAccepted({
        command, config, dataDir, ui, stdout, t, now: common.now,
      });
    }
    // `ihadrop scan <env>` and `audit <env> --scan`: the engine hands the
    // report to the UI right before the fetch question; it is then not printed
    // a second time, only its tail (download, next step, saved id, cleanup).
    let scanReportShown = false;
    const watchScanReport = (sinceDays) => {
      const inner = ui.showScanReport;
      if (typeof inner !== 'function') return;
      ui = {
        ...ui,
        async showScanReport(data) {
          await inner(data, { sinceDays, scanDir: scanDirOf(config) });
          scanReportShown = true;
        },
      };
    };
    const scanDirOf = (c) => path.join(dataDir, 'scans', c.project, c.env.name);
    if (command.kind === 'scan') {
      config = await loadConfig({ repoRoot, envName: command.envName, homeDir, env, platform });
      useLanguage(config.language);
      await startLog(config, 'scan', { fetch: command.fetch, sinceDays: command.sinceDays });
      await pickUi(config);
      watchScanReport(command.sinceDays);
      const scan = await runScan({
        git: createGit(repoRoot), config, ui, connect, signal: controller.signal, dataDir, now: common.now,
        sinceDays: command.sinceDays, fetch: command.fetch,
      });
      runLog?.write(scanEndEvent(scan));
      stdout.write(renderScan(scan, t, {
        color, part: scanReportShown ? 'tail' : 'all', fetchRequested: command.fetch, sinceDays: command.sinceDays, scanDir: scanDirOf(config),
      }));
      stdout.write(await logLines());
      stdout.write(await sizeLine());
      return scanExit(scan);
    }
    if (command.kind === 'fetch') {
      config = await loadConfig({ repoRoot, envName: command.envName, homeDir, env, platform });
      useLanguage(config.language);
      await startLog(config, 'fetch', { paths: command.paths });
      await pickUi(config);
      const res = await fetchPaths({
        config, ui, connect, signal: controller.signal, dataDir, now: common.now, paths: command.paths,
      });
      runLog?.write(fetchEndEvent(res));
      stdout.write(renderFetchPaths(res, t, { color }));
      stdout.write(await logLines());
      stdout.write(await sizeLine());
      return res.status === 'done' && res.reason !== 'signal' ? EXIT.ok : EXIT.aborted;
    }
    if (command.kind === 'audit') {
      if (command.envName === undefined) {
        const project = await loadProjectWithLanguage();
        stdout.write(renderAudits(await listAudits({ dataDir, project: project.project }), t, { project: project.project }));
        return EXIT.ok;
      }
      config = await loadConfig({ repoRoot, envName: command.envName, homeDir, env, platform });
      useLanguage(config.language);
      const scanOpt = command.scan;
      await startLog(config, 'audit', scanOpt ? { scan: true, fetch: scanOpt.fetch, sinceDays: scanOpt.sinceDays } : {});
      await pickUi(config);
      if (scanOpt) watchScanReport(scanOpt.sinceDays);
      const audit = await runAudit({
        git: createGit(repoRoot), config, ui, connect, signal: controller.signal, dataDir, now: common.now,
        ...(scanOpt ? { scan: { sinceDays: scanOpt.sinceDays, fetch: scanOpt.fetch } } : {}),
      });
      runLog?.write(auditEndEvent(audit));
      stdout.write(renderAudit(audit, t, { color }));
      if (scanOpt && audit.scan) {
        stdout.write(renderScan(audit.scan, t, {
          color, part: scanReportShown ? 'tail' : 'all', inAudit: true, fetchRequested: scanOpt.fetch, sinceDays: scanOpt.sinceDays, scanDir: scanDirOf(config),
        }));
      }
      if (!scanOpt && audit.status === 'done') stdout.write(await lastScanLine(config, { dataDir, now: common.now, t }));
      stdout.write(await logLines());
      stdout.write(await sizeLine());
      let code = STATUS_EXIT[audit.status] ?? EXIT.error;
      // A script that may still be on the server is never a clean exit.
      if (code === EXIT.ok && audit.cleanup === 'failed') code = EXIT.error;
      return scanOpt && audit.scan ? worseExit(code, scanExit(audit.scan)) : code;
    }
    if (command.kind === 'deploy') {
      config = await loadConfig({ repoRoot, envName: command.envName, homeDir, env, platform });
      useLanguage(config.language);
      await startLog(config, 'deploy', command.rangeArg === undefined ? {} : { rangeArg: command.rangeArg });
      await pickUi(config);
      result = await runDeploy({
        ...common, git: createGit(repoRoot), config, rangeArg: command.rangeArg, ui,
      });
    } else {
      const project = await loadProjectWithLanguage();
      if (command.ref === undefined) {
        stdout.write(renderBackups(await listBackups({ dataDir, project: project.project }), t, { project: project.project }));
        return EXIT.ok;
      }
      const backup = await loadBackup({ dataDir, project: project.project, ref: command.ref });
      config = await loadConfig({ repoRoot, envName: backup.env, homeDir, env, platform });
      useLanguage(config.language);
      await startLog(config, 'rollback', { of: backup.id });
      await pickUi(config);
      result = await runRollback({ ...common, config, backup, ui });
    }

    runLog?.write(endEvent(result));
    stdout.write(renderResult(result, t, { envName: config.env.name, url: config.env.url, color }));
    stdout.write(await logLines());
    stdout.write(await sizeLine());
    return STATUS_EXIT[result.status] ?? EXIT.error;
  } catch (err) {
    runLog?.write(errorEvent(err, { aborted: controller.signal.aborted }));
    stderr.write(`${renderError(err, t, { debug })}\n`);
    // `ihadrop prod audit`: a command typed after the environment is read as a range.
    if (command.kind === 'deploy' && err?.code === 'commit-unknown' && COMMANDS.includes(command.rangeArg)) {
      stderr.write(`${t('hint.command-order', { command: command.rangeArg, env: visibleLine(command.envName) })}\n`);
    }
    // An audit that failed after its upload: was the script removed?
    stderr.write(renderAuditCleanup(err?.auditCleanup, t, { color: stderr.isTTY === true && env.NO_COLOR === undefined }));
    // An audit whose comparison failed: the server's file list is kept locally.
    if (typeof err?.auditManifest === 'string') stderr.write(`${t('audit.manifest-saved', { file: visibleLine(err.auditManifest) })}\n`);
    // audit --scan: the scan part failed after the audit was saved.
    if (typeof err?.auditId === 'string') {
      stderr.write(`${safeT(t)('scan.audit-saved', { env: String(command.envName ?? '-'), id: err.auditId })}\n`);
    }
    stderr.write(await logLines());
    stderr.write(await sizeLine());
    if (controller.signal.aborted) {
      stderr.write(`${t('error.aborted')}\n`);
      return EXIT.aborted;
    }
    return EXIT.error;
  } finally {
    removeSignalHandlers();
    for (const s of [stdout, stderr]) s.off?.('error', onStreamError);
  }
}

import { createInterface } from 'node:readline/promises';
import { StringDecoder } from 'node:string_decoder';
import { confirmLines, painter, progressLine, renderCheck, renderError } from './render.js';
import { auditScriptLines } from './render-audit.js';
import { formatSize } from './render-prune.js';
import { fetchPathsLines, renderScan } from './render-scan.js';
import { safeT, visible, visibleLine } from './sanitize.js';
import { errorDetail, IhadropError } from '../errors.js';

const CTRL_C = '\u0003';
const CTRL_D = '\u0004';
const ESC = '\u001b';
// The terminal is gone (hangup, closed pty): a prompt cannot be answered.
const TERMINAL_GONE = new Set(['EIO', 'EPIPE', 'ENXIO']);
const terminalGone = (err) => TERMINAL_GONE.has(err?.code);
// Single-key shortcuts come from the English names and are the same in every
// interface language (user decision); only the labels are translated.
const KEYS = {
  diff: 'd', overwrite: 'o', skip: 's', abort: 'q', yes: 'y', no: 'n', fix: 'f', save: 's',
};

/**
 * Interactive terminal UI. Each question gets its own readline interface.
 * Before every prompt, pending input is discarded: the stream's internal
 * buffer is drained and, on a TTY, the terminal is switched to raw mode for a
 * short window (`flushMs`) whose data is thrown away, which also empties the
 * kernel line buffer that Node cannot flush. So keystrokes typed before a
 * question is shown never answer it. There are no default answers: an empty
 * line is not a choice.
 *
 * Ctrl+C or a lone Escape at a prompt (or `interrupt()` from the caller's
 * SIGINT handler) resolves the pending question with the abort answer; after
 * that every further question is answered with abort without asking.
 *
 * @param {{ input: object, output: object, t: Function, color?: boolean, onInterrupt?: () => void,
 *   flushMs?: number, diffMaxLines?: number, escapeMs?: number }} p `diffMaxLines`: lines shown per
 *   diff side; `escapeMs`: how long a lone ESC waits for the rest of a key sequence before it aborts
 */
export function createTtyUi({
  input, output, t: rawT, color = output.isTTY === true, onInterrupt = () => {}, flushMs = 75, diffMaxLines = 400,
  escapeMs = 200,
}) {
  // Engine data (paths, subjects, diffs, server messages) is untrusted: every
  // translation parameter goes through `visible`, raw text is wrapped in it.
  const t = safeT(rawT);
  const paint = painter(color);
  let interrupted = false;
  let cancelCurrent = null;
  let statusShown = false; // a transient "checking ..." line is on screen

  const write = (text) => {
    if (statusShown) {
      output.write('\r\u001b[2K');
      statusShown = false;
    }
    output.write(text);
  };
  const line = (text = '') => write(`${text}\n`);

  function interrupt() {
    if (interrupted) return;
    interrupted = true;
    cancelCurrent?.();
  }

  function userInterrupt() {
    const first = !interrupted;
    interrupt();
    if (first) onInterrupt();
  }

  // A terminal that vanishes during a prompt is treated like a hangup: the
  // prompt and every later one answer abort, so the engine ends normally.
  // Any other input error ends the prompt and is rethrown by `prompt`.
  let promptError = null;
  function onTerminalError(err) {
    if (terminalGone(err)) {
      userInterrupt();
      return;
    }
    promptError ??= err;
    cancelCurrent?.();
  }

  /** Runs a terminal call (setRawMode, readline setup/teardown); a lost terminal is not an exception. */
  function guarded(fn) {
    try {
      return fn();
    } catch (err) {
      if (!terminalGone(err)) throw err;
      userInterrupt();
      return undefined;
    }
  }

  /** Wraps one prompt: listens for input errors while it is open. */
  async function prompt(run) {
    if (interrupted) return null;
    promptError = null;
    input.on?.('error', onTerminalError);
    try {
      const answer = await run();
      if (promptError !== null) throw promptError;
      return interrupted ? null : answer;
    } finally {
      input.off?.('error', onTerminalError);
      promptError = null;
    }
  }

  function drainBuffered() {
    if (typeof input.read !== 'function') return;
    while (input.read() !== null) {
      // discard
    }
  }

  // EOF already pushed into the stream counts too: 'end' is emitted later and
  // may never reach a readline interface created after it.
  const inputEnded = () => input.readableEnded === true || input.destroyed === true
    || input._readableState?.ended === true;

  /**
   * Throws away everything typed before the prompt is shown.
   * @returns {Promise<boolean>} true when the input has ended (the caller must answer abort)
   */
  async function discardPendingInput() {
    drainBuffered();
    if (inputEnded()) return true;
    if (input.isTTY !== true || typeof input.setRawMode !== 'function') return false;
    const wasRaw = input.isRaw === true;
    let ended = false;
    let stop = () => {};
    const discard = (chunk) => {
      // Ctrl+C in the window is still an interrupt, not discarded type-ahead.
      if (String(chunk).includes(CTRL_C)) userInterrupt();
    };
    const onEnd = () => {
      ended = true;
      stop();
    };
    try {
      guarded(() => input.setRawMode(true));
      input.on('data', discard);
      input.on('end', onEnd);
      input.resume();
      if (!interrupted) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, flushMs);
          stop = () => {
            clearTimeout(timer);
            resolve();
          };
          cancelCurrent = stop;
        });
      }
    } finally {
      cancelCurrent = null;
      input.off('data', discard);
      input.off('end', onEnd);
      input.pause();
      guarded(() => input.setRawMode(wasRaw));
      drainBuffered();
    }
    return ended || inputEnded();
  }

  /** @returns {Promise<string|null>} the typed line, null when aborted (Ctrl+C, Ctrl+D, interrupt) */
  function ask(query) {
    return prompt(async () => {
      write('');
      const ended = await discardPendingInput();
      if (interrupted || ended || promptError !== null) return null;
      // createInterface switches the terminal to raw mode: it may fail right here.
      const rl = guarded(() => createInterface({ input, output, terminal: true, escapeCodeTimeout: escapeMs }));
      if (rl === undefined) return null;
      const controller = new AbortController();
      cancelCurrent = () => controller.abort();
      rl.on('error', onTerminalError); // input errors are re-emitted here, also from rl.close()
      rl.on('SIGINT', userInterrupt);
      // A lone Escape aborts like Ctrl+C; readline tells it apart from arrow
      // keys and other sequences by `escapeCodeTimeout`.
      const onKey = (_s, key) => {
        // readline reports a lone ESC with meta set; Alt+key has its own name.
        if (key?.name === 'escape' && !key.ctrl) userInterrupt();
      };
      input.on('keypress', onKey);
      rl.on('close', () => controller.abort()); // end of input must not leave the question pending
      try {
        if (interrupted) return null;
        return await rl.question(query, { signal: controller.signal });
      } catch (err) {
        if (err?.name === 'AbortError') return null;
        throw err;
      } finally {
        cancelCurrent = null;
        input.off('keypress', onKey);
        guarded(() => rl.close());
      }
    });
  }

  /** Reads a line in raw mode without echo. @returns {Promise<string|null>} */
  function askHidden(query) {
    return prompt(() => readHidden(query));
  }

  async function readHidden(query) {
    write('');
    const ended = await discardPendingInput();
    if (interrupted || ended || promptError !== null) return null;
    const wasRaw = input.isRaw === true;
    const decoder = new StringDecoder('utf8');
    let onData;
    let onEnd;
    let stopEscTimer = () => {};
    write(query);
    try {
      return await new Promise((resolve) => {
        let value = [];
        // Escape sequences are skipped: 'esc' right after ESC, 'csi' inside
        // ESC [ ... final byte, 'ss3' for the one char after ESC O.
        let escape = null;
        // A lone ESC (nothing follows within escapeMs) aborts like Ctrl+C.
        let escTimer = null;
        stopEscTimer = () => {
          clearTimeout(escTimer);
          escTimer = null;
        };
        cancelCurrent = () => resolve(null);
        onEnd = () => resolve(null);
        onData = (chunk) => {
          const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
          if (text !== '') stopEscTimer();
          for (const ch of text) {
            if (escape === 'esc') {
              escape = ch === '[' ? 'csi' : ch === 'O' ? 'ss3' : null; // other: Alt+key, skipped
              continue;
            }
            if (escape === 'csi') {
              if (ch >= '@' && ch <= '~') escape = null;
              continue;
            }
            if (escape === 'ss3') {
              escape = null;
              continue;
            }
            if (ch === ESC) escape = 'esc';
            else if (ch === '\r' || ch === '\n') return resolve(value.join(''));
            else if (ch === CTRL_C) return userInterrupt();
            else if (ch === CTRL_D) return resolve(null);
            else if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
            else if (ch >= ' ') value.push(ch);
          }
          if (escape === 'esc') escTimer = setTimeout(userInterrupt, escapeMs);
          return undefined;
        };
        guarded(() => input.setRawMode?.(true));
        if (interrupted) return resolve(null);
        input.on('data', onData);
        input.on('end', onEnd);
        input.resume();
        return undefined;
      });
    } finally {
      cancelCurrent = null;
      stopEscTimer();
      input.off('data', onData);
      input.off('end', onEnd);
      try {
        guarded(() => input.setRawMode?.(wasRaw));
      } finally {
        input.pause();
        output.write('\n');
      }
    }
  }

  const yesWord = () => t('prompt.yes');
  const isYes = (answer) => answer !== null && answer.trim().toLowerCase() === yesWord().toLowerCase();

  /** Loops until one of `options` is chosen by its key; 'diff' runs onDiff and asks again. */
  async function choose(options, onDiff, nullAnswer = 'abort') {
    const byKey = new Map(options.map((o) => [KEYS[o], o]));
    const choices = options.map((o) => `[${KEYS[o]}] ${t(`prompt.label.${o}`)}`).join(', ');
    const keys = [...byKey.keys()].join('/');
    for (;;) {
      const answer = await ask(t('prompt.choose', { choices }));
      if (answer === null) return nullAnswer;
      const key = answer.trim().toLowerCase();
      const option = byKey.get(key);
      if (option === undefined) {
        line(t('prompt.invalid-choice', { answer: answer.trim(), keys }));
        continue;
      }
      if (option === 'diff') {
        await onDiff();
        continue;
      }
      return option;
    }
  }

  async function showDiff(diff) {
    let result;
    try {
      result = await diff();
    } catch (err) {
      line(t('prompt.diff.failed', { detail: errorDetail(err) }));
      return;
    }
    const { vsBefore = null, vsTarget = null, eolAlso = false } = result ?? {};
    if (vsBefore === null && vsTarget === null) {
      line(t('prompt.diff.unavailable'));
      return;
    }
    // The diffs ignore a CR at the end of a line; say when that hides something.
    if (eolAlso === true) line(paint('yellow', t('prompt.diff.eol-also')));
    for (const [label, text] of [['prompt.diff.vs-before', vsBefore], ['prompt.diff.vs-target', vsTarget]]) {
      line(paint('bold', t(label)));
      if (text === null) line(t('prompt.diff.side-missing'));
      else if (text === '') line(t('prompt.diff.identical'));
      else {
        // A huge diff would push the question far off the screen.
        const all = text.replace(/\n$/, '').split('\n');
        line(visible(all.slice(0, diffMaxLines).join('\n')));
        if (all.length > diffMaxLines) line(paint('yellow', t('prompt.diff.truncated', { shown: diffMaxLines, total: all.length })));
      }
    }
  }

  return {
    async chooseRange({ recent, reason, sync, branch, lastHead = null, suggestion = null, upToDate = false }) {
      const short = (oid) => String(oid).slice(0, 10);
      line(t(`prompt.range.${reason}`));
      // Local branch behind / ahead of origin: say what to do about it.
      if (sync) line(paint('yellow', t(`prompt.range.sync.${sync}`, { branch: String(branch ?? '') })));
      line(t('prompt.range.recent'));
      for (const c of recent) {
        const merge = c.parents >= 2 ? ` ${t('prompt.range.merge')}` : '';
        const last = lastHead !== null && c.oid === lastHead ? ` ${t('prompt.range.last-deployed')}` : '';
        // Side-branch commits: a range from one of them to a main-line commit is easy to type by mistake.
        const lead = c.firstParent === false ? '  | ' : '  ';
        line(`${lead}${visibleLine(short(c.oid))} ${visibleLine(c.subject)}${merge}${last}`);
      }
      if (recent.some((c) => c.firstParent === false)) line(t('prompt.range.side'));
      if (upToDate) line(t('prompt.range.up-to-date', { branch: String(branch ?? '') }));
      const ends = suggestion === null ? null : { base: short(suggestion.base), head: short(suggestion.head) };
      if (ends !== null) line(paint('bold', t('prompt.range.suggestion', { ...ends, commits: suggestion.commits })));
      for (;;) {
        const answer = await ask(ends === null ? t('prompt.range.ask') : t('prompt.range.ask-suggested', ends));
        if (answer === null) return null;
        const text = answer.trim();
        if (text.toLowerCase() === KEYS.abort) return null;
        if (text !== '') return text;
        // Enter takes the suggestion; without one an empty line is not a choice.
        if (suggestion !== null) return suggestion.arg;
      }
    },

    async confirmHostKey({ host, port, keyType, fingerprint, subject, issuer, validTo, names, reason }) {
      if (keyType === 'tls-cert') {
        line(paint('yellow', t('prompt.cert.unknown', {
          host, port, fingerprint, subject, issuer, validTo, names, reason,
        })));
        return isYes(await ask(t('prompt.cert.ask', { yes: yesWord() })));
      }
      line(paint('yellow', t('prompt.hostkey.unknown', { host, port, keyType, fingerprint })));
      return isYes(await ask(t('prompt.hostkey.ask', { yes: yesWord() })));
    },

    // Server-side facts that need no answer (plain FTP, no chmod, fewer connections).
    notice({ code, params = {} }) {
      line(paint('yellow', t(`notice.${code}`, params)));
    },

    async askSecret({ kind, target, attempt = 1 }) {
      if (kind === 'passphrase' && attempt > 1) line(paint('yellow', t('prompt.secret.wrong-passphrase')));
      if (kind === 'password' && attempt > 1) line(paint('yellow', t('prompt.secret.wrong-password')));
      return askHidden(t(`prompt.secret.${kind}`, { target }));
    },

    async showCheck(data) {
      write(renderCheck(data, rawT, { color })); // renderCheck sanitizes itself
    },

    async resolveDrift(item, { options, diff }) {
      const reason = item.drift ? t(`drift.${item.drift.reason}`) : '';
      const hint = item.drift?.eolOnly ? ` (${t('report.drift.eol-hint')})` : '';
      line(paint(['bold', 'red'], t('prompt.drift.header', { path: item.path, reason }) + hint));
      return choose(options, () => showDiff(diff));
    },

    async confirmDeletes(paths) {
      line(paint(['bold', 'red'], t('prompt.deletes.list', { count: paths.length })));
      for (const p of paths) line(`  ${visibleLine(p)}`);
      return isYes(await ask(t('prompt.deletes.ask', { yes: yesWord() })));
    },

    async askConfirmWord({ plan, word, target }) {
      for (const l of confirmLines({ plan, target }, rawT)) line(paint('bold', l)); // sanitized there
      return ask(t('prompt.word.ask', { word }));
    },

    /** One plain question (`prune`); the caller decides what counts as yes. @returns {Promise<string|null>} null on Ctrl+C */
    askLine(query) {
      return ask(query);
    },

    async confirmAuditScript(arg) {
      for (const l of auditScriptLines(arg, rawT, paint)) line(l); // sanitized there
      // y/n with no default: anything else asks again, Ctrl+C or end of input is no.
      for (;;) {
        const answer = await ask(t('prompt.audit.ask'));
        if (answer === null) return false;
        const key = answer.trim().toLowerCase();
        if (key === 'y') return true;
        if (key === 'n') return false;
        line(t('prompt.invalid-choice', { answer: answer.trim(), keys: 'y/n' }));
      }
    },

    /** Scan mode, asked before the consent. Enter = fast (spec); Ctrl+C or end of input is null. */
    async chooseScanMode() {
      line(t('prompt.scan.mode'));
      for (;;) {
        const answer = await ask(t('prompt.scan.mode-ask'));
        if (answer === null) return null;
        const key = answer.trim().toLowerCase();
        if (key === '' || key === 'f') return 'fast';
        if (key === 'd') return 'deep';
        line(t('prompt.invalid-choice', { answer: answer.trim(), keys: 'f/d' }));
      }
    },

    /**
     * The scan report, shown right before the fetch question (the engine calls
     * it only then): the body of the report, so the decision to download is
     * made after seeing the list. The caller then prints only the tail.
     * @param {object} data { status, mode, scanId, report, target, ref }
     * @param {{ sinceDays?: number }} [opts]
     */
    async showScanReport(data, opts = {}) {
      write(renderScan(data, rawT, {
        ...opts, color, part: 'body', fetchRequested: true,
      })); // renderScan sanitizes itself
    },

    /** `fetch <env> <path>...`: the target and every path (a finding of the last scan or not), then [y/N]. */
    async confirmFetchPaths({ scanId, items, target }) {
      for (const l of fetchPathsLines({ scanId, items, target }, rawT)) line(l); // sanitized there
      for (;;) {
        const answer = await ask(t('prompt.fetch-paths.ask', { count: items.length }));
        if (answer === null) return false;
        const key = answer.trim().toLowerCase();
        if (key === 'y') return true;
        if (key === '' || key === 'n') return false;
        line(t('prompt.invalid-choice', { answer: answer.trim(), keys: 'y/n' }));
      }
    },

    /** Fetch flagged files for review: [y/N], Enter = no; Ctrl+C or end of input is no. */
    async confirmFetch({ count, bytes }) {
      const size = formatSize(bytes, rawT('prune.decimal'));
      for (;;) {
        const answer = await ask(t('prompt.scan.fetch-ask', { count, size }));
        if (answer === null) return false;
        const key = answer.trim().toLowerCase();
        if (key === 'y') return true;
        if (key === '' || key === 'n') return false;
        line(t('prompt.invalid-choice', { answer: answer.trim(), keys: 'y/n' }));
      }
    },

    async resolveConcurrentChange(item, { op } = {}) {
      const key = op === 'delete' ? 'prompt.concurrent.header-delete' : 'prompt.concurrent.header';
      line(paint(['bold', 'yellow'], t(key, { path: item.path })));
      return choose(['overwrite', 'skip', 'abort'], async () => {});
    },

    async progress(event) {
      if (event.type === 'verify-end') {
        // The report that follows does not go through this UI: the counter is
        // erased here, or the report would start on its line.
        write('');
        return;
      }
      if (event.type === 'check' || event.type === 'verify') {
        const text = t(`prompt.progress.${event.type}`, event);
        const width = Math.max(10, (output.columns || 80) - 1);
        write(`\r${text.length > width ? `${text.slice(0, width - 3)}...` : text}`);
        statusShown = true;
        return;
      }
      const text = progressLine(event, t);
      if (text !== null) line(text);
    },

    // Configuration wizard. '' is returned as typed: the flow decides what Enter means.
    async askField({ field, suggestion, hidden = false, error, keepsPrevious = false }) {
      if (error) line(paint('yellow', renderError(new IhadropError(error.code, error.params), rawT)));
      let hint = '';
      if (hidden && field === 'password') hint = t(keepsPrevious ? 'wizard.hint.password-keep' : 'wizard.hint.password-none');
      const shown = Array.isArray(suggestion) ? suggestion.join(', ') : suggestion;
      const query = t('wizard.ask', {
        label: t(`wizard.field.${field}`),
        hint: hint === '' ? '' : ` (${hint})`,
        suggestion: shown === undefined || shown === null || shown === '' ? '' : ` [${shown}]`,
      });
      return hidden ? askHidden(query) : ask(query);
    },

    async askChoice({ question, params = {}, options }) {
      const { error, ...p } = params;
      // renderError sanitizes parameters itself; the text keeps its real newlines.
      if (error) line(paint('yellow', renderError(new IhadropError(error.code, error.params), rawT)));
      const key = question === 'webroot-missing' ? `wizard.q.${question}.${p.state}` : `wizard.q.${question}`;
      line(paint('bold', t(key, p)));
      return choose(options, async () => {}, null);
    },

    async showWizardSummary({ projectObj, privateObj, envName, replacesPrivateEntry, gitExclude }) {
      line(paint('bold', t('wizard.summary.project')));
      line(visible(JSON.stringify(projectObj, null, 2)));
      line(paint('bold', t('wizard.summary.private')));
      line(visible(JSON.stringify(privateObj, null, 2)));
      if (replacesPrivateEntry) line(paint('yellow', t('wizard.summary.replaces', { env: envName })));
      line(t(`wizard.summary.exclude.${gitExclude}`));
    },

    interrupt,
  };
}

import { confirmLines, renderCheck } from './render.js';
import { auditScriptLines } from './render-audit.js';
import { safeT } from './sanitize.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Non-interactive UI driven by an answers file. Every missing or unexpected
 * answer is the safe choice: abort, do not delete, reject the host key, no secret.
 *
 * @param {{ range?: string, drift?: object, concurrent?: object, confirmDeletes?: boolean,
 *   confirmWord?: string, hostKeyFingerprint?: string, auditScript?: boolean,
 *   scanMode?: 'fast'|'deep' }} answers
 * @param {{ output: { write: (s: string) => unknown }, t: Function }} ctx
 */
export function createAnswersUi(answers, { output, t: rawT }) {
  // Paths are untrusted: every translation parameter is sanitized.
  const t = safeT(rawT);
  const drift = isObject(answers.drift) ? answers.drift : {};
  const concurrent = isObject(answers.concurrent) ? answers.concurrent : {};
  const pick = (map, path) => (Object.hasOwn(map, path) ? map[path] : undefined);

  return {
    async chooseRange() {
      return typeof answers.range === 'string' && answers.range !== '' ? answers.range : null;
    },
    async confirmHostKey({ fingerprint }) {
      return typeof answers.hostKeyFingerprint === 'string' && answers.hostKeyFingerprint === fingerprint;
    },
    async askSecret() {
      return null;
    },
    notice({ code, params = {} }) {
      output.write(`${t(`notice.${code}`, params)}\n`);
    },
    async showCheck(data) {
      output.write(renderCheck(data, rawT)); // renderCheck sanitizes itself
    },
    async resolveDrift(item, { options }) {
      const answer = pick(drift, item.path);
      return ['overwrite', 'skip'].includes(answer) && options.includes(answer) ? answer : 'abort';
    },
    async confirmDeletes() {
      return answers.confirmDeletes === true;
    },
    async askConfirmWord({ plan, target } = {}) {
      // The log of a non-interactive run shows what was confirmed and where.
      if (plan) for (const l of confirmLines({ plan, target }, rawT)) output.write(`${l}\n`);
      return typeof answers.confirmWord === 'string' ? answers.confirmWord : null;
    },
    async confirmAuditScript(arg) {
      // The output of a non-interactive run shows what was agreed to and where.
      for (const l of auditScriptLines(arg, rawT)) output.write(`${l}\n`);
      return answers.auditScript === true;
    },
    async chooseScanMode() {
      return answers.scanMode === 'fast' || answers.scanMode === 'deep' ? answers.scanMode : null;
    },
    // Downloading customer content needs a human at a terminal: never from an answers file.
    async confirmFetch() {
      return false;
    },
    async confirmFetchPaths() {
      return false;
    },
    async resolveConcurrentChange(item) {
      const answer = pick(concurrent, item.path);
      return answer === 'overwrite' || answer === 'skip' ? answer : 'abort';
    },
    async progress(event) {
      if (event.type === 'write' || event.type === 'delete') {
        output.write(`  ${t(`prompt.progress.${event.type}`, { path: event.path })}\n`);
      }
    },
    interrupt() {},
  };
}

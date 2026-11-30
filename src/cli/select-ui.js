import { IhadropError } from '../errors.js';
import { createAnswersUi } from './ui-answers.js';
import { createTtyUi } from './ui-tty.js';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * Picks the UI for a run. Human confirmation is the default and needs a real
 * terminal on both stdin and stdout; an answers file is accepted only for an
 * environment with `allowNonInteractive: true` (private config) or a local host.
 *
 * @param {{ envConfig: object, answersPath?: string, stdin: object, stdout: object,
 *   readFile: (p: string, enc: string) => Promise<string>, t: Function,
 *   color?: boolean, onInterrupt?: () => void }} p
 */
export async function selectUi({ envConfig, answersPath, stdin, stdout, readFile, t, color, onInterrupt }) {
  if (answersPath === undefined || answersPath === null) {
    if (stdin?.isTTY !== true || stdout?.isTTY !== true) throw new IhadropError('not-a-tty');
    return createTtyUi({ input: stdin, output: stdout, t, color, onInterrupt });
  }

  if (envConfig.allowNonInteractive !== true && !LOCAL_HOSTS.has(envConfig.host)) {
    throw new IhadropError('non-interactive-refused', { env: envConfig.name, host: envConfig.host });
  }
  let answers;
  try {
    answers = JSON.parse(await readFile(answersPath, 'utf8'));
  } catch (err) {
    throw new IhadropError('answers-invalid', { path: answersPath, detail: err?.message ?? String(err) });
  }
  if (answers === null || typeof answers !== 'object' || Array.isArray(answers)) {
    throw new IhadropError('answers-invalid', { path: answersPath, detail: 'top level must be an object' });
  }
  return createAnswersUi(answers, { output: stdout, t });
}

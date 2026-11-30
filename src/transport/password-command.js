import { spawn } from 'node:child_process';
import { IhadropError } from '../errors.js';

// passwordCommand: a program from the user's private config that prints the
// password. Started without a shell; stdin and stderr stay on the terminal so
// it can ask for its own master password. Only stdout is read, and neither it
// nor the password ever reaches a notice, an error or the run log.

const MAX_OUTPUT = 64 * 1024;
// After the command exits, a process it left behind (e.g. gpg-agent) may keep
// stdout open: wait this long for the rest of the output, then stop reading.
const EXIT_GRACE_MS = 500;
// A command killed for too much output gets SIGKILL if SIGTERM did not end it.
const KILL_AFTER_MS = 1000;

/**
 * Runs `argv` and returns the first line of its stdout (without a trailing \r).
 * @param {string[]} argv
 * @param {{ signal?: AbortSignal, graceMs?: number }} [opts]
 * @returns {Promise<{ ok: true, password: string }
 *   | { ok: false, reason: 'exit'|'missing'|'empty'|'error', code?: number, detail?: string }>}
 *   Throws IhadropError('aborted') when `signal` aborts (the command is killed).
 */
export function runPasswordCommand(argv, { signal, graceMs = EXIT_GRACE_MS } = {}) {
  if (signal?.aborted) return Promise.reject(new IhadropError('aborted'));
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let exit = null;
    let timer = null;
    let done = false;
    const settle = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(value);
    };
    const finish = () => {
      // Node stops watching `signal` once the child has exited; Ctrl+C also
      // reaches the command, which may end (SIGINT, exit 130) before ihadrop
      // sees its own SIGINT. Either way the user asked to stop.
      if (signal?.aborted || exit?.signal === 'SIGINT' || exit?.code === 130) {
        return settle(reject, new IhadropError('aborted'));
      }
      if (exit?.signal) return settle(resolve, { ok: false, reason: 'error', detail: `terminated by ${exit.signal}` });
      if (exit?.code !== 0) return settle(resolve, { ok: false, reason: 'exit', code: exit?.code });
      const password = Buffer.concat(chunks).toString('utf8').split('\n')[0].replace(/\r$/, '');
      if (password === '') return settle(resolve, { ok: false, reason: 'empty' });
      return settle(resolve, { ok: true, password });
    };

    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        shell: false, stdio: ['inherit', 'pipe', 'inherit'], signal, windowsHide: true,
      });
    } catch (err) {
      settle(resolve, { ok: false, reason: 'error', detail: err?.code ?? 'cannot start' });
      return;
    }
    child.on('error', (err) => {
      if (err?.name === 'AbortError') return settle(reject, new IhadropError('aborted'));
      if (err?.code === 'ENOENT') return settle(resolve, { ok: false, reason: 'missing' });
      return settle(resolve, { ok: false, reason: 'error', detail: err?.code ?? 'cannot start' });
    });
    child.stdout.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_OUTPUT) {
        chunks.length = 0;
        child.stdout.destroy();
        // not waiting for the exit: a command ignoring SIGTERM must not hang the run
        child.kill();
        setTimeout(() => child.kill('SIGKILL'), KILL_AFTER_MS).unref();
        settle(resolve, { ok: false, reason: 'error', detail: `output over ${MAX_OUTPUT / 1024} KiB` });
        return;
      }
      chunks.push(chunk);
    });
    child.stdout.on('error', () => {
      // a destroyed pipe after a kill; the exit decides
    });
    child.on('exit', (code, sig) => {
      if (done) return;
      exit = { code, signal: sig };
      timer = setTimeout(() => {
        child.stdout.destroy();
        finish();
      }, graceMs);
    });
    child.on('close', () => {
      if (exit !== null) finish();
    });
  });
}

/**
 * The password from `argv`, or null after a notice saying why there is none.
 * @param {{ argv: string[], target: string, ui: object, signal?: AbortSignal }} p
 * @returns {Promise<string|null>}
 */
export async function passwordFromCommand({ argv, target, ui, signal }) {
  const res = await runPasswordCommand(argv, { signal });
  if (res.ok) {
    ui.notice?.({ code: 'password-command-used', params: { target } });
    return res.password;
  }
  const params = { command: argv[0] };
  if (res.code !== undefined) params.code = res.code;
  if (res.detail !== undefined) params.detail = res.detail;
  ui.notice?.({ code: `password-command-${res.reason}`, params });
  return null;
}

// Write errors of a vanished terminal. They can arrive after main() has
// returned (a queued write failing after a hangup) and must not turn the
// process exit code into 1 with a stack trace.
const TERMINAL_GONE = new Set(['EPIPE', 'EIO']);

function onError(err) {
  if (!TERMINAL_GONE.has(err?.code)) throw err;
}

/**
 * Attaches permanent 'error' listeners to the output streams: EPIPE/EIO are
 * swallowed, any other error is rethrown (it surfaces as before).
 * @param {...import('node:stream').Writable} streams
 */
export function guardStreams(...streams) {
  for (const s of streams) s.on('error', onError);
}

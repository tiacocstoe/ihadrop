/**
 * Engine error. Carries a stable machine-readable code and params for the
 * CLI to translate; the engine never builds user-facing text itself.
 */
export class IhadropError extends Error {
  /**
   * @param {string} code
   * @param {object} [params]
   */
  constructor(code, params = {}) {
    super(code);
    this.name = 'IhadropError';
    this.code = code;
    this.params = params;
  }
}

/**
 * One-line technical detail of an error for reports. An IhadropError's
 * message is only its code, so its params are used: `op path: detail`
 * (transport) or `args: stderr` (git); otherwise the message.
 * @param {unknown} err
 * @returns {string}
 */
export function errorDetail(err) {
  if (err instanceof IhadropError) {
    const p = err.params ?? {};
    const where = [p.op, p.path ?? p.args].filter((v) => v !== undefined && v !== null && v !== '').join(' ');
    const what = p.detail ?? p.stderr;
    if (where && what !== undefined) return `${where}: ${what}`;
    if (what !== undefined) return String(what);
    return where || err.code;
  }
  return err?.message ?? String(err);
}

/**
 * @param {unknown} err
 * @returns {boolean} true for a Node fs "no such file or directory" error
 */
export function isEnoent(err) {
  return err?.code === 'ENOENT';
}

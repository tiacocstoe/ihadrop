/**
 * Terminal safety for untrusted text (paths, commit subjects, diffs, server
 * error details, manifest fields): C0 control characters, DEL, C1 control
 * characters and bidi controls are replaced with a visible escape (`\xHH`,
 * `\uHHHH` for bidi), so nothing from a repository or a server can drive the
 * terminal (colors, cursor moves, window title, clearing the screen) or
 * visually reorder text.
 */

// Bidi embedding/override (U+202A-202E) and isolate (U+2066-2069) controls.
const isBidi = (code) => (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);

function escapeWith(value, keepNewlineAndTab) {
  const text = String(value);
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0);
    const kept = keepNewlineAndTab && (code === 0x0a || code === 0x09);
    if (!kept && (code < 0x20 || (code >= 0x7f && code <= 0x9f))) {
      out += `\\x${code.toString(16).padStart(2, '0')}`;
    } else if (isBidi(code)) {
      out += `\\u${code.toString(16)}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * For multi-line text (diffs, stacks): newline and tab are kept.
 * @param {unknown} value
 * @returns {string}
 */
export function visible(value) {
  return escapeWith(value, true);
}

/**
 * For single-line fields (paths, subjects, ids, messages): newline and tab
 * are escaped too, so a value can never fake an extra line of output.
 * @param {unknown} value
 * @returns {string}
 */
export function visibleLine(value) {
  return escapeWith(value, false);
}

/**
 * Wraps a translate function so every string parameter is passed through
 * `visibleLine`. The templates themselves are trusted.
 * @param {(key: string, params?: object) => string} t
 */
export function safeT(t) {
  return (key, params) => {
    if (params === undefined || params === null) return t(key, params);
    const clean = {};
    for (const [k, v] of Object.entries(params)) clean[k] = typeof v === 'string' ? visibleLine(v) : v;
    return t(key, clean);
  };
}

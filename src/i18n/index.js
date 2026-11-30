import en from './en.js';
import pl from './pl.js';

const catalogs = { en, pl };

/**
 * Picks the UI language: configLang, then LC_ALL, LC_MESSAGES, LANGUAGE (its
 * first entry), LANG. The first value that is set decides; anything not
 * starting with "pl" means English.
 * @param {{ configLang?: string, env: object }} opts
 * @returns {'en'|'pl'}
 */
export function detectLang({ configLang, env }) {
  const language = (env.LANGUAGE ?? '').split(':')[0];
  const value = configLang || env.LC_ALL || env.LC_MESSAGES || language || env.LANG || '';
  return value.toLowerCase().startsWith('pl') ? 'pl' : 'en';
}

/**
 * @param {'en'|'pl'} lang
 * @returns {(key: string, params?: object) => string}
 *   Missing key in the language falls back to en, missing in en returns the key.
 */
export function createT(lang) {
  return (key, params = {}) => {
    const template = catalogs[lang]?.[key] ?? catalogs.en[key] ?? key;
    return template.replace(/\{(\w+)\}/g, (match, name) =>
      Object.hasOwn(params, name) ? String(params[name]) : match,
    );
  };
}

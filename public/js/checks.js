/**
 * What counts as a valid form entry.
 *
 * Each check returns `null` for a usable value, or a short reason to show the
 * user. The forms and the server's API both use this file, so it must stay
 * free of DOM and Node APIs. Surrounding spaces are ignored: callers trim.
 */

export const MAX_PROFILE_NAME = 40;
/** For what is searched for, which HEOS limits, and for the name of a saved search. */
export const MAX_SEARCH_TEXT = 128;
export const MAX_SEARCH_SOURCES = 50;

const trimmed = (value) => (typeof value === 'string' ? value.trim() : '');

/** `URL.canParse`, which older tablets do not have. */
const parses = (url) => {
  try {
    return Boolean(new URL(url));
  } catch {
    return false;
  }
};

export const checkNotBlank = (value, reason = 'Enter a name') => (trimmed(value) ? null : reason);

/** @param {{name: string}[]} others the profiles the name must not clash with, ignoring letter case */
export function checkProfileName(value, others = []) {
  const name = trimmed(value);
  if (!name) return 'Enter a name';
  if (name.length > MAX_PROFILE_NAME) return `Names can be at most ${MAX_PROFILE_NAME} characters`;
  const lower = name.toLowerCase();
  return others.some((other) => other.name.toLowerCase() === lower) ? 'A profile with that name already exists' : null;
}

const HOST_LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/i;

const isIPv4 = (host) => {
  const parts = host.split('.');
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
};

/** An IP address or hostname on its own: no scheme, port or path. */
export function checkHost(value) {
  const host = trimmed(value);
  if (!host) return 'Enter an address';
  const reason = 'Enter only an IP address or hostname, such as 192.168.1.50';
  if (host.includes(':')) return parses(`http://[${host}]/`) ? null : reason;
  // Digits and dots can only be meant as IPv4, so "192.168.1" is a typo and not a hostname.
  if (/^[\d.]+$/.test(host)) return isIPv4(host) ? null : reason;
  return host.length <= 253 && host.split('.').every((label) => HOST_LABEL.test(label)) ? null : reason;
}

export function checkStreamUrl(value) {
  const url = trimmed(value);
  if (!url) return 'Enter a web address';
  // The URL parser repairs "http:example.com"; a speaker may not.
  return /^https?:\/\//i.test(url) && parses(url) ? null : 'Enter a full address starting with http:// or https://';
}

export function checkEmail(value) {
  const email = trimmed(value);
  if (!email) return 'Enter your email address';
  return /^[^\s@]+@[^\s@]+$/.test(email) ? null : 'Enter a full email address';
}

/**
 * The voice for a typed announcement. Optional: leaving it out or blank means
 * the server's default voice.
 *
 * @param {{id: string}[]} voices the voices the server offers
 */
export function checkVoice(value, voices) {
  if (value === undefined || value === null) return null;
  const reason = 'That voice is not available. Choose another one.';
  if (typeof value !== 'string') return reason;
  const id = trimmed(value);
  return !id || voices.some((voice) => voice.id === id) ? null : reason;
}

/** What a query and a saved search's name have in common. Characters are counted as people see them, so an emoji is one. */
function checkSearchText(value, blank, subject) {
  const text = trimmed(value);
  if (!text) return blank;
  if ([...text].length > MAX_SEARCH_TEXT) return `${subject} can be at most ${MAX_SEARCH_TEXT} characters`;
  return /\p{Cc}/u.test(text) ? `${subject} cannot contain line breaks or other control characters` : null;
}

export const checkSearchQuery = (value) => checkSearchText(value, 'Enter something to search for', 'A search');

/** @param {{name: string}[]} others the saved searches the name must not clash with, ignoring letter case */
export function checkSearchName(value, others = []) {
  const reason = checkSearchText(value, 'Enter a name', 'A name');
  if (reason) return reason;
  const lower = trimmed(value).toLowerCase();
  return others.some((other) => other.name.toLowerCase() === lower) ? 'A saved search with that name already exists' : null;
}

/** The sources a saved search covers: `null` for every source, or a list of `{sid, name}`. */
export function checkSearchSources(value) {
  if (value === null) return null;
  if (!Array.isArray(value) || !value.length) return 'Choose at least one source';
  if (value.length > MAX_SEARCH_SOURCES) return `Choose at most ${MAX_SEARCH_SOURCES} sources`;
  if (!value.every((source) => Number.isSafeInteger(source?.sid) && trimmed(source.name))) return 'Each source needs an id and a name';
  return new Set(value.map(({ sid }) => sid)).size === value.length ? null : 'A source can only be chosen once';
}

/**
 * What counts as a valid form entry.
 *
 * Each check returns `null` for a usable value, or a short reason to show the
 * user. The forms and the server's API both use this file, so it must stay
 * free of DOM and Node APIs. Surrounding spaces are ignored: callers trim.
 */

export const MAX_PROFILE_NAME = 40;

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

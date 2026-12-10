/** Runtime configuration, all overridable through the environment. */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const bool = (value, fallback = false) => {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
};

/** The most silence an announcement setting may add: a typo should not make every announcement minutes long. */
const MAX_SETTING_MS = 10_000;

/**
 * Read a whole number of milliseconds, 0 to 10 000.
 *
 * Unset gives `undefined`, meaning "use the default". So does a value that is
 * not valid, after a warning, so a typo in the service file leaves
 * announcements working rather than stopping the server.
 *
 * @param {string|undefined} raw
 * @param {string} name the environment variable, for the warning
 * @returns {number|undefined}
 */
export function parseMsSetting(raw, name) {
  if (raw === undefined || raw === '') return undefined;
  const text = String(raw).trim();
  const value = /^\d+$/.test(text) ? Number(text) : NaN;
  if (Number.isInteger(value) && value <= MAX_SETTING_MS) return value;
  console.warn(`[heos] Ignoring ${name}=${JSON.stringify(raw)}: expected whole milliseconds from 0 to ${MAX_SETTING_MS}; using the default`);
  return undefined;
}

export const config = {
  /** HTTP port for the web UI and REST API. */
  port: Number(process.env.PORT ?? 3000),
  host: process.env.HOST ?? '0.0.0.0',
  /** Skip discovery and connect straight to this speaker. */
  heosHost: process.env.HEOS_HOST || null,
  heosPort: Number(process.env.HEOS_PORT ?? 1255),
  /** Force the built-in simulator instead of looking for hardware. */
  mock: bool(process.env.HEOS_MOCK),
  /** Fall back to the simulator when no speaker answers discovery. */
  mockFallback: bool(process.env.HEOS_MOCK_FALLBACK, true),
  discoveryTimeout: Number(process.env.HEOS_DISCOVERY_TIMEOUT ?? 5000),
  /**
   * Origin the *speakers* fetch announcement audio from, e.g.
   * `http://192.168.1.20:3000`. Worked out from the HEOS connection when unset;
   * set it when this server sits behind NAT, Docker or a reverse proxy. Must be
   * plain http — HEOS devices reject certificates they do not know.
   */
  publicUrl: (process.env.HEOS_PUBLIC_URL || '').replace(/\/+$/, '') || null,
  /** Speech synthesis for announcements. */
  tts: {
    /** auto | say | espeak | sapi | command | tone | none */
    engine: (process.env.HEOS_TTS_ENGINE || 'auto').toLowerCase(),
    /** Shell command that reads $HEOS_TTS_TEXT_FILE and writes a WAV to $HEOS_TTS_OUTPUT. */
    command: process.env.HEOS_TTS_COMMAND || null,
    voice: process.env.HEOS_TTS_VOICE || null,
  },
  /** Announcement playback. Unset values fall back to the announcer's defaults. */
  announce: {
    /** Silence before each WAV announcement, in ms (default 750). */
    leadMs: parseMsSetting(process.env.HEOS_ANNOUNCE_LEAD_MS, 'HEOS_ANNOUNCE_LEAD_MS'),
    /** Silence after each WAV announcement, in ms (default 1000). */
    tailMs: parseMsSetting(process.env.HEOS_ANNOUNCE_TAIL_MS, 'HEOS_ANNOUNCE_TAIL_MS'),
    /** Log a timeline of each announcement, for diagnosing playback on real speakers. */
    debug: bool(process.env.HEOS_ANNOUNCE_DEBUG),
  },
  /** Where profiles, approvals and the verdict cache are kept. */
  dataDir: process.env.HEOS_DATA_DIR || path.join(projectRoot, 'data'),
  /** Explicit-content checker: auto (mock on the simulator, online otherwise) | online | mock | none */
  contentCheck: (process.env.HEOS_CONTENT_CHECK || 'auto').toLowerCase(),
  /** Optional HEOS account credentials, used to unlock streaming services. */
  account: {
    username: process.env.HEOS_USERNAME || null,
    password: process.env.HEOS_PASSWORD || null,
  },
};

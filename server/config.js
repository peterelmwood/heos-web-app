/** Runtime configuration, all overridable through the environment. */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const bool = (value, fallback = false) => {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
};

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

/**
 * Text-to-speech for announcements, using whatever the host already has.
 *
 * No cloud service and no API key: macOS ships `say`, Windows ships SAPI, and
 * Linux gets eSpeak NG from its package manager. Anything else — Piper, a
 * cloud voice, a script of your own — plugs in through `HEOS_TTS_COMMAND`.
 *
 * The text to speak is always handed to the engine in a file, never on a
 * command line, so nothing a user types can be interpreted as an option or as
 * shell syntax.
 */

import { execFile } from 'node:child_process';
import { access, constants, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { encodeWav, parseWav } from './wav.js';

const SYNTH_TIMEOUT_MS = 30_000;

/** Reads the text and writes the WAV named by two environment variables. */
const SAPI_SCRIPT = [
  'Add-Type -AssemblyName System.Speech;',
  '$voice = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
  'if ($env:HEOS_TTS_VOICE) { $voice.SelectVoice($env:HEOS_TTS_VOICE) }',
  '$voice.SetOutputToWaveFile($env:HEOS_TTS_OUTPUT);',
  '$voice.Speak([System.IO.File]::ReadAllText($env:HEOS_TTS_TEXT_FILE));',
  '$voice.Dispose();',
].join(' ');

/**
 * The engines we know how to drive. `args` receives the text file, the output
 * path and the configured voice, and returns an argv — never a shell string.
 */
const ENGINES = {
  say: {
    label: 'macOS voice',
    platforms: ['darwin'],
    binaries: ['say'],
    // 16-bit little-endian PCM: the one WAV flavour every HEOS model accepts.
    args: ({ textFile, outFile, voice }) => [
      '-o', outFile, '--data-format=LEI16@22050', ...(voice ? ['-v', voice] : []), '-f', textFile,
    ],
  },
  espeak: {
    label: 'eSpeak NG',
    platforms: ['linux', 'darwin', 'win32', 'freebsd', 'openbsd'],
    binaries: ['espeak-ng', 'espeak'],
    args: ({ textFile, outFile, voice }) => ['-w', outFile, ...(voice ? ['-v', voice] : []), '-f', textFile],
  },
  sapi: {
    label: 'Windows voice',
    platforms: ['win32'],
    binaries: ['powershell.exe', 'pwsh.exe'],
    args: () => ['-NoProfile', '-NonInteractive', '-Command', SAPI_SCRIPT],
  },
};

/** Preferred engine order per platform when nothing is configured. */
const AUTO_ORDER = {
  darwin: ['say', 'espeak'],
  win32: ['sapi', 'espeak'],
};

/** Locate an executable on PATH without spawning anything. */
async function findOnPath(names, env) {
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}

function run(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: SYNTH_TIMEOUT_MS, windowsHide: true, ...options }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message).trim().split('\n').pop();
        reject(new Error(`Speech engine failed: ${detail}`));
      } else {
        resolve();
      }
    });
  });
}

/**
 * Collapse whitespace, drop control characters, and enforce the length limit.
 * Throws a 400-style error for text that cannot be announced.
 */
export function normaliseText(text, maxLength = 500) {
  const clean = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) throw Object.assign(new Error('There is nothing to announce'), { statusCode: 400 });
  if (clean.length > maxLength) {
    throw Object.assign(new Error(`Announcements are limited to ${maxLength} characters`), { statusCode: 400 });
  }
  return clean;
}

/**
 * A stand-in voice for the simulator: a two-note chime, then one soft pulse per
 * word so the clip lasts about as long as the sentence would. It lets the demo
 * and the tests exercise the whole announcement path on a machine with no
 * speech engine. It is never chosen automatically for real speakers.
 */
export function placeholderSpeech(text) {
  const sampleRate = 22_050;
  const words = Math.min(40, Math.max(1, text.split(' ').length));
  const notes = [
    { hz: 880, seconds: 0.22, gain: 0.5 },
    { hz: 660, seconds: 0.3, gain: 0.5 },
    { hz: 0, seconds: 0.12, gain: 0 },
    ...Array.from({ length: words }, (_, index) => ({ hz: 190 + ((index * 37) % 90), seconds: 0.11, gain: 0.22 })),
  ];
  const total = Math.round(notes.reduce((sum, note) => sum + note.seconds, 0) * sampleRate);
  const samples = new Int16Array(total);
  let cursor = 0;
  for (const note of notes) {
    const length = Math.round(note.seconds * sampleRate);
    for (let i = 0; i < length && cursor < total; i += 1, cursor += 1) {
      // Fade each note in and out so the pulses do not click.
      const envelope = Math.min(1, i / 220, (length - i) / 220);
      samples[cursor] = Math.round(Math.sin((2 * Math.PI * note.hz * i) / sampleRate) * note.gain * envelope * 32_767);
    }
  }
  return encodeWav(samples, sampleRate);
}

export class Tts {
  /**
   * @param {object} [options]
   * @param {string} [options.preference] auto | say | espeak | sapi | command | tone | none
   * @param {string|null} [options.command] custom shell command (`HEOS_TTS_COMMAND`)
   * @param {string|null} [options.voice] engine-specific voice name
   */
  constructor({ preference = 'auto', command = null, voice = null, platform = process.platform, env = process.env } = {}) {
    this.preference = preference || 'auto';
    this.command = command;
    this.voice = voice;
    this.platform = platform;
    this.env = env;
    this.detected = undefined;
  }

  /** Find a real engine once; the answer does not change while we run. */
  async #detect() {
    if (this.detected !== undefined) return this.detected;
    this.detected = null;

    if (this.preference === 'none' || this.preference === 'tone') return this.detected;
    if (this.command && ['auto', 'command'].includes(this.preference)) {
      this.detected = { id: 'command', label: 'Custom speech command' };
      return this.detected;
    }

    const candidates = this.preference === 'auto' ? AUTO_ORDER[this.platform] ?? ['espeak'] : [this.preference];
    for (const id of candidates) {
      const engine = ENGINES[id];
      if (!engine || !engine.platforms.includes(this.platform)) continue;
      const binary = await findOnPath(engine.binaries, this.env);
      if (binary) {
        this.detected = { id, label: engine.label, binary };
        break;
      }
    }
    return this.detected;
  }

  /**
   * Which engine would speak right now.
   *
   * @param {object} [options]
   * @param {boolean} [options.allowPlaceholder] fall back to the chime stand-in
   *   (only ever true while talking to the simulator)
   * @returns {Promise<{id: string, label: string, placeholder: boolean} | null>}
   */
  async engine({ allowPlaceholder = false } = {}) {
    const real = await this.#detect();
    if (real) return { id: real.id, label: real.label, placeholder: false };
    if (this.preference === 'tone' || (allowPlaceholder && this.preference === 'auto')) {
      return { id: 'tone', label: 'Placeholder chime', placeholder: true };
    }
    return null;
  }

  /**
   * Turn text into a WAV file.
   *
   * @param {string} text already normalised
   * @returns {Promise<Buffer>}
   */
  async synthesize(text, { allowPlaceholder = false } = {}) {
    const engine = await this.engine({ allowPlaceholder });
    if (!engine) {
      throw Object.assign(new Error('No speech engine is available on this server'), { statusCode: 503 });
    }
    if (engine.id === 'tone') return placeholderSpeech(text);

    const dir = await mkdtemp(path.join(tmpdir(), 'heos-tts-'));
    const textFile = path.join(dir, 'announcement.txt');
    const outFile = path.join(dir, 'announcement.wav');
    try {
      await writeFile(textFile, `${text}\n`, { encoding: 'utf8', mode: 0o600 });
      const env = {
        ...this.env,
        HEOS_TTS_TEXT_FILE: textFile,
        HEOS_TTS_OUTPUT: outFile,
        ...(this.voice ? { HEOS_TTS_VOICE: this.voice } : {}),
      };

      if (engine.id === 'command') {
        // The operator's own command line, so a shell is intended here. The
        // announcement text still only reaches it through the file.
        await run(this.command, [], { shell: true, env });
      } else {
        const definition = ENGINES[engine.id];
        await run(this.detected.binary, definition.args({ textFile, outFile, voice: this.voice }), { env });
      }

      const audio = await readFile(outFile).catch(() => null);
      if (!audio || !parseWav(audio)?.durationMs) {
        throw new Error(`${engine.label} did not produce a playable WAV file`);
      }
      return audio;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

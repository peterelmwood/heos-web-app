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

import { parseEspeakVoices, parseSapiVoices, parseSayVoices, voicesInLanguage } from './voices.js';
import { encodeWav, parseWav } from './wav.js';

const SYNTH_TIMEOUT_MS = 30_000;
/** Listing speaks nothing, so it is quick or it is stuck; the Announce tab waits for it. */
const LIST_TIMEOUT_MS = 10_000;
/** How long to leave an engine alone after it failed to list its voices. */
const LIST_RETRY_MS = 60_000;

/** Reads the text and writes the WAV named by two environment variables. */
const SAPI_SCRIPT = [
  'Add-Type -AssemblyName System.Speech;',
  '$voice = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
  // Left to itself PowerShell carries on after this fails, and speaks in the default voice.
  'if ($env:HEOS_TTS_VOICE) { try { $voice.SelectVoice($env:HEOS_TTS_VOICE) } catch {',
  '[Console]::Error.WriteLine(\'The voice "\' + $env:HEOS_TTS_VOICE + \'" is not installed\'); exit 1 } }',
  '$voice.SetOutputToWaveFile($env:HEOS_TTS_OUTPUT);',
  '$voice.Speak([System.IO.File]::ReadAllText($env:HEOS_TTS_TEXT_FILE));',
  '$voice.Dispose();',
].join(' ');

/** Prints one line per installed voice: its name, a tab, its culture. */
const SAPI_LIST_SCRIPT = [
  '$ErrorActionPreference = \'Stop\';',
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false;',
  'Add-Type -AssemblyName System.Speech;',
  '$voice = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
  'foreach ($entry in $voice.GetInstalledVoices()) { if ($entry.Enabled) {',
  '[Console]::WriteLine($entry.VoiceInfo.Name + [char]9 + $entry.VoiceInfo.Culture.Name) } }',
  '$voice.Dispose();',
].join(' ');

/**
 * The engines we know how to drive. `args` receives the text file, the output
 * path and the voice to use, and returns an argv — never a shell string.
 * `listArgs` is the argv that prints the engine's voices, and `parseVoices`
 * reads what it printed.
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
    listArgs: ['-v', '?'],
    parseVoices: parseSayVoices,
  },
  espeak: {
    label: 'eSpeak NG',
    platforms: ['linux', 'darwin', 'win32', 'freebsd', 'openbsd'],
    binaries: ['espeak-ng', 'espeak'],
    args: ({ textFile, outFile, voice }) => ['-w', outFile, ...(voice ? ['-v', voice] : []), '-f', textFile],
    listArgs: ['--voices'],
    parseVoices: parseEspeakVoices,
  },
  sapi: {
    label: 'Windows voice',
    platforms: ['win32'],
    binaries: ['powershell.exe', 'pwsh.exe'],
    args: () => ['-NoProfile', '-NonInteractive', '-Command', SAPI_SCRIPT],
    listArgs: ['-NoProfile', '-NonInteractive', '-Command', SAPI_LIST_SCRIPT],
    parseVoices: parseSapiVoices,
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

/** Run a program and resolve to what it printed. */
function run(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: SYNTH_TIMEOUT_MS, windowsHide: true, ...options }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message).trim().split('\n').pop();
        reject(new Error(`Speech engine failed: ${detail}`));
      } else {
        resolve(stdout);
      }
    });
  });
}

/** Ask an engine for every voice it has. */
async function listEngineVoices({ id, binary }, env) {
  const { listArgs, parseVoices } = ENGINES[id];
  return parseVoices(await run(binary, listArgs, { env, timeout: LIST_TIMEOUT_MS }));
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
   * @param {string|null} [options.voice] engine-specific voice name, used when none is chosen
   * @param {import('./voices.js').Voice[]|null} [options.voices] the voices to offer; null asks the engine
   * @param {string} [options.language] only voices in this language are offered when the engine is asked
   * @param {typeof listEngineVoices} [options.listVoices] how to ask it
   * @param {number} [options.listRetryMs]
   */
  constructor({
    preference = 'auto',
    command = null,
    voice = null,
    voices = null,
    language = Intl.DateTimeFormat().resolvedOptions().locale,
    platform = process.platform,
    env = process.env,
    listVoices = listEngineVoices,
    listRetryMs = LIST_RETRY_MS,
  } = {}) {
    this.preference = preference || 'auto';
    this.command = command;
    this.voice = voice;
    this.configuredVoices = voices;
    this.language = language;
    this.platform = platform;
    this.env = env;
    this.listVoices = listVoices;
    this.listRetryMs = listRetryMs;
    /** @type {Promise<{id: string, label: string, binary?: string} | null> | null} */
    this.detection = null;
    /** @type {Promise<import('./voices.js').Voice[]> | null} */
    this.listing = null;
  }

  /** Find a real engine once, shared by all callers; the answer does not change while we run. */
  #detect() {
    this.detection ??= this.#findEngine();
    return this.detection;
  }

  async #findEngine() {
    if (this.preference === 'none' || this.preference === 'tone') return null;
    if (this.command && ['auto', 'command'].includes(this.preference)) {
      return { id: 'command', label: 'Custom speech command' };
    }

    const candidates = this.preference === 'auto' ? AUTO_ORDER[this.platform] ?? ['espeak'] : [this.preference];
    for (const id of candidates) {
      const engine = ENGINES[id];
      if (!engine || !engine.platforms.includes(this.platform)) continue;
      const binary = await findOnPath(engine.binaries, this.env);
      if (binary) return { id, label: engine.label, binary };
    }
    return null;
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
   * The voices there are to choose from: none when there is no choice to make.
   *
   * @returns {Promise<import('./voices.js').Voice[]>}
   */
  async voices() {
    const engine = await this.#detect();
    if (!engine) return [];
    const voices = this.configuredVoices ?? (engine.id === 'command' ? [] : await this.#askEngine(engine));
    return voices.length > 1 ? voices : [];
  }

  /**
   * Ask once and share the answer, as listing can take a second. A failure
   * means "no choice" rather than "no speech". It is held only for a while,
   * because the page asks several times during an announcement.
   */
  #askEngine(engine) {
    this.listing ??= this.listVoices(engine, this.env).then(
      (voices) => voicesInLanguage(voices, this.language),
      (err) => {
        console.warn(`[heos] Could not list the voices of ${engine.label}, so only its default is offered: ${err.message}`);
        setTimeout(() => {
          this.listing = null;
        }, this.listRetryMs).unref();
        return [];
      },
    );
    return this.listing;
  }

  /**
   * Turn text into a WAV file.
   *
   * @param {string} text already normalised
   * @param {object} [options]
   * @param {boolean} [options.allowPlaceholder]
   * @param {string|null} [options.voice] a voice id from `voices()`; the configured voice when not given.
   *   Callers must check it against that list: a custom command may use it in a shell.
   * @returns {Promise<Buffer>}
   */
  async synthesize(text, { allowPlaceholder = false, voice = null } = {}) {
    const engine = await this.engine({ allowPlaceholder });
    if (!engine) {
      throw Object.assign(new Error('No speech engine is available on this server'), { statusCode: 503 });
    }
    if (engine.id === 'tone') return placeholderSpeech(text);

    const speaker = voice || this.voice;
    const dir = await mkdtemp(path.join(tmpdir(), 'heos-tts-'));
    const textFile = path.join(dir, 'announcement.txt');
    const outFile = path.join(dir, 'announcement.wav');
    try {
      await writeFile(textFile, `${text}\n`, { encoding: 'utf8', mode: 0o600 });
      const env = {
        ...this.env,
        HEOS_TTS_TEXT_FILE: textFile,
        HEOS_TTS_OUTPUT: outFile,
        ...(speaker ? { HEOS_TTS_VOICE: speaker } : {}),
      };

      if (engine.id === 'command') {
        // The operator's own command line, so a shell is intended here. The
        // announcement text still only reaches it through the file.
        await run(this.command, [], { shell: true, env });
      } else {
        const definition = ENGINES[engine.id];
        const { binary } = await this.#detect();
        await run(binary, definition.args({ textFile, outFile, voice: speaker }), { env });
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

/**
 * Short-lived storage for announcement audio.
 *
 * A HEOS speaker plays an announcement by fetching it over HTTP, so each clip
 * has to exist as a file this server can hand out for a minute or two. Clips
 * live in a private temp directory under random names, are deleted shortly
 * after they have played, and the directory goes away with the process.
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { parseWav } from './wav.js';

/** `<uuid>.<ext>` — the only shape of name this store ever serves. */
const CLIP_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(wav|mp3|m4a|flac)$/;

export class ClipStore {
  constructor() {
    this.dir = null;
    /** @type {Map<string, {name: string, contentType: string, bytes: number, durationMs: number|null, timer: NodeJS.Timeout|null}>} */
    this.clips = new Map();
  }

  async #ensureDir() {
    if (!this.dir) this.dir = await mkdtemp(path.join(tmpdir(), 'heos-announce-'));
    return this.dir;
  }

  /**
   * Store a clip.
   *
   * @param {Buffer} buffer the audio file
   * @param {{kind: string, extension: string, contentType: string}} format from `sniffAudio`
   */
  async add(buffer, format) {
    const dir = await this.#ensureDir();
    const name = `${randomUUID()}.${format.extension}`;
    await writeFile(path.join(dir, name), buffer, { mode: 0o600 });
    const clip = {
      name,
      contentType: format.contentType,
      bytes: buffer.length,
      // Only WAV states its own length; for anything else the announcer waits
      // for the player to report that it stopped.
      durationMs: format.kind === 'wav' ? parseWav(buffer)?.durationMs ?? null : null,
      timer: null,
    };
    this.clips.set(name, clip);
    return clip;
  }

  /**
   * Look a clip up for serving. Anything that is not a name this store issued
   * is refused before it gets near the filesystem.
   */
  get(name) {
    if (typeof name !== 'string' || !CLIP_NAME.test(name)) return null;
    return this.clips.get(name) ?? null;
  }

  /** Delete a clip now, or after `delayMs` so a slow speaker can finish reading it. */
  remove(name, delayMs = 0) {
    const clip = this.clips.get(name);
    if (!clip) return;
    clearTimeout(clip.timer);
    const drop = () => {
      this.clips.delete(name);
      unlink(path.join(this.dir, name)).catch(() => {
        /* already gone */
      });
    };
    if (delayMs > 0) {
      clip.timer = setTimeout(drop, delayMs);
      clip.timer.unref?.();
    } else {
      drop();
    }
  }

  async dispose() {
    for (const clip of this.clips.values()) clearTimeout(clip.timer);
    this.clips.clear();
    if (this.dir) await rm(this.dir, { recursive: true, force: true }).catch(() => {});
    this.dir = null;
  }
}

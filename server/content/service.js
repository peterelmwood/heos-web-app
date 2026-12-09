/**
 * ContentService: the one place that answers "what may a kid see or play?".
 *
 * Verdict order: parent approval, then the title label, then the cached
 * catalogue verdict. Unrated songs are looked up on demand via `check()`.
 *
 * Persisted documents (plain objects keyed by key):
 *   cacheFile:     { verdicts: { [songKey]: { verdict: 'clean'|'explicit'|'unknown', checkedAt: ms } } }
 *   approvalsFile: { approvals: { [approvalKey]: { label: string, kind: 'song'|'album'|'station', approvedAt: ms } } }
 *
 * Emits `'verdicts'` with `{ keys }` after a `check()` stores new verdicts.
 */

import { EventEmitter } from 'node:events';

import { CatalogueUnavailable } from './catalogues.js';
import { artistNames, normAlbum, normTitle, songKey, songOf, titleLabel } from './normalise.js';

const UNKNOWN_RETRY_MS = 30 * 24 * 60 * 60 * 1000;

const isAlbum = (item) => item?.type === 'album';
const isStation = (item) => item?.type === 'station';
const isInput = (item) => Boolean(item?.playableInput) || item?.type === 'media_input';
// Browse songs say `song`; queue items carry no type at all.
const isSong = (item) => item?.type === 'song' || item?.type === undefined;

/** Album key shares the artist normalisation used by `songKey`. */
const albumKey = (artist, album) => `album:${artistNames(artist)[0] ?? ''}|${normAlbum(album)}`;

export class ContentService extends EventEmitter {
  #checker;
  #now;
  #inflight = new Map();

  constructor({ checker, cacheFile, approvalsFile, now = Date.now }) {
    super();
    this.#checker = checker;
    this.cacheFile = cacheFile;
    this.approvalsFile = approvalsFile;
    this.#now = now;
  }

  async load() {
    await Promise.all([this.cacheFile.load(), this.approvalsFile.load()]);
  }

  get #verdicts() {
    return this.cacheFile.value.verdicts ?? {};
  }

  get #approvals() {
    return this.approvalsFile.value.approvals ?? {};
  }

  /** @returns {'clean'|'explicit'|'unknown'|null} null means "needs a lookup" */
  rating(item) {
    const label = titleLabel(songOf(item).title);
    if (label) return label;
    const entry = this.#verdicts[songKey(songOf(item))];
    if (!entry) return null;
    if (entry.verdict === 'unknown' && this.#now() - entry.checkedAt > UNKNOWN_RETRY_MS) return null;
    return entry.verdict;
  }

  approvalKeyFor(item) {
    if (isAlbum(item)) return albumKey(item.artist, item.name);
    if (isStation(item)) return `station:${normTitle(item.name)}`;
    return `song:${songKey(songOf(item))}`;
  }

  isApproved(item) {
    const approvals = this.#approvals;
    if (approvals[this.approvalKeyFor(item)]) return true;
    if (isSong(item)) {
      const { artist, album } = songOf(item);
      if (normAlbum(album) && approvals[albumKey(artist, album)]) return true;
    }
    return false;
  }

  /** @returns {'allowed'|'blocked'|'checking'} */
  kidStatus(item) {
    if (isInput(item)) return 'allowed';
    if (this.isApproved(item)) return 'allowed';
    if (isStation(item)) return 'blocked';
    if (isAlbum(item)) return titleLabel(item.name) === 'explicit' ? 'blocked' : 'allowed';
    if (!isSong(item)) return 'allowed';
    const rating = this.rating(item);
    if (rating === null) return 'checking';
    return rating === 'clean' ? 'allowed' : 'blocked';
  }

  /**
   * Look up every song without a rating. Keys already being looked up by
   * another call are awaited rather than asked again.
   * @param {object[]} items
   * @param {{priority?: string}} [options]
   */
  async check(items, { priority } = {}) {
    const mine = new Map();
    const waiting = [];
    for (const item of items) {
      if (!isSong(item) || isInput(item) || this.rating(item) !== null) continue;
      const key = songKey(songOf(item));
      if (mine.has(key)) continue;
      if (this.#inflight.has(key)) {
        waiting.push(this.#inflight.get(key));
        continue;
      }
      mine.set(key, songOf(item));
    }

    if (mine.size) {
      const batch = this.#lookupBatch(mine, priority);
      for (const key of mine.keys()) this.#inflight.set(key, batch.catch(() => {}));
      try {
        await batch;
      } finally {
        for (const key of mine.keys()) this.#inflight.delete(key);
      }
    }
    await Promise.all(waiting);
  }

  async #lookupBatch(songs, priority) {
    const settled = await Promise.allSettled(
      [...songs.values()].map((song) => this.#checker.lookup(song, { priority })),
    );
    const stored = [];
    let failure = null;
    [...songs.keys()].forEach((key, index) => {
      const result = settled[index];
      if (result.status === 'fulfilled') stored.push([key, result.value]);
      else if (!(result.reason instanceof CatalogueUnavailable)) failure ??= result.reason;
    });
    if (stored.length) {
      const checkedAt = this.#now();
      await this.cacheFile.update((doc) => {
        doc.verdicts ??= {};
        for (const [key, verdict] of stored) doc.verdicts[key] = { verdict, checkedAt };
      });
      this.emit('verdicts', { keys: stored.map(([key]) => key) });
    }
    if (failure) throw failure;
  }

  /** @returns {Promise<{key: string, label: string, kind: 'song'|'album'|'station'}>} */
  async approve(item) {
    const key = this.approvalKeyFor(item);
    const kind = isAlbum(item) ? 'album' : isStation(item) ? 'station' : 'song';
    const { artist, title } = songOf(item);
    const dash = (name) => (artist ? `${name} — ${artist}` : name);
    const label = kind === 'station' ? String(item.name ?? '') : dash(title);
    await this.approvalsFile.update((doc) => {
      doc.approvals ??= {};
      doc.approvals[key] = { label, kind, approvedAt: this.#now() };
    });
    return { key, label, kind };
  }

  /** @returns {Promise<boolean>} true if something was removed */
  async unapprove(key) {
    if (!this.#approvals[key]) return false;
    await this.approvalsFile.update((doc) => { delete doc.approvals?.[key]; });
    return true;
  }

  listApprovals() {
    return Object.entries(this.#approvals).map(([key, { label, kind }]) => ({ key, label, kind }));
  }
}

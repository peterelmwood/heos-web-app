/**
 * ContentService: the one place that answers "what may a kid see or play?".
 *
 * Verdict order: parent approval, then the title label, then the cached
 * catalogue verdict. Unrated songs are looked up on demand via `check()`.
 *
 * Persisted documents (plain objects keyed by key):
 *   cacheFile:     { verdicts: { [songKey]: { verdict: 'clean'|'explicit'|'unknown', checkedAt: ms } } }
 *   approvalsFile: { approvals: { [approvalKey]: { label: string, kind: 'song'|'album'|'station', approvedAt: ms } } }
 *   approvalKey:   `song:<songKey>|<title label>|<album label>`, `album:<artist>|<album>|<label>`
 *                  or `station:<name>`, where a label is the edition label ('clean', 'explicit' or '').
 *
 * Emits `'verdicts'` with `{ keys }` as verdicts are stored. Each verdict is
 * stored as soon as its lookup finishes; lookups that finish together are
 * stored and emitted together.
 */

import { EventEmitter } from 'node:events';

import { CatalogueUnavailable } from './catalogues.js';
import { artistNames, normAlbum, normTitle, songKey, songOf, titleLabel } from './normalise.js';

const VERDICTS = ['clean', 'explicit', 'unknown'];
const UNKNOWN_RETRY_MS = 30 * 24 * 60 * 60 * 1000;

const isAlbum = (item) => item?.type === 'album';
const isStation = (item) => item?.type === 'station';
const isInput = (item) => Boolean(item?.playableInput) || item?.type === 'media_input';
// Browse songs say `song`; queue items carry no type at all.
const isSong = (item) => item?.type === 'song' || item?.type === undefined;

/**
 * Approval keys share the artist and title normalisation used by `songKey`,
 * plus the edition labels (`[Clean]`/`[Explicit]`) of the title and, for songs,
 * the album, which normalising strips: approving the clean edition must not
 * approve the explicit one.
 */
const labelOf = (text) => titleLabel(text) ?? '';
const albumKey = (artist, album) => `album:${artistNames(artist)[0] ?? ''}|${normAlbum(album)}|${labelOf(album)}`;
const songApprovalKey = (song) => `song:${songKey(song)}|${labelOf(song.title)}|${labelOf(song.album)}`;

export class ContentService extends EventEmitter {
  #checker;
  #now;
  #inflight = new Map(); // songKey -> promise that settles once that song's verdict is stored (or its lookup failed)
  #pending = []; // [songKey, verdict] waiting to be stored
  #storing = null; // the running drain of #pending, if any
  #memory = new Map(); // verdicts not written to disk: the write failed, or the checker says not to persist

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
    if (!item || typeof item !== 'object') return null;
    const label = titleLabel(songOf(item).title);
    if (label) return label;
    const key = songKey(songOf(item));
    const stored = this.#verdicts;
    const entry = Object.hasOwn(stored, key) ? stored[key] : this.#memory.get(key);
    if (!entry || typeof entry !== 'object' || !VERDICTS.includes(entry.verdict)) return null;
    if (entry.verdict === 'unknown') {
      if (!Number.isFinite(entry.checkedAt) || this.#now() - entry.checkedAt > UNKNOWN_RETRY_MS) return null;
    }
    return entry.verdict;
  }

  approvalKeyFor(item) {
    if (isAlbum(item)) return albumKey(item.artist, item.name);
    if (isStation(item)) return `station:${normTitle(item.name)}`;
    return songApprovalKey(songOf(item));
  }

  /** True only when `key` itself is approved (not inherited from an album). */
  hasApproval(key) {
    return Object.hasOwn(this.#approvals, key);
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
    if (!item || typeof item !== 'object') return 'checking';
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
   * another call are awaited rather than asked again. Each song's verdict is
   * stored as soon as its own lookup finishes, so a slow lookup never holds
   * back the others (or a caller waiting on just one of them).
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

    const own = [...mine].map(([key, song]) => {
      const done = Promise.resolve()
        .then(() => this.#checker.lookup(song, { priority }))
        .then(
          (verdict) => (VERDICTS.includes(verdict) ? this.#queueStore(key, verdict) : undefined),
          (reason) => (reason instanceof CatalogueUnavailable ? undefined : reason?.message ?? String(reason)),
        )
        .finally(() => {
          if (this.#inflight.get(key) === done) this.#inflight.delete(key);
        });
      this.#inflight.set(key, done);
      return done;
    });

    const failures = new Set((await Promise.all(own)).filter((message) => typeof message === 'string'));
    for (const message of failures) console.warn(`[content] lookup failed: ${message}`);
    await Promise.all(waiting);
  }

  /** Store one verdict; resolves once it is stored. Verdicts that arrive together are written together. */
  #queueStore(key, verdict) {
    this.#pending.push([key, verdict]);
    this.#storing ??= this.#drain();
    return this.#storing;
  }

  async #drain() {
    // Let lookups that finish in the same turn join this write.
    try {
      await new Promise((resolve) => setImmediate(resolve));
      while (this.#pending.length) {
        await this.#store(this.#pending.splice(0));
      }
    } finally {
      this.#storing = null; // in the same step as the empty check, so no verdict is left behind
    }
  }

  async #store(stored) {
    const checkedAt = this.#now();
    const remember = () => { for (const [key, verdict] of stored) this.#memory.set(key, { verdict, checkedAt }); };
    if (this.#checker.persist === false) {
      remember(); // e.g. the none checker: not a real verdict, so never written to disk
    } else {
      try {
        await this.cacheFile.update((doc) => {
          doc.verdicts ??= {};
          for (const [key, verdict] of stored) doc.verdicts[key] = { verdict, checkedAt };
        });
      } catch (error) {
        console.warn(`[content] cannot save verdict cache: ${error?.message ?? error}`);
        remember();
      }
    }
    try {
      this.emit('verdicts', { keys: stored.map(([key]) => key) });
    } catch (error) {
      console.warn(`[content] verdicts listener failed: ${error?.message ?? error}`);
    }
  }

  /** @returns {Promise<{key: string, label: string, kind: 'song'|'album'|'station'}>} */
  async approve(item) {
    if (!item || typeof item !== 'object' || isInput(item) || !(isAlbum(item) || isStation(item) || isSong(item))) {
      throw new TypeError('only songs, albums and stations can be approved');
    }
    const kind = isAlbum(item) ? 'album' : isStation(item) ? 'station' : 'song';
    if (!normTitle(songOf(item).title)) throw new TypeError('cannot approve an item without a title');
    const key = this.approvalKeyFor(item);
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
    if (!Object.hasOwn(this.#approvals, key)) return false;
    await this.approvalsFile.update((doc) => { delete doc.approvals?.[key]; });
    return true;
  }

  listApprovals() {
    return Object.entries(this.#approvals).map(([key, { label, kind }]) => ({ key, label, kind }));
  }
}

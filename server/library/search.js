/**
 * Finding songs in any source.
 *
 * A source either searches its own catalogue (`service`), or cannot, in which
 * case the songs the user can browse there are read once and searched here
 * (`library`). Which one applies is decided here and nowhere else.
 */

import { SOURCE_IDS } from '../heos/protocol.js';
import { songMatcher } from '../../public/js/match.js';
import { readSongs } from './reader.js';

const MINUTE = 60_000;
/** Lists that change often and are quick to read. */
const SHORT_LIVED = new Set([SOURCE_IDS.PLAYLISTS, SOURCE_IDS.HISTORY]);
const SHORT_LIFE_MS = 5 * MINUTE;
const LIFE_MS = 24 * 60 * MINUTE;
const RETRY_AFTER_MS = 5 * MINUTE;
/** How long the modes of the sources are trusted between two looks at the search screen. */
const SOURCES_LIFE_MS = MINUTE;
/** Pages read at once, over all sources. The other search lines are left for services. */
const READERS = 2;
/** Songs from service searches to remember, for {@link SongSearch#known}. */
const REMEMBERED = 5000;

const RADIO = 'radio stations only';
/** Why a source without a song search has no songs to read either. */
const NO_SONGS = new Map([
  [SOURCE_IDS.PANDORA, RADIO],
  [SOURCE_IDS.TUNEIN, RADIO],
  [SOURCE_IDS.IHEARTRADIO, RADIO],
  [SOURCE_IDS.SIRIUSXM, RADIO],
  [SOURCE_IDS.FAVORITES, RADIO],
  [SOURCE_IDS.AUX_INPUT, 'inputs, not songs'],
]);

const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });
/** What the speaker is told to play. A media id is only unique within its container. */
const songKey = ({ sid, cid, mid }) => `${sid}|${cid ?? ''}|${mid}`;

export class SongSearch {
  #getClient;
  #now;
  /** The sources with their modes, or the promise of them. */
  #sources = null;
  #sourcesAt = 0;
  /** @type {Map<number, {current: object, next: object|null, retryAt: number}>} library lists by source id */
  #lists = new Map();
  #listCount = 0;
  /** Songs services returned, by song key, oldest first. */
  #remembered = new Map();
  #reading = 0;
  #turns = [];

  /**
   * @param {object} options
   * @param {() => import('../heos/client.js').HeosClient} options.getClient throws when there is no connection
   * @param {() => number} [options.now]
   */
  constructor({ getClient, now = Date.now }) {
    this.#getClient = getClient;
    this.#now = now;
  }

  // -------------------------------------------------------------- sources

  /** Every available source, and how it can be searched. */
  async sources() {
    return (await this.#findSources()).map(({ scid, prefix, ...source }) => source);
  }

  #findSources() {
    const found = this.#readSources(this.#getClient());
    this.#sources = found;
    this.#sourcesAt = this.#now();
    found.catch(() => {
      if (this.#sources === found) this.#sources = null;
    });
    return found;
  }

  async #readSources(client) {
    const available = (await client.getMusicSources()).filter((source) => source.available);
    const found = await Promise.all(
      available.map((source) => (source.sid === SOURCE_IDS.LOCAL_MUSIC ? this.#mediaServers(client, source) : this.#withMode(client, source))),
    );
    return found.flat();
  }

  /** Local Music only lists media servers, which are sources of their own. */
  async #mediaServers(client, source) {
    const { sid, name } = source;
    let items;
    try {
      ({ items } = await client.browse({ sid }, { background: true }));
    } catch {
      return [{ sid, name, mode: 'none', reason: 'it did not answer', libraryOnly: false }];
    }
    const servers = items.filter((item) => item.container && !item.cid && item.sid !== sid);
    if (servers.length) return Promise.all(servers.map((server) => this.#withMode(client, server)));
    if (items.length) return [await this.#withMode(client, source)];
    return [{ sid, name, mode: 'none', reason: 'no media server found', libraryOnly: false }];
  }

  async #withMode(client, { sid, name, type }) {
    const criteria = await client.getSearchCriteria(sid, { background: true }).catch(() => []);
    const songs = criteria.find((entry) => /^(track|song)s?$/i.test(entry.name ?? ''));
    if (songs) return { sid, name, mode: 'service', libraryOnly: false, scid: songs.scid, prefix: songs.cid };
    const reason = NO_SONGS.get(sid);
    if (reason) return { sid, name, mode: 'none', reason, libraryOnly: false };
    return { sid, name, mode: 'library', libraryOnly: type === 'music_service' };
  }

  async #source(sid) {
    const fresh = this.#sources && this.#now() - this.#sourcesAt < SOURCES_LIFE_MS;
    const source = (await (fresh ? this.#sources : this.#findSources())).find((entry) => entry.sid === sid);
    if (!source) throw badRequest('That source is not available');
    if (source.mode === 'none') throw badRequest(`${source.name} cannot be searched: ${source.reason}`);
    return source;
  }

  // ------------------------------------------------------------ searching

  /**
   * One page of matching songs from one source.
   *
   * @param {{sid: number, query: string, start?: number, limit?: number, signal?: AbortSignal}} params
   */
  async search({ sid, query, start = 0, limit = 50, signal }) {
    const source = await this.#source(sid);
    return source.mode === 'service'
      ? this.#searchService(source, { query, start, limit, signal })
      : this.#searchLibrary(source, { query, start, limit });
  }

  async #searchService({ sid, scid, prefix }, { query, start, limit, signal }) {
    const result = await this.#getClient().search({ sid, query, scid, start, count: limit }, { signal });
    const items = result.items
      .filter((item) => item.type === 'song' && item.mid)
      // Queueing a song needs the container it is in. For search results, the service says how to name that.
      .map((item) => ({ ...item, cid: item.cid ?? (prefix ? `${prefix}${query}` : undefined) }));
    this.remember(items);
    const returned = result.items.length;
    const next = start + returned;
    const more = returned > 0 && (result.total > 0 ? next < result.total : returned >= limit);
    return { sid, items, next, more, reading: null, truncated: false, error: null, list: null };
  }

  #searchLibrary(source, { query, start, limit }) {
    const list = this.#list(source);
    const matches = list.songs.filter(songMatcher(query));
    const items = matches.slice(start, start + limit);
    const next = start + items.length;
    return {
      sid: source.sid,
      items,
      next,
      more: next < matches.length,
      reading: list.state === 'reading' ? { songs: list.songs.length } : null,
      truncated: list.truncated,
      error: list.state === 'failed' ? list.error : null,
      list: list.id,
    };
  }

  // ------------------------------------------------------- library lists

  /** The list to search now. Starts reading it if there is none, or if it is too old. */
  #list(source) {
    const entry = this.#lists.get(source.sid);
    if (!entry) return this.#start(source);
    const { current } = entry;
    const age = this.#now() - current.readAt;
    if (current.state === 'failed' && age >= RETRY_AFTER_MS) return this.#start(source);
    const life = SHORT_LIVED.has(source.sid) ? SHORT_LIFE_MS : LIFE_MS;
    if (current.state === 'ready' && age > life && !entry.next && this.#now() >= entry.retryAt) {
      entry.next = this.#read(source, (list) => {
        if (entry.next !== list) return;
        entry.next = null;
        // An old list is better than half of a new one.
        if (list.state === 'ready') entry.current = list;
        else entry.retryAt = this.#now() + RETRY_AFTER_MS;
      });
    }
    return current;
  }

  #start(source) {
    const current = this.#read(source);
    this.#lists.set(source.sid, { current, next: null, retryAt: 0 });
    return current;
  }

  /** Read a source in the background. The list fills up while that goes on. */
  #read(source, onEnd) {
    const client = this.#getClient();
    const abort = new AbortController();
    this.#listCount += 1;
    const list = { id: this.#listCount, songs: [], byKey: new Map(), state: 'reading', truncated: false, error: null, readAt: 0, abort };

    const browse = (params) => this.#inTurn(() => client.browse(params, { background: true, signal: abort.signal }));
    const onSongs = (songs) => {
      for (const song of songs) {
        list.songs.push(song);
        list.byKey.set(songKey(song), song);
      }
    };
    const end = (result) => {
      Object.assign(list, result, { readAt: this.#now() });
      if (!abort.signal.aborted) onEnd?.(list);
    };
    readSongs(browse, source, { onSongs, stopped: () => abort.signal.aborted }).then(
      ({ truncated }) => end({ state: 'ready', truncated }),
      (err) => end({ state: 'failed', error: err.message }),
    );
    return list;
  }

  /**
   * Run one page request when a reader is free. Every source asks for one page
   * at a time and joins the back of the line, so they take turns.
   */
  async #inTurn(request) {
    if (this.#reading >= READERS) await new Promise((resolve) => this.#turns.push(resolve));
    else this.#reading += 1;
    try {
      return await request();
    } finally {
      const nextTurn = this.#turns.shift();
      if (nextTurn) nextTurn();
      else this.#reading -= 1;
    }
  }

  /** Forget what was read from a source, and read it again. */
  async refresh(sid) {
    const source = await this.#source(sid);
    if (source.mode !== 'library') throw badRequest(`${source.name} has no library to read`);
    this.#forgetList(sid);
    this.#start(source);
  }

  /** Forget one source's list, or everything: the account or the system changed. */
  forget(sid) {
    this.#sources = null;
    if (sid !== undefined) {
      this.#forgetList(sid);
      return;
    }
    for (const known of [...this.#lists.keys()]) this.#forgetList(known);
    this.#remembered.clear();
  }

  #forgetList(sid) {
    const entry = this.#lists.get(sid);
    entry?.current.abort.abort();
    entry?.next?.abort.abort();
    this.#lists.delete(sid);
  }

  // --------------------------------------------------------- known songs

  /** Keep songs a service returned, so that {@link known} can tell what they really are. */
  remember(songs) {
    for (const song of songs) {
      if (song.type !== 'song' || !song.mid) continue;
      const key = songKey(song);
      this.#remembered.delete(key);
      this.#remembered.set(key, song);
    }
    for (const key of this.#remembered.keys()) {
      if (this.#remembered.size <= REMEMBERED) break;
      this.#remembered.delete(key);
    }
  }

  /**
   * A song as its source described it, if it has been found before in that container. Never what a browser says it is.
   *
   * @param {{sid: number, cid?: string, mid: string}} song
   */
  known(song) {
    const key = songKey(song);
    for (const { current, next } of this.#lists.values()) {
      const found = current.byKey.get(key) ?? next?.byKey.get(key);
      if (found) return found;
    }
    return this.#remembered.get(key);
  }
}

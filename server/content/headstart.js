/**
 * HeadStart: quietly rates the family's music in the background so kid
 * profiles find it ready. Walks Playlists, HEOS Favorites, History and the
 * media servers under Local Music, and asks the content service to check the
 * songs it finds at background priority. Already-rated songs cost nothing, so
 * a restart simply walks again and effectively resumes.
 *
 * Runs about a minute after start and then daily, but only while a kid
 * profile exists: without one nothing is browsed and no title leaves the
 * house. When the first kid profile appears (`kidsChanged()`), the next run is
 * brought forward to the first delay instead of waiting for the daily timer.
 */

const SOURCES = [1025, 1028, 1026]; // Playlists, HEOS Favorites, History
const LOCAL_MUSIC = 1024;
const MAX_DEPTH = 6;
const MAX_SONGS = 2000;
const PAGE = 100;
const MAX_PAGES = 100;

export class HeadStart {
  #running = null;
  #timer = null;
  #dueAt = 0;
  #started = false;
  #stopped = false;
  #hadKids = false;

  /** @param {{hasKids?: () => boolean, now?: () => number}} options `hasKids` defaults to always true */
  constructor({ getClient, content, hasKids = () => true, firstDelayMs = 60_000, everyMs = 86_400_000, setTimer, clearTimer, now = Date.now }) {
    this.getClient = getClient;
    this.content = content;
    this.hasKids = hasKids;
    this.now = now;
    this.firstDelayMs = firstDelayMs;
    this.everyMs = everyMs;
    this.setTimer = setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref());
    this.clearTimer = clearTimer ?? ((timer) => clearTimeout(timer));
  }

  start() {
    this.#started = true;
    this.#stopped = false;
    this.#hadKids = Boolean(this.hasKids());
    this.#schedule(this.firstDelayMs);
  }

  stop() {
    this.#stopped = true;
    if (this.#timer !== null) this.clearTimer(this.#timer);
    this.#timer = null;
  }

  /**
   * Call after profiles change. When the first kid profile appears, a run is
   * due within `firstDelayMs` (a sooner timer is left alone).
   */
  kidsChanged() {
    const hasKids = Boolean(this.hasKids());
    const first = hasKids && !this.#hadKids;
    this.#hadKids = hasKids;
    if (!first || !this.#started || this.#stopped) return;
    if (this.#timer !== null && this.#dueAt <= this.now() + this.firstDelayMs) return;
    this.#schedule(this.firstDelayMs);
  }

  #schedule(ms) {
    if (this.#stopped) return;
    if (this.#timer !== null) this.clearTimer(this.#timer);
    this.#dueAt = this.now() + ms;
    this.#timer = this.setTimer(async () => {
      this.#timer = null;
      if (this.#stopped) return;
      await this.runOnce();
      // kidsChanged() may already have scheduled the next run during this one.
      if (this.#timer === null) this.#schedule(this.everyMs);
    }, ms);
  }

  /** One walk. Never rejects; a second call while running shares the first. */
  runOnce() {
    if (!this.#running) {
      this.#running = this.#run()
        .catch((error) => {
          console.warn(`[headstart] run failed: ${error?.message ?? error}`);
          return { songs: 0 };
        })
        .finally(() => { this.#running = null; });
    }
    return this.#running;
  }

  async #run() {
    if (!this.hasKids()) return { songs: 0 };
    const client = this.getClient();
    if (!client) return { songs: 0 };
    const state = { client, songs: 0, visited: new Set() };

    for (const sid of SOURCES) {
      if (this.#done(state)) break;
      await this.#walk(state, sid, undefined, 0);
    }

    if (!this.#done(state)) {
      const servers = await this.#pages(state, LOCAL_MUSIC, undefined);
      for (const server of servers) {
        if (this.#done(state)) break;
        if (!server.container) continue;
        if (server.sid !== undefined && server.sid !== LOCAL_MUSIC) {
          await this.#walk(state, server.sid, undefined, 0);
        } else {
          await this.#walk(state, LOCAL_MUSIC, server.cid, 1);
        }
      }
    }
    return { songs: state.songs };
  }

  #done(state) {
    return this.#stopped || state.songs >= MAX_SONGS || !this.getClient() || !this.hasKids();
  }

  async #pages(state, sid, cid) {
    const items = [];
    try {
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result = await state.client.browse({ sid, cid, start: items.length, count: PAGE });
        items.push(...result.items);
        if (!result.items.length || (result.total !== undefined && items.length >= result.total)) break;
        if (result.items.length < PAGE && result.total === undefined) break;
      }
    } catch (error) {
      console.warn(`[headstart] browse ${sid}${cid ? `/${cid}` : ''} failed: ${error?.message ?? error}`);
    }
    return items;
  }

  async #walk(state, sid, cid, depth) {
    const key = `${sid}:${cid ?? ''}`;
    if (depth > MAX_DEPTH || state.visited.has(key) || this.#done(state)) return;
    state.visited.add(key);

    const items = await this.#pages(state, sid, cid);
    const songs = items.filter((item) => item.type === 'song' && item.mid);
    const room = MAX_SONGS - state.songs;
    const batch = songs.slice(0, room);
    if (batch.length) {
      state.songs += batch.length;
      await this.content.check(batch, { priority: 'background' });
    }
    for (const item of items) {
      if (this.#done(state)) return;
      if (item.container && item.cid) await this.#walk(state, item.sid ?? sid, item.cid, depth + 1);
    }
  }
}

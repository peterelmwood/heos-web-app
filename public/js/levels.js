/**
 * Keeping Music levels so that Back, Forward and reload can show them again.
 *
 * Loaded levels stay in memory. A small record of each is saved with its
 * history entry, which is enough to load the level again after a reload.
 */

/** Approval fields are left out on purpose: they can change after the entry is written. */
const CONTAINER_FIELDS = ['name', 'type', 'artist', 'image', 'sid', 'cid', 'mid', 'container', 'playable'];

/** The header of every search level, also in saved history: what people search for stays out of it. */
export const SEARCH_TITLE = 'Search songs';

/** Servers inside Local Music. They are sources, although they are listed like folders. */
const SERVER_TYPES = ['heos_server', 'dlna_server'];

// Not crypto.randomUUID(): browsers only offer it on https and localhost, and the app is served over plain http.
const pageId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
let levelCount = 0;

/** An id no other level has, including levels saved before a reload. */
export function newLevelId() {
  levelCount += 1;
  return `${pageId}-${levelCount}`;
}

const pick = (object, fields) =>
  Object.fromEntries(fields.filter((field) => object[field] !== undefined).map((field) => [field, object[field]]));

/** What to keep in a history entry: enough to show the level's header and load it again. */
export function saveLevel(level) {
  if (level.kind === 'search') return { ...pick(level, ['id', 'kind', 'savedId']), title: SEARCH_TITLE };
  const saved = pick(level, ['id', 'sid', 'cid', 'title', 'subtitle']);
  if (level.container) saved.container = pick(level.container, CONTAINER_FIELDS);
  return saved;
}

/** A level that has its header but none of its rows yet. */
export function restoreLevel(saved) {
  if (saved.kind === 'search') {
    return { ...pick(saved, ['id', 'kind', 'savedId']), title: SEARCH_TITLE, loading: false, loaded: false, scrollTop: 0 };
  }
  return {
    kind: 'browse',
    ...saved,
    items: [],
    loading: false,
    loaded: false,
    scrollTop: 0,
    searchable: saved.cid === undefined && (!saved.container || SERVER_TYPES.includes(saved.container.type)),
  };
}

/** A level that searches every source. @param {string} [savedId] the saved search it runs */
export const searchLevel = (savedId) => restoreLevel({ id: newLevelId(), kind: 'search', savedId });

/**
 * Levels by id, forgetting the least recently shown once there are more than `limit`.
 *
 * @param {(level: object) => void} [onForget]
 */
export function createLevelCache(limit = 50, onForget = () => {}) {
  // A Map keeps insertion order, so the oldest are first.
  const levels = new Map();
  return {
    get: (id) => levels.get(id),
    touch(level) {
      levels.delete(level.id);
      levels.set(level.id, level);
    },
    /** @param {Set<string>} keepIds levels in use, kept however old they are */
    trim(keepIds) {
      let excess = levels.size - limit;
      for (const id of [...levels.keys()]) {
        if (excess <= 0) return;
        if (keepIds.has(id)) continue;
        onForget(levels.get(id));
        levels.delete(id);
        excess -= 1;
      }
    },
    clear() {
      for (const level of levels.values()) onForget(level);
      levels.clear();
    },
  };
}

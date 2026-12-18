/**
 * Addresses and browser history.
 *
 * The only code that touches `window.history`. It knows nothing about the DOM
 * or the store: `app.js` tells it when the user opened a screen, and it tells
 * `app.js` which screen Back or Forward landed on.
 */

const TABS = ['rooms', 'music', 'now', 'announce'];

/**
 * How long Back and Forward must have been quiet before a move is undone. Undoing one while another is still
 * landing makes Chromium abort requests in progress. It can also overshoot, because `go` counts from wherever
 * the browser is when it runs.
 */
const QUIET_MS = 50;

/**
 * @typedef {{tab: string, sid?: number, cid?: string, search?: true, saved?: string}} Route
 *   `search` is the screen that searches every source, and `saved` the id of the saved search open in it
 * @typedef {{index: number, viewer: string, path: object[], parentIsPrevious: boolean}} Entry
 */

/**
 * The screen an address names, or null if it names none.
 *
 * @param {string} address path and query; a `#` part is ignored
 * @returns {Route | null}
 */
export function parseRoute(address) {
  const [, path, query] = /^([^?#]*)(?:\?([^#]*))?/.exec(address);
  const trimmed = path.replace(/\/$/, '');
  if (trimmed === '') return { tab: 'music' };
  if (TABS.includes(trimmed.slice(1)) && trimmed.startsWith('/')) return { tab: trimmed.slice(1) };

  const params = new URLSearchParams(query ?? '');
  if (trimmed === '/music/search') {
    const saved = params.get('saved');
    return saved ? { tab: 'music', search: true, saved } : { tab: 'music', search: true };
  }
  const sid = Number(/^\/music\/(-?\d+)$/.exec(trimmed)?.[1] ?? NaN);
  if (!Number.isSafeInteger(sid)) return null;
  const cid = params.get('cid');
  return cid ? { tab: 'music', sid, cid } : { tab: 'music', sid };
}

/** @param {Route} route */
export function formatRoute({ tab, sid, cid, search, saved }) {
  if (tab === 'music' && search) return `/music/search${saved ? `?${new URLSearchParams({ saved })}` : ''}`;
  if (tab !== 'music' || sid === undefined) return `/${tab}`;
  return `/music/${sid}${cid ? `?${new URLSearchParams({ cid })}` : ''}`;
}

/** The entry saved in `history.state`, or null if the app did not write it. */
function readEntry(state) {
  if (state?.app !== 'heos' || !Number.isInteger(state.index) || typeof state.viewer !== 'string' || !Array.isArray(state.path)) {
    return null;
  }
  return { index: state.index, viewer: state.viewer, path: state.path, parentIsPrevious: state.parentIsPrevious === true };
}

/**
 * @param {object} options
 * @param {Window} options.window
 * @param {(route: Route, entry: Entry) => void} options.show display the screen Back or Forward landed on.
 *   It may call `replace`, but must not call `push`.
 * @param {() => boolean} [options.intercept] called first; true keeps the user where they are
 */
export function createRouter({ window, show, intercept = () => false }) {
  const { history, location } = window;
  /** @type {Entry} the entry on screen */
  let current = { index: 0, viewer: '', path: [], parentIsPrevious: false };
  /** True between an intercepted move and the browser being on `target`. */
  let returning = false;
  let returnTimer;
  /** While returning: the index the browser is on, and the one it should end on. */
  let position = 0;
  let target = 0;
  let waiting = [];
  /** True between `back()` and the move it causes, so that a double tap goes back once. */
  let goingBack = false;

  const write = (method, route, entry) => {
    goingBack = false;
    current = entry;
    history[method]({ app: 'heos', ...entry }, '', formatRoute(route));
  };

  /** Run now, or once the browser is back on the entry that is on screen. */
  const whenSettled = (action) => {
    if (returning) waiting.push(action);
    else action();
  };

  const readRoute = () => parseRoute(location.pathname + location.search) ?? { tab: 'music' };

  function onPopState({ state }) {
    goingBack = false;
    const saved = readEntry(state);
    // Without saved state the user changed the address by hand, which adds an entry after this one.
    const entry = saved ?? { index: current.index + 1, viewer: current.viewer, path: [], parentIsPrevious: false };

    const wasReturning = returning;
    if (!wasReturning) position = target = current.index;
    const step = entry.index - position;
    const undoing = position - target;
    position = entry.index;

    if (!(wasReturning && position === target) && !intercept()) {
      // After a move that is being undone, another in the same direction counts from where the user should be.
      if (undoing && Math.sign(step) === Math.sign(undoing)) target += step;
      else target = position;
    }
    window.clearTimeout(returnTimer);
    returning = position !== target;
    if (returning) {
      returnTimer = window.setTimeout(() => history.go(target - position), QUIET_MS);
      return;
    }

    const actions = waiting;
    waiting = [];
    if (wasReturning && target === current.index) {
      for (const action of actions) action();
      return;
    }

    const route = readRoute();
    if (saved) current = entry;
    else write('replaceState', route, entry);
    show(route, entry);
  }

  return {
    get current() {
      return current;
    },

    /** The screen the current address names. */
    get route() {
      return readRoute();
    },

    /** Read the address the page was opened with, and start following Back and Forward. */
    start(viewer) {
      const route = readRoute();
      const saved = readEntry(history.state);
      if (saved) current = saved;
      else write('replaceState', route, { index: 0, viewer, path: [], parentIsPrevious: false });
      window.addEventListener('popstate', onPopState);
      return { route, entry: current, restored: Boolean(saved) };
    },

    /** Add an entry for a screen the user opened. */
    push(route, { viewer, path, parentIsPrevious = false }) {
      whenSettled(() => write('pushState', route, { index: current.index + 1, viewer, path, parentIsPrevious }));
    },

    /** Rewrite the current entry without adding one. */
    replace(route, { viewer, path }) {
      whenSettled(() => write('replaceState', route, { index: current.index, viewer, path, parentIsPrevious: false }));
    },

    back() {
      whenSettled(() => {
        if (goingBack) return;
        goingBack = true;
        history.back();
      });
    },
  };
}

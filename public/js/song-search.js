/**
 * One song search over several sources.
 *
 * Sources answer in their own time: a service within seconds, a library that
 * is read for the first time within minutes. Each has a group that fills on
 * its own, so none waits for another. Knows nothing about the DOM.
 */

import { MAX_SEARCH_TEXT, checkSearchName } from './checks.js';

/** How many more songs a group shows at a time. The server sends at most this many at once. */
const PAGE = 50;
/** How often to ask for news of a library that is still being read. */
const POLL_MS = 2000;
/**
 * Service searches at once. A browser allows about six requests to one server, and a search may keep one for 45 s.
 * The rest stay free for playback.
 */
const SERVICE_SEARCHES = 2;

/**
 * @typedef {object} SongGroup
 * @property {{sid: number, name: string, mode: string, libraryOnly: boolean}} source
 * @property {'waiting'|'searching'|'reading'|'done'|'failed'} state
 * @property {object[]} items only ever added to at the end
 * @property {boolean} more there are more matches than are shown
 * @property {number|null} songsRead how much of the library has been read, while that goes on
 * @property {boolean} truncated the library was too long to read completely
 * @property {number} hidden @property {number} checking for kid profiles
 * @property {string|null} error
 */

/** The name offered when a search is saved: what was searched for, with a number if that name is taken. */
export function defaultSearchName(query, others) {
  if (checkSearchName(query, others) === null) return query;
  for (let number = 2; ; number += 1) {
    const suffix = ` (${number})`;
    const name = [...query].slice(0, MAX_SEARCH_TEXT - suffix.length).join('') + suffix;
    if (checkSearchName(name, others) === null) return name;
  }
}

const songKey = (song) => `${song.sid}|${song.mid}`;

const setDefaultTimer = (action, ms) => {
  const timer = setTimeout(action, ms);
  return () => clearTimeout(timer);
};

/**
 * @param {object} options
 * @param {{searchSongs: Function, refreshLibrary: Function}} options.api
 * @param {(group: SongGroup|null) => void} [options.onChange] a group changed, or with `null` a new search began
 * @param {(action: () => void, ms: number) => () => void} [options.setTimer] returns a function that cancels it
 */
export function createSongSearch({ api, onChange = () => {}, setTimer = setDefaultTimer }) {
  /** The search on screen. Work for any other one is abandoned. */
  let run = null;

  function start({ query, sources }) {
    stop();
    const abort = new AbortController();
    run = { query, signal: abort.signal, abort, active: 0, queue: [], jobs: new Map() };
    for (const source of sources) {
      run.jobs.set(source.sid, {
        group: {
          source,
          state: source.mode === 'service' ? 'waiting' : 'searching',
          items: [],
          wanted: PAGE,
          next: 0,
          list: null,
          more: false,
          songsRead: null,
          truncated: false,
          hidden: 0,
          checking: 0,
          error: null,
        },
        keys: new Set(),
        working: false,
        /** A request failed. Nothing more is asked of this source until the user says so. */
        halted: false,
        recheck: false,
        wake: null,
      });
    }
    onChange(null);
    const jobs = [...run.jobs.values()];
    // Libraries answer at once, so they go first.
    for (const job of jobs.filter(({ group }) => group.source.mode !== 'service')) void work(run, job);
    for (const job of jobs.filter(({ group }) => group.source.mode === 'service')) void work(run, job);
  }

  function stop() {
    if (!run) return;
    const { abort, jobs } = run;
    run = null;
    abort.abort();
    for (const job of jobs.values()) job.wake?.();
  }

  const unfinished = ({ group, halted }) =>
    !halted && (['waiting', 'searching', 'reading'].includes(group.state) || (group.more && group.next < group.wanted));

  /** Do whatever there is to do for one source, one request at a time. */
  async function work(current, job) {
    if (job.working) {
      job.wake?.();
      return;
    }
    job.working = true;
    const { group } = job;
    try {
      while (current === run && (job.recheck || unfinished(job))) {
        if (job.recheck) {
          job.recheck = false;
          await judgeAgain(current, job);
        } else if ((await ask(current, job)) === 'wait') {
          await pause(job);
        }
      }
    } catch (err) {
      if (current !== run) return;
      job.halted = true;
      group.state = 'failed';
      group.error = err.message;
      group.songsRead = null;
      onChange(group);
    } finally {
      job.working = false;
    }
  }

  const pause = (job) =>
    new Promise((resolve) => {
      const done = () => {
        job.wake = null;
        cancel();
        resolve();
      };
      const cancel = setTimer(done, POLL_MS);
      job.wake = done;
    });

  /** One request. Service searches take turns. */
  async function request(current, { group }, start, limit) {
    const { source } = group;
    const params = { sid: source.sid, q: current.query, start, limit };
    const send = () => api.searchSongs(params, { signal: current.signal });
    if (source.mode !== 'service') return send();

    if (current.active >= SERVICE_SEARCHES) await new Promise((resolve) => current.queue.push(resolve));
    else current.active += 1;
    try {
      if (current !== run) return null;
      if (group.state === 'waiting') {
        group.state = 'searching';
        onChange(group);
      }
      return await send();
    } finally {
      const next = current.queue.shift();
      if (next) next();
      else current.active -= 1;
    }
  }

  function add(job, songs) {
    for (const song of songs) {
      const key = songKey(song);
      if (job.keys.has(key)) continue;
      job.keys.add(key);
      job.group.items.push(song);
    }
  }

  /** Fetch the next songs, or with enough of them, only the news. Resolves to 'wait' if it is too early to ask again. */
  async function ask(current, job) {
    const { group } = job;
    const missing = group.wanted - group.next;
    const start = group.next;
    const answer = await request(current, job, start, Math.min(PAGE, Math.max(1, missing)));
    if (current !== run || !answer) return undefined;

    if (group.list !== null && answer.list !== group.list) {
      // The library was read again. Places in the old list mean nothing in the new one.
      Object.assign(group, { list: answer.list, next: 0, more: false, hidden: 0, checking: 0 });
      if (start > 0) {
        group.state = 'reading';
        return undefined;
      }
    }
    group.list = answer.list;

    if (missing > 0) {
      add(job, answer.items);
      group.more = answer.more && answer.next > start;
      group.next = answer.next;
      group.hidden += answer.hidden ?? 0;
      group.checking += answer.checking ?? 0;
    } else {
      group.more = answer.more || answer.next > start;
    }
    group.truncated = answer.truncated;
    group.error = answer.error;
    group.songsRead = answer.reading?.songs ?? null;
    if (answer.reading) group.state = 'reading';
    else group.state = answer.error ? 'failed' : 'done';
    onChange(group);
    return answer.reading && !(group.more && group.next < group.wanted) ? 'wait' : undefined;
  }

  /** Ask again for what has been shown, because more songs have been found fit for a kid. They are added at the end. */
  async function judgeAgain(current, job) {
    const { group } = job;
    const until = group.next;
    let hidden = 0;
    let checking = 0;
    for (let start = 0; start < until; ) {
      let answer;
      try {
        answer = await request(current, job, start, Math.min(PAGE, until - start));
      } catch {
        return; // the group stays as it was
      }
      if (current !== run || !answer || answer.list !== group.list || answer.next <= start) return;
      add(job, answer.items);
      hidden += answer.hidden ?? 0;
      checking += answer.checking ?? 0;
      start = answer.next;
    }
    group.hidden = hidden;
    group.checking = checking;
    onChange(group);
  }

  /** Read a library from the start, instead of using what the server remembers of it. */
  async function readAgain(sid) {
    const current = run;
    const job = current?.jobs.get(sid);
    if (!job || job.refreshing) return;
    const { group } = job;
    job.refreshing = true;
    Object.assign(group, { state: 'reading', songsRead: 0, truncated: false, error: null });
    onChange(group);
    try {
      await api.refreshLibrary(sid);
      job.halted = false;
    } catch (err) {
      if (current !== run) return;
      job.halted = true;
      Object.assign(group, { state: 'failed', songsRead: null, error: err.message });
      onChange(group);
      return;
    } finally {
      job.refreshing = false;
    }
    if (current === run) void work(current, job);
  }

  return {
    /** @returns {SongGroup[]} one for each source searched, in the order given */
    get groups() {
      return run ? [...run.jobs.values()].map(({ group }) => group) : [];
    },

    /** Start a search. The one before it is abandoned, and nothing of it is shown any more. */
    run: start,
    stop,

    showMore(sid) {
      const job = run?.jobs.get(sid);
      if (!job) return;
      job.halted = false;
      job.group.wanted = job.group.next + PAGE;
      if (job.group.source.mode === 'service') {
        Object.assign(job.group, { state: 'waiting', error: null });
        onChange(job.group);
      }
      void work(run, job);
    },

    retry(sid) {
      const job = run?.jobs.get(sid);
      if (!job) return;
      if (job.group.source.mode !== 'service') {
        void readAgain(sid);
        return;
      }
      job.halted = false;
      Object.assign(job.group, { state: 'waiting', error: null });
      onChange(job.group);
      void work(run, job);
    },

    readAgain,

    /** Songs have been checked for kids. Show the ones that turned out to be allowed. */
    recheck() {
      for (const job of run?.jobs.values() ?? []) {
        if (!job.group.checking) continue;
        job.recheck = true;
        void work(run, job);
      }
    },
  };
}

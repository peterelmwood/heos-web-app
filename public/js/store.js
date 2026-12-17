/**
 * Application state plus the actions that mutate it.
 *
 * Views subscribe to named topics (`players`, `queue`, `progress`, …) so a
 * once-a-second progress tick never forces a full re-render.
 */

import { api } from './api.js';

const TARGET_KEY = 'heos.targetPid';
const PROFILE_KEY = 'heos.profileId';

class Emitter {
  constructor() {
    this.listeners = new Map();
  }

  on(topic, handler) {
    const set = this.listeners.get(topic) ?? new Set();
    set.add(handler);
    this.listeners.set(topic, set);
    return () => set.delete(handler);
  }

  emit(topic, detail) {
    for (const handler of this.listeners.get(topic) ?? []) {
      try {
        handler(detail);
      } catch (err) {
        console.error(`listener for "${topic}" failed`, err);
      }
    }
  }
}

export const store = new Emitter();

export const state = {
  ready: false,
  status: { connected: false, mode: 'connecting', discovered: [] },
  players: [],
  groups: [],
  sources: [],
  /** Player that browse actions send music to. */
  targetPid: Number(localStorage.getItem(TARGET_KEY)) || null,
  /** `loading` and `failed` describe a queue we have nothing to show for yet. */
  queue: { pid: null, items: [], total: 0 },
  /** pid → {position, duration} from `player_now_playing_progress`. */
  progress: new Map(),
  profiles: [],
  /** The active profile's id; null is the adult default. Sent as a header on every request. */
  profileId: localStorage.getItem(PROFILE_KEY) || null,
  /** Bumped on every profile switch; a response fetched under an older epoch is discarded. */
  profileEpoch: 0,
  tab: 'music',
  /** The announcement in flight, or the last one, as the server reports it. */
  announcement: null,
};

export const getPlayer = (pid) => state.players.find((player) => player.pid === Number(pid)) ?? null;
export const targetPlayer = () => getPlayer(state.targetPid) ?? state.players[0] ?? null;

/** Players that are group members but not the leader — hidden from Rooms. */
export function groupOf(pid) {
  return state.groups.find((group) => group.players.some((member) => member.pid === Number(pid))) ?? null;
}

/** The player that actually accepts transport commands for a room. */
export function controlPid(pid) {
  const group = groupOf(pid);
  return group ? group.leader ?? group.players[0].pid : Number(pid);
}

api.setProfile(state.profileId);

export const currentProfile = () => state.profiles.find((profile) => profile.id === state.profileId) ?? null;
export const isKidProfile = () => currentProfile()?.kind === 'kid';

/** Who is looking, for history entries. A profile that becomes a kid's counts as someone else. */
export const viewerKey = () => `${state.profileId ?? ''}:${isKidProfile() ? 'kid' : 'adult'}`;

/** Bump the epoch and tell the views to reset and reload. */
function profileChanged() {
  state.profileEpoch += 1;
  store.emit('profile', currentProfile());
}

/** Switch who is listening (null for none). Views reset and reload on `'profile'`. */
export function setProfile(id) {
  state.profileId = id || null;
  if (state.profileId) localStorage.setItem(PROFILE_KEY, state.profileId);
  else localStorage.removeItem(PROFILE_KEY);
  api.setProfile(state.profileId);
  profileChanged();
}

/** After a failed profile fetch, try again after these delays, then give up until the WebSocket reconnects. */
const PROFILE_RETRY_MS = [5_000, 15_000, 60_000];
let profileRetry = { timer: null, attempt: 0, failed: false };
let profileLoads = 0;

/** True when the last profile fetch failed, so the list (and the chip) may be out of date. */
export const profilesStale = () => profileRetry.failed;

function scheduleProfileRetry() {
  profileRetry.failed = true;
  if (profileRetry.timer !== null || profileRetry.attempt >= PROFILE_RETRY_MS.length) return;
  const delay = PROFILE_RETRY_MS[profileRetry.attempt];
  profileRetry.attempt += 1;
  profileRetry.timer = setTimeout(() => {
    profileRetry.timer = null;
    void loadProfiles();
  }, delay);
}

function clearProfileRetry() {
  clearTimeout(profileRetry.timer);
  profileRetry = { timer: null, attempt: 0, failed: false };
}

/**
 * Fetch the profile list. Never rejects and never blocks the app.
 *
 * A failed fetch keeps the remembered profile id (and so keeps sending
 * `X-Heos-Profile`: the server decides who is a kid) and retries on a short
 * backoff; the id is cleared only when a successful fetch shows it is gone.
 * When a fetch changes the active profile's id or whether it is a kid (it was
 * removed, an adult tapped "Make kid", or the first fetch after a failed boot
 * shows it is a kid), the epoch is bumped and `'profile'` is emitted, exactly
 * as `setProfile` does, so the views reset.
 */
export async function loadProfiles() {
  const load = ++profileLoads;
  let profiles;
  try {
    ({ profiles } = await api.profiles());
  } catch {
    if (load === profileLoads) scheduleProfileRetry();
    store.emit('profiles', state.profiles);
    return state.profiles;
  }
  // An older fetch finishing late must not overwrite a newer answer.
  if (load !== profileLoads) return state.profiles;
  clearProfileRetry();

  const beforeId = state.profileId;
  const wasKid = isKidProfile();
  state.profiles = profiles;
  if (state.profileId && !currentProfile()) {
    state.profileId = null;
    localStorage.removeItem(PROFILE_KEY);
    api.setProfile(null);
  }
  store.emit('profiles', state.profiles);
  if (state.profileId !== beforeId || isKidProfile() !== wasKid) profileChanged();
  return state.profiles;
}

/** Show a tab. `record: false` means Back or Forward led here, so no history entry is added. */
export function setTab(tab, { record = true } = {}) {
  if (state.tab === tab) return;
  state.tab = tab;
  store.emit('tab', { tab, record });
}

export function setTarget(pid) {
  state.targetPid = Number(pid);
  localStorage.setItem(TARGET_KEY, String(pid));
  store.emit('target', state.targetPid);
  store.emit('players', state.players);
}

export function setAnnouncement(announcement) {
  state.announcement = announcement;
  store.emit('announcement', announcement);
}

/** Announcement clips are served from here; see server/api/announce.js. */
const CLIP_PATH = '/api/announce/clips/';

/**
 * What a room is playing, for display.
 *
 * To a speaker an announcement is just a stream URL, and it keeps reporting
 * that URL as "now playing" long after the clip has ended. Showing a raw link
 * in a room that is actually silent would be wrong twice over, so a clip that
 * is playing reads as "Announcement" and a finished one as nothing at all.
 */
export function nowPlayingOf(player) {
  const now = player?.nowPlaying ?? {};
  if (typeof now.mid !== 'string' || !now.mid.includes(CLIP_PATH)) return now;
  if (player.state !== 'play') return {};
  return { type: 'station', station: 'Announcement', song: null, artist: null, album: null, image: null, mid: null };
}

export function setStatus(status) {
  state.status = status;
  store.emit('status', status);
}

export async function refreshStatus() {
  setStatus(await api.status());
  return state.status;
}

export async function refreshPlayers() {
  const { players, groups } = await api.players();
  state.players = players;
  state.groups = groups;
  if (!state.players.some((player) => player.pid === state.targetPid)) {
    state.targetPid = players[0]?.pid ?? null;
    if (state.targetPid) localStorage.setItem(TARGET_KEY, String(state.targetPid));
    store.emit('target', state.targetPid);
  }
  store.emit('players', players);
  return players;
}

export async function refreshSources(refresh = false) {
  const epoch = state.profileEpoch;
  const { sources } = await api.sources(refresh);
  if (epoch !== state.profileEpoch) return state.sources;
  state.sources = sources;
  store.emit('sources', sources);
  return sources;
}

function setQueue(queue) {
  state.queue = queue;
  store.emit('queue', queue);
  return queue;
}

/**
 * Fetch a room's queue. Some receivers take 20 seconds to report it, so the
 * user may well have moved to another room, or be looking at this one, meanwhile.
 */
export async function refreshQueue(pid = state.targetPid) {
  if (!pid) return state.queue;
  const wanted = Number(pid);
  const epoch = state.profileEpoch;
  const superseded = () => epoch !== state.profileEpoch || state.queue.pid !== wanted;
  if (state.queue.pid !== wanted || state.queue.failed) setQueue({ pid: wanted, items: [], total: 0, loading: true });
  let queue;
  try {
    queue = await api.queue(pid, { count: 300 });
  } catch (err) {
    // A queue already on show stays there.
    if (!superseded() && state.queue.loading) setQueue({ pid: wanted, items: [], total: 0, failed: true });
    throw err;
  }
  if (superseded()) return state.queue;
  return setQueue({
    pid: wanted,
    items: queue.items,
    total: queue.total ?? queue.items.length,
    hidden: queue.hidden ?? 0,
    checking: queue.checking ?? 0,
  });
}

/** Merge a freshly fetched player state (from a WebSocket event) into the list. */
export function mergePlayerState(pid, patch) {
  const index = state.players.findIndex((player) => player.pid === Number(pid));
  if (index === -1) return;
  state.players[index] = { ...state.players[index], ...patch };
  store.emit('players', state.players);
}

export function setProgress(pid, position, duration) {
  state.progress.set(Number(pid), { position, duration });
  store.emit('progress', { pid: Number(pid), position, duration });
}

/** Optimistic volume so dragging a slider feels immediate. */
export function setLocalVolume(pid, level) {
  mergePlayerState(pid, { volume: level });
}

/**
 * Whether the user is currently dragging a control.
 *
 * Views rebuild their DOM wholesale when `players` changes, which would tear
 * the slider out from under a drag — the pointer then has nothing to track and
 * the value snaps back. Views skip re-rendering while this is set; releasing
 * the control re-emits so they catch up with the final state.
 */
export const interaction = { active: false };

export function beginInteraction() {
  interaction.active = true;
}

export function endInteraction() {
  if (!interaction.active) return;
  interaction.active = false;
  store.emit('players', state.players);
}

/** Kid filtering and adult annotation for browse, search and queue responses. */
import { ADD_CRITERIA } from '../heos/protocol.js';

/**
 * Keep only what a kid may see. Blocked items are dropped and counted; items
 * still waiting on a catalogue lookup are dropped, counted and looked up in
 * the background (never awaited), so the next request sees the verdict.
 */
export function filterForKid(items, content) {
  const kept = [];
  const checking = [];
  let hidden = 0;
  for (const item of items ?? []) {
    const status = content.kidStatus(item);
    if (status === 'allowed') kept.push(item);
    else if (status === 'checking') checking.push(item);
    else hidden += 1;
  }
  if (checking.length) content.check(checking, { priority: 'kid' });
  return { items: kept, hidden, checking: checking.length };
}

const isSong = (item) => item?.type === 'song' || item?.type === undefined;
const isAnnotated = (item) => isSong(item) || item?.type === 'album' || item?.type === 'station';

/** Add `rating`, `approvalKey` and `kidApproved` to copies of the items; nothing is looked up. */
export function annotateForAdult(items, content) {
  return (items ?? []).map((item) => {
    const copy = { ...item };
    if (isSong(item)) copy.rating = content.rating(item);
    if (isAnnotated(item)) {
      copy.approvalKey = content.approvalKeyFor(item);
      copy.kidApproved = content.hasApproval(copy.approvalKey);
    }
    return copy;
  });
}

/** Shape a browse/search/queue result for whoever is asking. */
export function presentList(result, { kid, content, raw = false }) {
  if (!kid) return { ...result, items: annotateForAdult(result.items, content) };
  const { items, hidden, checking } = filterForKid(result.items, content);
  return { ...result, items, hidden, checking, ...(raw ? { rawReturned: result.items?.length ?? 0 } : {}) };
}

// ---------------------------------------------------------------- playing

export const KID_PLAY_WAIT_MS = 10_000;
export const KID_CONTAINER_CAP = 500;
export const KID_WALK_DEPTH = 3;
export const KID_WALK_BROWSES = 50;
/** Finding one song has no song cap, so it may page further: 100 pages of 100. */
export const KID_FIND_BROWSES = 100;
const PAGE = 100;
const NOT_AVAILABLE = 'Not available on this profile';
const SEARCH_AGAIN = 'Search again to play this';

/** A 403 the error middleware renders as `{ error, ...details }`. */
const refusal = (message, details) => Object.assign(new Error(message), { statusCode: 403, details });

/**
 * Every song under a container, in album order: pages `browse` 100 at a time,
 * descends into child containers depth-first and stops at 500 songs. Each song
 * is stamped with the `cid` of the container it was found in. With `match`,
 * only songs it accepts are collected (pair it with `cap: 1` to find one song).
 */
export async function resolveContainerSongs(client, { sid, cid }, { cap = KID_CONTAINER_CAP, maxDepth = KID_WALK_DEPTH, maxBrowses = KID_WALK_BROWSES, match } = {}) {
  const songs = [];
  const visited = new Set();
  let browses = 0;
  // Any limit simply stops the walk; the songs found so far are used.
  const walk = async (containerSid, containerCid, depth) => {
    const key = `${containerSid}:${containerCid}`;
    if (depth > maxDepth || visited.has(key)) return;
    visited.add(key);
    for (let start = 0; songs.length < cap; ) {
      if (browses >= maxBrowses) return;
      browses += 1;
      const page = await client.browse({ sid: containerSid, cid: containerCid, start, count: PAGE });
      const items = page.items ?? [];
      // Sources may return fewer than asked for: advance by what came back.
      start += items.length;
      const total = Number(page.total);
      const totalKnown = Number.isFinite(total) && total > 0;
      for (const item of items) {
        if (songs.length >= cap || browses >= maxBrowses) return;
        if (item.container) {
          if (item.cid) await walk(item.sid ?? containerSid, item.cid, depth + 1);
        } else if (item.mid && (item.type === 'song' || item.type === undefined)) {
          const song = { ...item, sid: item.sid ?? containerSid, cid: containerCid };
          if (!match || match(song)) songs.push(song);
        }
      }
      // A short page only means "the end" when no total says otherwise.
      if (items.length === 0 || (totalKnown ? start >= total : items.length < PAGE)) return;
    }
  };
  await walk(sid, cid, 0);
  return songs;
}

/** Look the items up at kid priority, but give up waiting after `waitMs`; whatever is still unrated stays 'checking'. */
export async function checkWithin(content, items, waitMs) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, waitMs); });
  try {
    await Promise.race([Promise.resolve(content.check(items, { priority: 'kid' })).catch(() => {}), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const allowedNow = (content, item) => content.kidStatus(item) === 'allowed';

/**
 * Find one song in its container, so a kid cannot name a different song than the
 * one they play. The 500-song queueing cap does not apply: song 501 of a long
 * playlist is still found.
 */
async function findSong(client, { sid, cid, mid }) {
  const [song] = await resolveContainerSongs(client, { sid, cid }, {
    cap: 1,
    maxBrowses: KID_FIND_BROWSES,
    match: (item) => String(item.mid) === String(mid),
  });
  return song;
}

/**
 * The kid version of `POST /play`. Songs and containers are only played when
 * every song is allowed; throws `statusCode 403` errors otherwise.
 *
 * `known({ sid, cid, mid })` gives a song as its source described it, if the
 * server has found it in that container before. What the request says about a
 * song is never believed.
 */
export async function playForKid({ client, content, known = () => undefined, body, waitMs = KID_PLAY_WAIT_MS }) {
  const { pid, sid, cid, mid, action = 'PLAY_NOW', name, artist, isStation, input } = body ?? {};

  if (input) {
    await client.playInput({ pid, input, sourcePid: cid || undefined });
    return { ok: true, played: 'input' };
  }

  const aid = ADD_CRITERIA[action];
  if (!aid) throw Object.assign(new Error(`Unknown action ${action}`), { statusCode: 400 });

  if (isStation) {
    if (!allowedNow(content, { type: 'station', name })) throw refusal(NOT_AVAILABLE);
    await client.addToQueue({ pid, sid, cid, mid, aid, name, isStation: true });
    return { ok: true, played: 'station' };
  }

  if (mid) {
    // Found by a search? Then there is no need to read its container, which may be a long list, or search results.
    const song = known({ sid, cid, mid }) ?? (cid ? await findSong(client, { sid, cid, mid }) : undefined);
    if (!song) throw refusal(SEARCH_AGAIN);
    await checkWithin(content, [song], waitMs);
    if (!allowedNow(content, song)) throw refusal(NOT_AVAILABLE);
    // Queue the song that was checked, by its own ids: the requested container may use this media id for another song.
    await client.addToQueue({ pid, sid: song.sid ?? sid, cid: song.cid, mid, aid });
    return { ok: true, played: 'song' };
  }

  if (!cid) throw refusal(NOT_AVAILABLE);
  if (content.kidStatus({ type: 'album', name, artist }) === 'blocked') throw refusal(NOT_AVAILABLE);

  const songs = await resolveContainerSongs(client, { sid, cid });
  await checkWithin(content, songs, waitMs);
  const allowed = songs.filter((song) => allowedNow(content, song));
  if (!allowed.length) {
    throw refusal('Nothing here is available on this profile yet', { queued: 0, total: songs.length });
  }

  // What real HEOS does with Play Next on an empty queue is unconfirmed; Add to End gives the same end state.
  let effective = aid;
  if (aid === ADD_CRITERIA.PLAY_NEXT) {
    const queue = await client.getQueue(pid, { start: 0, count: 1 });
    if (!(queue.items?.length || queue.total)) effective = ADD_CRITERIA.ADD_TO_END;
  }

  const add = (song, criteria) => client.addToQueue({ pid, sid: song.sid, cid: song.cid, mid: song.mid, aid: criteria });
  const reversed = [...allowed].reverse();
  if (effective === ADD_CRITERIA.PLAY_NOW) {
    await add(allowed[0], ADD_CRITERIA.PLAY_NOW);
    for (const song of reversed.slice(0, -1)) await add(song, ADD_CRITERIA.PLAY_NEXT);
  } else if (effective === ADD_CRITERIA.PLAY_NEXT) {
    for (const song of reversed) await add(song, ADD_CRITERIA.PLAY_NEXT);
  } else if (effective === ADD_CRITERIA.ADD_TO_END) {
    for (const song of allowed) await add(song, ADD_CRITERIA.ADD_TO_END);
  } else {
    await add(allowed[0], ADD_CRITERIA.REPLACE_AND_PLAY);
    for (const song of allowed.slice(1)) await add(song, ADD_CRITERIA.ADD_TO_END);
  }
  return { ok: true, queued: allowed.length, total: songs.length };
}

/**
 * Reading every song a source lets the user browse.
 *
 * Meant for sources without a search of their own, so it has to find songs in
 * whatever folders a service makes up, and to stop in spite of folders that
 * contain themselves and totals that are wrong.
 */

import { SOURCE_IDS } from '../heos/protocol.js';
import { sameSongKey } from '../../public/js/match.js';

export const MAX_SONGS = 20_000;
export const MAX_PAGES = 500;
const PAGE = 100;

/**
 * Amazon Music shows its whole catalogue beside "My Music". Only what is below `root` belongs to the user, and the lists
 * in `skip` sort the songs of "Tracks" in other ways: reading them would take hundreds of pages and find nothing new.
 */
const AMAZON = { root: 'library/', skip: ['library/artists/', 'library/albums/', 'library/genres/'] };

/** Whether a folder is worth opening. `atRoot`: it is listed by the source itself. */
function belongsToUser(sid, cid, atRoot) {
  if (sid !== SOURCE_IDS.AMAZON) return true;
  return (!atRoot || cid.startsWith(AMAZON.root)) && !AMAZON.skip.some((prefix) => cid.startsWith(prefix));
}

/**
 * @param {(params: {sid: number, cid?: string, start: number, count: number}) => Promise<{items: object[], total?: number}>} browse
 * @param {{sid: number}} source
 * @param {object} options
 * @param {(songs: object[]) => void} options.onSongs called after each page that had songs not seen before
 * @param {() => boolean} [options.stopped] true once nobody wants the result any more
 * @param {number} [options.maxSongs]
 * @param {number} [options.maxPages]
 * @returns {Promise<{truncated: boolean}>} `truncated` if a limit ended the reading. Rejects if a page cannot be read;
 *   the songs found until then have been passed to `onSongs`.
 */
export async function readSongs(browse, source, { onSongs, stopped = () => false, maxSongs = MAX_SONGS, maxPages = MAX_PAGES }) {
  /** Folders still to read. There is no limit on depth: a long list may continue in a folder inside a folder inside… */
  const folders = [{ sid: source.sid, cid: undefined }];
  const known = new Set([`${source.sid}|`]);
  const songs = new Set();
  let pages = 0;

  while (folders.length) {
    const { sid, cid } = folders.shift();
    const inside = [];
    let hasSongs = false;
    let previous = null;

    for (let start = 0; ; ) {
      if (stopped()) return { truncated: false };
      if (pages >= maxPages || songs.size >= maxSongs) return { truncated: true };
      pages += 1;
      const { items, total } = await browse({ sid, cid, start, count: PAGE });
      if (stopped()) return { truncated: false };

      // Some devices answer a request for the next page with the same one again.
      const contents = items.map((item) => `${item.cid}|${item.mid}`).join('\n');
      if (contents === previous) break;
      previous = contents;

      const found = [];
      let full = false;
      for (const item of items) {
        if (item.container) {
          const key = `${item.sid ?? sid}|${item.cid}`;
          if (!item.cid || known.has(key) || !belongsToUser(source.sid, item.cid, cid === undefined)) continue;
          known.add(key);
          inside.push({ sid: item.sid ?? sid, cid: item.cid });
        } else if (item.type === 'song' && item.mid) {
          hasSongs = true;
          const song = { ...item, mid: String(item.mid), sid: item.sid ?? sid, cid: item.cid ?? cid };
          const key = sameSongKey(song);
          if (songs.has(key)) continue;
          if (songs.size >= maxSongs) {
            full = true;
            break;
          }
          songs.add(key);
          found.push(song);
        }
      }
      if (found.length) onSongs(found);
      if (full) return { truncated: true };

      start += items.length;
      // A full page always means another read: a service may count only the stretch of the list it has just sent.
      if (!items.length || (items.length < PAGE && !(total > start))) break;
    }

    // Beside songs, a folder is probably the rest of the same list. Finish that before lists that may repeat it.
    if (hasSongs) folders.unshift(...inside);
    else folders.push(...inside);
  }
  return { truncated: false };
}

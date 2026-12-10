/** Checkers turn a song into 'clean' | 'explicit' | 'unknown'. */

import { CatalogueUnavailable } from './catalogues.js';
import { contentFlags, library } from '../heos/mock/catalog.js';
import { artistNames, matchVerdict, normTitle } from './normalise.js';

const toResult = (verdict) => (verdict === 'ambiguous' ? 'clean' : verdict);

/** Deezer first; Apple when Deezer finds nothing or is unavailable. */
export function createOnlineChecker({ deezer, apple }) {
  return {
    async lookup(song, { priority } = {}) {
      try {
        const verdict = toResult(matchVerdict(song, await deezer.search(song, { priority })));
        if (verdict !== 'unknown') return verdict;
      } catch (error) {
        if (!(error instanceof CatalogueUnavailable)) throw error;
      }
      // An Apple failure propagates: nothing was decided, so nothing gets cached.
      return toResult(matchVerdict(song, await apple.search(song, { priority })));
    },
  };
}

/** Reads `contentFlags` from the mock catalogue; no network. */
export function createMockChecker() {
  return {
    async lookup(song) {
      const title = normTitle(song.title);
      const wanted = artistNames(song.artist);
      const track = library.tracks.find((t) =>
        normTitle(t.title) === title && artistNames(t.artist).some((n) => wanted.includes(n)));
      if (!track) return 'unknown';
      if (contentFlags.explicit.includes(track.title)) return 'explicit';
      if (contentFlags.unknown.includes(track.title)) return 'unknown';
      return 'clean';
    },
  };
}

/**
 * Sends nothing. Its 'unknown' is not a real verdict, so `persist: false`
 * tells the content service to keep it in memory only: switching the check
 * back on later must not find 30 days of cached 'unknown's.
 */
export function createNoneChecker() {
  return { persist: false, async lookup() { return 'unknown'; } };
}

export function createAutoChecker({ online, mock, isSimulator }) {
  return {
    lookup: (song, options) => (isSimulator() ? mock : online).lookup(song, options),
  };
}

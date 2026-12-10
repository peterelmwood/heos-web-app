/** Deezer and Apple (iTunes) search clients. Requests carry no user or profile data. */

import { searchText } from './normalise.js';

const PAUSE_MS = 30_000;
const TIMEOUT_MS = 10_000;

export class CatalogueUnavailable extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'CatalogueUnavailable';
  }
}

/**
 * Run one scheduled GET and return parsed JSON; throws CatalogueUnavailable on
 * any failure, including a timeout (the clock starts when the request is sent,
 * not while it waits in the limiter, and also covers reading the body).
 */
async function getJson({ fetch, limiter, timeoutMs = TIMEOUT_MS }, url, priority, isErrorBody) {
  let response;
  try {
    response = await limiter.schedule(() => fetch(url, { signal: AbortSignal.timeout(timeoutMs) }), { priority });
  } catch (error) {
    throw new CatalogueUnavailable('Catalogue request failed', { cause: error });
  }
  if (response.status === 429 || response.status === 403) {
    limiter.pause(PAUSE_MS);
    throw new CatalogueUnavailable(`Catalogue refused the request (${response.status})`);
  }
  if (!response.ok) throw new CatalogueUnavailable(`Catalogue returned HTTP ${response.status}`);
  let body;
  try {
    body = await response.json();
  } catch (error) {
    throw new CatalogueUnavailable('Catalogue returned an unreadable body', { cause: error });
  }
  if (isErrorBody(body)) {
    limiter.pause(PAUSE_MS);
    throw new CatalogueUnavailable('Catalogue reported an error');
  }
  return body;
}

export function createDeezer({ fetch, limiter, timeoutMs }) {
  return {
    async search(song, { priority } = {}) {
      const url = `https://api.deezer.com/search?limit=25&q=${encodeURIComponent(searchText(song))}`;
      const body = await getJson({ fetch, limiter, timeoutMs }, url, priority, (b) => Boolean(b?.error));
      const data = Array.isArray(body?.data) ? body.data : [];
      return data.map((d) => ({
        artist: d.artist?.name ?? '',
        title: d.title ?? '',
        album: d.album?.title ?? '',
        explicit: typeof d.explicit_lyrics === 'boolean' ? d.explicit_lyrics : undefined,
      }));
    },
  };
}

const appleExplicit = (value) => {
  if (value === 'explicit') return true;
  if (value === 'notExplicit' || value === 'cleaned') return false;
  return undefined;
};

export function createApple({ fetch, limiter, timeoutMs }) {
  return {
    async search(song, { priority } = {}) {
      const url = `https://itunes.apple.com/search?media=music&entity=song&limit=25&term=${encodeURIComponent(searchText(song))}`;
      const body = await getJson({ fetch, limiter, timeoutMs }, url, priority, (b) => Boolean(b?.error));
      const results = Array.isArray(body?.results) ? body.results : [];
      return results.map((d) => ({
        artist: d.artistName ?? '',
        title: d.trackName ?? '',
        album: d.collectionName ?? '',
        explicit: appleExplicit(d.trackExplicitness),
      }));
    },
  };
}

/** The shared stores: profiles, the content service that rules on explicit music, the song search and saved searches. */

import path from 'node:path';

import { config } from '../config.js';
import { manager } from '../heos/manager.js';
import { SOURCE_IDS } from '../heos/protocol.js';
import { SongSearch } from '../library/search.js';
import { JsonFile } from '../store/json-file.js';
import { Profiles } from '../profiles/profiles.js';
import { Searches } from '../searches/searches.js';
import { createApple, createDeezer } from './catalogues.js';
import { createAutoChecker, createMockChecker, createNoneChecker, createOnlineChecker } from './checkers.js';
import { RateLimiter } from './limiter.js';
import { HeadStart } from './headstart.js';
import { ContentService } from './service.js';

const file = (name, defaults) => new JsonFile(path.join(config.dataDir, name), defaults);

function createOnline() {
  return createOnlineChecker({
    deezer: createDeezer({ fetch: (...args) => fetch(...args), limiter: new RateLimiter({ limit: 40, intervalMs: 5000 }) }),
    apple: createApple({ fetch: (...args) => fetch(...args), limiter: new RateLimiter({ limit: 15, intervalMs: 60_000 }) }),
  });
}

function createChecker(mode) {
  switch (mode) {
    case 'online':
      return createOnline();
    case 'mock':
      return createMockChecker();
    case 'none':
      return createNoneChecker();
    default:
      if (mode !== 'auto') console.warn(`[content] unknown HEOS_CONTENT_CHECK "${mode}"; using auto`);
      return createAutoChecker({ online: createOnline(), mock: createMockChecker(), isSimulator: () => manager.mode === 'mock' });
  }
}

export const profiles = new Profiles(file('profiles.json', () => ({ profiles: [] })));

export const searches = new Searches(file('saved-searches.json', () => ({ searches: [] })));

export const content = new ContentService({
  checker: createChecker(config.contentCheck),
  cacheFile: file('content-cache.json', () => ({ verdicts: {} })),
  approvalsFile: file('kid-approvals.json', () => ({ approvals: {} })),
});

// Titles only go out for checking when someone actually has a kid profile.
export const headStart = new HeadStart({
  getClient: () => (manager.client?.connected ? manager.client : null),
  content,
  hasKids: () => profiles.list().some((p) => p.kind === 'kid'),
});
profiles.on('change', () => headStart.kidsChanged());

export const songSearch = new SongSearch({ getClient: () => manager.require() });

// What was read belongs to one account on one system. Reconnecting to the same system keeps the client, and the lists.
let searched = null;
manager.on('status', () => {
  if (!manager.client || manager.client === searched) return;
  searched = manager.client;
  songSearch.forget();
});
manager.on('heos-event', ({ type }) => {
  if (type === 'user_changed') songSearch.forget();
  // Sent when a playlist is saved, renamed or deleted, also from the HEOS app.
  if (type === 'sources_changed') songSearch.forget(SOURCE_IDS.PLAYLISTS);
});

/** Read every data file. Never rejects for a bad file: stores fall back to defaults. */
export async function loadStores() {
  await Promise.all([profiles.load(), searches.load(), content.load()]);
}

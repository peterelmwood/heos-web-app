/** The shared stores: profiles, and the content service that rules on explicit music. */

import path from 'node:path';

import { config } from '../config.js';
import { manager } from '../heos/manager.js';
import { JsonFile } from '../store/json-file.js';
import { Profiles } from '../profiles/profiles.js';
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

/** Read every data file. Never rejects for a bad file: stores fall back to defaults. */
export async function loadStores() {
  await Promise.all([profiles.load(), content.load()]);
}

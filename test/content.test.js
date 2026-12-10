/** Content filter: normalising and strict catalogue matching. */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
  artistNames,
  matchVerdict,
  normTitle,
  searchText,
  songKey,
  songOf,
  titleLabel,
} from '../server/content/normalise.js';
import { JsonFile } from '../server/store/json-file.js';
import { MockHeosDevice } from '../server/heos/mock/device.js';
import { HeosClient } from '../server/heos/client.js';
import { HeadStart } from '../server/content/headstart.js';
import { ContentService } from '../server/content/service.js';
import { RateLimiter } from '../server/content/limiter.js';
import { CatalogueUnavailable, createApple, createDeezer } from '../server/content/catalogues.js';
import {
  createAutoChecker,
  createMockChecker,
  createNoneChecker,
  createOnlineChecker,
} from '../server/content/checkers.js';

describe('normalise', () => {
  test('titleLabel reads source labels', () => {
    assert.equal(titleLabel('Baby Got Back [Explicit]'), 'explicit');
    assert.equal(titleLabel('Baby Got Back (Explicit)'), 'explicit');
    assert.equal(titleLabel('Song (Radio Edit)'), 'clean');
    assert.equal(titleLabel('Song [Clean]'), 'clean');
    assert.equal(titleLabel('Song [Edited]'), 'clean');
    assert.equal(titleLabel('Song (Explicit Version)'), 'explicit');
    assert.equal(titleLabel('Song [Explicit Content]'), 'explicit');
    assert.equal(titleLabel('Song [Clean] [Explicit Content]'), 'explicit');
    assert.equal(titleLabel('Zombie'), null);
  });

  test('songOf accepts browse, queue and plain shapes and decodes %26', () => {
    const browse = songOf({ name: 'Monster [feat. JAŸ-Z %26 Rick Ross]', artist: 'Kanye West', album: 'X' });
    assert.ok(browse.title.includes('&'));
    assert.equal(browse.artist, 'Kanye West');
    assert.deepEqual(songOf({ song: 'Zombie', artist: 'The Cranberries', album: 'No Need' }),
      { artist: 'The Cranberries', title: 'Zombie', album: 'No Need' });
    assert.deepEqual(songOf({ title: 'A', artist: 'B' }), { artist: 'B', title: 'A', album: '' });
  });

  test('normTitle drops edition notes but keeps real subtitles', () => {
    assert.equal(normTitle('Part of Your World (From "The Little Mermaid" Soundtrack)'), normTitle('Part of Your World'));
    assert.equal(normTitle("Somebody's Watching Me (Single Version)"), normTitle("Somebody's Watching Me"));
    assert.equal(normTitle('Halloween Theme - Main Title'), normTitle('Halloween Theme'));
    assert.equal(normTitle('The Monster [feat. Rihanna] [Explicit]'), normTitle('The Monster'));
    assert.equal(normTitle('Rock & Roll'), 'rockandroll');
    assert.notEqual(normTitle('Day-O (The Banana Boat Song)'), normTitle('Day-O'));
  });

  test('artistNames splits, folds accents and drops noise', () => {
    assert.ok(artistNames('Jodi Benson & Disney').includes('jodibenson'));
    assert.deepEqual(artistNames('Mötley Crüe'), ['motleycrue']);
    assert.deepEqual(artistNames('The Cranberries'), ['cranberries']);
    assert.deepEqual(artistNames('Chorus - Bambi'), ['bambi']);
    assert.deepEqual(artistNames('Eminem feat. Rihanna'), ['eminem', 'rihanna']);
    assert.deepEqual(artistNames(''), []);
  });

  test('songKey and searchText', () => {
    assert.equal(songKey({ artist: 'The Cranberries', title: 'Zombie (Remastered)', album: 'No Need' }),
      'cranberries|zombie|noneed');
    assert.equal(songKey({ artist: '', title: 'X', album: '' }), '|x|');
    assert.equal(searchText({ artist: 'Mötley Crüe feat. X', title: 'Girls (Live) [Explicit]', album: '' }),
      'Mötley Crüe Girls');
  });

  describe('matchVerdict', () => {
    const song = { artist: 'Eminem', title: 'The Monster', album: 'Reload' };
    const c = (o) => ({ artist: 'Eminem', title: 'The Monster', album: 'Other', explicit: false, ...o });

    test('no artist is unknown', () => {
      assert.equal(matchVerdict({ ...song, artist: '' }, [c()]), 'unknown');
    });
    test('all clean / all explicit', () => {
      assert.equal(matchVerdict(song, [c(), c()]), 'clean');
      assert.equal(matchVerdict(song, [c({ explicit: true }), c({ explicit: true })]), 'explicit');
    });
    test('an unrated candidate counts as explicit', () => {
      assert.equal(matchVerdict(song, [c({ explicit: undefined })]), 'explicit');
      assert.equal(matchVerdict(song, [c({ explicit: null })]), 'explicit');
      assert.equal(matchVerdict(song, [c({ explicit: 'false' })]), 'explicit');
    });
    test('mixed editions are ambiguous', () => {
      assert.equal(matchVerdict(song, [c(), c({ explicit: true })]), 'ambiguous');
    });
    test('another artist or no candidates is unknown', () => {
      assert.equal(matchVerdict(song, [c({ artist: 'Someone Else' })]), 'unknown');
      assert.equal(matchVerdict(song, []), 'unknown');
    });
    test('album breaks a tie', () => {
      assert.equal(matchVerdict(song, [c({ album: 'Reload (Deluxe)' }), c({ album: 'Hits', explicit: true })]), 'clean');
      assert.equal(matchVerdict(song, [c({ album: 'Reload' }), c({ album: 'Hits', explicit: true })]), 'clean');
      assert.equal(matchVerdict(song, [c({ album: 'Hits' }), c({ album: 'Reload', explicit: true })]), 'explicit');
    });
  });
});

describe('limiter', () => {
  /** Fake clock: timers fire only when `advance` moves time past them. */
  function fakeClock() {
    let time = 0;
    let timers = [];
    return {
      now: () => time,
      setTimer: (fn, ms) => {
        const timer = { at: time + ms, fn };
        timers.push(timer);
        return timer;
      },
      async advance(ms) {
        const target = time + ms;
        for (;;) {
          timers.sort((a, b) => a.at - b.at);
          const next = timers[0];
          if (!next || next.at > target) break;
          timers.shift();
          time = Math.max(time, next.at);
          next.fn();
          await new Promise((resolve) => setImmediate(resolve));
        }
        time = target;
        await new Promise((resolve) => setImmediate(resolve));
      },
    };
  }

  function setup(limit = 2, intervalMs = 1000) {
    const clock = fakeClock();
    const limiter = new RateLimiter({ limit, intervalMs, now: clock.now, setTimer: clock.setTimer });
    const started = [];
    const add = (name, priority) => limiter.schedule(async () => { started.push(name); return name; }, { priority });
    return { clock, limiter, started, add };
  }

  test('never starts more than limit tasks per interval', async () => {
    const { clock, started, add } = setup(2, 1000);
    for (let i = 1; i <= 5; i += 1) add(`t${i}`, 'background');
    await clock.advance(0);
    assert.equal(started.length, 2);
    await clock.advance(1000);
    assert.equal(started.length, 4);
    await clock.advance(1000);
    assert.equal(started.length, 5);
  });

  test('kid tasks jump ahead of queued background tasks', async () => {
    const { clock, started, add } = setup(1, 1000);
    add('first', 'background');
    add('b1', 'background');
    add('b2', 'background');
    add('b3', 'background');
    add('kid', 'kid');
    await clock.advance(0);
    assert.deepEqual(started, ['first']);
    await clock.advance(1000);
    assert.deepEqual(started, ['first', 'kid']);
    await clock.advance(3000);
    assert.deepEqual(started, ['first', 'kid', 'b1', 'b2', 'b3']);
  });

  test('pause() delays every queued task', async () => {
    const { clock, limiter, started, add } = setup(5, 1000);
    limiter.pause(30000);
    add('a', 'kid');
    add('b', 'background');
    assert.equal(limiter.pending, 2);
    await clock.advance(29999);
    assert.equal(started.length, 0);
    await clock.advance(1);
    assert.deepEqual(started, ['a', 'b']);
    assert.equal(limiter.pending, 0);
  });

  test('window slides: a slot frees one interval after its own start', async () => {
    const { clock, started, add } = setup(2, 1000);
    add('A', 'background');
    await clock.advance(600);
    add('B', 'background');
    add('C', 'background');
    assert.deepEqual(started, ['A', 'B']);
    await clock.advance(399);
    assert.deepEqual(started, ['A', 'B']);
    await clock.advance(1);
    assert.deepEqual(started, ['A', 'B', 'C']);
    add('D', 'background');
    await clock.advance(599);
    assert.deepEqual(started, ['A', 'B', 'C']);
    await clock.advance(1);
    assert.deepEqual(started, ['A', 'B', 'C', 'D']);
  });

  for (const [label, make] of [
    ['rejects', () => async () => { throw new Error('boom'); }],
    ['throws synchronously', () => () => { throw new Error('boom'); }],
  ]) {
    test(`a task that ${label} rejects its own promise only and still uses its slot`, async () => {
      const { clock, limiter, started, add } = setup(1, 1000);
      const bad = limiter.schedule(make(), { priority: 'kid' });
      const next = add('next', 'background');
      await assert.rejects(bad, /boom/);
      await clock.advance(999);
      assert.equal(started.length, 0);
      assert.equal(limiter.pending, 1);
      await clock.advance(1);
      assert.deepEqual(started, ['next']);
      assert.equal(await next, 'next');
    });
  }

  test('constructor rejects invalid limit and intervalMs', () => {
    assert.throws(() => new RateLimiter({ limit: 0, intervalMs: 1000 }), RangeError);
    assert.throws(() => new RateLimiter({ limit: 1.5, intervalMs: 1000 }), RangeError);
    assert.throws(() => new RateLimiter({ limit: 1, intervalMs: Number.NaN }), RangeError);
    assert.throws(() => new RateLimiter({ limit: 1, intervalMs: 0 }), RangeError);
    assert.throws(() => new RateLimiter({ limit: 1, intervalMs: Infinity }), RangeError);
  });
});

describe('checkers', () => {
  const song = { artist: 'Yuki', title: 'Hello', album: 'Alb' };
  const makeLimiter = () => {
    const limiter = { paused: [], scheduled: [], schedule: (fn, opts) => { limiter.scheduled.push(opts); return fn(); }, pause: (ms) => limiter.paused.push(ms) };
    return limiter;
  };
  const reply = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const fakeFetch = (...replies) => {
    const calls = [];
    const fn = async (url, ...rest) => {
      calls.push({ url, rest });
      const next = replies.length > 1 ? replies.shift() : replies[0];
      if (next instanceof Error) throw next;
      return next;
    };
    fn.calls = calls;
    return fn;
  };
  const dz = (artist, title, album, explicit) => ({ artist: { name: artist }, title, album: { title: album }, explicit_lyrics: explicit });
  const ap = (artist, title, album, trackExplicitness) => ({ artistName: artist, trackName: title, collectionName: album, trackExplicitness });

  test('deezer sends a loose encoded query, no headers, and maps candidates', async () => {
    const f = fakeFetch(reply({ data: [dz('Yuki', 'Hello', 'Alb', false), { artist: { name: 'Y' }, title: 'T', album: { title: 'A' } }] }));
    const limiter = makeLimiter();
    const out = await createDeezer({ fetch: f, limiter }).search({ artist: 'Yuki & Co', title: 'Hello (Live)', album: 'x' }, { priority: 'kid' });
    assert.match(f.calls[0].url, /^https:\/\/api\.deezer\.com\/search\?limit=25&q=/);
    assert.equal(f.calls[0].url.includes('artist:"'), false);
    assert.equal(f.calls[0].url.includes(encodeURIComponent(searchText({ artist: 'Yuki & Co', title: 'Hello (Live)' }))), true);
    assert.equal(f.calls[0].rest[0]?.headers, undefined);
    assert.deepEqual(limiter.scheduled, [{ priority: 'kid' }]);
    assert.deepEqual(out[0], { artist: 'Yuki', title: 'Hello', album: 'Alb', explicit: false });
    assert.equal(out[1].explicit, undefined);
  });

  test('apple maps explicitness: explicit, notExplicit, cleaned, missing', async () => {
    const f = fakeFetch(reply({ results: [ap('A', 'a', 'x', 'explicit'), ap('A', 'b', 'x', 'notExplicit'), ap('A', 'c', 'x', 'cleaned'), ap('A', 'd', 'x')] }));
    const out = await createApple({ fetch: f, limiter: makeLimiter() }).search(song, { priority: 'background' });
    assert.match(f.calls[0].url, /^https:\/\/itunes\.apple\.com\/search\?media=music&entity=song&limit=25&term=/);
    assert.deepEqual(out.map((c) => c.explicit), [true, false, false, undefined]);
    assert.deepEqual(out[0], { artist: 'A', title: 'a', album: 'x', explicit: true });
  });

  test('deezer error body or 429/403 pauses 30s and throws', async () => {
    for (const r of [reply({ error: { code: 4 } }), reply({}, 429), reply({}, 403)]) {
      const limiter = makeLimiter();
      await assert.rejects(createDeezer({ fetch: fakeFetch(r), limiter }).search(song, { priority: 'kid' }), CatalogueUnavailable);
      assert.deepEqual(limiter.paused, [30000]);
    }
    const limiter = makeLimiter();
    await assert.rejects(createApple({ fetch: fakeFetch(reply({}, 429)), limiter }).search(song, { priority: 'kid' }), CatalogueUnavailable);
    assert.deepEqual(limiter.paused, [30000]);
  });

  test('requests carry a timeout signal and nothing else', async () => {
    for (const create of [createDeezer, createApple]) {
      const f = fakeFetch(reply({ data: [], results: [] }));
      await create({ fetch: f, limiter: makeLimiter() }).search(song, { priority: 'kid' });
      assert.equal(f.calls[0].rest.length, 1);
      assert.deepEqual(Object.keys(f.calls[0].rest[0]), ['signal']);
      assert.ok(f.calls[0].rest[0].signal instanceof AbortSignal);
    }
  });

  test('a request that never answers is aborted and becomes CatalogueUnavailable', async () => {
    // Resolves never; rejects only when its signal aborts.
    const hang = (url, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal.reason));
    });
    for (const create of [createDeezer, createApple]) {
      const limiter = makeLimiter();
      const search = create({ fetch: hang, limiter, timeoutMs: 20 }).search(song, { priority: 'kid' });
      let guard;
      const tooLong = new Promise((_, reject) => { guard = setTimeout(() => reject(new Error('request was never aborted')), 2000); });
      try {
        await assert.rejects(Promise.race([search, tooLong]),
          (error) => error instanceof CatalogueUnavailable && error.cause?.name === 'TimeoutError');
      } finally {
        clearTimeout(guard);
      }
      assert.deepEqual(limiter.paused, []);
    }
  });

  test('network failure, other status or bad body throws without pausing', async () => {
    const bad = { ok: true, status: 200, json: async () => { throw new SyntaxError('x'); } };
    for (const r of [new Error('down'), reply({}, 500), bad]) {
      const limiter = makeLimiter();
      await assert.rejects(createDeezer({ fetch: fakeFetch(r), limiter }).search(song, { priority: 'kid' }), CatalogueUnavailable);
      assert.deepEqual(limiter.paused, []);
    }
  });

  const stub = (result) => ({ calls: 0, search: async function () { this.calls += 1; if (result instanceof Error) throw result; return result; } });
  const match = (explicit, album = 'Alb') => ({ artist: 'Yuki', title: 'Hello', album, explicit });

  test('online: clean Deezer match skips Apple', async () => {
    const deezer = stub([match(false)]); const apple = stub([]);
    assert.equal(await createOnlineChecker({ deezer, apple }).lookup(song, { priority: 'kid' }), 'clean');
    assert.equal(apple.calls, 0);
  });

  test('online: Deezer empty, Apple explicit match -> explicit', async () => {
    const checker = createOnlineChecker({ deezer: stub([]), apple: stub([match(true)]) });
    assert.equal(await checker.lookup(song, { priority: 'kid' }), 'explicit');
  });

  test('online: ambiguous -> clean', async () => {
    const checker = createOnlineChecker({ deezer: stub([match(true, 'Other'), match(false, 'Other2')]), apple: stub([]) });
    assert.equal(await checker.lookup({ ...song, album: 'None' }, { priority: 'kid' }), 'clean');
  });

  test('online: unrated Apple candidate is explicit', async () => {
    const f = fakeFetch(reply({ results: [ap('Yuki', 'Hello', 'Alb')] }));
    const checker = createOnlineChecker({ deezer: stub([]), apple: createApple({ fetch: f, limiter: makeLimiter() }) });
    assert.equal(await checker.lookup(song, { priority: 'kid' }), 'explicit');
  });

  test('online: Deezer unavailable, Apple clean -> clean; both unavailable throws', async () => {
    const down = new CatalogueUnavailable('x');
    assert.equal(await createOnlineChecker({ deezer: stub(down), apple: stub([match(false)]) }).lookup(song, { priority: 'kid' }), 'clean');
    await assert.rejects(createOnlineChecker({ deezer: stub(down), apple: stub(down) }).lookup(song, { priority: 'kid' }), CatalogueUnavailable);
  });

  test('online: no match anywhere -> unknown', async () => {
    assert.equal(await createOnlineChecker({ deezer: stub([]), apple: stub([]) }).lookup(song, { priority: 'kid' }), 'unknown');
  });

  test('mock checker uses contentFlags', async () => {
    const c = createMockChecker();
    const look = (title) => c.lookup({ artist: 'Yuki & the Static', title, album: 'Loud Colours' }, { priority: 'kid' });
    assert.equal(await look('Afterparty'), 'explicit');
    assert.equal(await look('Bubblegum Static'), 'explicit');
    assert.equal(await look('Supercut'), 'unknown');
    assert.equal(await c.lookup({ artist: 'Aurora Field', title: 'Polar Drift', album: 'Northern Signals' }, {}), 'clean');
    assert.equal(await c.lookup({ artist: 'Nobody', title: 'Nothing', album: '' }, {}), 'unknown');
  });

  test('none checker is unknown; auto delegates by isSimulator', async () => {
    assert.equal(await createNoneChecker().lookup(song, {}), 'unknown');
    const online = { lookup: async () => 'explicit' }; const mock = { lookup: async () => 'clean' };
    let sim = true;
    const auto = createAutoChecker({ online, mock, isSimulator: () => sim });
    assert.equal(await auto.lookup(song, {}), 'clean');
    sim = false;
    assert.equal(await auto.lookup(song, {}), 'explicit');
  });
});

describe('ContentService', () => {
  const song = (name, artist, album = '') => ({ type: 'song', name, artist, album });
  const DAY = 24 * 60 * 60 * 1000;
  let dir;
  let clock;

  const build = async (verdicts = {}, { failWith } = {}) => {
    const calls = [];
    const checker = {
      async lookup(s) {
        calls.push(s.title);
        if (failWith) throw failWith;
        return verdicts[s.title] ?? 'unknown';
      },
    };
    const service = new ContentService({
      checker,
      cacheFile: new JsonFile(path.join(dir, 'cache.json'), () => ({ verdicts: {} })),
      approvalsFile: new JsonFile(path.join(dir, 'approvals.json'), () => ({ approvals: {} })),
      now: () => clock,
    });
    await service.load();
    return { service, calls };
  };

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'content-service-'));
    clock = 1_000_000_000_000;
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  test('a title label beats the cache; a parent approval beats the label', async () => {
    const item = song('Loud [Explicit]', 'Yuki');
    const { service: s2 } = await build({ 'Loud [Explicit]': 'clean' });
    // Seed a clean verdict for the labelled title straight into the cache.
    await s2.cacheFile.update((d) => { d.verdicts[songKey(songOf(item))] = { verdict: 'clean', checkedAt: clock }; });
    assert.equal(s2.rating(item), 'explicit');
    assert.equal(s2.kidStatus(item), 'blocked');
    await s2.approve(item);
    assert.equal(s2.kidStatus(item), 'allowed');
  });

  test('approving an album allows its songs, even ones rated explicit', async () => {
    const { service } = await build({ Afterparty: 'explicit' });
    const track = song('Afterparty', 'Yuki & the Static', 'Loud Colours');
    await service.check([track]);
    assert.equal(service.kidStatus(track), 'blocked');
    const album = { type: 'album', name: 'Loud Colours', artist: 'Yuki & the Static' };
    const approved = await service.approve(album);
    assert.equal(approved.kind, 'album');
    assert.equal(approved.label, 'Loud Colours — Yuki & the Static');
    assert.equal(service.kidStatus(track), 'allowed');
    assert.equal(service.kidStatus(song('Afterparty', 'Someone Else', 'Loud Colours')), 'checking');
  });

  test('check stores verdicts, emits once per batch, and does not re-ask', async () => {
    const { service, calls } = await build({ A: 'clean', B: 'explicit' });
    const events = [];
    service.on('verdicts', (e) => events.push(e));
    const items = [song('A', 'X'), song('B', 'X')];
    assert.equal(service.kidStatus(items[0]), 'checking');
    await service.check(items, { priority: 'kid' });
    assert.equal(events.length, 1);
    assert.equal(events[0].keys.length, 2);
    assert.equal(service.kidStatus(items[0]), 'allowed');
    assert.equal(service.kidStatus(items[1]), 'blocked');
    await service.check(items);
    assert.deepEqual(calls, ['A', 'B']);
    assert.equal(events.length, 1);
  });

  test('approving a song from the [Clean] album does not approve it on the [Explicit] album', async () => {
    const { service } = await build({ Puke: 'explicit' });
    const clean = song('Puke', 'Eminem', 'Encore [Clean]');
    const explicit = song('Puke', 'Eminem', 'Encore [Explicit]');
    await service.check([clean, explicit]);
    await service.approve(clean);
    assert.equal(service.kidStatus(clean), 'allowed');
    assert.equal(service.kidStatus(explicit), 'blocked');
  });

  test('a slow lookup does not hold back the verdicts that are already known', async () => {
    let releaseSlow;
    const slow = new Promise((resolve) => { releaseSlow = resolve; });
    const service = new ContentService({
      checker: { lookup: async (s) => (s.title === 'Slow' ? slow : 'clean') },
      cacheFile: new JsonFile(path.join(dir, 'cache.json'), () => ({ verdicts: {} })),
      approvalsFile: new JsonFile(path.join(dir, 'approvals.json'), () => ({ approvals: {} })),
      now: () => clock,
    });
    await service.load();
    const events = [];
    service.on('verdicts', (e) => events.push(e));
    const fast = song('Fast', 'X');
    const slowSong = song('Slow', 'X');
    const all = service.check([fast, slowSong]);
    // A second caller asking only for the fast song is answered without waiting for the slow one.
    await service.check([fast]);
    assert.equal(service.kidStatus(fast), 'allowed');
    assert.equal(service.kidStatus(slowSong), 'checking');
    assert.equal(events.length, 1);
    releaseSlow('explicit');
    await all;
    assert.equal(service.kidStatus(slowSong), 'blocked');
    assert.equal(events.length, 2);
  });

  test('queue items (no type) are treated as songs', async () => {
    const { service } = await build({ Q: 'clean' });
    const queued = { qid: 1, mid: '9', song: 'Q', album: '', artist: 'X' };
    await service.check([queued]);
    assert.equal(service.kidStatus(queued), 'allowed');
  });

  test('concurrent checks of the same song call the checker once', async () => {
    const { service, calls } = await build({ A: 'clean' });
    const events = [];
    service.on('verdicts', (e) => events.push(e));
    const item = song('A', 'X');
    await Promise.all([service.check([item]), service.check([item])]);
    assert.deepEqual(calls, ['A']);
    assert.equal(events.length, 1);
    assert.equal(service.rating(item), 'clean');
  });

  test('CatalogueUnavailable is not cached and the song stays checking', async () => {
    const { service } = await build({}, { failWith: new CatalogueUnavailable('down') });
    const events = [];
    service.on('verdicts', (e) => events.push(e));
    const item = song('A', 'X');
    await service.check([item]);
    assert.equal(service.rating(item), null);
    assert.equal(service.kidStatus(item), 'checking');
    assert.equal(events.length, 0);
  });

  test('an unknown verdict is retried after 30 days; clean is kept', async () => {
    const { service } = await build({ A: 'unknown', B: 'clean' });
    await service.check([song('A', 'X'), song('B', 'X')]);
    assert.equal(service.rating(song('A', 'X')), 'unknown');
    assert.equal(service.kidStatus(song('A', 'X')), 'blocked');
    clock += 31 * DAY;
    assert.equal(service.rating(song('A', 'X')), null);
    assert.equal(service.kidStatus(song('A', 'X')), 'checking');
    assert.equal(service.rating(song('B', 'X')), 'clean');
  });

  test('none-checker verdicts are kept in memory only, never in the cache file', async () => {
    const files = () => ({
      cacheFile: new JsonFile(path.join(dir, 'cache.json'), () => ({ verdicts: {} })),
      approvalsFile: new JsonFile(path.join(dir, 'approvals.json'), () => ({ approvals: {} })),
    });
    const service = new ContentService({ checker: createNoneChecker(), ...files(), now: () => clock });
    await service.load();
    const item = song('A', 'X');
    await service.check([item]);
    assert.equal(service.rating(item), 'unknown');
    assert.equal(service.kidStatus(item), 'blocked');
    assert.deepEqual(service.cacheFile.value.verdicts, {});

    // After a restart (say, with HEOS_CONTENT_CHECK switched back on) the song is looked up again.
    const { service: again } = await build({ A: 'clean' });
    assert.equal(again.rating(item), null);
    await again.check([item]);
    assert.equal(again.kidStatus(item), 'allowed');
  });

  test('verdicts and approvals survive a reload', async () => {
    const { service } = await build({ A: 'clean' });
    await service.check([song('A', 'X')]);
    await service.approve({ type: 'station', name: 'Radio One' });
    const { service: again } = await build();
    assert.equal(again.rating(song('A', 'X')), 'clean');
    assert.equal(again.kidStatus({ type: 'station', name: 'Radio One' }), 'allowed');
  });

  test('stations need approval; inputs and plain containers are allowed', async () => {
    const { service } = await build();
    const station = { type: 'station', name: 'Radio One' };
    assert.equal(service.kidStatus(station), 'blocked');
    await service.approve(station);
    assert.equal(service.kidStatus(station), 'allowed');
    assert.equal(service.kidStatus({ type: 'media_input', name: 'AUX In', playableInput: true }), 'allowed');
    assert.equal(service.kidStatus({ type: 'playlist', name: 'Mix' }), 'allowed');
    assert.equal(service.kidStatus({ type: 'album', name: 'Fine Album', artist: 'X' }), 'allowed');
    assert.equal(service.kidStatus({ type: 'album', name: 'Bad Album [Explicit]', artist: 'X' }), 'blocked');
  });

  test('approvals list, key and unapprove', async () => {
    const { service } = await build();
    const track = song('Afterparty', 'Yuki', 'Loud');
    const { key, label, kind } = await service.approve(track);
    assert.equal(key, service.approvalKeyFor(track));
    assert.equal(kind, 'song');
    assert.equal(label, 'Afterparty — Yuki');
    assert.deepEqual(service.listApprovals().map((a) => a.key), [key]);
    assert.equal(await service.unapprove(key), true);
    assert.equal(await service.unapprove(key), false);
    assert.equal(service.isApproved(track), false);
  });

  const quiet = (t) => t.mock.method(console, 'warn', () => {});

  test('check never rejects: a failing song stays checking and is retried later', async (t) => {
    const warn = quiet(t);
    let broken = true;
    const events = [];
    const svc = new ContentService({
      checker: { async lookup(s) { if (s.title === 'Bad' && broken) throw new Error('boom'); return 'clean'; } },
      cacheFile: new JsonFile(path.join(dir, 'c2.json'), () => ({ verdicts: {} })),
      approvalsFile: new JsonFile(path.join(dir, 'a2.json'), () => ({ approvals: {} })),
      now: () => clock,
    });
    svc.on('verdicts', (e) => events.push(e));
    await svc.check([song('Good', 'X'), song('Bad', 'X')]);
    assert.equal(svc.kidStatus(song('Good', 'X')), 'allowed');
    assert.equal(svc.kidStatus(song('Bad', 'X')), 'checking');
    assert.equal(events.length, 1);
    assert.equal(warn.mock.callCount(), 1);
    broken = false;
    await svc.check([song('Bad', 'X')]);
    assert.equal(svc.kidStatus(song('Bad', 'X')), 'allowed');
  });

  test('check survives a failing cache write and a throwing listener', async (t) => {
    quiet(t);
    const { service } = await build({ A: 'clean' });
    service.cacheFile.update = async () => { throw new Error('disk full'); };
    let emitted = 0;
    service.on('verdicts', () => { emitted += 1; throw new Error('listener'); });
    await service.check([song('A', 'X')]);
    assert.equal(emitted, 1);
    assert.equal(service.rating(song('A', 'X')), 'clean');
  });

  test('hasApproval is true only for a direct approval, not one inherited from the album', async () => {
    const { service } = await build();
    const track = song('Afterparty', 'Yuki & the Static', 'Loud Colours');
    const album = { type: 'album', name: 'Loud Colours', artist: 'Yuki & the Static' };
    await service.approve(album);
    assert.equal(service.isApproved(track), true);
    assert.equal(service.hasApproval(service.approvalKeyFor(track)), false);
    assert.equal(service.hasApproval(service.approvalKeyFor(album)), true);
    assert.equal(service.hasApproval('toString'), false);
  });

  describe('approvals keep the edition label', () => {
    const encore = (label) => ({ type: 'album', name: `Encore${label}`, artist: 'Eminem' });

    test('approving the clean album does not approve the explicit album', async () => {
      const { service } = await build();
      await service.approve(encore(' [Clean]'));
      assert.equal(service.kidStatus(encore(' [Explicit]')), 'blocked');
    });

    test('approving the clean album does not approve an explicit song on the explicit album', async () => {
      const { service } = await build();
      await service.approve(encore(' [Clean]'));
      assert.equal(service.kidStatus(song('Puke [Explicit]', 'Eminem', 'Encore [Explicit]')), 'blocked');
    });

    test('approving the clean song does not approve the explicit song', async () => {
      const { service } = await build();
      await service.approve(song('Lose Yourself [Clean]', 'Eminem', '8 Mile'));
      assert.equal(service.kidStatus(song('Lose Yourself [Explicit]', 'Eminem', '8 Mile')), 'blocked');
    });

    test('approving an unlabelled album still approves its unlabelled songs', async () => {
      const { service } = await build({ Mockingbird: 'explicit' });
      const track = song('Mockingbird', 'Eminem', 'Encore');
      await service.check([track]);
      assert.equal(service.kidStatus(track), 'blocked');
      await service.approve(encore(''));
      assert.equal(service.kidStatus(track), 'allowed');
    });
  });

  test('unapprove ignores inherited keys', async () => {
    const { service } = await build();
    assert.equal(await service.unapprove('constructor'), false);
  });

  test('approve rejects unsupported and untitled items', async () => {
    const { service } = await build();
    await assert.rejects(service.approve({ type: 'playlist', name: 'Mix' }), TypeError);
    await assert.rejects(service.approve({ type: 'media_input', name: 'AUX', playableInput: true }), TypeError);
    await assert.rejects(service.approve({ type: 'container', name: 'Folder' }), TypeError);
    await assert.rejects(service.approve({ type: 'song', name: '', artist: 'X' }), TypeError);
    await assert.rejects(service.approve({ type: 'station', name: '  ' }), TypeError);
  });

  test('null items do not throw', async () => {
    const { service } = await build();
    assert.equal(service.rating(null), null);
    assert.equal(service.kidStatus(null), 'checking');
  });

  test('malformed cache entries are re-checked', async () => {
    const { service } = await build();
    const k = (n) => songKey(songOf(song(n, 'X')));
    await service.cacheFile.update((d) => {
      d.verdicts[k('A')] = 'clean';
      d.verdicts[k('B')] = { verdict: 'maybe', checkedAt: clock };
      d.verdicts[k('C')] = { verdict: 'unknown' };
    });
    for (const n of ['A', 'B', 'C']) assert.equal(service.rating(song(n, 'X')), null);
  });
});

describe('HeadStart', () => {
  let dir;
  let device;
  let client;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'headstart-'));
    device = new MockHeosDevice({ port: 0 });
    const { host, port } = await device.start();
    client = new HeosClient({ host, port });
    await client.connect();
  });
  afterEach(async () => {
    await client.close();
    await device.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const buildService = async (priorities) => {
    const mock = createMockChecker();
    const service = new ContentService({
      checker: { lookup: (song, options) => { priorities.push(options?.priority); return mock.lookup(song, options); } },
      cacheFile: new JsonFile(path.join(dir, 'cache.json'), () => ({ verdicts: {} })),
      approvalsFile: new JsonFile(path.join(dir, 'approvals.json'), () => ({ approvals: {} })),
    });
    await service.load();
    return service;
  };

  test('runOnce rates every playlist song, in the background', async () => {
    const priorities = [];
    const service = await buildService(priorities);
    const headStart = new HeadStart({ getClient: () => client, content: service, setTimer: () => 0, clearTimer: () => {} });
    const browse = await client.browse({ sid: 1025 });
    const songs = [];
    for (const playlist of browse.items) {
      songs.push(...(await client.browse({ sid: 1025, cid: playlist.cid })).items.filter((i) => i.mid));
    }
    assert.ok(songs.length > 0);
    const result = await headStart.runOnce();
    assert.ok(result.songs >= songs.length);
    for (const item of songs) assert.notEqual(service.rating(item), null, item.name);
    assert.ok(priorities.length > 0);
    assert.ok(priorities.every((p) => p === 'background'));
  });

  test('runOnce skips without a client and shares an in-flight run', async () => {
    const service = await buildService([]);
    const none = new HeadStart({ getClient: () => null, content: service, setTimer: () => 0, clearTimer: () => {} });
    assert.deepEqual(await none.runOnce(), { songs: 0 });
    const headStart = new HeadStart({ getClient: () => client, content: service, setTimer: () => 0, clearTimer: () => {} });
    const first = headStart.runOnce();
    assert.equal(headStart.runOnce(), first);
    await first;
  });

  test('a browse error is logged and the walk continues; a looping tree ends', async () => {
    const service = await buildService([]);
    const real = client.browse.bind(client);
    let calls = 0;
    const flaky = {
      browse: async (args) => {
        calls += 1;
        if (args.sid === 1025 && args.cid === undefined) throw new Error('boom');
        if (args.sid === 1026) {
          return { items: [{ type: 'container', container: true, sid: 1026, cid: 'loop', name: 'Loop' }], total: 1 };
        }
        return real(args);
      },
    };
    const headStart = new HeadStart({ getClient: () => flaky, content: service, setTimer: () => 0, clearTimer: () => {} });
    const originalWarn = console.warn;
    const lines = [];
    console.warn = (line) => lines.push(line);
    try {
      await headStart.runOnce();
    } finally {
      console.warn = originalWarn;
    }
    assert.ok(lines.some((l) => String(l).includes('boom')));
    assert.ok(calls < 100);
  });

  test('start schedules, stop cancels and makes later runs no-ops', async () => {
    const service = await buildService([]);
    const timers = [];
    const cleared = [];
    const headStart = new HeadStart({
      getClient: () => client,
      content: service,
      firstDelayMs: 5,
      everyMs: 10,
      setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
      clearTimer: (t) => cleared.push(t),
    });
    headStart.start();
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 5);
    headStart.stop();
    assert.deepEqual(cleared, [timers[0]]);
    await timers[0].fn();
    assert.equal(timers.length, 1);
  });
});

describe('HeadStart walk limits and scheduling', () => {
  const song = (n) => ({ type: 'song', container: false, mid: `m${n}`, sid: 1, name: `S${n}`, artist: 'A' });
  const box = (sid, cid) => ({ type: 'container', container: true, sid, cid, name: cid });

  /** Fake client over a `{ 'sid:cid': items | Error }` tree; honours start/count. */
  const fake = (tree, { gate } = {}) => {
    const calls = [];
    return {
      calls,
      async browse({ sid, cid, start = 0, count = 100 }) {
        calls.push(`${sid}:${cid ?? ''}`);
        if (gate) await gate;
        const node = tree[`${sid}:${cid ?? ''}`] ?? [];
        if (node instanceof Error) throw node;
        return { items: node.slice(start, start + count), total: node.length };
      },
    };
  };
  const stub = () => {
    const checked = [];
    return { checked, check: async (songs, options) => { assert.equal(options.priority, 'background'); checked.push(...songs); } };
  };
  const timers = () => {
    const list = [];
    return { list, setTimer: (fn, ms) => { const t = { fn, ms }; list.push(t); return t; }, clearTimer: () => {} };
  };
  const make = (client, content, extra = {}) =>
    new HeadStart({ getClient: () => client, content, setTimer: () => 0, clearTimer: () => {}, ...extra });
  const quiet = async (fn) => {
    const warn = console.warn;
    console.warn = () => {};
    try { return await fn(); } finally { console.warn = warn; }
  };

  test('a failed source does not stop later sources', async () => {
    const client = fake({
      '1025:': new Error('boom'),
      '1028:': [song(1)],
      '1026:': [song(2)],
      '1024:': [box(5000, 'srv')],
      '5000:': [song(3)],
    });
    const content = stub();
    await quiet(() => make(client, content).runOnce());
    for (const key of ['1025:', '1028:', '1026:', '1024:', '5000:']) assert.ok(client.calls.includes(key), key);
    assert.deepEqual(content.checked.map((s) => s.mid).sort(), ['m1', 'm2', 'm3']);
  });

  test('stops at 2000 songs', async () => {
    const tree = { '1025:': Array.from({ length: 30 }, (_, i) => box(1025, `c${i}`)) };
    for (let i = 0; i < 30; i += 1) tree[`1025:c${i}`] = Array.from({ length: 100 }, (_, n) => song(i * 100 + n));
    const client = fake(tree);
    const content = stub();
    const result = await make(client, content).runOnce();
    assert.equal(result.songs, 2000);
    assert.equal(content.checked.length, 2000);
    assert.ok(!client.calls.includes('1025:c20'));
    assert.ok(!client.calls.includes('1028:'));
  });

  test('does not browse past depth 6, and a loop ends', async () => {
    const tree = { '1025:': [box(1025, 'c1')] };
    for (let i = 1; i < 12; i += 1) tree[`1025:c${i}`] = [box(1025, `c${i + 1}`)];
    tree['1026:'] = [box(1026, 'loop')];
    tree['1026:loop'] = [box(1026, 'loop')];
    const client = fake(tree);
    await make(client, stub()).runOnce();
    assert.ok(client.calls.includes('1025:c6'));
    assert.ok(!client.calls.includes('1025:c7'));
    assert.equal(client.calls.filter((c) => c === '1026:loop').length, 1);
  });

  test('Local Music: own-sid servers walk from root, same-sid items as containers', async () => {
    const client = fake({
      '1024:': [box(7000, 'ignored'), box(1024, 'songs')],
      '7000:': [song(1)],
      '1024:songs': [song(2)],
    });
    const content = stub();
    await make(client, content).runOnce();
    assert.ok(client.calls.includes('7000:'));
    assert.ok(!client.calls.includes('7000:ignored'));
    assert.ok(client.calls.includes('1024:songs'));
    assert.deepEqual(content.checked.map((s) => s.mid).sort(), ['m1', 'm2']);
  });

  test('after a run the next timer uses everyMs', async () => {
    const t = timers();
    const headStart = make(fake({}), stub(), { firstDelayMs: 5, everyMs: 777, setTimer: t.setTimer, clearTimer: t.clearTimer });
    headStart.start();
    await t.list[0].fn();
    assert.equal(t.list.length, 2);
    assert.equal(t.list[1].ms, 777);
  });

  describe('only when a kid profile exists', () => {
    const tree = () => ({ '1025:': [song(1)], '1028:': [song(2)] });

    test('no kid profile: the run browses nothing and checks nothing', async () => {
      const client = fake(tree());
      const content = stub();
      const result = await make(client, content, { hasKids: () => false }).runOnce();
      assert.deepEqual(result, { songs: 0 });
      assert.deepEqual(client.calls, []);
      assert.deepEqual(content.checked, []);
    });

    test('with a kid profile: a normal run', async () => {
      const client = fake(tree());
      const content = stub();
      const result = await make(client, content, { hasKids: () => true }).runOnce();
      assert.equal(result.songs, 2);
      assert.ok(client.calls.includes('1025:'));
      assert.deepEqual(content.checked.map((s) => s.mid).sort(), ['m1', 'm2']);
    });

    test('kid profiles removed mid-run stop the walk', async () => {
      let kids = true;
      const client = fake({ '1025:': [song(1)], '1028:': [song(2)], '1026:': [song(3)] });
      const content = { checked: [], check: async (songs) => { content.checked.push(...songs); kids = false; } };
      await make(client, content, { hasKids: () => kids }).runOnce();
      assert.deepEqual(content.checked.map((s) => s.mid), ['m1']);
      assert.ok(!client.calls.includes('1028:'));
    });

    test('the first kid profile brings the next run forward to the first delay', async () => {
      let kids = false;
      let clock = 0;
      const t = timers();
      const cleared = [];
      const headStart = make(fake(tree()), stub(), {
        hasKids: () => kids, now: () => clock, firstDelayMs: 60, everyMs: 1000,
        setTimer: t.setTimer, clearTimer: (timer) => cleared.push(timer),
      });
      headStart.start();
      clock = 60;
      await t.list[0].fn(); // skipped: no kids
      assert.equal(t.list.length, 2);
      assert.equal(t.list[1].ms, 1000);

      clock = 300;
      kids = true;
      headStart.kidsChanged();
      assert.deepEqual(cleared, [t.list[1]]);
      assert.equal(t.list.length, 3);
      assert.equal(t.list[2].ms, 60);

      // A second kid profile (or a rename) does not reschedule again.
      headStart.kidsChanged();
      assert.equal(t.list.length, 3);
      await t.list[2].fn();
      assert.equal(t.list.length, 4);
      assert.equal(t.list[3].ms, 1000);
    });

    test('a first kid profile does not delay a run that is already due sooner', async () => {
      let kids = false;
      const t = timers();
      const headStart = make(fake(tree()), stub(), {
        hasKids: () => kids, now: () => 0, firstDelayMs: 60, everyMs: 1000, setTimer: t.setTimer, clearTimer: t.clearTimer,
      });
      headStart.start();
      kids = true;
      headStart.kidsChanged();
      assert.equal(t.list.length, 1);
    });

    test('kidsChanged before start or after stop schedules nothing', async () => {
      let kids = false;
      const t = timers();
      const headStart = make(fake(tree()), stub(), { hasKids: () => kids, setTimer: t.setTimer, clearTimer: t.clearTimer });
      kids = true;
      headStart.kidsChanged();
      assert.equal(t.list.length, 0);
      headStart.start();
      headStart.stop();
      kids = false;
      headStart.kidsChanged();
      kids = true;
      headStart.kidsChanged();
      assert.equal(t.list.length, 1);
    });
  });

  test('stop() during a run schedules nothing further', async () => {
    const t = timers();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const headStart = make(fake({ '1025:': [song(1)] }, { gate }), stub(), { setTimer: t.setTimer, clearTimer: t.clearTimer });
    headStart.start();
    const running = t.list[0].fn();
    headStart.stop();
    release();
    await running;
    assert.equal(t.list.length, 1);
  });
});

/** Content filter: normalising and strict catalogue matching. */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  artistNames,
  matchVerdict,
  normTitle,
  searchText,
  songKey,
  songOf,
  titleLabel,
} from '../server/content/normalise.js';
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
    assert.equal(f.calls[0].rest.length, 0);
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

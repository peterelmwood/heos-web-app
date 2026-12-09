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

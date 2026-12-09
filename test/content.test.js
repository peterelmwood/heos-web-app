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

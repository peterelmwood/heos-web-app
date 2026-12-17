/** Finding songs: the search lines, reading a library, searching it, the API, and the browser's side without a browser. */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { HeosClient, SOURCE_IDS } from '../server/heos/client.js';
import { MockHeosDevice } from '../server/heos/mock/device.js';
import { SearchLines } from '../server/heos/search-lines.js';
import { readSongs } from '../server/library/reader.js';
import { SongSearch } from '../server/library/search.js';
import { findMatch, fold, matchesSong } from '../public/js/match.js';
import { createSongSearch } from '../public/js/song-search.js';
import { until, withServer } from './helpers.js';

const { LOCAL_MUSIC, PLAYLISTS, HISTORY, FAVORITES, AUX_INPUT, TUNEIN, AMAZON, TIDAL } = SOURCE_IDS;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Start a simulator, run `body`, then stop it. */
async function withDevice(options, body) {
  const device = new MockHeosDevice({ port: 0, ...options });
  const address = await device.start();
  try {
    await body(device, address);
  } finally {
    await device.stop();
  }
}

const isAbort = (err) => err.name === 'AbortError';

describe('matching', () => {
  const song = { name: 'Boogie Man (Live)', artist: 'Beyoncé & Jay-Z', album: 'Café del Mar' };

  test('case, accents, spacing and punctuation make no difference', () => {
    for (const query of ['boogieman', 'BOOGIE MAN', 'beyonce', 'BEYONCÉ', 'jayz', 'cafe', 'man live', '  boogie   ', 'boogie-man', "boogie's".slice(0, 6)]) {
      assert.ok(matchesSong(song, query), query);
    }
  });

  test('the words may be spread over title, artist and album, but all must be there', () => {
    assert.ok(matchesSong(song, 'boogie beyonce cafe'));
    assert.ok(matchesSong(song, 'boogie & cafe'), 'a word that is only punctuation does not count');
    assert.equal(matchesSong(song, 'boogie madonna'), false);
  });

  test('other scripts are compared, not dropped', () => {
    assert.ok(matchesSong({ name: '東京フラッシュ', artist: 'Vaundy' }, '東京'));
    assert.equal(matchesSong({ name: '東京フラッシュ' }, '大阪'), false);
    assert.ok(matchesSong({ name: 'Группа крови' }, 'КРОВИ'));
  });

  test('a query of punctuation only is compared as typed', () => {
    assert.ok(matchesSong({ name: 'Yadnus', artist: '!!!' }, '!!!'));
    assert.equal(matchesSong({ name: 'Help!' }, '!!!'), false);
    assert.equal(matchesSong({ name: 'Help!' }, '   '), false);
  });

  test('missing fields do no harm, and the match can still be located for highlighting', () => {
    assert.equal(matchesSong({}, 'x'), false);
    assert.equal(fold('Été 3'), 'ete3');
    assert.deepEqual(findMatch('Boogie Man', 'boogieman'), [0, 10]);
    assert.equal(findMatch('Boogie Man', '!'), null);
  });
});

describe('search lines', () => {
  test('at most four are open, and commands are sent in the order they arrive', async () => {
    await withDevice({ delays: { [LOCAL_MUSIC]: 40 } }, async (device, address) => {
      const lines = new SearchLines(address);
      let most = 0;
      const answers = await Promise.all(
        Array.from({ length: 12 }, async (_, i) => {
          const response = await lines.run('browse/search', { sid: LOCAL_MUSIC, search: `q${i}`, scid: 3 });
          most = Math.max(most, device.sockets.size);
          return response.message.search;
        }),
      );
      assert.equal(most, 4);
      assert.deepEqual(answers, Array.from({ length: 12 }, (_, i) => `q${i}`), 'each gets its own answer');
      assert.deepEqual(device.received.map(({ attrs }) => attrs.search), answers);
      lines.close();
    });
  });

  test('the volume answers within half a second while a service searches and a library is read', async () => {
    await withDevice({ delays: { [TIDAL]: 3000, [AMAZON]: 3000 } }, async (device, address) => {
      const client = new HeosClient(address);
      await client.connect();
      const abort = new AbortController();
      const slow = [
        client.search({ sid: TIDAL, query: 'night', scid: 3 }, { signal: abort.signal }),
        client.browse({ sid: AMAZON, cid: 'library/tracks/' }, { background: true, signal: abort.signal }),
      ].map((promise) => assert.rejects(promise, isAbort));
      await until(() => device.received.filter(({ path }) => /browse\/(browse|search)/.test(path)).length === 2, { message: 'both to be sent' });
      const [{ pid }] = await client.getPlayers();
      const started = Date.now();
      await client.setVolume(pid, 31);
      assert.ok(Date.now() - started < 500, `took ${Date.now() - started} ms`);
      abort.abort();
      await Promise.all(slow);
      await client.close();
    });
  });

  test('an abandoned command that is still waiting is never sent', async () => {
    await withDevice({ delays: { [LOCAL_MUSIC]: 60 } }, async (device, address) => {
      const lines = new SearchLines({ ...address, size: 1 });
      const abort = new AbortController();
      const search = (query, signal) => lines.run('browse/search', { sid: LOCAL_MUSIC, search: query, scid: 3 }, { signal });
      const first = search('one');
      const second = assert.rejects(search('two', abort.signal), isAbort);
      const third = search('three');
      abort.abort();
      await Promise.all([first, second, third]);
      assert.deepEqual(device.received.map(({ attrs }) => attrs.search), ['one', 'three']);
      await assert.rejects(search('four', abort.signal), isAbort);
      lines.close();
    });
  });

  test('abandoning one that was sent frees its line at once', async () => {
    await withDevice({ delays: { [LOCAL_MUSIC]: 5000 } }, async (device, address) => {
      const lines = new SearchLines({ ...address, size: 1 });
      const abort = new AbortController();
      const slow = assert.rejects(lines.run('browse/browse', { sid: LOCAL_MUSIC }, { signal: abort.signal }), isAbort);
      const next = lines.run('player/get_players');
      await until(() => device.received.length === 1, { message: 'the slow one to be sent', interval: 5 });
      const started = Date.now();
      abort.abort();
      await slow;
      assert.equal((await next).command, 'player/get_players');
      assert.ok(Date.now() - started < 1000);
      assert.notEqual(device.received[0].socket, device.received[1].socket);
      lines.close();
    });
  });

  test('a line that timed out is not used again, but one that got an error is', async (t) => {
    await withDevice({ delays: { [LOCAL_MUSIC]: 100_000 } }, async (device, address) => {
      const lines = new SearchLines({ ...address, size: 1 });
      await assert.rejects(lines.run('browse/browse', { sid: 9999 }), (err) => err.eid === 6);
      await lines.run('player/get_players');
      assert.equal(device.received[0].socket, device.received[1].socket);

      t.mock.timers.enable({ apis: ['setTimeout'] });
      const slow = assert.rejects(lines.run('browse/browse', { sid: LOCAL_MUSIC }), /Timed out/);
      t.mock.timers.tick(45_000);
      await slow;
      t.mock.timers.reset();
      await lines.run('player/get_players');
      assert.notEqual(device.received.at(-1).socket, device.received[0].socket);
      lines.close();
    });
  });

  test('idle lines are closed, and opened again when needed', async () => {
    await withDevice({}, async (device, address) => {
      const lines = new SearchLines({ ...address, idleMs: 50 });
      await lines.run('player/get_players');
      assert.equal(device.sockets.size, 1);
      await until(() => device.sockets.size === 0, { message: 'the idle line to close' });
      await lines.run('player/get_players');
      lines.close();
    });
  });

  test('closing rejects what is waiting and what was sent', async () => {
    await withDevice({ delays: { [LOCAL_MUSIC]: 5000 } }, async (device, address) => {
      const lines = new SearchLines({ ...address, size: 1 });
      const both = ['a', 'b'].map((search) => assert.rejects(lines.run('browse/search', { sid: LOCAL_MUSIC, search }), /closed/));
      await until(() => device.received.length === 1, { message: 'one to be sent' });
      lines.close();
      await Promise.all(both);
      await until(() => device.sockets.size === 0, { message: 'the line to close' });
      await assert.rejects(lines.run('player/get_players'), /closed/);
    });
  });

  test('a lost line and an unreachable device are reported', async () => {
    let address;
    await withDevice({ delays: { [LOCAL_MUSIC]: 5000 } }, async (device, where) => {
      address = where;
      const lines = new SearchLines(address);
      const lost = assert.rejects(lines.run('browse/browse', { sid: LOCAL_MUSIC }), /closed/);
      await until(() => device.received.length === 1, { message: 'it to be sent' });
      for (const socket of device.sockets) socket.destroy();
      await lost;
      await lines.run('player/get_players');
      lines.close();
    });
    const lines = new SearchLines(address);
    await Promise.all(Array.from({ length: 6 }, () => assert.rejects(lines.run('player/get_players'))));
    lines.close();
  });

  test('a client whose connection was lost searches again once it is back', async () => {
    await withDevice({}, async (device, address) => {
      const client = new HeosClient(address);
      client.on('warning', () => {});
      await client.connect();
      await client.search({ sid: LOCAL_MUSIC, query: 'night', scid: 3 });
      for (const socket of device.sockets) socket.destroy();
      await until(() => !client.connected, { message: 'the loss to be noticed', interval: 5 });
      assert.ok((await client.search({ sid: LOCAL_MUSIC, query: 'night', scid: 3 })).items.length);
      await client.close();
      await assert.rejects(client.search({ sid: LOCAL_MUSIC, query: 'night', scid: 3 }), /closed/);
    });
  });
});

const song = (mid, extra = {}) => ({ type: 'song', name: `Song ${mid}`, artist: 'A', album: 'B', mid: String(mid), container: false, ...extra });
const folder = (cid, extra = {}) => ({ type: 'container', name: cid, cid, container: true, ...extra });
const songsNumbered = (from, count) => Array.from({ length: count }, (_, i) => song(from + i));

/** A `browse` over a plain object of folder id (`root` for the source itself) → items. */
function fakeBrowse(tree, { total } = {}) {
  const reads = [];
  const browse = async ({ cid = 'root', start, count }) => {
    reads.push(start ? `${cid}@${start}` : cid);
    const all = tree[cid];
    if (all instanceof Error) throw all;
    return { items: all.slice(start, start + count), total: total?.(cid, start) ?? all.length };
  };
  return { browse, reads };
}

async function readAll(browse, sid, options) {
  const songs = [];
  const result = await readSongs(browse, { sid }, { onSongs: (found) => songs.push(...found), ...options });
  return { ...result, songs, mids: songs.map(({ mid }) => mid) };
}

describe('reading a library', () => {
  test('a list continued by folder after folder is followed to its end, before other folders', async () => {
    const tree = { root: [folder('list'), folder('other')], other: [song('other')] };
    for (let i = 0; i < 30; i += 1) {
      const cid = i ? `list?${i}` : 'list';
      tree[cid] = [song(i), ...(i < 29 ? [folder(`list?${i + 1}`, { name: 'More..' })] : [])];
    }
    const { mids, truncated } = await readAll(fakeBrowse(tree).browse, 1);
    assert.deepEqual(mids, [...Array.from({ length: 30 }, (_, i) => String(i)), 'other']);
    assert.equal(truncated, false);
  });

  test("Amazon Music: only the user's own music, and not the same songs again by artist, album or genre", async () => {
    const tree = {
      root: [folder('catalogue/charts/'), folder('library/')],
      'library/': ['playlists', 'artists', 'albums', 'tracks', 'genres'].map((name) => folder(`library/${name}/`)),
      'library/playlists/': [folder('library/playlists/1')],
      'library/playlists/1': [song('p')],
      'library/tracks/': [song('t'), folder('library/tracks/?next=1', { name: 'More..' })],
      'library/tracks/?next=1': [song('u')],
    };
    const { browse, reads } = fakeBrowse(tree);
    const { mids } = await readAll(browse, AMAZON);
    assert.deepEqual(mids.sort(), ['p', 't', 'u']);
    assert.ok(!reads.some((cid) => /catalogue|artists|albums|genres/.test(cid)), reads.join());
  });

  test('after a full page it reads on, whatever the total says; after a short one it stops', async () => {
    const full = fakeBrowse({ root: songsNumbered(0, 250) }, { total: () => 100 });
    assert.equal((await readAll(full.browse, 1)).songs.length, 250);
    assert.deepEqual(full.reads, ['root', 'root@100', 'root@200']);

    const short = fakeBrowse({ root: songsNumbered(0, 40) });
    assert.equal((await readAll(short.browse, 1)).songs.length, 40);
    assert.deepEqual(short.reads, ['root']);
  });

  test('each song appears once, with the first folder it was found in', async () => {
    const tree = { root: [folder('a'), folder('b')], a: [song('x'), song('y')], b: [song('y'), song('z')] };
    const { songs } = await readAll(fakeBrowse(tree).browse, 7);
    assert.deepEqual(songs.map(({ sid, cid, mid }) => `${sid} ${cid} ${mid}`), ['7 a x', '7 a y', '7 b z']);
  });

  test('songs that share a media id in different folders are all kept', async () => {
    const tree = { root: [folder('a'), folder('b')], a: [song(1, { name: 'One' })], b: [song(1, { name: 'Two' }), song(1, { name: 'One' })] };
    const { songs } = await readAll(fakeBrowse(tree).browse, 7);
    assert.deepEqual(songs.map(({ cid, name }) => `${cid} ${name}`), ['a One', 'b Two']);
  });

  // Both as listed by Amazon Music on a Denon AVR-S970H: in a playlist, the album is the playlist's name.
  test('a song that a playlist describes differently is still one song', async () => {
    const tree = {
      root: [folder('tracks'), folder('playlist')],
      tracks: [song(1, { name: 'Cold Day in July', artist: 'Dixie Chicks', album: 'Fly' })],
      playlist: [song(1, { name: 'Cold Day In July', artist: 'The Chicks', album: 'Your Top Songs of 2019' })],
    };
    const { songs } = await readAll(fakeBrowse(tree).browse, 7);
    assert.deepEqual(songs.map(({ album }) => album), ['Fly']);
  });

  test('folders that contain each other, and a page that repeats itself, come to an end', async () => {
    const tree = { root: [folder('a')], a: [folder('b'), folder('a')], b: [folder('a'), song('x')] };
    const { browse, reads } = fakeBrowse(tree);
    assert.deepEqual((await readAll(browse, 1)).mids, ['x']);
    assert.deepEqual(reads, ['root', 'a', 'b']);

    let calls = 0;
    const page = songsNumbered(0, 100);
    const stuck = async () => ({ items: page, total: (calls += 1) * 1000 });
    assert.equal((await readAll(stuck, 1)).songs.length, 100);
    assert.equal(calls, 2);
  });

  test('both limits end the reading and are reported', async () => {
    const tree = { root: songsNumbered(0, 250) };
    const bySongs = await readAll(fakeBrowse(tree).browse, 1, { maxSongs: 120 });
    assert.deepEqual([bySongs.songs.length, bySongs.truncated], [120, true]);
    const byPages = await readAll(fakeBrowse(tree).browse, 1, { maxPages: 2 });
    assert.deepEqual([byPages.songs.length, byPages.truncated], [200, true]);
    assert.equal((await readAll(fakeBrowse({ root: songsNumbered(0, 99) }).browse, 1, { maxPages: 1 })).truncated, false);
  });

  test('an error is passed on, and the songs read before it are kept', async () => {
    const songs = [];
    const { browse } = fakeBrowse({ root: [folder('a'), folder('b')], a: [song('x')], b: new Error('System error') });
    await assert.rejects(readSongs(browse, { sid: 1 }, { onSongs: (found) => songs.push(...found) }), /System error/);
    assert.equal(songs.length, 1);
  });

  test('the simulated Amazon library is read completely', async () => {
    await withDevice({}, async (device, address) => {
      const client = new HeosClient(address);
      await client.connect();
      const { mids } = await readAll((params) => client.browse(params, { background: true }), AMAZON);
      const { library } = await import('../server/heos/mock/catalog.js');
      assert.deepEqual([...mids].sort(), library.tracks.map(({ mid }) => mid).sort());
      await client.close();
    });
  });
});

/** A HEOS client that answers from plain objects. Every call can be held back, failed or counted. */
function fakeClient({ sources = [], criteria = {}, trees = {}, results = {}, before = async () => {} } = {}) {
  const calls = [];
  const note = async (kind, params, options) => {
    calls.push({ kind, ...params });
    await before(kind, params, options);
  };
  return {
    calls,
    trees,
    results,
    getMusicSources: async () => sources.map((source) => ({ available: true, type: 'music_service', ...source })),
    getSearchCriteria: async (sid) => {
      await note('criteria', { sid });
      if (criteria[sid] instanceof Error) throw criteria[sid];
      return criteria[sid] ?? [];
    },
    browse: async ({ sid, cid = 'root', start = 0, count = 100 }, options) => {
      await note('browse', { sid, cid, start }, options);
      const items = trees[sid]?.[cid] ?? [];
      if (items instanceof Error) throw items;
      return { items: items.slice(start, start + count).map((item) => ({ sid, ...item })), total: items.length };
    },
    search: async (params, options) => {
      await note('search', params, options);
      const all = results[params.sid] ?? [];
      return { items: all.slice(params.start, params.start + params.count).map((item) => ({ sid: params.sid, ...item })), total: all.length };
    },
  };
}

const TRACKS = [{ name: 'Artist', scid: 1 }, { name: 'Track', scid: 3, cid: 'SEARCHED_TRACKS-' }];
const search = (client, options) => new SongSearch({ getClient: () => client, ...options });
const settled = (songs, sid, query = 'song') =>
  until(async () => {
    const result = await songs.search({ sid, query });
    return result.reading ? null : result;
  }, { message: 'the library to be read', interval: 2 });

describe('song search', () => {
  test('each source is searched in the way it allows, and the rest say why they are not', async () => {
    const MEDIA_SERVER = -1234;
    const UNREADABLE = -5678;
    const client = fakeClient({
      sources: [
        { sid: TIDAL, name: 'Tidal' },
        { sid: AMAZON, name: 'Amazon Music' },
        { sid: TUNEIN, name: 'TuneIn' },
        { sid: SOURCE_IDS.PANDORA, name: 'Pandora' },
        { sid: SOURCE_IDS.SIRIUSXM, name: 'SiriusXM' },
        { sid: SOURCE_IDS.IHEARTRADIO, name: 'iHeartRadio' },
        { sid: 4, name: 'Spotify', available: false },
        { sid: LOCAL_MUSIC, name: 'Local Music', type: 'heos_server' },
        { sid: PLAYLISTS, name: 'Playlists', type: 'heos_service' },
        { sid: HISTORY, name: 'History', type: 'heos_service' },
        { sid: AUX_INPUT, name: 'AUX', type: 'heos_service' },
        { sid: FAVORITES, name: 'Favorites', type: 'heos_service' },
      ],
      criteria: {
        [TIDAL]: TRACKS,
        [TUNEIN]: [{ name: 'Station', scid: 4 }],
        [MEDIA_SERVER]: [{ name: 'song', scid: 9 }],
        [UNREADABLE]: new Error('System error'),
      },
      trees: {
        [LOCAL_MUSIC]: {
          root: [
            { sid: MEDIA_SERVER, name: 'NAS', type: 'heos_server', container: true },
            { sid: UNREADABLE, name: 'Old NAS', type: 'heos_server', container: true },
          ],
        },
      },
    });
    const found = await search(client).sources();
    assert.deepEqual(found.map(({ name, mode, reason, libraryOnly }) => [name, mode, reason ?? null, libraryOnly]), [
      ['Tidal', 'service', null, false],
      ['Amazon Music', 'library', null, true],
      ['TuneIn', 'none', 'radio stations only', false],
      ['Pandora', 'none', 'radio stations only', false],
      ['SiriusXM', 'none', 'radio stations only', false],
      ['iHeartRadio', 'none', 'radio stations only', false],
      ['NAS', 'service', null, false],
      ['Old NAS', 'library', null, false],
      ['Playlists', 'library', null, false],
      ['History', 'library', null, false],
      ['AUX', 'none', 'inputs, not songs', false],
      ['Favorites', 'none', 'radio stations only', false],
    ]);
    assert.ok(found.every((source) => !('scid' in source) && !('prefix' in source)));
  });

  test('Local Music without a media server cannot be searched; the simulator, which has no servers inside it, can', async () => {
    const empty = search(fakeClient({ sources: [{ sid: LOCAL_MUSIC, name: 'Local Music' }] }));
    assert.equal((await empty.sources())[0].reason, 'no media server found');
    await assert.rejects(empty.search({ sid: LOCAL_MUSIC, query: 'x' }), (err) => err.statusCode === 400);
    await assert.rejects(empty.search({ sid: 999, query: 'x' }), (err) => err.statusCode === 400);

    await withDevice({}, async (device, address) => {
      const client = new HeosClient(address);
      await client.connect();
      const sources = await search(client).sources();
      const modes = Object.fromEntries(sources.map(({ sid, mode }) => [sid, mode]));
      assert.equal(modes[LOCAL_MUSIC], 'service');
      assert.equal(modes[TIDAL], 'service');
      assert.equal(modes[AMAZON], 'library');
      assert.equal(modes[TUNEIN], 'none');
      await client.close();
    });
  });

  test('a song names its container: as returned, else by the prefix the service gives, else not at all', async () => {
    const client = fakeClient({
      sources: [{ sid: TIDAL, name: 'Tidal' }, { sid: 7, name: 'Other' }],
      criteria: { [TIDAL]: TRACKS, 7: [{ name: 'Track', scid: 3 }] },
      results: { [TIDAL]: [song(1), song(2, { cid: 'own' }), folder('album', { type: 'album' })], 7: [song(3)] },
    });
    const songs = search(client);
    const tidal = await songs.search({ sid: TIDAL, query: 'bo & co' });
    assert.deepEqual(tidal.items.map(({ cid }) => cid), ['SEARCHED_TRACKS-bo & co', 'own']);
    assert.deepEqual([tidal.reading, tidal.list, tidal.next, tidal.more], [null, null, 3, false]);
    assert.equal((await songs.search({ sid: 7, query: 'x' })).items[0].cid, undefined);
    const cid = 'SEARCHED_TRACKS-bo & co';
    assert.equal(songs.known({ sid: TIDAL, cid, mid: '1' }).name, 'Song 1');
    assert.equal(songs.known({ sid: 7, mid: '3' }).name, 'Song 3');
    assert.equal(songs.known({ sid: 7, cid, mid: '1' }), undefined, 'a media id says nothing about another source');
    assert.equal(songs.known({ sid: TIDAL, cid: 'album', mid: '1' }), undefined, 'nor about another container');
    assert.equal(songs.known({ sid: TIDAL, mid: '1' }), undefined, 'nor without one');
  });

  test('a service is asked for one page at a time, and only the last 5,000 of its songs are remembered', async () => {
    const client = fakeClient({ sources: [{ sid: TIDAL, name: 'Tidal' }], criteria: { [TIDAL]: TRACKS }, results: { [TIDAL]: songsNumbered(0, 120) } });
    const songs = search(client);
    const first = await songs.search({ sid: TIDAL, query: 'song', limit: 50 });
    assert.deepEqual([first.items.length, first.next, first.more], [50, 50, true]);
    const last = await songs.search({ sid: TIDAL, query: 'song', start: 100, limit: 50 });
    assert.deepEqual([last.items.length, last.next, last.more], [20, 120, false]);
    songs.remember(songsNumbered(1000, 4990).map((item) => ({ ...item, sid: TIDAL })));
    const cid = 'SEARCHED_TRACKS-song';
    assert.equal(songs.known({ sid: TIDAL, cid, mid: '0' }), undefined);
    assert.ok(songs.known({ sid: TIDAL, cid, mid: '119' }));
  });

  test('matches arrive while a library is read, in an order that does not change', async () => {
    const gates = [];
    const client = fakeClient({
      sources: [{ sid: AMAZON, name: 'Amazon Music' }],
      trees: { [AMAZON]: { root: [folder('library/')], 'library/': songsNumbered(0, 250) } },
      before: (kind, { cid }) => (kind === 'browse' && cid === 'library/' ? new Promise((resolve) => gates.push(resolve)) : undefined),
    });
    const songs = search(client);
    const nothing = await songs.search({ sid: AMAZON, query: 'song' });
    assert.deepEqual([nothing.items.length, nothing.reading], [0, { songs: 0 }]);
    const orders = [];
    for (let page = 1; page <= 3; page += 1) {
      await until(() => gates.length === page, { message: `page ${page}`, interval: 2 });
      gates[page - 1]();
      await until(async () => ((await songs.search({ sid: AMAZON, query: 'song' })).reading?.songs ?? 250) >= Math.min(page * 100, 250), { message: 'its songs', interval: 2 });
      orders.push((await songs.search({ sid: AMAZON, query: 'song', limit: 250 })).items.map(({ mid }) => mid));
    }
    assert.deepEqual(orders.map((order) => order.length), [100, 200, 250]);
    for (const order of orders) assert.deepEqual(order, orders[2].slice(0, order.length));
    const done = await settled(songs, AMAZON);
    assert.deepEqual([done.more, done.next, done.truncated, done.error], [true, 50, false, null]);
    const rest = await songs.search({ sid: AMAZON, query: 'song', start: 200, limit: 50 });
    assert.deepEqual([rest.items[0].mid, rest.more], ['200', false]);
  });

  test('a slow library does not hold up another one, and at most two pages are read at once', async () => {
    let reading = 0;
    let most = 0;
    const release = [];
    const client = fakeClient({
      sources: [20, 21, 22, 23].map((sid) => ({ sid, name: `Service ${sid}` })),
      trees: Object.fromEntries([20, 21, 22, 23].map((sid) => [sid, { root: songsNumbered(0, 150) }])),
      before: async (kind, { sid }) => {
        if (kind !== 'browse') return;
        reading += 1;
        most = Math.max(most, reading);
        if (sid === 20) await new Promise((resolve) => release.push(resolve));
        else await wait(2);
        reading -= 1;
      },
    });
    const songs = search(client);
    await Promise.all([20, 21, 22, 23].map((sid) => songs.search({ sid, query: 'song' })));
    for (const sid of [21, 22, 23]) assert.equal((await settled(songs, sid)).error, null);
    assert.equal((await songs.search({ sid: 20, query: 'song' })).reading.songs, 0);
    assert.equal(most, 2);
    songs.forget();
    release.forEach((resolve) => resolve());
  });

  test('a library of 20,000 songs is searched within a second', async () => {
    const client = fakeClient({ sources: [{ sid: AMAZON, name: 'Amazon Music' }], trees: { [AMAZON]: { root: [folder('library/')], 'library/': songsNumbered(0, 20_050) } } });
    const songs = search(client);
    const { truncated } = await settled(songs, AMAZON);
    assert.equal(truncated, true);
    const started = performance.now();
    assert.equal((await songs.search({ sid: AMAZON, query: 'song 19999' })).items.length, 1);
    assert.ok(performance.now() - started < 1000);
  });

  test('a list that is too old is used until a new one has been read', async () => {
    let now = 1_000_000;
    let hold = null;
    const client = fakeClient({
      sources: [{ sid: PLAYLISTS, name: 'Playlists', type: 'heos_service' }, { sid: AMAZON, name: 'Amazon Music' }],
      trees: { [PLAYLISTS]: { root: [song('old')] }, [AMAZON]: { root: [folder('library/')], 'library/': [song('a')] } },
      before: (kind) => (kind === 'browse' ? hold : undefined),
    });
    const songs = search(client, { now: () => now });
    const first = await settled(songs, PLAYLISTS);
    const amazon = await settled(songs, AMAZON);

    client.trees[PLAYLISTS] = { root: [song('new')] };
    now += 4 * 60_000;
    assert.equal((await songs.search({ sid: PLAYLISTS, query: 'song' })).list, first.list, 'four minutes is not old');
    now += 2 * 60_000;
    let release;
    hold = new Promise((resolve) => { release = resolve; });
    const meanwhile = await songs.search({ sid: PLAYLISTS, query: 'song' });
    assert.deepEqual([meanwhile.list, meanwhile.reading, meanwhile.items[0].mid], [first.list, null, 'old']);
    release();
    hold = null;
    const renewed = await until(async () => {
      const result = await songs.search({ sid: PLAYLISTS, query: 'song' });
      return result.list === first.list ? null : result;
    }, { message: 'the new list', interval: 2 });
    assert.deepEqual(renewed.items.map(({ mid }) => mid), ['new']);

    assert.equal((await songs.search({ sid: AMAZON, query: 'song' })).list, amazon.list, 'a music service keeps for a day');
    now += 24 * 60 * 60_000;
    await songs.search({ sid: AMAZON, query: 'song' });
    await until(async () => (await songs.search({ sid: AMAZON, query: 'song' })).list !== amazon.list, { message: 'it to be read again', interval: 2 });
  });

  test('a list that could not be renewed stays in use, and is tried again later', async () => {
    let now = 1_000_000;
    const client = fakeClient({ sources: [{ sid: PLAYLISTS, name: 'Playlists' }], trees: { [PLAYLISTS]: { root: [song('old')] } } });
    const songs = search(client, { now: () => now });
    const first = await settled(songs, PLAYLISTS);
    client.trees[PLAYLISTS] = { root: new Error('System error') };
    const reads = () => client.calls.filter(({ kind }) => kind === 'browse').length;
    now += 6 * 60_000;
    for (let i = 0; i < 3; i += 1) {
      const result = await songs.search({ sid: PLAYLISTS, query: 'song' });
      assert.deepEqual([result.list, result.error], [first.list, null]);
      await wait(5);
    }
    assert.equal(reads(), 2);
    now += 6 * 60_000;
    await songs.search({ sid: PLAYLISTS, query: 'song' });
    await wait(5);
    assert.equal(reads(), 3);
  });

  test('a failed list keeps its songs and its reason, and is read again after five minutes or when asked', async () => {
    let now = 1_000_000;
    const client = fakeClient({
      sources: [{ sid: AMAZON, name: 'Amazon Music' }, { sid: TIDAL, name: 'Tidal' }],
      criteria: { [TIDAL]: TRACKS },
      trees: { [AMAZON]: { root: [folder('library/a'), folder('library/b')], 'library/a': [song('a')], 'library/b': new Error('System error') } },
    });
    const songs = search(client, { now: () => now });
    const failed = await settled(songs, AMAZON);
    assert.deepEqual([failed.error, failed.items.length], ['System error', 1]);
    now += 4 * 60_000;
    assert.equal((await songs.search({ sid: AMAZON, query: 'song' })).list, failed.list);
    client.trees[AMAZON]['library/b'] = [song('b')];
    now += 60_000;
    const again = await settled(songs, AMAZON);
    assert.deepEqual([again.error, again.items.length], [null, 2]);

    await songs.refresh(AMAZON);
    assert.ok((await songs.search({ sid: AMAZON, query: 'song' })).list > again.list);
    await assert.rejects(songs.refresh(TIDAL), (err) => err.statusCode === 400);
    await assert.rejects(songs.refresh(999), (err) => err.statusCode === 400);
  });

  test('forgetting drops one list or all of them, and stops what is being read', async () => {
    const client = fakeClient({
      sources: [{ sid: AMAZON, name: 'Amazon Music' }, { sid: PLAYLISTS, name: 'Playlists' }, { sid: TIDAL, name: 'Tidal' }],
      criteria: { [TIDAL]: TRACKS },
      trees: { [AMAZON]: { root: [folder('library/')], 'library/': [song('a')] }, [PLAYLISTS]: { root: [song('p')] } },
      results: { [TIDAL]: [song('t')] },
    });
    const songs = search(client);
    const [amazon, playlists] = [await settled(songs, AMAZON), await settled(songs, PLAYLISTS)];
    await songs.search({ sid: TIDAL, query: 'song' });

    const [a, p, t] = [
      { sid: AMAZON, cid: 'library/', mid: 'a' },
      { sid: PLAYLISTS, mid: 'p' },
      { sid: TIDAL, cid: 'SEARCHED_TRACKS-song', mid: 't' },
    ];
    assert.ok(songs.known(p));

    songs.forget(PLAYLISTS);
    assert.equal(songs.known(p), undefined);
    assert.ok(songs.known(a) && songs.known(t));
    assert.notEqual((await settled(songs, PLAYLISTS)).list, playlists.list);
    assert.equal((await settled(songs, AMAZON)).list, amazon.list);

    songs.forget();
    assert.equal(songs.known(a) ?? songs.known(t), undefined);

    client.trees[AMAZON]['library/'] = songsNumbered(0, 1000);
    await songs.search({ sid: AMAZON, query: 'song' });
    const before = client.calls.length;
    songs.forget();
    await wait(20);
    assert.ok(client.calls.length - before <= 1, 'reading goes on for nobody');
  });
});

/** Call the API of a server started with `withServer`. */
const api = (baseUrl, headers = {}) => async (method, url, body) => {
  const response = await fetch(`${baseUrl}/api${url}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};

describe('song search API', () => {
  let call;
  let release;
  before(async () => {
    await new Promise((resolve, reject) => {
      withServer({ port: 3445 }, ({ baseUrl }) => {
        call = api(baseUrl);
        resolve();
        return new Promise((done) => { release = done; });
      }).catch(reject);
    });
    await until(async () => (await call('GET', '/search/sources')).status === 200, { message: 'the simulator' });
  });
  after(() => release?.());

  const songsOf = (sid, q, more = '') => call('GET', `/search/songs?sid=${sid}&q=${encodeURIComponent(q)}${more}`);
  const whenRead = (sid, q, more) =>
    until(async () => {
      const { status, body } = await songsOf(sid, q, more);
      assert.equal(status, 200);
      return body.reading ? null : body;
    }, { message: 'the library to be read', interval: 20 });

  test('the sources are listed with how they are searched', async () => {
    const { sources } = (await call('GET', '/search/sources')).body;
    const byId = new Map(sources.map((source) => [source.sid, source]));
    assert.deepEqual(byId.get(TIDAL), { sid: TIDAL, name: 'Tidal', mode: 'service', libraryOnly: false });
    assert.deepEqual(byId.get(AMAZON), { sid: AMAZON, name: 'Amazon Music', mode: 'library', libraryOnly: true });
    assert.equal(byId.get(TUNEIN).reason, 'radio stations only');
  });

  test('a service and a library answer in the same shape, with songs only', async () => {
    const tidal = (await songsOf(TIDAL, 'night')).body;
    const amazon = await whenRead(AMAZON, 'night');
    for (const body of [tidal, amazon]) {
      assert.deepEqual(Object.keys(body).sort(), ['error', 'items', 'list', 'more', 'next', 'reading', 'sid', 'truncated']);
      assert.ok(body.items.length);
      assert.ok(body.items.every((item) => item.type === 'song' && item.mid && item.cid && 'rating' in item));
    }
    assert.equal(tidal.items[0].cid, 'SEARCHED_TRACKS-night');
    assert.deepEqual([tidal.list, tidal.reading], [null, null]);
    assert.equal(typeof amazon.list, 'number');
  });

  test('pages follow each other without gaps or repeats', async () => {
    const all = await whenRead(AMAZON, 'a');
    const mids = [];
    for (let start = 0, more = true; more; ) {
      const { body } = await songsOf(AMAZON, 'a', `&start=${start}&limit=7`);
      assert.ok(body.items.length <= 7);
      mids.push(...body.items.map(({ mid }) => mid));
      ({ next: start, more } = body);
    }
    assert.ok(mids.length > 7);
    assert.equal(new Set(mids).size, mids.length);
    assert.deepEqual(mids.slice(0, all.items.length), all.items.map(({ mid }) => mid));
  });

  test('values that are not valid are refused with a reason', async () => {
    const queries = ['', '   ', 'x'.repeat(129), 'a\nb', 'night\r\nheos://player/clear_queue?pid=1'];
    for (const q of queries) {
      for (const url of [`/search/songs?sid=${TIDAL}&q=`, `/search?sid=${TIDAL}&q=`]) {
        const { status, body } = await call('GET', url + encodeURIComponent(q));
        assert.equal(status, 400, JSON.stringify(q));
        assert.ok(body.error);
      }
    }
    const others = ['sid=999&q=x', 'sid=abc&q=x', 'q=x', `sid=${TUNEIN}&q=x`, `sid=${TIDAL}`, `sid=${TIDAL}&q=a&q=b`, ...['start=-1', 'start=x', 'limit=0', 'limit=51', 'limit=1.5'].map((part) => `sid=${TIDAL}&q=x&${part}`)];
    for (const params of others) {
      const { status, body } = await call('GET', `/search/songs?${params}`);
      assert.equal(status, 400, params);
      assert.ok(body.error, params);
    }
    assert.equal((await songsOf(TIDAL, ` ${'x'.repeat(128)} `)).status, 200);
  });

  test('a library can be read again, and is after a playlist changed', async () => {
    const before = await whenRead(AMAZON, 'night');
    assert.deepEqual(await call('POST', '/search/library/refresh', { sid: AMAZON }), { status: 202, body: { ok: true } });
    assert.ok((await whenRead(AMAZON, 'night')).list > before.list);
    for (const body of [{ sid: TIDAL }, { sid: 999 }, { sid: 'x' }, {}]) {
      assert.equal((await call('POST', '/search/library/refresh', body)).status, 400);
    }

    const [amazon, playlists] = [await whenRead(AMAZON, 'night'), await whenRead(PLAYLISTS, 'night')];
    const [{ pid }] = (await call('GET', '/players')).body.players;
    assert.equal((await call('POST', `/players/${pid}/queue/save`, { name: 'Evening' })).status, 200);
    assert.ok((await whenRead(PLAYLISTS, 'night')).list > playlists.list);
    assert.equal((await whenRead(AMAZON, 'night')).list, amazon.list);
  });

  test('another account means another library', async () => {
    const before = await whenRead(AMAZON, 'night');
    await call('POST', '/account/sign-out');
    await until(async () => (await whenRead(AMAZON, 'night')).list > before.list, { message: 'the library to be forgotten' });
  });

  test('the search box of a single source answers as before', async () => {
    const { status, body } = await call('GET', `/search?sid=${LOCAL_MUSIC}&q=night`);
    assert.equal(status, 200);
    assert.ok(body.items.length && body.groups.length);
    assert.ok(body.items.every((item) => item.matchedBy.length));
  });
});

describe('searching in the browser', () => {
  const service = (sid) => ({ sid, name: `Service ${sid}`, mode: 'service', libraryOnly: false });
  const library = (sid) => ({ sid, name: `Library ${sid}`, mode: 'library', libraryOnly: true });
  const answer = (items = [], extra = {}) => ({ items, next: items.length, more: false, reading: null, truncated: false, error: null, list: null, ...extra });
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  /** A search whose requests wait until the test answers them, and whose timers it fires. */
  function setUp() {
    const requests = [];
    const refreshed = [];
    const timers = new Set();
    const changes = [];
    let refreshFails = null;
    const api = {
      searchSongs: (params, { signal }) =>
        new Promise((resolve, reject) => {
          const entry = {
            ...params,
            signal,
            open: true,
            async answer(result) {
              this.open = false;
              if (result instanceof Error) reject(result);
              else resolve(result);
              await tick();
            },
          };
          signal.addEventListener('abort', () => entry.answer(new DOMException('', 'AbortError')));
          requests.push(entry);
        }),
      refreshLibrary: async (sid) => {
        refreshed.push(sid);
        if (refreshFails) throw refreshFails;
      },
    };
    const search = createSongSearch({
      api,
      onChange: (group) => changes.push(group?.source.sid ?? null),
      setTimer: (action) => {
        timers.add(action);
        return () => timers.delete(action);
      },
    });
    return {
      search,
      requests,
      refreshed,
      timers,
      changes,
      failRefresh: (err) => { refreshFails = err; },
      open: () => requests.filter((entry) => entry.open),
      of: (sid) => requests.findLast((entry) => entry.sid === sid && entry.open),
      group: (sid) => search.groups.find(({ source }) => source.sid === sid),
      async fireTimers() {
        for (const action of [...timers]) action();
        await tick();
      },
    };
  }
  const mids = (group) => group.items.map(({ mid }) => mid);
  const withSid = (sid, items) => items.map((item) => ({ ...item, sid }));

  test('libraries are asked first, and at most two services at once', async () => {
    const { search, open, of, group } = setUp();
    search.run({ query: 'night', sources: [service(1), service(2), library(10), service(3), library(11)] });
    assert.deepEqual(search.groups.map(({ source }) => source.sid), [1, 2, 10, 3, 11]);
    assert.deepEqual(open().map(({ sid }) => sid), [10, 11, 1, 2]);
    assert.deepEqual([group(1).state, group(3).state], ['searching', 'waiting']);
    assert.deepEqual([open()[0].q, open()[0].start, open()[0].limit], ['night', 0, 50]);
    await of(1).answer(answer(withSid(1, [song('a')])));
    assert.deepEqual(open().map(({ sid }) => sid), [10, 11, 2, 3]);
    assert.equal(group(1).state, 'done');
  });

  test('a source that fails or is slow leaves the others alone, and can be tried again', async () => {
    const { search, of, group, open, refreshed } = setUp();
    search.run({ query: 'x', sources: [service(1), service(2), library(10)] });
    await of(2).answer(new Error('System error'));
    await of(10).answer(answer(withSid(10, [song('a')]), { list: 1 }));
    assert.deepEqual([group(1).state, group(2).state, group(2).error, group(10).state], ['searching', 'failed', 'System error', 'done']);

    search.retry(2);
    assert.equal(group(2).error, null);
    await of(2).answer(answer(withSid(2, [song('b')])));
    assert.deepEqual([group(2).state, mids(group(2))], ['done', ['b']]);
    assert.deepEqual(refreshed, []);
    assert.deepEqual(open().map(({ sid }) => sid), [1]);
  });

  test('a library is asked for news until it has been read', async () => {
    const { search, of, group, open, timers, fireTimers } = setUp();
    search.run({ query: 'x', sources: [library(10)] });
    await of(10).answer(answer([], { reading: { songs: 100 }, list: 1 }));
    assert.deepEqual([group(10).state, group(10).songsRead, open().length, timers.size], ['reading', 100, 0, 1]);
    await fireTimers();
    await of(10).answer(answer(withSid(10, [song('a')]), { reading: { songs: 200 }, list: 1 }));
    await fireTimers();
    assert.equal(of(10).start, 1);
    await of(10).answer({ ...answer(withSid(10, [song('b')])), next: 2, list: 1 });
    assert.deepEqual([group(10).state, group(10).songsRead, mids(group(10)), timers.size], ['done', null, ['a', 'b'], 0]);
  });

  test('no more than 50 songs are shown until more are asked for, also while a library is read', async () => {
    const { search, of, group, fireTimers } = setUp();
    search.run({ query: 'x', sources: [library(10)] });
    await of(10).answer(answer(withSid(10, songsNumbered(0, 50)), { more: true, reading: { songs: 900 }, list: 1 }));
    await fireTimers();
    assert.deepEqual([of(10).start, of(10).limit], [50, 1], 'only news');
    await of(10).answer({ ...answer(withSid(10, [song(50)]), { more: true, reading: { songs: 1900 }, list: 1 }), next: 51 });
    assert.deepEqual([group(10).items.length, group(10).more, group(10).songsRead], [50, true, 1900]);

    search.showMore(10);
    await tick();
    assert.deepEqual([of(10).start, of(10).limit], [50, 50]);
    await of(10).answer({ ...answer(withSid(10, songsNumbered(50, 20)), { list: 1 }), next: 70 });
    assert.deepEqual([group(10).items.length, group(10).more, group(10).state], [70, false, 'done']);
  });

  test('"Show more" works for a service, and songs it repeats are shown once', async () => {
    const { search, of, group } = setUp();
    search.run({ query: 'x', sources: [service(1)] });
    await of(1).answer(answer(withSid(1, songsNumbered(0, 50)), { more: true }));
    assert.deepEqual([group(1).state, group(1).more], ['done', true]);
    search.showMore(1);
    assert.deepEqual([group(1).state, of(1).start, of(1).limit], ['searching', 50, 50]);
    await of(1).answer({ ...answer(withSid(1, songsNumbered(45, 10))), next: 60 });
    assert.deepEqual(mids(group(1)), songsNumbered(0, 55).map(({ mid }) => mid));
  });

  test('different songs with the same media id are all shown', async () => {
    const { search, of, group } = setUp();
    search.run({ query: 'x', sources: [library(10)] });
    const found = [
      song(1, { name: 'One', cid: 'a' }),
      song(1, { name: 'Two', cid: 'b' }),
      song(1, { name: 'ONE', album: 'A playlist', cid: 'c' }),
      song(2, { name: '???', cid: 'd' }),
      song(2, { name: '!!!', cid: 'e' }),
    ];
    await of(10).answer(answer(withSid(10, found), { list: 1 }));
    assert.deepEqual(group(10).items.map(({ cid }) => cid), ['a', 'b', 'd', 'e']);
  });

  test('after a failed "Show more" nothing is asked for until the user says so', async () => {
    const { search, of, group, open } = setUp();
    search.run({ query: 'x', sources: [service(1)] });
    await of(1).answer(answer(withSid(1, songsNumbered(0, 50)), { more: true }));
    search.showMore(1);
    await of(1).answer(new Error('Timed out'));
    assert.deepEqual([group(1).state, group(1).items.length, open().length], ['failed', 50, 0]);
    search.retry(1);
    assert.equal(of(1).start, 50);
  });

  test('when a library was read again, the group continues from its start without moving or repeating songs', async () => {
    const { search, of, group, refreshed } = setUp();
    search.run({ query: 'x', sources: [library(10)] });
    await of(10).answer(answer(withSid(10, [song('a'), song('b')]), { list: 1 }));
    const reading = search.readAgain(10);
    assert.deepEqual([group(10).state, refreshed], ['reading', [10]]);
    await reading;
    await of(10).answer({ ...answer([], { reading: { songs: 0 }, list: 2 }), next: 0 });
    await tick();
    assert.equal(of(10).start, 0);
    await of(10).answer(answer(withSid(10, [song('c'), song('b')]), { list: 2 }));
    assert.deepEqual([mids(group(10)), group(10).state, group(10).list], [['a', 'b', 'c'], 'done', 2]);
  });

  test('a library that stopped early keeps its songs, says why, and is read anew on "Try again"', async () => {
    const { search, of, group, refreshed, failRefresh } = setUp();
    search.run({ query: 'x', sources: [library(10)] });
    await of(10).answer(answer(withSid(10, [song('a')]), { error: 'System error', truncated: true, list: 1 }));
    assert.deepEqual([group(10).state, group(10).error, group(10).truncated, mids(group(10))], ['failed', 'System error', true, ['a']]);
    failRefresh(new Error('Not connected'));
    search.retry(10);
    await tick();
    assert.deepEqual([group(10).state, group(10).error, refreshed], ['failed', 'Not connected', [10]]);
    failRefresh(null);
    search.retry(10);
    await tick();
    assert.ok(of(10));
  });

  test('a new search drops the old one, whose late answers are ignored', async () => {
    const { search, requests, of, group, changes, timers } = setUp();
    search.run({ query: 'old', sources: [service(1), service(2), service(3), library(10)] });
    await of(10).answer(answer([], { reading: { songs: 1 }, list: 1 }));
    const old = [...requests];
    search.run({ query: 'new', sources: [service(1)] });
    assert.ok(old.every(({ signal }) => signal.aborted));
    await tick();
    await Promise.all(old.map((entry) => entry.answer(answer(withSid(1, [song('old')])))));
    assert.deepEqual(requests.slice(old.length).map(({ sid, q }) => [sid, q]), [[1, 'new']], 'what was still waiting is never sent');
    assert.equal(timers.size, 0);
    await of(1).answer(answer(withSid(1, [song('new')])));
    assert.deepEqual(mids(group(1)), ['new']);

    search.stop();
    const count = changes.length;
    await tick();
    assert.deepEqual([search.groups, changes.length], [[], count]);
  });

  test("a kid's songs appear at the end once they have been checked", async () => {
    const { search, of, open, group } = setUp();
    search.run({ query: 'x', sources: [service(1), service(2)] });
    await of(1).answer({ ...answer(withSid(1, [song('a'), song('c')]), { hidden: 1, checking: 2 }), next: 5 });
    await of(2).answer(answer(withSid(2, [song('z')]), { hidden: 0, checking: 0 }));
    assert.deepEqual([group(1).hidden, group(1).checking], [1, 2]);
    search.recheck();
    assert.deepEqual(open().map(({ sid, start, limit }) => [sid, start, limit]), [[1, 0, 5]], 'only where songs were being checked');
    await of(1).answer({ ...answer(withSid(1, [song('a'), song('b'), song('c')]), { hidden: 2, checking: 0 }), next: 5 });
    assert.deepEqual([mids(group(1)), group(1).hidden, group(1).checking], [['a', 'c', 'b'], 2, 0]);
    search.recheck();
    assert.equal(open().length, 0);
  });
});

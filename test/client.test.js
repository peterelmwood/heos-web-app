/** End-to-end tests: real client, real TCP, against the device simulator. */

import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';

import { MockHeosDevice } from '../server/heos/mock/device.js';
import { HeosClient, ADD_CRITERIA, SOURCE_IDS } from '../server/heos/client.js';

/** @type {MockHeosDevice} */
let device;
/** @type {HeosClient} */
let client;
let pid;

before(async () => {
  device = new MockHeosDevice({ port: 0 });
  const { host, port } = await device.start();
  client = new HeosClient({ host, port });
  await client.connect();
  // The connect handler registers for events; give it a moment to settle.
  await new Promise((resolve) => setTimeout(resolve, 50));
  pid = (await client.getPlayers())[0].pid;
});

after(async () => {
  await client.close();
  await device.stop();
});

test('lists players with normalised fields', async () => {
  const players = await client.getPlayers();
  assert.ok(players.length >= 2);
  assert.equal(typeof players[0].pid, 'number');
  assert.equal(players[0].name, 'Living Room');
});

test('lists the music sources a HEOS system exposes', async () => {
  const sources = await client.getMusicSources();
  const names = sources.map((source) => source.name);
  for (const expected of ['Local Music', 'Playlists', 'History', 'HEOS Favorites', 'AUX Input', 'TuneIn']) {
    assert.ok(names.includes(expected), `expected source ${expected}`);
  }
  assert.equal(sources.find((source) => source.name === 'Local Music').available, true);
  const spotify = sources.find((source) => source.name === 'Spotify');
  assert.equal(spotify.available, false, 'signed-out services report as unavailable');
});

test('browses from a source root down to tracks', async () => {
  const root = await client.browse({ sid: SOURCE_IDS.LOCAL_MUSIC });
  const artists = root.items.find((item) => item.name === 'Artists');
  assert.ok(artists?.container);

  const artistList = await client.browse({ sid: SOURCE_IDS.LOCAL_MUSIC, cid: artists.cid });
  assert.ok(artistList.items.length > 0);
  assert.equal(artistList.items[0].type, 'artist');

  const albums = await client.browse({ sid: SOURCE_IDS.LOCAL_MUSIC, cid: artistList.items[0].cid });
  assert.equal(albums.items[0].type, 'album');

  const tracks = await client.browse({ sid: SOURCE_IDS.LOCAL_MUSIC, cid: albums.items[0].cid });
  assert.equal(tracks.items[0].type, 'song');
  assert.equal(tracks.items[0].playable, true);
  assert.ok(tracks.items[0].mid);
});

test('paging honours the requested range', async () => {
  const first = await client.browse({ sid: SOURCE_IDS.LOCAL_MUSIC, cid: 'songs', start: 0, count: 5 });
  assert.equal(first.items.length, 5);
  assert.ok(first.total > 5);

  const second = await client.browse({ sid: SOURCE_IDS.LOCAL_MUSIC, cid: 'songs', start: 5, count: 5 });
  assert.equal(second.items.length, 5);
  assert.notEqual(first.items[0].mid, second.items[0].mid);
});

test('search returns matches for the selected criteria', async () => {
  const criteria = await client.getSearchCriteria(SOURCE_IDS.LOCAL_MUSIC);
  const track = criteria.find((entry) => entry.name === 'Track');
  assert.ok(track);

  const results = await client.search({ sid: SOURCE_IDS.LOCAL_MUSIC, query: 'night', scid: track.scid });
  assert.ok(results.items.length > 0);
  for (const item of results.items) {
    assert.match(item.name.toLowerCase(), /night/);
    assert.equal(item.type, 'song');
  }
});

test('searchAll merges every criteria and tags what each result matched', async () => {
  const criteria = await client.getSearchCriteria(SOURCE_IDS.LOCAL_MUSIC);
  const separately = await Promise.all(
    criteria.map((entry) => client.search({ sid: SOURCE_IDS.LOCAL_MUSIC, query: 'night', scid: entry.scid })),
  );
  const expectedKeys = new Set(separately.flatMap((result) => result.items.map((item) => item.key)));

  const results = await client.searchAll({ sid: SOURCE_IDS.LOCAL_MUSIC, query: 'night' });
  assert.deepEqual(new Set(results.items.map((item) => item.key)), expectedKeys);
  assert.equal(results.groups.length, criteria.length);
  for (const item of results.items) {
    assert.ok(item.matchedBy.length > 0);
    for (const name of item.matchedBy) assert.ok(criteria.some((entry) => entry.name === name));
  }
  const tracks = results.items.filter((item) => item.matchedBy.includes('Track'));
  assert.ok(tracks.length > 0);
  for (const item of tracks) assert.equal(item.type, 'song');
});

test('searchAll keeps results from criteria that succeed when another fails', async () => {
  const original = client.search;
  client.search = async (params) => {
    if (Number(params.scid) === 1) throw new Error('criteria unsupported');
    return original.call(client, params);
  };
  try {
    const results = await client.searchAll({ sid: SOURCE_IDS.LOCAL_MUSIC, query: 'night' });
    assert.ok(results.items.length > 0);
    const failed = results.groups.find((group) => group.scid === 1);
    assert.equal(failed.error, 'criteria unsupported');
  } finally {
    client.search = original;
  }
});

test('add_to_queue criteria behave like the mobile action sheet', async () => {
  const albums = await client.browse({ sid: SOURCE_IDS.LOCAL_MUSIC, cid: 'albums' });
  const album = albums.items[0];
  const other = albums.items[1];

  // Replace queue and play.
  await client.addToQueue({ pid, sid: SOURCE_IDS.LOCAL_MUSIC, cid: album.cid, aid: ADD_CRITERIA.REPLACE_AND_PLAY });
  let queue = await client.getQueue(pid);
  const albumTracks = await client.browse({ sid: SOURCE_IDS.LOCAL_MUSIC, cid: album.cid });
  assert.equal(queue.items.length, albumTracks.items.length);

  let stateNow = await client.getPlayerState(pid);
  assert.equal(stateNow.state, 'play');
  assert.equal(stateNow.nowPlaying.song, albumTracks.items[0].name);

  // Add to end appends.
  await client.addToQueue({ pid, sid: SOURCE_IDS.LOCAL_MUSIC, cid: other.cid, aid: ADD_CRITERIA.ADD_TO_END });
  const grown = await client.getQueue(pid);
  assert.ok(grown.items.length > queue.items.length);
  assert.equal(grown.items[0].song, queue.items[0].song, 'existing queue order is preserved');

  // Play next inserts directly after the current track.
  const single = albumTracks.items.at(-1);
  await client.addToQueue({
    pid,
    sid: SOURCE_IDS.LOCAL_MUSIC,
    cid: album.cid,
    mid: single.mid,
    aid: ADD_CRITERIA.PLAY_NEXT,
  });
  queue = await client.getQueue(pid);
  stateNow = await client.getPlayerState(pid);
  const currentIndex = queue.items.findIndex((item) => String(item.qid) === String(stateNow.nowPlaying.qid));
  assert.equal(queue.items[currentIndex + 1].song, single.name);

  // Play now starts the selection immediately.
  await client.addToQueue({
    pid,
    sid: SOURCE_IDS.LOCAL_MUSIC,
    cid: album.cid,
    mid: albumTracks.items[2].mid,
    aid: ADD_CRITERIA.PLAY_NOW,
  });
  stateNow = await client.getPlayerState(pid);
  assert.equal(stateNow.nowPlaying.song, albumTracks.items[2].name);
});

test('transport, volume and play mode round-trip', async () => {
  await client.setPlayState(pid, 'pause');
  assert.equal((await client.getPlayerState(pid)).state, 'pause');

  await client.setVolume(pid, 41);
  assert.equal((await client.getPlayerState(pid)).volume, 41);

  await client.setMute(pid, true);
  assert.equal((await client.getPlayerState(pid)).muted, true);
  await client.setMute(pid, false);

  await client.setPlayMode(pid, { repeat: 'on_all', shuffle: true });
  const state = await client.getPlayerState(pid);
  assert.equal(state.repeat, 'on_all');
  assert.equal(state.shuffle, true);
});

test('queue items can be played, removed and cleared', async () => {
  const queue = await client.getQueue(pid);
  const second = queue.items[1];
  await client.playQueueItem(pid, second.qid);
  assert.equal((await client.getPlayerState(pid)).nowPlaying.song, second.song);

  await client.removeFromQueue(pid, [queue.items[0].qid]);
  const shrunk = await client.getQueue(pid);
  assert.equal(shrunk.items.length, queue.items.length - 1);

  await client.clearQueue(pid);
  assert.equal((await client.getQueue(pid)).items.length, 0);
});

test('stations stream directly and can be favourited', async () => {
  const groups = await client.browse({ sid: SOURCE_IDS.TUNEIN });
  const stations = await client.browse({ sid: SOURCE_IDS.TUNEIN, cid: groups.items[0].cid });
  const station = stations.items[0];
  assert.equal(station.type, 'station');

  await client.addToQueue({ pid, sid: SOURCE_IDS.TUNEIN, mid: station.mid, name: station.name, isStation: true });
  const state = await client.getPlayerState(pid);
  assert.equal(state.nowPlaying.type, 'station');
  assert.equal(state.nowPlaying.station, station.name);

  const music = await client.browse({ sid: SOURCE_IDS.TUNEIN, cid: 'tunein:Music' });
  const target = music.items.find((item) => item.name === 'Jazz24');
  await client.removeFromFavorites(target.mid);
  let favorites = await client.browse({ sid: SOURCE_IDS.FAVORITES });
  assert.ok(!favorites.items.some((item) => item.mid === target.mid));

  await client.addToFavorites({ sid: SOURCE_IDS.TUNEIN, mid: target.mid, name: target.name });
  favorites = await client.browse({ sid: SOURCE_IDS.FAVORITES });
  assert.ok(favorites.items.some((item) => item.mid === target.mid));
});

test('AUX inputs are browsable per player and playable', async () => {
  const rooms = await client.browse({ sid: SOURCE_IDS.AUX_INPUT });
  assert.ok(rooms.items.length >= 2);
  const owner = rooms.items.find((item) => item.sid < 0);
  assert.equal(owner.container, true, 'a source inside a source opens, though the device does not call it a container');
  assert.equal(owner.cid, undefined);

  const inputs = await client.browse({ sid: owner.sid });
  const [input] = inputs.items;
  assert.equal(input.type, 'media_input', 'the device calls it a station, but it is not played like one');
  assert.equal(input.container, false);
  assert.equal(input.cid, String(owner.sid), 'whose input it is');
  assert.equal(inputs.total, inputs.items.length, 'asking for more would return the same inputs again');

  await client.playInput({ pid, input: input.mid, sourcePid: input.cid });
  const state = await client.getPlayerState(pid);
  assert.equal(state.state, 'play');
});

test('an input saved in another list keeps its type there, so it can still be removed', async () => {
  const offline = new HeosClient({ host: '127.0.0.1' });
  const saved = { container: 'no', mid: 'inputs/aux1', type: 'station', playable: 'yes', name: 'Turntable', image_url: '' };
  offline.connection.send = async () => ({ message: { returned: 1, count: 30 }, payload: [saved] });
  for (const sid of [SOURCE_IDS.FAVORITES, SOURCE_IDS.HISTORY]) {
    const { items: [item], total } = await offline.browse({ sid });
    assert.equal(item.type, 'station');
    assert.equal(item.cid, undefined, 'the list is not the device the input belongs to');
    assert.equal(total, 30);
  }
});

test('grouping creates and dissolves a group', async () => {
  const players = await client.getPlayers();
  await client.setGroup([players[0].pid, players[1].pid]);
  let groups = await client.getGroups();
  assert.equal(groups.length, 1);
  assert.equal(groups[0].players.length, 2);
  assert.equal(groups[0].leader, players[0].pid);

  await client.setGroup([players[0].pid]);
  groups = await client.getGroups();
  assert.equal(groups.length, 0);
});

test('change events reach the client', async () => {
  const seen = once(client, 'event');
  await client.setVolume(pid, 33);
  const [event] = await seen;
  assert.equal(event.type, 'player_volume_changed');
  assert.equal(event.pid, pid);
  assert.equal(event.level, 33);
});

test('failures surface the HEOS error id', async () => {
  await assert.rejects(() => client.browse({ sid: 9999 }), (err) => err.eid === 6);
});

describe('a receiver that takes 20 seconds to report its queue', () => {
  // What a stopped Denon AVR-S970H does; see `queueDelayMs` in the simulator.
  const QUEUE_DELAY = 20_000;

  /** Let real socket traffic through while the clock is mocked. */
  const settle = async () => {
    for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  /** A client connected to such a receiver, with two tracks queued and the clock under our control. */
  async function slowQueue(t) {
    const slow = new MockHeosDevice({ port: 0, queueDelayMs: QUEUE_DELAY });
    const { host, port } = await slow.start();
    const slowClient = new HeosClient({ host, port });
    const connected = once(slowClient, 'connected');
    await slowClient.connect();
    await connected;
    const room = (await slowClient.getPlayers())[0].pid;
    const songs = await slowClient.browse({ sid: SOURCE_IDS.LOCAL_MUSIC, cid: 'songs', count: 2 });
    for (const song of songs.items) {
      await slowClient.addToQueue({ pid: room, sid: SOURCE_IDS.LOCAL_MUSIC, mid: song.mid, aid: ADD_CRITERIA.ADD_TO_END });
    }
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(async () => {
      t.mock.timers.reset();
      await slowClient.close();
      await slow.stop();
    });
    const pass = async (ms) => {
      t.mock.timers.tick(ms);
      await settle();
    };
    return { slow, client: slowClient, pid: room, pass };
  }

  /** Follow a promise without leaving its rejection unhandled. */
  const watch = (promise) => {
    const seen = { state: 'pending' };
    promise.then(
      (value) => Object.assign(seen, { state: 'resolved', value }),
      (error) => Object.assign(seen, { state: 'rejected', error }),
    );
    return seen;
  };

  test('the queue still arrives', async (t) => {
    const h = await slowQueue(t);
    const queue = watch(h.client.getQueue(h.pid, { count: 300 }));
    await settle();
    await h.pass(QUEUE_DELAY - 1);
    assert.equal(queue.state, 'pending', queue.error?.message);
    await h.pass(1);
    assert.equal(queue.state, 'resolved', queue.error?.message);
    assert.equal(queue.value.items.length, 2);
    assert.equal(queue.value.total, 2);
  });

  test('browsing does not wait for it', async (t) => {
    const h = await slowQueue(t);
    const queue = watch(h.client.getQueue(h.pid, { count: 300 }));
    const browse = watch(h.client.browse({ sid: SOURCE_IDS.PLAYLISTS }));
    await settle();
    assert.equal(browse.state, 'resolved', 'the playlists arrive while the queue is still pending');
    assert.ok(browse.value.items.length > 0);
    assert.equal(queue.state, 'pending');
    await h.pass(QUEUE_DELAY);
    assert.equal(queue.state, 'resolved', 'and the queue still arrives afterwards');
  });

  test('a second request does not cancel the first', async (t) => {
    const h = await slowQueue(t);
    const first = watch(h.client.getQueue(h.pid, { count: 300 }));
    const second = watch(h.client.getQueue(h.pid, { count: 1 }));
    await settle();
    await h.pass(QUEUE_DELAY);
    assert.equal(first.state, 'resolved', first.error?.message);
    assert.equal(first.value.items.length, 2);
    assert.equal(second.state, 'pending');
    await h.pass(QUEUE_DELAY);
    assert.equal(second.state, 'resolved', second.error?.message);
    assert.equal(second.value.items.length, 1);
  });

  test('a burst of identical requests costs one more wait, and sees the changes made before it', async (t) => {
    const h = await slowQueue(t);
    const first = watch(h.client.getQueue(h.pid, { count: 300 }));
    await settle();
    const early = watch(h.client.getQueue(h.pid, { count: 300 }));
    const removed = watch(h.client.removeFromQueue(h.pid, [1]));
    await settle();
    assert.equal(removed.state, 'resolved', 'changing the queue does not wait either');
    const late = watch(h.client.getQueue(h.pid, { count: 300 }));
    await h.pass(QUEUE_DELAY);
    assert.equal(first.state, 'resolved', first.error?.message);
    await h.pass(QUEUE_DELAY);
    assert.equal(early.state, 'resolved', early.error?.message);
    assert.equal(late.state, 'resolved', late.error?.message);
    assert.equal(late.value.items.length, 1);
  });

  test('losing the connection fails it rather than leaving it hanging', async (t) => {
    const h = await slowQueue(t);
    const queue = watch(h.client.getQueue(h.pid));
    await settle();
    for (const socket of h.slow.sockets) socket.destroy();
    await once(h.client, 'disconnected');
    await settle();
    assert.equal(queue.state, 'rejected');
    assert.match(queue.error.message, /closed/);
  });
});

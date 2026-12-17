/** Kid profiles: the profile and approval APIs, run against the real server. */

import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { Profiles } from '../server/profiles/profiles.js';
import { JsonFile } from '../server/store/json-file.js';
import { playForKid, resolveContainerSongs } from '../server/api/kids.js';
import { until, withServer } from './helpers.js';

// Ports 3431-3439 are reserved for this file. Task 6 uses 3431-3433.
const LOCAL_MUSIC = 1024;

const api = (baseUrl, headers = {}) => async (method, url, body) => {
  const response = await fetch(`${baseUrl}/api${url}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};

/** The cid of the mock "Loud Colours" album, found by browsing Local Music -> Albums. */
async function loudColoursCid(call) {
  const albums = await until(async () => {
    const result = await call('GET', `/browse?sid=${LOCAL_MUSIC}&cid=albums`);
    return result.status === 200 ? result.body : null;
  }, { message: 'the simulator to answer browse' });
  const album = albums.items.find((item) => item.name === 'Loud Colours');
  assert.ok(album, 'Loud Colours exists in the mock catalogue');
  return album.cid;
}

describe('Profiles store', () => {
  const withStore = async (body) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'heos-profiles-'));
    try {
      const store = new Profiles(new JsonFile(path.join(dir, 'profiles.json'), () => ({ profiles: [] })));
      await store.load();
      await body(store);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  test('concurrent creates with the same name: one wins, one gets 400', async () => {
    await withStore(async (store) => {
      const results = await Promise.allSettled([store.create({ name: 'Sam', kind: 'kid' }), store.create({ name: 'sam', kind: 'kid' })]);
      assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
      assert.equal(results.find((r) => r.status === 'rejected').reason.statusCode, 400);
      assert.equal(store.list().length, 1);
    });
  });

  test('concurrent updates to different fields both survive', async () => {
    await withStore(async (store) => {
      const { id } = await store.create({ name: 'Sam', kind: 'kid' });
      await Promise.all([store.update(id, { name: 'Samuel' }), store.update(id, { kind: 'adult' })]);
      assert.deepEqual(store.get(id), { id, name: 'Samuel', kind: 'adult' });
    });
  });

  test('emits change after each successful create, update and remove, not after a failure', async () => {
    await withStore(async (store) => {
      let changes = 0;
      store.on('change', () => { changes += 1; });
      const { id } = await store.create({ name: 'Sam', kind: 'kid' });
      assert.equal(changes, 1);
      await store.update(id, { kind: 'adult' });
      assert.equal(changes, 2);
      await assert.rejects(store.create({ name: 'sam', kind: 'kid' }));
      await assert.rejects(store.update('nope', { kind: 'kid' }));
      assert.equal(changes, 2);
      await store.remove(id);
      assert.equal(changes, 3);
    });
  });

  test('a 40-character name is accepted', async () => {
    await withStore(async (store) => {
      assert.equal((await store.create({ name: 'x'.repeat(40), kind: 'kid' })).name.length, 40);
    });
  });
});

describe('profiles and approvals API', () => {
  // One server for the whole block; the tests below build on a clean data dir but use their own profiles.
  let shared;
  let release;
  before(async () => {
    await new Promise((resolve, reject) => {
      withServer({ port: 3431 }, ({ baseUrl }) => {
        shared = baseUrl;
        resolve();
        return new Promise((done) => { release = done; });
      }).catch(reject);
    });
  });
  after(() => release?.());

  test('profiles can be created, listed, renamed, changed and deleted', async () => {
    {
      const baseUrl = shared;
      const call = api(baseUrl);
      assert.deepEqual((await call('GET', '/profiles')).body, { profiles: [] });

      const created = await call('POST', '/profiles', { name: '  Mia ', kind: 'kid' });
      assert.equal(created.status, 201);
      const { profile } = created.body;
      assert.equal(profile.name, 'Mia');
      assert.equal(profile.kind, 'kid');
      assert.ok(profile.id);

      assert.equal((await call('POST', '/profiles', { name: '', kind: 'kid' })).status, 400);
      assert.equal((await call('POST', '/profiles', { name: '   ', kind: 'kid' })).status, 400);
      assert.equal((await call('POST', '/profiles', { name: 'mia', kind: 'adult' })).status, 400);
      assert.equal((await call('POST', '/profiles', { name: 'Zed', kind: 'robot' })).status, 400);
      assert.equal((await call('POST', '/profiles', { name: 'x'.repeat(41), kind: 'kid' })).status, 400);

      const renamed = await call('PATCH', `/profiles/${profile.id}`, { name: 'Mia B' });
      assert.equal(renamed.body.profile.name, 'Mia B');
      assert.equal(renamed.body.profile.kind, 'kid');
      const changed = await call('PATCH', `/profiles/${profile.id}`, { kind: 'adult' });
      assert.equal(changed.body.profile.kind, 'adult');
      const clash = await call('POST', '/profiles', { name: 'Dad', kind: 'adult' });
      assert.equal((await call('PATCH', `/profiles/${profile.id}`, { name: 'DAD' })).status, 400);
      assert.equal(clash.status, 201);

      assert.equal((await call('GET', '/profiles')).body.profiles.length, 2);
      assert.equal((await call('PATCH', '/profiles/nope', { name: 'A' })).status, 404);
      assert.equal((await call('DELETE', '/profiles/nope')).status, 404);
      assert.deepEqual((await call('DELETE', `/profiles/${profile.id}`)).body, { ok: true });
      assert.equal((await call('GET', '/profiles')).body.profiles.length, 1);
    }
  });

  test('kids cannot change profiles', async () => {
    const call = api(shared);
    const kidProfile = (await call('POST', '/profiles', { name: 'Locked Kid', kind: 'kid' })).body.profile;
    const adult = (await call('POST', '/profiles', { name: 'Locked Adult', kind: 'adult' })).body.profile;
    const kid = api(shared, { 'X-Heos-Profile': kidProfile.id });
    assert.equal((await kid('PATCH', `/profiles/${kidProfile.id}`, { kind: 'adult' })).status, 403);
    assert.equal((await kid('DELETE', `/profiles/${adult.id}`)).status, 403);
    assert.equal((await kid('POST', '/profiles', { name: 'Sneaky', kind: 'adult' })).status, 403);
    assert.equal((await kid('GET', '/profiles')).status, 200);
    const profiles = (await call('GET', '/profiles')).body.profiles;
    assert.equal(profiles.find((p) => p.id === kidProfile.id).kind, 'kid');
    assert.ok(profiles.some((p) => p.id === adult.id));
    assert.ok(!profiles.some((p) => p.name === 'Sneaky'));
  });

  test('approval keys containing : and | can be deleted', async () => {
    const call = api(shared);
    const added = await call('POST', '/kid-approvals', { item: { type: 'album', name: 'Loud Colours', artist: 'Yuki & the Static' } });
    assert.equal(added.status, 200);
    const { key } = added.body.approval;
    assert.ok(key.includes(':') && key.includes('|'));
    assert.deepEqual((await call('DELETE', `/kid-approvals/${encodeURIComponent(key)}`)).body, { ok: true });
    assert.ok(!(await call('GET', '/kid-approvals')).body.approvals.some((a) => a.key === key));
  });

  test('a request carrying a deleted profile id is served as an adult', async () => {
    {
      const baseUrl = shared;
      const call = api(baseUrl);
      const { profile } = (await call('POST', '/profiles', { name: 'Temp', kind: 'kid' })).body;
      await call('DELETE', `/profiles/${profile.id}`);
      const stale = api(baseUrl, { 'X-Heos-Profile': profile.id });
      const cid = await loudColoursCid(call);
      const album = await stale('GET', `/browse?sid=${LOCAL_MUSIC}&cid=${encodeURIComponent(cid)}`);
      assert.equal(album.status, 200);
      assert.ok(album.body.items.some((item) => item.name === 'Afterparty' || item.title === 'Afterparty'));
    }
  });

  test('approvals: kids are refused, adults can add, list and remove', async () => {
    {
      const baseUrl = shared;
      const call = api(baseUrl);
      const { profile } = (await call('POST', '/profiles', { name: 'Kid', kind: 'kid' })).body;
      const kid = api(baseUrl, { 'X-Heos-Profile': profile.id });
      const item = { type: 'song', name: 'Afterparty', artist: 'Yuki & the Static', album: 'Loud Colours' };

      const refused = await kid('POST', '/kid-approvals', { item });
      assert.equal(refused.status, 403);
      assert.equal(refused.body.error, 'Ask a grown-up to change this');
      // A client-sent kind must not grant anything.
      assert.equal((await api(baseUrl, { 'X-Heos-Profile': profile.id })('POST', '/kid-approvals', { item, kind: 'adult' })).status, 403);

      assert.equal((await call('POST', '/kid-approvals', { item: { type: 'media_input', name: 'AUX' } })).status, 400);

      const added = await call('POST', '/kid-approvals', { item });
      assert.equal(added.status, 200);
      assert.ok(added.body.approval.key);
      const listed = (await call('GET', '/kid-approvals')).body.approvals;
      assert.equal(listed.length, 1);
      assert.equal(listed[0].kind, 'song');

      assert.equal((await kid('DELETE', `/kid-approvals/${encodeURIComponent(listed[0].key)}`)).status, 403);
      assert.equal((await call('GET', '/kid-approvals')).body.approvals.length, 1);
      assert.deepEqual((await call('DELETE', `/kid-approvals/${encodeURIComponent(listed[0].key)}`)).body, { ok: true });
      assert.equal((await call('GET', '/kid-approvals')).body.approvals.length, 0);
    }
  });
});

test('profiles survive a restart', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'heos-kids-'));
  try {
    let id;
    await withServer({ port: 3432, env: { HEOS_DATA_DIR: dir } }, async ({ baseUrl }) => {
      id = (await api(baseUrl)('POST', '/profiles', { name: 'Mia', kind: 'kid' })).body.profile.id;
    });
    await withServer({ port: 3432, env: { HEOS_DATA_DIR: dir } }, async ({ baseUrl }) => {
      const { profiles } = (await api(baseUrl)('GET', '/profiles')).body;
      assert.deepEqual(profiles.map((p) => [p.id, p.name, p.kind]), [[id, 'Mia', 'kid']]);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a corrupt profiles.json does not stop the server starting', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'heos-kids-'));
  try {
    await writeFile(path.join(dir, 'profiles.json'), '{ not json');
    await withServer({ port: 3433, env: { HEOS_DATA_DIR: dir } }, async ({ baseUrl }) => {
      assert.equal((await api(baseUrl)('GET', '/status')).status, 200);
      assert.deepEqual((await api(baseUrl)('GET', '/profiles')).body, { profiles: [] });
    });
    assert.ok((await readdir(dir)).some((name) => name.startsWith('profiles.json.corrupt-')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('browse, search and queue filtering', () => {
  const TUNEIN = 3;
  let call;
  let kid;
  let shared34;
  let release;
  let kidProfile;
  before(async () => {
    await new Promise((resolve, reject) => {
      withServer({ port: 3434 }, ({ baseUrl }) => {
        call = api(baseUrl);
        shared34 = baseUrl;
        resolve();
        return new Promise((done) => { release = done; });
      }).then(() => {}, reject);
    });
    kidProfile = (await call('POST', '/profiles', { name: 'Filter Kid', kind: 'kid' })).body.profile;
    kid = api(shared34, { 'X-Heos-Profile': kidProfile.id });
  });
  after(() => release?.());

  const tracksOf = (body) => body.items.map((item) => item.name);
  const BLOCKED = ['Afterparty', 'Bubblegum Static', 'Supercut'];

  test('a kid browsing Loud Colours ends up without the explicit and unknown tracks', async () => {
    const cid = await loudColoursCid(call);
    const first = await kid('GET', `/browse?sid=${LOCAL_MUSIC}&cid=${cid}`);
    assert.equal(first.status, 200);
    for (const name of BLOCKED) assert.ok(!tracksOf(first.body).includes(name), `${name} is never shown`);
    const settled = await until(async () => {
      const result = (await kid('GET', `/browse?sid=${LOCAL_MUSIC}&cid=${cid}`)).body;
      return result.checking === 0 ? result : null;
    }, { timeout: 5000, message: 'the checks to finish' });
    for (const name of BLOCKED) assert.ok(!tracksOf(settled).includes(name));
    assert.equal(settled.hidden, 3);
    assert.equal(settled.rawReturned, 7);
    assert.equal(settled.items.length, 4);
  });

  test('a kid searching for static sees no explicit tracks', async () => {
    const find = async () => (await kid('GET', `/search?sid=${LOCAL_MUSIC}&q=static`)).body;
    const result = await until(async () => {
      const body = await find();
      return body.checking === 0 ? body : null;
    }, { timeout: 5000, message: 'the checks to finish' });
    assert.ok(!tracksOf(result).includes('Bubblegum Static'));
    assert.ok(result.rawReturned >= result.items.length);
  });

  test('adults see every track, annotated, without waiting', async () => {
    const cid = await loudColoursCid(call);
    const body = (await call('GET', `/browse?sid=${LOCAL_MUSIC}&cid=${cid}`)).body;
    assert.equal(body.items.length, 7);
    assert.equal(body.hidden, undefined);
    const byName = (result) => Object.fromEntries(result.items.map((item) => [item.name, item]));
    // Make sure the checks have run (the kid requests above triggered them).
    const settled = await until(async () => {
      const result = (await call('GET', `/browse?sid=${LOCAL_MUSIC}&cid=${cid}`)).body;
      return byName(result).Afterparty.rating === 'explicit' ? result : null;
    }, { timeout: 5000, message: 'Afterparty to be rated' });
    const tracks = byName(settled);
    assert.equal(tracks.Supercut.rating, 'unknown');
    assert.equal(tracks.Afterparty.kidApproved, false);
    assert.ok(tracks.Afterparty.approvalKey);
  });

  test('album and artist lists are not filtered for kids', async () => {
    const adult = (await call('GET', `/browse?sid=${LOCAL_MUSIC}&cid=albums`)).body;
    const kids = (await kid('GET', `/browse?sid=${LOCAL_MUSIC}&cid=albums`)).body;
    assert.equal(kids.items.length, adult.items.length);
    assert.equal(kids.hidden, 0);
    const artists = (await kid('GET', `/browse?sid=${LOCAL_MUSIC}&cid=artists`)).body;
    assert.equal(artists.hidden, 0);
    assert.ok(artists.items.length > 0);
  });

  /** Walk TuneIn from the root until a station row turns up. */
  async function stationsAs(who) {
    const found = [];
    const walk = async (cid, depth) => {
      const result = (await who('GET', `/browse?sid=${TUNEIN}${cid ? `&cid=${encodeURIComponent(cid)}` : ''}`)).body;
      for (const item of result.items) {
        if (item.type === 'station') found.push(item);
        else if (item.container && depth < 2) await walk(item.cid, depth + 1);
      }
    };
    await walk(undefined, 0);
    return found;
  }

  test('TuneIn shows a kid no stations until one is approved', async () => {
    const all = await stationsAs(call);
    assert.ok(all.length > 3, 'adults see the stations');
    assert.deepEqual(await stationsAs(kid), []);
    const chosen = all.find((station) => station.name === 'Jazz24') ?? all[0];
    assert.equal(chosen.kidApproved, false);
    assert.equal((await call('POST', '/kid-approvals', { item: chosen })).status, 200);
    assert.deepEqual((await stationsAs(kid)).map((station) => station.name), [chosen.name]);
    const again = (await stationsAs(call)).find((station) => station.name === chosen.name);
    assert.equal(again.kidApproved, true);
  });

  test('a kid queue view omits blocked tracks while the HEOS queue is untouched', async () => {
    const { players } = (await call('GET', '/players')).body;
    const pid = players[0].pid;
    const cid = await loudColoursCid(call);
    assert.equal((await call('POST', '/play', { pid, sid: LOCAL_MUSIC, cid, action: 'REPLACE_AND_PLAY' })).status, 200);
    const adult = (await call('GET', `/players/${pid}/queue`)).body;
    assert.equal(adult.items.length, 7);
    const view = await until(async () => {
      const body = (await kid('GET', `/players/${pid}/queue`)).body;
      return body.checking === 0 ? body : null;
    }, { timeout: 5000, message: 'the queue checks to finish' });
    assert.equal(view.hidden, 3);
    assert.equal(view.items.length, 4);
    assert.equal((await call('GET', `/players/${pid}/queue`)).body.items.length, 7);
  });
});

describe('kid playback gate (server)', () => {
  const TUNEIN = 3;
  let call;
  let kid;
  let release;
  let pid;
  let cid;
  const BLOCKED = ['Afterparty', 'Bubblegum Static', 'Supercut'];

  const titles = async (who = call) => (await who('GET', `/players/${pid}/queue`)).body.items.map((item) => item.song ?? item.name);

  before(async () => {
    let baseUrl;
    await new Promise((resolve, reject) => {
      withServer({ port: 3437 }, (context) => {
        baseUrl = context.baseUrl;
        resolve();
        return new Promise((done) => { release = done; });
      }).then(() => {}, reject);
    });
    call = api(baseUrl);
    const profile = (await call('POST', '/profiles', { name: 'Play Kid', kind: 'kid' })).body.profile;
    kid = api(baseUrl, { 'X-Heos-Profile': profile.id });
    pid = (await call('GET', '/players')).body.players[0].pid;
    cid = await loudColoursCid(call);
    // Let the kid-priority checks for the album finish, so views are settled.
    await until(async () => ((await kid('GET', `/browse?sid=${LOCAL_MUSIC}&cid=${cid}`)).body.checking === 0 ? true : null), { timeout: 5000, message: 'checks' });
  });
  after(() => release?.());

  const expected = async () => (await call('GET', `/browse?sid=${LOCAL_MUSIC}&cid=${cid}`)).body.items
    .map((item) => item.name).filter((name) => !BLOCKED.includes(name));
  const play = (who, action) => who('POST', '/play', { pid, sid: LOCAL_MUSIC, cid, name: 'Loud Colours', action });
  const findTrack = async (q) => (await call('GET', `/search?sid=${LOCAL_MUSIC}&q=${encodeURIComponent(q)}&scid=3`)).body.items.find((item) => item.name === q);

  test('kid Play Now of Loud Colours queues the 4 allowed tracks in album order', async () => {
    await call('DELETE', `/players/${pid}/queue`);
    const result = await play(kid, 'PLAY_NOW');
    assert.equal(result.status, 200);
    assert.equal(result.body.queued, 4);
    assert.equal(result.body.total, 7);
    assert.deepEqual(await titles(), await expected());
  });

  test('kid Play Now with something already playing still ends in album order', async () => {
    await call('DELETE', `/players/${pid}/queue`);
    const seed = await findTrack('Polar Drift');
    assert.equal((await call('POST', '/play', { pid, sid: LOCAL_MUSIC, mid: seed.mid, action: 'REPLACE_AND_PLAY' })).status, 200);
    assert.equal((await play(kid, 'PLAY_NOW')).status, 200);
    assert.deepEqual(await titles(), ['Polar Drift', ...(await expected())]);
  });

  test('kid Play Next lands the album in order, on an empty queue and behind a current track', async () => {
    await call('DELETE', `/players/${pid}/queue`);
    assert.equal((await play(kid, 'PLAY_NEXT')).status, 200);
    assert.deepEqual(await titles(), await expected());
    await call('DELETE', `/players/${pid}/queue`);
    const seed = await findTrack('Polar Drift');
    await call('POST', '/play', { pid, sid: LOCAL_MUSIC, mid: seed.mid, action: 'REPLACE_AND_PLAY' });
    await call('POST', '/play', { pid, sid: LOCAL_MUSIC, mid: (await findTrack('Signal Fire')).mid, action: 'ADD_TO_END' });
    assert.equal((await play(kid, 'PLAY_NEXT')).status, 200);
    assert.deepEqual(await titles(), ['Polar Drift', ...(await expected()), 'Signal Fire']);
  });

  test('kid Add to End appends the 4 allowed tracks in album order', async () => {
    await call('DELETE', `/players/${pid}/queue`);
    const seed = await findTrack('Polar Drift');
    await call('POST', '/play', { pid, sid: LOCAL_MUSIC, mid: seed.mid, action: 'REPLACE_AND_PLAY' });
    assert.equal((await play(kid, 'ADD_TO_END')).status, 200);
    assert.deepEqual(await titles(), ['Polar Drift', ...(await expected())]);
  });

  test('kid Replace and Play replaces the queue with the allowed tracks in order', async () => {
    const seed = await findTrack('Polar Drift');
    await call('POST', '/play', { pid, sid: LOCAL_MUSIC, mid: seed.mid, action: 'REPLACE_AND_PLAY' });
    assert.equal((await play(kid, 'REPLACE_AND_PLAY')).status, 200);
    assert.deepEqual(await titles(), await expected());
  });

  test('a kid song: Afterparty is refused, Polar Drift plays, and forged names do not help', async () => {
    const tracks = (await call('GET', `/browse?sid=${LOCAL_MUSIC}&cid=${cid}`)).body.items;
    const afterparty = tracks.find((item) => item.name === 'Afterparty');
    const refused = await kid('POST', '/play', { pid, sid: LOCAL_MUSIC, cid, mid: afterparty.mid, name: 'Afterparty', action: 'PLAY_NOW' });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error, 'Not available on this profile');
    const forged = await kid('POST', '/play', { pid, sid: LOCAL_MUSIC, cid, mid: afterparty.mid, name: 'Polar Drift', action: 'PLAY_NOW' });
    assert.equal(forged.status, 403);
    const drift = await findTrack('Polar Drift');
    const ok = await kid('POST', '/play', { pid, sid: LOCAL_MUSIC, mid: drift.mid, name: drift.name, artist: drift.artist, album: drift.album, action: 'PLAY_NOW' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.played, 'song');
  });

  test('songs found by a search are judged by what their source says, not by the request', async () => {
    const TIDAL = 10;
    const AMAZON = 13;
    const find = async (who, sid, q) => {
      const { status, body } = await who('GET', `/search/songs?sid=${sid}&q=${encodeURIComponent(q)}`);
      assert.equal(status, 200);
      return body;
    };
    for (const sid of [TIDAL, AMAZON]) {
      // "yuki" is the artist of Loud Colours: seven songs, of which a kid may have four.
      const settled = await until(async () => {
        const body = await find(kid, sid, 'yuki');
        return !body.reading && body.checking === 0 ? body : null;
      }, { timeout: 5000, message: 'the songs to be found and checked' });
      assert.ok(settled.items.every((item) => !BLOCKED.includes(item.name)));
      assert.ok(settled.hidden >= 2, `${settled.hidden} hidden`);
      assert.equal(settled.next, settled.items.length + settled.hidden, 'paging counts hidden songs');

      const all = (await find(call, sid, 'yuki')).items;
      const blocked = all.find((item) => item.name === 'Afterparty');
      const allowed = settled.items[0];
      await call('DELETE', `/players/${pid}/queue`);
      for (const lie of [{}, { name: allowed.name, artist: allowed.artist, album: allowed.album }, { cid: undefined, name: allowed.name }]) {
        const refused = await kid('POST', '/play', { pid, sid, cid: blocked.cid, mid: blocked.mid, name: 'Afterparty', action: 'PLAY_NOW', ...lie });
        assert.equal(refused.status, 403, JSON.stringify(lie));
      }
      // Naming another container: the song there is judged, or the source does not know that container.
      const elsewhere = await kid('POST', '/play', { pid, sid, cid: 'library/tracks/', mid: blocked.mid, action: 'PLAY_NOW' });
      assert.equal(elsewhere.status, sid === AMAZON ? 403 : 400);
      assert.deepEqual(await titles(), []);
      const played = await kid('POST', '/play', { pid, sid, cid: allowed.cid, mid: allowed.mid, action: 'PLAY_NOW' });
      assert.deepEqual([played.status, played.body.played], [200, 'song']);
      assert.deepEqual(await titles(), [allowed.name]);
    }
  });

  test('a song the server has never found is refused, whatever it is called', async () => {
    const refused = await kid('POST', '/play', { pid, sid: LOCAL_MUSIC, mid: 'never-seen', name: 'Polar Drift', artist: 'A', action: 'PLAY_NOW' });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error, 'Search again to play this');
  });

  test('play-url is refused for a kid and unchanged for an adult', async () => {
    const refused = await kid('POST', '/play-url', { pid, url: 'http://127.0.0.1:9/x.mp3' });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error, 'Not available on this profile');
    assert.equal((await call('POST', '/play-url', { pid, url: 'http://127.0.0.1:9/x.mp3' })).status, 200);
  });

  test('a kid cannot jump to a blocked queue entry but can jump to an allowed one', async () => {
    assert.equal((await play(call, 'REPLACE_AND_PLAY')).status, 200);
    const queue = (await call('GET', `/players/${pid}/queue`)).body.items;
    const afterparty = queue.find((item) => item.song === 'Afterparty');
    const loud = queue.find((item) => !BLOCKED.includes(item.song));
    const refused = await kid('POST', `/players/${pid}/queue/play`, { qid: afterparty.qid });
    assert.equal(refused.status, 403);
    assert.equal((await kid('POST', `/players/${pid}/queue/play`, { qid: 9999 })).status, 403);
    assert.equal((await kid('POST', `/players/${pid}/queue/play`, { qid: loud.qid })).status, 200);
    assert.equal((await call('POST', `/players/${pid}/queue/play`, { qid: afterparty.qid })).status, 200);
  });

  test('a kid can play only approved stations', async () => {
    const stations = (await call('GET', `/browse?sid=${TUNEIN}&cid=${encodeURIComponent('')}`)).body;
    const found = [];
    const walk = async (target, depth) => {
      const result = (await call('GET', `/browse?sid=${TUNEIN}${target ? `&cid=${encodeURIComponent(target)}` : ''}`)).body;
      for (const item of result.items) {
        if (item.type === 'station') found.push(item);
        else if (item.container && depth < 2) await walk(item.cid, depth + 1);
      }
    };
    await walk(undefined, 0);
    assert.ok(stations && found.length > 0);
    const station = found[0];
    const payload = { pid, sid: station.sid, cid: station.cid, mid: station.mid, name: station.name, isStation: true };
    assert.equal((await kid('POST', '/play', payload)).status, 403);
    assert.equal((await call('POST', '/kid-approvals', { item: station })).status, 200);
    const ok = await kid('POST', '/play', payload);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.played, 'station');
  });

  test('an adult play is unchanged', async () => {
    await call('DELETE', `/players/${pid}/queue`);
    const result = await play(call, 'PLAY_NOW');
    assert.equal(result.status, 200);
    assert.equal(result.body.queued, true);
    assert.equal((await titles()).length, 7);
  });
});

describe('playForKid (unit)', () => {
  const song = (name, extra = {}) => ({ type: 'song', name, artist: 'A', album: 'B', mid: name, sid: 1, container: false, ...extra });
  const fakeContent = (statuses, { check = async () => {} } = {}) => ({
    kidStatus: (item) => statuses[item.name] ?? statuses[item.type] ?? 'allowed',
    check,
  });
  const fakeClient = (tree, queueItems = [{ qid: 1 }]) => {
    const added = [];
    return {
      added,
      played: [],
      browse: async ({ cid, start = 0, count = 100 }) => {
        const all = tree[cid] ?? [];
        return { items: all.slice(start, start + count), total: all.length, returned: Math.min(count, Math.max(0, all.length - start)) };
      },
      getQueue: async () => ({ items: queueItems, total: queueItems.length }),
      addToQueue: async (params) => { added.push(params); return { queued: true }; },
      playInput: async (params) => { added.push({ input: params.input }); },
    };
  };

  test('resolveContainerSongs recurses into child containers and caps at 500', async () => {
    const many = Array.from({ length: 600 }, (_, i) => song(`s${i}`));
    const client = fakeClient({ top: [song('one'), { name: 'sub', cid: 'sub', container: true, type: 'album', sid: 1 }, song('two')], sub: [song('inner')], big: many });
    const songs = await resolveContainerSongs(client, { sid: 1, cid: 'top' });
    assert.deepEqual(songs.map((item) => [item.name, item.cid]), [['one', 'top'], ['inner', 'sub'], ['two', 'top']]);
    assert.equal((await resolveContainerSongs(client, { sid: 1, cid: 'big' })).length, 500);
  });

  test('a single song past the 500-song cap is still found and played', async () => {
    const many = Array.from({ length: 600 }, (_, i) => song(`s${i}`));
    const client = fakeClient({ big: many });
    const result = await playForKid({ client, content: fakeContent({}), body: { pid: 1, sid: 1, cid: 'big', mid: 's550', action: 'PLAY_NOW' } });
    assert.deepEqual(result, { ok: true, played: 'song' });
    assert.deepEqual(client.added.map((entry) => entry.mid), ['s550']);
  });

  test('a song found by a search is played without reading its container again', async () => {
    const client = { ...fakeClient({}), browse: async () => assert.fail('must not browse') };
    const known = ({ sid, cid, mid }) => ({ ...song('Real Name'), sid, mid, cid });
    const body = { pid: 1, sid: 10, cid: 'SEARCHED-x', mid: 'm1', name: 'Sweet Lullaby', action: 'PLAY_NOW' };
    await playForKid({ client, content: fakeContent({}), known, body });
    assert.deepEqual(client.added.map(({ cid, mid }) => [cid, mid]), [['SEARCHED-x', 'm1']]);
    await assert.rejects(
      playForKid({ client, content: fakeContent({ 'Real Name': 'blocked' }), known, body }),
      (error) => error.statusCode === 403,
    );
  });

  test('an allowed song says nothing about a blocked one with the same media id in another container', async () => {
    const client = fakeClient({ loud: [song('Blocked', { mid: '1' })] });
    const found = { ...song('Allowed', { mid: '1' }), cid: 'quiet' };
    const known = ({ cid, mid }) => (cid === found.cid && mid === found.mid ? found : undefined);
    const content = fakeContent({ Blocked: 'blocked' });
    const play = (cid) => playForKid({ client, content, known, body: { pid: 1, sid: 1, cid, mid: '1', action: 'PLAY_NOW' } });
    await assert.rejects(play('loud'), (error) => error.statusCode === 403);
    assert.deepEqual(client.added, []);
    await play('quiet');
    assert.deepEqual(client.added.map(({ cid }) => cid), ['quiet']);
  });

  test('the song that was checked is the one that is queued, also from a folder inside the container', async () => {
    const inner = { name: 'inner', cid: 'inner', container: true, type: 'album', sid: 1 };
    const client = fakeClient({ top: [inner, song('Blocked', { mid: '1' })], inner: [song('Allowed', { mid: '1' })] });
    const body = { pid: 1, sid: 1, cid: 'top', mid: '1', action: 'PLAY_NOW' };
    await playForKid({ client, content: fakeContent({ Blocked: 'blocked' }), body });
    assert.deepEqual(client.added.map(({ cid, mid }) => [cid, mid]), [['inner', '1']]);
  });

  test('a source that returns short pages is walked to its total, and a song on page 3 is found', async () => {
    const all = Array.from({ length: 120 }, (_, i) => song(`s${i}`));
    const starts = [];
    // Pages are capped at 50 whatever count asks for, but total says 120.
    const short = {
      ...fakeClient({}),
      browse: async ({ start = 0 }) => { starts.push(start); return { items: all.slice(start, start + 50), total: all.length }; },
    };
    const songs = await resolveContainerSongs(short, { sid: 1, cid: 'c' });
    assert.equal(songs.length, 120);
    assert.deepEqual(songs.map((item) => item.name), all.map((item) => item.name));
    assert.deepEqual(starts, [0, 50, 100]);

    const result = await playForKid({ client: short, content: fakeContent({}), body: { pid: 1, sid: 1, cid: 'c', mid: 's110', action: 'PLAY_NOW' } });
    assert.deepEqual(result, { ok: true, played: 'song' });
    assert.deepEqual(short.added.map((entry) => entry.mid), ['s110']);
  });

  test('a self-referencing container and a deep song-less tree both end after a bounded number of browses', async () => {
    let calls = 0;
    const loop = { items: [{ name: 'self', cid: 'loop', container: true, type: 'album', sid: 1 }, song('s')] };
    const client = { browse: async () => { calls += 1; return loop; } };
    assert.deepEqual((await resolveContainerSongs(client, { sid: 1, cid: 'loop' })).map((item) => item.name), ['s']);
    assert.equal(calls, 1);

    calls = 0;
    const deep = { browse: async ({ cid }) => { calls += 1; return { items: [{ name: 'n', cid: `${cid}x`, container: true, type: 'album', sid: 1 }] }; } };
    assert.deepEqual(await resolveContainerSongs(deep, { sid: 1, cid: 'r' }), []);
    assert.ok(calls <= 4, `depth-limited (${calls})`);

    calls = 0;
    const wide = { browse: async ({ cid }) => { calls += 1; return { items: Array.from({ length: 20 }, (_, i) => ({ name: `c${i}`, cid: `${cid}.${i}`, container: true, type: 'album', sid: 1 })) }; } };
    await resolveContainerSongs(wide, { sid: 1, cid: 'w' });
    assert.ok(calls <= 50, `budgeted (${calls})`);
  });

  test('a blocked (explicit-labelled) container is refused without being expanded', async () => {
    let browsed = false;
    const client = { ...fakeClient({}), browse: async () => { browsed = true; return { items: [] }; } };
    const content = fakeContent({ album: 'blocked' });
    await assert.rejects(
      playForKid({ client, content, body: { pid: 1, sid: 1, cid: 'x', name: 'Bad [Explicit]', action: 'PLAY_NOW' } }),
      (error) => error.statusCode === 403 && error.message === 'Not available on this profile',
    );
    assert.equal(browsed, false);
  });

  test('zero allowed songs is a 403 carrying queued 0 and the total', async () => {
    const client = fakeClient({ c: [song('x'), song('y')] });
    const content = fakeContent({ x: 'blocked', y: 'blocked' });
    await assert.rejects(
      playForKid({ client, content, body: { pid: 1, sid: 1, cid: 'c', action: 'PLAY_NOW' } }),
      (error) => error.statusCode === 403 && error.message === 'Nothing here is available on this profile yet'
        && error.details.queued === 0 && error.details.total === 2,
    );
    assert.equal(client.added.length, 0);
  });

  test('a lookup that never settles is cut off after the wait and counts as not allowed', async () => {
    const client = fakeClient({ c: [song('slow'), song('fine')] });
    const content = fakeContent({ slow: 'checking' }, { check: () => new Promise(() => {}) });
    const started = Date.now();
    const result = await playForKid({ client, content, waitMs: 50, body: { pid: 1, sid: 1, cid: 'c', action: 'ADD_TO_END' } });
    assert.ok(Date.now() - started < 2000);
    assert.deepEqual(result, { ok: true, queued: 1, total: 2 });
    assert.deepEqual(client.added.map((entry) => entry.mid), ['fine']);
  });

  test('the four actions issue the documented call order', async () => {
    const run = async (action) => {
      const client = fakeClient({ c: [song('a'), song('b'), song('c')] });
      await playForKid({ client, content: fakeContent({}), body: { pid: 1, sid: 1, cid: 'c', action } });
      return client.added.map((entry) => `${entry.mid}:${entry.aid}`);
    };
    assert.deepEqual(await run('PLAY_NOW'), ['a:1', 'c:2', 'b:2']);
    assert.deepEqual(await run('PLAY_NEXT'), ['c:2', 'b:2', 'a:2']);
    const empty = fakeClient({ c: [song('a'), song('b'), song('c')] }, []);
    await playForKid({ client: empty, content: fakeContent({}), body: { pid: 1, sid: 1, cid: 'c', action: 'PLAY_NEXT' } });
    assert.deepEqual(empty.added.map((entry) => `${entry.mid}:${entry.aid}`), ['a:3', 'b:3', 'c:3']);
    assert.deepEqual(await run('ADD_TO_END'), ['a:3', 'b:3', 'c:3']);
    assert.deepEqual(await run('REPLACE_AND_PLAY'), ['a:4', 'b:3', 'c:3']);
  });

  test('an input plays as before', async () => {
    const client = fakeClient({});
    const result = await playForKid({ client, content: fakeContent({}), body: { pid: 1, input: 'inputs/aux_in_1' } });
    assert.deepEqual(result, { ok: true, played: 'input' });
  });
});

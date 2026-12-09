/** Kid profiles: the profile and approval APIs, run against the real server. */

import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { Profiles } from '../server/profiles/profiles.js';
import { JsonFile } from '../server/store/json-file.js';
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

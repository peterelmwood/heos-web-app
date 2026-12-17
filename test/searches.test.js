/** Saved searches: the store, its routes, and the name a new one is given. */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { defaultSearchName } from '../public/js/song-search.js';
import { Searches } from '../server/searches/searches.js';
import { JsonFile } from '../server/store/json-file.js';
import { withServer } from './helpers.js';

const status = (code) => (err) => err.statusCode === code && Boolean(err.message);
const names = (searches) => searches.map(({ name }) => name);

async function withFolder(body) {
  const dir = await mkdtemp(path.join(tmpdir(), 'heos-searches-'));
  try {
    await body(dir, path.join(dir, 'saved-searches.json'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const open = async (file) => {
  const store = new Searches(new JsonFile(file, () => ({ searches: [] })));
  await store.load();
  return store;
};

describe('saved searches store', () => {
  const withStore = (body) => withFolder(async (dir, file) => body(await open(file), file));
  const night = { name: 'Night', query: 'night', sources: null };

  test('a search is saved trimmed, listed by name, and still there after a restart', async () => {
    await withStore(async (store, file) => {
      const sources = [{ sid: -5, name: ' NAS ', extra: 1 }, { sid: 13, name: 'Amazon Music' }];
      const saved = await store.create('a', { name: '  Night ', query: ' night drive ', sources });
      assert.deepEqual(saved, { id: saved.id, name: 'Night', query: 'night drive', sources: [{ sid: -5, name: 'NAS' }, { sid: 13, name: 'Amazon Music' }] });
      await store.create('a', { name: 'abba', query: 'abba', sources: null });
      for (const each of [store, await open(file)]) {
        assert.deepEqual(names(each.list('a')), ['abba', 'Night']);
        assert.deepEqual(each.list('a')[1], saved);
      }
    });
  });

  test('values that are not valid are refused', async () => {
    await withStore(async (store) => {
      const bad = [
        {}, { name: ' ' }, { name: 'x'.repeat(129) }, { name: 'a\nb' }, { name: 5 }, { query: '' }, { query: 'x'.repeat(129) }, { query: 'a\r\nb' },
        { sources: undefined }, { sources: [] }, { sources: [{ sid: 'x', name: 'A' }] }, { sources: [{ sid: 1, name: 'A' }, { sid: 1, name: 'B' }] },
      ];
      await assert.rejects(store.create(null), status(400));
      for (const change of bad.slice(1)) await assert.rejects(store.create(null, { ...night, ...change }), status(400), JSON.stringify(change));
      const { id } = await store.create(null, { name: 'x'.repeat(128), query: '🎵'.repeat(128), sources: null });
      for (const name of [undefined, '', 'x'.repeat(129), 'a\tb']) await assert.rejects(store.rename(null, id, name), status(400));
      assert.equal(store.list(null).length, 1);
    });
  });

  test('a name can be used once for each owner, in any letter case', async () => {
    await withStore(async (store) => {
      const results = await Promise.allSettled([store.create('a', night), store.create('a', { ...night, name: 'NIGHT' })]);
      assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected']);
      assert.equal(results[1].reason.statusCode, 400);
      await store.create('b', night);
      await store.create(null, night);

      const other = await store.create('a', { ...night, name: 'Other' });
      await assert.rejects(store.rename('a', other.id, 'night'), status(400));
      assert.equal((await store.rename('a', other.id, ' OTHER ')).name, 'OTHER', 'its own name is not taken');
    });
  });

  test("nobody can reach another owner's searches", async () => {
    await withStore(async (store) => {
      const mine = await store.create('a', night);
      for (const owner of ['b', null]) {
        assert.deepEqual(store.list(owner), []);
        await assert.rejects(store.rename(owner, mine.id, 'Mine now'), status(404));
        await assert.rejects(store.remove(owner, mine.id), status(404));
      }
      await assert.rejects(store.remove('a', 'nonsense'), status(404));
      await store.remove('a', mine.id);
      assert.deepEqual(store.list('a'), []);
    });
  });

  test('an owner can keep 100, and losing a profile loses only its own', async () => {
    await withStore(async (store) => {
      for (let i = 0; i < 100; i += 1) await store.create('a', { ...night, name: `Search ${i}` });
      await assert.rejects(store.create('a', night), status(400));
      await store.create('b', night);
      await store.removeOwner('a');
      await store.removeOwner('a');
      assert.deepEqual([store.list('a').length, store.list('b').length], [0, 1]);
    });
  });

  test('a missing or damaged file, and entries of the wrong shape, do no harm', async () => {
    const good = { id: '1', profileId: 'a', ...night };
    const wrong = [
      null, 'x', {}, { ...good, id: 5 }, { ...good, profileId: undefined }, { ...good, name: '' }, { ...good, query: 'a\nb' }, { ...good, sources: 'all' }, { ...good, sources: undefined },
    ];
    await withFolder(async (dir, file) => {
      assert.deepEqual((await open(file)).list('a'), []);
      for (const text of ['{ not json', '[]', '{"searches": 5}']) {
        await writeFile(file, text);
        const store = await open(file);
        assert.deepEqual(store.list('a'), [], text);
        await store.create('a', night);
        assert.equal(store.list('a').length, 1, text);
      }
      await writeFile(file, JSON.stringify({ searches: [...wrong, good] }));
      const store = await open(file);
      assert.deepEqual(names(store.list('a')), ['Night']);
      await store.rename('a', '1', 'Evening');
      await store.removeOwner('b');
      assert.deepEqual(names(store.list('a')), ['Evening']);
    });
  });
});

test('the name offered for a search is its query, with a number if that is taken', () => {
  const taken = (...used) => used.map((name) => ({ name }));
  assert.equal(defaultSearchName('night', []), 'night');
  assert.equal(defaultSearchName('night', taken('Night')), 'night (2)');
  assert.equal(defaultSearchName('night', taken('night', 'night (2)', 'night (3)')), 'night (4)');
  const long = '🎵'.repeat(128);
  assert.equal(defaultSearchName(long, taken(long)), `${'🎵'.repeat(124)} (2)`);
});

describe('saved searches API', () => {
  const api = (baseUrl, profileId) => async (method, url, body) => {
    const response = await fetch(`${baseUrl}/api${url}`, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(profileId ? { 'x-heos-profile': profileId } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  };
  const night = { name: 'Night', query: 'night', sources: [{ sid: 13, name: 'Amazon Music' }] };

  test('saved searches belong to a profile, survive a restart, and go with the profile', async () => {
    await withFolder(async (dir, file) => {
      const server = { port: 3446, env: { HEOS_DATA_DIR: dir } };
      let kidId;
      let id;
      await withServer(server, async ({ baseUrl }) => {
        const nobody = api(baseUrl);
        kidId = (await nobody('POST', '/profiles', { name: 'Saver', kind: 'kid' })).body.profile.id;
        const kid = api(baseUrl, kidId);
        const created = await kid('POST', '/searches', { ...night, id: 'mine', profileId: null });
        assert.equal(created.status, 201);
        ({ id } = created.body.search);
        assert.deepEqual(created.body, { search: { id, ...night } });
        assert.notEqual(id, 'mine');
        assert.deepEqual((await nobody('GET', '/searches')).body, { searches: [] });

        for (const [method, url, body] of [['PATCH', `/searches/${id}`, { name: 'Taken' }], ['DELETE', `/searches/${id}`], ['DELETE', '/searches/unknown']]) {
          const refused = await nobody(method, url, body);
          assert.deepEqual([refused.status, refused.body.error], [404, 'No such saved search']);
        }
        for (const name of ['', ' ', 'x'.repeat(129), 'a\nb']) {
          assert.equal((await kid('PATCH', `/searches/${id}`, { name })).status, 400);
          assert.equal((await kid('POST', '/searches', { ...night, name })).status, 400);
        }
        assert.equal((await kid('POST', '/searches', night)).status, 400, 'the name is taken');
        assert.deepEqual((await kid('PATCH', `/searches/${id}`, { name: ' Evening ', query: 'other' })).body, { search: { ...night, id, name: 'Evening' } });
      });

      await withServer(server, async ({ baseUrl }) => {
        const nobody = api(baseUrl);
        const kid = api(baseUrl, kidId);
        assert.deepEqual((await kid('GET', '/searches')).body, { searches: [{ ...night, id, name: 'Evening' }] });

        for (let i = 0; i < 99; i += 1) assert.equal((await kid('POST', '/searches', { ...night, name: `S${i}` })).status, 201);
        const full = await kid('POST', '/searches', night);
        assert.equal(full.status, 400);
        assert.match(full.body.error, /at most 100/);
        assert.equal((await kid('DELETE', `/searches/${id}`)).status, 200);

        await nobody('POST', '/searches', night);
        assert.equal((await nobody('DELETE', `/profiles/${kidId}`)).status, 200);
        const left = JSON.parse(await readFile(file, 'utf8')).searches;
        assert.deepEqual(left.map(({ profileId }) => profileId), [null]);
      });
    });
  });

  test('a profile whose searches were already deleted can still be deleted', async () => {
    await withFolder(async (dir) => {
      const server = { port: 3446, env: { HEOS_DATA_DIR: dir } };
      await writeFile(path.join(dir, 'profiles.json'), JSON.stringify({ profiles: [{ id: 'p1', name: 'Half', kind: 'adult' }] }));
      await withServer(server, async ({ baseUrl }) => {
        assert.equal((await api(baseUrl)('DELETE', '/profiles/p1')).status, 200);
        assert.deepEqual((await api(baseUrl)('GET', '/profiles')).body, { profiles: [] });
      });
    });
  });
});

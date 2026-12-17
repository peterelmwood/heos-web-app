/** Addresses, history entries, and what is saved about a Music level. No browser needed. */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createLevelCache, newLevelId, restoreLevel, saveLevel, searchLevel } from '../public/js/levels.js';
import { createRouter, formatRoute, parseRoute } from '../public/js/router.js';

describe('addresses', () => {
  test('every screen has an address that reads back as the same screen', () => {
    const pairs = [
      ['/rooms', { tab: 'rooms' }],
      ['/music', { tab: 'music' }],
      ['/music/1024', { tab: 'music', sid: 1024 }],
      ['/music/-400641054', { tab: 'music', sid: -400641054 }],
      ['/music/1024?cid=albums', { tab: 'music', sid: 1024, cid: 'albums' }],
      ['/music/search', { tab: 'music', search: true }],
      ['/music/search?saved=0b7c', { tab: 'music', search: true, saved: '0b7c' }],
      ['/now', { tab: 'now' }],
      ['/announce', { tab: 'announce' }],
    ];
    for (const [address, route] of pairs) {
      assert.deepEqual(parseRoute(address), route, address);
      assert.equal(formatRoute(route), address);
    }
  });

  test('container ids survive whatever characters they contain', () => {
    for (const cid of ['a/b', 'a?b=c&d', '100%', '%2F', 'a+b c', 'Beyoncé 東京', '#1', ' padded ', 'a=b', '0']) {
      const route = { tab: 'music', sid: 5, cid };
      assert.deepEqual(parseRoute(formatRoute(route)), route, cid);
    }
  });

  test('harmless variations are accepted', () => {
    assert.deepEqual(parseRoute('/'), { tab: 'music' });
    assert.deepEqual(parseRoute(''), { tab: 'music' });
    assert.deepEqual(parseRoute('/rooms/'), { tab: 'rooms' });
    assert.deepEqual(parseRoute('/music/1024/?cid=x'), { tab: 'music', sid: 1024, cid: 'x' });
    assert.deepEqual(parseRoute('/music/1024?cid='), { tab: 'music', sid: 1024 });
    assert.deepEqual(parseRoute('/music/1024?utm=1&cid=x#top'), { tab: 'music', sid: 1024, cid: 'x' });
    assert.deepEqual(parseRoute('/music?cid=x'), { tab: 'music' });
    assert.deepEqual(parseRoute('/music/search/?saved='), { tab: 'music', search: true });
  });

  test('anything else is unknown', () => {
    for (const address of ['/nonsense', '/index.html', '/Rooms', '/rooms/1', '/music/abc', '/music/1.5', '/music/1/2', '/music/--1', '/music/search/x', '/music/Search', '//', '//rooms', `/music/${'9'.repeat(30)}`]) {
      assert.equal(parseRoute(address), null, address);
    }
  });
});

/** Run something later, and let `settled` know that it is still to come. */
const pending = new Set();
const later = (action, ms = 0) => {
  const timer = setTimeout(() => {
    pending.delete(timer);
    action();
  }, ms);
  pending.add(timer);
  return timer;
};
const cancel = (timer) => {
  clearTimeout(timer);
  pending.delete(timer);
};

const settled = async () => {
  do await new Promise((resolve) => setTimeout(resolve));
  while (pending.size);
};

/** Just enough of a browser window: a history list whose traversals arrive later, as popstate events. */
function fakeWindow(address = '/', state = null) {
  const entries = [{ address, state }];
  let at = 0;
  let listener = null;
  const location = {
    get pathname() {
      return entries[at].address.split(/[?#]/)[0];
    },
    get search() {
      return /\?[^#]*/.exec(entries[at].address)?.[0] ?? '';
    },
  };
  const history = {
    get state() {
      return entries[at].state;
    },
    pushState(next, _title, to) {
      entries.splice(at + 1);
      entries.push({ address: to, state: structuredClone(next) });
      at += 1;
    },
    replaceState(next, _title, to) {
      entries[at] = { address: to, state: structuredClone(next) };
    },
    go(delta) {
      later(() => {
        if (!entries[at + delta]) return;
        at += delta;
        listener?.({ state: entries[at].state });
      });
    },
    back() {
      history.go(-1);
    },
  };
  return {
    history,
    location,
    setTimeout: later,
    clearTimeout: cancel,
    addEventListener: (type, handler) => {
      assert.equal(type, 'popstate');
      listener = handler;
    },
    /** What the user's address bar edit of the # part does: a new entry with no state. */
    visitForeign(to) {
      entries.splice(at + 1);
      entries.push({ address: to, state: null });
      at += 1;
      listener({ state: null });
    },
    addresses: () => entries.map((entry) => entry.address),
    at: () => at,
  };
}

const ADULT = { viewer: ':adult', path: [] };

/** A started router that records what it was asked to show. */
function started(window, intercept) {
  const shown = [];
  const router = createRouter({ window, show: (route, entry) => shown.push([formatRoute(route), entry.index]), intercept });
  const first = router.start(':adult');
  return { router, shown, first };
}

/** Rooms, Now Playing and Announce on top of the first entry. */
function threeDeep(intercept) {
  const window = fakeWindow('/music');
  const setup = started(window, intercept);
  for (const tab of ['rooms', 'now', 'announce']) setup.router.push({ tab }, ADULT);
  return { window, ...setup };
}

describe('router', () => {
  test('a fresh visit starts at entry 0 and tidies the address without adding an entry', () => {
    for (const [address, tidy] of [['/', '/music'], ['/nonsense', '/music'], ['/rooms/', '/rooms'], ['/now', '/now']]) {
      const window = fakeWindow(address);
      const { first, router } = started(window);
      assert.equal(first.restored, false);
      assert.deepEqual(window.addresses(), [tidy]);
      assert.deepEqual(window.history.state, { app: 'heos', index: 0, viewer: ':adult', path: [], parentIsPrevious: false });
      assert.equal(router.current.index, 0);
    }
  });

  test('a reload picks up the saved entry', () => {
    const path = [{ id: 'x', sid: 1024, title: 'Local Music' }];
    const state = { app: 'heos', index: 4, viewer: 'p1:kid', path, parentIsPrevious: true };
    const window = fakeWindow('/music/1024', state);
    const { first, router } = started(window);
    assert.equal(first.restored, true);
    assert.deepEqual(first.route, { tab: 'music', sid: 1024 });
    assert.deepEqual(first.entry.path, path);
    assert.equal(first.entry.viewer, 'p1:kid');
    assert.equal(router.current.index, 4);
    assert.equal(router.current.parentIsPrevious, true);
    assert.deepEqual(window.history.state, state);
  });

  test('state the app did not write is ignored', () => {
    for (const state of ['text', 7, {}, { app: 'other', index: 3 }, { app: 'heos', index: 'x', viewer: '', path: [] }, { app: 'heos', index: 1, viewer: ':adult' }]) {
      const { first } = started(fakeWindow('/rooms', state));
      assert.equal(first.restored, false, JSON.stringify(state));
      assert.equal(first.entry.index, 0);
    }
  });

  test('back and forward show the entry the browser moved to', async () => {
    const { window, router, shown } = threeDeep();
    assert.deepEqual(window.addresses(), ['/music', '/rooms', '/now', '/announce']);
    assert.deepEqual(shown, [], 'pushing must not show anything');
    router.back();
    await settled();
    window.history.go(-2);
    await settled();
    window.history.go(1);
    await settled();
    assert.deepEqual(shown, [['/now', 2], ['/music', 0], ['/rooms', 1]]);
    router.push({ tab: 'announce' }, ADULT);
    assert.deepEqual(window.addresses(), ['/music', '/rooms', '/announce']);
    assert.equal(router.current.index, 2);
  });

  test('replace rewrites the current entry in place', () => {
    const window = fakeWindow('/music');
    const { router } = started(window);
    router.push({ tab: 'music', sid: 1 }, { ...ADULT, parentIsPrevious: true });
    assert.equal(router.current.parentIsPrevious, true);
    router.replace({ tab: 'music' }, { viewer: 'p1:kid', path: [] });
    assert.deepEqual(window.addresses(), ['/music', '/music']);
    assert.deepEqual(window.history.state, { app: 'heos', index: 1, viewer: 'p1:kid', path: [], parentIsPrevious: false });
  });

  test('an intercepted move returns to the same entry, whatever its size or direction', async () => {
    for (const delta of [-1, -2, 1, 2]) {
      let blocking = false;
      const { window, router, shown } = threeDeep(() => blocking);
      if (delta > 0) {
        window.history.go(-2);
        await settled();
      }
      const before = window.at();
      shown.length = 0;
      blocking = true;
      window.history.go(delta);
      await settled();
      assert.equal(window.at(), before, `delta ${delta}`);
      assert.equal(router.current.index, before);
      assert.deepEqual(shown, []);
      assert.equal(window.addresses().length, 4, 'no entry was lost');
    }
  });

  test('a screen opened while returning is added after the return', async () => {
    let blocking = true;
    const { window, router } = threeDeep(() => {
      const was = blocking;
      blocking = false;
      // Runs before the browser has gone back to the entry on screen.
      if (was) later(() => router.push({ tab: 'rooms' }, ADULT));
      return was;
    });
    // Hold the return long enough for the push to come first.
    const go = window.history.go;
    router.back();
    window.history.go = (delta) => later(() => go(delta), 5);
    await settled();
    assert.deepEqual(window.addresses(), ['/music', '/rooms', '/now', '/announce', '/rooms']);
    assert.equal(router.current.index, 4);
    assert.equal(window.at(), 4);
  });

  test('a second Back while returning navigates normally', async () => {
    let blocking = true;
    const { window, router, shown } = threeDeep(() => {
      const was = blocking;
      blocking = false;
      return was;
    });
    window.history.back();
    window.history.back();
    await settled();
    assert.deepEqual(shown, [['/now', 2]], 'the first press was undone and the second went back one');
    assert.equal(router.current.index, 2);
    assert.equal(window.at(), 2);
  });

  test('moves made in a burst are all undone while the screen must stay, and the next one works', async () => {
    for (const burst of [[-1, -1], [-1, -1, -1, -1], [1, 1], [-1, 1, -1]]) {
      const label = `moves ${burst}`;
      let blocking = false;
      const window = fakeWindow('/music');
      let opened = false;
      const { router, shown } = started(window, () => {
        if (blocking && !opened) {
          opened = true;
          later(() => router.push({ tab: 'announce' }, ADULT));
        }
        return blocking;
      });
      for (let i = 0; i < 8; i += 1) router.push({ tab: i % 2 ? 'now' : 'rooms' }, ADULT);
      // Entries on both sides, so that returning can overshoot.
      window.history.go(-3);
      await settled();
      shown.length = 0;

      blocking = true;
      for (const delta of burst) window.history.go(delta);
      const deadline = Date.now() + 5000;
      while (window.addresses().at(-1) !== '/announce' && Date.now() < deadline) await settled();
      assert.deepEqual(shown, [], label);
      assert.equal(window.at(), 6, `${label}: the waiting screen follows the one that stayed`);
      assert.equal(router.current.index, 6, label);
      assert.equal(window.addresses().length, 7, label);

      blocking = false;
      router.back();
      await settled();
      assert.deepEqual(shown.map(([, index]) => index), [5], label);
    }
  });

  test('back() works again if the browser dropped the last one, and a double call goes back once', async () => {
    const { window, router } = threeDeep();
    const { back } = window.history;
    window.history.back = () => {}; // dropped, because another screen was opened straight after
    router.back();
    window.history.back = back;
    router.push({ tab: 'music' }, ADULT);
    router.back();
    router.back();
    await settled();
    assert.equal(router.current.index, 3);
    assert.equal(window.at(), 3);
  });

  test('an entry the app did not write follows the current one', () => {
    const { window, router, shown } = threeDeep();
    window.visitForeign('/rooms#edited');
    assert.deepEqual(shown, [['/rooms', 4]]);
    assert.equal(router.current.index, 4);
    assert.equal(window.addresses().at(-1), '/rooms');
  });
});

describe('saved Music levels', () => {
  const album = {
    key: 'k', name: 'Loud Colours', type: 'album', artist: 'Someone', image: '/a.svg', sid: 1024, cid: 'album:1', mid: undefined,
    container: true, playable: true, approvalKey: 'secret', kidApproved: true, rating: 'explicit',
  };

  test('level ids are unique', () => {
    const ids = Array.from({ length: 1000 }, newLevelId);
    assert.equal(new Set(ids).size, 1000);
    assert.ok(ids.every((id) => typeof id === 'string' && id));
  });

  test('only what is needed to show the level again is saved, and never an approval', () => {
    const saved = saveLevel({
      id: 'a', kind: 'browse', sid: 1024, cid: 'album:1', title: 'Loud Colours', subtitle: 'Someone', container: album,
      items: [{ name: 'Afterparty' }], results: [], query: 'x', loaded: true, scrollTop: 40,
    });
    assert.deepEqual(saved, {
      id: 'a', sid: 1024, cid: 'album:1', title: 'Loud Colours', subtitle: 'Someone',
      container: { name: 'Loud Colours', type: 'album', artist: 'Someone', image: '/a.svg', sid: 1024, cid: 'album:1', container: true, playable: true },
    });
    assert.deepEqual(saveLevel({ id: 'b', sid: 1024, cid: undefined, title: 'Local Music' }), { id: 'b', sid: 1024, title: 'Local Music' });
  });

  test('a restored level still has to be loaded, and only a source can be searched', () => {
    const source = restoreLevel({ id: 'a', sid: 1024, title: 'Local Music' });
    assert.equal(source.loaded, false);
    assert.equal(source.loading, false);
    assert.equal(source.scrollTop, 0);
    assert.deepEqual(source.items, []);
    assert.equal(source.searchable, true);
    assert.equal(restoreLevel({ id: 'b', sid: 1024, cid: 'x', title: 'X' }).searchable, false);
    assert.equal(restoreLevel({ id: 'c', sid: 9, title: 'Server', container: album }).searchable, false);
    assert.deepEqual(saveLevel(source), { id: 'a', sid: 1024, title: 'Local Music' });
  });

  test('a media server can be searched although it is listed like a folder; an input device cannot', () => {
    const inside = (type) => restoreLevel({ id: 'a', sid: -5, title: 'X', container: { name: 'X', type, sid: -5, container: true } });
    assert.equal(inside('heos_server').searchable, true);
    assert.equal(inside('dlna_server').searchable, true);
    assert.equal(inside('heos_service').searchable, false);
    assert.equal(restoreLevel({ id: 'a', sid: -5, cid: 'x', title: 'X', container: { type: 'heos_server' } }).searchable, false);
  });

  test("a search level is saved without its query, its results or a saved search's name", () => {
    const level = { ...searchLevel('0b7c'), title: 'Songs for Anna', screen: { query: 'night' }, loaded: true, scrollTop: 40 };
    const saved = saveLevel(level);
    assert.deepEqual(saved, { id: level.id, kind: 'search', savedId: '0b7c', title: 'Search songs' });
    assert.deepEqual(restoreLevel(saved), { ...saved, loading: false, loaded: false, scrollTop: 0 });
    const plain = searchLevel();
    assert.deepEqual(saveLevel(plain), { id: plain.id, kind: 'search', title: 'Search songs' });
  });

  test('a level that is forgotten is reported, so that its search can stop', () => {
    const forgotten = [];
    const cache = createLevelCache(1, ({ id }) => forgotten.push(id));
    for (const id of ['a', 'b', 'c']) cache.touch({ id });
    cache.trim(new Set(['b']));
    assert.deepEqual(forgotten, ['a', 'c']);
    cache.clear();
    assert.deepEqual(forgotten, ['a', 'c', 'b']);
  });

  test('the cache drops the least recently shown levels, but never the ones in use', () => {
    const cache = createLevelCache(3);
    const levels = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id }));
    for (const level of levels) cache.touch(level);
    cache.touch(levels[0]);
    cache.trim(new Set(['b']));
    assert.equal(cache.get('b'), levels[1], 'in use');
    assert.equal(cache.get('a'), levels[0], 'shown most recently');
    assert.equal(cache.get('e'), levels[4]);
    assert.equal(cache.get('c'), undefined);
    assert.equal(cache.get('d'), undefined);
    cache.clear();
    assert.equal(cache.get('a'), undefined);
  });

  test('the cache keeps 50 levels unless told otherwise', () => {
    const cache = createLevelCache();
    for (let i = 0; i < 60; i += 1) cache.touch({ id: String(i) });
    cache.trim(new Set());
    assert.equal(cache.get('9'), undefined);
    assert.ok(cache.get('10'));
  });
});

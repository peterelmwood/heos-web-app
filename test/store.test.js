/** JsonFile: the small atomic JSON store behind profiles, approvals and caches. */

import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { JsonFile } from '../server/store/json-file.js';

/** Run `body` with a fresh temp directory, removed afterwards. */
async function withDir(body) {
  const dir = await mkdtemp(path.join(tmpdir(), 'heos-store-'));
  try {
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('load() returns defaults when the file is missing, and creates nothing until update()', async () => {
  await withDir(async (dir) => {
    const file = new JsonFile(path.join(dir, 'sub', 'x.json'), () => ({ items: [] }));
    assert.deepEqual(await file.load(), { items: [] });
    assert.deepEqual(file.value, { items: [] });
    assert.deepEqual(await readdir(dir), []);
  });
});

test('update() persists and a new JsonFile reads it back', async () => {
  await withDir(async (dir) => {
    const filePath = path.join(dir, 'x.json');
    const file = new JsonFile(filePath, () => ({}));
    await file.load();
    const result = await file.update((d) => {
      d.a = 1;
    });
    assert.deepEqual(result, { a: 1 });
    assert.deepEqual(file.value, { a: 1 });

    const again = new JsonFile(filePath, () => ({}));
    assert.deepEqual(await again.load(), { a: 1 });
    assert.deepEqual(await readdir(dir), ['x.json']);
  });
});

test('a corrupt file is set aside and defaults are used', async () => {
  await withDir(async (dir) => {
    const filePath = path.join(dir, 'x.json');
    await writeFile(filePath, '{not json');
    const file = new JsonFile(filePath, () => ({ ok: true }));
    assert.deepEqual(await file.load(), { ok: true });
    const names = await readdir(dir);
    assert.equal(names.filter((n) => /^x\.json\.corrupt-\d+$/.test(n)).length, 1);
    assert.ok(!names.includes('x.json'));
  });
});

test('concurrent updates are not lost', async () => {
  await withDir(async (dir) => {
    const filePath = path.join(dir, 'x.json');
    const file = new JsonFile(filePath, () => ({ items: [] }));
    await file.load();
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        file.update(async (d) => {
          await new Promise((resolve) => setTimeout(resolve, 5 - (i % 5)));
          d.items.push(i + 1);
        }),
      ),
    );
    const again = new JsonFile(filePath, () => ({ items: [] }));
    const { items } = await again.load();
    assert.equal(items.length, 20);
    assert.deepEqual(items, Array.from({ length: 20 }, (_, i) => i + 1));
  });
});

test('a failed write rejects update() and leaves value unchanged', async () => {
  await withDir(async (dir) => {
    const blocker = path.join(dir, 'blocker');
    await writeFile(blocker, 'not a directory');
    const file = new JsonFile(path.join(blocker, 'x.json'), () => ({ n: 0 }));
    await file.load();
    await assert.rejects(
      file.update((d) => {
        d.n = 1;
      }),
    );
    assert.deepEqual(file.value, { n: 0 });
    // The chain must survive a failure: a later update still runs (and fails the same way).
    await assert.rejects(file.update(() => {}));
  });
});

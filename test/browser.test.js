/**
 * Browser tests: drive the real UI against the real server in Chromium.
 *
 * Everything here covers behaviour that only exists once a DOM, a pointer and
 * a live WebSocket are involved — request coalescing during a drag, a view
 * rebuilding underneath the control the user is holding, events arriving from
 * the device. None of it is reachable from an in-process test, and each of
 * these assertions corresponds to a bug that shipped and had to be fixed.
 *
 * Skipped automatically when no Chromium is available; run
 * `npx playwright install chromium` to enable them.
 */

import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';

import { encodeWav } from '../server/announce/wav.js';
import { launchChromium, stubSpeech, until, withServer } from './helpers.js';

const PORT = 3421;
const BASE = `http://127.0.0.1:${PORT}`;

/** @type {import('playwright').Browser | null} */
let browser;
let server;
let stopServer;

before(async () => {
  // A synthetic microphone, and no permission prompt to click through: the
  // recording test needs real samples to flow, not a mocked recorder.
  browser = await launchChromium({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  if (!browser) return;
  // Keep one server up for the whole file; each test gets a fresh page.
  let release;
  const finished = new Promise((resolve) => {
    release = resolve;
  });
  server = withServer({ port: PORT }, () => finished);
  stopServer = release;
  await until(
    async () => {
      try {
        return (await fetch(`${BASE}/api/status`)).ok;
      } catch {
        return false;
      }
    },
    { message: 'the server to accept requests' },
  );
});

after(async () => {
  stopServer?.();
  await server?.catch(() => {});
  await browser?.close();
});

/**
 * Open the app in a fresh page, failing the test on any console error.
 * Returns the page plus a counter of volume requests for throttling checks.
 */
async function openApp({ viewport = { width: 430, height: 900 }, permissions = [], base = BASE } = {}) {
  const page = await browser.newPage({ viewport, permissions });
  const errors = [];
  const volumeRequests = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });
  page.on('request', (request) => {
    if (request.url().includes('/volume')) volumeRequests.push(request.url());
  });
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.locator('.tabbar').waitFor();
  return { page, errors, volumeRequests };
}

const getJson = async (url) => (await fetch(`${BASE}${url}`)).json();
const postJson = (url, body) =>
  fetch(`${BASE}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** The room as the device reports it, by name. */
const deviceRoom = async (name) => {
  const { players } = await getJson('/api/players');
  return players.find((player) => player.name === name);
};

/** Id of the most recent announcement the server knows about, if any. */
const lastAnnouncementId = async () => (await getJson('/api/announce')).current?.id ?? null;

/**
 * Wait for a *new* announcement to reach a terminal phase, and return it.
 *
 * The server keeps reporting the last announcement after it ends, and the
 * tests share one server — so without `previousId` this would happily return
 * the previous test's result before the new request had even arrived.
 */
const announcementFinished = (previousId) =>
  until(
    async () => {
      const { current } = await getJson('/api/announce');
      if (!current || current.id === previousId) return null;
      return ['done', 'failed', 'cancelled'].includes(current.phase) ? current : null;
    },
    { message: 'the announcement to finish', timeout: 20_000 },
  );

/** True if anything in the page pokes out past the right edge of the viewport. */
const overflowsSideways = (page) =>
  page.evaluate(
    () =>
      document.documentElement.scrollWidth > innerWidth ||
      [...document.querySelectorAll('#screen-announce *')].some((el) => el.getBoundingClientRect().right > innerWidth + 0.5),
  );

const deviceVolume = async (name) => {
  const { players } = await (await fetch(`${BASE}/api/players`)).json();
  return players.find((player) => player.name === name).volume;
};

/** Drag a range input from its left edge to its right edge in `steps` moves. */
async function dragToMax(page, slider, steps = 40) {
  // The view rebuilds on device events, so a handle resolved a moment ago can
  // be detached by the time it is measured — `boundingBox()` then returns null.
  // Retry until we get a box; once the drag starts the interaction guard keeps
  // the element in place.
  const box = await until(async () => slider.boundingBox(), { message: 'the slider to be laid out' });
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + 5, y);
  await page.mouse.down();
  for (let step = 1; step <= steps; step += 1) {
    await page.mouse.move(box.x + 5 + ((box.width - 10) * step) / steps, y);
    await page.waitForTimeout(8);
  }
  await page.mouse.up();
}

/**
 * Wait for a browse level to finish loading.
 *
 * A level renders its header and hero while the request is still in flight, so
 * anchoring on those alone reads the previous level's rows. Wait for the header
 * to show the expected title *and* for rows to exist.
 */
async function settle(page, expectedTitle) {
  await until(
    async () => (await page.locator('#screen-music .header__title').innerText()).startsWith(expectedTitle),
    { message: `the "${expectedTitle}" level to open` },
  );
  await page.locator('#screen-music .rows .row').first().waitFor();
}

/** Click a named source or container row and wait for the level it opens. */
async function openLevel(page, label) {
  await page.getByText(label, { exact: true }).click();
  await settle(page, label);
}

/** Click the nth container row, returning the label of the level it opened. */
async function openRow(page, index = 0) {
  const row = page.locator('#screen-music .rows .row').nth(index);
  const label = await row.locator('.row__title').innerText();
  await row.click();
  await settle(page, label);
  return label;
}

/** Play the first track in Local Music → Songs, from the Music tab. */
async function playFirstSong(page) {
  await page.locator('.tab[data-tab="music"]').click();
  await openLevel(page, 'Local Music');
  await openLevel(page, 'Songs');
  const first = page.locator('#screen-music .rows .row').first();
  const title = await first.locator('.row__title').innerText();
  await first.click();
  return title;
}

/** Open the app and record every request that is not a plain read. */
async function openForForms({ before } = {}) {
  const page = await browser.newPage({ viewport: { width: 430, height: 900 } });
  const sent = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET') sent.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });
  await before?.(page);
  await page.goto(BASE, { waitUntil: 'networkidle' });
  return { page, sent };
}

const sheetButton = (page, name) => page.locator('.sheet').getByRole('button', { name, exact: true });

async function openProfiles(page) {
  await page.locator('.tab[data-tab="music"]').click();
  await page.locator('button.profilechip').click();
  await sheetButton(page, 'Manage profiles').click();
}

async function openSystemItem(page, name) {
  await page.locator('.tab[data-tab="rooms"]').click();
  await page.getByRole('button', { name: 'System settings' }).click();
  await sheetButton(page, name).click();
}

/** Type each value and check whether every named button can be pressed. */
async function assertButtons(page, input, names, values, enabled) {
  for (const value of values) {
    await input.fill(value);
    for (const name of names) {
      assert.equal(await sheetButton(page, name).isEnabled(), enabled, `"${name}" with ${JSON.stringify(value)}`);
    }
  }
}

const sheetClosed = (page) => page.locator('.sheet').waitFor({ state: 'detached' });

describe('browser', { skip: process.env.HEOS_SKIP_BROWSER_TESTS === '1' }, () => {
  test('selects music the way the mobile app does', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, errors } = await openApp();
    try {
      // Sources the HEOS app shows, including an unavailable service.
      const sources = await page.locator('#screen-music .row__title').allInnerTexts();
      for (const expected of ['Local Music', 'Playlists', 'History', 'HEOS Favorites', 'AUX Input', 'TuneIn']) {
        assert.ok(sources.includes(expected), `expected source ${expected} in ${sources.join(', ')}`);
      }
      const spotifyRow = page.locator('#screen-music .row', { hasText: 'Spotify' });
      // `innerText` is the rendered text, so the badge arrives uppercased by CSS.
      assert.match(await spotifyRow.innerText(), /sign in required/i);
      assert.equal(await spotifyRow.isDisabled(), true, 'unavailable sources are not browsable');

      // Drill down: source → Artists → artist → album → tracks.
      await openLevel(page, 'Local Music');
      await openLevel(page, 'Artists');
      const artist = await openRow(page, 0);
      assert.equal(await page.locator('.hero__kind').innerText(), 'ARTIST');
      await openRow(page, 0);
      assert.equal(await page.locator('.hero__kind').innerText(), 'ALBUM');
      const trackCount = await page.locator('#screen-music .rows .row').count();
      assert.ok(trackCount > 1, `album should list its tracks, saw ${trackCount}`);

      // Back button unwinds the navigation stack.
      await page.locator('#screen-music .header button[aria-label="Back"]').click();
      await settle(page, artist);
      assert.equal(await page.locator('.hero__kind').innerText(), 'ARTIST');

      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  test('the row action sheet offers the four HEOS add-criteria', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, errors } = await openApp();
    try {
      await page.locator('.tab[data-tab="music"]').click();
      await openLevel(page, 'Local Music');
      await openLevel(page, 'Songs');
      await page.locator('#screen-music .rows .row').first().locator('button.iconbtn').click();
      await page.locator('.sheet').waitFor();

      const actions = await page.locator('.sheet__item').allInnerTexts();
      for (const expected of ['Play Now', 'Play Next', 'Add to End of Queue', 'Replace Queue and Play']) {
        assert.ok(actions.includes(expected), `expected action ${expected} in ${actions.join(', ')}`);
      }

      await page.getByRole('button', { name: 'Add to End of Queue' }).click();
      const queued = await until(
        async () => {
          const queue = await (await fetch(`${BASE}/api/players/100001/queue`)).json();
          return queue.items.length > 0 ? queue : null;
        },
        { message: 'the track to reach the queue' },
      );
      assert.equal(queued.items.length, 1);
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  test('playing a track updates the mini player and Now Playing', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, errors } = await openApp();
    try {
      const title = await playFirstSong(page);

      const mini = page.locator('.mini__title');
      await mini.waitFor();
      assert.equal(await mini.innerText(), title);

      await page.locator('.tab[data-tab="now"]').click();
      assert.equal(await page.locator('.np__title').innerText(), title);
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  test('progress ticks from device events, not a local timer', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, errors } = await openApp();
    try {
      await playFirstSong(page);
      await page.locator('.tab[data-tab="now"]').click();

      const elapsed = () => page.locator('.np__times span').first().innerText();
      const first = await elapsed();
      // Only `player_now_playing_progress` over the WebSocket moves this, so a
      // change proves broadcasts are reaching the browser.
      const advanced = await until(async () => (await elapsed()) !== first, {
        message: 'the progress readout to advance',
        timeout: 6000,
      });
      assert.ok(advanced);
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  test('dragging the Now Playing volume coalesces requests and lands where released', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, errors, volumeRequests } = await openApp();
    try {
      await playFirstSong(page);
      await page.locator('.tab[data-tab="now"]').click();
      const slider = page.locator('#screen-now .np__volume input[type=range]');
      await slider.waitFor();

      await dragToMax(page, slider, 40);

      // Regression: the optimistic update re-rendered the view mid-drag, which
      // tore out the slider and left it at 0 instead of 100.
      assert.equal(await slider.inputValue(), '100', 'slider should stay where the drag ended');
      assert.equal(
        await until(async () => ((await deviceVolume('Living Room')) === 100 ? 100 : null), {
          message: 'the device to reach the released value',
        }),
        100,
      );
      // Regression: one request per `input` event meant ~40 serialised commands.
      assert.ok(
        volumeRequests.length < 15,
        `a 40-step drag should coalesce, sent ${volumeRequests.length} requests`,
      );
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  test('dragging a Rooms volume behaves the same and updates its readout', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, errors, volumeRequests } = await openApp();
    try {
      await page.locator('.tab[data-tab="rooms"]').click();
      const slider = page.getByRole('slider', { name: 'Volume for Kitchen' });
      await slider.waitFor();

      await dragToMax(page, slider, 40);

      assert.equal(await slider.inputValue(), '100');
      assert.equal(
        await until(async () => ((await deviceVolume('Kitchen')) === 100 ? 100 : null), {
          message: 'the Kitchen volume to reach 100',
        }),
        100,
      );
      assert.ok(volumeRequests.length < 15, `sent ${volumeRequests.length} requests`);

      const card = page.locator('.roomcard').filter({ hasText: 'Kitchen' });
      assert.equal(await card.locator('.volume span').first().innerText(), '100');
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  test('keyboard volume adjustment registers every keypress', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, errors } = await openApp();
    try {
      await page.locator('.tab[data-tab="rooms"]').click();
      const slider = page.getByRole('slider', { name: 'Volume for Patio' });
      await slider.waitFor();
      const before = Number(await slider.inputValue());

      await slider.focus();
      for (let press = 0; press < 5; press += 1) await page.keyboard.press('ArrowLeft');

      // Regression: ending the interaction on keyup let the view rebuild
      // between presses, destroying the focused element, so only the first
      // ArrowLeft ever registered.
      const expected = before - 5;
      assert.equal(
        await until(async () => (Number(await slider.inputValue()) === expected ? expected : null), {
          message: `the slider to reach ${expected}`,
        }),
        expected,
      );
      assert.equal(
        await until(async () => ((await deviceVolume('Patio')) === expected ? expected : null), {
          message: 'the device to catch up with the keyboard',
        }),
        expected,
      );
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  test('the view resumes live updates once the interaction ends', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, errors } = await openApp();
    try {
      await page.locator('.tab[data-tab="rooms"]').click();
      const slider = page.getByRole('slider', { name: 'Volume for Study' });
      await dragToMax(page, slider, 10);

      // Suppressing rebuilds during a gesture must not leave the view frozen.
      const title = await playFirstSong(page);
      await page.locator('.tab[data-tab="rooms"]').click();
      const living = page.locator('.roomcard').filter({ hasText: 'Living Room' });
      const line = await until(
        async () => {
          const text = await living.locator('.roomcard__now').innerText();
          return text.includes(title) ? text : null;
        },
        { message: 'the Rooms card to show the new track' },
      );
      assert.match(line, new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  test('search returns matches and plays a station', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, errors } = await openApp();
    try {
      await page.locator('.tab[data-tab="music"]').click();
      await openLevel(page, 'TuneIn');
      await page.locator('#screen-music .searchbar input').waitFor();
      await page.locator('#screen-music .searchbar input').fill('jazz');

      const results = await until(
        async () => {
          const titles = await page.locator('#screen-music .rows .row__title').allInnerTexts();
          return titles.length === 1 && titles[0] === 'Jazz24' ? titles : null;
        },
        { message: 'the search results to narrow to Jazz24' },
      );
      assert.deepEqual(results, ['Jazz24']);

      await page.locator('#screen-music .rows .row').first().click();
      const nowPlaying = await until(
        async () => {
          const player = await (await fetch(`${BASE}/api/players/100001`)).json();
          return player.nowPlaying?.type === 'station' ? player.nowPlaying : null;
        },
        { message: 'the station to start playing' },
      );
      assert.equal(nowPlaying.station, 'Jazz24');
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  // ------------------------------------------------------- announcements

  test('announces typed text to the chosen rooms, then gives each room back', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, errors } = await openApp();
    try {
      const title = await playFirstSong(page);
      const living = await deviceRoom('Living Room');
      await postJson(`/api/players/${living.pid}/volume`, { level: 20 });

      await page.locator('.tab[data-tab="announce"]').click();
      const send = page.locator('.announce__send .btn--primary');
      const text = page.locator('.announce__text');
      await text.waitFor();

      // Starts on the room music is going to, and says what is still missing.
      await until(async () => (await page.locator('.announce__room[aria-checked="true"] .row__title').allInnerTexts()).length === 1, {
        message: 'a room to be preselected',
      });
      assert.deepEqual(await page.locator('.announce__room[aria-checked="true"] .row__title').allInnerTexts(), ['Living Room']);
      assert.equal(await send.isDisabled(), true);
      assert.match(await send.innerText(), /Type a message/);

      await text.fill('Dinner is ready');
      await page.getByRole('checkbox', { name: /Kitchen/ }).click();
      assert.match(await send.innerText(), /Announce to 2 rooms/);

      // Plain Enter must not send: it is a new line in a message the whole
      // house would hear.
      const previous = await lastAnnouncementId();
      await text.press('Enter');
      await page.waitForTimeout(300);
      assert.equal(await lastAnnouncementId(), previous, 'Enter alone must not announce');
      await text.fill('Dinner is ready');

      await send.click();
      await page.locator('.statuscard[data-phase="playing"]').waitFor();
      assert.equal(await send.isDisabled(), true, 'no second announcement while one plays');

      const result = await announcementFinished(previous);
      assert.equal(result.phase, 'done');
      assert.deepEqual(result.targets.map((target) => [target.name, target.status]), [
        ['Living Room', 'done'],
        ['Kitchen', 'done'],
      ]);

      // The device, not the UI, is the judge of whether the rooms came back.
      const after = await until(
        async () => {
          const room = await deviceRoom('Living Room');
          return room.state === 'play' && room.nowPlaying.song === title ? room : null;
        },
        { message: 'the music to resume' },
      );
      assert.equal(after.volume, 20);
      assert.equal((await deviceRoom('Kitchen')).state, 'stop');

      // Regression guard: every device event used to rebuild views wholesale.
      // This one holds a text field, and must not lose it to a re-render.
      assert.equal(await text.inputValue(), 'Dinner is ready');
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  test('Stop cuts an announcement short, and a long one never widens the page', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, errors } = await openApp({ viewport: { width: 360, height: 640 } });
    try {
      await page.locator('.tab[data-tab="announce"]').click();
      await page.locator('.announce__text').fill(`Attention please. ${'Everyone come to the table now. '.repeat(8)}`);
      await page.getByRole('checkbox', { name: /Patio/ }).click();
      const previous = await lastAnnouncementId();
      await page.locator('.announce__send .btn--primary').click();
      await page.locator('.statuscard[data-phase="playing"]').waitFor();

      // Regression guard: the one-line status used to force the footer wider
      // than a phone screen when the text was long.
      assert.equal(await overflowsSideways(page), false);

      // To a speaker the clip is just a stream URL. The room should say what
      // it is, not show the link. (Checked here because this clip is long and
      // only ends when the test stops it.)
      await until(async () => (await page.getByRole('checkbox', { name: /Patio/ }).innerText()).includes('Announcement'), {
        message: 'the room to show "Announcement" rather than a clip URL',
      });

      await page.getByRole('button', { name: 'Stop', exact: true }).click();
      const result = await announcementFinished(previous);
      assert.equal(result.phase, 'cancelled');
      await page.locator('.statuscard[data-phase="cancelled"]').waitFor();
      assert.equal((await deviceRoom('Patio')).state, 'stop');
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  test('records from the microphone and announces the recording', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, errors } = await openApp({ permissions: ['microphone'] });
    try {
      await page.locator('.tab[data-tab="announce"]').click();
      await page.getByRole('tab', { name: 'Record' }).click();
      const send = page.locator('.announce__send .btn--primary');
      assert.match(await send.innerText(), /Record a message/);

      await page.getByRole('button', { name: 'Start recording', exact: true }).click();
      await page.locator('.recbtn--live').waitFor();
      assert.match(await send.innerText(), /Stop recording first/);
      // Wait on the recorder's own clock, so we know samples are arriving.
      await until(async () => (await page.locator('.announce__timer').innerText()) !== '0:00', {
        message: 'the recording timer to advance',
      });
      await page.getByRole('button', { name: 'Stop recording', exact: true }).click();
      await page.locator('.announce__clip audio').waitFor();

      const previous = await lastAnnouncementId();
      await send.click();
      const result = await announcementFinished(previous);
      assert.equal(result.phase, 'done');
      assert.equal(result.kind, 'audio');
      // The server only reports a duration for audio it parsed as real WAV, so
      // this proves the in-browser encoder produced a valid file.
      assert.ok(result.durationMs >= 900, `expected about a second of audio, got ${result.durationMs}ms`);
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  test('announces an uploaded audio file', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, errors } = await openApp();
    try {
      await page.locator('.tab[data-tab="announce"]').click();
      await page.getByRole('tab', { name: 'Audio file' }).click();
      await page.locator('#screen-announce input[type=file]').setInputFiles({
        name: 'door chime.wav',
        mimeType: 'audio/wav',
        buffer: encodeWav(new Int16Array(4000), 8000),
      });
      await page.locator('.announce__clip audio').waitFor();
      const previous = await lastAnnouncementId();
      await page.locator('.announce__send .btn--primary').click();

      const result = await announcementFinished(previous);
      assert.equal(result.phase, 'done');
      assert.equal(result.text, 'door chime.wav');
      // 500 ms of audio, plus the silence every WAV announcement gets by
      // default (750 ms before, 1000 ms after).
      assert.equal(result.durationMs, 500 + 750 + 1000);
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  test('typing is never interrupted by the screen updating around it', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, errors } = await openApp();
    try {
      // Regression guard. Opening the tab fetches what the server can do, and
      // the composer used to be rebuilt when that answer arrived — replacing
      // the text field under a user who had already started typing, dropping
      // focus and every keystroke after it. Make the answer arrive mid-sentence.
      await page.route('**/api/announce', async (route) => {
        if (route.request().method() === 'GET') await new Promise((resolve) => setTimeout(resolve, 700));
        await route.continue();
      });
      await page.locator('.tab[data-tab="announce"]').click();
      const text = page.locator('.announce__text');
      await text.click();
      await page.keyboard.type('Dinner is ready', { delay: 90 });
      await page.locator('.announce__meta span').first().filter({ hasText: /Spoken by|chime/ }).waitFor();

      assert.equal(await text.inputValue(), 'Dinner is ready');
      assert.equal(await text.evaluate((node) => node === document.activeElement), true, 'the text field keeps focus');

      // …and device events redrawing the room list must not disturb it either.
      const kitchen = await deviceRoom('Kitchen');
      await postJson(`/api/players/${kitchen.pid}/volume`, { level: 31 });
      await page.keyboard.type(' now', { delay: 60 });
      assert.equal(await text.inputValue(), 'Dinner is ready now');
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  test('rooms and options can be worked from the keyboard without losing focus', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, errors } = await openApp();
    try {
      await page.locator('.tab[data-tab="announce"]').click();
      const patio = page.getByRole('checkbox', { name: /Patio/ });
      const patioKey = await patio.getAttribute('data-key');
      // Asked of the page in one step. Finding the control first and then
      // comparing it fails whenever a device event redraws the list in between,
      // although focus was handed on correctly.
      const focusedKey = () => page.evaluate(() => document.activeElement?.dataset.key);
      await patio.focus();

      // Toggling redraws the list. Focus has to land on the new copy of the
      // same room, or each press would strand a keyboard user.
      await page.keyboard.press('Space');
      assert.equal(await patio.getAttribute('aria-checked'), 'true');
      assert.equal(await focusedKey(), patioKey);
      await page.keyboard.press('Space');
      assert.equal(await patio.getAttribute('aria-checked'), 'false');
      assert.equal(await focusedKey(), patioKey);

      const resume = page.getByRole('switch', { name: /Resume music afterwards/ });
      await resume.focus();
      await page.keyboard.press('Enter');
      assert.equal(await resume.getAttribute('aria-checked'), 'false');
      assert.equal(await focusedKey(), 'resume');
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  test('announcement choices survive a reload', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, errors } = await openApp();
    try {
      await page.locator('.tab[data-tab="announce"]').click();
      await page.getByRole('button', { name: 'Select all' }).click();
      await page.getByRole('switch', { name: /Resume music afterwards/ }).click();

      await page.reload({ waitUntil: 'networkidle' });
      await page.locator('.tab[data-tab="announce"]').click();
      await until(async () => (await page.locator('.announce__room[aria-checked="true"]').count()) === 4, {
        message: 'all four rooms to be selected again',
      });
      assert.equal(await page.getByRole('switch', { name: /Resume music afterwards/ }).getAttribute('aria-checked'), 'false');
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  /** Run `body` against a server of its own that offers these voices. */
  const withVoices = async (voices, body, env = {}) => {
    const stub = await stubSpeech();
    try {
      await withServer(
        {
          port: 3422,
          env: { HEOS_TTS_ENGINE: 'command', HEOS_TTS_COMMAND: stub.command, HEOS_TTS_VOICES: voices, HEOS_TTS_VOICE: '', ...env },
        },
        ({ baseUrl }) => body({ baseUrl, spokenBy: stub.spokenBy }),
      );
    } finally {
      await stub.dispose();
    }
  };
  const optionsOf = (menu) => menu.locator('option').allInnerTexts();
  const chosenOf = (menu) => menu.evaluate((select) => select.selectedOptions[0].textContent);

  test('a voice can be chosen, is used, and is remembered until it is gone', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const context = await browser.newContext({ viewport: { width: 430, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    const menu = page.getByLabel('Voice', { exact: true });
    const openTab = async (baseUrl) => {
      await page.goto(baseUrl, { waitUntil: 'networkidle' });
      await page.locator('.tab[data-tab="announce"]').click();
      await page.locator('.announce__meta span').first().filter({ hasText: /Spoken by/ }).waitFor();
    };
    const announce = async (baseUrl) => {
      const current = async () => (await (await fetch(`${baseUrl}/api/announce`)).json()).current;
      const previous = (await current())?.id;
      await page.locator('.announce__text').fill('Dinner is ready');
      await page.locator('.announce__send .btn--primary').click();
      return until(
        async () => {
          const now = await current();
          return now && now.id !== previous && ['done', 'failed'].includes(now.phase) ? now : null;
        },
        { message: 'the announcement to finish', timeout: 20_000 },
      );
    };
    try {
      await withVoices('amy=Amy,joe=Joe (deep)', async ({ baseUrl, spokenBy }) => {
        await openTab(baseUrl);
        // The default comes first and is what someone who never looks here gets.
        assert.deepEqual(await optionsOf(menu), ['Default', 'Amy', 'Joe (deep)']);
        assert.equal(await chosenOf(menu), 'Default');
        assert.equal((await announce(baseUrl)).phase, 'done');
        assert.equal(await spokenBy(), '(none)');

        await menu.selectOption({ label: 'Joe (deep)' });
        assert.equal((await announce(baseUrl)).phase, 'done');
        assert.equal(await spokenBy(), 'joe');

        await openTab(baseUrl);
        assert.equal(await chosenOf(menu), 'Joe (deep)', 'the choice survives a reload');

        // It belongs to typed text only.
        for (const mode of ['Record', 'Audio file']) {
          await page.getByRole('tab', { name: mode }).click();
          assert.equal(await menu.isVisible(), false, mode);
        }
        await page.getByRole('tab', { name: 'Speak text' }).click();
        assert.equal(await chosenOf(menu), 'Joe (deep)');
      });

      // The server comes back without that voice, and with a default of its own.
      await withVoices(
        'amy=Amy,eva=Eva',
        async ({ baseUrl, spokenBy }) => {
          await openTab(baseUrl);
          assert.deepEqual(await optionsOf(menu), ['Default (Amy)', 'Eva'], 'the default voice is not listed twice');
          assert.equal(await chosenOf(menu), 'Default (Amy)');
          assert.equal((await announce(baseUrl)).phase, 'done', 'the lost voice must not be asked for');
          assert.equal(await spokenBy(), 'amy');
        },
        { HEOS_TTS_VOICE: 'amy' },
      );

      // One voice is no choice, so there is no menu.
      await withVoices('amy=Amy', async ({ baseUrl, spokenBy }) => {
        await openTab(baseUrl);
        assert.equal(await menu.isVisible(), false);
        assert.equal((await announce(baseUrl)).phase, 'done');
        assert.equal(await spokenBy(), '(none)');
      });
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  test('the voice menu arrives without disturbing typing, works from the keyboard and fits a phone', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const long = `Longest voice name in the house ${'x'.repeat(60)}`;
    await withVoices(`amy=Amy,joe=Joe,long=${long}`, async ({ baseUrl }) => {
      const { page, errors } = await openApp({ base: baseUrl, viewport: { width: 320, height: 700 } });
      try {
        // Make the list of voices arrive mid-sentence.
        await page.route('**/api/announce', async (route) => {
          if (route.request().method() === 'GET') await new Promise((resolve) => setTimeout(resolve, 700));
          await route.continue();
        });
        await page.locator('.tab[data-tab="announce"]').click();
        const text = page.locator('.announce__text');
        const menu = page.getByLabel('Voice', { exact: true });
        await text.click();
        assert.equal(await menu.isVisible(), false, 'no menu before there is anything to choose');
        await page.keyboard.type('Dinner is ready', { delay: 90 });
        await menu.waitFor();
        assert.equal(await text.inputValue(), 'Dinner is ready');
        assert.equal(await text.evaluate((node) => node === document.activeElement), true, 'the text field keeps focus');

        await page.keyboard.press('Tab');
        assert.equal(await menu.evaluate((node) => node === document.activeElement), true, 'Tab leads to the menu');
        await menu.evaluate((node) => {
          node.dataset.original = 'yes';
        });
        await page.keyboard.press('l');
        assert.equal(await chosenOf(menu), long);
        assert.equal(await overflowsSideways(page), false, 'a long name must not widen the page');

        // Events redrawing the rest of the screen must leave the menu alone.
        const { players } = await (await fetch(`${baseUrl}/api/players`)).json();
        await fetch(`${baseUrl}/api/players/${players[0].pid}/volume`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ level: 33 }),
        });
        await page.waitForTimeout(400);
        assert.equal(await menu.evaluate((node) => node === document.activeElement && node.dataset.original), 'yes');
        assert.equal(await chosenOf(menu), long);
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });
  });

  test('kid profile hides explicit songs and album Play skips them', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const created = await postJson('/api/profiles', { name: `Kid ${Date.now()}`, kind: 'kid' });
    assert.equal(created.status, 201);
    const { profile } = await created.json();
    const page = await browser.newPage({ viewport: { width: 430, height: 900 } });
    const errors = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(`console: ${message.text()}`);
    });
    try {
      await page.addInitScript((id) => localStorage.setItem('heos.profileId', id), profile.id);
      await page.goto(BASE, { waitUntil: 'networkidle' });
      await page.locator('.tabbar').waitFor();
      await page.locator('.tab[data-tab="music"]').click();
      await page.locator('button.profilechip', { hasText: profile.name }).waitFor();

      // Kids get no escape hatch on the sources level.
      await page.locator('#screen-music .rows .row').first().waitFor();
      assert.equal(await page.getByText('Play a stream URL').count(), 0);

      await openLevel(page, 'Local Music');
      await openLevel(page, 'Albums');
      await openLevel(page, 'Loud Colours');
      await until(async () => (await page.locator('#screen-music .rows .row').count()) === 4, {
        message: 'four kid-safe tracks to be listed',
      });
      await until(async () => /3 hidden/.test(await page.locator('#screen-music .listnote').first().innerText()), {
        message: 'the "3 hidden" note',
      });
      assert.equal(await page.getByText('Afterparty').count(), 0);

      await page.locator('.hero__actions .btn--primary').click();
      await page.locator('.toast', { hasText: 'Queued 4 of 7' }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
      await fetch(`${BASE}/api/profiles/${profile.id}`, { method: 'DELETE' });
    }
  });

  test('a failed profile fetch at boot keeps the kid profile, and a retry restores the chip', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const created = await postJson('/api/profiles', { name: `Tablet ${Date.now()}`, kind: 'kid' });
    assert.equal(created.status, 201);
    const { profile } = await created.json();
    const page = await browser.newPage({ viewport: { width: 430, height: 900 } });
    const failProfiles = (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Unavailable' }) })
        : route.continue();
    try {
      await page.route('**/api/profiles', failProfiles);
      await page.addInitScript((id) => localStorage.setItem('heos.profileId', id), profile.id);
      await page.goto(BASE, { waitUntil: 'networkidle' });
      await page.locator('.tabbar').waitFor();
      await page.locator('.tab[data-tab="music"]').click();
      await page.locator('button.profilechip', { hasText: "Who's listening?" }).waitFor();
      assert.equal(await page.evaluate(() => localStorage.getItem('heos.profileId')), profile.id);

      // The server still hears who is asking, so it keeps filtering for the kid.
      const browse = page.waitForRequest((request) => request.url().includes('/api/browse'));
      await openLevel(page, 'Local Music');
      assert.equal((await browse).headers()['x-heos-profile'], profile.id);

      // The profiles endpoint comes back: the backoff retry (5 s) restores the chip.
      await page.unroute('**/api/profiles', failProfiles);
      await page.locator('button.profilechip', { hasText: profile.name }).waitFor({ timeout: 30_000 });
      assert.equal(await page.evaluate(() => localStorage.getItem('heos.profileId')), profile.id);
    } finally {
      await page.close();
      await fetch(`${BASE}/api/profiles/${profile.id}`, { method: 'DELETE' });
    }
  });

  test('a deleted profile is forgotten by the browser', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const page = await browser.newPage({ viewport: { width: 430, height: 900 } });
    try {
      await page.addInitScript((id) => localStorage.setItem('heos.profileId', id), crypto.randomUUID());
      await page.goto(BASE, { waitUntil: 'networkidle' });
      await page.locator('.tabbar').waitFor();
      await page.locator('.tab[data-tab="music"]').click();
      await page.locator('button.profilechip', { hasText: "Who's listening?" }).waitFor();
      await until(async () => (await page.evaluate(() => localStorage.getItem('heos.profileId'))) === null, {
        message: 'the unknown profile id to be cleared',
      });
    } finally {
      await page.close();
    }
  });

  // ------------------------------------------------------------- search

  test('search defaults to all criteria, badging each type and highlighting the match', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, errors } = await openApp();
    try {
      await page.locator('.tab[data-tab="music"]').click();
      await page.getByText('Local Music', { exact: true }).click();
      const select = page.locator('#screen-music .searchbar select');
      await select.waitFor();
      assert.equal(await select.inputValue(), '');
      await page.locator('#screen-music .searchbar input').fill('night');

      // The source root's folders are listed until the results replace them.
      const rows = page.locator('#screen-music .rows .row');
      await until(
        async () => ((await page.locator('#screen-music .section-title').innerText().catch(() => '')).match(/results/i) ? true : null),
        { message: 'search results to render' },
      );

      const badges = await page.locator('#screen-music .rows .row .row__badge').allInnerTexts();
      assert.equal(badges.length, await rows.count());
      assert.ok(badges.every(Boolean));
      assert.ok(badges.some((badge) => /song/i.test(badge)));

      const marks = await page.locator('#screen-music .rows mark.match').allInnerTexts();
      assert.ok(marks.length > 0);
      for (const mark of marks) assert.match(mark, /night/i);

      const summary = await page.locator('#screen-music .section-title').innerText();
      assert.match(summary, /Track \d+/);
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });
});

describe('forms accept only valid input', { skip: process.env.HEOS_SKIP_BROWSER_TESTS === '1' }, () => {
  const removeProfiles = async () => {
    for (const { id } of (await getJson('/api/profiles')).profiles) await fetch(`${BASE}/api/profiles/${id}`, { method: 'DELETE' });
  };

  test('a profile cannot be added without a name', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, sent } = await openForForms();
    try {
      await openProfiles(page);
      await sheetButton(page, 'Add a profile').click();
      const name = page.getByLabel('Profile name');
      const both = ['Add as Adult', 'Add as Kid'];
      for (const button of both) assert.equal(await sheetButton(page, button).isEnabled(), false, `"${button}" before typing`);
      await assertButtons(page, name, both, ['Sam'], true);
      await assertButtons(page, name, both, ['', '   '], false);
      assert.deepEqual(sent, []);

      await name.fill(' Sam ');
      await sheetButton(page, 'Add as Kid').click();
      await sheetButton(page, 'Sam · Kid').waitFor();
      assert.deepEqual(sent, ['POST /api/profiles']);
    } finally {
      await page.close();
      await removeProfiles();
    }
  });

  test('Enter never picks between adult and kid', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, sent } = await openForForms();
    try {
      await openProfiles(page);
      await sheetButton(page, 'Add a profile').click();
      await page.getByLabel('Profile name').fill('Sam');
      await page.getByLabel('Profile name').press('Enter');
      await page.waitForTimeout(300);
      assert.deepEqual(sent, []);
      assert.equal(await page.getByLabel('Profile name').inputValue(), 'Sam');
    } finally {
      await page.close();
    }
  });

  test('a taken profile name is explained beside the field', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    await postJson('/api/profiles', { name: 'Sam', kind: 'adult' });
    const { page, sent } = await openForForms();
    try {
      await openProfiles(page);
      await sheetButton(page, 'Add a profile').click();
      const name = page.getByLabel('Profile name');
      await assertButtons(page, name, ['Add as Adult', 'Add as Kid'], ['sam'], false);
      await page.locator('.sheet__error', { hasText: 'already exists' }).waitFor();
      assert.equal(await name.getAttribute('aria-invalid'), 'true');
      const described = await name.getAttribute('aria-describedby');
      assert.match(await page.locator(`[id="${described}"]`).innerText(), /already exists/);

      await name.fill('Samuel');
      assert.equal(await page.locator('.sheet__error').isVisible(), false, 'the reason goes once the name is usable');
      assert.equal(await name.getAttribute('aria-invalid'), null);
      assert.deepEqual(sent, []);
    } finally {
      await page.close();
      await removeProfiles();
    }
  });

  test('a refused profile keeps the form open with the name in it', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page } = await openForForms();
    try {
      await openProfiles(page);
      await sheetButton(page, 'Add a profile').click();
      // Added from another device after this page loaded its list.
      await postJson('/api/profiles', { name: 'Sam', kind: 'adult' });
      const name = page.getByLabel('Profile name');
      await name.fill('Sam');
      await sheetButton(page, 'Add as Adult').click();
      await page.locator('.toast--error', { hasText: 'already exists' }).waitFor();
      await page.locator('.sheet__error', { hasText: 'already exists' }).waitFor();
      assert.equal(await name.inputValue(), 'Sam');
      assert.equal(await name.evaluate((input) => input === document.activeElement), true, 'ready to correct');
    } finally {
      await page.close();
      await removeProfiles();
    }
  });

  test('a double click sends a form once', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, sent } = await openForForms();
    try {
      await openProfiles(page);
      await sheetButton(page, 'Add a profile').click();
      await page.route('**/api/profiles', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        await route.continue();
      });
      await page.getByLabel('Profile name').fill('Sam');
      await sheetButton(page, 'Add as Adult').dblclick();
      await sheetButton(page, 'Sam · Adult').waitFor();
      assert.deepEqual(sent, ['POST /api/profiles']);
    } finally {
      await page.close();
      await removeProfiles();
    }
  });

  test('a form dismissed while sending does not come back or close what replaced it', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page } = await openForForms();
    try {
      await openProfiles(page);
      await sheetButton(page, 'Add a profile').click();
      let answer;
      const held = new Promise((resolve) => { answer = resolve; });
      await page.route('**/api/profiles', async (route) => {
        if (route.request().method() === 'POST') await held;
        await route.continue();
      });
      await page.getByLabel('Profile name').fill('Sam');
      await sheetButton(page, 'Add as Adult').click();
      await page.keyboard.press('Escape');
      await sheetClosed(page);
      await page.locator('button.profilechip').click();
      answer();
      await page.locator('.toast', { hasText: 'Added Sam' }).waitFor();
      await page.waitForTimeout(300);
      assert.equal(await page.locator('.sheet__title').innerText(), "Who's listening?");
    } finally {
      await page.close();
      await removeProfiles();
    }
  });

  test('a profile can only be renamed to a different, unused name', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    for (const name of ['Sam', 'Mia']) await postJson('/api/profiles', { name, kind: 'adult' });
    const { page, sent } = await openForForms();
    try {
      await openProfiles(page);
      await sheetButton(page, 'Sam · Adult').click();
      await sheetButton(page, 'Rename').click();
      const name = page.getByLabel('Profile name');
      assert.equal(await name.inputValue(), 'Sam');
      await assertButtons(page, name, ['Rename'], ['Sam', ' Sam ', '', '   ', 'mia'], false);
      await assertButtons(page, name, ['Rename'], ['SAM', 'Samuel'], true);
      await name.press('Enter');
      await sheetButton(page, 'Samuel · Adult').waitFor();
      assert.equal(sent.length, 1);
    } finally {
      await page.close();
      await removeProfiles();
    }
  });

  test('connecting needs a device address', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, sent } = await openForForms();
    try {
      await openSystemItem(page, 'Connect to a device by address');
      const address = page.getByLabel('Device address');
      await assertButtons(page, address, ['Connect'], ['', '   ', 'bogus host!', 'http://192.168.1.50', '192.168.1'], false);
      await address.press('Enter');
      await assertButtons(page, address, ['Connect'], ['192.168.1.50', 'denon.local'], true);
      assert.deepEqual(sent, []);
    } finally {
      await page.close();
    }
  });

  test('the not-connected screen asks with the same form, and dismissing it sends nothing', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, sent } = await openForForms({
      before: (fresh) => fresh.route('**/api/status', (route) => route.fulfill({ json: { connected: false, mode: 'disconnected', discovered: [] } })),
    });
    try {
      page.on('dialog', (dialog) => dialog.dismiss());
      await page.getByRole('button', { name: 'Enter an address' }).click();
      await page.waitForTimeout(300);
      assert.deepEqual(sent, []);
      assert.equal(await sheetButton(page, 'Connect').isEnabled(), false);
      await page.keyboard.press('Escape');
      await sheetClosed(page);
      assert.deepEqual(sent, []);
    } finally {
      await page.close();
    }
  });

  test('signing in needs an email address and a password', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    await postJson('/api/account/sign-out', {});
    const { page, sent } = await openForForms();
    try {
      await openSystemItem(page, 'Sign in to HEOS Account');
      const email = page.getByLabel('HEOS account email');
      const password = page.getByLabel('Password');
      await assertButtons(page, password, ['Sign in'], ['', 'secret'], false);
      await assertButtons(page, email, ['Sign in'], ['   ', 'sam'], false);
      await assertButtons(page, email, ['Sign in'], ['demo@heos.local'], true);
      await assertButtons(page, password, ['Sign in'], [''], false);
      assert.deepEqual(sent, []);

      // Sent exactly as typed: spaces can be part of a password.
      await password.fill(' secret ');
      const request = page.waitForRequest('**/api/account/sign-in');
      await password.press('Enter');
      assert.deepEqual((await request).postDataJSON(), { username: 'demo@heos.local', password: ' secret ' });
      await sheetClosed(page);
    } finally {
      await page.close();
      await postJson('/api/account/sign-in', { username: 'demo@heos.local', password: 'demo' });
    }
  });

  test('a password manager filling the fields without events still enables signing in', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    await postJson('/api/account/sign-out', {});
    const { page } = await openForForms();
    try {
      await openSystemItem(page, 'Sign in to HEOS Account');
      await page.evaluate(() => {
        document.querySelector('.sheet input[type=email]').value = 'demo@heos.local';
        document.querySelector('.sheet input[type=password]').value = 'secret';
      });
      await page.getByLabel('Password').focus();
      assert.equal(await sheetButton(page, 'Sign in').isEnabled(), true);
    } finally {
      await page.close();
      await postJson('/api/account/sign-in', { username: 'demo@heos.local', password: 'demo' });
    }
  });

  test('a stream needs a complete web address', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, sent } = await openForForms();
    try {
      await page.locator('.tab[data-tab="music"]').click();
      await page.getByText('Play a stream URL').click();
      const url = page.getByLabel('Stream URL', { exact: true });
      await assertButtons(page, url, ['Play'], ['', '   ', 'not a url', 'stream.example.com/live.mp3'], false);
      await page.locator('.sheet__error', { hasText: 'http' }).waitFor();
      await assertButtons(page, url, ['Play'], ['http://stream.example.com/live.mp3'], true);
      assert.deepEqual(sent, []);
    } finally {
      await page.close();
    }
  });

  test('a queue cannot be saved as a playlist without a name', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, sent } = await openForForms();
    try {
      page.on('dialog', (dialog) => dialog.accept('   '));
      await playFirstSong(page);
      await page.locator('.tab[data-tab="now"]').click();
      await page.getByRole('button', { name: 'Show queue' }).click();
      const manage = page.locator('#screen-now').getByRole('button', { name: 'Manage' });
      await until(async () => (await manage.count()) && (await manage.isEnabled()), { message: 'the queue to have a track' });
      await manage.click();
      await sheetButton(page, 'Save as playlist').click();
      const saves = () => sent.filter((entry) => entry.endsWith('/queue/save'));
      const name = page.getByLabel('Playlist name');
      await assertButtons(page, name, ['Save'], ['', '   '], false);
      assert.deepEqual(saves(), []);
      await name.fill('Dinner');
      await name.press('Enter');
      await page.locator('.toast', { hasText: 'Playlist saved' }).waitFor();
      assert.equal(saves().length, 1);
    } finally {
      await page.close();
    }
  });
});

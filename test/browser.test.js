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
  await page.locator('#screen-music .rows').getByText(label, { exact: true }).click();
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
      before: async (fresh) => {
        await fresh.route('**/api/status', (route) => route.fulfill({ json: { connected: false, mode: 'disconnected', discovered: [] } }));
        // The server also sends its real status over this socket, which would hide the screen again.
        await fresh.routeWebSocket('**/ws', () => {});
      },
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

/** What the user can see about where they are. */
const whereAmI = (page) =>
  page.evaluate(() => {
    const screens = [...document.querySelectorAll('.screen[id]')].filter((screen) => screen.getClientRects().length);
    const focused = document.activeElement;
    return {
      address: location.pathname + location.search,
      screen: screens.map((screen) => screen.id.replace('screen-', '')).join(),
      tab: [...document.querySelectorAll('.tab--on')].map((tab) => tab.dataset.tab).join(),
      title: document.title,
      level: document.querySelector('#screen-music .header__title')?.firstChild?.textContent,
      focusVisible: focused !== document.body && focused.getClientRects().length > 0,
      entries: history.length,
    };
  });

/**
 * Wait until the app shows `address`, with the matching tab on screen and highlighted.
 * `level` is the Music header to expect, and `row` a row that must be listed.
 */
async function assertAt(page, address, { level, row, focus = true } = {}) {
  const tab = address.split(/[/?]/)[1];
  const expected = { address, screen: tab, tab, ...(focus ? { focusVisible: true } : {}), ...(level ? { level } : {}) };
  let seen;
  try {
    await until(
      async () => {
        seen = await whereAmI(page);
        return Object.entries(expected).every(([key, value]) => seen[key] === value);
      },
      { message: address, timeout: 5_000 },
    );
  } catch {
    assert.deepEqual(seen, { ...seen, ...expected });
  }
  if (row) await page.locator('#screen-music .rows .row', { hasText: row }).first().waitFor();
  return seen;
}

/** Open the app at an address, with an optional profile, recording errors and requests. */
async function openAt(address = '/', { profileId, before } = {}) {
  const page = await browser.newPage({ viewport: { width: 430, height: 900 } });
  const errors = [];
  const requests = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });
  page.on('request', (request) => requests.push({ method: request.method(), path: request.url().slice(BASE.length) }));
  if (profileId) {
    // Only on the first load, so that a later choice in the page survives a reload.
    await page.addInitScript((id) => {
      if (!sessionStorage.getItem('seeded')) localStorage.setItem('heos.profileId', id);
      sessionStorage.setItem('seeded', '1');
    }, profileId);
  }
  await before?.(page);
  await page.goto(BASE + address, { waitUntil: 'networkidle' });
  return { page, errors, requests };
}

const openTab = (page, tab) => page.locator(`.tab[data-tab="${tab}"]`).click();
const upArrow = (page) => page.locator('#screen-music').getByRole('button', { name: 'Back', exact: true });

// Not an artist that other tests play, or the name could be on screen as the current song.
const ARTIST = { name: 'Mira Solvang', address: '/music/1024?cid=artist%3A3' };
const ALBUM = { name: 'Blue Room Sessions', address: '/music/1024?cid=album%3A3.1', track: 'Autumn Letters' };
/** Every Music level on the way to ALBUM, outermost first. */
const WAY_TO_ALBUM = [
  ['/music', 'Music'],
  ['/music/1024', 'Local Music'],
  ['/music/1024?cid=artists', 'Artists'],
  [ARTIST.address, ARTIST.name],
  [ALBUM.address, ALBUM.name],
];

async function openAlbum(page) {
  for (const [, level] of WAY_TO_ALBUM.slice(1)) await openLevel(page, level);
  await assertAt(page, ALBUM.address, { level: ALBUM.name });
}

/** A test with its own pages and profiles, which are cleaned up afterwards. */
const scenario = (name, body) =>
  test(name, async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const pages = [];
    const profiles = [];
    const open = async (...args) => {
      const opened = await openAt(...args);
      pages.push(opened.page);
      return opened;
    };
    const createProfile = async (name, kind) => {
      const created = await postJson('/api/profiles', { name: `${name} ${Date.now()}`, kind });
      assert.equal(created.status, 201);
      const { profile } = await created.json();
      profiles.push(profile);
      return profile;
    };
    try {
      await body({ open, createProfile });
    } finally {
      for (const page of pages) await page.close();
      for (const { id } of profiles) await fetch(`${BASE}/api/profiles/${id}`, { method: 'DELETE' });
    }
  });

describe('browser history', { skip: process.env.HEOS_SKIP_BROWSER_TESTS === '1' }, () => {
  // ------------------------------------------------------ going back and forward

  scenario('Back and Forward retrace Music levels and tabs', async ({ open }) => {
    const { page, errors, requests } = await open('/');
    await assertAt(page, '/music', { level: 'Music' });
    await openAlbum(page);
    await openTab(page, 'now');
    await assertAt(page, '/now');
    await openTab(page, 'rooms');
    await assertAt(page, '/rooms');

    await page.goBack();
    await assertAt(page, '/now');
    for (const [address, level] of [...WAY_TO_ALBUM].reverse()) {
      await page.goBack();
      await assertAt(page, address, { level });
    }
    for (const [address, level] of WAY_TO_ALBUM.slice(1)) {
      await page.goForward();
      await assertAt(page, address, { level });
    }
    await page.goForward();
    await assertAt(page, '/now');

    assert.deepEqual(requests.filter(({ method }) => method !== 'GET'), [], 'moving around must not send commands');
    assert.deepEqual(errors, []);
  });

  scenario('only opening a different screen adds a history entry', async ({ open }) => {
    const { page } = await open('/music');
    const { entries } = await assertAt(page, '/music');
    await openTab(page, 'music');
    assert.equal((await assertAt(page, '/music')).entries, entries, 'tapping the current tab');
    await openLevel(page, 'Local Music');
    assert.equal((await assertAt(page, '/music/1024')).entries, entries + 1, 'opening a level');
    await openTab(page, 'music');
    assert.equal((await assertAt(page, '/music/1024', { level: 'Local Music' })).entries, entries + 1, 'tapping Music inside Music');
    await page.getByLabel('Search Local Music').fill('aurora');
    await page.locator('#screen-music .section-title', { hasText: 'results for' }).waitFor();
    assert.equal((await assertAt(page, '/music/1024', { focus: false })).entries, entries + 1, 'searching');
    await openTab(page, 'rooms');
    assert.equal((await assertAt(page, '/rooms')).entries, entries + 2, 'changing tab');
  });

  scenario("the app's own Back arrow goes up one level", async ({ open }) => {
    const { page, errors } = await open('/music');
    await openAlbum(page);
    const { entries } = await whereAmI(page);

    // The parent is the previous entry, so this is the browser's Back and Forward can undo it.
    await upArrow(page).click();
    assert.equal((await assertAt(page, ARTIST.address, { level: ARTIST.name, row: ALBUM.name })).entries, entries);
    await page.goForward();
    await assertAt(page, ALBUM.address, { level: ALBUM.name });

    // Coming from another tab it is not, so going up opens the parent as a new entry.
    await openTab(page, 'now');
    await openTab(page, 'music');
    await assertAt(page, ALBUM.address, { level: ALBUM.name });
    await upArrow(page).click();
    await assertAt(page, ARTIST.address, { level: ARTIST.name, row: ALBUM.name });
    await page.goBack();
    await assertAt(page, ALBUM.address, { level: ALBUM.name });
    await page.goBack();
    await assertAt(page, '/now');
    assert.deepEqual(errors, []);
  });

  scenario('tapping the Back arrow twice quickly never leaves the Music tab', async ({ open }) => {
    const { page } = await open('/rooms');
    await openTab(page, 'music');
    await openLevel(page, 'Local Music');
    await upArrow(page).evaluate((button) => {
      button.click();
      button.click();
    });
    await assertAt(page, '/music', { level: 'Music' });
    await page.waitForTimeout(200);
    await assertAt(page, '/music', { level: 'Music' });
  });

  scenario('the first Back of the visit leaves the app', async ({ open }) => {
    const { page } = await open('/', { before: (fresh) => fresh.goto('about:blank') });
    await assertAt(page, '/music');
    await page.goBack();
    assert.equal(page.url(), 'about:blank');
  });

  scenario('pressing Back many times quickly ends on the screen the address names', async ({ open }) => {
    const { page, errors } = await open('/');
    await openAlbum(page);
    await openTab(page, 'now');
    await openTab(page, 'announce');
    await page.evaluate(() => {
      for (let i = 0; i < 4; i += 1) history.back();
    });
    await page.waitForTimeout(300);
    const { address } = await whereAmI(page);
    await assertAt(page, address, { level: WAY_TO_ALBUM.find(([at]) => at === address)?.[1] });
    assert.deepEqual(errors, []);
  });

  scenario('focus stays visible, and the page title names only the tab or source', async ({ open }) => {
    const { page } = await open('/');
    assert.equal((await assertAt(page, '/music')).title, 'Music · HEOS');
    await openAlbum(page);
    assert.equal((await assertAt(page, ALBUM.address)).title, 'Local Music · HEOS');
    await page.goBack();
    assert.equal((await assertAt(page, ARTIST.address)).title, 'Local Music · HEOS');
    await page.goForward();
    await assertAt(page, ALBUM.address);
    await upArrow(page).focus();
    await page.keyboard.press('Enter');
    await assertAt(page, ARTIST.address);
    for (const [tab, title] of [['now', 'Now Playing'], ['rooms', 'Rooms'], ['announce', 'Announce']]) {
      await openTab(page, tab);
      assert.equal((await assertAt(page, `/${tab}`)).title, `${title} · HEOS`);
    }
  });

  // ------------------------------------------------------ separate profiles

  const chooseProfile = async (page, name) => {
    await openTab(page, 'music');
    await page.locator('button.profilechip').click();
    await page.locator('.sheet').getByRole('button', { name }).click();
    await page.locator('button.profilechip', { hasText: name }).waitFor();
  };

  /** Nothing from the album or its artist may be on the page, in its title, or in this entry's address. */
  async function assertNoTrace(page, when) {
    const html = await page.evaluate(() => `${document.title}\n${decodeURIComponent(location.href)}\n${document.documentElement.outerHTML}`);
    for (const secret of [ALBUM.name, ARTIST.name, ALBUM.track, 'album:3.1', 'artist:3']) {
      assert.ok(!html.includes(secret), `"${secret}" is visible ${when}`);
    }
  }

  scenario('Back never shows a kid the music an adult was browsing', async ({ open, createProfile }) => {
    const kid = await createProfile('Kid', 'kid');
    const { page, errors, requests } = await open('/');
    await openAlbum(page);
    await page.locator('#screen-music .rows .row', { hasText: ALBUM.track }).waitFor();
    await chooseProfile(page, kid.name);
    await assertAt(page, '/music', { level: 'Music', row: 'Local Music' });
    await assertNoTrace(page, 'after switching');

    requests.length = 0;
    for (let i = 0; i < 4; i += 1) {
      await page.goBack();
      await assertAt(page, '/music', { level: 'Music', row: 'Local Music' });
      await assertNoTrace(page, `after Back ${i + 1}`);
    }
    await page.goForward();
    await assertAt(page, '/music', { level: 'Music' });
    await assertNoTrace(page, 'after Forward');
    await page.reload({ waitUntil: 'networkidle' });
    await assertAt(page, '/music', { level: 'Music', row: 'Local Music' });
    await assertNoTrace(page, 'after a reload');
    assert.deepEqual(requests.filter(({ path }) => path.startsWith('/api/browse')), [], 'nothing from the adult is requested');
    assert.deepEqual(errors, []);
  });

  scenario('making the current profile a kid counts as someone else', async ({ open, createProfile }) => {
    const profile = await createProfile('Sam', 'adult');
    const { page } = await open('/', { profileId: profile.id });
    await openAlbum(page);
    await openTab(page, 'now');
    const { entries } = await assertAt(page, '/now');
    const changed = await fetch(`${BASE}/api/profiles/${profile.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'kid' }),
    });
    assert.equal(changed.status, 200);
    await page.evaluate(async () => (await import('/js/store.js')).loadProfiles());

    assert.equal((await assertAt(page, '/now')).entries, entries, 'the tab stays');
    await assertNoTrace(page, 'on Now Playing');
    await page.goBack();
    await assertAt(page, '/music', { level: 'Music', row: 'Local Music' });
    await assertNoTrace(page, 'after Back');
  });

  scenario('a different profile keeps its place in the tabs that are not Music', async ({ open, createProfile }) => {
    const kid = await createProfile('Kid', 'kid');
    const { page } = await open('/rooms');
    await openTab(page, 'music');
    await openLevel(page, 'Local Music');
    await chooseProfile(page, kid.name);
    await assertAt(page, '/music', { level: 'Music' });
    await page.goBack();
    await assertAt(page, '/music', { level: 'Music' });
    await page.goBack();
    await assertAt(page, '/rooms');
    await openTab(page, 'music');
    await openLevel(page, 'Local Music');
    await page.goBack();
    await assertAt(page, '/music', { level: 'Music' });
  });

  scenario('opening the app after the profile changed elsewhere starts at the source list', async ({ open, createProfile }) => {
    const kid = await createProfile('Kid', 'kid');
    const { page } = await open('/');
    await openAlbum(page);
    await page.evaluate((id) => localStorage.setItem('heos.profileId', id), kid.id);
    await page.reload({ waitUntil: 'networkidle' });
    await assertAt(page, '/music', { level: 'Music', row: 'Local Music' });
    await assertNoTrace(page, 'after the reload');
  });

  // ------------------------------------------------------ returning to a place as it was left

  const requestsFor = (requests, start) => requests.filter(({ path }) => path.startsWith(start));
  const scrollTop = (page) => page.locator('#screen-music .scroll').evaluate((el) => el.scrollTop);

  /** Make Local Music → Songs a list of 250, served 100 at a time like the real thing. */
  const longSongList = (page) =>
    page.route(/\/api\/browse\?.*cid=songs/, async (route) => {
      const start = Number(new URL(route.request().url()).searchParams.get('start') ?? 0);
      const items = Array.from({ length: Math.min(100, 250 - start) }, (_, i) => ({
        key: `s${start + i}`, name: `Song ${start + i + 1}`, type: 'song', sid: 1024, mid: `m${start + i}`, container: false, playable: true,
      }));
      await route.fulfill({ json: { items, total: 250, returned: items.length, options: [] } });
    });

  scenario('a long list comes back with its extra rows and scroll position, without loading again', async ({ open }) => {
    const { page, errors, requests } = await open('/', { before: longSongList });
    await openLevel(page, 'Local Music');
    await openLevel(page, 'Songs');
    await page.getByRole('button', { name: 'Load 100 more' }).click();
    const rows = page.locator('#screen-music .rows .row');
    await until(async () => (await rows.count()) === 200, { message: '200 rows' });
    await page.locator('#screen-music .scroll').evaluate((el) => {
      el.scrollTop = 3000;
    });
    requests.length = 0;

    // Leave by tab, and by going up to the parent, and come back both ways.
    await openTab(page, 'now');
    await assertAt(page, '/now');
    await page.goBack();
    await assertAt(page, '/music/1024?cid=songs', { level: 'Songs' });
    assert.equal(await rows.count(), 200);
    assert.equal(await scrollTop(page), 3000, 'after Back from another tab');

    await page.goBack();
    await assertAt(page, '/music/1024', { level: 'Local Music' });
    assert.equal(await scrollTop(page), 0);
    await page.goForward();
    await assertAt(page, '/music/1024?cid=songs', { level: 'Songs' });
    assert.equal(await rows.count(), 200);
    assert.equal(await scrollTop(page), 3000, 'after Forward');

    await openTab(page, 'rooms');
    await assertAt(page, '/rooms');
    await openTab(page, 'music');
    await assertAt(page, '/music/1024?cid=songs');
    assert.equal(await scrollTop(page), 3000, 'after tapping Music');
    assert.deepEqual(requestsFor(requests, '/api/browse'), []);
    assert.deepEqual(errors, []);
  });

  scenario('a newly opened level starts at the top', async ({ open }) => {
    const { page } = await open('/');
    await openLevel(page, 'Local Music');
    await openLevel(page, 'Albums');
    const body = page.locator('#screen-music .scroll');
    await body.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    assert.ok((await scrollTop(page)) > 0, 'the list is long enough to scroll');
    await page.locator('#screen-music .rows .row').last().click();
    await page.locator('#screen-music .hero').waitFor();
    await page.locator('#screen-music .rows .row').first().waitFor();
    assert.equal(await scrollTop(page), 0);
  });

  scenario('a search comes back with its text, filter and results', async ({ open }) => {
    const { page, requests } = await open('/');
    await openLevel(page, 'Local Music');
    await page.getByLabel('Search for').selectOption({ label: 'Artist' });
    await page.getByLabel('Search Local Music').fill('mira');
    const heading = page.locator('#screen-music .section-title', { hasText: 'results for' });
    await heading.waitFor();
    const before = await heading.innerText();
    const filter = await page.getByLabel('Search for').inputValue();
    await page.locator('#screen-music .rows .row', { hasText: ARTIST.name }).first().click();
    await assertAt(page, ARTIST.address, { level: ARTIST.name, row: ALBUM.name });
    requests.length = 0;

    await page.goBack();
    await assertAt(page, '/music/1024', { level: 'Local Music' });
    assert.equal(await heading.innerText(), before);
    assert.equal(await page.getByLabel('Search Local Music').inputValue(), 'mira');
    assert.equal(await page.getByLabel('Search for').inputValue(), filter);
    assert.deepEqual(requestsFor(requests, '/api/search'), []);
    assert.deepEqual(requestsFor(requests, '/api/browse'), []);
  });

  scenario('a slow answer does not replace the level the user has moved to', async ({ open }) => {
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const { page, requests } = await open('/', {
      before: (fresh) =>
        fresh.route(/\/api\/browse\?.*cid=artists/, async (route) => {
          await held;
          await route.continue();
        }),
    });
    await openLevel(page, 'Local Music');
    await page.getByText('Artists', { exact: true }).click();
    await assertAt(page, '/music/1024?cid=artists', { level: 'Artists' });
    await page.goBack();
    await assertAt(page, '/music/1024', { level: 'Local Music', row: 'Albums' });
    await page.evaluate(() => {
      document.querySelector('#screen-music .rows').dataset.mark = 'kept';
    });
    const answered = page.waitForResponse(/cid=artists/);
    release();
    await answered;
    await page.waitForTimeout(100);
    await assertAt(page, '/music/1024', { level: 'Local Music' });
    assert.equal(await page.locator('#screen-music .rows').getAttribute('data-mark'), 'kept', 'the list was not redrawn');

    requests.length = 0;
    await page.goForward();
    await assertAt(page, '/music/1024?cid=artists', { level: 'Artists', row: ARTIST.name });
    assert.deepEqual(requestsFor(requests, '/api/browse'), [], 'the slow answer was kept');
  });

  scenario("a kid's list that was still being checked is refreshed on return", async ({ open, createProfile }) => {
    const kid = await createProfile('Kid', 'kid');
    let checking = 2;
    const { page, requests } = await open('/', {
      profileId: kid.id,
      before: (fresh) =>
        fresh.route(/\/api\/browse\?.*cid=songs/, async (route) => {
          const names = checking ? ['First'] : ['First', 'Second', 'Third'];
          const items = names.map((name) => ({ key: name, name, type: 'song', sid: 1024, mid: name, container: false, playable: true }));
          await route.fulfill({ json: { items, total: 3, rawReturned: 3, hidden: 0, checking, options: [] } });
        }),
    });
    await openLevel(page, 'Local Music');
    await openLevel(page, 'Songs');
    const rows = page.locator('#screen-music .rows .row');
    assert.equal(await rows.count(), 1);
    await openTab(page, 'rooms');
    await assertAt(page, '/rooms');
    checking = 0;
    requests.length = 0;
    await page.goBack();
    await assertAt(page, '/music/1024?cid=songs', { level: 'Songs' });
    await until(async () => (await rows.count()) === 3, { message: 'the checked songs to appear' });
    assert.equal(requestsFor(requests, '/api/browse').length, 1);
  });

  // ------------------------------------------------------ reload and links

  scenario('a reload keeps the tab, or the Music level with the way back up', async ({ open }) => {
    const { page, errors } = await open('/');
    for (const tab of ['rooms', 'now', 'announce', 'music']) {
      await openTab(page, tab);
      await page.reload({ waitUntil: 'networkidle' });
      await assertAt(page, `/${tab}`);
    }
    for (const [address, level] of WAY_TO_ALBUM.slice(1)) {
      await openLevel(page, level);
      await page.reload({ waitUntil: 'networkidle' });
      await assertAt(page, address, { level });
      await page.locator('#screen-music .rows .row').first().waitFor();
    }
    await page.locator('#screen-music .rows .row', { hasText: ALBUM.track }).waitFor();
    assert.equal(await page.locator('#screen-music .hero__title').innerText(), ALBUM.name);
    assert.equal(await page.locator('#screen-music .hero__sub').first().innerText(), ARTIST.name);

    for (const [address, level] of WAY_TO_ALBUM.slice(0, -1).reverse()) {
      await upArrow(page).click();
      await assertAt(page, address, { level });
      await page.locator('#screen-music .rows .row').first().waitFor();
    }
    for (const [address, level] of WAY_TO_ALBUM.slice(1)) {
      await page.goForward();
      await assertAt(page, address, { level });
    }
    assert.deepEqual(errors, []);
  });

  scenario('after a reload, going up works even when the parent is not the previous entry', async ({ open }) => {
    const { page } = await open('/');
    await openAlbum(page);
    await openTab(page, 'now');
    await openTab(page, 'music');
    await assertAt(page, ALBUM.address);
    await page.reload({ waitUntil: 'networkidle' });
    for (const [address, level] of WAY_TO_ALBUM.slice(0, -1).reverse()) {
      await upArrow(page).click();
      await assertAt(page, address, { level });
      await page.locator('#screen-music .rows .row').first().waitFor();
    }
  });

  scenario("a Music level's address opens it in a new tab", async ({ open }) => {
    const { page, errors } = await open(ALBUM.address);
    await assertAt(page, ALBUM.address, { level: 'Local Music', row: ALBUM.track });
    await upArrow(page).click();
    await assertAt(page, '/music/1024', { level: 'Local Music', row: 'Artists' });
    await page.getByLabel('Search Local Music').waitFor();
    await upArrow(page).click();
    await assertAt(page, '/music', { level: 'Music' });
    await page.goBack();
    await page.goBack();
    await assertAt(page, ALBUM.address, { level: 'Local Music', row: ALBUM.track });

    const { page: source } = await open('/music/1024');
    await assertAt(source, '/music/1024', { level: 'Local Music', row: 'Artists' });
    await source.getByLabel('Search Local Music').waitFor();
    assert.deepEqual(errors, []);
  });

  /** A media server that is listed only inside Local Music, under its own source id, as on a real system. */
  const SERVER = { name: 'Attic NAS', sid: -1234567 };
  const atticServer = async (page) => {
    await page.route(/\/api\/browse\?sid=1024(&|$)(?!.*cid=)/, (route) =>
      route.fulfill({ json: { items: [{ key: 'nas', name: SERVER.name, type: 'heos_server', sid: SERVER.sid, container: true, playable: false }], total: 1, options: [] } }),
    );
    await page.route(new RegExp(`/api/browse\\?sid=${SERVER.sid}`), (route) => {
      const inFolder = new URL(route.request().url()).searchParams.get('cid') === 'f/1?&';
      const item = inFolder
        ? { key: 't', name: 'Attic Song', type: 'song', sid: SERVER.sid, mid: 't', container: false, playable: true }
        : { key: 'f', name: 'Vinyl Rips', type: 'container', sid: SERVER.sid, cid: 'f/1?&', container: true, playable: false };
      return route.fulfill({ json: { items: [item], total: 1, options: [] } });
    });
    await page.route(`**/api/search-criteria?sid=${SERVER.sid}`, (route) => route.fulfill({ json: { criteria: [{ scid: 3, name: 'Track' }] } }));
  };

  scenario('a server listed only inside Local Music can be reloaded and linked to', async ({ open }) => {
    const { page, errors } = await open('/', { before: atticServer });
    await openLevel(page, 'Local Music');
    await openLevel(page, SERVER.name);
    await page.getByLabel(`Search ${SERVER.name}`).waitFor();
    await openLevel(page, 'Vinyl Rips');
    const { address } = await whereAmI(page);
    assert.ok(address.startsWith(`/music/${SERVER.sid}?cid=`), address);
    await page.reload({ waitUntil: 'networkidle' });
    await assertAt(page, address, { level: 'Vinyl Rips', row: 'Attic Song' });

    const { page: linked } = await open(address, { before: atticServer });
    await assertAt(linked, address, { level: SERVER.name, row: 'Attic Song' });
    for (const [at, level] of [[`/music/${SERVER.sid}`, SERVER.name], ['/music/1024', 'Local Music'], ['/music', 'Music']]) {
      await upArrow(linked).click();
      await assertAt(linked, at, { level });
    }
    assert.deepEqual(errors, []);
  });

  scenario("a device's inputs can be opened, reloaded, linked to and played", async ({ open }) => {
    const { page, errors, requests } = await open('/');
    await openLevel(page, 'AUX Input');
    await page.locator('#screen-music .rows .row').first().waitFor();
    assert.equal(await page.getByRole('button', { name: 'Options for Study' }).count(), 0, 'a device cannot be queued or played');
    await openLevel(page, 'Study');
    const address = '/music/-400641054';
    const row = 'Aux In 1';
    await assertAt(page, address, { level: 'Study', row });
    assert.equal(await page.getByText(/more/i).count(), 0, 'nothing more to load');
    assert.equal(await page.locator('#screen-music .searchbar').count(), 0, 'inputs cannot be searched');
    await page.reload({ waitUntil: 'networkidle' });
    await assertAt(page, address, { level: 'Study', row });
    await page.goBack();
    await assertAt(page, '/music/1027', { level: 'AUX Input', row: 'Study' });

    const { page: linked } = await open(address);
    await assertAt(linked, address, { level: 'Study', row });
    await upArrow(linked).click();
    await assertAt(linked, '/music/1027', { level: 'AUX Input' });
    assert.deepEqual(commands(requests), []);

    await page.goForward();
    await assertAt(page, address, { level: 'Study', row });
    const played = page.waitForRequest('**/api/play');
    await page.locator('#screen-music .rows .row', { hasText: row }).click();
    const { input, cid } = (await played).postDataJSON();
    assert.deepEqual({ input, cid }, { input: 'inputs/aux_in_1', cid: '-400641054' });
    await page.locator('.toast', { hasText: `Playing ${row}` }).waitFor();
    assert.deepEqual(errors, []);
  });

  scenario('an unknown address or source opens the source list without adding an entry', async ({ open }) => {
    for (const address of ['/nonsense', '/music/abc', '/music/999999', '/music/999999?cid=x']) {
      const { page, errors } = await open(address, { before: (fresh) => fresh.goto('about:blank') });
      const { entries } = await assertAt(page, '/music', { level: 'Music', row: 'Local Music' });
      assert.equal(entries, 2, `${address}: about:blank and the app`);
      assert.deepEqual(errors, [], address);
    }
  });

  const retry = (page) => page.locator('#screen-music').getByRole('button', { name: 'Try again' });

  scenario('a container that no longer exists says so, and the way up still works', async ({ open }) => {
    const { page } = await open('/music/1024?cid=gone');
    await assertAt(page, '/music/1024?cid=gone', { level: 'Local Music' });
    await page.getByText('Could not load').waitFor();
    await retry(page).waitFor();
    await upArrow(page).click();
    await assertAt(page, '/music/1024', { level: 'Local Music', row: 'Artists' });
  });

  scenario('a failed source lookup keeps the address and can be tried again', async ({ open }) => {
    let failing = true;
    const { page } = await open(`/music/${SERVER.sid}`, {
      before: async (fresh) => {
        await atticServer(fresh);
        await fresh.route(/\/api\/browse\?sid=1024/, (route) =>
          failing ? route.fulfill({ status: 502, json: { error: 'No answer' } }) : route.fallback(),
        );
      },
    });
    await assertAt(page, `/music/${SERVER.sid}`);
    await page.getByText('No answer').waitFor();
    failing = false;
    await retry(page).click();
    await assertAt(page, `/music/${SERVER.sid}`, { level: SERVER.name, row: 'Vinyl Rips' });
  });

  scenario('an unreachable system keeps the address, and the level opens once it is back', async ({ open }) => {
    for (const [saved, level] of [[false, 'Local Music'], [true, ALBUM.name]]) {
      let down = false;
      const { page } = await open(saved ? '/' : '/rooms', {
        before: (fresh) =>
          fresh.route(/\/api\/(sources|browse|players|status)/, (route) =>
            down ? route.fulfill({ status: 503, json: { error: 'Not connected' } }) : route.fallback(),
          ),
      });
      if (saved) await openAlbum(page);
      down = true;
      if (saved) await page.reload({ waitUntil: 'networkidle' });
      else await page.goto(BASE + ALBUM.address, { waitUntil: 'networkidle' });
      assert.equal((await whereAmI(page)).address, ALBUM.address);
      down = false;
      await page.evaluate(async () => (await import('/js/store.js')).refreshSources());
      await assertAt(page, ALBUM.address, { level, row: ALBUM.track });
    }
  });

  // ------------------------------------------------------ sheets

  const streamUrl = (page) => page.getByRole('textbox', { name: 'Stream URL' });
  const sheet = (page) => page.locator('.sheet');
  const commands = (requests) => requests.filter(({ method }) => method !== 'GET');

  scenario('Back and Forward close an open menu and leave the screen alone', async ({ open }) => {
    const { page, errors, requests } = await open('/');
    await openAlbum(page);
    await page.goBack();
    await assertAt(page, ARTIST.address, { level: ARTIST.name });
    const { entries } = await whereAmI(page);

    for (const [name, move] of [['Back', -1], ['Forward', 1], ['two steps back', -2]]) {
      await page.locator('#screen-music').getByRole('button', { name: 'More options' }).click();
      await sheet(page).waitFor();
      await page.evaluate((delta) => history.go(delta), move);
      await sheetClosed(page);
      await page.waitForTimeout(100);
      assert.equal((await assertAt(page, ARTIST.address, { level: ARTIST.name, row: ALBUM.name })).entries, entries, name);
    }

    // History is intact: the next presses move as usual, in both directions.
    await page.goForward();
    await assertAt(page, ALBUM.address, { level: ALBUM.name });
    await page.goBack();
    await page.goBack();
    await assertAt(page, '/music/1024?cid=artists', { level: 'Artists' });
    assert.deepEqual(commands(requests), []);
    assert.deepEqual(errors, []);
  });

  scenario('closing a menu with Back keeps the scroll position', async ({ open }) => {
    const { page } = await open('/', { before: longSongList });
    await openLevel(page, 'Local Music');
    await openLevel(page, 'Songs');
    await page.locator('#screen-music .scroll').evaluate((el) => {
      el.scrollTop = 1200;
    });
    await page.getByRole('button', { name: 'Options for Song 25', exact: true }).evaluate((button) => button.click());
    await sheet(page).waitFor();
    await page.evaluate(() => history.back());
    await sheetClosed(page);
    await page.waitForTimeout(100);
    await assertAt(page, '/music/1024?cid=songs', { level: 'Songs' });
    assert.equal(await scrollTop(page), 1200);
  });

  scenario('Back closes a form without sending it', async ({ open }) => {
    const { page, requests } = await open('/rooms');
    await openTab(page, 'music');
    for (const text of ['', 'not a url', 'http://stream.example.com/live.mp3']) {
      await page.getByRole('button', { name: 'Play a stream URL' }).click();
      await streamUrl(page).fill(text);
      await page.evaluate(() => history.back());
      await sheetClosed(page);
      await page.waitForTimeout(100);
      await assertAt(page, '/music', { level: 'Music' });
    }
    assert.deepEqual(commands(requests), []);
    await page.goBack();
    await assertAt(page, '/rooms');
  });

  scenario('Back does nothing while a form is being sent, and the form finishes as usual', async ({ open }) => {
    let release;
    let status;
    const url = 'http://stream.example.com/live.mp3';
    const { page } = await open('/rooms', {
      before: (fresh) =>
        fresh.route('**/api/play-url', async (route) => {
          await new Promise((resolve) => {
            release = resolve;
          });
          await route.fulfill({ status, json: status === 200 ? { ok: true } : { error: 'No room' } });
        }),
    });
    await openTab(page, 'music');
    await page.getByRole('button', { name: 'Play a stream URL' }).click();
    await streamUrl(page).fill(url);

    for (status of [502, 200]) {
      release = null;
      await sheetButton(page, 'Play').click();
      await until(() => release, { message: 'the request to be held' });
      await page.evaluate(() => history.back());
      await page.waitForTimeout(150);
      assert.equal(await streamUrl(page).inputValue(), url, 'the form is still open');
      await assertAt(page, '/music', { level: 'Music' });
      release();
      if (status === 502) await page.locator('.toast', { hasText: 'No room' }).waitFor();
    }
    await sheetClosed(page);
    await assertAt(page, '/now');
    await page.goBack();
    await assertAt(page, '/music', { level: 'Music' });
    await page.goBack();
    await assertAt(page, '/rooms');
  });

  scenario('pressing Back repeatedly while a form is being sent changes nothing either', async ({ open }) => {
    let release;
    const url = 'http://stream.example.com/live.mp3';
    const { page } = await open('/rooms', {
      before: (fresh) =>
        fresh.route('**/api/play-url', async (route) => {
          await new Promise((resolve) => {
            release = resolve;
          });
          await route.fulfill({ json: { ok: true } });
        }),
    });
    for (const tab of ['announce', 'rooms', 'announce', 'music']) await openTab(page, tab);
    await page.getByRole('button', { name: 'Play a stream URL' }).click();
    await streamUrl(page).fill(url);
    await sheetButton(page, 'Play').click();
    await until(() => release, { message: 'the request to be held' });

    for (const presses of [2, 4]) {
      await page.evaluate((count) => {
        for (let i = 0; i < count; i += 1) history.back();
      }, presses);
      await page.waitForTimeout(400);
      assert.equal(await streamUrl(page).inputValue(), url, 'the form is still open');
      await assertAt(page, '/music', { level: 'Music' });
    }

    release();
    await sheetClosed(page);
    await assertAt(page, '/now');
    await page.goBack();
    await assertAt(page, '/music', { level: 'Music' });
    await page.goBack();
    await assertAt(page, '/announce');
  });

  scenario('a refused form can be closed with Back', async ({ open }) => {
    const { page } = await open('/rooms', {
      before: (fresh) => fresh.route('**/api/play-url', (route) => route.fulfill({ status: 502, json: { error: 'No room' } })),
    });
    await openTab(page, 'music');
    await page.getByRole('button', { name: 'Play a stream URL' }).click();
    await streamUrl(page).fill('http://stream.example.com/live.mp3');
    await sheetButton(page, 'Play').click();
    await page.locator('.toast', { hasText: 'No room' }).waitFor();
    await until(async () => sheetButton(page, 'Play').isEnabled(), { message: 'the form to be ready again' });
    await page.evaluate(() => history.back());
    await sheetClosed(page);
    await assertAt(page, '/music', { level: 'Music' });
  });
});

describe('searching songs in every source', { skip: process.env.HEOS_SKIP_BROWSER_TESTS === '1' }, () => {
  const AMAZON = 13;
  const TIDAL = 10;
  const PLAYLISTS = 1025;

  const queryBox = (page) => page.getByRole('searchbox', { name: 'Search songs' });
  const searchButton = (page) => page.locator('#screen-music').getByRole('button', { name: 'Search', exact: true });
  const group = (page, sid) => page.locator(`.songgroup[data-sid="${sid}"]`);
  const songs = (page, sid) => group(page, sid).locator('.row');
  const titles = (page, sid) => group(page, sid).locator('.row__title').allInnerTexts();
  const status = (page) => page.locator('.songsearch__status');
  const searches = (requests) => requests.filter(({ path }) => path.startsWith('/api/search/songs')).map(({ path }) => new URLSearchParams(path.split('?')[1]));

  /** Answer the searches of one source in place of the server. `reply` gets the request's parameters. */
  const replyFor = (page, sid, reply) =>
    page.route(new RegExp(`/api/search/songs\\?sid=${sid}&`), async (route) => {
      const result = await reply(new URL(route.request().url()).searchParams, route);
      if (result) await route.fulfill(result).catch(() => {}); // The page may have dropped the request.
    });
  const song = (sid, number, extra) => ({ type: 'song', name: `Night Song ${number}`, artist: 'Someone', album: 'Nights', sid, mid: `m${number}`, cid: 'c', container: false, playable: true, ...extra });
  const songsFrom = (sid, from, count) => Array.from({ length: count }, (_, i) => song(sid, from + i));
  const answer = (sid, items, extra) => ({ json: { sid, items, next: items.length, more: false, reading: null, truncated: false, error: null, list: null, ...extra } });

  const search = async (page, query) => {
    await queryBox(page).fill(query);
    await until(() => searchButton(page).isEnabled(), { message: 'Search to be enabled' });
    await queryBox(page).press('Enter');
  };
  const finished = (page) => until(async () => /^(Showing|No songs)/.test(await status(page).innerText()) && !/Still/.test(await status(page).innerText()), { message: 'the search to finish' });

  scenario('songs are found in services, libraries and playlists, and play from each', async ({ open }) => {
    const { page, errors, requests } = await open('/');
    await page.getByRole('button', { name: 'Search songs' }).click();
    await assertAt(page, '/music/search', { level: 'Search songs' });
    assert.equal(await page.title(), 'Search songs · HEOS');
    const excluded = page.getByText('TuneIn: radio stations only');
    await page.getByText("3 sources can't be searched").waitFor();
    assert.equal(await excluded.isVisible(), false, 'the reasons stay out of the way');
    await page.getByText("3 sources can't be searched").click();
    await excluded.waitFor();
    for (const name of ['Local Music', 'Playlists', 'History', 'Amazon Music', 'Tidal']) {
      assert.ok(await page.getByRole('checkbox', { name, exact: true }).isChecked(), name);
    }

    await search(page, 'night');
    await finished(page);
    assert.match(await status(page).innerText(), /^Showing \d+ songs from \d sources\.$/);
    assert.equal(await group(page, AMAZON).getByText('Your library only').count(), 1);
    assert.equal(await group(page, TIDAL).getByText('Your library only').count(), 0);
    for (const sid of [AMAZON, TIDAL]) {
      assert.ok((await titles(page, sid)).includes('Night Bus'), `source ${sid}`);
      const played = page.waitForResponse('**/api/play');
      await songs(page, sid).filter({ hasText: 'Night Bus' }).click();
      const response = await played;
      assert.equal(response.status(), 200);
      const { cid } = response.request().postDataJSON();
      assert.ok(cid.startsWith(sid === TIDAL ? 'SEARCHED_TRACKS-night' : 'library/tracks/'), cid);
    }
    await page.locator('.songgroup .row--active', { hasText: 'Night Bus' }).first().waitFor();
    assert.deepEqual(new Set(searches(requests).map((params) => params.get('q'))), new Set(['night']));

    const { address, title } = await whereAmI(page);
    assert.deepEqual([address, title], ['/music/search', 'Search songs · HEOS'], 'what was searched for stays private');
    await upArrow(page).click();
    await assertAt(page, '/music', { level: 'Music' });
    assert.deepEqual(errors, []);
  });

  scenario('Search is only possible with a valid query and a source', async ({ open }) => {
    const { page, requests } = await open('/music/search');
    await assertAt(page, '/music/search', { level: 'Search songs' });
    await page.getByRole('checkbox', { name: 'Tidal' }).waitFor();
    const explanation = page.locator('.songsearch__error');
    for (const query of ['', '   ', 'x'.repeat(129)]) {
      await queryBox(page).fill(query);
      assert.ok(await searchButton(page).isDisabled(), JSON.stringify(query));
      await queryBox(page).press('Enter');
    }
    await explanation.filter({ hasText: 'at most 128 characters' }).waitFor();
    assert.equal(await queryBox(page).getAttribute('aria-invalid'), 'true');

    await queryBox(page).fill('x'.repeat(128));
    assert.ok(await searchButton(page).isEnabled());
    assert.equal(await queryBox(page).getAttribute('aria-invalid'), null);
    const boxes = page.locator('.songsearch__choice input');
    for (const box of await boxes.all()) await box.uncheck();
    await explanation.filter({ hasText: 'Choose at least one source' }).waitFor();
    assert.ok(await searchButton(page).isDisabled());
    await queryBox(page).press('Enter');
    assert.deepEqual(searches(requests), []);

    await page.getByRole('checkbox', { name: 'Tidal' }).check();
    await searchButton(page).click();
    await finished(page);
    assert.deepEqual(searches(requests).map((params) => Number(params.get('sid'))), [TIDAL]);
    assert.equal(await group(page, TIDAL).getByText('No songs found').count(), 1);
  });

  scenario('a slow source and a failing one do not hold up the others', async ({ open }) => {
    let release;
    const slow = new Promise((resolve) => { release = resolve; });
    let fail = true;
    const { page } = await open('/music/search', {
      before: async (fresh) => {
        await replyFor(fresh, TIDAL, async () => { await slow; return answer(TIDAL, songsFrom(TIDAL, 1, 2)); });
        await replyFor(fresh, 1024, (params, route) => (fail ? { status: 400, json: { error: 'System error' } } : void route.continue()));
      },
    });
    await search(page, 'night');
    await group(page, 1024).getByText('Could not search: System error').waitFor();
    await group(page, TIDAL).getByText('Searching…').waitFor();
    await songs(page, AMAZON).first().waitFor();
    assert.match(await status(page).innerText(), /Still searching 1 source\./);

    // What is on screen stays where it is, and so does the keyboard, when more arrives.
    const first = songs(page, AMAZON).first();
    const { y } = await first.boundingBox();
    await queryBox(page).pressSequentially(' and');
    release();
    await songs(page, TIDAL).first().waitFor();
    assert.equal((await first.boundingBox()).y, y);
    assert.equal(await queryBox(page).inputValue(), 'night and');
    assert.ok(await queryBox(page).evaluate((box) => box === document.activeElement));

    fail = false;
    await group(page, 1024).getByRole('button', { name: 'Try again' }).click();
    await songs(page, 1024).first().waitFor();
    assert.ok((await whereAmI(page)).focusVisible);
  });

  scenario('a library shows what has been found while it is read', async ({ open }) => {
    let read = false;
    const { page } = await open('/music/search', {
      before: (fresh) =>
        replyFor(fresh, AMAZON, (params) => {
          const start = Number(params.get('start'));
          if (read) return answer(AMAZON, songsFrom(AMAZON, start, 60 - start).slice(0, Number(params.get('limit'))), { next: Math.min(60, start + Number(params.get('limit'))), more: start + Number(params.get('limit')) < 60, list: 1 });
          return answer(AMAZON, start ? [] : songsFrom(AMAZON, 0, 3), { next: 3, reading: { songs: 1200 }, list: 1 });
        }),
    });
    await search(page, 'night');
    await group(page, AMAZON).getByText('1,200 songs read so far').waitFor();
    assert.equal(await songs(page, AMAZON).count(), 3);
    const box = page.getByRole('checkbox', { name: 'History' });
    await box.focus();
    read = true;
    await until(async () => (await songs(page, AMAZON).count()) === 50, { message: 'the rest of the songs' });
    assert.ok(await box.evaluate((element) => element === document.activeElement), 'the checkbox keeps the focus');
    await group(page, AMAZON).getByRole('button', { name: 'Show more' }).click();
    await until(async () => (await songs(page, AMAZON).count()) === 60, { message: 'more songs' });
    assert.deepEqual(await titles(page, AMAZON), songsFrom(AMAZON, 0, 60).map(({ name }) => name));
    assert.ok((await whereAmI(page)).focusVisible);

    const refreshed = page.waitForRequest('**/api/search/library/refresh');
    await group(page, AMAZON).getByRole('button', { name: 'Read again' }).click();
    assert.deepEqual((await refreshed).postDataJSON(), { sid: AMAZON });
  });

  scenario('the search is still there after visiting another screen, and not after a reload', async ({ open }) => {
    const { page, requests } = await open('/music/search');
    await search(page, 'night');
    await finished(page);
    const found = await titles(page, TIDAL);
    const count = searches(requests).length;
    await page.locator('#screen-music .scroll').evaluate((element) => { element.scrollTop = 200; });
    await openTab(page, 'rooms');
    await assertAt(page, '/rooms');
    await page.goBack();
    await assertAt(page, '/music/search', { level: 'Search songs' });
    assert.equal(await queryBox(page).inputValue(), 'night');
    assert.deepEqual(await titles(page, TIDAL), found);
    assert.equal(await page.locator('#screen-music .scroll').evaluate((element) => element.scrollTop), 200);
    assert.equal(searches(requests).length, count, 'nothing is searched again');

    await page.reload({ waitUntil: 'networkidle' });
    await assertAt(page, '/music/search', { level: 'Search songs' });
    assert.equal(await queryBox(page).inputValue(), '');
    await page.goBack();
  });

  scenario('a new search replaces the old one, even if that answers later', async ({ open }) => {
    let release;
    const slow = new Promise((resolve) => { release = resolve; });
    const { page, errors } = await open('/music/search', {
      before: (fresh) =>
        replyFor(fresh, TIDAL, async (params, route) => {
          if (params.get('q') !== 'old') return void route.continue();
          await slow;
          return answer(TIDAL, [song(TIDAL, 1, { name: 'Old Result' })]);
        }),
    });
    await search(page, 'old');
    await group(page, TIDAL).getByText('Searching…').waitFor();
    await search(page, 'night');
    release();
    await finished(page);
    assert.ok((await titles(page, TIDAL)).includes('Night Bus'));
    assert.equal(await page.getByText('Old Result').count(), 0);
    assert.deepEqual(errors.filter((error) => error.startsWith('pageerror')), []);
  });

  scenario('a kid sees only allowed songs, and the next person sees nothing of the search', async ({ open, createProfile }) => {
    const kid = await createProfile('Searcher', 'kid');
    const { page } = await open('/music/search', { profileId: kid.id });
    await search(page, 'yuki');
    await until(async () => (await songs(page, TIDAL).count()) === 4, { message: "the kid's songs" });
    await group(page, TIDAL).getByText('3 hidden').waitFor();
    for (const name of ['Afterparty', 'Bubblegum Static', 'Supercut']) {
      assert.equal(await page.locator('.songgroup').getByText(name, { exact: true }).count(), 0, name);
    }

    await page.locator('button.profilechip').click();
    await page.locator('.sheet__item', { hasText: 'No profile' }).click();
    await assertAt(page, '/music', { level: 'Music', focus: false });
    await page.getByRole('button', { name: 'Search songs' }).click();
    await assertAt(page, '/music/search', { level: 'Search songs' });
    assert.equal(await queryBox(page).inputValue(), '');
    assert.equal(await page.locator('.songgroup').count(), 0);
    await page.goBack();
    await assertAt(page, '/music', { level: 'Music' });
    await page.goForward();
    await assertAt(page, '/music/search');
    assert.equal(await page.locator('.songgroup').count(), 0);
  });

  scenario('a song that passes its check appears at the end of its group by itself', async ({ open, createProfile }) => {
    const kid = await createProfile('Waiter', 'kid');
    let checked = false;
    const { page } = await open('/music/search', {
      profileId: kid.id,
      before: (fresh) =>
        replyFor(fresh, TIDAL, () =>
          checked
            ? answer(TIDAL, songsFrom(TIDAL, 1, 3), { next: 4, hidden: 1, checking: 0 })
            : answer(TIDAL, [song(TIDAL, 2), song(TIDAL, 3)], { next: 4, hidden: 0, checking: 2 }),
        ),
    });
    await search(page, 'night');
    await group(page, TIDAL).getByText('Checking 2…').waitFor();
    checked = true;
    await page.evaluate(async () => (await import('/js/store.js')).store.emit('verdicts', 2));
    await group(page, TIDAL).getByText('1 hidden').waitFor();
    assert.deepEqual(await titles(page, TIDAL), ['Night Song 2', 'Night Song 3', 'Night Song 1']);
  });

  const nobody = { 'x-heos-profile': '' };
  const savedSearches = async (profileId) => (await (await fetch(`${BASE}/api/searches`, { headers: profileId ? { 'x-heos-profile': profileId } : nobody })).json()).searches;
  const saveSearch = async (profileId, search) => {
    const response = await fetch(`${BASE}/api/searches`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-heos-profile': profileId },
      body: JSON.stringify({ sources: null, ...search }),
    });
    assert.equal(response.status, 201);
    return (await response.json()).search;
  };
  const savedRow = (page, name) => page.locator('.savedsearches .row').filter({ has: page.locator('.row__title').getByText(name, { exact: true }) });
  const nameBox = (page) => page.locator('.sheet').getByLabel('Name', { exact: true });

  scenario('a search is saved by name, and opened again from another device', async ({ open, createProfile }) => {
    const { id: profileId } = await createProfile('Keeper', 'adult');
    const { page, errors } = await open('/music/search', { profileId });
    const save = page.getByRole('button', { name: 'Save search' });
    await page.getByRole('checkbox', { name: 'Tidal' }).waitFor();
    assert.equal(await save.count(), 0, 'there is nothing to save yet');
    for (const name of ['Local Music', 'Playlists', 'History', 'Amazon Music']) await page.getByRole('checkbox', { name, exact: true }).uncheck();
    await search(page, 'night');
    await finished(page);

    await save.click();
    assert.equal(await nameBox(page).inputValue(), 'night');
    await assertButtons(page, nameBox(page), ['Save'], ['', '   ', 'x'.repeat(129)], false);
    await nameBox(page).fill('Late nights');
    await sheetButton(page, 'Save').click();
    await page.locator('.toast', { hasText: 'Saved Late nights' }).waitFor();
    await sheetClosed(page);
    const [saved, ...others] = await savedSearches(profileId);
    assert.deepEqual([saved, others], [{ id: saved.id, name: 'Late nights', query: 'night', sources: [{ sid: TIDAL, name: 'Tidal' }] }, []]);

    // The same profile on another device.
    const { page: other, requests } = await open('/music/search', { profileId });
    await savedRow(other, 'Late nights').getByRole('button').first().click();
    const address = `/music/search?saved=${saved.id}`;
    await assertAt(other, address, { level: 'Late nights' });
    await finished(other);
    assert.ok((await titles(other, TIDAL)).includes('Night Bus'));
    assert.equal(await queryBox(other).inputValue(), 'night');
    assert.deepEqual(new Set(searches(requests).map((params) => Number(params.get('sid')))), new Set([TIDAL]));
    assert.equal(await other.title(), 'Search songs · HEOS', 'its name stays private');

    const before = searches(requests).length;
    await other.reload({ waitUntil: 'networkidle' });
    await assertAt(other, address, { level: 'Late nights' });
    await finished(other);
    assert.ok(searches(requests).length > before, 'it runs again');
    assert.ok((await titles(other, TIDAL)).includes('Night Bus'));
    await other.goBack();
    await assertAt(other, '/music/search', { level: 'Search songs' });
    assert.deepEqual(errors, []);
  });

  scenario('a saved search is renamed and deleted, with only valid names', async ({ open, createProfile }) => {
    const { id: profileId } = await createProfile('Tidy', 'adult');
    await saveSearch(profileId, { name: 'Night', query: 'night' });
    await saveSearch(profileId, { name: 'Other', query: 'other' });
    let refuse = false;
    const { page } = await open('/music/search', {
      profileId,
      before: (fresh) =>
        fresh.route('**/api/searches', (route) =>
          refuse && route.request().method() === 'POST' ? route.fulfill({ status: 400, json: { error: 'Disk is full' } }) : route.continue(),
        ),
    });
    const options = (name) => savedRow(page, name).getByRole('button', { name: `Options for ${name}` });

    await options('Other').click();
    await sheetButton(page, 'Rename').click();
    assert.equal(await nameBox(page).inputValue(), 'Other');
    await assertButtons(page, nameBox(page), ['Rename'], ['', ' ', 'Other', 'NIGHT'], false);
    await assertButtons(page, nameBox(page), ['Rename'], ['OTHER'], true);
    await sheetButton(page, 'Rename').click();
    await savedRow(page, 'OTHER').waitFor();

    await search(page, 'night');
    await finished(page);
    await page.getByRole('button', { name: 'Save search' }).click();
    assert.equal(await nameBox(page).inputValue(), 'night (2)', 'the query is taken as a name');
    await assertButtons(page, nameBox(page), ['Save'], ['night'], false);
    await nameBox(page).fill('Mine');
    refuse = true;
    await sheetButton(page, 'Save').click();
    await page.locator('.toast', { hasText: 'Disk is full' }).waitFor();
    assert.equal(await nameBox(page).inputValue(), 'Mine', 'a refused save keeps what was typed');
    refuse = false;
    await until(() => sheetButton(page, 'Save').isEnabled(), { message: 'the form to be ready again' });
    await sheetButton(page, 'Save').click();
    await sheetClosed(page);
    assert.equal((await savedSearches(profileId)).find(({ name }) => name === 'Mine').sources, null, 'every source, also later ones');

    await page.locator('.savedsearches summary').click();
    await options('OTHER').click();
    await sheetButton(page, 'Delete').click();
    await sheetButton(page, 'Delete OTHER').click();
    await savedRow(page, 'OTHER').waitFor({ state: 'detached' });
    assert.deepEqual((await savedSearches(profileId)).map(({ name }) => name), ['Mine', 'Night']);
  });

  scenario("a saved search names sources that are gone, and is nobody else's", async ({ open, createProfile }) => {
    const owner = await createProfile('Owner', 'adult');
    const other = await createProfile('Other', 'kid');
    const { id } = await saveSearch(owner.id, { name: 'Old', query: 'night', sources: [{ sid: -99, name: 'Attic NAS' }, { sid: TIDAL, name: 'Tidal' }] });
    const { page } = await open(`/music/search?saved=${id}`, { profileId: owner.id });
    await page.getByText('Not searched, because it is not available now: Attic NAS').waitFor();
    await finished(page);
    assert.ok((await titles(page, TIDAL)).includes('Night Bus'));
    await upArrow(page).click();
    await assertAt(page, '/music', { level: 'Music' });

    for (const [address, profileId] of [[`/music/search?saved=${id}`, other.id], ['/music/search?saved=nonsense', owner.id]]) {
      const { page: refused, requests } = await open(address, { profileId });
      await refused.locator('.toast', { hasText: 'That saved search no longer exists' }).waitFor();
      await assertAt(refused, '/music/search', { level: 'Search songs' });
      assert.equal(await savedRow(refused, 'Old').count(), profileId === owner.id ? 1 : 0);
      assert.deepEqual(searches(requests), []);
      await upArrow(refused).click();
      await assertAt(refused, '/music', { level: 'Music' });
    }
  });
});

describe('a receiver that is slow to report its queue', () => {
  /** Open the app with the queue request for each room held until the test answers it. */
  async function openWithHeldQueue() {
    const page = await browser.newPage({ viewport: { width: 430, height: 900 } });
    const held = [];
    await page.route(/\/api\/players\/[^/]+\/queue\?/, (route) => held.push(route));
    await page.goto(BASE);
    await page.locator('.tabbar').waitFor();
    await page.locator('.tab[data-tab="now"]').click();
    await page.getByRole('button', { name: 'Show queue' }).click();
    await until(() => held.length > 0, { message: 'the queue request' });
    return { page, held };
  }
  const answer = (route, song) =>
    route.fulfill({ json: { items: [{ qid: 1, song, artist: 'A', album: 'B' }], start: 0, returned: 1, total: 1 } });

  test('the view says it is loading, not that the queue is empty', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, held } = await openWithHeldQueue();
    try {
      const screen = page.locator('#screen-now');
      await screen.getByText('Loading the queue…').waitFor();
      assert.equal(await screen.getByText('Queue is empty').count(), 0);
      for (const route of held) await answer(route, 'Slow Song');
      await screen.getByText('Slow Song').waitFor();
      assert.equal(await screen.getByText('Loading the queue…').count(), 0);
    } finally {
      await page.close();
    }
  });

  test('a queue that cannot be loaded says so, and can be tried again', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, held } = await openWithHeldQueue();
    try {
      const screen = page.locator('#screen-now');
      for (const route of held.splice(0)) await route.fulfill({ status: 500, json: { error: 'Timed out' } });
      await screen.getByText('Could not load the queue').waitFor();
      await screen.getByRole('button', { name: 'Try again' }).click();
      await screen.getByText('Loading the queue…').waitFor();
      await until(() => held.length > 0, { message: 'the second request' });
      for (const route of held) await answer(route, 'Second Try');
      await screen.getByText('Second Try').waitFor();
    } finally {
      await page.close();
    }
  });

  test('a late answer for one room does not show up in another', async (t) => {
    if (!browser) return t.skip('no Chromium available');
    const { page, held } = await openWithHeldQueue();
    try {
      const screen = page.locator('#screen-now');
      const before = held.splice(0);
      await page.getByRole('button', { name: 'Change room' }).click();
      await page.locator('.sheet').getByRole('button', { name: /Kitchen/ }).click();
      await until(() => held.length > 0, { message: 'the request for the other room' });
      for (const route of held) await answer(route, 'Kitchen Song');
      await screen.getByText('Kitchen Song').waitFor();
      for (const route of before) await answer(route, 'Living Room Song');
      await page.waitForTimeout(300);
      assert.equal(await screen.getByText('Living Room Song').count(), 0);
      assert.equal(await screen.getByText('Kitchen Song').count(), 1);
    } finally {
      await page.close();
    }
  });
});

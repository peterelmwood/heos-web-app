/**
 * Announcement tests.
 *
 * The orchestration tests run the real Announcer against the device simulator
 * over real sockets: the simulator fetches each clip over HTTP from the real
 * router exactly as a speaker would, so "the room got its music back" is
 * observed on the device rather than inferred from calls we made.
 */

import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';

import { Announcer } from '../server/announce/announcer.js';
import { ClipStore } from '../server/announce/clips.js';
import { Tts, normaliseText, placeholderSpeech } from '../server/announce/tts.js';
import { encodeWav, parseWav, sniffAudio } from '../server/announce/wav.js';
import { createAnnounceRouter } from '../server/api/announce.js';
import { apiErrorHandler } from '../server/api/routes.js';
import { HeosClient, ADD_CRITERIA, SOURCE_IDS } from '../server/heos/client.js';
import { MockHeosDevice } from '../server/heos/mock/device.js';
import { until, withServer } from './helpers.js';

/** A WAV of silence, `seconds` long. */
const silence = (seconds, sampleRate = 8000) => encodeWav(new Int16Array(Math.round(seconds * sampleRate)), sampleRate);

// ------------------------------------------------------------------ audio

describe('wav', () => {
  test('a header round-trips through encode and parse', () => {
    const info = parseWav(silence(1.5, 22_050));
    assert.equal(info.sampleRate, 22_050);
    assert.equal(info.channels, 1);
    assert.equal(info.bitsPerSample, 16);
    assert.equal(info.durationMs, 1500);
  });

  test('a streamed header with no data size falls back to the file size', () => {
    const wav = silence(2);
    wav.writeUInt32LE(0xffffffff, 40);
    assert.equal(parseWav(wav).durationMs, 2000);
    // …including when only the first bytes of a larger file are in hand.
    assert.equal(parseWav(wav.subarray(0, 64), { totalBytes: wav.length }).durationMs, 2000);
  });

  test('extra chunks before the audio are skipped', () => {
    const wav = silence(1);
    const list = Buffer.concat([Buffer.from('LIST'), Buffer.from([5, 0, 0, 0]), Buffer.from('hello'), Buffer.from([0])]);
    const withList = Buffer.concat([wav.subarray(0, 36), list, wav.subarray(36)]);
    assert.equal(parseWav(withList).durationMs, 1000);
  });

  test('anything else is not a WAV', () => {
    assert.equal(parseWav(Buffer.from('<!doctype html><html></html>')), null);
    assert.equal(parseWav(Buffer.alloc(4)), null);
  });

  test('audio is recognised by content, not by what the client claims', () => {
    assert.equal(sniffAudio(silence(0.1)).kind, 'wav');
    assert.equal(sniffAudio(Buffer.concat([Buffer.from('ID3'), Buffer.alloc(20)])).contentType, 'audio/mpeg');
    assert.equal(sniffAudio(Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(20)])).kind, 'mp3');
    assert.equal(sniffAudio(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypM4A '), Buffer.alloc(8)])).kind, 'm4a');
    assert.equal(sniffAudio(Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(20)])).kind, 'flac');
    assert.equal(sniffAudio(Buffer.from('<script>alert(1)</script>')), null);
    assert.equal(sniffAudio(Buffer.from('#!/bin/sh\nrm -rf /\n')), null);
  });
});

// ----------------------------------------------------------------- speech

describe('speech', () => {
  test('text is tidied and bounded', () => {
    assert.equal(normaliseText('  Dinner\n\tis   ready \u0007 '), 'Dinner is ready');
    assert.throws(() => normaliseText('   '), (err) => err.statusCode === 400);
    assert.throws(() => normaliseText('x'.repeat(501)), (err) => err.statusCode === 400);
    assert.equal(normaliseText('x'.repeat(500)).length, 500);
  });

  test('the placeholder voice lasts about as long as the sentence', () => {
    const short = parseWav(placeholderSpeech('Hi')).durationMs;
    const long = parseWav(placeholderSpeech('Dinner is ready and everyone should come to the table')).durationMs;
    assert.ok(short > 300 && short < 1500, `short clip was ${short}ms`);
    assert.ok(long > short + 500, `long clip (${long}ms) should outlast short (${short}ms)`);
  });

  test('no engine means no speech — the placeholder is never used for real speakers', async () => {
    const tts = new Tts({ preference: 'auto', platform: 'linux', env: { PATH: '/nonexistent' } });
    assert.equal(await tts.engine(), null);
    await assert.rejects(() => tts.synthesize('hello'), (err) => err.statusCode === 503);

    const simulated = await tts.engine({ allowPlaceholder: true });
    assert.deepEqual(simulated, { id: 'tone', label: 'Placeholder chime', placeholder: true });

    assert.equal(await new Tts({ preference: 'none' }).engine({ allowPlaceholder: true }), null);
  });

  test('an engine is found on PATH and preferred per platform', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'heos-fake-bin-'));
    try {
      await writeFile(path.join(dir, 'espeak-ng'), '#!/bin/sh\n', { mode: 0o755 });
      await writeFile(path.join(dir, 'say'), '#!/bin/sh\n', { mode: 0o755 });
      const env = { PATH: dir };
      assert.equal((await new Tts({ platform: 'linux', env }).engine()).id, 'espeak');
      assert.equal((await new Tts({ platform: 'darwin', env }).engine()).id, 'say');
      // `say` exists only on macOS, whatever happens to be on PATH.
      assert.equal(await new Tts({ preference: 'say', platform: 'linux', env }).engine(), null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a custom command receives the text in a file and is never handed it as shell input', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'heos-tts-cmd-'));
    const script = path.join(dir, 'engine.mjs');
    const seen = path.join(dir, 'seen.txt');
    const canary = path.join(dir, 'pwned');
    await writeFile(
      script,
      `import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
       writeFileSync(${JSON.stringify(seen)}, readFileSync(process.env.HEOS_TTS_TEXT_FILE, 'utf8'));
       copyFileSync(${JSON.stringify(path.join(dir, 'voice.wav'))}, process.env.HEOS_TTS_OUTPUT);`,
    );
    await writeFile(path.join(dir, 'voice.wav'), silence(0.4));
    try {
      const tts = new Tts({ command: `"${process.execPath}" "${script}"` });
      assert.equal((await tts.engine()).id, 'command');

      // If the text reached a shell, this would create the canary file.
      const hostile = `Dinner"; touch ${canary}; echo "$(touch ${canary}) \`touch ${canary}\` -o /tmp/x`;
      const audio = await tts.synthesize(hostile);
      assert.equal(parseWav(audio).durationMs, 400);

      const { readFile } = await import('node:fs/promises');
      assert.equal((await readFile(seen, 'utf8')).trim(), hostile);
      await assert.rejects(() => access(canary), 'the announcement text must not be executed');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('an engine that fails or writes no audio is reported, not played', async () => {
    await assert.rejects(
      () => new Tts({ command: `"${process.execPath}" -e "process.exit(3)"` }).synthesize('hello'),
      /Speech engine failed/,
    );
    await assert.rejects(
      () => new Tts({ command: `"${process.execPath}" -e "0"` }).synthesize('hello'),
      /did not produce a playable WAV/,
    );
  });

  test('eSpeak NG produces real speech when it is installed', async (t) => {
    const tts = new Tts({ preference: 'espeak' });
    if (!(await tts.engine())) return t.skip('espeak-ng is not installed');
    const info = parseWav(await tts.synthesize('Dinner is ready'));
    assert.ok(info.durationMs > 400, `expected audible speech, got ${info.durationMs}ms`);
    assert.equal(info.bitsPerSample, 16);
  });
});

// ---------------------------------------------------------- orchestration

/**
 * A simulator, a client connected to it, and an Announcer whose clips are
 * served by the real router on a real port.
 */
async function harness({ tts, timings, baseUrl, device: deviceOptions } = {}) {
  const device = new MockHeosDevice({ tickMs: 40, ...deviceOptions });
  const { host, port } = await device.start();
  const client = new HeosClient({ host, port });
  await client.connect();
  await new Promise((resolve) => setTimeout(resolve, 50));

  // The slice of HeosManager the announcer uses, plus a tap for dropping events.
  const manager = new EventEmitter();
  manager.require = () => client;
  manager.dropEvent = () => false;
  client.on('event', (event) => {
    if (!manager.dropEvent(event)) manager.emit('heos-event', event);
  });

  const clips = new ClipStore();
  const app = express();
  let origin = null;
  const announcer = new Announcer({
    manager,
    clips,
    tts: tts ?? new Tts({ preference: 'tone' }),
    getBaseUrl: () => baseUrl ?? origin,
    isSimulated: () => true,
    timings: { stopConfirmMs: 120, endGraceMs: 600, startTimeoutMs: 1500, ...timings },
  });
  app.use(express.json());
  app.use('/api/announce', createAnnounceRouter(announcer, clips));
  app.use(apiErrorHandler);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;

  const players = await client.getPlayers();
  const pid = (name) => players.find((player) => player.name === name).pid;

  return {
    device,
    client,
    manager,
    clips,
    announcer,
    origin,
    pid,
    /** Start an announcement and wait until it has completely finished. */
    async announce(options) {
      await announcer.announceText({ text: 'Dinner is ready', ...options });
      await announcer.finished;
      return announcer.current;
    },
    async close() {
      await announcer.finished;
      await clips.dispose();
      await new Promise((resolve) => server.close(resolve));
      await client.close();
      await device.stop();
    },
  };
}

/** Put a room into "playing the first track of the first album". */
async function startMusic(h, room, { volume = 20 } = {}) {
  const pid = h.pid(room);
  const albums = await h.client.browse({ sid: SOURCE_IDS.LOCAL_MUSIC, cid: 'albums' });
  await h.client.addToQueue({
    pid,
    sid: SOURCE_IDS.LOCAL_MUSIC,
    cid: albums.items[0].cid,
    aid: ADD_CRITERIA.REPLACE_AND_PLAY,
  });
  await h.client.setVolume(pid, volume);
  return h.client.getPlayerState(pid);
}

describe('announcer', () => {
  /** @type {Awaited<ReturnType<typeof harness>>} */
  let h;
  before(async () => {
    h = await harness();
  });
  after(() => h.close());

  test('interrupts a playing room at the announcement volume, then resumes it at its own', async () => {
    const pid = h.pid('Living Room');
    const music = await startMusic(h, 'Living Room', { volume: 20 });

    const seen = [];
    const record = (update) => seen.push(update.phase);
    h.announcer.on('update', record);

    let during = null;
    const watch = (event) => {
      if (event.type === 'player_state_changed' && event.state === 'play' && Number(event.pid) === pid && !during) {
        during = h.client.getPlayerState(pid);
      }
    };
    h.manager.on('heos-event', watch);

    const started = Date.now();
    const result = await h.announce({ pids: [pid], volume: 55 });
    const elapsed = Date.now() - started;
    h.manager.off('heos-event', watch);
    h.announcer.off('update', record);

    // While it played: the clip, loud.
    const mid = await during;
    assert.match(mid.nowPlaying.mid, /\/api\/announce\/clips\/[0-9a-f-]+\.wav$/);
    assert.equal(mid.volume, 55);

    // Afterwards: the same track, at the old volume, playing again.
    const restored = await h.client.getPlayerState(pid);
    assert.equal(restored.state, 'play');
    assert.equal(restored.nowPlaying.song, music.nowPlaying.song);
    assert.equal(restored.volume, 20);

    assert.equal(result.phase, 'done');
    assert.deepEqual(result.targets.map((target) => target.status), ['done']);
    assert.deepEqual([...new Set(seen)], ['preparing', 'playing', 'restoring', 'done']);

    // Regression guard: switching source emits a stop *before* the clip
    // starts. Believing it would restore the room at once and cut the
    // announcement off, so the whole clip must have been allowed to play.
    assert.ok(elapsed >= result.durationMs, `finished after ${elapsed}ms, but the clip is ${result.durationMs}ms long`);
  });

  test('a room that was idle is left idle, with only its volume touched and put back', async () => {
    const pid = h.pid('Kitchen');
    const beforeState = await h.client.getPlayerState(pid);
    assert.equal(beforeState.state, 'stop');

    const result = await h.announce({ pids: [pid], volume: 70 });
    assert.equal(result.phase, 'done');

    const afterState = await h.client.getPlayerState(pid);
    assert.equal(afterState.state, 'stop', 'music must not start in a room that was silent');
    assert.equal(afterState.volume, beforeState.volume);
  });

  test('a paused room comes back paused on its own track, and stays muted if it was', async () => {
    const pid = h.pid('Living Room');
    const music = await startMusic(h, 'Living Room', { volume: 25 });
    await h.client.setPlayState(pid, 'pause');
    await h.client.setMute(pid, true);

    await h.announce({ pids: [pid], volume: 60 });

    const restored = await h.client.getPlayerState(pid);
    assert.equal(restored.state, 'pause');
    assert.equal(restored.nowPlaying.song, music.nowPlaying.song, 'the room should show its track, not the announcement');
    assert.equal(restored.volume, 25);
    assert.equal(restored.muted, true);
    await h.client.setMute(pid, false);
  });

  test('"keep current volume" changes no levels at all', async () => {
    const pid = h.pid('Patio');
    await h.client.setVolume(pid, 33);
    const levels = [];
    const watch = (event) => {
      if (event.type === 'player_volume_changed' && Number(event.pid) === pid) levels.push(event.level);
    };
    h.manager.on('heos-event', watch);
    await h.announce({ pids: [pid], volume: null });
    h.manager.off('heos-event', watch);
    assert.deepEqual(levels, []);
    assert.equal((await h.client.getPlayerState(pid)).volume, 33);
  });

  test('radio and line inputs are resumed the way each has to be', async () => {
    const pid = h.pid('Study');
    const stations = await h.client.browse({ sid: SOURCE_IDS.TUNEIN, cid: 'tunein:Music' });
    const station = stations.items[0];
    await h.client.addToQueue({ pid, sid: SOURCE_IDS.TUNEIN, mid: station.mid, name: station.name, isStation: true });

    await h.announce({ pids: [pid], volume: 40 });
    let restored = await h.client.getPlayerState(pid);
    assert.equal(restored.state, 'play');
    assert.equal(restored.nowPlaying.station, station.name);

    await h.client.playInput({ pid, input: 'inputs/aux_in_1' });
    await h.announce({ pids: [pid], volume: 40 });
    restored = await h.client.getPlayerState(pid);
    assert.equal(restored.state, 'play');
    assert.equal(restored.nowPlaying.mid, 'inputs/aux_in_1');
    await h.client.setPlayState(pid, 'stop');
  });

  test('"do not resume" restores levels but leaves the room stopped', async () => {
    const pid = h.pid('Living Room');
    await startMusic(h, 'Living Room', { volume: 20 });
    await h.announce({ pids: [pid], volume: 50, resume: false });
    const restored = await h.client.getPlayerState(pid);
    assert.equal(restored.state, 'stop');
    assert.equal(restored.volume, 20);
  });

  test('several rooms are announced to together and each is restored on its own terms', async () => {
    const living = h.pid('Living Room');
    const kitchen = h.pid('Kitchen');
    const patio = h.pid('Patio');
    const music = await startMusic(h, 'Living Room', { volume: 18 });
    await h.client.setVolume(kitchen, 12);

    const result = await h.announce({ pids: [living, kitchen, patio], volume: 45 });
    assert.deepEqual(result.targets.map((target) => [target.name, target.status]), [
      ['Living Room', 'done'],
      ['Kitchen', 'done'],
      ['Patio', 'done'],
    ]);

    const [a, b] = await Promise.all([h.client.getPlayerState(living), h.client.getPlayerState(kitchen)]);
    assert.equal(a.state, 'play');
    assert.equal(a.nowPlaying.song, music.nowPlaying.song);
    assert.equal(a.volume, 18);
    assert.equal(b.state, 'stop');
    assert.equal(b.volume, 12);
  });

  test('a grouped room announces through its leader, once, and every member gets its level back', async () => {
    const living = h.pid('Living Room');
    const kitchen = h.pid('Kitchen');
    await h.client.setGroup([living, kitchen]);
    await h.client.setVolume(living, 21);
    await h.client.setVolume(kitchen, 9);
    try {
      const plays = [];
      const watch = (event) => {
        if (event.type === 'player_state_changed' && event.state === 'play') plays.push(Number(event.pid));
      };
      h.manager.on('heos-event', watch);
      // Ask for the member only, and for both: either way it is one output.
      const result = await h.announce({ pids: [kitchen, living], volume: 50 });
      h.manager.off('heos-event', watch);

      assert.equal(result.targets.length, 1);
      assert.equal(result.targets[0].pid, living);
      assert.deepEqual(result.targets[0].rooms, ['Living Room', 'Kitchen']);
      assert.deepEqual([...new Set(plays)], [living], 'only the leader is told to play');

      assert.equal((await h.client.getPlayerState(living)).volume, 21);
      assert.equal((await h.client.getPlayerState(kitchen)).volume, 9);
    } finally {
      await h.client.setGroup([living]);
    }
  });

  test('a second announcement is refused while one is playing, and accepted after', async () => {
    const pid = h.pid('Patio');
    await h.announcer.announceText({ text: 'First', pids: [pid], volume: 30 });
    await assert.rejects(
      () => h.announcer.announceText({ text: 'Second', pids: [pid], volume: 30 }),
      (err) => err.statusCode === 409,
    );
    await h.announcer.finished;
    assert.equal((await h.announce({ pids: [pid], volume: 30 })).phase, 'done');
  });

  test('cancelling stops the clip and restores the room immediately', async () => {
    const pid = h.pid('Living Room');
    const music = await startMusic(h, 'Living Room', { volume: 22 });
    const long = 'word '.repeat(40);

    await h.announcer.announceText({ text: long, pids: [pid], volume: 60 });
    await until(() => h.announcer.current.targets[0].status === 'playing', { message: 'the clip to start' });
    const started = Date.now();
    const result = await h.announcer.cancel();

    assert.equal(result.phase, 'cancelled');
    assert.ok(Date.now() - started < 1500, 'cancel should not wait for the clip to finish');
    const restored = await h.client.getPlayerState(pid);
    assert.equal(restored.state, 'play');
    assert.equal(restored.nowPlaying.song, music.nowPlaying.song);
    assert.equal(restored.volume, 22);

    await assert.rejects(() => h.announcer.cancel(), (err) => err.statusCode === 409);
  });

  test('if someone starts other music during the announcement, it is left alone', async () => {
    const pid = h.pid('Living Room');
    await startMusic(h, 'Living Room', { volume: 20 });
    const albums = await h.client.browse({ sid: SOURCE_IDS.LOCAL_MUSIC, cid: 'albums' });
    const other = await h.client.browse({ sid: SOURCE_IDS.LOCAL_MUSIC, cid: albums.items[3].cid });

    await h.announcer.announceText({ text: 'word '.repeat(30), pids: [pid], volume: 50 });
    await until(() => h.announcer.current.targets[0].status === 'playing', { message: 'the clip to start' });
    await new Promise((resolve) => setTimeout(resolve, 250));
    await h.client.addToQueue({
      pid,
      sid: SOURCE_IDS.LOCAL_MUSIC,
      cid: albums.items[3].cid,
      aid: ADD_CRITERIA.REPLACE_AND_PLAY,
    });
    await h.announcer.finished;

    const now = await h.client.getPlayerState(pid);
    assert.equal(now.nowPlaying.song, other.items[0].name, 'the listener’s choice wins over our restore');
    assert.equal(now.state, 'play');
    assert.equal(now.volume, 20, 'levels are still put back');
  });

  test('recorded and uploaded audio is played as-is', async () => {
    const pid = h.pid('Patio');
    await h.announcer.announceAudio({ buffer: silence(0.5), label: 'Voice message', pids: [pid], volume: 35 });
    assert.equal(h.announcer.current.kind, 'audio');
    assert.equal(h.announcer.current.durationMs, 500);
    await h.announcer.finished;
    assert.equal(h.announcer.current.phase, 'done');
  });

  test('requests that cannot work are refused before any room is touched', async () => {
    const pid = h.pid('Patio');
    const refused = (options, status) =>
      assert.rejects(() => h.announcer.announceText({ text: 'Hello', pids: [pid], ...options }), (err) => err.statusCode === status);
    await refused({ pids: [] }, 400);
    await refused({ pids: [999] }, 400);
    await refused({ pids: [0] }, 400);
    await refused({ pids: [1.5] }, 400);
    await refused({ pids: [pid], volume: 101 }, 400);
    await refused({ pids: [pid], volume: 'loud' }, 400);
    await refused({ text: '   ' }, 400);
    await refused({ text: 'x'.repeat(501) }, 400);

    const audio = (buffer, status) =>
      assert.rejects(() => h.announcer.announceAudio({ buffer, pids: [pid] }), (err) => err.statusCode === status);
    await audio(Buffer.from('<html>not audio</html>'), 415);
    await audio(Buffer.alloc(0), 400);
    await audio(Buffer.concat([silence(0.1), Buffer.alloc(h.announcer.limits.maxAudioBytes)]), 413);

    assert.equal(h.announcer.busy, false, 'a refused request must not leave the announcer locked');
  });

  test('clips are served to speakers with the right type, support ranges, and nothing else is', async () => {
    const clip = await h.clips.add(silence(0.3), sniffAudio(silence(0.3)));
    const url = `${h.origin}/api/announce/clips/${clip.name}`;

    const full = await fetch(url);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-type'), 'audio/wav');
    assert.equal(full.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await full.arrayBuffer()).byteLength, clip.bytes);

    const range = await fetch(url, { headers: { range: 'bytes=0-43' } });
    assert.equal(range.status, 206);
    assert.equal((await range.arrayBuffer()).byteLength, 44);

    for (const name of ['nope.wav', '..%2F..%2Fetc%2Fpasswd', `${clip.name}%00.html`, clip.name.replace('.wav', '.mp3')]) {
      const response = await fetch(`${h.origin}/api/announce/clips/${name}`);
      assert.equal(response.status, 404, `${name} must not be served`);
    }

    h.clips.remove(clip.name);
    assert.equal((await fetch(url)).status, 404, 'a removed clip is gone');
  });
});

test('the simulator only fetches stream URLs it has been allowed to', async () => {
  // It runs inside the server process, so fetching whatever it is handed would
  // turn "play this URL" into a way to make the server request internal hosts.
  const hits = [];
  const target = http.createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { 'content-type': 'audio/wav' });
    res.end(silence(0.2));
  });
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${target.address().port}/internal/admin`;

  const device = new MockHeosDevice({ tickMs: 40, mayFetch: (candidate) => candidate.includes('/api/announce/clips/') });
  const { host, port } = await device.start();
  const client = new HeosClient({ host, port });
  await client.connect();
  try {
    const pid = (await client.getPlayers())[0].pid;
    await client.playUrl(pid, url);
    await until(async () => (await client.getPlayState(pid)) === 'play', { message: 'the stream to "play"' });
    assert.deepEqual(hits, [], 'a URL outside the allowed set must never be requested');

    // An allowed URL is fetched, as a speaker would.
    await client.playUrl(pid, `http://127.0.0.1:${target.address().port}/api/announce/clips/x.wav`);
    await until(() => hits.length === 1, { message: 'the allowed clip to be fetched' });
    assert.deepEqual(hits, ['/api/announce/clips/x.wav']);
  } finally {
    await client.close();
    await device.stop();
    await new Promise((resolve) => target.close(resolve));
  }
});

describe('announcer when the speaker misbehaves', () => {
  test('a speaker that cannot fetch the clip is reported as failed, and still restored', async () => {
    // Point the speakers at a port nothing listens on.
    const h = await harness({ baseUrl: 'http://127.0.0.1:9' });
    try {
      const pid = h.pid('Living Room');
      const music = await startMusic(h, 'Living Room', { volume: 20 });

      const result = await h.announce({ pids: [pid], volume: 60 });
      assert.equal(result.phase, 'failed');
      assert.equal(result.targets[0].status, 'failed');
      assert.match(result.targets[0].error, /Unable to play media/);

      const restored = await h.client.getPlayerState(pid);
      assert.equal(restored.volume, 20, 'a failed announcement must not leave the room loud');
      assert.equal(restored.state, 'play');
      assert.equal(restored.nowPlaying.song, music.nowPlaying.song);
    } finally {
      await h.close();
    }
  });

  test('a speaker that never says the clip ended still gets its room back', async () => {
    const h = await harness();
    try {
      const pid = h.pid('Living Room');
      const music = await startMusic(h, 'Living Room', { volume: 20 });
      // Swallow every "stopped" report: only the clip-length timer can end it.
      h.manager.dropEvent = (event) => event.type === 'player_state_changed' && event.state !== 'play';

      const started = Date.now();
      const result = await h.announce({ pids: [pid], volume: 60 });
      h.manager.dropEvent = () => false;
      const elapsed = Date.now() - started;

      assert.equal(result.phase, 'done');
      assert.ok(elapsed >= result.durationMs, 'it must not give up before the clip could have finished');
      assert.ok(elapsed < result.durationMs + 3000, `it should give up soon after, took ${elapsed}ms`);
      const restored = await h.client.getPlayerState(pid);
      assert.equal(restored.volume, 20);
      assert.equal(restored.nowPlaying.song, music.nowPlaying.song);
    } finally {
      await h.close();
    }
  });

  test('a speaker that never says the clip started is still timed and restored', async () => {
    const h = await harness({ timings: { startTimeoutMs: 300 } });
    try {
      const pid = h.pid('Kitchen');
      await h.client.setVolume(pid, 15);
      // No events at all for this player: the announcer is flying blind.
      h.manager.dropEvent = (event) => Number(event.pid) === pid;
      const result = await h.announce({ pids: [pid], volume: 60 });
      h.manager.dropEvent = () => false;
      assert.equal(result.phase, 'done');
      assert.equal((await h.client.getPlayerState(pid)).volume, 15);
    } finally {
      await h.close();
    }
  });

  test('a speaker that is slow to start is not mistaken for one that has finished', async () => {
    // Switching source reports the new stream and a stop straight away, then
    // spends a while fetching before it plays. That stop is not the clip
    // ending — however long the fetch takes.
    const h = await harness({ device: { bufferMs: 900 } });
    try {
      const pid = h.pid('Living Room');
      const music = await startMusic(h, 'Living Room', { volume: 20 });

      const timeline = [];
      h.manager.on('heos-event', (event) => {
        if (Number(event.pid) !== pid) return;
        if (event.type === 'player_state_changed') timeline.push(event.state);
        if (event.type === 'player_volume_changed' && event.level === 20) timeline.push('restored');
      });

      const started = Date.now();
      const result = await h.announce({ pids: [pid], volume: 60 });
      const elapsed = Date.now() - started;

      assert.equal(result.phase, 'done');
      assert.ok(
        timeline.indexOf('play') !== -1 && timeline.indexOf('play') < timeline.indexOf('restored'),
        `the clip must play before the room is restored; saw ${timeline.join(' → ')}`,
      );
      assert.ok(elapsed >= 900 + result.durationMs, `restored after ${elapsed}ms: before the clip could have played`);
      const restored = await h.client.getPlayerState(pid);
      assert.equal(restored.nowPlaying.song, music.nowPlaying.song);
      assert.equal(restored.volume, 20);
    } finally {
      await h.close();
    }
  });

  test('a clip still playing when we stop waiting for it is stopped, not left running', async () => {
    // An upload that does not state its length is given a ceiling. When that
    // expires the room is restored — which must include silencing the clip.
    const h = await harness({ timings: { unknownLengthLimitMs: 400, endGraceMs: 100 } });
    try {
      const pid = h.pid('Kitchen');
      await h.client.setVolume(pid, 15);
      // Looks like an MP3 to both sides; the simulator plays it for ~3 seconds.
      const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(48_000)]);

      await h.announcer.announceAudio({ buffer: mp3, pids: [pid], volume: 60, resume: false });
      assert.equal(h.announcer.current.durationMs, null);
      await h.announcer.finished;

      const after = await h.client.getPlayerState(pid);
      assert.equal(after.state, 'stop', 'the announcement must not carry on after it is reported finished');
      assert.equal(after.volume, 15);
    } finally {
      await h.close();
    }
  });

  test('a room listening to another room\'s line input goes back to that same input', async () => {
    const h = await harness();
    try {
      const kitchen = h.pid('Kitchen');
      const living = h.pid('Living Room');
      // The turntable is plugged into the Living Room; the Kitchen is listening to it.
      await h.client.playInput({ pid: kitchen, input: 'inputs/aux_in_1', sourcePid: living });
      const before = await h.client.getPlayerState(kitchen);
      assert.match(before.nowPlaying.station, /Living Room/);

      await h.announce({ pids: [kitchen], volume: 40 });

      const after = await h.client.getPlayerState(kitchen);
      assert.equal(after.state, 'play');
      assert.equal(after.nowPlaying.station, before.nowPlaying.station, 'not the Kitchen\'s own, silent, input');
    } finally {
      await h.close();
    }
  });

  test('speech that cannot be synthesised fails cleanly and frees the announcer', async () => {
    const h = await harness({ tts: new Tts({ command: `"${process.execPath}" -e "process.exit(1)"` }) });
    try {
      const pid = h.pid('Kitchen');
      await assert.rejects(() => h.announcer.announceText({ text: 'Hello', pids: [pid] }), /Speech engine failed/);
      assert.equal(h.announcer.current.phase, 'failed');
      assert.equal(h.announcer.busy, false);
      assert.equal((await h.client.getPlayerState(pid)).state, 'stop', 'the room was never interrupted');
    } finally {
      await h.close();
    }
  });
});

// ------------------------------------------------------------- over HTTP

test('the announcement API, through the real server', async () => {
  await withServer({ port: 3431 }, async ({ baseUrl }) => {
    const json = (method, url, body) =>
      fetch(`${baseUrl}${url}`, {
        method,
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
    const { players } = await (await json('GET', '/api/players')).json();
    const pid = players[0].pid;

    const info = await (await json('GET', '/api/announce')).json();
    assert.equal(info.capabilities.speech.available, true);
    assert.equal(info.current, null);

    // Validation errors are JSON with the right status.
    assert.equal((await json('POST', '/api/announce', { text: 'Hi', pids: [] })).status, 400);
    assert.equal((await json('POST', '/api/announce', { text: '', pids: [pid] })).status, 400);
    assert.equal((await json('DELETE', '/api/announce')).status, 409);

    // Speak, and watch it through to the end.
    const spoken = await json('POST', '/api/announce', { text: 'Dinner is ready', pids: [pid], volume: 40 });
    assert.equal(spoken.status, 202);
    assert.equal((await spoken.json()).announcement.text, 'Dinner is ready');
    assert.equal((await json('POST', '/api/announce', { text: 'Again', pids: [pid] })).status, 409);
    await until(async () => (await (await json('GET', '/api/announce')).json()).current.phase === 'done', {
      message: 'the spoken announcement to finish',
      timeout: 15_000,
    });

    // Raw audio upload, with options in the query string.
    const upload = (body, type, query = `pids=${pid}&volume=30&label=Voice%20message`) =>
      fetch(`${baseUrl}/api/announce/audio?${query}`, { method: 'POST', headers: { 'content-type': type }, body });
    const played = await upload(silence(0.4), 'audio/wav');
    assert.equal(played.status, 202);
    assert.equal((await played.json()).announcement.text, 'Voice message');
    // Stop it rather than wait: cancel is part of the contract too.
    const cancelled = await json('DELETE', '/api/announce');
    assert.equal(cancelled.status, 200);
    assert.equal((await cancelled.json()).announcement.phase, 'cancelled');

    assert.equal((await upload(Buffer.from('<html></html>'), 'audio/wav')).status, 415, 'the claimed type is not trusted');
    assert.equal((await upload(silence(0.2), 'text/plain')).status, 400, 'a non-audio request carries no audio');
    assert.equal((await upload(Buffer.alloc(11 * 1024 * 1024), 'audio/wav')).status, 413);
  });
});

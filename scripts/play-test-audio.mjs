#!/usr/bin/env node
/**
 * Play test audio in a room through a running copy of this app, and show what
 * the app and the speaker report while it plays.
 *
 * It uses the same announcement endpoints as the Announce tab, so the room is
 * put back the way it was afterwards. Nothing here talks to a speaker directly.
 *
 *   node scripts/play-test-audio.mjs --url http://localhost:3000 --list
 *   node scripts/play-test-audio.mjs --url http://localhost:3000 --volume 40
 *   node scripts/play-test-audio.mjs --url http://localhost:3000 --tone 5
 *
 * Run it with --help for every option.
 */

import { parseArgs } from 'node:util';

const USAGE = `Play test audio in a room and show what happens.

Usage: node scripts/play-test-audio.mjs [options]

  --url <address>    where the app is running
                     (default: the HEOS_WEB_URL variable, or http://localhost:3000)
  --room <name>      the room to play in; needed only when there are several
  --volume <0-100>   volume for the test (default 40); "keep" leaves the room's
                     own volume and mute alone
  --tone [seconds]   play a steady tone (default 5 seconds) in place of speech
  --text <words>     what to say (default: a sentence that starts with "Alpha"
                     and ends with "Omega", so a clipped start or end is easy to hear)
  --voice <id>       the voice to speak in, from --list (default: the server's own)
  --no-resume        do not resume the room's music afterwards
  --list             list the rooms, and the voices if there is a choice, and
                     stop; plays nothing
  --help             show this text
`;

const DEFAULT_TEXT = 'Alpha. This is a test announcement from the home speaker app. Omega.';
const FINAL_PHASES = new Set(['done', 'failed', 'cancelled']);
/** What to say when the app put the room back without seeing the clip play to the end. */
const OUTCOMES = {
  timeout: 'the app stopped waiting. The speaker never reported that the clip started, or never that it ended.',
  replaced: 'something else started playing in the room before the clip ended.',
  cancelled: 'the announcement was stopped before the clip ended.',
  skipped: 'the clip was not played in this room.',
  error: 'the speaker reported a playback error.',
};
const POLL_MS = 300;
/** How long past the clip's own length to keep watching before giving up. */
const PATIENCE_MS = 30_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A reason to stop that is meant for the person running the script: shown without a stack trace. */
class Stop extends Error {}

/**
 * Stop with a message. This throws rather than calling `process.exit`, which
 * on Windows can abort Node while a connection to the app is still closing.
 */
function quit(message) {
  throw new Stop(message);
}

function readOptions() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        url: { type: 'string' },
        room: { type: 'string' },
        volume: { type: 'string', default: '40' },
        tone: { type: 'boolean', default: false },
        text: { type: 'string', default: DEFAULT_TEXT },
        voice: { type: 'string' },
        'no-resume': { type: 'boolean', default: false },
        list: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
  } catch (err) {
    quit(`${err.message}\n\n${USAGE}`);
  }
  const { values, positionals } = parsed;
  if (values.help) return null;

  // "--tone 3" arrives as the flag plus one positional.
  const toneSeconds = values.tone ? Number(positionals[0] ?? 5) : null;
  if (toneSeconds !== null && !(toneSeconds > 0 && toneSeconds <= 60)) quit('--tone takes a length from 1 to 60 seconds');
  if (!values.tone && positionals.length) quit(`Unexpected "${positionals[0]}".\n\n${USAGE}`);

  if (values.tone && values.voice) quit('--voice only applies to speech, so it cannot be used with --tone');

  const keepVolume = values.volume.toLowerCase() === 'keep';
  const volume = keepVolume ? null : Number(values.volume);
  if (!keepVolume && !(Number.isInteger(volume) && volume >= 0 && volume <= 100)) {
    quit('--volume takes a whole number from 0 to 100, or "keep"');
  }

  const origin = (values.url ?? process.env.HEOS_WEB_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
  return { origin, room: values.room, volume, toneSeconds, text: values.text, voice: values.voice, resume: !values['no-resume'], list: values.list };
}

/** A WAV of a steady tone, faded at both ends so it does not click. */
function toneWav(seconds, { frequency = 440, sampleRate = 22_050, level = 0.5 } = {}) {
  const frames = Math.round(seconds * sampleRate);
  const fade = Math.round(0.02 * sampleRate);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + frames * 2, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16); // size of the format chunk
  header.writeUInt16LE(1, 20); // integer PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // bytes per second
  header.writeUInt16LE(2, 32); // bytes per frame
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(frames * 2, 40);

  const samples = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i += 1) {
    const envelope = Math.min(1, i / fade, (frames - 1 - i) / fade);
    const value = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * level * envelope;
    samples.writeInt16LE(Math.round(value * 32_767), i * 2);
  }
  return Buffer.concat([header, samples]);
}

/** Call the app's API. A refused connection or an error answer ends the script with the reason. */
async function api(origin, path, init) {
  let response;
  try {
    response = await fetch(`${origin}/api${path}`, init);
  } catch (err) {
    // For "localhost" Node tries two addresses and reports both failures with an empty message.
    quit(`Could not reach the app at ${origin}: ${err.cause?.message || err.cause?.code || err.message}`);
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) quit(`The app answered ${response.status} to ${path.split('?')[0]}: ${body.error ?? 'no reason given'}`);
  return body;
}

function chooseRoom(players, wanted) {
  const names = players.map((player) => player.name).join(', ');
  if (!players.length) quit('The app knows of no rooms. Is it connected to a speaker?');
  if (wanted) {
    const match = players.find((player) => player.name.toLowerCase() === wanted.toLowerCase());
    if (!match) quit(`There is no room called "${wanted}". Rooms: ${names}`);
    return match;
  }
  if (players.length > 1) quit(`There are several rooms; pick one with --room. Rooms: ${names}`);
  return players[0];
}

const describeRoom = (player) =>
  `${player.state}, volume ${player.volume}, ${player.muted ? 'muted' : 'not muted'}, playing: ${player.nowPlaying?.song || player.nowPlaying?.station || 'nothing'}`;

function startAnnouncement(origin, pid, { toneSeconds, text, voice, volume, resume }) {
  if (toneSeconds === null) {
    return api(origin, '/announce', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, voice, pids: [pid], volume, resume }),
    });
  }
  const query = new URLSearchParams({ pids: String(pid), label: 'Test tone', resume: String(resume) });
  if (volume !== null) query.set('volume', String(volume));
  return api(origin, `/announce/audio?${query}`, {
    method: 'POST',
    headers: { 'content-type': 'audio/wav' },
    body: toneWav(toneSeconds),
  });
}

/** Print every change in what the app and the room report until the announcement is over. */
async function watch(origin, pid, announcement) {
  const startedAt = Date.now();
  const deadline = startedAt + (announcement.durationMs ?? 60_000) + PATIENCE_MS;
  let last = '';
  let current = announcement;
  while (Date.now() < deadline) {
    const [status, room] = await Promise.all([api(origin, '/announce'), api(origin, `/players/${pid}`)]);
    if (status.current?.id === announcement.id) current = status.current;
    const target = current.targets?.[0];
    const line = `app: ${current.phase}${target?.error ? ` (${target.error})` : ''} | room: ${describeRoom(room)}`;
    if (line !== last) {
      console.log(`  +${((Date.now() - startedAt) / 1000).toFixed(1)}s  ${line}`);
      last = line;
    }
    if (FINAL_PHASES.has(current.phase)) return current;
    await sleep(POLL_MS);
  }
  return current;
}

async function main() {
  const options = readOptions();
  if (!options) {
    console.log(USAGE);
    return;
  }
  const status = await api(options.origin, '/status');
  console.log(`App at ${options.origin}: ${status.connected ? 'connected' : 'NOT connected'}${status.mode === 'mock' ? ' to the built-in simulator (no real speaker will play)' : ''}`);

  const { players } = await api(options.origin, '/players');
  if (options.list) {
    for (const player of players) console.log(`  ${player.name}`);
    const { speech } = (await api(options.origin, '/announce')).capabilities;
    if (speech.voices?.length) {
      console.log('Voices for --voice:');
      const width = Math.max(...speech.voices.map((voice) => voice.id.length));
      for (const voice of speech.voices) console.log(`  ${voice.id.padEnd(width)}  ${voice.label}`);
    }
    return;
  }

  const room = chooseRoom(players, options.room);
  const before = await api(options.origin, `/players/${room.pid}`);
  const what = options.toneSeconds === null ? `speech: "${options.text}"` : `a ${options.toneSeconds}-second tone`;
  const loudness = options.volume === null ? "the room's own volume" : `volume ${options.volume}`;
  console.log(`Room "${room.name}" before: ${describeRoom(before)}`);
  console.log(`Playing ${what} at ${loudness}`);

  const { announcement } = await startAnnouncement(options.origin, room.pid, options);
  console.log(`The clip is ${((announcement.durationMs ?? 0) / 1000).toFixed(1)} seconds long, silence at both ends included`);
  const result = await watch(options.origin, room.pid, announcement);

  const after = await api(options.origin, `/players/${room.pid}`);
  console.log(`Room "${room.name}" after:  ${describeRoom(after)}`);
  // "done" only means the room was put back. How the clip itself ended is the room's outcome.
  const outcome = result.targets?.[0]?.outcome;
  if (result.phase === 'done' && outcome === 'ended') {
    console.log('Result: the app reports that the clip played to the end.');
  } else if (result.phase === 'done' && outcome) {
    console.log(`Result: ${OUTCOMES[outcome] ?? `the clip did not play through (${outcome}).`}`);
    process.exitCode = 1;
  } else if (result.phase === 'done') {
    console.log('Result: the app reports the announcement as done, but this version of it does not say how the clip ended.');
  } else if (FINAL_PHASES.has(result.phase)) {
    console.log(`Result: ${result.phase}. ${result.error ?? result.targets?.[0]?.error ?? ''}`.trimEnd());
    process.exitCode = 1;
  } else {
    console.log(`Result: still "${result.phase}" when this script stopped watching.`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  if (!(err instanceof Stop)) throw err;
  console.error(err.message);
  process.exitCode = 1;
});

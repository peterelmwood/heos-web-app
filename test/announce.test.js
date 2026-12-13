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
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';

import { Announcer } from '../server/announce/announcer.js';
import { ClipStore } from '../server/announce/clips.js';
import { Tts, normaliseText, placeholderSpeech } from '../server/announce/tts.js';
import { parseEspeakVoices, parseSapiVoices, parseSayVoices, voicesInLanguage } from '../server/announce/voices.js';
import { encodeWav, padWav, parseWav, sniffAudio } from '../server/announce/wav.js';
import { createAnnounceRouter } from '../server/api/announce.js';
import { parseMsSetting, parseVoicesSetting } from '../server/config.js';
import { apiErrorHandler } from '../server/api/routes.js';
import { HeosClient, ADD_CRITERIA, SOURCE_IDS } from '../server/heos/client.js';
import { MockHeosDevice } from '../server/heos/mock/device.js';
import { projectRoot, stubSpeech, until, withServer } from './helpers.js';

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

/**
 * Build a WAV file by hand, for the shapes `encodeWav` does not make.
 *
 * @param {object} options
 * @param {Buffer} options.data the audio bytes
 * @param {number} [options.formatTag] 1 = PCM, 3 = float, 0xfffe = extensible
 * @param {number} [options.subFormat] for extensible: the format code in the GUID
 * @param {Buffer[]} [options.before] whole chunks to put between `fmt ` and `data`
 * @param {Buffer[]} [options.after] whole chunks to put after `data`
 * @param {number} [options.declaredSize] what the `data` header claims, if not the truth
 */
function rawWav({
  data,
  formatTag = 1,
  subFormat = 1,
  channels = 1,
  sampleRate = 1000,
  bitsPerSample = 16,
  before = [],
  after = [],
  declaredSize = data.length,
}) {
  const blockAlign = channels * Math.ceil(bitsPerSample / 8);
  const extensible = formatTag === 0xfffe;
  const fmt = Buffer.alloc(extensible ? 40 : 16);
  fmt.writeUInt16LE(formatTag, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(sampleRate, 4);
  fmt.writeUInt32LE(sampleRate * blockAlign, 8);
  fmt.writeUInt16LE(blockAlign, 12);
  fmt.writeUInt16LE(bitsPerSample, 14);
  if (extensible) {
    fmt.writeUInt16LE(22, 16); // cbSize
    fmt.writeUInt16LE(bitsPerSample, 18); // valid bits
    fmt.writeUInt32LE(0, 20); // channel mask
    fmt.writeUInt16LE(subFormat, 24); // first two bytes of the sub-format GUID
  }
  const chunk = (id, body, size = body.length) => {
    const header = Buffer.alloc(8);
    header.write(id, 0, 'latin1');
    header.writeUInt32LE(size, 4);
    return Buffer.concat([header, body, Buffer.alloc(body.length % 2)]);
  };
  const body = Buffer.concat([
    Buffer.from('WAVE'),
    chunk('fmt ', fmt),
    ...before,
    chunk('data', data, declaredSize),
    ...after,
  ]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'latin1');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

/** A `LIST` chunk with an odd-length body, so its pad byte is exercised too. */
const listChunk = () => Buffer.concat([Buffer.from('LIST'), Buffer.from([5, 0, 0, 0]), Buffer.from('hello'), Buffer.from([0])]);

/** Locate the `data` chunk body of a WAV the simple way, for assertions. */
function dataOf(wav) {
  let offset = 12;
  while (offset + 8 <= wav.length) {
    const id = wav.toString('latin1', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    if (id === 'data') return { start: offset + 8, size };
    offset += 8 + size + (size % 2);
  }
  throw new Error('no data chunk');
}

/** Distinct, non-silent bytes, so "the original is unchanged" means something. */
const ramp = (length) => Buffer.from(Array.from({ length }, (_, i) => 1 + (i % 120)));

describe('padWav', () => {
  test('no padding asked for: the very same buffer comes back', () => {
    const wav = silence(0.5);
    assert.equal(padWav(wav, { leadMs: 0, tailMs: 0 }), wav);
    assert.equal(padWav(wav), wav);
  });

  test('anything that is not a WAV comes back untouched', () => {
    const html = Buffer.from('<!doctype html><html></html>');
    const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64)]);
    assert.equal(padWav(html, { leadMs: 100, tailMs: 100 }), html);
    assert.equal(padWav(mp3, { leadMs: 100, tailMs: 100 }), mp3);
  });

  test('WAVs that are not integer PCM come back untouched', () => {
    const float = rawWav({ data: ramp(64), formatTag: 3, bitsPerSample: 32 });
    const adpcm = rawWav({ data: ramp(64), formatTag: 2, bitsPerSample: 4 });
    const extensibleFloat = rawWav({ data: ramp(64), formatTag: 0xfffe, subFormat: 3, bitsPerSample: 32 });
    for (const wav of [float, adpcm, extensibleFloat]) assert.equal(padWav(wav, { leadMs: 100, tailMs: 100 }), wav);
  });

  test('16-bit audio gains silent frames at both ends, and its own samples are untouched', () => {
    const audio = ramp(400); // 200 frames at 1 kHz = 200 ms
    const wav = rawWav({ data: audio });
    const original = Buffer.from(wav);
    const out = padWav(wav, { leadMs: 100, tailMs: 250 });

    assert.notEqual(out, wav);
    assert.deepEqual(wav, original, 'the input is not modified');
    const info = parseWav(out);
    assert.equal(info.dataBytes, 400 + 200 + 500);
    assert.equal(info.durationMs, 200 + 100 + 250);
    assert.equal(out.readUInt32LE(4), out.length - 8);

    const { start, size } = dataOf(out);
    assert.equal(size, 1100);
    assert.ok(out.subarray(start, start + 200).every((byte) => byte === 0), 'lead is silent');
    assert.deepEqual(out.subarray(start + 200, start + 600), audio, 'original samples follow, unchanged');
    assert.ok(out.subarray(start + 600, start + 1100).every((byte) => byte === 0), 'tail is silent');
  });

  test('8-bit silence is the mid-point, not zero', () => {
    const out = padWav(rawWav({ data: ramp(100), bitsPerSample: 8 }), { leadMs: 10, tailMs: 20 });
    const { start, size } = dataOf(out);
    assert.equal(size, 10 + 100 + 20);
    assert.ok(out.subarray(start, start + 10).every((byte) => byte === 0x80));
    assert.ok(out.subarray(start + 110, start + 130).every((byte) => byte === 0x80));
  });

  test('24-bit silence is zero, in whole 3-byte samples', () => {
    const out = padWav(rawWav({ data: ramp(300), bitsPerSample: 24 }), { leadMs: 10, tailMs: 10 });
    const { start, size } = dataOf(out);
    assert.equal(size, 30 + 300 + 30);
    assert.ok(out.subarray(start, start + 30).every((byte) => byte === 0));
    assert.equal(parseWav(out).durationMs, 100 + 20);
  });

  test('stereo silence is added in whole frames, so channels stay aligned', () => {
    const out = padWav(rawWav({ data: ramp(400), channels: 2 }), { leadMs: 25, tailMs: 25 });
    const { size } = dataOf(out);
    assert.equal(size, 25 * 4 + 400 + 25 * 4);
    assert.equal(size % 4, 0);
  });

  test('extensible PCM is padded like plain PCM', () => {
    const out = padWav(rawWav({ data: ramp(200), formatTag: 0xfffe, subFormat: 1 }), { leadMs: 50, tailMs: 50 });
    assert.equal(parseWav(out).durationMs, 100 + 100);
  });

  test('metadata chunks before and after the audio are kept byte for byte', () => {
    const audio = ramp(200);
    const wav = rawWav({ data: audio, before: [listChunk()], after: [listChunk()] });
    const out = padWav(wav, { leadMs: 50, tailMs: 50 });

    const { start, size } = dataOf(out);
    assert.equal(size, 100 + 200 + 100);
    const fmtAndList = dataOf(wav).start - 8;
    assert.deepEqual(out.subarray(12, fmtAndList), wav.subarray(12, fmtAndList), 'everything before data');
    assert.deepEqual(out.subarray(start + size), listChunk(), 'the chunk after data');
    assert.equal(out.readUInt32LE(4), out.length - 8);
  });

  test('a streamed header with no data size gets the real size', () => {
    for (const declaredSize of [0, 0xffffffff]) {
      const out = padWav(rawWav({ data: ramp(200), declaredSize }), { leadMs: 50, tailMs: 50 });
      assert.equal(dataOf(out).size, 100 + 200 + 100);
      assert.equal(parseWav(out).durationMs, 200);
      assert.equal(out.readUInt32LE(4), out.length - 8);
    }
  });

  test('a header claiming an absurd rate cannot make it allocate gigabytes', () => {
    // 46 bytes that claim 500 MHz: padding as asked would be 1.75 GB of silence.
    const hostile = rawWav({ data: Buffer.alloc(2), sampleRate: 500_000_000 });
    const started = Date.now();
    assert.equal(padWav(hostile, { leadMs: 750, tailMs: 1000 }), hostile);
    assert.ok(Date.now() - started < 100, 'it should refuse before allocating anything');
  });

  test('a header whose sizes do not agree with each other is left alone', () => {
    const wav = rawWav({ data: ramp(400) });
    wav.writeUInt16LE(3, 32); // block align: 3 bytes for 16-bit mono
    assert.equal(padWav(wav, { leadMs: 100, tailMs: 100 }), wav);

    const rate = rawWav({ data: ramp(400) });
    rate.writeUInt32LE(12_345, 28); // byte rate that is not sample rate × block align
    assert.equal(padWav(rate, { leadMs: 100, tailMs: 100 }), rate);
  });

  test('a result larger than maxBytes is not built', () => {
    const wav = rawWav({ data: ramp(400) }); // 1 kHz 16-bit: 2 bytes per ms
    assert.equal(padWav(wav, { leadMs: 500, tailMs: 500, maxBytes: 1000 }), wav);
    assert.notEqual(padWav(wav, { leadMs: 500, tailMs: 500, maxBytes: 4000 }), wav);
  });

  test('an odd-sized result gets its pad byte, and a following chunk stays aligned', () => {
    // 8-bit mono at 1 kHz: one byte per millisecond.
    const odd = padWav(rawWav({ data: ramp(2), bitsPerSample: 8 }), { leadMs: 1, tailMs: 0 });
    assert.equal(dataOf(odd).size, 3);
    assert.equal(odd.length % 2, 0);
    assert.equal(odd.readUInt32LE(4), odd.length - 8);

    // An odd original followed by a chunk: its old pad byte is dropped, not kept as audio.
    const wav = rawWav({ data: ramp(3), bitsPerSample: 8, after: [listChunk()] });
    const even = padWav(wav, { leadMs: 1, tailMs: 0 });
    const { start, size } = dataOf(even);
    assert.equal(size, 4);
    assert.deepEqual(even.subarray(start + 1, start + 4), ramp(3));
    assert.deepEqual(even.subarray(start + 4), listChunk());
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

// ----------------------------------------------------------------- voices

describe('reading the voices an engine has', () => {
  test('eSpeak NG: the language code is the id, and MBROLA voices, which need extra data, are left out', () => {
    const output = `Pty Language       Age/Gender VoiceName          File                 Other Languages
 2  en-gb           --/M      English_(Great_Britain) gmw/en               (en 2)
 2  en-us           --/M      English_(America)  gmw/en-US            (en 3)
 5  en-us          30/F      us-mbrola-1        mb/mb-us1            (en 7)
 5  en-029          --/M      English_(Caribbean) gmw/en-029           (en 10)
`;
    assert.deepEqual(parseEspeakVoices(output), [
      { id: 'en-gb', label: 'English (Great Britain)', language: 'en-gb' },
      { id: 'en-us', label: 'English (America)', language: 'en-us' },
      { id: 'en-029', label: 'English (Caribbean)', language: 'en-029' },
    ]);
  });

  test('macOS: names may hold spaces and brackets', () => {
    const output = `Alex                en_US    # Most people recognize me by my voice.
Bad News            en_US    # The light you see at the end of the tunnel is the headlamp.
Eddy (English (UK)) en_GB    # Hello! My name is Eddy.
Amélie              fr_CA    # Bonjour! Je m’appelle Amélie.
`;
    assert.deepEqual(parseSayVoices(output), [
      { id: 'Alex', label: 'Alex', language: 'en_US' },
      { id: 'Bad News', label: 'Bad News', language: 'en_US' },
      { id: 'Eddy (English (UK))', label: 'Eddy (English (UK))', language: 'en_GB' },
      { id: 'Amélie', label: 'Amélie', language: 'fr_CA' },
    ]);
  });

  test('Windows: a name and a culture per line', () => {
    assert.deepEqual(parseSapiVoices('Microsoft David Desktop\ten-US\r\nMicrosoft Hazel Desktop\ten-GB\r\n'), [
      { id: 'Microsoft David Desktop', label: 'Microsoft David Desktop', language: 'en-US' },
      { id: 'Microsoft Hazel Desktop', label: 'Microsoft Hazel Desktop', language: 'en-GB' },
    ]);
  });

  test('empty or unrecognisable output gives no voices rather than nonsense', () => {
    for (const parse of [parseEspeakVoices, parseSayVoices, parseSapiVoices]) {
      for (const output of ['', '\n\n', 'command not found', 'Pty Language       Age/Gender VoiceName          File\n', '\t\n']) {
        assert.deepEqual(parse(output), [], `${parse.name} on ${JSON.stringify(output)}`);
      }
    }
  });

  test('only voices in the given language are kept, whatever the region or spelling, and each once', () => {
    const voices = [
      { id: 'a', label: 'A', language: 'en_US' },
      { id: 'b', label: 'B', language: 'EN-gb' },
      { id: 'b', label: 'B again', language: 'en' },
      { id: 'c', label: 'C', language: 'enm' },
      { id: 'd', label: 'D', language: 'de-DE' },
    ];
    assert.deepEqual(voicesInLanguage(voices, 'en-AU'), [
      { id: 'a', label: 'A' },
      { id: 'b', label: 'B' },
    ]);
    assert.deepEqual(voicesInLanguage(voices, 'sv'), []);
  });
});

describe('choosing a voice', () => {
  const VOICES = [
    { id: 'amy', label: 'Amy' },
    { id: 'joe', label: 'Joe' },
  ];
  let stub;
  let command;
  /** A directory to put on PATH, holding a pretend `espeak-ng`. */
  let dir;
  before(async () => {
    stub = await stubSpeech();
    command = stub.command;
    dir = await mkdtemp(path.join(tmpdir(), 'heos-fake-bin-'));
    await writeFile(path.join(dir, 'espeak-ng'), '', { mode: 0o755 });
  });
  after(async () => {
    await stub.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  test('a custom command is given the chosen voice, and the configured one when none is chosen', async () => {
    const tts = new Tts({ command, voice: 'amy', voices: VOICES });
    await tts.synthesize('hello', { voice: 'joe' });
    assert.equal(await stub.spokenBy(), 'joe');
    await tts.synthesize('hello');
    assert.equal(await stub.spokenBy(), 'amy', 'one choice must not stick to the next announcement');
  });

  test('configured voices are offered as they are; a custom command without any offers none', async () => {
    assert.deepEqual(await new Tts({ command, voices: VOICES }).voices(), VOICES);
    assert.deepEqual(await new Tts({ command }).voices(), []);
  });

  test('one voice is no choice, and neither is the placeholder chime or having no engine', async () => {
    assert.deepEqual(await new Tts({ command, voices: VOICES.slice(0, 1) }).voices(), []);
    assert.deepEqual(await new Tts({ preference: 'tone', voices: VOICES }).voices(), []);
    assert.deepEqual(await new Tts({ preference: 'none', voices: VOICES }).voices(), []);
  });

  test('an engine is asked for its voices once, however many callers want them', async () => {
    let asked = 0;
    const list = async () => {
      asked += 1;
      return [...VOICES.map((voice) => ({ ...voice, language: 'en-GB' })), { id: 'eva', label: 'Eva', language: 'de-DE' }];
    };
    const tts = new Tts({ preference: 'espeak', platform: 'linux', language: 'en-US', env: { PATH: dir }, listVoices: list });
    assert.deepEqual(await Promise.all([tts.voices(), tts.voices()]), [VOICES, VOICES]);
    assert.deepEqual(await tts.voices(), VOICES);
    assert.equal(asked, 1);
  });

  test('an engine that cannot list its voices offers none, says so once, and is asked again later', async () => {
    let asked = 0;
    const list = async () => {
      asked += 1;
      if (asked === 1) throw new Error('not today');
      return VOICES.map((voice) => ({ ...voice, language: 'en' }));
    };
    const tts = new Tts({
      preference: 'espeak', platform: 'linux', language: 'en', env: { PATH: dir }, listVoices: list, listRetryMs: 150,
    });
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      assert.deepEqual(await tts.voices(), []);
      assert.deepEqual(await tts.voices(), [], 'the page polls, so a failure must not be retried at once');
      assert.equal(asked, 1);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /not today/);
      assert.equal((await until(async () => (await tts.voices()).length, { message: 'the retry' })), 2);
    } finally {
      console.warn = original;
    }
  });

  test('Windows lists its voices, and reports one it does not have rather than using another', async (t) => {
    const tts = new Tts({ preference: 'sapi', language: 'en' });
    if (!(await tts.engine())) return t.skip('Windows speech is not available');
    const voices = await tts.voices();
    if (voices.length < 2) return t.skip('fewer than two English voices are installed');
    const [first, second] = await Promise.all(voices.slice(0, 2).map((voice) => tts.synthesize('Dinner is ready', { voice: voice.id })));
    assert.ok(!first.equals(second), 'two voices should not sound the same');
    await assert.rejects(() => tts.synthesize('hello', { voice: 'Nobody' }), /voice "Nobody" is not installed/);
  });

  test('eSpeak NG lists its voices, and they sound different, when it is installed', async (t) => {
    const tts = new Tts({ preference: 'espeak', language: 'en' });
    if (!(await tts.engine())) return t.skip('espeak-ng is not installed');
    const ids = (await tts.voices()).map((voice) => voice.id);
    assert.ok(ids.includes('en-gb') && ids.includes('en-us'), `got ${ids}`);
    const [british, american] = await Promise.all(['en-gb', 'en-us'].map((voice) => tts.synthesize('Dinner after the dance', { voice })));
    assert.ok(!british.equals(american), 'two voices should not sound the same');
  });
});

// ---------------------------------------------------------- orchestration

/**
 * A simulator, a client connected to it, and an Announcer whose clips are
 * served by the real router on a real port.
 */
async function harness({ tts, timings, baseUrl, limits, log, device: deviceOptions } = {}) {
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
    limits,
    log,
    // Padding is off unless a test asks for it: the timing tests below are
    // about waiting and restoring, and should not each sit through 1.75 s of
    // silence. The padding tests switch it on and assert on it deliberately.
    timings: { stopConfirmMs: 120, endGraceMs: 600, startTimeoutMs: 1500, leadMs: 0, tailMs: 0, ...timings },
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

  test('recorded and uploaded audio is played as sent when padding is off', async () => {
    // This harness pads nothing (see `harness`), so the clip is exactly the
    // upload; "announcement padding" below covers the padded case.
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

// ------------------------------------------------------- silence padding

/** The clip most recently stored, and its bytes as the speaker would get them. */
async function latestClip(h) {
  const clip = [...h.clips.clips.values()].at(-1);
  const response = await fetch(`${h.origin}/api/announce/clips/${clip.name}`);
  assert.equal(response.status, 200);
  return { clip, bytes: Buffer.from(await response.arrayBuffer()) };
}

/** How many bytes of a WAV's audio `ms` milliseconds of it take up. */
function bytesFor(wav, ms) {
  const info = parseWav(wav);
  return Math.round((info.sampleRate * ms) / 1000) * info.channels * (info.bitsPerSample / 8);
}

describe('announcement padding', () => {
  const LEAD = 200;
  const TAIL = 300;
  let h;
  before(async () => {
    h = await harness({ timings: { leadMs: LEAD, tailMs: TAIL } });
  });
  after(() => h.close());

  test('a spoken announcement is padded, and its length and timers include the silence', async () => {
    const pid = h.pid('Kitchen');
    const bare = parseWav(placeholderSpeech('Hello there')).durationMs;

    const started = Date.now();
    await h.announcer.announceText({ text: 'Hello there', pids: [pid], volume: 26 });
    assert.ok(Math.abs(h.announcer.current.durationMs - (bare + LEAD + TAIL)) <= 1, `got ${h.announcer.current.durationMs}ms`);
    await h.announcer.finished;
    const elapsed = Date.now() - started;

    assert.equal(h.announcer.current.phase, 'done');
    assert.ok(elapsed >= h.announcer.current.durationMs, `restored after ${elapsed}ms, before the padded clip could finish`);
  });

  test('both ends of every clip a speaker fetches are silent, announcement after announcement', async () => {
    const pid = h.pid('Living Room');
    for (const text of ['Hello there', 'Hello again']) {
      const result = await h.announce({ text, pids: [pid], volume: 26 });
      assert.equal(result.phase, 'done');

      const { bytes } = await latestClip(h);
      const { start, size } = dataOf(bytes);
      const lead = bytesFor(bytes, LEAD);
      const tail = bytesFor(bytes, TAIL);
      assert.ok(bytes.subarray(start, start + lead).every((byte) => byte === 0), 'the start is silent');
      assert.ok(bytes.subarray(start + size - tail, start + size).every((byte) => byte === 0), 'the end is silent');
      assert.ok(bytes.subarray(start + lead, start + size - tail).some((byte) => byte !== 0), 'the speech is in between');
    }
  });

  test('a recorded or uploaded WAV is padded the same way, its own audio untouched', async () => {
    const audio = ramp(1000); // 16-bit mono at 1 kHz: 500 ms
    await h.announcer.announceAudio({ buffer: rawWav({ data: audio }), label: 'Voice message', pids: [h.pid('Patio')], volume: 35 });
    assert.equal(h.announcer.current.durationMs, 500 + LEAD + TAIL);

    const { bytes } = await latestClip(h);
    const { start } = dataOf(bytes);
    const lead = bytesFor(bytes, LEAD);
    assert.deepEqual(bytes.subarray(start + lead, start + lead + audio.length), audio);
    await h.announcer.finished;
    assert.equal(h.announcer.current.phase, 'done');
  });

  test('formats that cannot be padded are played exactly as sent', async () => {
    const pid = h.pid('Patio');
    const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(48_000)]);
    const float = rawWav({ data: ramp(4000), formatTag: 3, bitsPerSample: 32 });

    for (const [buffer, durationMs] of [
      [mp3, null],
      [float, 1000],
    ]) {
      await h.announcer.announceAudio({ buffer, pids: [pid], volume: 30, resume: false });
      assert.equal(h.announcer.current.durationMs, durationMs);
      const { clip, bytes } = await latestClip(h);
      assert.equal(clip.bytes, buffer.length);
      assert.deepEqual(bytes, buffer);
      await h.announcer.cancel();
    }
  });
});

describe('announcement padding limits and defaults', () => {
  test('an upload at the size limit is still accepted, even though padding makes it larger', async () => {
    const wav = silence(0.25);
    const h = await harness({ limits: { maxAudioBytes: wav.length }, timings: { leadMs: 200, tailMs: 300 } });
    try {
      await h.announcer.announceAudio({ buffer: wav, pids: [h.pid('Kitchen')], volume: 30 });
      const { clip } = await latestClip(h);
      assert.ok(clip.bytes > wav.length, 'the stored clip is padded');
      await h.announcer.finished;
      assert.equal(h.announcer.current.phase, 'done');
    } finally {
      await h.close();
    }
  });

  test('cancelling during the lead silence restores the room at once', async () => {
    const h = await harness({ timings: { leadMs: 1500, tailMs: 0 } });
    try {
      const pid = h.pid('Living Room');
      await startMusic(h, 'Living Room', { volume: 22 });
      await h.announcer.announceText({ text: 'Hello there', pids: [pid], volume: 60 });
      await until(() => h.announcer.current.targets[0].status === 'playing', { message: 'the clip to start' });

      const started = Date.now();
      const result = await h.announcer.cancel();
      assert.equal(result.phase, 'cancelled');
      assert.ok(Date.now() - started < 1000, 'cancel should not wait out the silence');
      assert.equal((await h.client.getPlayerState(pid)).volume, 22);
    } finally {
      await h.close();
    }
  });

  test('with padding set to zero, the clip is exactly what was sent', async () => {
    const h = await harness({ timings: { leadMs: 0, tailMs: 0 } });
    try {
      const wav = rawWav({ data: ramp(500) });
      await h.announcer.announceAudio({ buffer: wav, pids: [h.pid('Kitchen')], volume: 30 });
      assert.deepEqual((await latestClip(h)).bytes, wav);
      await h.announcer.finished;
    } finally {
      await h.close();
    }
  });

  test('out of the box, clips get 750 ms of silence before and 1000 ms after', async () => {
    // Just enough of a HEOS connection to get as far as preparing the clip.
    const client = {
      getPlayers: async () => [{ pid: 1, name: 'Den' }],
      getGroups: async () => [],
      getPlayerState: async () => {
        throw new Error('not connected');
      },
    };
    const clips = new ClipStore();
    const announcer = new Announcer({
      manager: Object.assign(new EventEmitter(), { require: () => client }),
      clips,
      tts: new Tts({ preference: 'tone' }),
      getBaseUrl: () => 'http://127.0.0.1:3000',
      isSimulated: () => true,
    });
    try {
      assert.equal(announcer.timings.leadMs, 750);
      assert.equal(announcer.timings.tailMs, 1000);
      const bare = parseWav(placeholderSpeech('Hello there')).durationMs;
      const started = await announcer.announceText({ text: 'Hello there', pids: [1] });
      assert.ok(Math.abs(started.durationMs - (bare + 1750)) <= 1, `got ${started.durationMs}ms`);
      await announcer.finished;
    } finally {
      await clips.dispose();
    }
  });
});

describe('announcement settings', () => {
  /** Run `fn` with console.warn captured. */
  const capturingWarnings = (fn) => {
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      return { result: fn(), warnings };
    } finally {
      console.warn = original;
    }
  };

  test('unset means "use the default", quietly', () => {
    for (const raw of [undefined, '']) {
      const { result, warnings } = capturingWarnings(() => parseMsSetting(raw, 'HEOS_ANNOUNCE_LEAD_MS'));
      assert.equal(result, undefined);
      assert.deepEqual(warnings, []);
    }
  });

  test('whole milliseconds from 0 to 10 000 are accepted', () => {
    for (const [raw, expected] of [
      ['0', 0],
      [' 750 ', 750],
      ['10000', 10_000],
    ]) {
      const { result, warnings } = capturingWarnings(() => parseMsSetting(raw, 'HEOS_ANNOUNCE_TAIL_MS'));
      assert.equal(result, expected);
      assert.deepEqual(warnings, []);
    }
  });

  test('anything else is ignored with a warning that names the setting', () => {
    for (const raw of ['-5', '1.5', 'abc', '20000', '1e3']) {
      const { result, warnings } = capturingWarnings(() => parseMsSetting(raw, 'HEOS_ANNOUNCE_LEAD_MS'));
      assert.equal(result, undefined, `${raw} should be ignored`);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /HEOS_ANNOUNCE_LEAD_MS/);
    }
  });

  test('voices are read as id=Label pairs, and a voice without a label goes by its id', () => {
    const { result, warnings } = capturingWarnings(() =>
      parseVoicesSetting(' en-us = American ,en-gb=British,, en-us+f3 = American (female), fr=, voices/a.onnx=A=B ,de'),
    );
    assert.deepEqual(result, [
      { id: 'en-us', label: 'American' },
      { id: 'en-gb', label: 'British' },
      { id: 'en-us+f3', label: 'American (female)' },
      { id: 'fr', label: 'fr' },
      { id: 'voices/a.onnx', label: 'A=B' },
      { id: 'de', label: 'de' },
    ]);
    assert.deepEqual(warnings, []);
  });

  test('no voices set means "ask the engine", quietly', () => {
    for (const raw of [undefined, '', '   ', ' , ']) {
      const { result, warnings } = capturingWarnings(() => parseVoicesSetting(raw));
      assert.equal(result, null, JSON.stringify(raw));
      assert.deepEqual(warnings, []);
    }
  });

  test('a voice without an id, or listed twice, is dropped with a warning', () => {
    const { result, warnings } = capturingWarnings(() => parseVoicesSetting('amy=Amy,=Nobody,amy=Amy again,joe=Joe'));
    assert.deepEqual(result, [
      { id: 'amy', label: 'Amy' },
      { id: 'joe', label: 'Joe' },
    ]);
    assert.equal(warnings.length, 2);
    for (const warning of warnings) assert.match(warning, /HEOS_TTS_VOICES/);
  });
});

describe('announcement diagnostics', () => {
  const LINE = /^\[announce\] [0-9a-f]{8} \+\d+ms (-?\d+|-) \w+/;

  test('a timeline of each room is logged, without the message', async () => {
    const lines = [];
    const h = await harness({ log: (line) => lines.push(line) });
    try {
      const pid = h.pid('Kitchen');
      const result = await h.announce({ text: 'Secret dinner plans', pids: [pid], volume: 40 });
      assert.equal(result.phase, 'done');

      for (const line of lines) assert.match(line, LINE);
      const has = (pattern) => lines.some((line) => pattern.test(line));
      assert.ok(has(/ - clip kind=speech format=wav durationMs=\d+ padded=no leadMs=0 tailMs=0$/), lines.join('\n'));
      assert.ok(has(new RegExp(` ${pid} play url=[0-9a-f-]+\\.wav$`)), 'the play request');
      assert.ok(has(new RegExp(` ${pid} state state=play$`)), 'the speaker reporting play');
      assert.ok(has(new RegExp(` ${pid} outcome outcome=ended$`)), 'how the wait ended');
      assert.ok(has(new RegExp(` ${pid} restore action=volume level=\\d+$`)), 'the restore');
      assert.ok(has(/ - phase phase=done$/), 'the final phase');
      assert.ok(!lines.some((line) => /secret|dinner|plans/i.test(line)), 'the message itself is never logged');
    } finally {
      await h.close();
    }
  });

  test('the voice used is logged by its id, or as "default"', async () => {
    const stub = await stubSpeech();
    const lines = [];
    const tts = new Tts({ command: stub.command, voices: [{ id: 'amy', label: 'Amy' }, { id: 'joe', label: 'Joe' }] });
    const h = await harness({ tts, log: (line) => lines.push(line) });
    try {
      await h.announce({ pids: [h.pid('Kitchen')], voice: 'joe' });
      await h.announce({ pids: [h.pid('Kitchen')] });
      assert.deepEqual(lines.filter((line) => / voice /.test(line)).map((line) => line.split(' - ')[1]), [
        'voice id=joe',
        'voice id=default',
      ]);
      for (const line of lines) assert.match(line, LINE);
    } finally {
      await h.close();
      await stub.dispose();
    }
  });

  test('a cancelled announcement logs how it ended and that the clip was stopped', async () => {
    const lines = [];
    const h = await harness({ log: (line) => lines.push(line) });
    try {
      const pid = h.pid('Living Room');
      await startMusic(h, 'Living Room', { volume: 22 });
      await h.announcer.announceText({ text: 'word '.repeat(40), pids: [pid], volume: 60 });
      await until(() => h.announcer.current.targets[0].status === 'playing', { message: 'the clip to start' });
      await h.announcer.cancel();

      assert.ok(lines.some((line) => line.endsWith(` ${pid} outcome outcome=cancelled`)), lines.join('\n'));
      assert.ok(lines.some((line) => line.endsWith(` ${pid} restore action=stop`)));
      assert.ok(lines.some((line) => line.endsWith(' - phase phase=cancelled')));
    } finally {
      await h.close();
    }
  });

  test('without a logger, nothing is logged', async () => {
    const h = await harness();
    const logged = [];
    const original = console.log;
    console.log = (...args) => logged.push(args.join(' '));
    try {
      const result = await h.announce({ pids: [h.pid('Patio')], volume: 30 });
      assert.equal(result.phase, 'done');
    } finally {
      console.log = original;
      await h.close();
    }
    assert.deepEqual(logged.filter((line) => line.includes('[announce]')), []);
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
      assert.equal(result.targets[0].outcome, 'timeout', 'the room is restored, but nobody saw the clip end');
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

  test('a receiver that reports the clip itself as a queue track still plays it to the end', async () => {
    // A Denon AVR-S970H reports a URL stream as a `song` with a queue id, and
    // sends "now playing changed" a second time when the stream starts. That
    // is the announcement itself, not a listener taking the room over.
    const lines = [];
    const h = await harness({ device: { urlStreamStyle: 'queued-song' }, log: (line) => lines.push(line) });
    try {
      const pid = h.pid('Living Room');
      await h.client.setVolume(pid, 20);

      const started = Date.now();
      const result = await h.announce({ pids: [pid], volume: 60 });
      const elapsed = Date.now() - started;

      assert.equal(result.phase, 'done');
      assert.ok(
        lines.some((line) => line.endsWith(` ${pid} outcome outcome=ended`)),
        `the clip must be waited for, not handed over as replaced; saw\n${lines.join('\n')}`,
      );
      assert.ok(elapsed >= result.durationMs, `restored ${elapsed}ms into a ${result.durationMs}ms clip`);
      assert.equal((await h.client.getPlayerState(pid)).volume, 20);
    } finally {
      await h.close();
    }
  });

  test('on such a receiver, a listener who starts a queue track still gets to keep it', async () => {
    const h = await harness({ device: { urlStreamStyle: 'queued-song' } });
    try {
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
    } finally {
      await h.close();
    }
  });

  test('a playback error as the clip runs out is the end of the clip, not a failure', async () => {
    // A Denon AVR-S970H keeps URL streams in its queue and carries on to the
    // entry after the clip. When that entry is an older clip that is gone, it
    // reports a playback error at the moment our clip finishes.
    const lines = [];
    const h = await harness({
      device: { urlStreamStyle: 'queued-song', whenClipEnds: 'error' },
      log: (line) => lines.push(line),
    });
    try {
      const pid = h.pid('Living Room');
      await h.client.setVolume(pid, 20);

      const result = await h.announce({ pids: [pid], volume: 60 });

      assert.equal(result.phase, 'done', `the clip played in full; saw\n${lines.join('\n')}`);
      assert.equal(result.targets[0].status, 'done');
      assert.equal(result.targets[0].error, null);
      assert.ok(lines.some((line) => line.endsWith(` ${pid} outcome outcome=ended`)), lines.join('\n'));
      // How the clip ended is published too: "done" alone does not say it was heard.
      assert.equal(result.targets[0].outcome, 'ended');
      assert.equal((await h.client.getPlayerState(pid)).volume, 20);
    } finally {
      await h.close();
    }
  });

  test('a receiver that carries on into its queue when the clip runs out is stopped and put back', async () => {
    // The same receiver, when the entry after the clip can be played: it
    // starts, at the announcement volume, and no stop is ever reported.
    const lines = [];
    const h = await harness({
      device: { urlStreamStyle: 'queued-song', whenClipEnds: 'next' },
      log: (line) => lines.push(line),
    });
    try {
      const pid = h.pid('Living Room');
      const music = await startMusic(h, 'Living Room', { volume: 20 });
      await h.client.setPlayState(pid, 'stop');

      const started = Date.now();
      const result = await h.announce({ pids: [pid], volume: 60 });
      const elapsed = Date.now() - started;

      assert.equal(result.phase, 'done');
      assert.ok(
        lines.some((line) => line.endsWith(` ${pid} outcome outcome=ended`)),
        `the clip running out is its end, not a listener taking over; saw\n${lines.join('\n')}`,
      );
      assert.ok(elapsed < result.durationMs + 600, `took ${elapsed}ms for a ${result.durationMs}ms clip: it was left to time out`);
      const after = await h.client.getPlayerState(pid);
      assert.equal(after.state, 'stop', 'the room was idle, so nothing may be left playing');
      assert.equal(after.volume, 20);
      assert.equal(after.nowPlaying.song, music.nowPlaying.song, 'and it is back on its own track');
    } finally {
      await h.close();
    }
  });

  test('a room still showing an earlier announcement is not cued back onto it', async () => {
    // Such a receiver goes on reporting the last clip as a queue track after
    // it has finished. Cueing "that track" would start whatever has its queue
    // id now, which on the receiver is another old clip.
    const lines = [];
    const h = await harness({ device: { urlStreamStyle: 'queued-song' }, log: (line) => lines.push(line) });
    try {
      const pid = h.pid('Kitchen');
      await h.announce({ pids: [pid], volume: 40 });
      assert.equal((await h.client.getPlayerState(pid)).nowPlaying.qid, 1, 'the finished clip still looks like a queue track');

      lines.length = 0;
      const result = await h.announce({ pids: [pid], volume: 40 });

      assert.equal(result.phase, 'done');
      assert.ok(!lines.some((line) => / restore action=(cue|replay)$/.test(line)), lines.join('\n'));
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

test('the terminal script lists the voices and speaks in the one it is given', async () => {
  const stub = await stubSpeech();
  const env = { HEOS_TTS_ENGINE: 'command', HEOS_TTS_COMMAND: stub.command, HEOS_TTS_VOICES: 'amy=Amy,joe=Joe' };
  try {
    await withServer({ port: 3435, env }, async ({ baseUrl }) => {
      const script = (...args) =>
        new Promise((resolve) => {
          const file = path.join(projectRoot, 'scripts/play-test-audio.mjs');
          execFile(process.execPath, [file, '--url', baseUrl, ...args], (err, stdout, stderr) =>
            resolve({ code: err ? err.code : 0, stdout, stderr }),
          );
        });

      const list = await script('--list');
      assert.match(list.stdout, /Kitchen[^]*Voices[^]*joe +Joe/);

      const spoken = await script('--room', 'Kitchen', '--voice', 'joe');
      assert.equal(spoken.code, 0, spoken.stderr);
      assert.equal(await stub.spokenBy(), 'joe');

      const refused = await script('--room', 'Kitchen', '--voice', 'bob');
      assert.equal(refused.code, 1);
      assert.match(refused.stderr, /voice is not available/);

      const tone = await script('--room', 'Kitchen', '--voice', 'joe', '--tone');
      assert.equal(tone.code, 1);
      assert.match(tone.stderr, /--voice/);
    });
  } finally {
    await stub.dispose();
  }
});

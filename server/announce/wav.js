/**
 * Just enough audio-format knowledge for announcements.
 *
 * Announcement clips are WAV wherever we produce them ourselves (speech
 * synthesis, browser recordings) because every HEOS device plays PCM and a WAV
 * header states its own duration exactly — which is how the announcer knows
 * when to put the room back the way it was.
 */

const RIFF = 0x52494646; // "RIFF"
const WAVE = 0x57415645; // "WAVE"

const FORMAT_PCM = 1;
const FORMAT_EXTENSIBLE = 0xfffe;
const MAX_CHUNK_BYTES = 0xffffffff;
/** Well above any real audio rate; a header claiming more is not audio we should trust. */
const MAX_SAMPLE_RATE = 768_000;
/**
 * The largest padded clip `padWav` will build. Its inputs come from an uploaded
 * header, so without a ceiling a 46-byte file claiming an absurd sample rate
 * could ask for gigabytes of silence.
 */
export const DEFAULT_MAX_PADDED_BYTES = 64 * 1024 * 1024;

/**
 * Walk a WAV file's chunks as far as its audio.
 *
 * `parseWav` and `padWav` both stand on this, so they can never disagree about
 * where the audio is or how long it is.
 *
 * @param {Buffer} buffer the start of the file (the whole file is fine)
 * @param {number} totalBytes full file size when `buffer` is a prefix
 * @returns {{formatTag: number, subFormat: number|null, channels: number, sampleRate: number,
 *   byteRate: number, blockAlign: number, bitsPerSample: number, dataOffset: number,
 *   dataStart: number, dataBytes: number, afterData: number} | null}
 *   null when the bytes are not a WAV file
 */
function readLayout(buffer, totalBytes) {
  if (buffer.length < 12 || buffer.readUInt32BE(0) !== RIFF || buffer.readUInt32BE(8) !== WAVE) return null;

  let offset = 12;
  let format = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('latin1', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;

    if (id === 'fmt ' && body + 16 <= buffer.length) {
      const formatTag = buffer.readUInt16LE(body);
      format = {
        formatTag,
        // WAVE_FORMAT_EXTENSIBLE names the real format in the first two bytes
        // of a GUID at the end of the chunk.
        subFormat:
          formatTag === FORMAT_EXTENSIBLE && size >= 40 && body + 26 <= buffer.length
            ? buffer.readUInt16LE(body + 24)
            : null,
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        byteRate: buffer.readUInt32LE(body + 8),
        blockAlign: buffer.readUInt16LE(body + 12),
        bitsPerSample: buffer.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      if (!format || !format.byteRate) return null;
      // Encoders that stream their output leave the size as 0 or 0xFFFFFFFF;
      // fall back to "everything after the header".
      const declared = size === 0 || size === MAX_CHUNK_BYTES ? null : size;
      const available = Math.max(0, totalBytes - body);
      const dataBytes = declared === null ? available : Math.min(declared, available || declared);
      return {
        ...format,
        dataOffset: offset,
        dataStart: body,
        dataBytes,
        // Where the next chunk starts, past the data's pad byte if it has one.
        afterData: Math.min(totalBytes, body + dataBytes + (dataBytes % 2)),
      };
    }
    // Chunks are word aligned.
    offset = body + size + (size % 2);
  }
  return null;
}

/**
 * Read a WAV header.
 *
 * @param {Buffer} buffer the start of the file (the whole file is fine)
 * @param {object} [options]
 * @param {number} [options.totalBytes] full file size when `buffer` is a prefix
 * @returns {{sampleRate: number, channels: number, bitsPerSample: number, dataBytes: number|null, durationMs: number|null} | null}
 *   null when the bytes are not a WAV file
 */
export function parseWav(buffer, { totalBytes = buffer.length } = {}) {
  const wav = readLayout(buffer, totalBytes);
  if (!wav) return null;
  return {
    sampleRate: wav.sampleRate,
    channels: wav.channels,
    bitsPerSample: wav.bitsPerSample,
    dataBytes: wav.dataBytes,
    durationMs: wav.dataBytes ? Math.round((wav.dataBytes / wav.byteRate) * 1000) : null,
  };
}

/**
 * Plain integer PCM is the only encoding where we know what silence looks like.
 * The header must also agree with itself: its fields size the silence, and
 * they come from whoever made the file.
 */
function isIntegerPcm(wav) {
  const pcm = wav.formatTag === FORMAT_PCM || (wav.formatTag === FORMAT_EXTENSIBLE && wav.subFormat === FORMAT_PCM);
  if (!pcm || ![8, 16, 24, 32].includes(wav.bitsPerSample)) return false;
  if (wav.channels < 1 || wav.sampleRate < 1 || wav.sampleRate > MAX_SAMPLE_RATE) return false;
  return wav.blockAlign === wav.channels * (wav.bitsPerSample / 8) && wav.byteRate === wav.sampleRate * wav.blockAlign;
}

const positiveMs = (ms) => (Number.isFinite(ms) && ms > 0 ? ms : 0);

/**
 * Put silence before and after a WAV file's audio.
 *
 * Some receivers take a moment to become audible when a stream starts, and
 * hold back the last of it when the stream ends, to play it at the start of
 * whatever comes next. Leading and trailing silence means what they drop or
 * hold back is nothing anyone needed to hear.
 *
 * Only integer PCM is padded; anything else comes back as it was (the very
 * same buffer), as does a request for no padding. The input is never modified.
 * Every chunk around the audio is kept, and the sizes in the headers are made
 * to match the result. A result larger than `maxBytes` is not built: the
 * input comes back unpadded instead.
 *
 * @param {Buffer} buffer a complete audio file
 * @param {{leadMs?: number, tailMs?: number, maxBytes?: number}} [options]
 * @returns {Buffer}
 */
export function padWav(buffer, { leadMs = 0, tailMs = 0, maxBytes = DEFAULT_MAX_PADDED_BYTES } = {}) {
  const lead = positiveMs(leadMs);
  const tail = positiveMs(tailMs);
  if ((!lead && !tail) || !Buffer.isBuffer(buffer)) return buffer;

  const wav = readLayout(buffer, buffer.length);
  if (!wav || !isIntegerPcm(wav)) return buffer;

  // Whole frames, so every channel gets the same amount and stays aligned.
  const silenceBytes = (ms) => Math.round((wav.sampleRate * ms) / 1000) * wav.blockAlign;
  const leadBytes = silenceBytes(lead);
  const tailBytes = silenceBytes(tail);
  const dataBytes = leadBytes + wav.dataBytes + tailBytes;
  const padByte = dataBytes % 2;
  const rest = buffer.subarray(wav.afterData);
  const total = wav.dataStart + dataBytes + padByte + rest.length;
  // Decided before anything is allocated.
  if (total > maxBytes || dataBytes > MAX_CHUNK_BYTES || total - 8 > MAX_CHUNK_BYTES) return buffer;

  // One allocation, filled in place: no intermediate silence buffers.
  const fill = wav.bitsPerSample === 8 ? 0x80 : 0; // 8-bit PCM is unsigned
  const out = Buffer.allocUnsafe(total);
  let at = buffer.copy(out, 0, 0, wav.dataStart);
  out.fill(fill, at, (at += leadBytes));
  at += buffer.copy(out, at, wav.dataStart, wav.dataStart + wav.dataBytes);
  out.fill(fill, at, (at += tailBytes));
  if (padByte) out[at++] = 0;
  buffer.copy(out, at, wav.afterData);
  out.writeUInt32LE(dataBytes, wav.dataOffset + 4);
  out.writeUInt32LE(total - 8, 4);
  return out;
}

/**
 * Wrap 16-bit PCM samples in a WAV container.
 *
 * @param {Int16Array} samples interleaved if `channels` > 1
 * @param {number} sampleRate
 * @param {number} [channels]
 */
export function encodeWav(samples, sampleRate, channels = 1) {
  const dataBytes = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'latin1');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'latin1');
  buffer.write('fmt ', 12, 'latin1');
  buffer.writeUInt32LE(16, 16); // PCM header size
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * channels * 2, 28);
  buffer.writeUInt16LE(channels * 2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'latin1');
  buffer.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i += 1) buffer.writeInt16LE(samples[i], 44 + i * 2);
  return buffer;
}

/** Audio containers HEOS devices play from a URL, keyed by what we call them. */
const KINDS = {
  wav: { extension: 'wav', contentType: 'audio/wav' },
  mp3: { extension: 'mp3', contentType: 'audio/mpeg' },
  m4a: { extension: 'm4a', contentType: 'audio/mp4' },
  flac: { extension: 'flac', contentType: 'audio/flac' },
};

/**
 * Identify an audio file from its leading bytes.
 *
 * The Content-Type a browser sends is whatever the client chose to say, so the
 * decision about what gets stored and re-served from this origin is made on the
 * content itself.
 *
 * @param {Buffer} buffer
 * @returns {{kind: string, extension: string, contentType: string} | null}
 */
export function sniffAudio(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  const ascii = (start, end) => buffer.toString('latin1', start, end);

  let kind = null;
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') kind = 'wav';
  else if (ascii(0, 4) === 'fLaC') kind = 'flac';
  else if (ascii(4, 8) === 'ftyp') kind = 'm4a';
  else if (ascii(0, 3) === 'ID3') kind = 'mp3';
  // A bare MPEG audio frame: 11 sync bits, then a layer that is not "reserved".
  else if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0 && (buffer[1] & 0x06) !== 0) kind = 'mp3';

  return kind ? { kind, ...KINDS[kind] } : null;
}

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
  if (buffer.length < 12 || buffer.readUInt32BE(0) !== RIFF || buffer.readUInt32BE(8) !== WAVE) return null;

  let offset = 12;
  let format = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('latin1', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;

    if (id === 'fmt ' && body + 16 <= buffer.length) {
      format = {
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        byteRate: buffer.readUInt32LE(body + 8),
        bitsPerSample: buffer.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      if (!format || !format.byteRate) return null;
      // Encoders that stream their output leave the size as 0 or 0xFFFFFFFF;
      // fall back to "everything after the header".
      const declared = size === 0 || size === 0xffffffff ? null : size;
      const available = Math.max(0, totalBytes - body);
      const dataBytes = declared === null ? available : Math.min(declared, available || declared);
      return {
        sampleRate: format.sampleRate,
        channels: format.channels,
        bitsPerSample: format.bitsPerSample,
        dataBytes,
        durationMs: dataBytes ? Math.round((dataBytes / format.byteRate) * 1000) : null,
      };
    }
    // Chunks are word aligned.
    offset = body + size + (size % 2);
  }
  return null;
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

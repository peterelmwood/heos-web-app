# Contract: `padWav`

Module: `server/announce/wav.js` (named export, alongside `parseWav`, `encodeWav` and `sniffAudio`)

```js
/**
 * @param {Buffer} buffer  a complete audio file
 * @param {{leadMs?: number, tailMs?: number, maxBytes?: number}} [options]
 *   leadMs/tailMs default 0; maxBytes defaults to DEFAULT_MAX_PADDED_BYTES (64 MiB)
 * @returns {Buffer}  a new padded WAV, or `buffer` itself (same reference) when not padded
 */
export function padWav(buffer, { leadMs = 0, tailMs = 0, maxBytes = DEFAULT_MAX_PADDED_BYTES } = {})
```

## Guarantees

| # | When | Then |
|---|---|---|
| P1 | `leadMs` and `tailMs` are both 0 (or not positive) | returns `buffer` unchanged (same reference) |
| P2 | `buffer` is not a WAV file that `parseWav` can read | returns `buffer` unchanged |
| P3 | the format is not integer PCM (tag 1, or 0xFFFE with a PCM sub-format) with 8, 16, 24 or 32 bits per sample | returns `buffer` unchanged |
| P3a | the header does not agree with itself (`blockAlign` ≠ channels × bytes per sample, `byteRate` ≠ `sampleRate` × `blockAlign`), or `sampleRate` is outside 1–768 000 | returns `buffer` unchanged |
| P4 | the padded file would be larger than `maxBytes`, or its data size more than 0xFFFFFFFF | returns `buffer` unchanged, **without allocating** the padded file |
| P5 | otherwise | returns a **new** Buffer. The input is not changed. |

For P5, with `lead = round(sampleRate × leadMs / 1000) × blockAlign` and `tail = round(sampleRate × tailMs / 1000) × blockAlign`:

- `parseWav(out).dataBytes === parseWav(buffer).dataBytes + lead + tail`
- `parseWav(out).durationMs ≈ parseWav(buffer).durationMs + leadMs + tailMs` (to within 1 ms, from rounding)
- The `lead` bytes after the `data` header are silent: `0x80` for 8-bit, `0x00` otherwise.
- The original audio bytes follow unchanged, then `tail` silent bytes.
- `out.readUInt32LE(4) === out.length − 8` (RIFF size)
- The `data` chunk's size field equals the padded audio length. When that length is odd, a single `0x00` pad byte follows it.
- Every chunk before `data` (`fmt `, `LIST`, `fact` and others) is copied byte for byte, and so is every chunk after `data`.
- A source whose `data` size field was 0 or 0xFFFFFFFF comes out with the real size.

## Hostile input

The header fields that size the silence come from an uploaded file. The 10 MiB upload limit bounds the file, not the silence: a 46-byte file that claims a 500 MHz sample rate would otherwise ask for about 1.75 GB. P3a and P4 are checked before any buffer is allocated, and the padded file is built in a single allocation. (Codex review on PR #8.)

## Non-goals

- No resampling, format conversion or gain change.
- MP3, M4A and FLAC are not handled. Callers pass only `kind === 'wav'`, and anything else gets P2 anyway.

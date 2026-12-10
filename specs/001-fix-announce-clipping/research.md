# Research: Announcements Play in Full, With Nothing Carried Over

All Technical Context items were known from the codebase, so there were no NEEDS CLARIFICATION markers to resolve. This file records the design decisions and the alternatives that were rejected.

## R1. Fix strategy: silence padding

- **Decision**: Add digital silence at both ends of every PCM WAV clip.
- **Rationale**: Padding makes the dropped or held-back audio silent, whichever suspected mechanism is responsible: warm-up latency at the start, buffered audio at the end, or the restore cutting the tail. It needs no knowledge of a particular receiver.
- **Alternatives considered**:
  - *A fixed "drain" delay after `stop`, before the restore*: it fixes only the end, needs a guess at each receiver's buffer latency, and still lets held-back audio leak into the next stream. Deferred. The diagnostic log (R6) will show whether it is still needed.
  - *Per-model delays*: brittle, and the list of models would never be complete.
  - *Transcode everything with ffmpeg so all formats can be padded*: adds a system dependency for a minor case. MP3, M4A and FLAC are left unpadded, and the README says so.

## R2. Where padding happens

- **Decision**: In `Announcer`, in one private helper (`#prepareClip`) that both `announceText` and `announceAudio` call just before `clips.add`.
- **Rationale**: The padding lengths are timings, and timings already belong to the `Announcer` (`DEFAULT_TIMINGS`, overridable per instance, shortened in tests). `ClipStore` stays a plain store. Because `ClipStore.add` computes `durationMs` from the buffer it is given, the padded length reaches `state.durationMs` and the end timer (`announcer.js:382-385`) automatically. The size limit check (`announcer.js:112`) stays before padding, so FR-007 holds without extra code.
- **Alternatives considered**: padding inside `ClipStore.add` (as the issue suggested) would give the store audio-processing knowledge and its own copy of the timings. Padding inside `Tts.synthesize` would cover speech only.

## R3. Which WAV files can be padded safely

- **Decision**: Pad only `fmt ` format tag 1 (PCM), or 0xFFFE (extensible) whose sub-format GUID starts with `0x0001`. Bits per sample must be 8, 16, 24 or 32, and `blockAlign` must be greater than 0. Everything else is returned unchanged.
- **Header sanity**: the header must agree with itself (`blockAlign` = channels × bytes per sample, `byteRate` = `sampleRate` × `blockAlign`), with `sampleRate` at most 768 000. The padded file may be at most 64 MiB, and this is checked before allocation. The header comes from uploaded files, so without these checks a tiny file could demand gigabytes of silence (Codex review on PR #8).
- **Rationale**: Silence is well defined only for integer PCM: unsigned 8-bit has its mid-point at `0x80`, and signed wider formats are 0. IEEE float (tag 3) is also silent at 0, but HEOS support for float WAV is unverified, so it is left alone, as are compressed formats (ADPCM, µ-law and others), where zero bytes are not silence. Returning the input unchanged can never make a clip worse than it is today.
- **Sources**: Microsoft RIFF/WAVE specification (`WAVEFORMATEX`, `WAVEFORMATEXTENSIBLE`, `KSDATAFORMAT_SUBTYPE_PCM`). The engines that produce clips today (eSpeak NG `-w`, macOS `say --data-format=LEI16`, SAPI `SetOutputToWaveFile`, `encodeWav`, and browser recordings through `public/js/recorder.js`) all write 16-bit PCM.

## R4. Keeping the container valid

- **Decision**: Rebuild the file as: everything before the `data` body (with the `data` size updated), then lead silence, the original audio, tail silence, a pad byte when the new size is odd, then every chunk after the original `data` chunk (skipping its old pad byte). Set the RIFF size to `length − 8`.
- **Rationale**: This keeps the `LIST` and other metadata chunks before and after the data (existing test `test/announce.test.js:55`), keeps the word alignment that RIFF requires, and makes the stated sizes match the contents. Streaming encoders that write a data size of 0 or 0xFFFFFFFF are handled the same way `parseWav` handles them ("data runs to the end of the file"). The rebuilt file gets a real size.
- **Shared parsing**: `parseWav` and `padWav` use one internal chunk walker, so they always agree on where the data is and how long it is.

## R5. Default lengths and configuration

- **Decision**: `leadMs = 750`, `tailMs = 1000`. Overridable through `HEOS_ANNOUNCE_LEAD_MS` and `HEOS_ANNOUNCE_TAIL_MS`, which accept whole numbers from 0 to 10 000. A value that is not valid is ignored, with a startup warning, and the default is used. The settings are server-wide.
- **Rationale**: The defaults are the issue's estimate. They will be tuned on the Denon during manual verification. A ceiling of 10 s stops a typo (for example `75000`) from making every announcement very long or very large. A single source of defaults (`DEFAULT_TIMINGS`) avoids drift: `config.js` reports only what the operator set.
- **Alternatives considered**: per-room settings would need a UI and storage, and there is no evidence yet that receivers differ. Rejected for now (spec Assumptions).

## R6. Diagnostics

- **Decision**: `HEOS_ANNOUNCE_DEBUG=1` passes a logger into `Announcer`, which writes one line per timeline event to stdout (`console.log`) with the prefix `[announce]`. On the VM, stdout goes to the systemd journal.
- **Rationale**: The issue's main open question (did the run end by `ended` or by `timeout`, and when did `stop` arrive compared with `durationMs`) could have been answered by this log. It is cheap to add while the waiting code is being changed. Off by default to keep the logs quiet. The message text is left out to keep private messages out of the journal.
- **Alternatives considered**: publishing each target's `outcome` through `GET /api/announce` would be an API change, and it would still not give a timeline. Not done.

## R7. Effect on existing tests

- **Decision**: The test harness sets `leadMs: 0, tailMs: 0` by default. New tests switch padding on explicitly. One test checks that an `Announcer` built with no timing overrides pads by the defaults.
- **Rationale**: Existing tests (`:294`, `:476`, `:596-597`, `:647`, `:664-667`) test timing behavior that has nothing to do with padding. With padding off by default in the harness they keep testing exactly that, and the suite does not get about 1.75 s slower per announcement. Padding gets its own tests that assert the padded length on purpose.

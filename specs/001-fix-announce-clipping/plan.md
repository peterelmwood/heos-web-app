# Implementation Plan: Announcements Play in Full, With Nothing Carried Over

**Branch**: `001-fix-announce-clipping` | **Date**: 2026-12-09 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `specs/001-fix-announce-clipping/spec.md` (GitHub Issue #6)

## Summary

Every PCM WAV announcement clip (synthesized speech, browser recordings, uploaded WAV files) gets digital silence added before and after its audio. The defaults are 750 ms lead and 1000 ms tail, and the operator can override both with environment variables. Padding is done by a new pure function `padWav` in `server/announce/wav.js`. It is called in one place in the `Announcer`, just before a clip is stored. As a result, `ClipStore` computes `durationMs` from the padded file, and every timer that depends on the clip length uses the padded length without any extra arithmetic. Clips that cannot be padded (MP3, M4A, FLAC, non-PCM WAV, unreadable WAV) pass through unchanged. A diagnostic mode (`HEOS_ANNOUNCE_DEBUG`, off by default) logs a timestamped per-room timeline of each announcement. The log contains no message text.

## Technical Context

**Language/Version**: JavaScript (ES modules) on Node.js ≥ 20

**Primary Dependencies**: Express 5, `ws`. No new dependencies.

**Storage**: Temporary clip files in a private temp directory (`ClipStore`). No change.

**Testing**: `node:test` with `node:assert/strict`. Announcer tests run against `MockHeosDevice` through the real announce router (`test/announce.test.js`).

**Target Platform**: Linux server (Ubuntu VM `heos-web`), with macOS and Windows for development.

**Project Type**: Web service (Express API and static browser UI) that controls HEOS speakers over the HEOS CLI protocol.

**Performance Goals**: Padding a clip of up to 10 MiB takes well under 50 ms (one buffer allocation and copy).

**Constraints**: Padded clips must stay valid WAV that every HEOS model plays. The upload size limit is checked before padding. Each announcement takes about 1.75 s longer with the defaults.

**Scale/Scope**: One household, one announcement at a time, at most a few rooms per announcement.

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

`.specify/memory/constitution.md` is still the unfilled spec-kit template, so it has no ratified principles to check against. Instead, the plan follows the conventions that the repository already applies:

| Convention (from the codebase) | How this plan complies |
|---|---|
| No new runtime dependencies (`package.json` lists only `express` and `ws`) | WAV padding is done by hand in `wav.js`. There is no ffmpeg or audio library. |
| All configuration through environment variables in `server/config.js`, documented in the README table | Adds `HEOS_ANNOUNCE_LEAD_MS`, `HEOS_ANNOUNCE_TAIL_MS` and `HEOS_ANNOUNCE_DEBUG` the same way |
| Announcer timings are injectable (`timings` option, `DEFAULT_TIMINGS`) so tests can shorten them | `leadMs` and `tailMs` are added to `DEFAULT_TIMINGS`. Tests set them explicitly. |
| Content is examined on the server instead of trusting what the client says (`sniffAudio`) | Padding decisions use the parsed `fmt ` chunk, never the Content-Type |
| Tests against the simulator, plus a manual check for hardware-only behavior | Automated tests prove the padding is correct. The Denon check is a required manual task. |

**Result**: PASS. No violations, so Complexity Tracking is empty.

**Post-design re-check**: PASS. The design adds one pure function, one private helper method, three configuration settings and an optional logger. No new modules, layers or dependencies.

## Project Structure

### Documentation (this feature)

```text
specs/001-fix-announce-clipping/
├── plan.md              # This file
├── research.md          # Phase 0: decisions and alternatives
├── data-model.md        # Phase 1: clip, padding settings, timeline entry
├── quickstart.md        # Phase 1: how to verify (automated + on the Denon)
├── contracts/
│   ├── pad-wav.md       # padWav() function contract
│   ├── configuration.md # new environment variables
│   └── diagnostic-log.md# log line format
├── checklists/
│   └── requirements.md  # spec quality checklist
└── tasks.md             # Phase 2 (/speckit-tasks)
```

### Source Code (repository root)

```text
server/
├── config.js              # + announce: { leadMs, tailMs, debug }, parseMsSetting()
└── announce/
    ├── wav.js             # + padWav(); shared chunk walker for parseWav/padWav
    ├── announcer.js       # + leadMs/tailMs in DEFAULT_TIMINGS, #prepareClip(), optional `log` + #trace()
    ├── clips.js           # unchanged (durationMs already comes from the stored buffer)
    └── index.js           # passes padding timings and the debug logger to Announcer

test/
└── announce.test.js       # + padWav unit tests, announcer padding tests, diagnostics tests, config parsing tests

README.md                  # + env vars table rows, Announcements section note on padding / diagnostics
```

**Structure Decision**: The existing single-project layout (`server/` and `test/`) is kept. All changes go into the four announce modules, `config.js`, one test file and the README.

## Design Overview

1. **`padWav(buffer, { leadMs, tailMs })`** in `server/announce/wav.js`. Pure function. It returns a new Buffer, or the same Buffer when it cannot or does not need to pad. See [contracts/pad-wav.md](./contracts/pad-wav.md).
   - It walks the RIFF chunks with a shared internal helper, which is also used by `parseWav` so the two cannot disagree. It finds `fmt ` (format tag, channels, sample rate, block align, bits per sample, and the extensible sub-format) and `data` (offset, declared size, actual size).
   - It pads only when the format tag is 1 (PCM), or 0xFFFE (`WAVE_FORMAT_EXTENSIBLE`) with a PCM sub-format. The bits per sample must be 8, 16, 24 or 32, and `blockAlign` must be non-zero.
   - Silence frames = `Math.round(sampleRate * ms / 1000)`. Silence bytes = frames × `blockAlign`. The fill byte is `0x80` for 8-bit, otherwise `0x00`.
   - The output keeps every byte before the `data` body, writes the new `data` size, then lead silence, the original audio, tail silence, a pad byte if the new size is odd, and every chunk that came after `data`. The RIFF size is set to `total − 8`.
   - When the declared data size is unknown (0 or 0xFFFFFFFF), the data runs to the end of the file, so there are no trailing chunks. When the declared size is larger than the bytes present, only the bytes present are used.
   - It returns the input unchanged if both `leadMs` and `tailMs` are 0, or if the new data size would not fit in 32 bits.
2. **`Announcer#prepareClip(buffer, format)`**: `format.kind === 'wav' ? padWav(buffer, this.timings) : buffer`, then `this.clips.add(...)`. Both `announceText` and `announceAudio` use it. The size limit check in `announceAudio` stays where it is, before padding (FR-007).
3. **Timings**: `DEFAULT_TIMINGS` gains `leadMs: 750` and `tailMs: 1000`. These are the only defaults. `index.js` passes only the values the operator actually set.
4. **Configuration**: `config.announce = { leadMs, tailMs, debug }`. `parseMsSetting(raw, name)` returns `undefined` for an unset value, and also for an invalid one after `console.warn`. It accepts whole numbers from 0 to 10 000. See [contracts/configuration.md](./contracts/configuration.md).
5. **Diagnostics**: `Announcer` accepts `log` (a function, or `null` for none). `#trace(state, pid, event, fields)` formats one line as described in [contracts/diagnostic-log.md](./contracts/diagnostic-log.md). Trace points:
   - the clip prepared (kind, original and padded length, whether it was padded),
   - per room: play requested, each `player_state_changed` and `player_now_playing_changed` for that pid, the first progress tick after the switch, `player_playback_error`, the wait outcome,
   - each restore action.
   The message text is never logged (FR-010).
6. **Tests**: the harness defaults to `leadMs: 0, tailMs: 0`, so existing timing assertions keep testing what they tested before. New tests set padding explicitly and assert the padded length deliberately. A separate test builds an `Announcer` with no `timings` and checks that the defaults pad.

## Complexity Tracking

No violations to justify.

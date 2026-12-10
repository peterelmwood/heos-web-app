---
description: "Task list for 001-fix-announce-clipping (Issue #6)"
---

# Tasks: Announcements Play in Full, With Nothing Carried Over

**Input**: Design documents from `specs/001-fix-announce-clipping/`

**Prerequisites**: plan.md, spec.md, research.md, data-model.md, contracts/, quickstart.md

**Tests**: Included. The issue (§8 Testing changes) and spec SC-003/SC-006 ask for automated tests. Write each story's tests first and confirm that they fail.

**Organization**: Tasks are grouped by user story, so each story can be implemented and tested on its own.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: Can run in parallel (different files, no dependency on an unfinished task)
- **[Story]**: The user story the task belongs to (US1–US4)
- Paths are relative to the repository root (single project: `server/`, `test/`)

---

## Phase 1: Setup

**Purpose**: Confirm the starting point

- [X] T001 Run `npm run test:unit` on the unchanged branch and confirm that it passes, so a later failure can be traced to this work

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: The padding function and the timing settings that every story uses

**⚠️ CRITICAL**: No user story work can begin until this phase is complete

- [X] T002 [P] Write failing `padWav` unit tests in `test/announce.test.js` (new `describe('padWav')` next to the `parseWav` tests), covering each guarantee in `contracts/pad-wav.md`:
  - P1: zero padding returns the same reference
  - P2: non-WAV input (HTML, MP3 bytes) is returned unchanged
  - P3: IEEE-float (tag 3) and ADPCM (tag 2) WAV are returned unchanged
  - P5: data size and duration grow by lead + tail
  - P5: lead and tail bytes are `0x00` for 16-bit and 24-bit, and `0x80` for 8-bit
  - P5: stereo silence is whole frames
  - P5: the original samples are identical
  - P5: the RIFF size equals length − 8
  - P5: `LIST` chunks before **and** after `data` are kept byte for byte
  - P5: a source data size of 0 or 0xFFFFFFFF comes out with the real size
  - P5: an odd padded size gets a pad byte
  - P5: `WAVE_FORMAT_EXTENSIBLE` with a PCM sub-format is padded
  - P5: the input buffer is not changed
- [X] T003 [P] Refactor `server/announce/wav.js`: move the RIFF chunk walk into one internal helper that returns the WAV layout in `data-model.md` § WAV layout (`formatTag`, `channels`, `sampleRate`, `byteRate`, `blockAlign`, `bitsPerSample`, extensible sub-format, `dataOffset`, `dataStart`, `dataBytes`, `afterData`). Re-implement `parseWav` on top of it with the same return shape, and confirm that the existing `parseWav` tests still pass.
- [X] T004 Implement `export function padWav(buffer, { leadMs = 0, tailMs = 0 } = {})` in `server/announce/wav.js` as specified in `contracts/pad-wav.md`, using the T003 helper. All T002 tests pass. (Depends on T002, T003.)
- [X] T005 Add `leadMs: 750` and `tailMs: 1000` to `DEFAULT_TIMINGS` in `server/announce/announcer.js`, with doc comments (`data-model.md` § Padding settings `leadMs`, `tailMs`).
- [X] T006 Extend the `harness()` in `test/announce.test.js`:
  - default `timings` gain `leadMs: 0, tailMs: 0`, so existing timing tests keep testing what they did (research R7)
  - accept and pass through `limits` and `log` options to `new Announcer(...)`
  - (Depends on T002, which edits the same file.)

**Checkpoint**: `padWav` is correct and tested, the announcer has the padding settings, and the existing suite still passes.

---

## Phase 3: User Story 1: Spoken announcement is heard in full (Priority: P1) 🎯 MVP

**Goal**: Typed (synthesized) announcements are sent to speakers with lead and tail silence, and every length-based timer uses the padded length.

**Independent Test**: With padding on, a speech announcement reports `durationMs` = bare speech + lead + tail, the room is not restored before that time, and an `Announcer` with no timing overrides pads by 750 ms and 1000 ms.

### Tests for User Story 1 ⚠️ (write first, confirm they fail)

- [X] T007 [US1] Add announcer tests to `test/announce.test.js`:
  - (a) with `harness({ timings: { leadMs: 200, tailMs: 300 } })`, `announceText('Hello there')` reports `durationMs === parseWav(placeholderSpeech('Hello there')).durationMs + 500`, and the announcement takes at least that long before the room is restored
  - (b) an `Announcer` built with no `timings` has `timings.leadMs === 750` and `timings.tailMs === 1000`, and a speech clip it prepares is `bare + 1750` ms long
  - (c) with `leadMs: 1000`, cancelling during the lead silence restores the room's volume at once, with phase `cancelled` (spec edge case "Cancelling an announcement during the lead or tail silence")

### Implementation for User Story 1

- [X] T008 [US1] Add a private `#prepareClip(buffer, format)` to `server/announce/announcer.js`. When `format.kind === 'wav'` it calls `padWav(buffer, { leadMs: this.timings.leadMs, tailMs: this.timings.tailMs })` before `this.clips.add(...)`; otherwise it stores the buffer as it is. The stored clip's `durationMs` and `bytes` then describe the padded file (`data-model.md` § Announcement clip `durationMs`, `bytes`). Use it in the `prepare` step of `announceText`. T007 passes.
- [X] T009 [US1] Run the existing timing tests (`test/announce.test.js` "whole clip must have been allowed to play" ~:294, "must not give up before the clip could have finished" ~:596, "slow to start" ~:647, unknown length ~:664) and confirm that they pass unchanged (FR-005, FR-011, SC-006).

**Checkpoint**: Typed announcements are padded. This is the MVP slice that the issue suggests testing on the Denon first.

---

## Phase 4: User Story 2: Nothing leaks into the next playback (Priority: P1)

**Goal**: The end of every padded clip that a speaker fetches is silence, so anything a receiver holds back and replays later is silent.

**Independent Test**: Fetch the clip the speaker was given over HTTP and confirm that its last `tailMs` worth of audio is digital silence, and that a second announcement straight after the first is padded the same way.

### Tests for User Story 2 ⚠️

- [X] T010 [US2] Add a test to `test/announce.test.js`. With `leadMs: 200, tailMs: 300`, make two speech announcements in a row to the same room. For each one, take the clip name from `h.clips.clips` (clips stay for `clipLingerMs` after the run), fetch `GET /api/announce/clips/<name>` from `h.origin`, and assert that the first 200 ms and the last 300 ms of audio (as computed from `parseWav`) are all `0x00`. Assert that both announcements finish with phase `done`.

### Implementation for User Story 2

- [X] T011 [US2] Confirm that T010 passes on US1's `#prepareClip` alone. No new production code is expected. If T010 fails, fix `#prepareClip` (T008) rather than adding a second padding path.

**Checkpoint**: Automated tests prove that the tail is silent. Proof on the hardware is in T023.

---

## Phase 5: User Story 3: Recordings and uploaded WAV are protected the same way (Priority: P2)

**Goal**: Recorded and uploaded WAV clips are padded, other formats are untouched, and the upload limit is unchanged.

**Independent Test**: A 0.5 s WAV upload reports 500 + lead + tail. MP3 reports `null` and its bytes are unchanged. Float WAV is played as it is. An upload just under the limit is accepted.

### Tests for User Story 3 ⚠️ (write first, confirm they fail)

- [X] T012 [US3] Add tests to `test/announce.test.js`, using `harness({ timings: { leadMs: 200, tailMs: 300 } })`:
  - (a) `announceAudio({ buffer: silence(0.5) })` reports `durationMs === 1000`, and the stored clip's original samples are unchanged (US3 AC1, `data-model.md` § Announcement clip `durationMs`)
  - (b) the MP3 upload still reports `durationMs === null` and the stored `bytes` equal the upload length (US3 AC2, FR-006)
  - (c) a float (tag 3) WAV upload is stored byte for byte as received (US3 AC3)
  - (d) with `harness({ limits: { maxAudioBytes: N } })`, a WAV of exactly `N` bytes is accepted, and its stored clip's `bytes` is larger than `N` (US3 AC4, FR-007, `data-model.md` § Announcement clip `bytes`)

### Implementation for User Story 3

- [X] T013 [US3] In `server/announce/announcer.js`, change `announceAudio`'s `prepare` to `() => this.#prepareClip(buffer, format)`, keeping the `maxAudioBytes` check where it is, before padding. T012 passes.
- [X] T014 [US3] Update the existing test "recorded and uploaded audio is played as-is" (`test/announce.test.js` ~:471) so its name and comment say that it runs with padding off (the harness default), and keep its `durationMs === 500` assertion as deliberate.

**Checkpoint**: Every PCM WAV clip is padded, whatever its source. Other formats behave exactly as before.

---

## Phase 6: User Story 4: The operator can tune the padding and see what happened (Priority: P3)

**Goal**: Padding is configurable through the environment, and an optional diagnostic log records each announcement's timeline.

**Independent Test**: `parseMsSetting` accepts and rejects values as specified. With `leadMs: 0, tailMs: 0` the clip is stored byte for byte. With a logger, the timeline lines match the contract and never contain the text. With no logger, nothing is logged.

### Tests for User Story 4 ⚠️ (write first, confirm they fail)

- [X] T015 [P] [US4] Add `parseMsSetting` tests to `test/announce.test.js` (new `describe('announcement settings')`), following `contracts/configuration.md` § Parsing rules:
  - `undefined` and `''` give `undefined` with no warning
  - `'0'`, `' 750 '` and `'10000'` are accepted
  - `'-5'`, `'1.5'`, `'abc'` and `'20000'` give `undefined` with exactly one `console.warn` that names the variable (stub `console.warn`)
  - (`data-model.md` § Padding settings `leadMs` and `tailMs` validation)
- [X] T016 [US4] Add a test to `test/announce.test.js` for `harness({ timings: { leadMs: 0, tailMs: 0 } })` with `announceAudio({ buffer: silence(0.5) })`: the stored clip is byte for byte the upload (US4 AC1).
- [X] T017 [US4] Add diagnostics tests to `test/announce.test.js`, using `harness({ log: (line) => lines.push(line) })`:
  - every line matches `/^\[announce\] [0-9a-f]{8} \+\d+ms (-?\d+|-) \w+/`
  - for the target pid there are `play`, at least one `state`, `outcome outcome=ended`, and `restore action=volume` lines
  - there are `clip` and `phase phase=done` lines
  - no line contains the announcement text
  - a cancelled run logs `outcome outcome=cancelled` and `restore action=stop`
  - with no `log` (the default harness), nothing is written and the run still finishes `done`
  - (`contracts/diagnostic-log.md`, FR-009, FR-010, SC-005)

### Implementation for User Story 4

- [X] T018 [P] [US4] In `server/config.js`:
  - export `parseMsSetting(raw, name)`, which accepts whole numbers from 0 to 10000 and otherwise returns `undefined`, with one `console.warn` for invalid input
  - add `announce: { leadMs: parseMsSetting(process.env.HEOS_ANNOUNCE_LEAD_MS, 'HEOS_ANNOUNCE_LEAD_MS'), tailMs: parseMsSetting(process.env.HEOS_ANNOUNCE_TAIL_MS, 'HEOS_ANNOUNCE_TAIL_MS'), debug: bool(process.env.HEOS_ANNOUNCE_DEBUG) }`
  - (`data-model.md` § Padding settings `leadMs`, `tailMs`; `contracts/configuration.md`). T015 passes.
- [X] T019 [US4] In `server/announce/announcer.js`:
  - accept a `log` constructor option (default `null`)
  - add a private `#trace(state, pid, event, fields)` that writes `[announce] <id8> +<elapsed>ms <pid|-> <event> k=v…`, double-quoting values that contain spaces, and does nothing when `log` is null (`data-model.md` § Announcement timeline entry `id`, `elapsedMs`, `pid`, `event`, `fields`; `event` limited to the values listed there)
  - call it at each trace point in `contracts/diagnostic-log.md`:
    - `clip`, after `prepare`
    - `phase` changes
    - `play`, before `playUrl`, with the clip name only
    - `state`, `now_playing`, the first `progress` after the switch, and `playback_error`, inside `#waitForEnd`'s `onEvent` for the target pid
    - `outcome`, when `ended.promise` settles and for skipped rooms
    - `restore`: `stop`, `volume` with `level`, `mute`, `replay` and `cue` in `#restore`
  - never pass `state.text` or the label
  - T016 and T017 pass
- [X] T020 [US4] In `server/announce/index.js`, build `timings` from `config.announce.leadMs` and `config.announce.tailMs`, including only the defined values, and pass `log: config.announce.debug ? (line) => console.log(line) : null` to `new Announcer(...)`.

**Checkpoint**: All four stories work and are tested.

---

## Phase 7: Polish & Cross-Cutting Concerns

- [X] T021 [P] Update `README.md` (FR-012):
  - add rows for `HEOS_ANNOUNCE_LEAD_MS`, `HEOS_ANNOUNCE_TAIL_MS` and `HEOS_ANNOUNCE_DEBUG` to the configuration table (~:117-120)
  - add a short paragraph to the **Announcements** section (~:125-190). It explains that WAV clips get silence at both ends because some receivers clip the first and last moments (Issue #6), that each announcement takes about 1.75 s longer with the defaults, that MP3, M4A and FLAC uploads are not padded, and how to turn on the diagnostic timeline.
- [X] T022a Update `test/browser.test.js` "announces an uploaded audio file" to expect the padded default length (500 + 750 + 1000 ms). The real server now pads by default; this test was missed in planning.
- [X] T022 Run `npm test` (unit and browser tests). Then run the simulator smoke test in `quickstart.md` §2 and confirm `padded=yes` and the larger `durationMs` (SC-003, SC-006).
- [ ] T023 **Manual, needs the user and the hardware**: deploy the branch to the `heos-web` VM with `HEOS_ANNOUNCE_DEBUG=1` and carry out `quickstart.md` §3 on the Denon AVR-S970H. Do 10 announcements in a row starting from muted at volume 0, and 3 while music plays. Check that nothing is clipped and nothing leaks (SC-001, SC-002), and that the timeline shows `outcome=ended`. Tune `HEOS_ANNOUNCE_LEAD_MS` and `HEOS_ANNOUNCE_TAIL_MS` if needed, and record the final values and the observed time from `play` to `stop` compared with `durationMs` in the PR. Check that the added delay is within SC-004 (about 2 s).

---

## Dependencies & Execution Order

### Phase dependencies

- **Setup (T001)**: none
- **Foundational (T002–T006)**: after Setup. **Blocks all stories.**
  - T002 ∥ T003, then T004. T005 is independent of T002–T004 (it is in a different file). T006 comes after T002 (the same test file).
- **US1 (T007–T009)**: after Foundational. This is the MVP.
- **US2 (T010–T011)**: after US1 (it depends on `#prepareClip`).
- **US3 (T012–T014)**: after US1 (it reuses `#prepareClip`). It can run alongside US2 in principle, but both edit `test/announce.test.js`, so run them one after the other.
- **US4 (T015–T020)**: after Foundational. T015 and T018 (config) can start once Foundational is done. T016 depends on T013 (US3). T017 and T019 depend on T008 (US1).
- **Polish (T021–T023)**: T021 can start any time after the design is settled. T022 comes after all stories. T023 comes after T022 and a deploy.

### Parallel opportunities

- T002 (test file) ∥ T003 (`wav.js`) ∥ T005 (`announcer.js`)
- T015 (test file) ∥ T018 (`config.js`) ∥ T021 (`README.md`)
- Every test task edits `test/announce.test.js`, so test tasks never run in parallel with each other.

### Parallel example: Foundational

```text
Task: "T002 Write failing padWav unit tests in test/announce.test.js"
Task: "T003 Refactor chunk walking in server/announce/wav.js"
Task: "T005 Add leadMs/tailMs to DEFAULT_TIMINGS in server/announce/announcer.js"
```

## Implementation Strategy

### MVP first (User Story 1)

1. T001, then T002–T006 (Foundational)
2. T007–T009 (US1: speech padded)
3. **Stop and validate**: run `npm run test:unit`. This slice can go to the Denon for an early A/B check (issue §5, step 2).

### Incremental delivery

1. US1 → US2 (tail silence proven) → US3 (recordings and uploads) → US4 (settings and diagnostics) → Polish
2. Each story adds coverage without changing the behavior of the one before it.
3. Sign-off needs T023 on the receiver. Green tests prove the padding is correct, not that the Denon stops clipping.

# Feature Specification: Announcements Play in Full, With Nothing Carried Over

**Feature Branch**: `001-fix-announce-clipping`

**Created**: 2026-12-09

**Status**: Draft

**Input**: User description: "Issue #6: Bug: Announcements on the Denon AVR-S970H lose audio at both ends, and the lost audio plays in the next playback (clips have no silence padding; room restored on first \"stop\")"

## Background

On the Denon AVR-S970H, a spoken announcement such as "Hello there" loses its first and last parts. Sometimes the lost audio is heard at the start of the next thing the receiver plays. The app reports the announcement as completed successfully. The audio is not lost; the receiver holds it back. Two causes are suspected and neither is yet proven on the hardware:

1. The announcement audio has no silence at either end, so speech starts at the first instant of the stream and stops at the last. A receiver that needs a moment to make sound audible at the start (for example, coming out of mute at volume 0) loses the start of the speech. A receiver that still holds unplayed audio when the stream ends loses the end, or plays it later.
2. The room is restored (volume and mute put back) as soon as the speaker reports that it stopped, which can silence audio the receiver has not yet played.

The fix adds silence before and after every announcement clip whose length the app can measure, so anything a receiver drops or holds back is silence and not speech. The fix also records what happened during each announcement, so the next failure can be diagnosed from the server.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Spoken announcement is heard in full (Priority: P1)

A household member types a short message ("Hello there"), selects the Denon receiver, and presses **Announce**. Every word is heard from start to finish. Then the room goes back to what it was doing before.

**Why this priority**: Short typed messages are the main use of the Announce feature. When both ends are lost, a short message cannot be understood. This is the defect reported in Issue #6.

**Independent Test**: Announce a short typed message to one room and examine the audio the speaker receives. It must start with silence, then the full speech, then silence. The announcement's reported length includes the silence, and the room is not restored before that length has passed. On the Denon AVR-S970H, a listener hears every word.

**Acceptance Scenarios**:

1. **Given** the Denon is stopped on a station, muted, at volume 0, **When** the user announces "Hello there" at volume 26 with "Resume music afterwards" on, **Then** the whole message is heard and the receiver goes back to muted at volume 0. Playback is restored exactly as it is today for a stopped room.
2. **Given** the Denon is playing music, **When** the user announces a short message, **Then** the whole message is heard and the music resumes at its previous volume.
3. **Given** any room, **When** a spoken announcement is prepared, **Then** the audio sent to the speaker has a stretch of silence before the speech and a stretch of silence after it, and the reported announcement length includes both stretches.

---

### User Story 2 - Nothing from one announcement leaks into the next playback (Priority: P1)

The user makes two announcements one after the other, or makes an announcement and then starts music. The start of the second playback contains no audio from the first announcement.

**Why this priority**: Audio from an earlier announcement at the start of later playback is confusing. It is the same defect as Story 1, seen from the other end, and the same change fixes it.

**Independent Test**: On the Denon AVR-S970H, announce "Hello there" twice in a row. The second playback starts with silence and then the full message. Nothing from the first announcement is heard.

**Acceptance Scenarios**:

1. **Given** an announcement to the Denon has just finished, **When** a second announcement is made, **Then** the first sound heard is the start of the second message, not the end of the first.
2. **Given** an announcement to the Denon has just finished, **When** music is started on the receiver, **Then** no announcement audio is heard before the music.

---

### User Story 3 - Recorded messages and uploaded WAV files are protected the same way (Priority: P2)

A user records a voice message in the browser, or uploads a WAV file, and announces it. The recording is heard in full, with the same protection as typed messages.

**Why this priority**: Recordings and WAV uploads go to the receiver by the same path and have the same exposure. Typed speech is used more often, so it comes first.

**Independent Test**: Announce a recorded or uploaded WAV clip of known length. The audio served to the speaker is longer by exactly the added silence, the original sound is unchanged, and the reported length includes the silence.

**Acceptance Scenarios**:

1. **Given** a 0.5-second WAV recording, **When** it is announced, **Then** the reported announcement length is 0.5 s plus the lead and tail silence.
2. **Given** an uploaded MP3, M4A or FLAC file, **When** it is announced, **Then** it is played as it is (no silence added), its length is still reported as unknown, and the existing behavior for clips of unknown length does not change.
3. **Given** a WAV upload whose audio encoding the app cannot safely extend (for example, compressed WAV), **When** it is announced, **Then** it is played as it is, without error.
4. **Given** a WAV upload at the upload size limit, **When** it is announced, **Then** it is accepted and played. The added silence does not cause it to be rejected.

---

### User Story 4 - The operator can tune the silence and see what happened (Priority: P3)

The person who runs the server can change the length of the lead and tail silence without changing code, to suit their receivers. When the operator turns on diagnostic logging, the server records a timeline of each announcement, so a later report of clipping can be checked against what the speaker actually reported.

**Why this priority**: The defaults are an estimate. The suspected cause has not been confirmed on the hardware, and today the server records nothing about announcements. Tuning and diagnosis help, but the fix works without them.

**Independent Test**: Start the server with custom lead and tail values and confirm that the clip length changes to match. Start it with diagnostics on, make an announcement, and confirm that the log shows the timeline. With diagnostics off, nothing extra is logged.

**Acceptance Scenarios**:

1. **Given** the operator sets the lead silence to 0 and the tail silence to 0, **When** an announcement is made, **Then** the clip is played without added silence, as it was before this change.
2. **Given** diagnostics are on, **When** an announcement is made, **Then** for each room the log shows, with timestamps: the clip and its length, the play request, the speaker's reported state changes and track changes, how the wait ended (ended, timeout, cancelled, replaced, error, or skipped), and the restore steps.
3. **Given** diagnostics are off (the default), **When** an announcement is made, **Then** no announcement timeline is logged.
4. **Given** the operator sets the lead or tail silence to a value that is not valid, **When** the server starts, **Then** the default value is used for that setting.

---

### Edge Cases

- **8-bit audio**: silence in 8-bit PCM is the mid-point value, not zero. The added silence must be truly silent for 8-bit, 16-bit, 24-bit and 32-bit PCM clips.
- **Extra metadata in a WAV file** (for example, a `LIST` chunk before or after the audio): the metadata is kept and the file stays valid.
- **WAV files whose header gives the data size as unknown** (0 or the maximum value, as some streaming encoders write): the app uses the actual audio length, and the padded file has correct sizes.
- **Odd-sized audio data** with a padding byte: the padded file stays correctly aligned.
- **Multi-channel audio**: silence is added as whole frames, so channels stay aligned.
- **Cancelling an announcement during the lead or tail silence**: the room is restored at once, the same as a cancel at any other time.
- **Very short clips** (well under a second): the whole announcement still plays. The silence makes up most of the clip, which is expected.
- **The clip is longer than before**, so the "has not finished yet" and "gave up waiting" timers measure from the padded length, not the original length.
- **The simulator** has no output buffer, so automated tests can prove that the padding is correct but cannot prove that the Denon stops clipping. A manual check on the receiver is required.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: The system MUST add a configurable length of silence before (lead) and after (tail) the audio of every announcement clip that is uncompressed PCM WAV. This applies to synthesized speech, browser recordings and uploaded WAV files.
- **FR-002**: The added silence MUST be digitally silent for the clip's sample format (the mid-point value for 8-bit unsigned PCM, zero for signed PCM). It MUST be added as whole sample frames for all channels.
- **FR-003**: The original audio samples MUST be kept unchanged and in the same order. Only silence is added around them.
- **FR-004**: The padded clip MUST be a valid WAV file. The file's stated sizes MUST match its contents, and other metadata sections in the original file MUST be kept.
- **FR-005**: The reported announcement length, and every timer that depends on it (end-of-clip limit, grace period), MUST use the length of the padded clip.
- **FR-006**: Clips the system cannot safely pad, which are MP3, M4A, FLAC, and WAV files that are not PCM or cannot be read, MUST be played exactly as received. Their current length handling MUST stay the same.
- **FR-007**: The upload size limit MUST be checked on the file as the user sent it, before padding. A file accepted at upload MUST NOT be rejected later because of the added silence.
- **FR-008**: The lead and tail silence lengths MUST have defaults of 750 ms lead and 1000 ms tail. The server operator MUST be able to change them through configuration. A value of 0 MUST turn off that end's padding. Values that are not valid (negative, not a whole number, or more than 10 000 ms) MUST fall back to the default, and the server MUST warn about them at startup.
- **FR-009**: The system MUST have an optional diagnostic mode, off by default and turned on by the operator. In this mode the system logs a timestamped timeline for each announcement and each room. The timeline contains the clip length, the play request, the speaker's reported play state and now-playing changes, how the wait ended, and the restore actions.
- **FR-010**: Diagnostic logging MUST NOT include the announcement text or audio content beyond what identifies the clip (its kind and length). This keeps private messages out of server logs.
- **FR-011**: The behavior of announcements that are cancelled, replaced by a listener, or fail on one room MUST stay as it is now. The only difference is that the clip is longer.
- **FR-012**: Documentation MUST describe the new settings, the added delay for each announcement, and the fact that MP3, M4A and FLAC uploads are not padded.

### Key Entities

- **Announcement clip**: the audio a speaker fetches and plays. Attributes: format (WAV or other), length (known for WAV, unknown otherwise), and whether silence was added.
- **Padding settings**: lead silence length and tail silence length, set by the operator for the whole server.
- **Announcement timeline** (diagnostic only): an ordered, timestamped list of events for one announcement and room, from the play request to the end of the restore.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: On the Denon AVR-S970H, 10 announcements of "Hello there" in a row, each starting from muted at volume 0, are all heard in full with no word or syllable missing at either end.
- **SC-002**: On the Denon AVR-S970H, in the same 10 announcements and in 3 more made while music plays, no audio from an earlier announcement is heard at the start of any later playback.
- **SC-003**: Every padded WAV clip is exactly lead + tail longer than the original, within one sample frame, and its original sound is identical, sample for sample.
- **SC-004**: With the default settings, an announcement interrupts a room for no more than 2 seconds longer than the same announcement did before the change (1.75 s of added silence plus at most 0.25 s of overhead), and music resumes within that extra time.
- **SC-005**: With diagnostics on, an operator can tell from the server log alone whether each room's announcement ended normally, timed out, was cancelled or replaced, or failed.
- **SC-006**: All existing announcement behaviors (restore volume and mute, resume music, cancel, one at a time, unknown-length uploads) still pass their automated checks.

## Assumptions

- Silence padding is the primary fix. A separate fixed "drain" delay after the speaker reports a stop is **out of scope**: the tail silence already gives the receiver time to finish playing before the room is restored, and the diagnostic log will show whether a drain delay is still needed.
- Padding lengths are **server-wide**, not per room or per speaker model. Per-room settings are out of scope until there is evidence that different receivers need different values.
- The defaults (750 ms lead, 1000 ms tail) come from the issue's estimate. They may be tuned on the Denon during manual verification, and the final values will be recorded.
- Transcoding MP3, M4A or FLAC so that they can be padded is out of scope, because it would add a new system dependency.
- Each announcement takes about 1.75 s longer with the defaults. This is accepted as the cost of the fix.
- Diagnostic output goes to the server's standard log, which the operator already reads on the VM. No new log storage or UI is added.
- Whether other HEOS speakers (HEOS 1/3/5) also clip is not known. The fix applies to all speakers the same way, and verification is required only on the Denon AVR-S970H.

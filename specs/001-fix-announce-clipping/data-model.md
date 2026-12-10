# Data Model: Announcements Play in Full, With Nothing Carried Over

No persistent data. All entities live in memory for the length of one announcement, or for the life of the process.

## Announcement clip (existing, `ClipStore` entry)

| Field | Type | Notes |
|---|---|---|
| `name` | string | `<uuid>.<ext>`. Unchanged. |
| `contentType` | string | From `sniffAudio`. Unchanged. |
| `bytes` | number | Size of the **stored** (padded) file |
| `durationMs` | number \| null | Computed from the **stored** buffer. For a padded WAV it includes the lead and tail silence. `null` for MP3, M4A and FLAC (unchanged). |
| `timer` | Timeout \| null | Unchanged |

**Rule**: the upload size limit (`limits.maxAudioBytes`) is checked against the buffer as the user sent it, before padding. `bytes` can be larger than the limit by up to (lead + tail) × byte rate.

## Padding settings (new, part of `Announcer.timings`)

| Field | Type | Default | Validation |
|---|---|---|---|
| `leadMs` | integer ms | 750 | 0 to 10 000. 0 turns off lead padding. |
| `tailMs` | integer ms | 1000 | 0 to 10 000. 0 turns off tail padding. |

Source: `DEFAULT_TIMINGS`, overridden by `config.announce.leadMs` and `config.announce.tailMs` when the operator sets them (see [contracts/configuration.md](./contracts/configuration.md)).

## WAV layout (derived inside `wav.js`, not stored)

| Field | Meaning |
|---|---|
| `formatTag` | `fmt ` audio format. 1 = PCM, 0xFFFE = extensible (then the sub-format decides). |
| `channels`, `sampleRate`, `byteRate`, `blockAlign`, `bitsPerSample` | From `fmt ` |
| `dataOffset` | Byte offset of the `data` chunk header |
| `dataStart` | `dataOffset + 8` |
| `dataBytes` | Actual audio bytes. The declared size, limited to the bytes present, or "to the end of the file" when the declared size is 0 or 0xFFFFFFFF. |
| `afterData` | Offset of the first chunk after `data` (after its pad byte), or the end of the file |

**Padding is allowed** when: `formatTag` is PCM (directly or as the extensible sub-format), `bitsPerSample` is 8, 16, 24 or 32, `blockAlign` > 0, `sampleRate` > 0, and the new data size is at most 0xFFFFFFFF.

## Announcement timeline entry (new, diagnostic only, not stored)

| Field | Type | Notes |
|---|---|---|
| `id` | string | First 8 characters of the announcement's `state.id` |
| `elapsedMs` | integer | Milliseconds since the announcement started (`state.startedAt`) |
| `pid` | integer \| `-` | Target player, or `-` for announcement-wide events |
| `event` | string | One of `clip`, `play`, `state`, `now_playing`, `progress`, `playback_error`, `outcome`, `restore`, `phase` |
| `fields` | key=value pairs | Event-specific (see [contracts/diagnostic-log.md](./contracts/diagnostic-log.md)). **Never** the announcement text. |

### Per-room wait outcome (existing, `target.outcome`)

`ended` | `timeout` | `cancelled` | `replaced` | `error` | `skipped`. Unchanged. It is now also logged as an `outcome` timeline entry when diagnostics are on.

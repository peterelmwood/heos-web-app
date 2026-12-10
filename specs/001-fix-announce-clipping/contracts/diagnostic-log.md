# Contract: Diagnostic Log

Written only when the `Announcer` has a `log` function, which happens when `HEOS_ANNOUNCE_DEBUG` is on. One line per event:

```text
[announce] <id8> +<elapsedMs>ms <pid|-> <event> [key=value ...]
```

- `id8`: the first 8 characters of the announcement id
- `elapsedMs`: whole milliseconds since `state.startedAt`
- `pid`: the target player id (may be negative), or `-` for announcement-wide events
- Values that contain spaces are double-quoted

## Events

| Event | pid | Fields | When |
|---|---|---|---|
| `clip` | `-` | `kind=speech\|audio`, `format=<wav\|mp3\|m4a\|flac>`, `durationMs=<n\|unknown>`, `padded=<yes\|no>`, `leadMs`, `tailMs` | After the clip is prepared and stored |
| `play` | target | `url=<clip name only>` | Just before `playUrl` is sent |
| `state` | target | `state=<play\|pause\|stop>` | Each `player_state_changed` for that pid while waiting |
| `now_playing` | target | — | Each `player_now_playing_changed` for that pid while waiting |
| `progress` | target | `cur=<ms>`, `duration=<ms>` | **First** progress tick after the switch only (later ticks are not logged) |
| `playback_error` | target | `error="<text>"` | `player_playback_error` for that pid |
| `outcome` | target | `outcome=<ended\|timeout\|cancelled\|replaced\|error\|skipped>` | When the wait for that room settles |
| `restore` | target or member | `action=<stop\|volume\|mute\|replay\|cue>`, plus `level=<n>` for volume | Each restore command sent |
| `phase` | `-` | `phase=<playing\|restoring\|done\|cancelled\|failed>` | Each phase change after preparing |

## Privacy

The announcement **text** and the audio **label** are never written. `url` contains only the clip's random file name, not the host.

## Example

```text
[announce] 3f9c2a1b +12ms - clip kind=speech format=wav durationMs=2715 padded=yes leadMs=750 tailMs=1000
[announce] 3f9c2a1b +40ms - phase phase=playing
[announce] 3f9c2a1b +41ms -400641054 play url=5d1e7a90-….wav
[announce] 3f9c2a1b +180ms -400641054 now_playing
[announce] 3f9c2a1b +190ms -400641054 state state=stop
[announce] 3f9c2a1b +930ms -400641054 state state=play
[announce] 3f9c2a1b +3410ms -400641054 state state=stop
[announce] 3f9c2a1b +4115ms -400641054 outcome outcome=ended
[announce] 3f9c2a1b +4116ms - phase phase=restoring
[announce] 3f9c2a1b +4130ms -400641054 restore action=volume level=0
[announce] 3f9c2a1b +4142ms -400641054 restore action=mute
[announce] 3f9c2a1b +4160ms - phase phase=done
```

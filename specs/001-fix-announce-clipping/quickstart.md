# Quickstart: Verifying the Announcement Padding Fix

## 1. Automated (any machine, no speaker needed)

```powershell
npm ci
npm run test:unit
```

Expected: all tests pass, including the new ones in `test/announce.test.js`:

- `padWav`: sizes, silence values for 8-bit and 16-bit, stereo frame alignment, original samples unchanged, `LIST` chunks kept, unknown data size, odd sizes, non-PCM and non-WAV input returned unchanged ([contracts/pad-wav.md](./contracts/pad-wav.md)).
- The announcer: a speech clip and a WAV upload report `durationMs` = original + lead + tail. MP3 still reports `null`. An upload just under the size limit is still accepted. The defaults pad by 750 ms and 1000 ms.
- Diagnostics: the timeline lines match [contracts/diagnostic-log.md](./contracts/diagnostic-log.md) and never contain the message text. Nothing is logged without a logger.
- Configuration: `parseMsSetting` accepts and rejects values as in [contracts/configuration.md](./contracts/configuration.md).

Then run the full suite, including the browser tests, to check that the UI did not regress:

```powershell
npm test
```

## 2. Simulator smoke test (local)

```powershell
$env:HEOS_MOCK='1'; $env:HEOS_ANNOUNCE_DEBUG='1'; npm start
```

Open http://localhost:3000 → **Announce** → speak "Hello there" to any room. The console shows `[announce] … clip … padded=yes leadMs=750 tailMs=1000`, followed by the per-room timeline. `curl localhost:3000/api/announce` shows a `durationMs` about 1750 ms longer than the bare speech.

## 3. Manual hardware check (required for sign-off: SC-001, SC-002)

The simulator has no output buffer, so only the receiver can show whether the fix works.

1. Deploy the branch to the `heos-web` VM (the `heos-web-deploy` skill), with `HEOS_ANNOUNCE_DEBUG=1` in the service environment for the test.
2. Set the Denon AVR-S970H to: stopped on a station, muted, volume 0.
3. Announce **Hello there** at volume 26 with "Resume music afterwards" on. **Expect**: every word is heard, and the receiver goes back to muted at volume 0.
4. Repeat 10 times in a row. **Expect**: no clipping at either end, and no leftover audio at the start of any announcement (SC-001, SC-002).
5. Start music, then announce 3 times while it plays. **Expect**: the full message each time, the music resumes, and no announcement audio comes before the music (SC-002).
6. Read the app's service log on the VM (the systemd unit installed by the deploy, see the `heos-web-deploy` skill) and filter it for `[announce]` lines. Check that each run's `outcome` is `ended` and note how long it was from `state=play` to `state=stop` compared with `durationMs`.
7. If any clipping remains, raise `HEOS_ANNOUNCE_LEAD_MS` or `HEOS_ANNOUNCE_TAIL_MS` and repeat. Record the final values in the PR.
8. Turn `HEOS_ANNOUNCE_DEBUG` back off (optional).

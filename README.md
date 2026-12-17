# heos-web-app

[![CI](https://github.com/peterelmwood/heos-web-app/actions/workflows/ci.yml/badge.svg)](https://github.com/peterelmwood/heos-web-app/actions/workflows/ci.yml)

A browser-based controller for [HEOS](https://www.denon.com/en-us/category/heos/) multi-room audio
(Denon / Marantz) that reproduces the way the HEOS mobile app lets you pick music: browse your
sources, drill into artists, albums, playlists and radio, then send what you found to any room with
**Play Now**, **Play Next**, **Add to End of Queue** or **Replace Queue and Play**.

It runs on your own machine, talks the native HEOS CLI protocol over TCP, and needs no cloud service
or vendor SDK.

```bash
npm install
npm start          # discover a speaker on the LAN, then open http://localhost:3000
npm run demo       # no hardware? run against the built-in HEOS simulator
```

## What it does

**Music tab — selecting music, the way the app does it**

- Lists every source the system exposes: Local Music (DLNA/media servers), Playlists, History,
  HEOS Favorites, AUX inputs, and each signed-in streaming service. Services you are not signed in
  to are shown greyed out with a "Sign in required" badge, exactly like the app.
- Drills through the container hierarchy — Artists → albums → tracks, Genres, playlists, radio
  categories — with a back stack, artwork, and paged loading for large libraries.
- The browser's Back and Forward (or the phone's back gesture) retrace the tabs and levels you opened,
  with lists, searches and scroll position as you left them. Every level has its own address, so a
  reload stays put and a bookmark works. With a menu or form open, Back closes that first. Switching
  profile clears the trail: Back never shows one listener what another was browsing.
- **Search songs** finds a song in every source with one search; see
  [Searching songs](#searching-songs). A search can be saved under a name, for each profile, and
  opened again on any device.
- Per-source search using the criteria the service itself advertises (Artist / Album / Track for a
  library, Station for TuneIn).
- Every row has the "…" action sheet with the four HEOS add-criteria, plus **Add to / Remove from
  HEOS Favorites** for stations. Tapping a track plays it immediately; tapping a container opens it.
- A container header (album, playlist, artist) offers **Play** and **Add to Queue** for the whole
  thing.
- A room chip in the header picks which room the music you select is sent to.
- Radio stations are streamed with `play_stream` rather than enqueued, and AUX/line inputs are
  browsable per player and playable on any room — both matching real HEOS behaviour.
- Escape hatch: play an arbitrary stream URL.

#### Searching songs

A song is found when every word of the search is in its title, artist or album. Results arrive per
source, so a slow or failing one does not hold up the others.

| Source | How it is searched |
| --- | --- |
| Local media servers, and services that let other apps search for songs (such as Tidal) | The source searches its own catalogue |
| Amazon Music and other services without a song search | The app reads **your library** in that service and searches that. Songs outside your library are not found: open the service's own app to add them |
| Media servers without a song search, Playlists, History | The app reads all their songs and searches those |
| HEOS Favorites, TuneIn and other radio services, AUX inputs | Not searched: they hold stations and inputs |

Reading a large library takes minutes the first time, at roughly 4 seconds per 100 songs. Songs found
so far are shown meanwhile. What was read is kept in memory for a day (Playlists and History for 5
minutes), and **Read again** reads it anew. Reading stops at 20,000 songs.

Searching has connections of its own to the speaker, so it does not delay volume or playback.

**Rooms tab**

- A card per player: current track, transport controls, volume and mute.
- HEOS-style grouping: pick a leader, tick the rooms that join it, save. Grouped rooms collapse into
  one card and transport/volume commands are routed to the group leader.
- A settings sheet for HEOS account sign-in, device discovery, and connecting to a device by address.

**Now Playing tab**

- Artwork, title/artist/album, live progress, transport, shuffle and three-state repeat, volume, and
  a one-tap favourite button while radio is playing.
- The play queue: reorderable numbering, tap to jump, swipe-free remove, clear, and save-as-playlist.

**Profiles and kids**

- **Say who is listening.** The chip at the top of the Music tab opens a picker. There are no
  passwords: a profile is just a name and a kind, **adult** or **kid**. Adults add, rename and delete
  profiles from the same sheet, and use the app exactly as before.
- **What a kid sees.** While a kid profile is picked, explicit songs are left out of browsing, search,
  favourites, history, playlists, the queue tools and the Play and Add to Queue buttons on albums and
  playlists. A list says how many it hid ("3 hidden"), never what they were. Playing a whole album
  plays only its allowed tracks ("Queued 4 of 7"). The stream-URL escape hatch is not offered.
- **OK for kids.** An adult can mark a song, album or radio station as OK for kids from its "…" menu,
  and take the mark off again. Kids see radio stations only once they are marked OK.
- **A head start.** In the background, about a minute after start and then daily, only when a kid
  profile exists, the app slowly checks the music it already knows about (local media servers, HEOS
  playlists, favourites and History), so a kid's lists are ready when they are opened.

**Announce tab**

Something the HEOS app does not do: say something to the house.

- **Type it, record it, or pick a file.** Typed text is spoken by a voice on the machine running
  this app; a recording is captured in the browser; a file can be any WAV, MP3, M4A or FLAC — a door
  chime, say.
- **Choose the voice.** When the server has more than one, a **Voice** menu appears under the text.
  Each device remembers its own choice.
- **Choose the outputs.** Tick any set of rooms. A group counts as one output, because a grouped
  room cannot play something its group is not playing.
- **Each room is put back afterwards.** Its volume and mute are restored, and whatever was playing
  — a queue track, a radio station, a line input — starts again. A room that was silent stays
  silent. A **Stop** button cuts an announcement short and restores every room at once.
- Optionally play at a set volume, so a room turned down low still hears it.

A mini player sits above the tab bar on the other tabs. Everything updates live over a WebSocket fed
by HEOS change events — volume changed on the speaker's own buttons shows up here immediately.

## Running it

### Against real hardware

```bash
npm start
```

On startup the server sends an SSDP `M-SEARCH` for `urn:schemas-denon-com:device:ACT-Denon:1` and
connects to the first speaker that answers on CLI port 1255. Any one speaker is enough — the CLI on
that device proxies the whole HEOS system, including players it is grouped with.

If discovery is blocked on your network (common with VLANs, Docker bridge networks, or a Wi-Fi AP
with multicast filtering), point at a speaker directly:

```bash
HEOS_HOST=192.168.1.50 npm start
```

You can also connect at runtime from the Rooms tab → ⓘ → *Connect to a device by address*.

### Without hardware

```bash
npm run demo
```

This starts `MockHeosDevice`, an in-process TCP server that speaks the real CLI protocol, backed by
a fake library of 8 artists, 15 albums, 4 playlists, 11 radio stations and 4 rooms. The rest of the
stack — connection, client, REST API, browser — is byte-for-byte identical to the hardware path, so
the simulator is also what the test suite runs against. Cover art is generated as SVG on the fly, so
the demo works with no internet access at all.

If discovery finds nothing, the app falls back to the simulator automatically rather than showing an
empty screen. Set `HEOS_MOCK_FALLBACK=0` to get a "not connected" screen instead.

### Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port for the web UI |
| `HOST` | `0.0.0.0` | HTTP bind address |
| `HEOS_HOST` | — | Skip discovery, connect straight to this speaker |
| `HEOS_PORT` | `1255` | HEOS CLI port |
| `HEOS_MOCK` | `0` | Force the simulator |
| `HEOS_MOCK_FALLBACK` | `1` | Use the simulator when discovery finds nothing |
| `HEOS_DISCOVERY_TIMEOUT` | `5000` | How long to listen for SSDP replies, in ms |
| `HEOS_DATA_DIR` | `./data` | Where profiles, saved searches, kid approvals and checked verdicts are kept |
| `HEOS_CONTENT_CHECK` | `auto` | How explicit music is detected: `auto`, `online`, `mock`, or `none` (sends nothing; kids then see only approved songs and songs labelled `[Clean]` or similar) |
| `HEOS_USERNAME` / `HEOS_PASSWORD` | — | HEOS account, signed in on connect to unlock services |
| `HEOS_PUBLIC_URL` | derived | Origin the *speakers* fetch announcement audio from, e.g. `http://192.168.1.20:3000` |
| `HEOS_TTS_ENGINE` | `auto` | `auto`, `say`, `espeak`, `sapi`, `command`, `tone`, or `none` |
| `HEOS_TTS_VOICE` | — | The default voice, by the name the speech engine knows it by |
| `HEOS_TTS_VOICES` | the engine's own | The voices to offer, as `id=Label,id=Label`; see [Choosing voices](#choosing-voices) |
| `HEOS_TTS_COMMAND` | — | Your own speech command; see [Announcements](#announcements) |
| `HEOS_ANNOUNCE_LEAD_MS` | `750` | Silence before each WAV announcement, in ms (0–10000; `0` turns it off) |
| `HEOS_ANNOUNCE_TAIL_MS` | `1000` | Silence after each WAV announcement, in ms (0–10000; `0` turns it off) |
| `HEOS_ANNOUNCE_DEBUG` | `0` | Log a timeline of each announcement; see [Announcements](#announcements) |

Credentials are only ever sent to the speaker over the local `sign_in` command; nothing is stored on
disk. (Profiles, saved searches, kid approvals and content verdicts are kept in `HEOS_DATA_DIR`.) `HEOS_DATA_DIR`
must be writable and must survive upgrades: for a service install, point it at somewhere like
`/var/lib/heos-web-app`, not at the release folder that an upgrade replaces.

## Announcements

HEOS has no "announce" command. What it has is `browse/play_stream?url=…`, which makes a player
fetch an audio file over HTTP and play it — in place of whatever it was doing. So an announcement is
a small transaction, run for each chosen output:

1. **Snapshot** what is playing, the play state, volume and mute.
2. **Interrupt**: set the announcement volume and tell the player to play the clip, which this
   server hosts for a minute under a random name.
3. **Wait** for the clip to finish.
4. **Restore** volume and mute first — so resumed music is never too loud — then the music.

### Getting a voice

Typed announcements need a speech engine on the machine running this app. Nothing is sent to a cloud
service.

| Platform | Engine | Setup |
| --- | --- | --- |
| macOS | `say` | built in |
| Windows | SAPI, through PowerShell | built in |
| Linux | eSpeak NG | `sudo apt install espeak-ng` |

For a better voice than those, point `HEOS_TTS_COMMAND` at anything that reads text from the file
named by `$HEOS_TTS_TEXT_FILE` and writes a WAV to `$HEOS_TTS_OUTPUT`. The chosen voice is in
`$HEOS_TTS_VOICE`. [Piper](https://github.com/OHF-Voice/piper1-gpl), for instance, with two of its
voices downloaded to `/opt/voices`:

```bash
HEOS_TTS_COMMAND='python3 -m piper_tts --data-dir /opt/voices -m "$HEOS_TTS_VOICE" -f "$HEOS_TTS_OUTPUT" --input-file "$HEOS_TTS_TEXT_FILE"' \
HEOS_TTS_VOICE=en_US-lessac-medium \
HEOS_TTS_VOICES='en_US-lessac-medium=American,en_GB-alan-medium=British' npm start
```

The text always reaches the engine through that file, never on a command line, so nothing typed into
the app can be read as an option or as shell syntax. With no engine at all, recording and audio
files still work. The simulator substitutes a chime so `npm run demo` works anywhere; that
placeholder is never used for real speakers.

### Choosing voices

The Announce tab offers the voices the speech engine has in the server's language. The default comes
first: `HEOS_TTS_VOICE` if set (`Samantha`, `en-gb`, …), otherwise whatever the engine uses by itself.
With fewer than two voices there is no choice, and no menu.

Set `HEOS_TTS_VOICES` to decide what is offered instead: to give voices friendlier names, to add other
languages, or to add eSpeak NG's variants, which are not listed by themselves:

```bash
HEOS_TTS_VOICES='en-us=American,en-gb=British,en-us+f3=American (female)' npm start
```

- A custom `HEOS_TTS_COMMAND` cannot be asked for its voices, so it has no menu without this setting.
- Labels cannot contain commas. The names are not checked against the engine, so try each one.
- Listing a single voice hides the menu. It does not make that voice the default; `HEOS_TTS_VOICE` does.
- The engine is asked once, so restart the server after installing a voice.
- On Windows, a voice that is not installed is reported when announcing; the default voice does not
  stand in for it.

### Things to know

- **The speakers must be able to reach this server.** They fetch the clip themselves. The address is
  taken from the connection to the HEOS system, which is right on an ordinary LAN; behind Docker,
  NAT or a reverse proxy, set `HEOS_PUBLIC_URL`. It has to be plain `http` — HEOS devices refuse
  certificates they do not know — and under 255 characters, a firmware limit.
- **Recording needs a secure page.** Browsers only hand out the microphone over https or on
  `localhost`. A phone opening the app at `http://192.168.x.x:3000` can type an announcement or send
  a file, but cannot record one.
- **A resumed track starts from its beginning.** The HEOS protocol has no seek command.
- **A line input borrowed from another room** is resumed correctly if it was selected in this app.
  HEOS reports only the input's name, not whose it is, so one chosen from another controller comes
  back as the room's own input of that name.
- **Rooms are not sample-synchronised** unless they are grouped: each output fetches and plays the
  clip on its own, so adjacent rooms can be a fraction of a second apart. Group them first if that
  matters.
- **There is no sign-in**, here or anywhere else in the app: anyone who can reach the port can make
  the speakers talk. Keep it on a network you trust, as you would the HEOS app itself.
- **Announcements are padded with silence.** Some receivers (a Denon AVR-S970H, for one) take a
  moment to become audible when a stream starts, and hold back the last of it when it stops — to
  play it at the start of whatever comes next. So WAV clips (speech, recordings and WAV uploads) get
  0.75 s of silence before the audio and 1 s after, which those receivers can lose harmlessly. Each
  announcement takes about 1.75 s longer as a result; tune it with `HEOS_ANNOUNCE_LEAD_MS` and
  `HEOS_ANNOUNCE_TAIL_MS`. MP3, M4A and FLAC uploads are played as sent, without padding.
- **Diagnosing a speaker.** With `HEOS_ANNOUNCE_DEBUG=1` the server logs a timestamped line for each
  step of each announcement — the clip and its length, the play request, every state the speaker
  reports, how the wait ended, and what was restored — prefixed `[announce]`. The message text is
  never logged. To make a test announcement from a terminal, run
  `node scripts/play-test-audio.mjs --help`: it plays a sentence or a steady tone in one room
  through a running copy of this app, and prints how the announcement went.
- **Kid profiles check song titles online.** Titles are checked online only when a kid profile
  exists. To tell whether a song is explicit, the song's title, artist and album — never a profile
  name — are sent to Deezer's and Apple's public catalogues. Set `HEOS_CONTENT_CHECK=none` to send
  nothing; kids then see only songs marked OK for kids and songs labelled `[Clean]` or similar.
- **Kid profiles stop accidents, not determined kids.** Anyone can pick an adult profile. The filter
  controls what a kid profile can put on, not what plays nearby: what an adult plays in a room is
  shown as-is.
- **One announcement at a time.** A second is refused until the first has finished; otherwise it
  would save the first one's clip and volume as "what the room was doing" and restore to that.

The delicate part is knowing when a clip has finished, because the protocol never says so and the
order of state events around a source change is undocumented. `server/announce/announcer.js` keeps
two things apart: a player having *accepted* the stream (it reports a new now-playing) and a player
actually *playing* it (a `play` state, or progress ticks after the switch). A speaker typically
announces the switch, reports a stop as it drops the old source, and only then spends a while
buffering — so a stop means "the clip ended" only once the clip is known to have been playing, and
even then only if the player still says so a moment later. Timers back every stage, so a speaker
that reports nothing at all still gets its room back, and a clip that outlasts its limit is stopped
rather than left running.

## How it is put together

```
server/
  heos/
    protocol.js     heos:// command building, response/message parsing, error ids
    connection.js   one TCP socket, serialised command queue, heartbeat, reconnect
    client.js       high level API; normalises "yes"/"true"/strings into real types
    search-lines.js the extra connections that searches and library reading use
    discovery.js    SSDP M-SEARCH + UPnP friendly-name lookup
    manager.js      picks configured host → discovery → simulator, owns the client
    mock/           the device simulator and its fake catalogue
  announce/
    announcer.js    snapshot → interrupt → wait → restore, per output
    tts.js          finds a speech engine on the host and drives it
    voices.js       reads the list of voices each engine prints
    clips.js        short-lived hosting of the audio speakers fetch
    wav.js          WAV header parsing, and recognising audio by its content
  library/          reads the songs of a source, and searches songs in every source
  searches/         saved searches, per profile
  api/              REST surface, announcement endpoints, generated SVG artwork
  ws/hub.js         broadcasts HEOS events, enriched with fresh player state
public/             zero-build ES modules: dom helpers, store, four views
  js/router.js      addresses and browser history; the only code that touches window.history
  js/levels.js      what is kept of a Music level so Back and reload can show it again
  js/match.js       decides whether a song matches a search; shared with the server
  js/song-search.js one search over every source: paging, progress and retries
test/               unit tests + end-to-end tests over real TCP + browser tests
```

Two details worth knowing if you extend it:

- **HEOS processes one command per connection at a time.** `connection.js` therefore queues commands
  and correlates each response by command path, swallowing the `command under process`
  acknowledgement that long browses send first. `player/get_queue` is the exception: a stopped Denon
  AVR-S970H takes 20 seconds to answer it but handles everything else in the meantime, so once it is
  acknowledged the other commands go ahead. A second `get_queue` would cancel the first, so that one
  waits. Anything else that is slow and that nobody is waiting on must not share the connection that
  volume and playback use: `client.js` sends searches and library reading over the connections in
  `search-lines.js`.
- **The wire format is inconsistent.** Containers use `"yes"`/`"no"`, source availability uses
  `"true"`/`"false"`, ids are strings, and the `message` field is a percent-encoded query string.
  All of that is normalised in `client.js` so no other layer has to care.

## REST API

The browser client is a normal consumer of the HTTP API, so anything the UI can do you can script:

```bash
curl localhost:3000/api/sources
curl 'localhost:3000/api/browse?sid=1024&cid=albums'
curl 'localhost:3000/api/search?sid=1024&q=night&scid=3'
curl localhost:3000/api/search/sources                       # what can be searched for songs, and how
curl 'localhost:3000/api/search/songs?sid=1024&q=night'      # songs only; also works without a song search
curl -X POST localhost:3000/api/play \
     -H 'content-type: application/json' \
     -d '{"pid":100001,"sid":1024,"cid":"album:1.1","action":"REPLACE_AND_PLAY"}'

# Announcements: speak text, or send a file as the raw request body
curl -X POST localhost:3000/api/announce \
     -H 'content-type: application/json' \
     -d '{"text":"Dinner is ready","pids":[100001,100002],"volume":45}'  # "voice":"en-gb" is optional
curl -X POST 'localhost:3000/api/announce/audio?pids=100001&volume=45' \
     -H 'content-type: audio/wav' --data-binary @chime.wav
curl localhost:3000/api/announce            # the voices on offer, and progress of the one in flight
curl -X DELETE localhost:3000/api/announce  # stop it and restore the rooms
```

Profiles and kid approvals (`kind` is `adult` or `kid`; changes are refused while a kid profile is
active):

| Route | What it does |
| --- | --- |
| `GET /api/profiles` | List profiles |
| `POST /api/profiles` | Create one: `{"name": "...", "kind": "kid"}` |
| `PATCH /api/profiles/:id` | Rename or change kind |
| `DELETE /api/profiles/:id` | Delete a profile |
| `GET /api/kid-approvals` | List songs, albums and stations marked OK for kids |
| `POST /api/kid-approvals` | Mark one OK: `{"item": {...}}` |
| `DELETE /api/kid-approvals/:key` | Take the mark off |

Song search and saved searches. A saved search belongs to the profile in the `X-Heos-Profile` header,
or to "no profile" without one:

| Route | What it does |
| --- | --- |
| `GET /api/search/songs?sid=&q=&start=&limit=` | Search one source. Continue from `next` while `more` is true. While `reading` is set, ask again later for more |
| `POST /api/search/library/refresh` | Read a source's songs again: `{"sid": 13}` |
| `GET /api/searches` | List saved searches |
| `POST /api/searches` | Save one: `{"name": "...", "query": "...", "sources": null}`. `null` means every source |
| `PATCH /api/searches/:id` | Rename: `{"name": "..."}` |
| `DELETE /api/searches/:id` | Delete one |

`action` is one of `PLAY_NOW`, `PLAY_NEXT`, `ADD_TO_END`, `REPLACE_AND_PLAY`. Failures come back as
`{"error": "...", "eid": 6}`, carrying the device's own error id and wording.

## Tests

```bash
npm test              # everything
npm run test:unit     # protocol, client, launch and announcement tests — no browser needed
npm run test:browser  # the UI, driven in Chromium
```

The main files:

- `protocol.test.js` — command encoding and response parsing.
- `client.test.js` — boots the simulator on a real socket and drives the real client through
  browsing, paging, search, all four add-criteria, queue editing, transport, grouping, favourites,
  AUX inputs, change events, and a receiver that takes 20 seconds to report its queue.
- `startup.test.js` — spawns `node server/index.js` as a child process and checks it actually
  serves, including from a path containing a space and a symlink, and that bad input is rejected by
  the API rather than forwarded to the device.
- `announce.test.js` — runs announcements against the simulator, which fetches each clip over HTTP
  as a speaker would: rooms that were playing, paused, idle, on radio, on a line input and grouped
  are each restored correctly; cancelling; a listener taking the room over mid-announcement; and
  speakers that cannot fetch the clip, are slow to start it, never report that it started, never
  report that it ended, or are still playing it when the time limit runs out.
  Also WAV parsing, audio sniffing, and that announcement text cannot reach a shell.
- `forms.test.js` — what counts as a valid name, address, stream URL or account, and that the API
  refuses the same values the forms do.
- `router.test.js` — addresses, history entries (including Back while a sheet is open), and what is
  saved about a Music level, against a stand-in for the browser window.
- `search.test.js` — matching, the connections for searches, reading libraries, and searching every
  source, on the server and in the browser's search logic.
- `searches.test.js` — saved searches: what is valid, who can reach them, damaged files, and their API.
- `browser.test.js` — drives the real UI in Chromium against the real server: the browse hierarchy,
  the action sheet, the mini player, live progress from device events, search, volume interaction,
  announcing typed text, a microphone recording and an uploaded file, every form staying
  unsubmittable until its input is valid, and Back, Forward, reload and links on every screen.

The browser tests need a Chromium:

```bash
npx playwright install chromium
```

Without one they **skip** rather than fail, so `npm test` stays useful on a machine that only has
the runtime dependencies. They also honour `HEOS_TEST_CHROMIUM=/path/to/chrome` if you would rather
point at a browser you already have, and `HEOS_SKIP_BROWSER_TESTS=1` to opt out entirely.

They earn their keep: several bugs here were only reachable with a real pointer and a live
WebSocket — a volume drag that landed on 0 because the view rebuilt the slider mid-gesture, keyboard
adjustment that dropped every keypress after the first for the same reason, and one HTTP request per
pixel of slider travel. Each has an assertion, and each assertion was checked to fail when its fix
is reverted.

### Continuous integration

`.github/workflows/ci.yml` runs on every push to `main` and every pull request:

| Job | What it does |
| --- | --- |
| **Unit (Node 20, 22, 24)** | `npm ci` then `npm run test:unit` on every Node version `engines` claims; the Node 22 leg installs eSpeak NG so speech is tested for real |
| **Browser (Chromium)** | installs Chromium (cached on the lockfile's Playwright version) and runs `npm run test:browser` |
| **Audit** | `npm audit --omit=dev --audit-level=moderate` over the dependencies that ship |

The unit jobs set `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`, so only the browser job pays for a browser.
In-flight runs are superseded on pull requests but allowed to finish on `main`.

## Licence

MIT

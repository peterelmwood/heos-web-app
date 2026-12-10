# Kid profiles and an explicit-content filter

Date: 2026-12-08 · Status: draft for approval

## Why

The whole family uses this app, kids included. Peter wants to add an AI agent that takes plain-English
music requests ("play Shake It Off in the kitchen", "take the sad songs out of the queue"). Before the
agent, kids need to be kept away from explicit music — and the agent has to obey the same rule. This is
project 1 of 3:

1. **Kid profiles and a content filter** (this document).
2. A typed chat agent that finds music, edits the queue, nudges volume and makes announcements, using
   this filter.
3. A microphone button on top of the agent.

## Goals

- Anyone can say who they are by picking a profile — no passwords.
- While a **kid** profile is picked, explicit music is kept out of the **whole app**: browsing, search,
  favourites, history, playlists, radio, queue tools and the "Play"/"Add to Queue" buttons on albums and
  playlists. Not just the future agent.
- The filter is fast for the music the family already owns, because it is checked ahead of time.
- Adults use the app exactly as they do today.

## Non-goals

- **Stopping a determined kid.** Profiles prevent accidents. A kid can pick a parent's profile; that is
  accepted.
- **Rules on rooms.** The filter controls what a kid profile can *put on*, not what plays *near* a kid.
  If an adult plays an explicit album in the living room, that is the adult's call. No "this room is
  always clean" setting.
- The agent and the microphone (projects 2 and 3).
- Filtering the Announce tab.

## Anti-goals (would make this a failure even if it works)

- Kids seeing explicit songs, or explicit song *titles*, while browsing, searching or queueing on their
  profile. (Accepted exceptions: an explicit edition that can't be told apart from its clean edit, and
  whatever an adult is already playing in a room.)
- Adults losing anything they can do today, or the app getting slower for them.
- Telling an outside service *who* is asking. Song titles go to Apple; profile names never leave the
  machine.
- Tests or the demo (`npm run demo`) needing the internet.

## Constraints found

- **HEOS doesn't say what's explicit.** Browse, search, queue and now-playing data carry only name,
  artist, album, ids and artwork (`server/heos/client.js` `normaliseBrowseItem`, `normaliseQueueItem`).
- **Apple's public iTunes Search API does** (`trackExplicitness`: `explicit` / `cleaned` /
  `notExplicit`, plus `collectionExplicitness`), free and keyless, but limited to **about 20 calls a
  minute**. One `lookup?id=<collectionId>&entity=song` call returns a whole album's tracks.
- **Deezer's public API also does** (`explicit_lyrics`, `explicit_content_lyrics`), free and keyless,
  at **about 50 calls per 5 seconds** — some 30× Apple's allowance. At Apple's rate a 50-song kid search
  would take about three minutes to check; at Deezer's, a few seconds.
- **The app stores nothing today.** There is no data directory or settings file; the only persisted
  state is the target room in the browser's `localStorage` (`public/js/store.js`). This feature adds the
  first server-side storage.
- **No sign-in anywhere** (README, "Things to know"). Profiles keep that.
- **Playing a whole album or playlist is one HEOS command** (`/api/play` with a `cid` and no `mid` →
  `add_to_queue`). HEOS can't skip tracks inside it, so for kids the server has to add allowed tracks
  one by one.
- The simulator (`server/heos/mock`) is what the tests and demo run against, so it needs explicit data
  of its own.

## Approaches considered

(These were discussed as "check with Apple"; the outside catalogue is now Deezer first — see *How it
works*.)

- **A. Look songs up with Apple on demand, remember every answer.** Simple; the first browse of an
  unfamiliar part of a library fills in over a few seconds.
- **B. Kids see only what a parent approved.** Fully reliable and private, no outside lookup — but kids
  can't search for new music, and the agent couldn't find new songs for them, which undercuts project 2.
- **C. A plus a head start (chosen).** As A, and while the app is idle it slowly pre-checks the local
  library, HEOS playlists and favourites within the rate limit, so kids rarely wait on music the family
  owns. Streaming catalogues are too big to pre-check and are still checked on demand.

Ruled out: streaming services' own parental controls (they apply to the whole household's HEOS
account, not per person, and not every service has them); asking an AI whether a song is explicit (too
unreliable for a promise to kids).

**Picked: C**, because it keeps kids able to discover music (which the agent needs) while making the
everyday case — the family's own music — instant.

## What was decided

### Profiles

- A **profile chip** in the header next to the room chip shows who you are; tapping it opens a picker.
- Each **browser remembers its last pick** (`localStorage`), so a kid's tablet stays on the kid's
  profile.
- A **Profiles** section in the existing settings sheet (Rooms tab → ⓘ) adds, renames and removes
  profiles and marks each **Adult** or **Kid**. Changes are adults-only: while a kid profile is
  active, the server refuses them (T6 ruling). Anyone can still pick an adult profile — consistent with
  "accidents, not determined kids".
- Profiles are **stored on the server**, so every device sees the same list.

### What a kid sees

Every song gets one of four verdicts: **clean**, **explicit**, **unknown** (Apple has no match), or
**not checked yet**.

- Kids see only **clean** songs and songs a parent marked **OK for kids**. Explicit, unknown and
  not-yet-checked songs are **hidden, not greyed out**, so explicit titles stay off the screen.
- A quiet **"3 hidden"** note at the bottom of a list explains missing songs. While checks are running
  it reads "checking 5…" and the list fills in as answers arrive, without the kid reloading.
- **Radio:** kids see only stations a parent marked **OK for kids**. Stations can't be checked.
- **Album / playlist Play and Add to Queue** for a kid queue only the allowed tracks.
- **The queue** on Now Playing hides tracks a kid isn't allowed, with the same "N hidden" note, and a kid
  can't jump to them.
- The server **refuses** any play/queue request from a kid profile for a song that isn't allowed, so the
  rule holds even if the screen is out of date.
- **Only songs get verdicts.** Albums, artists, playlists, genres and folders always show; opening one
  shows its allowed songs, or "all 12 hidden". *(My call: album-level hiding would blank most of a
  library until checks finish. An album whose own cached verdict is explicit may be hidden for free.)*
- **Album/playlist Play on unchecked tracks** waits up to about 10 seconds for kid-priority checks, then
  queues what's allowed and says so ("Queued 8 of 12"). *(My call.)*
- **Search** shows allowed results as they're confirmed, with "checking N…" for the rest. *(My call.)*
- **Now Playing, the mini player, Rooms cards and the transport buttons are unchanged.** What a room is
  actually playing is shown as-is, and Next/Previous behave as today, even if an adult queued explicit
  music there — that falls under "adults are trusted with what plays near kids". The *queue list* still
  hides tracks a kid isn't allowed. *(My call, following Peter's "assume good faith" decision.)*
- **Play URL** is hidden from kids, since it can't be checked. **AUX/line inputs** stay available — a
  turntable or TV input is a deliberate, physical choice. *(My call.)*

### What an adult sees

- Everything, as today.
- Small badges on songs whose verdict is already known: **E** for explicit, **?** for unknown.
- An **"OK for kids"** toggle in the "…" action sheet for songs, **albums**, and stations. This is how
  home recordings, CDs the catalogues don't know, and radio stations get unlocked. An approval is tied to
  the **song itself** (normalised artist + title + album), not a source's id, so one approval covers the
  same song from every source and survives a media server rescan. *(My call.)*

## How it works (decided as calls, open to correction)

- **Filtering happens on the server**, so every tab — and later the agent — follows one rule. The
  browser sends the picked profile with every request (e.g. an `X-Heos-Profile` header added in
  `public/js/api.js`); no header means "adult", which is today's behaviour.
- **One content-check service** on the server, used by browse, search, queue and play routes. It:
  - answers from a **cache on disk** first;
  - otherwise queues a lookup with **Deezer** first and **Apple** only for songs Deezer can't match,
    each behind its own **rate limiter** kept under that service's limit and backing off on errors,
    with **kid-facing lookups ahead of the background sweep**. *(My call: Deezer's allowance makes kid
    search take seconds instead of minutes; Apple stays as a second opinion.)*
  - looks up **a whole album in one call** where it can; *(not built: songs are looked up one at a
    time.)*
  - pushes a WebSocket message when verdicts arrive, so open screens refill (`server/ws/hub.js`).
- **The source's own label wins.** Amazon Music, the family's streaming service, puts **"[Explicit]"**
  (and occasionally "[Clean]") in track titles. A song carrying such a label gets that verdict straight
  away, with no lookup, and no catalogue answer can override it. *(Found in the matching test below: the
  catalogues matched the clean edition for 5 of the 10 Amazon tracks labelled "[Explicit]", which under
  the "can't tell editions apart → show" rule would have shown them to kids.)*
- **Catalogue queries are loose, comparison is strict.** Send the primary artist and the title with
  version notes removed as plain search text (Deezer's quoted `artist:"…" track:"…"` syntax missed
  songs as ordinary as "Zombie" by The Cranberries); then apply the strict rule below to the results.
- **Matching a HEOS song to the catalogues is strict:** a candidate matches only when **artist and title
  both agree** after normalising (case, punctuation, "feat." credits, and version suffixes such as
  "(Remastered 2011)" or "- Live"). **No artist from HEOS → unknown.** Album only breaks ties between
  candidates that already match. Edition markers in the name ("Clean", "Edited", "Radio Edit",
  "Explicit") decide the edition when present. Where a source's own track id maps exactly to a catalogue
  (e.g. Deezer tracks played through HEOS), the builder may use it instead.
  - **Explicit and clean editions of the same song that can't be told apart → shown to kids** (treated
    as clean). *Peter's decision:* kids get clean edits of popular songs straight away, accepting that
    sometimes the explicit edition is the one that plays.
  - Any other ambiguity — e.g. several different songs could match and one of them is explicit — errs
    toward hiding.
- **Cache:** clean/explicit answers are kept indefinitely; unknown answers are re-tried after a while so
  newly listed songs get a chance.
- **The head start** walks local media servers, HEOS playlists and favourites while no kid lookups are
  waiting, resumes where it left off after a restart, and runs again periodically to catch new music.
  *(Final review, M2: it runs only when a kid profile exists, so no title leaves the house for a
  family without one. When the first kid profile is created, the next run is brought forward to about
  a minute later; after that it is daily.)*
- **Pluggable checker:** `online` (Deezer, then Apple) for real hardware; `mock` for the simulator, demo and tests, reading
  explicit flags added to `server/heos/mock/catalog.js`; `none` meaning everything is unknown (kids see
  only what parents approved). Chosen by environment variable, defaulting to `mock` with the simulator and
  `online` otherwise.
- **Storage:** a data directory (default `./data`, overridable by environment variable, git-ignored)
  holding the profiles, the "OK for kids" list and the verdict cache.

## Matching test (2026-12-08)

A throwaway script read the family's real HEOS playlists and history (171 distinct songs; read-only)
and ran the matching above against Deezer and Apple:

| Result | Songs |
| --- | --- |
| Explicit, from Amazon's "[Explicit]" title label | 10 |
| Clean, from the "[Clean]" label | 1 |
| Clean via Deezer | 144 |
| Clean via Apple (Deezer had no match) | 8 |
| Can't tell editions apart → shown (none labelled "[Explicit]" by Amazon) | 5 |
| Unknown → hidden until a parent approves | 3 (all obscure Disney/Amazon Original soundtrack cuts) |

So about **98% get an answer automatically**, and the catalogues found no explicit song that Amazon
hadn't already labelled. Limits of the test: the house has **no local media server** and **Amazon Music
is the only signed-in service**, so this covers Amazon tracks in playlists and history only, and not a
kid's search results. Normalising needed for real data: "(From "X" Soundtrack)" notes, several artists
joined with "&", "%26" left in titles, and artists like "Chorus - Bambi".

## Left to the builder

- File and module layout, endpoint names, the cache file format, and storage write strategy.
- The exact normalisation and matching heuristics, within the "err toward hiding" rule.
- How long before unknown verdicts are re-tried, and how often the head start re-runs.
- How the hidden/checking note and badges look, following the existing CSS.
- Test split, following the existing suites: unit tests for matching, rate limiting and the cache;
  simulator tests for filtered browse/search/queue/play; a Playwright test showing a kid profile hiding an
  explicit track and an album Play skipping it.
- README updates: the new feature, environment variables, and that song titles are sent to Deezer and
  Apple.

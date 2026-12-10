# Kid Profiles and Explicit-Content Filter Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let each family member pick a profile (no password) and, while a kid profile is picked, keep explicit music out of the whole app, checked against Amazon's title labels, Deezer and Apple, with the family's own music pre-checked in the background.

**Architecture:** A server-side `ContentService` gives every song a verdict (`clean` / `explicit` / `unknown`) from, in order: a parent's "OK for kids" approval, the source's own title label, a disk cache, or a rate-limited catalogue lookup (Deezer, then Apple; a mock checker under the simulator). The browser sends the picked profile in an `X-Heos-Profile` header; REST routes filter and gate for kid profiles, and annotate for adults. A background "head start" walks playlists, favourites, history and local media servers to warm the cache. New state lives in JSON files in a data directory.

**Tech Stack:** Node ≥ 20 (ESM, built-in `fetch`, `node:test`), Express, `ws`, vanilla JS front end with the existing `h()`/`showSheet` helpers, Playwright for browser tests.

**Spec:** `docs/superpowers/specs/2026-12-08-kid-profiles-content-filter-design.md`

## Global Constraints

- No new npm dependencies.
- No profile → adult behaviour, exactly as today. Adult requests never wait on a catalogue lookup.
- Kid profiles see only songs whose status is **allowed**: parent-approved, or verdict `clean`. Explicit, unknown and not-yet-checked songs are **hidden** (removed from responses, not greyed).
- Verdict order: approval → source title label (`[Explicit]` → explicit; `[Clean]`, `[Edited]`, `[Radio Edit]` and the same in parentheses → clean) → cache → lookup. Nothing overrides a title label except a parent's approval.
- Matching is strict: artist names and normalised title must agree; no artist → `unknown`; album only breaks ties; clean and explicit editions that can't be told apart → `clean` (shown).
- Song titles are sent to Deezer and Apple; profile names and ids never leave the machine.
- Rate limits: Deezer ≤ 40 requests / 5 000 ms; Apple ≤ 15 requests / 60 000 ms; on HTTP 429/403 or a Deezer quota error, pause that limiter 30 000 ms. Kid-priority work always runs before background work.
- Unknown verdicts are re-tried after 30 days; clean/explicit are kept indefinitely. Lookup failures are never cached.
- Kid album/playlist Play waits at most 10 000 ms for checks, then queues what is allowed.
- Radio stations: kids see only approved stations. AUX inputs: always allowed. Play URL: refused and hidden for kids.
- Now Playing, mini player, Rooms cards and transport buttons are unchanged for every profile. Only the queue *list* is filtered.
- Tests and `npm run demo` must not touch the network: under the simulator the mock checker is used.
- Data directory: `HEOS_DATA_DIR`, default `<project>/data`, git-ignored. Checker: `HEOS_CONTENT_CHECK` = `auto` (default: mock while connected to the simulator, online otherwise) | `online` | `mock` | `none`.

## Review Focus

1. **A data file that is missing, empty, corrupt or unwritable** → the server still starts; a corrupt file is renamed to `<name>.corrupt-<timestamp>` and replaced with defaults; a failed write is logged and surfaced as a 500 on the mutating request only. (Test in Task 1.)
2. **Two approvals or profile edits at the same moment** → both are saved; writes to one file are serialised. (Test in Task 1.)
3. **A browser holding a deleted profile's id** → the server treats the request as adult (no profile); the client notices the id is gone and clears it. (Tests in Tasks 6 and 12.)
4. **Catalogue offline, slow or rate-limited** → kids see songs as "checking" (hidden), adults are unaffected, and the failure is not cached as `unknown`. (Test in Task 5.)
5. **Real-world names**: `%26` left in HEOS titles, accents (`Mötley Crüe`, `JAŸ-Z`), several artists joined with `&`/`,`/`feat.`, `(From "X" Soundtrack)` notes, `Chorus - Bambi` style artists → normalise to the same key on both sides. (Test in Task 2.)

---

## File Structure

| File | Responsibility |
| --- | --- |
| `server/store/json-file.js` (new) | Load/save one JSON file atomically; serialise writes; recover from corruption. |
| `server/content/normalise.js` (new) | Pure text functions: song shape, keys, title labels, strict matching. |
| `server/content/limiter.js` (new) | Priority rate limiter with pause/backoff. |
| `server/content/catalogues.js` (new) | Deezer and Apple search clients returning candidates. |
| `server/content/checkers.js` (new) | `online` / `mock` / `none` / `auto` checkers: song → verdict. |
| `server/content/service.js` (new) | `ContentService`: verdicts, cache, approvals, kid status, lookups, events. |
| `server/content/headstart.js` (new) | Background sweep that pre-checks the family's music. |
| `server/content/index.js` (new) | Singletons wired from config (like `server/announce/index.js`). |
| `server/profiles/profiles.js` (new) | Profile store (CRUD, validation). |
| `server/api/profiles.js` (new) | `/api/profiles`, `/api/kid-approvals` routers; `profileOf(req)`. |
| `server/api/kids.js` (new) | Kid filtering of item lists; kid play planning (container expansion). |
| `server/api/routes.js` (modify) | Apply filtering/annotation/gating to browse, search, queue, play routes. |
| `server/ws/hub.js` (modify) | Broadcast `{type:'verdicts'}`. |
| `server/config.js`, `server/index.js` (modify) | Data dir and checker config; load stores on start; mount routers; start head start. |
| `server/heos/mock/catalog.js` (modify) | Content flags for the mock checker. |
| `public/js/api.js`, `public/js/store.js`, `public/js/events.js` (modify) | Profile header, profile state, verdict events. |
| `public/js/profiles.js` (new) | Profile picker and management sheets. |
| `public/js/views/music.js`, `public/js/actions.js`, `public/js/views/nowplaying.js`, `public/js/system.js`, `public/css/app.css` (modify) | Chip, notes, badges, approvals toggle, kid paging, Play URL hiding. |
| `test/helpers.js`, `package.json`, `.gitignore`, `README.md` (modify) | Temp data dir per server, new test files, ignore `data/`, docs. |
| `test/store.test.js`, `test/content.test.js`, `test/kids.test.js` (new) | Unit and API tests. |
| `test/browser.test.js` (modify) | Kid-profile UI test. |

---

### Task 1: JSON file store, data directory and config

**Files:**
- Create: `server/store/json-file.js`
- Modify: `server/config.js`, `.gitignore`, `test/helpers.js`, `package.json`
- Test: `test/store.test.js`

**Interfaces:**
- Produces: `class JsonFile { constructor(filePath: string, defaults: () => object); load(): Promise<object>; get value(): object; update(mutator: (draft: object) => void | Promise<void>): Promise<object> }`
- Produces: `config.dataDir: string`, `config.contentCheck: 'auto'|'online'|'mock'|'none'`
- Produces: `withServer({ port, env? })` now sets `HEOS_DATA_DIR` to a fresh temp dir (removed afterwards) unless `env.HEOS_DATA_DIR` is given.

- [ ] **Step 1: Write the failing tests** in `test/store.test.js` (each test uses its own `mkdtemp` dir):
  - `load() returns defaults when the file is missing, and creates nothing until update()`
  - `update() persists and a new JsonFile reads it back` — `update(d => { d.a = 1 })`, new instance `load()` → `{ a: 1 }`.
  - `a corrupt file is set aside and defaults are used` — write `'{not json'`; `load()` resolves to defaults; directory now contains a file matching `/^x\.json\.corrupt-\d+$/`.
  - `concurrent updates are not lost` — `await Promise.all([1..20].map(i => file.update(d => { d.items.push(i) })))`; reloaded `items.length === 20`.
  - `a failed write rejects update() and leaves value unchanged` — point the file into a path whose parent is a regular file; `update` rejects; `value` equals the pre-update value.

- [ ] **Step 2: Run** `node --test test/store.test.js` — Expected: FAIL (module not found).

- [ ] **Step 3: Implement `JsonFile`** — write to `<file>.tmp-<pid>` then `rename`; chain every `update` on one promise so writes run in order; `mkdir -p` the parent on first write; mutator works on a `structuredClone`, which only replaces `value` after the write succeeds.

- [ ] **Step 4: Config and plumbing**
  - `config.dataDir = process.env.HEOS_DATA_DIR || path.join(<project root>, 'data')`; `config.contentCheck = (process.env.HEOS_CONTENT_CHECK || 'auto').toLowerCase()`.
  - `.gitignore`: add `/data/`.
  - `test/helpers.js` `withServer`: accept `env`, create `mkdtemp(tmpdir()/heos-data-)`, pass `HEOS_DATA_DIR`, `rm -r` it in `finally`.
  - `package.json`: add `test/store.test.js` to the `test` and `test:unit` scripts. (Later tasks add `test/content.test.js` and `test/kids.test.js` the same way, in the task that creates each file.)

- [ ] **Step 5: Run** `npm run test:unit` — Expected: PASS (all existing suites plus store).

- [ ] **Step 6: Commit** — `git commit -m "Add JSON file store and data directory config"`

---

### Task 2: Normalising and strict matching

**Files:**
- Create: `server/content/normalise.js`
- Test: `test/content.test.js` (add to `package.json` scripts)

**Interfaces:**
- Produces (all pure):
  - `songOf(item) -> { artist: string, title: string, album: string }` — accepts a browse item (`name`), queue item (`song`), or `{artist,title,album}`; decodes `%26` → `&`.
  - `titleLabel(title: string) -> 'explicit'|'clean'|null`
  - `artistNames(artist: string) -> string[]` — split on `feat.`/`ft.`/`featuring`/`with`/` x `/`,`/`;`/`/`/` & `/` and `; drop leading `the`; strip a leading `Chorus - ` prefix's word "chorus" (so `Chorus - Bambi` → `['bambi']`); lowercase, accents removed, non-alphanumerics removed.
  - `normTitle(title: string) -> string` — remove bracketed/parenthesised notes containing feat/ft./with/remaster/live/version/edit/mono/stereo/mix/clean/explicit/deluxe/bonus/acoustic/demo/from/soundtrack/original; remove ` - …` suffixes containing remaster/live/version/edit/mono/stereo/mix/single/acoustic/demo/main title; `&` → `and`; strip accents and non-alphanumerics.
  - `normAlbum(album: string) -> string` — `normTitle` rules.
  - `songKey(song) -> string` — `${artistNames(artist)[0] ?? ''}|${normTitle(title)}|${normAlbum(album)}`.
  - `searchText(song) -> string` — first artist as written (accents kept) + space + title with the bracket/suffix notes removed; used as the loose catalogue query.
  - `matchVerdict(song, candidates: {artist,title,album?,explicit:boolean}[]) -> 'clean'|'explicit'|'ambiguous'|'unknown'`

- [ ] **Step 1: Write the failing tests** in `test/content.test.js` (`describe('normalise')`), using real cases from the matching test:
  - `titleLabel('Baby Got Back [Explicit]') === 'explicit'`, `titleLabel('Song (Radio Edit)') === 'clean'`, `titleLabel('Zombie') === null`.
  - `songOf({ name: 'Monster [feat. JAŸ-Z %26 Rick Ross]', artist: 'Kanye West', album: 'X' }).title` contains `&`.
  - `normTitle('Part of Your World (From "The Little Mermaid" Soundtrack)') === normTitle('Part of Your World')`.
  - `normTitle("Somebody's Watching Me (Single Version)") === normTitle("Somebody's Watching Me")`.
  - `normTitle('Halloween Theme - Main Title') === normTitle('Halloween Theme')`.
  - `artistNames('Jodi Benson & Disney')` includes `'jodibenson'`; `artistNames('Mötley Crüe')` → `['motleycrue']`; `artistNames('The Cranberries')` → `['cranberries']`; `artistNames('Chorus - Bambi')` → `['bambi']`.
  - `matchVerdict` — no artist → `'unknown'`; candidates all clean → `'clean'`; all explicit → `'explicit'`; same artist+title with one clean and one explicit → `'ambiguous'`; same title by another artist only → `'unknown'`; when two matching candidates differ in explicitness but only one has the song's album, the album one decides.

- [ ] **Step 2: Run** `node --test test/content.test.js` — Expected: FAIL.

- [ ] **Step 3: Implement** the functions above in `server/content/normalise.js`. Artist agreement = the two `artistNames` lists share at least one entry.

- [ ] **Step 4: Run** `node --test test/content.test.js` — Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "Add song normalising and strict catalogue matching"`

---

### Task 3: Priority rate limiter

**Files:**
- Create: `server/content/limiter.js`
- Test: `test/content.test.js` (`describe('limiter')`)

**Interfaces:**
- Produces: `class RateLimiter { constructor({ limit: number, intervalMs: number, now?: () => number, setTimer?: (fn, ms) => any }); schedule<T>(task: () => Promise<T>, { priority: 'kid'|'background' }): Promise<T>; pause(ms: number): void; get pending(): number }`

- [ ] **Step 1: Write the failing tests** with an injected fake clock/timer:
  - `never starts more than limit tasks per interval` — limit 2 / 1000 ms, schedule 5; after advancing 0 ms exactly 2 started; after 1000 ms, 4; after 2000 ms, 5.
  - `kid tasks jump ahead of queued background tasks` — fill with 3 background, then 1 kid; the kid task is the next to start.
  - `pause() delays every queued task` — `pause(30000)`; nothing starts until the clock passes 30 000 ms.
  - `a rejected task rejects its own promise only`.

- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** a sliding window of start times; two FIFO queues (kid, background); a single drain timer.
- [ ] **Step 4: Run** `node --test test/content.test.js` — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "Add priority rate limiter for catalogue lookups"`

---

### Task 4: Catalogue clients and checkers

**Files:**
- Create: `server/content/catalogues.js`, `server/content/checkers.js`
- Modify: `server/heos/mock/catalog.js`
- Test: `test/content.test.js` (`describe('checkers')`)

**Interfaces:**
- Consumes: `RateLimiter` (Task 3); `searchText`, `matchVerdict` (Task 2).
- Produces:
  - `createDeezer({ fetch, limiter }) -> { search(song, { priority }): Promise<Candidate[]> }` — `GET https://api.deezer.com/search?limit=25&q=<searchText>`; candidate `{ artist: d.artist.name, title: d.title, album: d.album.title, explicit: Boolean(d.explicit_lyrics) }`. A JSON body with `error` (e.g. quota code 4) or HTTP 429/403 → `limiter.pause(30000)` and throw `CatalogueUnavailable`.
  - `createApple({ fetch, limiter })` — `GET https://itunes.apple.com/search?media=music&entity=song&limit=25&term=<searchText>`; candidate `explicit: d.trackExplicitness === 'explicit'`; same error handling.
  - `class CatalogueUnavailable extends Error`
  - Checker interface: `{ lookup(song, { priority }): Promise<'clean'|'explicit'|'unknown'> }` (throws `CatalogueUnavailable` on transient failure).
  - `createOnlineChecker({ deezer, apple })` — Deezer → `matchVerdict`; `'ambiguous'` → `'clean'`; `'unknown'` → Apple → same mapping.
  - `createMockChecker()` — reads `contentFlags` from the mock catalogue.
  - Deliberately one Deezer search per song, no album batching: the spec says "where it can", and at Deezer's allowance (about 480 a minute) batching isn't worth its matching complexity. Revisit only if the head start or kid search is measurably slow.
  - `createNoneChecker()` — always `'unknown'`.
  - `createAutoChecker({ online, mock, isSimulator: () => boolean })` — delegates per call.
  - `export const contentFlags = { explicit: ['Afterparty', 'Bubblegum Static'], unknown: ['Supercut'] }` in `server/heos/mock/catalog.js` (titles on *Loud Colours* by *Yuki & the Static*). Mock: title in `explicit` → `'explicit'`, in `unknown` → `'unknown'`, other catalogue track → `'clean'`, not in catalogue → `'unknown'`.

- [ ] **Step 1: Write the failing tests** with a fake `fetch` returning canned JSON (no network):
  - Deezer request URL contains `q=` with the loose search text and no `artist:"` syntax.
  - online checker: Deezer returns matching clean → `'clean'` and Apple is never called; Deezer empty, Apple explicit match → `'explicit'`; Deezer ambiguous → `'clean'`.
  - Deezer `{ error: { code: 4 } }` → rejects with `CatalogueUnavailable` and the limiter was paused (spy on `pause`).
  - mock checker: `Afterparty` → `'explicit'`, `Supercut` → `'unknown'`, `Polar Drift` → `'clean'`.
  - auto checker uses mock when `isSimulator()` is true.

- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** as specified. Requests send no headers identifying the user or profile.
- [ ] **Step 4: Run** `node --test test/content.test.js` — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "Add Deezer/Apple catalogue checkers and a mock checker"`

---

### Task 5: ContentService

**Files:**
- Create: `server/content/service.js`
- Test: `test/content.test.js` (`describe('ContentService')`)

**Interfaces:**
- Consumes: `JsonFile` (Task 1), normalise functions (Task 2), a checker (Task 4).
- Produces: `class ContentService extends EventEmitter`
  - `constructor({ checker, cacheFile: JsonFile, approvalsFile: JsonFile, now = Date.now })`
  - `load(): Promise<void>`
  - `rating(item) -> 'clean'|'explicit'|'unknown'|null` — sync; label first, then cache (unknown older than 30 days → `null`).
  - `approvalKeyFor(item) -> string` — `song:<songKey>` for songs/queue items; `album:<artist>|<normAlbum>` for `type:'album'` containers (artist from `item.artist`); `station:<normTitle(name)>` for stations.
  - `isApproved(item) -> boolean` — song approved directly or via its album key.
  - `kidStatus(item) -> 'allowed'|'blocked'|'checking'` — containers (non-album) and inputs → allowed; stations → allowed iff approved else blocked; songs → approved or `clean` → allowed; `explicit`/`unknown` → blocked; `null` → checking.
  - `check(items, { priority }): Promise<void>` — looks up every song whose `rating` is `null`, de-duplicating in-flight keys; stores `{ verdict, checkedAt }` per `songKey`; `CatalogueUnavailable` is swallowed and not stored; after each batch of stored verdicts emits `'verdicts'` with `{ keys: string[] }`.
  - `approve(item) -> { key, label, kind }`, `unapprove(key): Promise<boolean>`, `listApprovals() -> {key,label,kind}[]` — `label` is "Title — Artist" / "Album — Artist" / station name; `kind` is `'song'|'album'|'station'`.

- [ ] **Step 1: Write the failing tests** with a fake checker and temp-dir `JsonFile`s:
  - title label beats cache: an item named `X [Explicit]` with a cached `clean` verdict → `rating` `'explicit'`, `kidStatus` `'blocked'`.
  - approval beats label: approve that item → `kidStatus` `'allowed'`.
  - album approval allows every song on that album by that artist.
  - `check()` stores verdicts, emits `'verdicts'` once per batch, and a second `check()` of the same songs calls the checker zero times.
  - two concurrent `check()` calls for the same song call the checker once.
  - checker throwing `CatalogueUnavailable` → no cache entry, `kidStatus` stays `'checking'` (Review Focus 4).
  - an `unknown` verdict older than 30 days (fake `now`) → `rating` `null` again.
  - stations: unapproved → `'blocked'`; approved → `'allowed'`; inputs → `'allowed'`.

- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test test/content.test.js` — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "Add ContentService for verdicts, cache and kid approvals"`

---

### Task 6: Profiles store, APIs and wiring

**Files:**
- Create: `server/profiles/profiles.js`, `server/api/profiles.js`, `server/content/index.js`
- Modify: `server/index.js`
- Test: `test/kids.test.js` (add to `package.json` scripts; uses `withServer` on ports 3431–3439)

**Interfaces:**
- Consumes: `JsonFile`, `ContentService`, checkers, `config`.
- Produces:
  - `class Profiles { constructor(file: JsonFile); load(); list() -> Profile[]; get(id) -> Profile|null; create({name, kind}) ; update(id, {name?, kind?}); remove(id) }` where `Profile = { id: string (crypto.randomUUID()), name: string, kind: 'adult'|'kid' }`. Name trimmed, 1–40 chars, unique case-insensitively; kind must be `adult`/`kid`; violations throw an error with `statusCode = 400`; unknown id → `statusCode = 404`.
  - `server/content/index.js` exports `profiles`, `content` (ContentService over `data/content-cache.json` and `data/kid-approvals.json`, checker from `config.contentCheck`, `auto` using `manager.mode === 'mock'`), and `loadStores(): Promise<void>`. Profiles live in `data/profiles.json`.
  - `profileOf(req) -> Profile|null` — from `X-Heos-Profile`; unknown id → `null` (adult).
  - `isKid(req) -> boolean`
  - `createProfilesRouter()` mounted at `/api`:
    - `GET /profiles` → `{ profiles }`; `POST /profiles {name, kind}` → `201 { profile }`; `PATCH /profiles/:id` → `{ profile }`; `DELETE /profiles/:id` → `{ ok: true }`.
    - `GET /kid-approvals` → `{ approvals }`; `POST /kid-approvals { item }` → `{ approval }`; `DELETE /kid-approvals/:key` → `{ ok: true }`. Both mutating approval routes return `403 { error: 'Ask a grown-up to change this' }` for kid profiles.
  - `server/index.js` `start()`: `await loadStores()` before `listen`; `createApp()` mounts `createProfilesRouter()` before `createApiRouter()`.

- [ ] **Step 1: Write the failing tests** in `test/kids.test.js`:
  - create, list, rename, change kind, delete a profile; empty name and duplicate name → 400; unknown id → 404.
  - profiles survive a restart: two sequential `withServer` calls sharing one `env.HEOS_DATA_DIR`.
  - a request carrying a deleted profile's id is served as adult (Review Focus 3): `GET /api/browse` for the *Loud Colours* album with that header still lists `Afterparty`.
  - `POST /api/kid-approvals` with a kid header → 403; with no header → 200, and `GET` lists it with `kind: 'song'`.
  - startup with a corrupt `profiles.json` in the data dir still serves `/api/status` (Review Focus 1).

- [ ] **Step 2: Run** `node --test test/kids.test.js` — Expected: FAIL.
- [ ] **Step 3: Implement** as specified. Helper for tests: a function returning the mock album's `cid` by browsing Local Music → Albums and finding `Loud Colours`.
- [ ] **Step 4: Run** `npm run test:unit` — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "Add profiles and kid-approval APIs"`

---

### Task 7: Filter browse, search and queue for kids; annotate for adults

**Files:**
- Create: `server/api/kids.js`
- Modify: `server/api/routes.js` (`/browse`, `/search`, `GET /players/:pid/queue`), `server/ws/hub.js`
- Test: `test/kids.test.js`

**Interfaces:**
- Consumes: `content`, `isKid` (Task 6).
- Produces:
  - `filterForKid(items, content) -> { items, hidden: number, checking: number }` — keeps items whose `kidStatus` is `allowed`; counts `blocked` in `hidden`, `checking` in `checking`; fires `content.check(<checking items>, { priority: 'kid' })` without awaiting.
  - `annotateForAdult(items, content) -> items` — adds `rating` (from `content.rating`, songs only, never triggers a lookup), and for songs, albums and stations `approvalKey` (`content.approvalKeyFor(item)`) and `kidApproved` (that key itself is approved; approval inherited from an album does not count).
  - Kid browse/search responses: the existing body with `items` filtered plus `hidden`, `checking`, `rawReturned` (the unfiltered count, for paging). Kid queue response: `items` filtered plus `hidden`, `checking`.
  - WebSocket: `content.on('verdicts', ({ keys }) => broadcast({ type: 'verdicts', count: keys.length }))`.

- [ ] **Step 1: Write the failing tests** (kid header from a created kid profile):
  - kid browse of *Loud Colours* eventually (poll ≤ 5 s with `until`) returns no `Afterparty`, `Bubblegum Static` or `Supercut`, `hidden === 3`, `checking === 0`, and `rawReturned === 7`; the first response may report `checking > 0`.
  - kid search for `static` returns no explicit tracks.
  - adult browse of the same album lists all 7, `Afterparty` has `rating: 'explicit'` once checked, `Supercut` `rating: 'unknown'`.
  - the Albums/Artists lists are not filtered for kids (container rows all present).
  - TuneIn browse for a kid returns no stations until one is approved, then exactly that one.
  - kid queue: after an adult queues *Loud Colours* to a room, the kid's `GET /players/:pid/queue` omits the three blocked tracks and reports `hidden === 3`.

- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** `server/api/kids.js` and the three route changes; adult responses also get `annotateForAdult`.
- [ ] **Step 4: Run** `npm run test:unit` — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "Filter browse, search and queue for kid profiles"`

---

### Task 8: Gate playing for kids

**Files:**
- Modify: `server/api/kids.js`, `server/api/routes.js` (`POST /play`, `POST /players/:pid/queue/play`, `POST /play-url`)
- Test: `test/kids.test.js`

**Interfaces:**
- Consumes: Task 7.
- Produces:
  - `KID_PLAY_WAIT_MS = 10_000`, `KID_CONTAINER_CAP = 500`.
  - `resolveContainerSongs(client, { sid, cid }) -> Promise<items[]>` — pages `browse` 100 at a time, depth-first into child containers, stopping at 500 songs.
  - `playForKid({ client, content, body }) -> Promise<{ ok: true, queued: number, total: number } | { ok: true, played: 'input'|'station'|'song' }>` — throws `statusCode 403` errors with the messages below.
- Rules (kid profile only):
  - `input` → as today.
  - station (`isStation`) → allowed only if approved; else 403 `Not available on this profile`.
  - song (`mid`) → `await` kid-priority check with the 10 s cap; play only if `allowed`; else 403 `Not available on this profile`.
  - container (`cid`, no `mid`) → resolve songs, check with the 10 s cap, then queue allowed songs individually (each with `sid`, the container `cid`, its `mid`) in this order so the queue ends up in album order:

    ```
    PLAY_NOW:          first → PLAY_NOW;          rest in reverse → PLAY_NEXT
    PLAY_NEXT:         all in reverse → PLAY_NEXT
    ADD_TO_END:        all in order → ADD_TO_END
    REPLACE_AND_PLAY:  first → REPLACE_AND_PLAY;  rest in order → ADD_TO_END
    ```
    Zero allowed → 403 `Nothing here is available on this profile yet` (body also carries `queued: 0, total`).
  - `POST /players/:pid/queue/play` → look up the qid in the queue; not `allowed` → 403.
  - `POST /play-url` → 403 `Not available on this profile`.

- [ ] **Step 1: Write the failing tests:**
  - kid Play Now of the *Loud Colours* album → `{ queued: 4, total: 7 }`, and the room's queue (read as adult) holds exactly those 4 titles in album order.
  - kid Add to End of the same album on a non-empty queue appends 4 in album order.
  - kid Play Now of `Afterparty` → 403; of `Polar Drift` → 200.
  - kid `play-url` → 403; adult `play-url` unchanged.
  - kid queue jump to an `Afterparty` qid (queued by an adult) → 403.
  - kid Play of an unapproved TuneIn station → 403; approved → 200.

- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm run test:unit` — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "Only queue allowed songs from kid profiles"`

---

### Task 9: Head start

**Files:**
- Create: `server/content/headstart.js`
- Modify: `server/content/index.js`, `server/index.js`
- Test: `test/content.test.js` (`describe('HeadStart')`)

**Interfaces:**
- Consumes: `content.check`, a `getClient()` returning the connected `HeosClient` or `null`.
- Produces: `class HeadStart { constructor({ getClient, content, firstDelayMs = 60_000, everyMs = 86_400_000, setTimer?, clearTimer? }); start(); stop(); runOnce(): Promise<{ songs: number }> }`
  - `runOnce` walks, in order: Playlists (1025), HEOS Favorites (1028), History (1026), then each media server listed under Local Music (1024) — depth ≤ 6, ≤ 2 000 songs per run — and calls `content.check(songs, { priority: 'background' })` per container. Already-rated songs cost nothing, so a restart re-walks and effectively resumes.
  - Skips silently when `getClient()` is `null`; one run at a time.
  - `server/index.js`: `headStart.start()` after `listen`; `headStart.stop()` in `shutdown`.

- [ ] **Step 1: Write the failing test** against an in-process `MockHeosDevice` + `HeosClient` (as `test/client.test.js` does) and a `ContentService` with the mock checker: after `runOnce()`, every song in the mock playlists has a non-null `rating`, and the checker was asked only with `priority: 'background'`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm run test:unit` — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "Pre-check the family's music in the background"`

---

### Task 10: Profile picker and management in the UI

**Files:**
- Create: `public/js/profiles.js`
- Modify: `public/js/api.js`, `public/js/store.js`, `public/js/views/music.js` (`renderHeader`), `public/js/system.js` (`openSystemSheet`), `public/js/app.js` (boot), `public/css/app.css`
- Test: `test/browser.test.js` (in Task 12)

**Interfaces:**
- Produces:
  - `api.setProfile(id: string|null)` — `send()` adds `X-Heos-Profile` when set. New calls: `profiles()`, `createProfile(name, kind)`, `updateProfile(id, patch)`, `deleteProfile(id)`, `approvals()`, `approve(item)`, `unapprove(key)`.
  - `state.profiles: Profile[]`, `state.profileId: string|null` (persisted in `localStorage['heos.profileId']`), `currentProfile() -> Profile|null`, `isKidProfile() -> boolean`, `setProfile(id|null)` (emits `'profile'`), `loadProfiles()` — clears `profileId` if it is no longer in the list.
  - `openProfilePicker()` — a sheet listing profiles (active one marked), "No profile" for adults-by-default, and "Manage profiles".
  - `openProfileManager()` — list → per-profile sheet with Rename, "Make kid"/"Make adult", Remove; "Add a profile" prompt with a name input and Adult/Kid choice (same input-in-sheet pattern as `promptForHost`).
- UI copy: chip shows the profile name, or "Who's listening?" when none; settings sheet item "Profiles".
- Boot: `loadProfiles()` before the first data load so the header is set before any request.
- On `'profile'`: Music view resets to the sources level and reloads; queue refreshes.

- [ ] **Step 1:** Implement the above; add `.profilechip` styles beside `.roomchip` so both fit at 360 px width.
- [ ] **Step 2: Manual check** — `npm run demo`, create Kid "Sam", pick it, confirm the chip and that requests carry the header (DevTools network panel).
- [ ] **Step 3: Commit** — `git commit -m "Add profile picker and profile management"`

---

### Task 11: Kid-aware browsing, queue and approvals in the UI

**Files:**
- Modify: `public/js/views/music.js`, `public/js/actions.js`, `public/js/views/nowplaying.js`, `public/js/events.js`, `public/css/app.css`

**Interfaces:**
- Consumes: kid response fields `hidden`, `checking`, `rawReturned`; adult fields `rating`, `kidApproved`; WS `{type:'verdicts'}`; play response `{queued,total}`.
- Behaviour:
  - Paging: `level.rawOffset` accumulates `rawReturned ?? items.length`; "Load more" uses `start = level.rawOffset` and `remaining = total - rawOffset`.
  - Note under a list/results/queue when `hidden` or `checking` is non-zero: "3 hidden", "Checking 5…", or "3 hidden · checking 5…" (`div.listnote`). "All 12 hidden" when the list is empty and `hidden > 0`, instead of the empty state.
  - `events.js`: `verdicts` → `store.emit('verdicts')`. Music view: if a kid profile is active and the current level has `checking > 0`, reload it (debounced 500 ms, preserving `rawOffset` pages already loaded). Now Playing: same for the queue.
  - Adult rows: `span.row__badge` "E" when `rating === 'explicit'`, "?" when `'unknown'`.
  - Action sheet (adult only) for songs, `type:'album'` containers and stations: "OK for kids" (icon `check`), or "Not OK for kids" when `kidApproved`; calls `api.approve(item)` or `api.unapprove(item.approvalKey)`, flips `item.kidApproved`, and toasts the result.
  - Kid: hide "Play a stream URL"; after a container Play, toast `Queued ${queued} of ${total}` when `queued < total`.

- [ ] **Step 1:** Implement.
- [ ] **Step 2: Manual check** in `npm run demo`: as Sam, open *Loud Colours* → 4 songs and "3 hidden"; Play album → toast "Queued 4 of 7"; as no profile, see "E"/"?" badges and approve `Supercut` → as Sam it appears.
- [ ] **Step 3: Commit** — `git commit -m "Show kid-filtered lists, notes, badges and approvals"`

---

### Task 12: Browser test and README

**Files:**
- Modify: `test/browser.test.js`, `README.md`

- [ ] **Step 1: Write the browser test** `kid profile hides explicit songs and album Play skips them`:
  - Create a Kid profile via `POST /api/profiles`; `page.addInitScript` sets `localStorage['heos.profileId']`; open the app.
  - Header chip shows the kid's name.
  - Navigate Local Music → Albums → *Loud Colours*; `until` the list shows 4 rows and the note text `3 hidden`; `Afterparty` is not in the page text; "Play a stream URL" is absent on the sources level.
  - Tap the album hero Play → toast contains `Queued 4 of 7`.
  - No console errors (existing `openApp` check).
  - Second test `a deleted profile is forgotten by the browser`: set `localStorage['heos.profileId']` to a random UUID before load; after boot the chip reads "Who's listening?" and `localStorage['heos.profileId']` is gone (Review Focus 3).
- [ ] **Step 2: Run** `npm run test:browser` — Expected: PASS (or skipped without Chromium).
- [ ] **Step 3: README** — new "Profiles and kids" section under *What it does* (picker, what kids see, OK for kids, head start); config rows for `HEOS_DATA_DIR` and `HEOS_CONTENT_CHECK`; a "Things to know" bullet that song titles (never profile names) are sent to Deezer and Apple to check for explicit lyrics, that profiles stop accidents rather than determined kids, and that what an adult plays in a room is shown as-is; REST API additions.
- [ ] **Step 4: Run** `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "Test kid profiles in the browser and document them"`

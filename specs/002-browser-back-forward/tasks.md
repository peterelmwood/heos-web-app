---

description: "Task list for Browser Back and Forward"
---

# Tasks: Browser Back and Forward

**Input**: Design documents from `/specs/002-browser-back-forward/`

**Prerequisites**: plan.md, spec.md, research.md, data-model.md, contracts/

**Tests**: included, because issue #12 asks for them. Write each story's tests first and run them. Some Story 3 and 4 tests may already
pass, because Story 1 brings in the shared level cache; note which.

**Organization**: grouped by user story. User Stories 1 and 2 are released together.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: can run in parallel (different files, no dependency on an unfinished task)
- **[Story]**: the user story the task belongs to

Browser tests go in a new `describe('browser history', …)` group in `test/browser.test.js`, using the
existing helpers `openApp`, `openLevel`, `openRow` and `settle`.

---

## Phase 1: Setup

- [X] T001 Add `test/router.test.js` to the `test` and `test:unit` scripts in `package.json`, and create the file with one test: `parseRoute('/rooms')` returns the Rooms route (fails until T005)

---

## Phase 2: Foundational (blocks every story)

### Tests

- [X] T002 Write unit tests in `test/router.test.js` for `parseRoute` and `formatRoute` covering every rule in contracts/urls.md: each address, `/`, a trailing `/`, extra parameters, an empty `cid`, unknown addresses, negative `sid`, and round trips of `cid` values containing `/`, `?`, `&`, `%`, `+`, spaces and non-ASCII characters
- [X] T003 Write unit tests in `test/router.test.js` for `createRouter` against a small fake `window` with a history stack: push, replace, back and forward indexes; `start` on a fresh address, on a restored entry and on state the app did not write; `intercept` returning true for one and two steps in each direction; a push made while returning; a second Back while returning
- [X] T004 Write unit tests in `test/router.test.js` for `public/js/levels.js`: ids are unique; only allowed `container` fields are saved and approval fields never are; a restored level is not loaded; and the cache keeps its limit, drops the least recently shown first, always keeps the current chain, and empties on `clear()`

### Implementation

- [X] T005 Implement `parseRoute` and `formatRoute` in `public/js/router.js`, following data-model.md `Route.tab`, data-model.md `Route.sid` and data-model.md `Route.cid`
- [X] T006 Implement `createRouter` in `public/js/router.js` as described in contracts/router.md, writing entries that follow data-model.md `HistoryEntry.app`, data-model.md `HistoryEntry.index`, data-model.md `HistoryEntry.viewer`, data-model.md `HistoryEntry.path` and data-model.md `HistoryEntry.parentIsPrevious` (depends on T005)
- [X] T007 [P] Implement `newLevelId`, `saveLevel`, `restoreLevel` and `createLevelCache` in `public/js/levels.js` as described in contracts/router.md, following data-model.md `SavedLevel.id`, data-model.md `SavedLevel.sid`, data-model.md `SavedLevel.cid`, data-model.md `SavedLevel.title`, data-model.md `SavedLevel.subtitle` and data-model.md `SavedLevel.container`, and the limit under "Level" in data-model.md
- [X] T008 [P] In `public/js/store.js`, add `{ record = true }` to `setTab`, emit `tab` with `{ tab, record }`, and add `viewerKey()` in the form given under "Viewer key" in data-model.md

**Checkpoint**: `npm run test:unit` passes for the router. The app behaves as before.

---

## Phase 3: User Story 1 - Go back and forward through the app (Priority: P1) 🎯 MVP, with User Story 2

**Goal**: Back and Forward retrace tabs and Music levels.

**Independent Test**: open four Music levels and another tab, then retrace them with Back and Forward.

### Tests for User Story 1

- [X] T009 [US1] Add browser tests in `test/browser.test.js` for scenarios 1-5 of User Story 1, checking the address, the screen and the highlighted tab at each step, and that tapping the current tab adds no entry
- [X] T010 [US1] Add browser tests in `test/browser.test.js`: start on a blank page, open the app, press Back once and confirm the app was left; press Back several times quickly and confirm the screen matches the address; record all requests during a full walk and confirm none is anything but a GET
- [X] T011 [US1] Add a browser test in `test/browser.test.js` that after Back, Forward and the app's Back arrow, focus is on a visible element and the page title contains no artist or album name

### Implementation for User Story 1

- [X] T012 [US1] In `public/js/views/music.js`, stop `loadSources()` from replacing `this.stack`: keep one permanent root level, load into it, and render only if it is the current level
- [X] T013 [US1] In `public/js/views/music.js`, take a `nav` object in the constructor. `open()` calls `nav.push(stack)`, the header's Back arrow calls `nav.up(stack)`, and a new `show(path)` displays an entry's chain without adding an entry, taking each level from the cache or rebuilding it with `restoreLevel`. Set data-model.md `Level.id` on each level and data-model.md `Level.loaded` after a successful load, and load a shown level only when it is not loaded (FR-001, FR-003, FR-011; depends on T007)
- [X] T014 [US1] In `public/js/views/music.js`, render after `load`, `loadCriteria` and `runSearch` only when that level is still current (FR-012)
- [X] T015 [US1] In `public/js/app.js`, create the router and connect it: push on `tab` events with `record: true`; implement `nav.push` and `nav.up` (use `router.back()` when `parentIsPrevious` is true), saving the chain with `saveLevel` in each Music entry; show entries from `popstate` with `setTab(tab, { record: false })` (FR-002 to FR-007; depends on T006, T008, T013)
- [X] T016 [US1] In `public/js/app.js`, change startup to the order in research.md section 6: the constructor selects the tab from the address without activating views, and `boot()` opens the screen once after players and sources have been requested. `/` and unknown addresses become `/music` without an entry (FR-013, FR-015)
- [X] T017 [US1] In `public/js/app.js`, set the page title as described in contracts/urls.md, and move focus as described in research.md section 10. Make each view's `section` focusable by script, and remove its outline in `public/css/app.css` (FR-019, FR-020)

**Checkpoint**: Back and Forward work. Do not release before Phase 4.

---

## Phase 4: User Story 2 - Back never reveals another profile's music (Priority: P1)

**Goal**: nothing from one viewer is shown to another.

**Independent Test**: open an album as an adult, switch to a kid profile, then press Back repeatedly.

### Tests for User Story 2

- [X] T018 [US2] Add browser tests in `test/browser.test.js` for scenarios 1-4 of User Story 2. At every step, check that no title, row, artwork or page title from the adult's visit is present. Include changing the current profile from adult to kid, and a viewer change while on Now Playing that leaves the tab in place

### Implementation for User Story 2

- [X] T019 [US2] In `public/js/views/music.js`, add `reset()`, which drops every level below the root and clears the cache, and call it on the `profile` event before loading sources (FR-009)
- [X] T020 [US2] In `public/js/app.js`, on the `profile` event replace the current entry for the new viewer, using the Music source list if Music is showing and otherwise the same tab. Register this so it runs after the reset in T019 (FR-010)
- [X] T021 [US2] In `public/js/app.js`, when an entry's `viewer` differs from `viewerKey()`, show the Music source list for Music entries and the entry's own tab for others, and replace the entry for the current viewer. Apply the same rule at startup (FR-008)

**Checkpoint**: User Stories 1 and 2 are ready to release.

---

## Phase 5: User Story 3 - Return to a place as it was left (Priority: P2)

**Goal**: rows, extra rows, search and scroll position return without loading again.

**Independent Test**: load extra rows, scroll, open an item and press Back.

### Tests for User Story 3

- [X] T022 [US3] Add browser tests in `test/browser.test.js` for scenarios 1-4 of User Story 3, counting `/api/browse` and `/api/search` requests. Hold one response with `page.route` for the slow-level case. Supply a list of more than 100 rows with `page.route` if the simulator has none. Add a kid list with checks outstanding that is refreshed on return

### Implementation for User Story 3

- [X] T023 [US3] In `public/js/views/music.js` and `public/js/app.js`, save data-model.md `Level.scrollTop` before leaving a level or the tab, and set it after rendering. New levels start at the top (FR-011)
- [X] T024 [US3] In `public/js/views/music.js`, call `reloadChecking()` when a loaded level is shown again, and trim the cache to its limit each time a level is shown (FR-011)

**Checkpoint**: Back returns to the same place in long lists and searches.

---

## Phase 6: User Story 4 - Reload and links keep the place (Priority: P2)

**Goal**: reload, bookmarks and copied addresses open the right screen.

**Independent Test**: reload inside an album, and open the album's address in a new tab.

### Tests for User Story 4

- [X] T025 [US4] Add browser tests in `test/browser.test.js` for scenarios 1-4 of User Story 4: reload on each tab and at Music depths one to four; a container's address in a new tab; a server listed only inside Local Music, supplied with `page.route`; `/nonsense`; and a source that does not exist
- [X] T026 [US4] Add browser tests in `test/browser.test.js` for an unreachable system (address kept, then opened when `/api/status` and the WebSocket report a connection), for a failed source lookup (address kept, Try again works), and for a container that no longer exists (message, Try again and a working Back arrow)

### Implementation for User Story 4

- [X] T027 [US4] In `public/js/views/music.js`, build the chain for an address with no saved chain as described in research.md section 4: source list, parent source if nested, source, container titled with the source's name. Then save the chain in the current entry without adding one. If the source is not found, show the source list and replace the entry. If a lookup fails, keep the address and show the error with Try again (FR-014, FR-015)
- [X] T028 [US4] In `public/js/views/music.js`, if sources could not be loaded, keep the entry, show the error with Try again, and open the level when the `sources` event arrives (FR-016)

**Checkpoint**: reload and links work on every tab and Music level.

---

## Phase 7: User Story 5 - Back closes an open sheet (Priority: P3)

**Goal**: Back dismisses a menu or form and leaves the screen alone.

**Independent Test**: open a menu on an album, press Back, and check the album is still shown.

### Tests for User Story 5

- [X] T029 [US5] Add browser tests in `test/browser.test.js` for scenarios 1-3 of User Story 5: a menu with Back and with Forward; an empty, an invalid and a half-filled form, each sending nothing; a form whose request is held with `page.route` (form, text and screen unchanged, then it finishes normally); and Back again after the sheet has closed

### Implementation for User Story 5

- [X] T030 [P] [US5] In `public/js/components/sheet.js`, add `dismissSheet()` and `setSheetBusy()` as described in contracts/router.md (FR-017)
- [X] T031 [US5] In `public/js/components/form-sheet.js`, mark the sheet busy while `sending` is true (FR-018; depends on T030)
- [X] T032 [US5] In `public/js/app.js`, pass `dismissSheet` to the router as `intercept` (depends on T030)

**Checkpoint**: all stories work.

---

## Phase 8: Polish

- [X] T033 [P] Update `README.md`: addresses and Back/Forward in the Music section, `router.js` and `levels.js` in the file layout, and `router.test.js` in the tests section
- [X] T034 Run `npm test` and compare with the baseline: 33 browser tests passing, and on Windows only the symlink test failing
- [X] T035 Walk through quickstart.md steps 1-8 in a browser against the simulator
- [x] T036 List quickstart.md steps 9-12 in the pull request as checks for the owner to do on a phone and real speakers

---

## Dependencies & Execution Order

- **Setup → Foundational → everything else.**
- **US1** needs Foundational. **US2** needs US1. The two are released together.
- **US3** and **US4** each need US1 and are independent of each other. **US5** needs only Foundational and T015.
- **Polish** comes last.
- The test tasks in Phases 1 and 2 all edit `test/router.test.js`, and most story tests edit `test/browser.test.js`, so they run one after another.

### Parallel opportunities

- T008 alongside T002-T006.
- T007 alongside T005 and T006, which are in a different file.
- US5's T030 alongside any work in `music.js`.

## Implementation Strategy

1. Phases 1-4 are the smallest safe release: Back and Forward work, and profiles stay separate.
2. Add Phases 5, 6 and 7 in order, running the full browser suite at each checkpoint.
3. Deliver everything in one pull request, with a commit per phase.

---

description: "Task list for Search Songs Across All Services"
---

# Tasks: Search Songs Across All Services

**Input**: Design documents from `/specs/003-search-all-songs/`

**Prerequisites**: plan.md, spec.md, research.md, data-model.md, contracts/

**Tests**: included, because issue #17 asks for them. Write each story's tests first and see them fail.

**Organization**: grouped by user story. User Stories 1 and 2 are released together.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: can run in parallel (different files, no dependency on an unfinished task)
- **[Story]**: the user story the task belongs to

Browser tests go in a new `describe('search songs', …)` group in `test/browser.test.js`.

---

## Phase 1: Setup

- [X] T001 Run `npm ci` and `npm test`, and note any test that already fails. If pull request #18 is merged, bring the branch up to date with `main` first
- [X] T002 Add `test/search.test.js` and `test/searches.test.js` to the `test` and `test:unit` scripts in `package.json`, and create both files with an empty `describe` each
- [ ] T003 With the user's agreement, do check H1 in `specs/003-search-all-songs/quickstart.md` on the receiver, and record the result in `specs/003-search-all-songs/research.md` section 6. It decides whether Phase 5 can be built; Phases 2, 3, 4 and 6 do not wait for it

---

## Phase 2: Foundational (blocks every story)

### Tests

- [X] T004 [P] Add tests for `checkSearchQuery`, `checkSearchName` and `checkSearchSources` in `test/forms.test.js`: blank, 128 and 129 characters (with emoji, to show that code points are counted), control characters, a taken name in another letter case, and valid values. Add a test in `test/protocol.test.js` that a line break in a value cannot produce a second command
- [X] T005 [P] Add tests for `SearchLines` in `test/search.test.js` against the simulator: at most four connections; arrival order; a volume change on the main connection answered within half a second during a slow search and a slow library page (SC-004); a waiting command dropped when its signal fires; a sent one closing its line; a timed-out line not reused; idle lines closed; `close()` rejecting what is waiting

### Implementation

- [X] T006 Extend the simulator in `server/heos/mock/catalog.js` and `server/heos/mock/device.js`: Tidal (Artist, Album, Track and Playlist search; tracks without a `cid`; the prefix `SEARCHED_TRACKS-`; refuses to queue a track sent without a `cid`); Amazon Music shaped as in research.md sections 2 and 3, with catalogue containers, My Music, and song lists continued by `More..` with misleading totals; no search criteria for Amazon, Playlists, History, Favorites, AUX and input sources; a search of Amazon failing with eid 12; and options that delay or fail one source
- [X] T007 [P] Add `checkSearchQuery`, `checkSearchName` and `checkSearchSources` to `public/js/checks.js`, following data-model.md `SavedSearch.query`, data-model.md `SavedSearch.name` and data-model.md `SavedSearch.sources`
- [X] T008 [P] In `server/heos/protocol.js`, make `encodeValue()` replace line breaks with a space (FR-030)
- [X] T009 [P] Create `public/js/match.js` with `fold` and `findMatch` moved from `public/js/views/music.js`, and `matchesSong` following the match rule in data-model.md, with tests in `test/search.test.js` for case, accents, spacing, punctuation, words spread over title, artist and album, non-Latin text, and a query of punctuation only
- [X] T010 Implement `SearchLines` in `server/heos/search-lines.js` as described in contracts/modules.md and research.md section 4 (depends on T006)
- [X] T011 In `server/heos/client.js`, let `browse()` and `search()` take `{ background, signal }`, always use the lines for `search()` and `searchAll()`, and close the lines in `close()` and on disconnect (FR-013; depends on T010)
- [X] T012 [P] Move `itemRow`, `subtitleFor` and `highlight` from `public/js/views/music.js` to `public/js/components/item-row.js`, with no change in behaviour. The existing browser tests must still pass (depends on T009)

**Checkpoint**: `npm test` passes, and the app looks and behaves as before.

---

## Phase 3: User Story 1 - Find a song wherever it is (Priority: P1) 🎯 MVP, with User Story 2

**Goal**: one search over every source, with results grouped by source.

**Independent Test**: search for a song that exists in a searchable service, in Amazon Music and in a playlist, and play it from each group.

### Tests for User Story 1

- [X] T013 [P] [US1] Add tests for `readSongs` in `test/search.test.js`: follows `More..` beyond ten levels and before other containers; reads only `library/` in Amazon Music, without its artists, albums and genres; keeps reading after a full page whatever the total says, and does not read again after a short page; one entry per `mid`; loops end; both limits set `truncated`; an error keeps the songs read so far
- [X] T014 [US1] Add tests for `SongSearch` in `test/search.test.js`: every mode and reason in research.md section 1, including media servers inside Local Music and an empty Local Music; song `cid` from the result, the prefix, or neither; matches while reading, in a stable order; a slow library does not hold up another one (SC-003); at most two pages read at once; a list of 20,000 songs answers within one second (SC-006); too-old lists used while a new one is read; a new list gets a new id; a failed list read again after 5 minutes; `refresh`, and forgetting on a new system, account or playlist change
- [X] T015 [US1] Add API tests in `test/search.test.js` for the three `/api/search/…` routes in contracts/api.md: the answer's fields, paging with `start` and `limit`, `400` for blank, over-long and control-character queries, for an unknown `sid` and for a source with mode `none`; and that `GET /api/search` refuses the same queries and otherwise answers as before
- [X] T016 [US1] Add tests for `createSongSearch` in `test/search.test.js` with a fake `api` and timer: library sources first, at most two service searches at once; a failed or slow source does not affect others; polling until done; no more than 50 results until "Show more"; a changed list id continuing from 0; songs never repeated or moved; a new search aborts the old one and ignores its answers; "Show more", retry and "Read again"
- [X] T017 [P] [US1] Add tests in `test/router.test.js` for the addresses in contracts/modules.md, and for saving and restoring a search level without its query or a saved search's name
- [X] T018 [US1] Add browser tests in `test/browser.test.js` for scenarios 1-9 of User Story 1, without ticked songs, which T036 covers (SC-001 to SC-003). Delay and fail single sources with `page.route`. Check blank, too-long and valid queries for the button and for Enter, and that no source chosen disables Search with a reason. Check that focus and typed text survive arriving results, that the live region reports progress, and that neither address nor title contains the query

### Implementation for User Story 1

- [X] T019 [US1] Implement `readSongs` in `server/library/reader.js` as described in research.md sections 2 and 3, following data-model.md `LibraryList.songs`, data-model.md `LibraryList.truncated`, data-model.md `Song.type`, data-model.md `Song.sid` and data-model.md `Song.mid` (depends on T011)
- [X] T020 [US1] Implement `SongSearch` in `server/library/search.js`: modes following data-model.md `SearchSource.sid`, data-model.md `SearchSource.name`, data-model.md `SearchSource.mode`, data-model.md `SearchSource.reason` and data-model.md `SearchSource.libraryOnly`; lists following data-model.md `LibraryList.id`, data-model.md `LibraryList.state`, data-model.md `LibraryList.error` and data-model.md `LibraryList.readAt` with the lifecycle given there; reading in turns as in research.md section 4; data-model.md `Song.cid`; and `known()` as in research.md section 10 (FR-002, FR-003, FR-006, FR-009 to FR-011; depends on T009, T019)
- [X] T021 [US1] Create the shared `SongSearch` in `server/content/index.js`. Forget every list when `server/heos/manager.js` reports another account or system. Forget only Playlists when it reports changed sources, and from the playlist routes in `server/api/routes.js` (depends on T020)
- [X] T022 [US1] Create `server/api/search.js` with `/search/sources`, `/search/songs` and `/search/library/refresh` as in contracts/api.md, dropping a search when its request closes and passing every list through `presentList()`. Mount it in `server/index.js`, and make `GET /search` in `server/api/routes.js` use `checkSearchQuery()` (FR-030; depends on T007, T021)
- [X] T023 [US1] Add the new routes, with an abort signal, to `public/js/api.js`. Implement the search part of `createSongSearch` in `public/js/song-search.js` as in contracts/modules.md and research.md sections 7 and 8, following data-model.md `SongGroup.source`, data-model.md `SongGroup.state`, data-model.md `SongGroup.items`, data-model.md `SongGroup.wanted`, data-model.md `SongGroup.next`, data-model.md `SongGroup.list`, data-model.md `SongGroup.more`, data-model.md `SongGroup.truncated`, data-model.md `SongGroup.songsRead` and data-model.md `SongGroup.error` (FR-004, FR-005, FR-010, FR-012)
- [X] T024 [US1] Add the two addresses to `public/js/router.js` and `public/js/app.js`, and search levels to `public/js/levels.js`, following data-model.md `Search level.id`, data-model.md `Search level.kind`, data-model.md `Search level.savedId` and data-model.md `Search level.title` (FR-001, FR-014)
- [X] T025 [US1] Implement `SearchScreen` in `public/js/views/search.js`: the form (FR-008), source checkboxes, sources not searched with reasons (FR-007), groups with their messages, "Your library only", "Show more", "Try again" and "Read again", and the live region (FR-029). Content is built once and updated in parts, as contracts/modules.md requires (depends on T012, T023)
- [X] T026 [US1] In `public/js/views/music.js`, add the "Search songs" entry and show levels of kind `search` through `SearchScreen`, without replacing content that is already on screen (FR-001; depends on T024, T025)
- [X] T027 [US1] In `public/js/levels.js`, mark media servers opened from Local Music as searchable, with a test in `test/router.test.js` and a check in `test/browser.test.js` that AUX devices still show no search box (FR-015)
- [X] T028 [US1] Style the search screen in `public/css/app.css` for phone and desktop widths

**Checkpoint**: songs can be found and played from every kind of source. Do not release before Phase 4.

---

## Phase 4: User Story 2 - Nothing blocked reaches a kid (Priority: P1)

**Goal**: the kid filter holds for both kinds of search and for playing what they find.

**Independent Test**: on a kid profile, search for an explicit song in both kinds of search, then ask the server directly to play it.

Scenario 4 (several songs, some blocked) needs the route from Phase 5, and is tested there in T034.

### Tests for User Story 2

- [X] T029 [P] [US2] Add tests in `test/kids.test.js`: no explicit song in service or library results, with `hidden` and `checking` counted; `POST /api/play` of a blocked song found by each kind of search is refused, also with a false title; an allowed one plays without reading its container again (SC-007)
- [X] T030 [P] [US2] Add a browser test in `test/browser.test.js`: a kid sees hidden counts, a song that passes its check appears at the end of its group by itself, and switching profile clears the query, results and Back

### Implementation for User Story 2

- [X] T031 [US2] In `server/api/kids.js`, judge and play a song by `SongSearch.known()` before looking in its container, and pass it in from `server/api/routes.js` (FR-027, FR-028; depends on T021)
- [X] T032 [US2] In `public/js/song-search.js` and `public/js/views/search.js`, show data-model.md `SongGroup.hidden` and data-model.md `SongGroup.checking` with `listNote()`, and on `verdicts` fetch those groups again, adding newly allowed songs at the end (FR-004)

**Checkpoint**: User Stories 1 and 2 are ready to release.

---

## Phase 5: User Story 3 - Queue several songs at once (Priority: P1)

**Condition**: T003 passed, and pull request #18 is merged. If T003 failed, skip this phase and ask the user.

**Goal**: tick songs from any group and queue them together, in order.

**Independent Test**: tick songs from two groups, use each of the four actions, and check the queue's order.

### Tests for User Story 3

- [ ] T033 [P] [US3] Add tests for `queueSongs` in `test/search.test.js`: the commands in research.md section 9 for each action, on an empty and a filled queue; a refused first, middle and last song; a lost connection stopping the run; nothing queued throwing. Add a simulator test that the resulting queue is in order for all four actions
- [ ] T034 [US3] Add API tests for `POST /api/play/songs` in `test/search.test.js`: every rule and answer in contracts/api.md. In `test/kids.test.js`: a mixed list queues only allowed songs, false titles do not help, an all-blocked list is `403`, and an unknown song is refused
- [ ] T035 [US3] Add tests for ticking in `test/search.test.js`: order, untick and tick again, the limit of 100, ticks kept across searches, and only failed songs left ticked
- [ ] T036 [US3] Add browser tests in `test/browser.test.js` for scenarios 1-6 of User Story 3, including five songs from two sources in six taps (SC-005), ticks kept after Back, a double tap, checkbox names, ticking by keyboard without playing, the row and "…" menu still working, and the bar fitting a phone with and without the mini player

### Implementation for User Story 3

- [ ] T037 [US3] Implement `queueSongs` in `server/library/queue-songs.js` with the ordering from `server/api/kids.js`, and use it in `playForKid`. The existing order tests must pass unchanged (FR-018, FR-019)
- [ ] T038 [US3] Add `POST /play/songs` to `server/api/routes.js` as in contracts/api.md, with the kid check from T031 for each song (FR-027, FR-028, FR-030; depends on T031, T037)
- [ ] T039 [US3] Add `playSongs` to `public/js/api.js` and `public/js/actions.js`, sharing room choice, messages and queue refresh with `playItem` (depends on T038)
- [ ] T040 [US3] Add ticking and `queue` to `public/js/song-search.js`, following "Ticked songs" in data-model.md (FR-018 to FR-020; depends on T039)
- [ ] T041 [US3] Add the checkboxes beside the rows, and the selection bar, to `public/js/views/search.js` and `public/css/app.css`. The checkbox is a sibling of the row, not inside it (FR-016, FR-017, FR-020; depends on T040)

**Checkpoint**: several songs can be queued in one go.

---

## Phase 6: User Story 4 - Keep a search for later (Priority: P2)

**Goal**: saved searches, per profile, on every device.

**Independent Test**: save a search, restart the server, and open it from another browser on the same profile.

### Tests for User Story 4

- [X] T042 [P] [US4] Add tests for the store in `test/searches.test.js`: every rule under SavedSearch in data-model.md, two creates with the same name at once, owners kept apart, the limit of 100, a missing and a damaged file, and entries of the wrong shape ignored
- [X] T043 [US4] Add API tests in `test/searches.test.js` for the routes in contracts/api.md: survival of a restart (SC-008); `400` for a 101st search; blank, invalid and valid names; `404` for another profile's id on rename and delete; `profileId` never returned or accepted; a kid's own searches; and deleting a profile, also after its first attempt failed half-way
- [X] T044 [US4] Add browser tests in `test/browser.test.js` for scenarios 1-8 of User Story 4, with blank, taken and valid names for the Save and Rename forms, a default name that is already taken, a refused save keeping the form open, and the address of a deleted search

### Implementation for User Story 4

- [X] T045 [US4] Implement `Searches` in `server/searches/searches.js`, following data-model.md `SavedSearch.id`, data-model.md `SavedSearch.profileId`, data-model.md `SavedSearch.name`, data-model.md `SavedSearch.query` and data-model.md `SavedSearch.sources`, and the limit given there. Create and load it in `server/content/index.js` (FR-021, FR-022, FR-024 to FR-026; depends on T007)
- [X] T046 [US4] Add the `/searches` routes to `server/api/search.js`, and delete a profile's searches before the profile in `server/api/profiles.js` (FR-025; depends on T022, T045)
- [X] T047 [US4] Add the routes to `public/js/api.js`, and to `public/js/views/search.js` the saved list, "Save search" and Rename with `showFormSheet` and the default name in data-model.md `SavedSearch.name`, Delete, and opening a saved search as its own level. Name sources that are missing and search the rest (FR-021 to FR-025; depends on T026, T046)
- [X] T048 [US4] In `public/js/app.js` and `public/js/views/music.js`, open `/music/search?saved=<id>` directly and after a reload. Replace an unknown one with `/music/search` and a message (FR-001; depends on T047)

**Checkpoint**: all stories work.

---

## Phase 7: Polish

- [X] T049 [P] Update `README.md`: the Music section, a table of which services can be searched, the REST API, what is kept on disk, the file layout, the note about one command at a time, and the tests
- [X] T050 [P] Add the two addresses to `specs/002-browser-back-forward/contracts/urls.md`
- [X] T051 Run `npm test` on the whole suite and compare with T001 (SC-009). Walk through "In the simulator" in `specs/003-search-all-songs/quickstart.md`
- [ ] T052 With the user, do checks H2 to H5 in `specs/003-search-all-songs/quickstart.md`, and record the results in `specs/003-search-all-songs/research.md`. Say in the pull request which could not be done

---

## Dependencies

```text
Phase 1 → Phase 2 → US1 → US2 (released together)
                     US2 → US3 (also needs T003 and pull request #18)
                     US1 → US4
All → Phase 7
```

- T003 blocks only Phase 5.
- US4 does not need US2 or US3.
- Tasks in one phase that change the same file run in order: `test/search.test.js`, `test/browser.test.js` and
  `public/js/views/search.js` are each changed by several tasks.

## Parallel examples

- **Phase 2**: T004 with T005. Then T007, T008 and T009 together.
- **US1**: T013 with T017. T014 to T016 share a file with T013, so they follow it.
- **US2**: T029 with T030.
- **US3**: T033 before T037. T037 can then be done while T034 to T036 are written.
- **US4**: T045 can be done while US3 is in progress.

## Implementation strategy

1. **MVP**: Phases 1 to 4. One search finds and plays songs everywhere, and kids stay protected.
2. Add US3 if check H1 passes.
3. Add US4.
4. Finish with Phase 7. Each step leaves the app in a state that can be released.

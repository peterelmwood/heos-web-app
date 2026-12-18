# Implementation Plan: Search Songs Across All Services

**Branch**: `003-search-all-songs` | **Date**: 2026-12-16 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `/specs/003-search-all-songs/spec.md`

## Summary

Add a search screen to the Music tab. The server decides how each source is searched: by asking the
service, or by reading the user's library there and searching that. The browser asks for one source at a
time, so each group appears when it is ready. Searches use their own connections to the HEOS system, so they
cannot hold up playback or volume. Ticked songs go to one new route, which queues them with the ordering
already written for kid profiles. Saved searches are kept on the server by profile.

## Technical Context

**Language/Version**: JavaScript ES modules; Node.js 20, 22 and 24; browser client with no build step

**Primary Dependencies**: none added (Express 5, ws)

**Storage**: one new file, `saved-searches.json`, in `HEOS_DATA_DIR`. Library lists are in memory

**Testing**: `node --test` for units and the API, against the simulator over TCP; Playwright with Chromium

**Target Platform**: Linux server on the home network; current desktop and mobile browsers

**Project Type**: web application (`public/` client, `server/` API)

**Performance Goals**: volume reaches the speaker within 0.5 s during a search (SC-004); a library that has been read answers within 1 s (SC-006)

**Constraints**: HEOS allows 32 connections and 128-character queries; Amazon gives 100 songs in about 4 s; at most four extra connections, two of them for reading libraries; existing routes and screens behave as before

**Scale/Scope**: up to about 15 sources, 20,000 songs each, 100 ticked songs, 100 saved searches per profile

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| Principle | Assessment | Result |
|---|---|---|
| I. Every form defines valid input | Query, name and sources: data-model.md `SavedSearch`. The search form also needs one source chosen | PASS |
| I. Submit is disabled until valid | Search, Save and Rename. Enter follows the same rule | PASS |
| I. The reason is shown when not obvious | Too long, control characters, name taken, no source chosen. A blank query needs none, as in existing forms | PASS |
| I. A refused submission keeps the form | Save and Rename use `showFormSheet`. The search form stays on screen | PASS |
| I. The server enforces the same rules | `checks.js` is used by both; `400` with a message | PASS |
| I. Tests for blank, invalid and valid | Planned for all three forms | PASS |
| Governance | No exception needed | PASS |

`AGENTS.md` asks for forms to be built with `showFormSheet`. Saving and renaming are. The search form is part of its
screen, like the existing search box and the Announce tab, because results appear below it.

**After Phase 1 design**: unchanged, PASS.

## Project Structure

### Documentation (this feature)

```text
specs/003-search-all-songs/
├── spec.md
├── plan.md              # This file
├── research.md          # Decisions, and what was measured on the receiver
├── data-model.md
├── quickstart.md        # Includes the checks that need real hardware
├── contracts/
│   ├── api.md           # REST routes
│   └── modules.md       # Module promises and addresses
├── checklists/requirements.md
└── tasks.md             # Created by /speckit-tasks
```

### Source Code (repository root)

```text
server/
├── heos/search-lines.js        # NEW  extra connections for searches and library reading
├── heos/client.js              # browse and search can use them; closes them
├── heos/protocol.js            # line breaks can no longer reach the wire
├── heos/mock/                  # Tidal; a realistic Amazon Music; delays and failures per source
├── library/reader.js           # NEW  reads every song in a source
├── library/search.js           # NEW  modes, library lists, songs already returned
├── library/queue-songs.js      # NEW  ordering taken from kids.js
├── searches/searches.js        # NEW  saved searches
├── api/search.js               # NEW  /search/sources, /search/songs, /search/library/refresh, /searches
├── api/routes.js               # POST /play/songs; stricter /search
├── api/kids.js                 # uses queueSongs and songs already returned
├── api/profiles.js             # deleting a profile deletes its searches
├── content/index.js            # creates and loads the new stores
└── index.js                    # mounts the new router
public/js/
├── match.js                    # NEW  text matching, moved from music.js; also used by the server
├── song-search.js              # NEW  groups, paging, polling and ticked songs, without a DOM
├── components/item-row.js      # NEW  the Music row, moved from music.js
├── views/search.js             # NEW  the search screen
├── views/music.js              # the entry, the `search` level; media servers get a search box
├── actions.js, api.js          # playSongs(); new routes
├── checks.js, levels.js        # new checks; saves search levels
└── router.js, app.js           # the two new addresses
public/css/app.css              # rows with checkboxes, the selection bar
test/search.test.js             # NEW  lines, reader, search, queueing, routes, song-search.js
test/searches.test.js           # NEW  store and routes
test/{protocol,forms,kids,router,client,browser}.test.js
package.json, README.md
```

**Structure Decision**: keep the existing layout. `server/library/` and `server/searches/` sit beside
`content/` and `profiles/`. `song-search.js` is separate from its view so that Node tests cover the timing.

## Design

**One search**

1. The screen loads `GET /api/search/sources` and the saved searches.
2. `run()` drops any earlier search, then asks for library sources first and service sources two at a time.
3. Each answer fills its own group. A group that is `reading` is asked for again every 2 s, from `next`, and shows 50 results until "Show more" is used.
4. The live region reports progress: how many sources are done, and how many songs were found.

**Rules that keep it safe**

1. Every list goes through `presentList()`, and every kid's play through `kidStatus()` on the server.
2. An answer is ignored if its search is no longer the current one, or the viewer has changed.
3. Rows are only ever added at the end of a group. Songs a kid may see after checking are added there too.
4. The existing connection and its queue are not touched.

**The bar** is pinned above the mini player, like the Announce tab's footer, with the four actions in two rows on a phone.
It is disabled while songs are being queued.

## Delivery

| Step | Contains | Condition |
|---|---|---|
| 0 | Check H1 on the receiver | Needs the user. Decides User Story 3 |
| 1 | User Stories 1 and 2 | Released together, so the kid filter is never bypassed. Includes library search |
| 2 | User Story 3 | H1 passed, and pull request #18 merged |
| 3 | User Story 4 | |

Everything can go in one pull request. If H1 fails, steps 1 and 3 can still be released.

**Pull request #18** changes `connection.js`, `store.js` and `device.js`. Only `device.js` overlaps, in separate
places. Merge #18 first and bring this branch up to date.

## Complexity Tracking

No violations.

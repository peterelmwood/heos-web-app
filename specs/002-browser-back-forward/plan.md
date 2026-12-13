# Implementation Plan: Browser Back and Forward

**Branch**: `002-browser-back-forward` | **Date**: 2026-12-12 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `/specs/002-browser-back-forward/spec.md`

## Summary

Give every tab and Music level an address and one history entry, and make Back, Forward and reload
follow them. One new module, `public/js/router.js`, is the only code that touches `window.history`.
A second, `public/js/levels.js`, holds the rules for saving and restoring Music levels. Both work
without a DOM, so plain Node tests cover them. `app.js` connects them to the tabs, the Music view and
sheets. The server already serves the page for any path outside `/api`; one line there changes so that
it also does so when the app is installed below a folder whose name starts with a dot.

## Technical Context

**Language/Version**: JavaScript ES modules; browser client with no build step; Node.js 20, 22 and 24 for tests

**Primary Dependencies**: none added. The browser's History API; Express 5 serves the page

**Storage**: `history.state` for small entry records (survives reload); page memory for loaded rows

**Testing**: `node --test` for units; Playwright with Chromium against the real server and the simulator

**Target Platform**: current desktop and mobile browsers; the server runs on Linux

**Project Type**: web application (`public/` client, `server/` API)

**Performance Goals**: returning to a loaded level makes no request for its contents (SC-002)

**Constraints**: no new dependency; no API change; callers of `setTab(tab)` stay as they are

**Scale/Scope**: 4 tabs, 5 address shapes, about 20 sheets that must not need individual changes

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| Principle | Assessment | Result |
|---|---|---|
| I. Forms Accept Only Valid Input | No form, check or API rule is added or changed. Back discards an open form as Escape does, and never submits it. "A refused submission MUST keep the form open" still holds, because Back does nothing while a request is in flight and a refusal returns to the open form. | PASS |
| Governance | No exception needed. | PASS |

**After Phase 1 design**: unchanged, PASS.

## Project Structure

### Documentation (this feature)

```text
specs/002-browser-back-forward/
├── spec.md
├── plan.md              # This file
├── research.md          # Decisions and what was checked
├── data-model.md        # Route, HistoryEntry, SavedLevel, Level
├── quickstart.md        # How to check it, including on a phone and real speakers
├── contracts/
│   ├── urls.md          # Address format
│   └── router.md        # What router.js and levels.js promise
├── checklists/requirements.md
└── tasks.md             # Created by /speckit-tasks
```

### Source Code (repository root)

```text
public/js/
├── router.js                  # NEW  addresses, history entries, popstate
├── levels.js                  # NEW  save, rebuild and cache Music levels
├── app.js                     # connects router, tabs, Music view and sheets; page title; focus; startup order
├── store.js                   # setTab() gains { record }; viewerKey()
├── views/music.js             # opens and restores levels; ignores late responses; no longer resets on load
└── components/
    ├── sheet.js               # dismissSheet(): closes unless busy, reports whether one was open
    └── form-sheet.js          # marks its sheet busy while sending
server/index.js                # serves the page for nested addresses from any install folder
public/css/app.css             # no focus outline on a screen focused by script
test/
├── router.test.js             # NEW  unit tests for router.js and levels.js
├── startup.test.js            # every screen address serves the app
└── browser.test.js            # new "browser history" group
package.json                   # add router.test.js to `test` and `test:unit`
README.md                      # Music section, file layout, tests
```

**Structure Decision**: keep the existing layout. `router.js` and `levels.js` sit beside `store.js`
because both are shared client logic, not views.

## Design

**Who does what**

| Event | Flow |
|---|---|
| Tab tapped | `setTab(tab)` → store emits `tab` with `record: true` → `app.js` saves the scroll position, pushes an entry, shows the tab |
| Music level opened | `MusicView.open(level)` → `nav.push(stack)` → entry pushed → level loads |
| App's Back arrow | Previous entry is the parent → `router.back()`. Otherwise show the parent and push |
| Back / Forward | `popstate` → sheet open? close it and return to the entry. Otherwise show the entry with `record: false` |
| Viewer changes | Cached levels dropped, Music reset to its source list, current entry replaced for the new viewer. The tab stays |
| Startup | Read the entry or address, choose the tab, then load sources, then show the level |

**Rules that keep it predictable**

1. Showing an entry never creates one. Only user actions do (`record: true`).
2. `history.state` stores small records, never rows (data-model.md `HistoryEntry`).
3. A level renders only if it is the current one when its response arrives.
4. Loading the source list no longer resets the Music stack. Only a viewer change does.

## Delivery

User Stories 1 and 2 are released together, because the first alone would let Back show a parent's music
on a kid profile. Stories 3, 4 and 5 can follow in any order. Everything fits in one pull request.

## Complexity Tracking

No violations.

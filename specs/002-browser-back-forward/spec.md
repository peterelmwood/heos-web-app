# Feature Specification: Browser Back and Forward

**Feature Branch**: `002-browser-back-forward`

**Created**: 2026-12-12

**Status**: Draft

**Input**: GitHub issue #12, "Feature: Browser Back, Forward and reload follow the user's path for the HEOS web app"

## Background

Today the whole visit is one history entry. Back leaves the app from any screen, Forward does nothing,
reload returns to the Music source list, and no screen can be bookmarked. This hurts most on phones,
where Back is the habitual way to go up a level.

**Terms**

- **Screen**: a tab (Rooms, Music, Now Playing, Announce), or one Music level.
- **Music level**: the source list, a source, or a container such as an artist, album or playlist.
- **Viewer**: who is listening. It changes when the profile changes, and also when the current profile
  switches between adult and kid.
- **Sheet**: the panel that slides up over a screen. A **form** is a sheet that asks for input.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Go back and forward through the app (Priority: P1)

Someone browsing music presses Back to go up a level or return to the last tab, and Forward to undo that.

**Why this priority**: this is the reported problem.

**Independent Test**: open four Music levels and another tab, then retrace them with Back and Forward.

**Acceptance Scenarios**:

1. **Given** Local Music → Artists → an artist → an album, **When** Back is pressed three times, **Then** the artist, Artists and Local Music are shown in turn, **And** Forward three times returns to the album.
2. **Given** an album is open, **When** the user opens Now Playing and presses Back, **Then** the album is shown.
3. **Given** any tab, **When** the user taps that same tab, **Then** the next Back behaves as if the tap had not happened.
4. **Given** a level opened from its parent, **When** the app's own Back arrow is tapped, **Then** the parent is shown and Forward returns to the level.
5. **Given** album → Now Playing → Music tab, **When** the app's own Back arrow is tapped, **Then** the album's parent level is shown, not Now Playing.
6. **Given** the first screen of the visit, **When** Back is pressed, **Then** the browser leaves the app.

---

### User Story 2 - Back never reveals another profile's music (Priority: P1)

A parent browses, then hands the device to a child on a kid profile. Back must not bring the parent's
lists, titles or artwork back.

**Why this priority**: without it, User Story 1 would open a way around the kid filter. The two must be released together.

**Independent Test**: open an album as an adult, switch to a kid profile, then press Back repeatedly.

**Acceptance Scenarios**:

1. **Given** an adult opened an album, **When** a kid profile is chosen and Back is pressed, **Then** the Music source list is shown, with nothing from the adult's visit.
2. **Given** an adult opened an album and then Now Playing, **When** the viewer changes there, **Then** Now Playing stays on screen, **And** Back shows the Music source list.
3. **Given** the current profile is changed from adult to kid, **When** Back is pressed, **Then** the result is the same as choosing a different profile.
4. **Given** an adult's entry is still in the history, **When** the page is reloaded on a kid profile and Back is pressed, **Then** the Music source list is shown.

---

### User Story 3 - Return to a place as it was left (Priority: P2)

Someone scrolls far down a long list or searches, opens an item, and presses Back to carry on.

**Why this priority**: losing the position makes Back correct but tiresome in large libraries.

**Independent Test**: load extra rows, scroll, open an item and press Back.

**Acceptance Scenarios**:

1. **Given** a list with extra rows loaded and scrolled down, **When** the user opens an item and presses Back, **Then** the same rows and scroll position return without loading again.
2. **Given** search results, **When** the user opens one and presses Back, **Then** the results, search text and chosen search type are still there.
3. **Given** the user types several searches in one source, **When** Back is pressed, **Then** the screen before that source is shown, not an earlier search.
4. **Given** a slow level is still loading, **When** Back is pressed, **Then** the previous level is shown, **And** it is not disturbed when the slow one finishes.

---

### User Story 4 - Reload and links keep the place (Priority: P2)

Someone reloads the page, or opens a bookmark or a copied address.

**Why this priority**: phones reload background tabs on their own, which loses the place today.

**Independent Test**: reload inside an album, and open the album's address in a new tab.

**Acceptance Scenarios**:

1. **Given** an album is open, **When** the page is reloaded, **Then** the same album is shown with its title and artwork, **And** the app's Back arrow goes to its parent.
2. **Given** a container's address, **When** it is opened in a new tab, **Then** its contents are shown under the source's name, **And** the app's Back arrow goes to the source.
3. **Given** a media server or an AUX input listed inside another source, **When** its address is opened in a new tab, **Then** it opens as well.
4. **Given** an unknown address, or a source that no longer exists, **When** it is opened, **Then** the Music source list is shown, **And** Back does not return to the bad address.

---

### User Story 5 - Back closes an open sheet (Priority: P3)

Someone opens a menu or form and presses Back to dismiss it, as phone apps do.

**Why this priority**: a convenience; Escape and tapping outside already work.

**Independent Test**: open a menu on an album, press Back, and check the album is still shown.

**Acceptance Scenarios**:

1. **Given** a sheet is open, **When** Back or Forward is pressed, **Then** the sheet closes and the screen underneath is unchanged.
2. **Given** a form that is empty, invalid or half filled, **When** Back is pressed, **Then** it closes, the entries are discarded and nothing is sent.
3. **Given** a form is sending its request, **When** Back or Forward is pressed, **Then** nothing happens.

### Edge Cases

- **Back pressed several times quickly**: the app ends on the screen the browser's history points to.
- **Back during a sheet's closing**: the second press navigates normally.
- **Back pressed several times quickly while a form is sending**: every press is undone, and the form and screen stay.
- **The HEOS system is unreachable when a link is opened**: the address is kept, and the level opens once the system is reachable.
- **The system answers with an error while a link's source is being looked up**: the address is kept and "Could not load" is shown with Try again. An error is not proof that the source is gone.
- **Several Back presses after a profile change**: each earlier Music entry shows the same source list, so some presses appear to do nothing.
- **A container no longer exists but its source does**: the usual "Could not load" message is shown with Try again. The app's Back arrow still works.
- **The profile list cannot be loaded at startup**: entries whose viewer cannot be confirmed show the Music source list.
- **A kid's list is still being checked when the user leaves it**: it is refreshed quietly on return, so songs approved meanwhile appear.
- **A sheet is open on the first screen of the visit**: Back leaves the app. The browser gives the app no chance to intervene (known limit).

## Requirements *(mandatory)*

### Functional Requirements

**Moving through history**

- **FR-001**: Every tab, and every Music level below the source list, MUST have its own address.
- **FR-002**: Changing tab or opening a Music level MUST add exactly one history entry. Choosing the current tab MUST add none.
- **FR-003**: Back and Forward MUST show the screen that belongs to the entry the browser moved to.
- **FR-004**: Back and Forward MUST NOT send any playback, queue, volume, grouping or announcement command.
- **FR-005**: The app's own Back arrow MUST go up one Music level. When the previous entry is that level, it MUST act as browser Back and add no entry. Otherwise it MUST add one.
- **FR-006**: Typing, changing or clearing a search MUST NOT add an entry.
- **FR-007**: With no sheet open, the app MUST NOT prevent the user from leaving with Back.

**Profiles**

- **FR-008**: An entry recorded for a different viewer MUST show the Music source list if it is a Music entry, and its own tab otherwise.
- **FR-009**: When the viewer changes, all Music rows, titles and artwork kept from earlier MUST be discarded.
- **FR-010**: A viewer change MUST NOT move the user to another tab.

**Restoring**

- **FR-011**: Returning to a level loaded since the page was opened MUST restore its rows, extra loaded rows, search and scroll position without loading it again. This MUST hold for at least the 50 most recently shown levels. A kid's list with checks outstanding MAY be refreshed quietly.
- **FR-012**: A response that arrives after the user has left its level MUST NOT change what is on screen.
- **FR-013**: Reloading MUST keep the current tab and Music level, including the level's title, artwork and parents.
- **FR-014**: Opening a level's address directly MUST show its contents under its source's name, including sources listed inside another source.
- **FR-015**: An unknown address, or one for a source that does not exist, MUST be replaced by the Music source list without adding an entry.
- **FR-016**: If the system cannot be reached, the address MUST be kept and opened once it can.

**Sheets**

- **FR-017**: Back or Forward with a sheet open MUST, except where the press leaves the app (see Edge Cases), close it, leave the screen and history position unchanged, discard any input and send nothing.
- **FR-018**: Back or Forward while a form's request is in flight MUST leave the form and the screen unchanged.

**Presentation**

- **FR-019**: The page title MUST name the tab or the Music source. It MUST NOT include artist, album, playlist or track names, because titles stay in a shared device's history.
- **FR-020**: After Back, Forward or the app's Back arrow, keyboard focus MUST be on a visible element, and the highlighted tab MUST match the screen.

### Key Entities

- **Route**: which screen an address names: a tab, and for Music an optional source and container.
- **History entry**: a route, its position in the visit, the viewer it was recorded for, and the chain of Music levels above it.
- **Music level**: one browsable list, with its rows, search and scroll position.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: From four Music levels deep, pressing Back as many times as there were steps visits every screen in reverse order, and Forward visits them all again.
- **SC-002**: Returning to a level already loaded makes no new request for its contents (kid lists with checks outstanding excepted).
- **SC-003**: In every profile-change scenario, no list, title or artwork from the previous viewer appears.
- **SC-004**: Reloading on each tab, and at each Music depth from one to four, shows the same screen.
- **SC-005**: No Back or Forward press in the test suite causes a request other than a read.
- **SC-006**: All tests that passed before the change still pass.

## Assumptions

- The two open questions in issue #12 take their suggested defaults: titles name only the tab or source, and Back does not clear a search first.
- Views inside a tab (the Now Playing queue, Rooms grouping, the Announce message type) are not screens and get no entries.
- Search text, the chosen room, the profile and Announce drafts stay out of addresses.
- Source and container identifiers do appear in addresses, and so in the browser's history.
- Scroll position is kept while the page stays open. It is not required to survive a reload.
- After a reload, an album's header menu omits "OK for kids" until the album is opened from its list again, because the saved approval could be out of date. The row menus are unaffected.
- **Dependency, met**: issue #11 is merged, so forms stay open while their request is in flight.
- **Out of scope**: a visible Close button on forms, and blocking Escape or an outside tap while a form is sending. Both were agreed on issue #11 but are not in its merged change.

# Research: Browser Back and Forward

Code references are to `main` at `f98c9f7`.

## 1. Addresses

**Decision**: real paths (`/rooms`, `/music/<sid>?cid=<cid>`), listed in [contracts/urls.md](contracts/urls.md).

**Rationale**: `server/index.js` L29-31 already serves the page for any path outside `/api`, and
`index.html` uses absolute asset paths, so nested addresses work on reload. `cid` goes in the query
because it is an opaque string that may contain `/`, `?`, `&` or `%`.

**Found while building**: `res.sendFile` with a full path answers 404 if any folder in that path starts with
a dot. `/` hid this, because `express.static` serves it. Passing `root` fixes it.

**Alternatives considered**: `#` addresses (only needed when the server cannot serve the page for every
path); entries without addresses (no bookmarks or links); a router library (a dependency for five shapes).

## 2. What an entry stores

**Decision**: `history.state` holds position, viewer, the saved chain of levels, and whether the previous
entry is the parent level. Loaded rows stay in page memory, found by level id.

**Rationale**: `/api/browse` is called with only `sid` and `cid`, so titles, artwork and parents must be
saved somewhere to survive a reload. `history.state` survives one, and each entry keeps its own copy.

**Alternatives considered**: `sessionStorage` (has to be matched to entries by hand); storing rows in
`history.state` (large, and would keep an adult's lists after a profile switch).

## 3. Back with a sheet open

**Decision**: add no entry for sheets. When `popstate` arrives with a sheet open, close it and call
`history.go()` to return to the entry that is still on screen.

**Rationale**: sheets open other sheets and change tabs straight after closing (`sheet.js` L49-52), so
entries for sheets would race with those changes, and about 20 call sites would be affected.

**Checked** with a throwaway page in Chromium. Each case ended on the right entry with history intact:
Back, Forward and a two-step jump with a sheet open; Back while sending; Back twice quickly; and a new
screen opened while the return was still in progress, which has to wait for the return to finish.

**Corrected after review**: that check missed two quick presses while a form is sending. The second one left the
form's screen, and returning while it was still landing made Chromium abort the form's request. Returning at
once after every press fixed neither: four quick presses then moved back and forth without end. The router
now waits until no move has arrived for 50 ms and returns once.

**Known limit**: on the first entry of the visit there is no `popstate`, so Back leaves the app.

**Alternatives considered**: the Navigation API's cancellable events (browsers limit cancelling Back, and
support is newer than the app needs).

## 4. Deciding whether a source exists

**Decision**: a source is known if it is in the source list. Otherwise look for it among the entries of
Local Music (1024) and AUX Input (1027). If found, use its name and make the parent part of the chain. If
neither list has it, show the source list. If a lookup fails, keep the address and show the error with Try
again, because a failure does not prove the source is gone. Skip the check when the entry already has a
saved chain. Once the chain is built, save it in the current entry without adding one.

**Corrected on a real receiver**: a Denon AVR-S970H lists these entries with only a name, an image, a type
and a `sid`. It leaves out `container`, so the app showed them as rows that could not be opened. The server
now treats such an entry as a source that opens, and the simulator answers in the same way.

**Rationale**: on real systems a media server has its own `sid`, listed only inside Local Music.
`server/content/headstart.js` L105-112 already handles this. The rule in issue #12 (redirect when the
source is not in the list) would have rejected those addresses. The simulator does not nest sources, so
the browser test supplies such a response itself, and the quickstart checks it on real speakers.

**Alternatives considered**: putting the parent in the address (longer, and changes the agreed format);
trying the source and reading the error (does not give a name).

## 5. Recognising a different viewer

**Decision**: each entry stores a viewer key made from the profile id and whether it is a kid profile.

**Rationale**: `loadProfiles()` (`store.js` L128-153) also fires `profile` when the same profile changes
between adult and kid, so the id alone is not enough. `profileEpoch` restarts at 0 on reload. If profiles
cannot be loaded, a kid's key does not match, which fails safely to the source list.

Filtering itself stays on the server (`routes.js` L232). The key only stops saved titles, artwork and
rows from being shown again.

## 6. Startup order

**Decision**: the constructor selects the tab and shows the loading state. The level is opened once, after
players and sources have been requested.

**Rationale**: today the constructor activates Music before sources exist, and `loadSources()`
(`music.js` L56-72) then resets the stack. That would discard a restored level.

If the system is unreachable, the entry is kept. The `sources` event, which already fires on
reconnection (`events.js` L75-82), opens the level.

## 7. Scroll position

**Decision**: save `scrollTop` on the level just before leaving it, and set it after rendering.

**Rationale**: the `.scroll` element scrolls, not the page, so the browser does not restore it. It must be
read before the tab is hidden, because a hidden element reports 0.

## 8. How many levels to keep

**Decision**: the 50 most recently shown, plus any in the current chain. Older ones load again.

**Rationale**: levels used to be freed when left. Keeping every one would grow without limit on a device
that stays open for weeks.

## 9. "OK for kids" after a reload

**Decision**: do not save `approvalKey` or `kidApproved` with a level.

**Rationale**: the approval can change after the entry is written, and the menu would then offer the wrong
action. Without the key, the menu leaves the action out (`actions.js` L156) until the album is opened from
its list again.

## 10. Focus

**Decision**: if navigation leaves focus on nothing or on a hidden or removed element, focus the visible
screen's `section` element.

**Rationale**: headers are rebuilt on many events, so focusing one would be lost again. The section stays.

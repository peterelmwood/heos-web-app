# Research: Search Songs Across All Services

Code references are to `main` at `dc9130a`. "Measured" means read-only commands sent on 2026-12-16 to the
Denon AVR-S970H the live app uses (stopped, Amazon Music signed in, no media server). "Spec 1.17" is the
[HEOS CLI Protocol Specification, version 1.17](https://rn.dmglobal.com/usmodel/HEOS_CLI_ProtocolSpecification-Version-1.17.pdf).

## 1. Which sources can be searched, and how

**Decision**: the server gives each available source a mode.

| Mode | When |
|---|---|
| `service` | `get_search_criteria` lists one named Track or Song |
| `none` | TuneIn, Pandora, SiriusXM, iHeartRadio (without a Track search), Favorites: "radio stations only". AUX Input: "inputs, not songs". Local Music with no server: "no media server found" |
| `library` | Everything else, such as Amazon Music, Playlists and History |

Local Music is replaced by the media servers it lists, because each has its own `sid`. If it lists none but
has containers of its own, as the simulator does, it counts as a source itself.

**Measured**: criteria are answered in 1-3 ms. Amazon Music, Local Music, Playlists, History, Favorites and
AUX return an empty list. Tidal returns Artist, Album, Track and Playlist, and TuneIn returns Station.

**Placement**: a new `GET /api/search/sources`, where issue #17 suggested adding the mode to `GET /api/sources`.
The search screen needs media servers listed as sources, which would change what the Music tab's list means.

## 2. Amazon Music: what to read

**Measured**: the root lists Playlists, Stations, Charts, Recommended, New and **My Music**. Only My Music
(`library/…`) is the user's. The others are Amazon's catalogue.

My Music lists Playlists (`library/playlists/`, 68 of them), Artists (`library/artists/`), Albums
(`library/albums/`, over 100), Tracks (`library/tracks/`) and Genres (`library/genres/`).

**Decision**: for Amazon Music, read only root containers whose `cid` starts with `library/`, and skip
`library/artists/`, `library/albums/` and `library/genres/`. These are constants in `server/library/reader.js`,
the only place that names a service. Other sources are read whole.

**Rationale**: reading everything would label Amazon's own playlists as "Your library only", and spend the
page limit on them. The three skipped lists sort the same library in other ways. Reading them would take
hundreds of pages, about half an hour, and end at the page limit, so the group would wrongly say that not
every song was read.

**Not confirmed**: that every album's songs are also in Tracks (quickstart.md, check H4).

## 3. Amazon Music: how lists continue

**Measured**: "Tracks" returned 100 songs with a total of 101. Entry 101 is a container named `More..`, whose
`cid` holds a page token. Opening it gives the next 100 songs and another `More..`. Following 40 of them gave
4,100 songs (3,909 different) without reaching the end, at 3.4-4.6 s each. Albums do the same.

This explains the "total just above the page size" in issue #17. Its advice, to read until a page is empty,
would find the first 100 songs only.

**Decision**

- Keep a list of containers still to read, and a set of those already seen. There is no depth limit, because
  each `More..` is one level deeper. The limits are 500 pages and 20,000 songs per source.
- Containers found in a list that also has songs go to the **front**, so that a song list is finished before
  the playlists, artists or folders that mostly repeat it. Others go to the back.
- Within a container, stop at an empty page, or when a page is shorter than asked **and** the total agrees.
  A full page always means another read, because the total cannot be trusted.
- Keep one entry per song, with the `cid` of the list it was first found in. A `mid` is only unique within its
  container, so entries are the same song only if their titles are equal too, ignoring case, accents and
  punctuation. **Measured**: Amazon Music lists a playlist's name as the album and credits artists differently, so
  comparing those as well showed some 500 of 10,000 songs twice.

`More..` is never matched by name, since the wording may be translated.

**Alternatives considered**: sharing the paging of `headstart.js`, as issue #17 suggested. It stops when the
total is reached and at depth 6, which is right for what it reads and wrong here. The overlap is about ten
lines, so it is left alone.

## 4. Searching without blocking the controls

**Measured**: while one connection waited 1.3 s for a browse, `get_volume` on another took 1-2 ms. Two
browses on two connections ran at the same time. Even on the same connection, `get_volume` took 4 ms during
a browse. So the wait comes from our own one-at-a-time queue and not from the receiver. Spec 1.17 allows 32
connections.

**Decision**: searches and library pages use up to four extra connections ("lines"), opened when needed and
closed after 60 s without use. Library reading uses at most two of them, so two are left for service searches.
Sources being read take turns, one page each, so that a long library does not hold up a short one (FR-005).
The existing connection and its queue are not changed.

- A search that is abandoned before it is sent is dropped. If it was already sent, its line is closed, which
  frees the slot at once.
- A line whose command times out is closed, so that a late answer cannot be taken for the next one.

**Alternatives considered**: putting playback commands ahead of waiting searches in the existing queue, as
issue #17 suggested. A volume change would still wait for the search already sent (up to 45 s), one slow
source would hold up the rest (against FR-005), and it would rewrite the code pull request #18 is changing.

## 5. The container id of a song found by search

**Spec 1.17**: `add_to_queue` for a track takes "Container id that is used to 'browse' or 'search'", and
`get_search_criteria` returns a `cid` prefix for adding search results (example: `SEARCHED_TRACKS-earth`).
**Measured**: Tidal's Track search advertises `SEARCHED_TRACKS-`.

**Decision**: a song's `cid` is the one returned with it, otherwise the advertised prefix followed by the
query, otherwise none. The prefix is never hard-coded, as the specification asks. The simulator's new
service refuses a song sent without a `cid`.

**Not confirmed**: the specification gives that form for adding *all* results, not one. Only a signed-in service
with song search can settle it (quickstart.md, check H2).

## 6. Can Amazon songs be queued?

**Spec 1.17**, under adding a track: "Please note Amazon Music tracks are played without adding to HEOS queue."
Version 1.11, which issue #17 cites, was not compared. The receiver's queue held 23 songs, but with empty ids
and no artwork, so they do not show where they came from.

**Decision**: check this on the receiver before building User Story 3 (quickstart.md, check H1). It changes
the queue, so it needs the user's agreement. If Amazon songs cannot be queued, stop and decide with the user.

## 7. Showing a library while it is read

**Decision**: `GET /api/search/songs` answers at once with the matches so far and, while reading, the number
of songs read. The browser asks again every 2 s, only for matches after those it has. Matches keep the order
in which they were found, so rows do not move.

**How many are shown**: a group wants 50 results at first, and 50 more each time "Show more" is used. The
browser asks only for what is missing. When it has enough, it keeps asking while the library is read, but
only to update the number of songs read and whether there are more.

A list that is too old is still used, while a new one is read behind it. "Read again" drops the old list.
Places in the old list mean nothing in the new one, so each list has an id. When the id changes, the group
continues from the start and adds only songs it does not show yet.

**Alternatives considered**: holding the request until the list is complete (minutes, with nothing to show);
progress over the WebSocket (a second path for one screen); keeping lists on disk (song ids and page tokens
may expire, and it would store what people own).

## 8. Requests from the browser

Browsers allow about six requests at a time to one server over HTTP/1.1. Eight slow searches would therefore
hold back a volume change in the browser itself. **Decision**: at most two service searches at a time.
Library requests return at once and are sent first.

## 9. Queueing several songs

**Decision**: take the ordering in `kids.js` L174-189 into `queueSongs()` and use it for kids and adults:

| Action | Commands |
|---|---|
| Play Now | first song Play Now, then the rest in reverse as Play Next |
| Play Next | all in reverse as Play Next; on an empty queue, in order as Add to End |
| Add to End | in order |
| Replace and Play | first song Replace and Play, then the rest in order as Add to End |

A song the speaker refuses (an error with an `eid`) is skipped, and the next song takes its place if it was
the first. A timeout or lost connection stops the run, since the rest would fail too.

Play Next has to read the queue. On a stopped AVR-S970H that takes 20 s, and fails without pull request #18.

## 10. Kid filter

`playForKid` looks a song up in its container, so that a kid cannot give a blocked song a false title. That
does not work for a `SEARCHED_TRACKS-…` container, and would read up to 100 pages of a long library.

**Decision**: the server remembers songs it has returned: the library lists, and the last 5,000 from service
searches, by `sid`, `cid` and `mid`. A kid's play uses that record first, then the container lookup. The new route
never trusts a title in the request. If neither finds the song, it is refused with "Search again to play this".

## 11. Saved searches

**Decision**: one `JsonFile`, following `profiles.js`. Sources are saved with their names, so that a missing
one can be named. "Every source" is saved as `null`, so that a service added later is included.

When a profile is deleted, its searches are deleted first. If the second step fails, deleting again finishes
the job. Searches are never removed because their profile is missing at startup: a damaged `profiles.json`
loads as empty, and would take every saved search with it.

## 12. Line breaks in commands

`encodeValue()` (`protocol.js` L36) lets a line break through, which would start a second command. The form
check refuses control characters in queries and names. `encodeValue()` also turns line breaks into spaces,
because ids and names from other routes reach the same place.

# Feature Specification: Search Songs Across All Services

**Feature Branch**: `003-search-all-songs`

**Created**: 2026-12-16

**Status**: Draft

**Input**: GitHub issue #17, "Feature: Search songs across all services, queue several at once, and save searches for the HEOS web app"

## Background

Search exists only inside one source at a time, so finding a song means repeating the search in each one.
HEOS does not offer search for Amazon Music at all, and the app does not say so: the search box is just
missing. Results are played or queued one by one, and a search is lost on reload.

**Terms**

- **Source**: anything the Music tab lists, such as Amazon Music, Playlists, or a media server.
- **Service search**: the source searches its own catalogue when HEOS asks it to.
- **Library search**: the app reads the songs the user can browse in a source, and looks through them itself.
- **Group**: the results from one source.
- **Ticked songs**: songs the user has selected, in the order they were selected.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Find a song wherever it is (Priority: P1)

Someone wants a song and does not know, or care, which service has it. They type it once and see what
every source has.

**Why this priority**: this is the reported problem. On a system with only Amazon Music, nothing can be searched today.

**Independent Test**: search for a song that exists in a searchable service, in Amazon Music and in a playlist, and play it from each group.

**Acceptance Scenarios**:

1. **Given** the Music source list, **When** the user taps "Search songs", **Then** a search screen opens, and Back returns to the source list.
2. **Given** several available sources, **When** the user searches, **Then** results are grouped by source and each group appears as soon as it is ready.
3. **Given** one source is slow and another fails, **When** the user searches, **Then** each shows its own message, **And** the other groups appear without waiting for them.
4. **Given** Amazon Music is signed in, **When** the user searches, **Then** matching songs from the user's own Amazon library are shown in a group labelled "Your library only".
5. **Given** a library that has not been read yet, **When** the user searches it, **Then** the group says it is being read and how many songs have been read, **And** matches found so far are shown and can be played.
6. **Given** an available source that cannot be searched either way, **When** the search screen is open, **Then** the source is named there with the reason.
7. **Given** a blank query or one over 128 characters, **When** the user looks at the Search button, **Then** it is disabled, **And** a query that is too long is explained. Enter does nothing.
8. **Given** search results, **When** the user taps a song outside its checkbox, **Then** it plays, as in the rest of the Music tab.
9. **Given** search results, **When** the user opens another screen and presses Back, **Then** the query, results and ticked songs are still there.

---

### User Story 2 - Nothing blocked reaches a kid (Priority: P1)

A child on a kid profile uses the search screen. They see and play only what the profile allows.

**Why this priority**: without it, the new screen would be a way around the kid filter. It must be released with User Story 1.

**Independent Test**: on a kid profile, search for an explicit song in both kinds of search, then ask the server directly to play it.

**Acceptance Scenarios**:

1. **Given** a kid profile, **When** a search matches explicit songs, **Then** they are not shown, and the group says how many are hidden.
2. **Given** a kid profile, **When** a song is still being checked, **Then** it is counted as being checked, and appears by itself if it turns out to be allowed.
3. **Given** a kid profile, **When** a request names a blocked song, even under a false title, **Then** the song is not played or queued.
4. **Given** a request for several songs, some blocked, **When** a kid sends it, **Then** only the allowed ones are queued and the rest are reported as not queued.

---

### User Story 3 - Queue several songs at once (Priority: P1)

Someone picks five songs from two services and queues them in one go.

**Why this priority**: the second half of the problem. Today each song needs its own trip through a menu.

**Independent Test**: tick songs from two groups, use each of the four actions, and check the queue's order.

**Acceptance Scenarios**:

1. **Given** search results, **When** the user ticks songs from different sources, **Then** a bar shows how many are ticked and offers Play Now, Play Next, Add to End of Queue, and Replace Queue and Play.
2. **Given** ticked songs, **When** any of the four actions is chosen, **Then** the songs are in the queue in the order they were ticked.
3. **Given** every song was queued, **When** the action finishes, **Then** the app says how many, and nothing is ticked any more.
4. **Given** some songs could not be queued, **When** the action finishes, **Then** the app says how many were queued out of how many, **And** only the failed songs stay ticked.
5. **Given** ticked songs, **When** the user runs another search on the same screen, **Then** they stay ticked, and the bar says how many of them are not on screen.
6. **Given** an action is in progress, **When** the user taps again, **Then** nothing is queued twice.

---

### User Story 4 - Keep a search for later (Priority: P2)

Someone saves a search they repeat often, and opens it from another device.

**Why this priority**: useful, but the app already works without it.

**Independent Test**: save a search, restart the server, and open it from another browser on the same profile.

**Acceptance Scenarios**:

1. **Given** a search has been run, **When** the user chooses "Save search", **Then** a form asks for a name, filled in with the query.
2. **Given** a saved search, **When** it is opened, **Then** it runs again on the sources it was saved with, and shows current results.
3. **Given** a saved search, **When** the page is reloaded, the server restarts, or another device uses the same profile, **Then** it is still listed.
4. **Given** a saved search, **When** it is renamed or deleted, **Then** the list shows the change.
5. **Given** two profiles, **When** one saves a search, **Then** the other cannot see, open, rename or delete it.
6. **Given** a saved search whose source is no longer available, **When** it is opened, **Then** the app names that source, **And** searches the rest.
7. **Given** a profile with saved searches, **When** the profile is deleted, **Then** they are deleted too.
8. **Given** a saved search is open, **When** the page is reloaded, **Then** the same search runs again.

### Edge Cases

- **A new search starts before the last one finishes**: results of the old search never appear, and searches not yet sent are dropped.
- **The query has only punctuation** (such as the band "!!!"): library search compares it as typed.
- **A line break or other control character in the query**: refused, with a message. It could otherwise be read as a second command.
- **A very large library**: reading stops at 20,000 songs or 500 pages per source, and the group says that not every song was read.
- **The same song appears twice in one source**: shown once. The same song in two sources is shown in both.
- **A source has no songs at all** (an empty media server list): named as not searchable, with the reason.
- **Reading a library fails part-way**: the songs read so far stay searchable, with a message and Try again.
- **The service account changes, or another HEOS system is connected**: libraries read earlier are forgotten.
- **The connection is lost while queueing**: the app stops, says how many were queued, and keeps the rest ticked.
- **No source is chosen**: Search is disabled, with the reason.
- **A room is stopped and slow to report its queue**: Play Next may take about 20 seconds, and the bar shows that it is working.
- **The address of a saved search that was deleted or belongs to someone else**: the search screen is shown, with a message.
- **Two saved searches with the same name**: refused in the form, ignoring letter case.

## Requirements *(mandatory)*

### Functional Requirements

**Searching**

- **FR-001**: The Music source list MUST have a "Search songs" entry that opens the search screen. The screen MUST have its own address, and Back, Forward and reload MUST follow it as they do other Music screens.
- **FR-002**: One search MUST cover every available source that can be searched, including each media server inside Local Music, unless the user has unticked some.
- **FR-003**: A source that offers a song search MUST be searched that way. Any other source with songs to browse MUST use library search. How a source is searched MUST be decided in one place and not by the screen.
- **FR-004**: Results MUST contain songs only. Each group MUST appear as soon as it is ready, and rows already shown MUST NOT move when more arrive.
- **FR-005**: A source that fails or is slow MUST show that in its own group, with Try again after a failure. One slow source MUST NOT delay the others.
- **FR-006**: For a music service, library search MUST cover only the user's own library in that service (for Amazon Music, its tracks and playlists), and the group MUST be labelled "Your library only".
- **FR-007**: Available sources that cannot be searched MUST be named on the screen with the reason.
- **FR-008**: Search MUST run on Enter or the Search button only. The button MUST be disabled while the query is blank, over 128 characters or has control characters, or while no source is chosen.
- **FR-009**: Library search MUST ignore case, accents, spacing and punctuation, and MUST find songs where every word of the query is in the title, artist or album.
- **FR-010**: While a library is being read, its group MUST say so, show the number of songs read, and show matches found so far. The user MUST be able to have a library read again.
- **FR-011**: A library MUST be read again when it is more than a day old. Playlists and History MUST be read again when they are more than 5 minutes old.
- **FR-012**: A group MUST show at most 50 results at first, also while its library is being read, and offer to show more when there are more.
- **FR-013**: Searching and reading libraries MUST NOT delay playback, volume, queue or grouping commands.
- **FR-014**: The query and saved-search names MUST NOT appear in page addresses or page titles.
- **FR-015**: A media server opened from Local Music MUST offer the existing search box when the server can be searched.

**Selecting and queueing**

- **FR-016**: Every song MUST have its own checkbox, named after the song. Tapping the rest of the row MUST still play it, and its "…" menu MUST work as elsewhere.
- **FR-017**: With songs ticked, a bar MUST show the count, the four actions and a way to untick all.
- **FR-018**: Songs MUST be queued in the order they were ticked, for all four actions, on an empty or a filled queue.
- **FR-019**: When some songs fail, the others MUST still be queued. The app MUST say how many were queued and leave only the failed ones ticked.
- **FR-020**: At most 100 songs can be ticked. At the limit, the remaining checkboxes MUST be disabled and the bar MUST say why.

**Saved searches**

- **FR-021**: Users MUST be able to save the query and the chosen sources under a name of 1 to 128 characters that is unique within the profile. The name MUST default to the query. If that name is taken, a number is added, and the query is shortened if needed to stay within 128 characters.
- **FR-022**: A search saved with every source ticked MUST cover sources added later.
- **FR-023**: Saved searches MUST be listed on the search screen. Opening one MUST run it again.
- **FR-024**: Saved searches MUST survive a reload and a server restart, and be available on every device using the same profile. With no profile chosen, they belong to "no profile".
- **FR-025**: Users MUST be able to rename and delete their saved searches. Each profile MUST be able to reach only its own, and deleting a profile MUST delete them.
- **FR-026**: A profile can keep at most 100 saved searches. A further one MUST be refused with a message.

**Kid profiles**

- **FR-027**: Service search, library search and multi-song play MUST apply the existing kid filter on the server.
- **FR-028**: When a kid plays a song found by search, the server MUST judge it by what the source says about it, not by what the request claims.

**Accessibility**

- **FR-029**: Progress and result counts MUST be announced to assistive technology without moving focus. Results arriving MUST NOT interrupt typing or ticking.

**Safety**

- **FR-030**: The server MUST enforce every rule above on queries, names, sources and song lists, and answer `400` with a readable message. No value sent by a client may start a second speaker command.

### Key Entities

- **Searchable source**: a source, how it can be searched (service, library or not at all), and the reason when it cannot.
- **Library list**: the songs read from one source, where each was found, when it was read, and whether it is complete.
- **Saved search**: a name, a query, and either "every source" or a list of sources, belonging to one profile or to "no profile".
- **Ticked songs**: an ordered selection of up to 100 songs. Not saved.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: A song on any searchable source is found with one search, without choosing a source first.
- **SC-002**: On a system whose only service is Amazon Music, a song in the user's Amazon library can be found and played.
- **SC-003**: When one source takes 30 seconds or fails, results from the other sources appear as fast as they do without it.
- **SC-004**: During a search or while a library is being read, a volume change reaches the speaker within half a second.
- **SC-005**: Five songs from two sources are queued in the order chosen with six taps: five ticks and one action.
- **SC-006**: While a library is being read, matches in each part appear within 10 seconds of that part being read. Once it has been read, matches appear within one second.
- **SC-007**: No blocked song is shown to, played by or queued by a kid profile in any test.
- **SC-008**: A saved search is available after a server restart and on a second device, and never to another profile.
- **SC-009**: All tests that passed before the change still pass.

## Assumptions

- The issue's open questions take their suggested defaults: recent searches are not kept automatically, and ticked songs are not saved.
- Playlists and History are refreshed sooner than the suggested one day, because they change often and are quick to read.
- Library lists are kept in memory, so the first search after a server restart reads them again. At the speed measured (about 4 seconds per 100 songs), 4,000 Amazon songs take about 3 minutes, and the user's playlists a few minutes more. The songs read so far can be searched meanwhile.
- Amazon Music also lists the library by artist, album and genre. Those lists are taken to hold the same songs as its track list, and are not read. This is checked on the receiver (quickstart.md, check H4).
- Kids may keep saved searches of their own.
- After an unsaved search, a reload shows the empty search screen. Saving is how a search survives one.
- **Must be checked on a real receiver before User Story 3 is built**: the specification's version 1.17 says Amazon Music tracks "are played without adding to HEOS queue". If that is true of the receiver, songs from Amazon cannot be queued together, and User Story 3 has to be reconsidered for that service.
- **Dependency**: pull request #18. Without it, a stopped Denon AVR-S970H takes longer to report its queue than the app waits, so Play Next with several songs fails there.
- **Out of scope**: the full Amazon Music or Spotify catalogue, those services' own APIs, searching for albums, artists or stations on the new screen, merging one song found in two services, changing the query or sources of a saved search, and saving ticked songs or results.

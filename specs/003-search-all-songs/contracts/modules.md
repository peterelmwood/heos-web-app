# Contract: Modules

## Server

| Module | Export | Promise |
|---|---|---|
| `heos/search-lines.js` | `SearchLines({ host, port, size = 4, idleMs = 60_000 })` | `run(path, attrs, { signal })` sends on a free line, in arrival order, and resolves like `HeosConnection.send`. Rejects with an `AbortError` when the signal fires. `close()` closes every line and rejects what is waiting |
| `heos/client.js` | `browse()`, `search()` | Accept `{ background: true, signal }` as a second argument to use the lines. `search()` and `searchAll()` always use them |
| `library/reader.js` | `readSongs(browse, source, { onSongs, stopped, maxSongs, maxPages })` | Reads a source as in research.md sections 2 and 3. Resolves with `{ truncated }` |
| `library/search.js` | `SongSearch({ getClient, now })` | `sources()`, `search({ sid, query, start, signal })`, `refresh(sid)`, `known({ sid, cid, mid })`, `forget(sid?)`. Reads at most two pages at once, and sources being read take turns |
| `library/queue-songs.js` | `queueSongs(client, { pid, songs, action })` | Resolves with `{ queued, failed }`. Throws only if nothing was queued |
| `searches/searches.js` | `Searches(file)` | `load()`, `list(owner)`, `create(owner, …)`, `rename(owner, id, name)`, `remove(owner, id)`, `removeOwner(owner)` |

## Shared by browser and server (no DOM, no Node APIs)

| Module | Export | Promise |
|---|---|---|
| `public/js/checks.js` | `checkSearchQuery(value)` | `null`, or the reason: blank, over 128 characters, control characters |
| | `checkSearchName(value, others = [])` | As above, and not the name of one of `others`, ignoring case |
| | `checkSearchSources(value)` | `null` for `null` or a valid list |
| `public/js/match.js` | `fold(text)`, `findMatch(text, query)` | Moved from `music.js`, unchanged |
| | `matchesSong(song, query)` | The match rule in data-model.md |

## Browser

| Module | Export | Promise |
|---|---|---|
| `js/song-search.js` | `createSongSearch({ api, onChange, setTimer })` | Runs one search at a time over the chosen sources, holds the groups and the ticked songs. No DOM. `run`, `stop`, `showMore`, `retry`, `readAgain`, `recheck`, `toggle`, `untickAll`, `queue` |
| `js/components/item-row.js` | `itemRow(item, options)` | The existing Music row, moved out of `music.js` so both screens use it |
| `js/views/search.js` | `SearchScreen` | Builds the search level's content once and updates parts of it, so that arriving results never replace the query box, a focused checkbox or the live region |

## Addresses

Added to `specs/002-browser-back-forward/contracts/urls.md`:

| Screen | Address |
|---|---|
| Search songs | `/music/search` |
| A saved search | `/music/search?saved=<id>` |

The page title is "Search songs · HEOS" for both. A saved search that cannot be found is replaced by
`/music/search`, without adding an entry.

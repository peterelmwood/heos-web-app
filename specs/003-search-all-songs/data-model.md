# Data Model: Search Songs Across All Services

## SearchSource

Returned by `GET /api/search/sources`. Not stored.

| Field | Type | Rule |
|---|---|---|
| `sid` | number | Whole number, may be negative |
| `name` | string | The source's or media server's name |
| `mode` | string | `service`, `library` or `none` (research.md section 1) |
| `reason` | string, optional | Only with `none`. Shown as it is |
| `libraryOnly` | boolean | True for a music service in `library` mode. Shows "Your library only" |

## LibraryList

In server memory, one per source.

| Field | Type | Rule |
|---|---|---|
| `id` | number | Different for every reading. Tells the browser that the list was replaced |
| `songs` | Song[] | In the order found, at most 20,000. Entries with the same `mid`, title, artist and album are one song |
| `state` | string | `reading`, `ready` or `failed` |
| `truncated` | boolean | True if a limit ended the reading |
| `error` | string, optional | Only with `failed` |
| `readAt` | number | When reading ended |

**Lifecycle**: none → `reading` → `ready`, or `failed` (the songs read so far are kept). A `ready` list that is too
old starts a new one behind it, which replaces it when ready. "Too old" is 5 minutes for Playlists and History, and
24 hours otherwise. A `failed` list is read again after 5 minutes, or at once with "Try again".

**Forgotten when**: another HEOS system is connected; the account changes; "Read again" or "Try again" is used; for
Playlists only, also when the app saves, renames or deletes a playlist, or the system reports changed sources.

## Song

The existing browse item. Kid and adult fields are added by `presentList()` as today.

| Field | Type | Rule |
|---|---|---|
| `type` | string | Always `song` |
| `sid` | number | The source it was found in |
| `mid` | string | Not empty |
| `cid` | string, optional | Where it was found (research.md section 5) |

**Match rule** (`library` mode): split the query at spaces, and reduce each word, and the title, artist and
album, to letters and digits without accents or case. Every word must occur in one of the three. If nothing is left of the
query, compare it as typed, ignoring case.

## SongGroup

In the browser, one per searched source.

| Field | Type | Rule |
|---|---|---|
| `source` | SearchSource | One of the chosen sources |
| `state` | string | `waiting`, `searching`, `reading`, `done` or `failed` |
| `items` | Song[] | Only ever added to at the end, one per song key |
| `wanted` | number | 50 at first, 50 more for each "Show more". Counted before the kid filter |
| `next` | number | Where to continue from, counted before the kid filter. Not more than `wanted` |
| `list` | number or null | The `LibraryList.id` that `next` belongs to. If it changes, `next` returns to 0 |
| `more` | boolean | True if there are matches after `next`. Offers "Show more" |
| `songsRead` | number, optional | While `reading` |
| `truncated` | boolean | Shows that not every song was read |
| `hidden`, `checking` | number | Kid profiles only |
| `error` | string, optional | Only with `failed` |

## Ticked songs

An ordered list of Songs on the search level, at most 100, one per song key. Dropped when the viewer changes.

**Song key**: `<sid>|<mid>`.

## SavedSearch

Stored in `saved-searches.json` in `HEOS_DATA_DIR`, as `{ "searches": SavedSearch[] }`.

| Field | Type | Rule |
|---|---|---|
| `id` | string | UUID, set by the server |
| `profileId` | string or null | The owner, from the request's profile. `null` is "no profile". Never returned or accepted |
| `name` | string | Trimmed, 1-128 characters, no control characters, unique for the owner ignoring case. Its default is the query; if taken, ` (2)`, ` (3)` and so on is added, after shortening the query to fit |
| `query` | string | Trimmed, 1-128 characters, no control characters. Cannot be changed |
| `sources` | `{sid, name}[]` or null | 1-50 entries with different `sid`s, or `null` for every source. Cannot be changed |

At most 100 for each owner. Characters are counted as Unicode code points. Entries that do not fit this shape are ignored when the
file is read.

## Search level

An entry in the Music view's chain, beside the existing `sources` and `browse` kinds.

| Field | Saved in history | Rule |
|---|---|---|
| `id` | yes | As for the other kinds |
| `kind` | yes | `search` |
| `savedId` | yes | Only for a saved search |
| `title` | yes | "Search songs" until a saved search has loaded. The saved copy always holds "Search songs" |
| query, chosen sources, groups, ticked songs, scroll position | no | Kept in memory with the level |

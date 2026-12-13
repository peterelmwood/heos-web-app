# Data Model: Browser Back and Forward

Nothing here is stored on the server. `HistoryEntry` and `SavedLevel` live in `history.state`.

**One idea, three names**: the **chain** of levels from the source list down is `stack` in `music.js`, where
index 0 is the source list, and `path` in a HistoryEntry, where the source list is left out.

## Route

What an address names. Format: [contracts/urls.md](contracts/urls.md).

| Field | Type | Rule |
|---|---|---|
| `tab` | string | One of `rooms`, `music`, `now`, `announce` |
| `sid` | number, optional | Only with `music`. A whole number; may be negative |
| `cid` | string, optional | Only with `sid`. Opaque and not empty. Never parsed or trimmed |

## HistoryEntry

| Field | Type | Rule |
|---|---|---|
| `app` | string | Always `heos`. Anything else in `history.state` is ignored and the address is used |
| `index` | number | Position in the visit: 0 for the first entry, then one more than the entry before |
| `viewer` | string | See Viewer key |
| `path` | SavedLevel[] | Music entries only: the levels below the source list, outermost first. Empty for the source list |
| `parentIsPrevious` | boolean | True only when the level was opened from its parent in the entry just before |

The route is not stored, because the address already holds it.

## SavedLevel

| Field | Type | Rule |
|---|---|---|
| `id` | string | Unique across page loads. Finds the live Level in memory |
| `sid` | number | As `Route.sid` |
| `cid` | string, optional | As `Route.cid`. Absent for a source |
| `title` | string | Shown in the header |
| `subtitle` | string, optional | |
| `container` | object, optional | Only `name`, `type`, `artist`, `image`, `sid`, `cid`, `mid`, `container`, `playable`. Never `approvalKey` or `kidApproved` |

## Level

The existing in-memory object in `music.js`, with these additions.

| Field | Type | Rule |
|---|---|---|
| `id` | string | Same as `SavedLevel.id` |
| `loaded` | boolean | True after the first successful load. A level that is not loaded is fetched when shown |
| `scrollTop` | number | Saved when leaving. Starts at 0 |

**Lifecycle**: opened or rebuilt → loading → loaded (or error, with Try again) → left → shown again without
loading. Dropped when the viewer changes, or when more than 50 newer levels have been shown and it is not in
the current chain.

## Viewer key

`<profile id, or empty>:<kid|adult>`, for example `:adult` or `p1:kid`. Two entries have the same viewer
only if the keys are identical.

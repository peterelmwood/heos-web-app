# Contract: `router.js` and `levels.js`

Neither module uses the DOM or the store, so both can be tested in Node. Types are in
[data-model.md](../data-model.md).

## `router.js`

| Export | Promise |
|---|---|
| `parseRoute(pathAndQuery)` | Returns a `Route`, or `null` if unknown |
| `formatRoute(route)` | Returns the address for a `Route` |
| `createRouter({ window, show, intercept })` | Returns the router below. No other code uses `window.history` |

| Router member | Promise |
|---|---|
| `start(viewer)` | Returns `{ route, entry, restored }` for the current address, tidying the address if needed. `restored` is true if the entry came from `history.state`. Starts listening to `popstate` |
| `current` | The entry on screen |
| `route` | The `Route` of the current address |
| `push(route, { viewer, path, parentIsPrevious })` | Adds one entry |
| `replace(route, { viewer, path })` | Rewrites the current entry in place. `index` is unchanged, and `parentIsPrevious` becomes false |
| `back()` | Same as the browser's Back. A second call before the move has happened does nothing |

**On `popstate`**

1. Call `intercept()`. If it returns true, return to the current entry once no more moves arrive, and do not
   call `show`.
2. Otherwise make the new entry current and call `show(route, entry)`.

While returning in step 1, `push` and `replace` wait until the return finishes. A further Back or Forward
calls `intercept()` again. If it returns true, that move is undone too. If it returns false, only the earlier
moves are undone, so after Back closes a menu, a second quick Back goes back one screen.

The wait matters. Returning while another move is still landing makes Chromium abort requests in
progress, such as the one a form is sending, and can overshoot without end.

`show` must not call `push`. It may call `replace`.

An entry that the app did not write (for example after the user edits the `#` part) is treated as a new
address following the current one.

## `levels.js`

| Export | Promise |
|---|---|
| `newLevelId()` | Returns an id that is unique across page loads |
| `saveLevel(level)` | Returns the `SavedLevel`, with only the allowed `container` fields |
| `restoreLevel(saved)` | Returns a `Level` that is not loaded |
| `createLevelCache(limit = 50)` | `get(id)`, `touch(level)`, `trim(keepIds)` and `clear()`. `trim` drops the least recently shown levels over the limit, but never those in `keepIds` |

## `sheet.js`

| Export | Promise |
|---|---|
| `dismissSheet()` | If no sheet is open, returns false. Otherwise returns true, and closes the sheet unless it is busy |
| `setSheetBusy(sheet, busy)` | Marks a sheet busy. Has no effect on a sheet that is no longer open |

Escape, tapping outside and `closeSheet()` behave as they do today.

## `store.js`

| Export | Promise |
|---|---|
| `setTab(tab, { record = true } = {})` | As today. Emits `tab` with `{ tab, record }`. `record: false` means the change came from history |
| `viewerKey()` | Returns the key described in data-model.md |

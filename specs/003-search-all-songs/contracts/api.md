# Contract: REST API

Additions only, apart from one stricter check. Types are in [data-model.md](../data-model.md). Refused
values answer `400 {"error": "…"}`. The profile comes from `X-Heos-Profile`, as today.

## `GET /api/search/sources`

`{ "sources": SearchSource[] }`: every available source, in the order of the Music tab, with media servers
in place of Local Music. A media server whose criteria cannot be read counts as `library`.

## `GET /api/search/songs?sid=&q=&start=0&limit=50`

| Parameter | Rule |
|---|---|
| `sid` | A whole number naming a source whose mode is not `none`. Otherwise `400` |
| `q` | `checkSearchQuery()` |
| `start` | 0 or more. Use `next` from the answer before |
| `limit` | 1-50. How many matches to consider |

```json
{ "sid": 13, "items": [], "next": 50, "more": true, "reading": { "songs": 1200 }, "truncated": false, "error": null, "list": 7 }
```

- `next` counts matches before the kid filter. Kid profiles also get `hidden` and `checking`.
- `library` mode answers at once. `reading` is `null` when the list is complete, and `error` is set if reading
  stopped early. The first request starts the reading. `list` is the list's id. If it differs from
  the answer before, continue from 0. An old list in use while a new one is read counts as complete.
- `service` mode answers when the service does, for up to 45 s. `reading` and `list` are `null`.
- Closing the request drops the search (research.md section 4). It does not stop a library from being read.

## `POST /api/search/library/refresh` `{ "sid": 13 }`

Forgets the list and starts reading again. `202 {"ok": true}`. `400` unless the source's mode is `library`.

## `POST /api/play/songs`

```json
{ "pid": 100001, "action": "PLAY_NEXT", "songs": [{ "sid": 13, "cid": "…", "mid": "…" }] }
```

| Field | Rule |
|---|---|
| `pid` | A player id |
| `action` | One of the four existing actions. Required |
| `songs` | 1-100 entries: `sid` a whole number, `mid` a non-empty string, `cid` a string or absent. Other fields are ignored |

| Answer | When |
|---|---|
| `200 {"ok": true, "queued": 4, "total": 5, "failed": [{"index": 2, "error": "…"}]}` | At least one song was queued. `index` is the place in `songs` |
| `403` with `queued: 0`, `total` | A kid profile, and no song is allowed |
| The device's error, with `queued: 0`, `total` | No song could be queued |

Songs left over after a lost connection are in `failed` with "Not tried". Order: research.md section 9.

## Saved searches

A SavedSearch is returned without `profileId`.

| Route | Answer |
|---|---|
| `GET /api/searches` | `200 {"searches": […]}`, the caller's own, by name |
| `POST /api/searches` `{name, query, sources}` | `201 {"search": …}` |
| `PATCH /api/searches/:id` `{name}` | `200 {"search": …}` |
| `DELETE /api/searches/:id` | `200 {"ok": true}` |

A 101st search is refused with `400`, as are invalid values. An id that is unknown or belongs to someone else answers `404` in both cases, so it gives nothing away. Kid
profiles may use all four.

## Changed routes

- `GET /api/search`: `q` must now pass `checkSearchQuery()`. Searches use the lines of research.md section 4.
- `POST /api/play`: for a kid profile, a song the server has returned before is judged by that record.
- `DELETE /api/profiles/:id`: also deletes the profile's saved searches.

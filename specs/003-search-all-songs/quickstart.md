# Quickstart: Checking the Feature

## Automated

```bash
npm test
```

Expected: the new `search.test.js` and `searches.test.js` pass, with everything that passed before.

## In the simulator

```bash
npm run demo
```

1. Music → **Search songs**. TuneIn, HEOS Favorites and AUX Input are named as not searched, with reasons.
2. Search for `night`. Groups appear for Tidal, Amazon Music ("Your library only"), Playlists and others.
3. Tick two songs in one group and one in another, then **Add to End of Queue**. Now Playing → Queue shows them in that order.
4. **Save search**, reload, and open it from the list.
5. Choose a kid profile. The saved search is gone, and a search for `static` hides Bubblegum Static.

## On a real receiver

### H1. Can Amazon songs be queued? Do this before User Story 3

Uses the app as it is today. It changes one room's queue and should make no sound.

1. Choose a stopped room, and note how many songs its queue holds.
2. Music → Amazon Music → My Music → Tracks → "…" on a song → **Add to End of Queue**. Repeat with a second song.
3. Now Playing → Queue. On a stopped AVR-S970H, allow 20 seconds (and have pull request #18 deployed).

| Result | Then |
|---|---|
| Both songs are at the end, in order | Build User Story 3 as planned. Remove the two songs |
| A song is missing, or it started playing | Stop. Decide with the user what several Amazon songs should do |

### H2. Does a song found by a service play?

Needs a signed-in service with song search, such as Tidal. Search, tap a result, and queue two. If it is
refused, note the error and revise research.md section 5. If no such service is available, say so in the pull request.

### H3. Controls during a search

Search with Amazon Music not read yet. While its group says "Reading", change the volume, and play and pause.
Each should respond within half a second. Playlists should finish without waiting for Amazon Music.

### H4. The whole library

Let the first reading finish. Compare the number of songs with the Amazon Music app, and note the time.
Search for a song from three albums in My Music → Albums: each must be found. If one is missing, stop skipping `library/albums/` (research.md section 2). Play
and queue a song from far down the library: its `cid` holds a page token, which may expire. Try it again an hour later.

### H5. Kid profile

On a kid profile, search for a song known to be explicit in Amazon Music. It is hidden and counted.

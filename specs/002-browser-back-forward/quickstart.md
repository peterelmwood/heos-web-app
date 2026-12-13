# Quickstart: checking Browser Back and Forward

## Automated

```bash
npm ci
npx playwright install chromium   # once
npm run test:unit
npm run test:browser
```

On Windows, "starts from a path containing a space and a symlink" fails without elevated rights. It
failed before this change too.

## By hand, with the simulator

Run `npm run demo` and open `http://localhost:3000`.

| # | Do this | Expect |
|---|---|---|
| 1 | Local Music → Artists → an artist → an album. Press Back three times, then Forward three times | Each level in turn, then the album again |
| 2 | From the album, open Now Playing, press Back | The album |
| 3 | From the album, choose a kid profile, press Back repeatedly | Only the Music source list, until the browser leaves the app |
| 4 | Local Music → Songs, load more if offered, scroll down, open another tab, press Back | Same rows, same position |
| 5 | Reload inside an album, then tap the app's Back arrow | The same album, then its artist |
| 6 | Copy an album's address into a new tab | Its tracks, under "Local Music" |
| 7 | Open `/nonsense` | The Music source list, with the address `/music` |
| 8 | Open an album's "…" menu, press Back | The menu closes and the album stays |

## By hand, on the real system

The simulator cannot show these.

| # | Do this | Expect |
|---|---|---|
| 9 | On a phone, repeat 1 and 8 with the back gesture | As above |
| 10 | Local Music → a media server → a folder. Reload, then open the address in a new tab | The folder both times. In the new tab it is under the server's name |
| 11 | Do the same inside AUX Input | The same inputs |
| 12 | Leave the app open on an album and restart the server | The album is still there after it reconnects |

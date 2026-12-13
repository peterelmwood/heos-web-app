# Contract: Addresses

| Screen | Address |
|---|---|
| Rooms | `/rooms` |
| Music, source list | `/music` |
| Music, a source | `/music/<sid>` |
| Music, a container | `/music/<sid>?cid=<cid>` |
| Now Playing | `/now` |
| Announce | `/announce` |

## Reading an address

- `/` means `/music`.
- One trailing `/` is accepted. Other query parameters and any `#` part are ignored.
- `<sid>` matches `-?[0-9]+`. `cid` is decoded once and otherwise left alone. An empty `cid` counts as none.
- Anything else is unknown, and means `/music`.
- If the address was not already in the form above, it is replaced with that form. No entry is added.

## Writing an address

- `cid` is encoded with `URLSearchParams`.
- Reading a written address gives back the same route.

## Page titles

`<name> · HEOS`, where `<name>` is the tab's label, or the source's name below the Music source list.

## Stability

These addresses may be bookmarked, so later changes must keep them working.

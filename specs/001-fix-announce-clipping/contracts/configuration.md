# Contract: Configuration

New environment variables, read once at startup by `server/config.js` into `config.announce`, and documented in the README's configuration table.

| Variable | Default | Accepted values | Effect |
|---|---|---|---|
| `HEOS_ANNOUNCE_LEAD_MS` | `750` | whole number, 0 to 10000 | Silence added before each WAV announcement. `0` turns it off. |
| `HEOS_ANNOUNCE_TAIL_MS` | `1000` | whole number, 0 to 10000 | Silence added after each WAV announcement. `0` turns it off. |
| `HEOS_ANNOUNCE_DEBUG` | off | `1`, `true`, `yes`, `on` (same rule as `HEOS_MOCK`) | Log a timeline of each announcement to stdout |

## Parsing rules (`parseMsSetting(raw, name)`, exported from `server/config.js`)

| Input `raw` | Result | Side effect |
|---|---|---|
| `undefined` or `''` | `undefined` (use the default) | none |
| `'0'` … `'10000'` (whole number, surrounding spaces allowed) | that number | none |
| anything else (`'-5'`, `'1.5'`, `'abc'`, `'20000'`) | `undefined` (use the default) | one `console.warn` naming the variable and the ignored value |

`config.announce` shape:

```js
{ leadMs: number | undefined, tailMs: number | undefined, debug: boolean }
```

`server/announce/index.js` passes only the defined values into `new Announcer({ timings })`, so `DEFAULT_TIMINGS` stays the single source of the defaults.

## Announcer constructor additions

```js
new Announcer({
  ...existing,
  timings: { leadMs?: number, tailMs?: number, ...existing },
  log?: ((line: string) => void) | null,   // default null: no diagnostics
})
```

/**
 * Pure text helpers for the content filter: read a song out of the various
 * HEOS item shapes, reduce titles/artists to comparable keys, and decide a
 * verdict from catalogue candidates. No I/O.
 */

const NOTE_WORDS = /\b(feat|ft|with|remaster\w*|live|version|edit|mono|stereo|mix|clean|explicit|deluxe|bonus|acoustic|demo|from|soundtrack|original)\b/i;
const SUFFIX_WORDS = /(remaster|\blive\b|version|\bedit\b|\bmono\b|\bstereo\b|\bmix\b|\bsingle\b|acoustic|\bdemo\b|main title)/i;
const ARTIST_SPLIT = /\s+(?:feat\.?|ft\.?|featuring|with|x|and)\s+|\s*[,;/&]\s*/i;

/** Lowercase, strip accents and everything but letters and digits. */
function fold(text) {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Remove bracketed notes and ` - ` suffixes that only describe an edition. */
function stripNotes(title) {
  let out = title
    .replace(/\s*[[(][^\])]*[\])]/g, (note) => (NOTE_WORDS.test(note) ? '' : note))
    .replace(/\s+-\s+(.*)$/, (all, tail) => (SUFFIX_WORDS.test(tail) ? '' : all));
  out = out.replace(/\s+/g, ' ').trim();
  return out;
}

/**
 * Read a song from a browse item (`name`), queue item (`song`) or plain
 * `{ artist, title, album }`. `%26` (HEOS' escaped `&`) becomes `&`.
 * @returns {{artist: string, title: string, album: string}}
 */
export function songOf(item) {
  const clean = (value) => String(value ?? '').replace(/%26/g, '&');
  return {
    artist: clean(item?.artist),
    title: clean(item?.title ?? item?.song ?? item?.name),
    album: clean(item?.album),
  };
}

/**
 * Source label in a title: `[Explicit]` or `(Explicit)` is explicit;
 * Clean / Edited / Radio Edit in brackets are clean; otherwise null.
 * @returns {'explicit'|'clean'|null}
 */
export function titleLabel(title) {
  const labels = [...String(title ?? '').matchAll(/[[(]\s*([^\])]*?)\s*[\])]/g)].map((m) => m[1].toLowerCase());
  if (labels.some((l) => /\bexplicit\b/i.test(l))) return 'explicit';
  if (labels.some((l) => l === 'clean' || l === 'edited' || l === 'radio edit')) return 'clean';
  return null;
}

/** Split an artist credit into folded names (see brief); `Chorus - X` is just X. */
export function artistNames(artist) {
  return String(artist ?? '')
    .replace(/^\s*chorus\s*-\s*/i, '')
    .split(ARTIST_SPLIT)
    .map((name) => fold(name.trim().replace(/^the\s+/i, '')))
    .filter(Boolean);
}

/** Comparable title: edition notes removed, `&` as "and", folded. */
export function normTitle(title) {
  return fold(stripNotes(String(title ?? '')).replace(/&/g, ' and '));
}

/** Comparable album name (same rules as titles). */
export function normAlbum(album) {
  return normTitle(album);
}

/** Stable identity for a song: first artist | title | album. */
export function songKey(song) {
  return `${artistNames(song.artist)[0] ?? ''}|${normTitle(song.title)}|${normAlbum(song.album)}`;
}

/** Loose catalogue query: first artist as written plus the title without notes. */
export function searchText(song) {
  const first = String(song.artist ?? '').replace(/^\s*chorus\s*-\s*/i, '').split(ARTIST_SPLIT)[0].trim();
  return `${first} ${stripNotes(String(song.title ?? ''))}`.trim();
}

/**
 * Decide a verdict from catalogue candidates. A candidate matches when an
 * artist name is shared and the normalised titles are equal. Mixed editions
 * are settled by the song's own album when exactly that narrows it down.
 * @returns {'clean'|'explicit'|'ambiguous'|'unknown'}
 */
export function matchVerdict(song, candidates) {
  const wanted = artistNames(song.artist);
  const title = normTitle(song.title);
  if (!wanted.length || !title) return 'unknown';

  let matches = candidates.filter((c) =>
    normTitle(c.title) === title && artistNames(c.artist).some((n) => wanted.includes(n)));
  if (!matches.length) return 'unknown';

  // Only a literal `false` is clean; anything else (unrated) errs toward explicit.
  const isClean = (c) => c.explicit === false;
  if (matches.some((c) => !isClean(c)) && matches.some(isClean)) {
    const album = normAlbum(song.album);
    const sameAlbum = album ? matches.filter((c) => normAlbum(c.album ?? '') === album) : [];
    if (sameAlbum.length) matches = sameAlbum;
  }
  const explicit = matches.filter((c) => !isClean(c)).length;
  if (explicit === 0) return 'clean';
  return explicit === matches.length ? 'explicit' : 'ambiguous';
}

/**
 * Comparing what someone typed with titles, artists and albums, and songs with each other.
 *
 * Used by the browser and by the server's library search, so it must stay free of DOM and Node APIs.
 */

/** Lowercased letters and digits only, so "boogieman" matches "Boogie Man" and "Beyoncé" matches "beyonce". */
export function fold(text) {
  return text.normalize('NFD').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
}

/**
 * Where `query` occurs in `text`, ignoring case, spacing, punctuation and
 * accents. Returns `[start, end)` offsets into the original text, or null.
 */
export function findMatch(text, query) {
  const needle = fold(query ?? '');
  if (!text || !needle) return null;
  let folded = '';
  const offsets = [];
  let offset = 0;
  for (const char of text) {
    const piece = fold(char);
    for (let i = 0; i < piece.length; i += 1) offsets.push(offset);
    folded += piece;
    offset += char.length;
  }
  const at = folded.indexOf(needle);
  if (at === -1) return null;
  const last = offsets[at + needle.length - 1];
  return [offsets[at], last + String.fromCodePoint(text.codePointAt(last)).length];
}

const fieldsOf = (song) => [song.name, song.artist, song.album].map((value) => String(value ?? ''));

/**
 * Equal for two entries that are the same song, such as one in "Tracks" and in a playlist. A media id alone does not
 * tell: it is only unique within its container, so another folder may use it for another song. The title does. Artist
 * and album do not count: Amazon Music gives a playlist's name as the album, and credits artists differently there.
 */
export const sameSongKey = ({ sid, mid, name }) => [sid, mid, fold(name ?? '') || name].join('\n');

/** Folding is the slow part, and a library is searched many times. */
const foldedFields = new WeakMap();

function foldedFieldsOf(song) {
  let fields = foldedFields.get(song);
  if (!fields) {
    fields = fieldsOf(song).map(fold);
    foldedFields.set(song, fields);
  }
  return fields;
}

/** A test for `query`, to use on many songs. See {@link matchesSong}. */
export function songMatcher(query) {
  const words = query.split(/\s+/).map(fold).filter(Boolean);
  if (words.length) return (song) => words.every((word) => foldedFieldsOf(song).some((field) => field.includes(word)));
  // Nothing but punctuation, such as the band "!!!": compare it as typed.
  const typed = query.trim().toLowerCase();
  return (song) => Boolean(typed) && fieldsOf(song).some((field) => field.toLowerCase().includes(typed));
}

/** Whether every word of `query` is in the song's title, artist or album, ignoring case, accents and punctuation. */
export const matchesSong = (song, query) => songMatcher(query)(song);

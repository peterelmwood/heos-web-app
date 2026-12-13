/**
 * Reading the list of voices a speech engine prints.
 *
 * Each parser turns one engine's output into `{id, label, language}` entries,
 * where `id` is what that engine accepts as a voice name. Lines that do not
 * look like a voice are skipped, so a heading, a warning or an unexpected
 * format gives a shorter list and never a made-up voice.
 */

/** @typedef {{id: string, label: string}} Voice */
/** @typedef {Voice & {language: string}} ListedVoice */

const parseLines = (output, toVoice) =>
  String(output)
    .split(/\r?\n/)
    .map(toVoice)
    .filter(Boolean);

/**
 * `espeak-ng --voices=en`: priority, language, age/gender, name, file. The name
 * is printed with underscores for spaces.
 *
 * MBROLA voices (files under `mb/`) are skipped: eSpeak lists them even when
 * the separate data they need is not installed.
 *
 * @returns {ListedVoice[]}
 */
export const parseEspeakVoices = (output) =>
  parseLines(output, (line) => {
    const [, language, name, file] = /^\s*\d+\s+(\S+)\s+\S+\/[-MF]\s+(\S+)\s+(\S+)/.exec(line) ?? [];
    if (!language || file.startsWith('mb/')) return null;
    return { id: language, label: name.replaceAll('_', ' '), language };
  });

/**
 * `say -v '?'`: name, locale, then a sample sentence after a `#`.
 *
 * @returns {ListedVoice[]}
 */
export const parseSayVoices = (output) =>
  parseLines(output, (line) => {
    const [, name, language] = /^(\S.*?)\s+([a-z]{2,3}[_-]\w+)\s+#/.exec(line) ?? [];
    return name ? { id: name, label: name, language } : null;
  });

/**
 * Our own Windows script: name, tab, culture.
 *
 * @returns {ListedVoice[]}
 */
export const parseSapiVoices = (output) =>
  parseLines(output, (line) => {
    const [name, language] = line.split('\t').map((part) => part.trim());
    return name && language ? { id: name, label: name, language } : null;
  });

const primaryLanguage = (tag) => tag.toLowerCase().split(/[-_]/)[0];

/**
 * The voices that speak `language`, in any region, each id once.
 *
 * @param {ListedVoice[]} voices
 * @param {string} language a language tag such as `en-US`
 * @returns {Voice[]}
 */
export function voicesInLanguage(voices, language) {
  const byId = new Map();
  for (const { id, label, language: spoken } of voices) {
    if (primaryLanguage(spoken) === primaryLanguage(language) && !byId.has(id)) byId.set(id, { id, label });
  }
  return [...byId.values()];
}

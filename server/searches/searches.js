/**
 * Saved searches. Each belongs to a profile, or to `null` for "no profile",
 * and nobody can reach someone else's.
 */

import crypto from 'node:crypto';

// Shared with the browser's forms, so the two cannot disagree about what is valid.
import { checkSearchName, checkSearchQuery, checkSearchSources } from '../../public/js/checks.js';

const MAX_PER_OWNER = 100;

const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });

const refuse = (reason) => {
  if (reason) throw fail(reason, 400);
};

/** The file can be edited by hand, or be damaged. Anything that is not a saved search is passed over. */
const isSearch = (entry) =>
  typeof entry?.id === 'string' &&
  (entry.profileId === null || typeof entry.profileId === 'string') &&
  checkSearchName(entry.name) === null &&
  checkSearchQuery(entry.query) === null &&
  checkSearchSources(entry.sources) === null;

const entriesOf = (doc) => (Array.isArray(doc.searches) ? doc.searches : []);
const ownedBy = (doc, owner) => entriesOf(doc).filter((entry) => isSearch(entry) && entry.profileId === owner);

/** What the owner gets to see. */
const present = ({ id, name, query, sources }) => ({ id, name, query, sources });

export class Searches {
  #file;

  /** @param {import('../store/json-file.js').JsonFile} file document shaped `{ searches: SavedSearch[] }` */
  constructor(file) {
    this.#file = file;
  }

  load() {
    return this.#file.load();
  }

  /** @param {string|null} owner a profile id, or null for "no profile" */
  list(owner) {
    return ownedBy(this.#file.value, owner)
      .map(present)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * What depends on the other searches is checked on the draft, inside the
   * file's write queue, so that two requests at once cannot both pass.
   *
   * @param {{name: string, query: string, sources: {sid: number, name: string}[]|null}} search
   */
  async create(owner, { name, query, sources } = {}) {
    refuse(checkSearchName(name) ?? checkSearchQuery(query) ?? checkSearchSources(sources));
    const search = {
      id: crypto.randomUUID(),
      profileId: owner,
      name: name.trim(),
      query: query.trim(),
      sources: sources && sources.map((source) => ({ sid: source.sid, name: source.name.trim() })),
    };
    await this.#file.update((doc) => {
      const own = ownedBy(doc, owner);
      refuse(checkSearchName(search.name, own));
      if (own.length >= MAX_PER_OWNER) throw fail(`You can save at most ${MAX_PER_OWNER} searches. Delete one first`, 400);
      doc.searches = [...entriesOf(doc), search];
    });
    return present(search);
  }

  async rename(owner, id, name) {
    refuse(checkSearchName(name));
    let renamed;
    await this.#file.update((doc) => {
      const own = ownedBy(doc, owner);
      renamed = own.find((entry) => entry.id === id);
      if (!renamed) throw fail('No such saved search', 404);
      refuse(checkSearchName(name, own.filter((entry) => entry !== renamed)));
      renamed.name = name.trim();
    });
    return present(renamed);
  }

  async remove(owner, id) {
    await this.#file.update((doc) => {
      const search = ownedBy(doc, owner).find((entry) => entry.id === id);
      if (!search) throw fail('No such saved search', 404);
      doc.searches = entriesOf(doc).filter((entry) => entry !== search);
    });
  }

  /** Delete everything a profile has saved. Fine if that is nothing. */
  async removeOwner(owner) {
    if (!entriesOf(this.#file.value).some((entry) => entry?.profileId === owner)) return;
    await this.#file.update((doc) => {
      doc.searches = entriesOf(doc).filter((entry) => entry?.profileId !== owner);
    });
  }
}

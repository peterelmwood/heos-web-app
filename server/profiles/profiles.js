/** Profiles: who is using the app. Adults see everything; kids see what is allowed. */

import crypto from 'node:crypto';

const KINDS = ['adult', 'kid'];
const MAX_NAME = 40;

const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });

export class Profiles {
  #file;

  /** @param {import('../store/json-file.js').JsonFile} file document shaped `{ profiles: Profile[] }` */
  constructor(file) {
    this.#file = file;
  }

  load() {
    return this.#file.load();
  }

  /** @returns {{id: string, name: string, kind: 'adult'|'kid'}[]} */
  list() {
    const { profiles } = this.#file.value;
    return Array.isArray(profiles) ? profiles.filter((p) => p && typeof p.id === 'string') : [];
  }

  get(id) {
    return typeof id === 'string' ? this.list().find((p) => p.id === id) ?? null : null;
  }

  async create({ name, kind } = {}) {
    const clean = this.#validName(name);
    this.#checkKind(kind);
    this.#checkUnique(clean, null);
    const profile = { id: crypto.randomUUID(), name: clean, kind };
    await this.#file.update((doc) => {
      doc.profiles = [...(Array.isArray(doc.profiles) ? doc.profiles : []), profile];
    });
    return profile;
  }

  async update(id, { name, kind } = {}) {
    const existing = this.get(id);
    if (!existing) throw fail('No such profile', 404);
    const next = { ...existing };
    if (name !== undefined) {
      next.name = this.#validName(name);
      this.#checkUnique(next.name, id);
    }
    if (kind !== undefined) {
      this.#checkKind(kind);
      next.kind = kind;
    }
    await this.#file.update((doc) => {
      doc.profiles = this.list().map((p) => (p.id === id ? next : p));
    });
    return next;
  }

  async remove(id) {
    if (!this.get(id)) throw fail('No such profile', 404);
    await this.#file.update((doc) => {
      doc.profiles = this.list().filter((p) => p.id !== id);
    });
  }

  #validName(name) {
    const clean = typeof name === 'string' ? name.trim() : '';
    if (!clean) throw fail('A name is required', 400);
    if (clean.length > MAX_NAME) throw fail(`Names can be at most ${MAX_NAME} characters`, 400);
    return clean;
  }

  #checkKind(kind) {
    if (!KINDS.includes(kind)) throw fail('kind must be "adult" or "kid"', 400);
  }

  #checkUnique(name, exceptId) {
    const lower = name.toLowerCase();
    if (this.list().some((p) => p.id !== exceptId && p.name.toLowerCase() === lower)) {
      throw fail('A profile with that name already exists', 400);
    }
  }
}

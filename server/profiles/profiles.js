/**
 * Profiles: who is using the app. Adults see everything; kids see what is allowed.
 * Emits `'change'` after every successful create, update or remove.
 */

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const KINDS = ['adult', 'kid'];
const MAX_NAME = 40;

const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });

export class Profiles extends EventEmitter {
  #file;

  /** @param {import('../store/json-file.js').JsonFile} file document shaped `{ profiles: Profile[] }` */
  constructor(file) {
    super();
    this.#file = file;
  }

  /** A throwing listener must not turn a saved change into a failed request. */
  #changed() {
    try {
      this.emit('change');
    } catch (error) {
      console.warn(`[profiles] change listener failed: ${error?.message ?? error}`);
    }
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

  /** Validation, uniqueness and merge all run on the draft, inside the file's write queue. */
  async create({ name, kind } = {}) {
    const clean = this.#validName(name);
    this.#checkKind(kind);
    const profile = { id: crypto.randomUUID(), name: clean, kind };
    await this.#file.update((doc) => {
      const all = Array.isArray(doc.profiles) ? doc.profiles : [];
      this.#checkUnique(all, clean, null);
      doc.profiles = [...all, profile];
    });
    this.#changed();
    return profile;
  }

  async update(id, { name, kind } = {}) {
    let result;
    await this.#file.update((doc) => {
      const all = Array.isArray(doc.profiles) ? doc.profiles : [];
      const existing = all.find((p) => p && p.id === id);
      if (!existing) throw fail('No such profile', 404);
      const next = { ...existing };
      if (name !== undefined) {
        next.name = this.#validName(name);
        this.#checkUnique(all, next.name, id);
      }
      if (kind !== undefined) {
        this.#checkKind(kind);
        next.kind = kind;
      }
      doc.profiles = all.map((p) => (p === existing ? next : p));
      result = next;
    });
    this.#changed();
    return result;
  }

  async remove(id) {
    await this.#file.update((doc) => {
      const all = Array.isArray(doc.profiles) ? doc.profiles : [];
      if (!all.some((p) => p && p.id === id)) throw fail('No such profile', 404);
      doc.profiles = all.filter((p) => p.id !== id);
    });
    this.#changed();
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

  #checkUnique(all, name, exceptId) {
    const lower = name.toLowerCase();
    if (all.some((p) => p.id !== exceptId && p.name.toLowerCase() === lower)) {
      throw fail('A profile with that name already exists', 400);
    }
  }
}

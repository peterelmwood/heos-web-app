/** A small JSON document persisted atomically to one file. */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export class JsonFile {
  #filePath;
  #defaults;
  #value;
  #queue = Promise.resolve();

  /**
   * @param {string} filePath
   * @param {() => object} defaults builds a fresh default document
   */
  constructor(filePath, defaults) {
    this.#filePath = filePath;
    this.#defaults = defaults;
    this.#value = defaults();
  }

  /** The current in-memory document. Treat as read-only; change it via `update()`. */
  get value() {
    return this.#value;
  }

  /**
   * Read the file. A missing file yields defaults (and writes nothing); a file
   * that is not a valid JSON object is renamed to `<file>.corrupt-<timestamp>` and
   * defaults are used.
   * @returns {Promise<object>}
   */
  async load() {
    let text;
    try {
      text = await readFile(this.#filePath, 'utf8');
    } catch (err) {
      // A data file must never stop the server starting. Missing is normal;
      // anything else (a directory, no permission, ...) is worth a warning.
      if (err.code !== 'ENOENT') console.warn(`[store] cannot read ${this.#filePath} (${err.code ?? err.message}); using defaults`);
      this.#value = this.#defaults();
      return this.#value;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      this.#value = parsed;
    } else {
      // Not valid JSON, or valid JSON that is not an object: set it aside.
      try {
        await rename(this.#filePath, `${this.#filePath}.corrupt-${Date.now()}`);
      } catch (err) {
        console.warn(`[store] cannot set aside corrupt ${this.#filePath} (${err.code ?? err.message})`);
      }
      this.#value = this.#defaults();
    }
    return this.#value;
  }

  /**
   * Apply `mutator` to a copy of the document and persist it. Updates run one
   * at a time, in call order. The in-memory value changes only once the write
   * has succeeded; on failure the returned promise rejects and the value is kept.
   * @param {(draft: object) => void | Promise<void>} mutator
   * @returns {Promise<object>} the new document
   */
  update(mutator) {
    const run = this.#queue.then(async () => {
      const draft = structuredClone(this.#value);
      await mutator(draft);
      await this.#write(draft);
      this.#value = draft;
      return draft;
    });
    // Keep the chain alive after a failure so later updates still run.
    this.#queue = run.catch(() => {});
    return run;
  }

  async #write(document) {
    const temp = `${this.#filePath}.tmp-${process.pid}`;
    await mkdir(path.dirname(this.#filePath), { recursive: true });
    try {
      await writeFile(temp, JSON.stringify(document, null, 2));
      await rename(temp, this.#filePath);
    } catch (err) {
      await rm(temp, { force: true });
      throw err;
    }
  }
}

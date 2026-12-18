/**
 * Extra connections ("lines") for searching and for reading libraries.
 *
 * {@link HeosConnection} sends one command at a time, so a slow search on the
 * main connection would hold up every volume change behind it. The device
 * itself answers several connections side by side, so slow work gets its own.
 * Lines are opened when needed and closed again when they have been idle.
 */

import { HeosConnection } from './connection.js';

/** How long the device may take to accept a line before it counts as unreachable. */
const CONNECT_TIMEOUT = 10_000;

const aborted = () => new DOMException('The search was abandoned', 'AbortError');

export class SearchLines {
  #options;
  #size;
  #idleMs;
  /** Commands no line has taken yet, oldest first. */
  #waiting = [];
  /** @type {Set<{connection: HeosConnection, ready: boolean, job: object|null, idleTimer?: NodeJS.Timeout}>} */
  #lines = new Set();
  #closed = false;

  /**
   * @param {object} options
   * @param {string} options.host
   * @param {number} [options.port]
   * @param {number} [options.size] the most lines open at once
   * @param {number} [options.idleMs] how long an unused line stays open
   */
  constructor({ host, port, size = 4, idleMs = 60_000 }) {
    this.#options = { host, port, autoReconnect: false };
    this.#size = size;
    this.#idleMs = idleMs;
  }

  /**
   * Send a command on the first free line; commands wait their turn in the order they arrive.
   *
   * @param {string} path
   * @param {Record<string, unknown>} [attrs]
   * @param {{signal?: AbortSignal}} [options] when the signal fires, a waiting command is dropped and one already sent
   *   gives up its line, so that the next command need not wait for an answer nobody wants
   * @returns {Promise<object>} like `HeosConnection.send`
   */
  run(path, attrs = {}, { signal } = {}) {
    return new Promise((resolve, reject) => {
      if (this.#closed) {
        reject(new Error('HEOS connection closed'));
        return;
      }
      if (signal?.aborted) {
        reject(aborted());
        return;
      }
      const job = { path, attrs, line: null };
      const onAbort = () => {
        const { line } = job;
        job.reject(aborted());
        if (line) this.#drop(line);
        else this.#waiting.splice(this.#waiting.indexOf(job), 1);
        this.#pump();
      };
      const settle = (finish) => (value) => {
        signal?.removeEventListener('abort', onAbort);
        finish(value);
      };
      job.resolve = settle(resolve);
      job.reject = settle(reject);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#waiting.push(job);
      this.#pump();
    });
  }

  /** Close every line and reject whatever is waiting. Nothing can be sent afterwards. */
  close() {
    this.#closed = true;
    const failure = new Error('HEOS connection closed');
    const jobs = [...this.#lines].map((line) => line.job).filter(Boolean).concat(this.#waiting.splice(0));
    for (const line of [...this.#lines]) this.#drop(line);
    for (const job of jobs) job.reject(failure);
  }

  #pump() {
    if (this.#closed) return;
    for (const line of this.#lines) {
      if (!this.#waiting.length) return;
      if (line.ready && !line.job) this.#send(line, this.#waiting.shift());
    }
    let opening = [...this.#lines].filter((line) => !line.ready).length;
    while (opening < this.#waiting.length && this.#lines.size < this.#size) {
      opening += 1;
      this.#open();
    }
  }

  #open() {
    const connection = new HeosConnection(this.#options);
    const line = { connection, ready: false, job: null };
    this.#lines.add(line);
    // Reported through the promises below; without a listener it would end the process.
    connection.on('error', () => {});
    connection.on('disconnect', () => {
      const { job } = line;
      this.#drop(line);
      job?.reject(new Error('HEOS connection closed'));
      this.#pump();
    });

    const failed = (err) => {
      if (!this.#lines.has(line) || line.ready) return;
      this.#drop(line);
      // Other lines still work through what is waiting. Without any, nothing would.
      if (!this.#lines.size) for (const job of this.#waiting.splice(0)) job.reject(err);
    };
    const timer = setTimeout(() => failed(new Error('Timed out connecting to the HEOS system')), CONNECT_TIMEOUT);
    timer.unref?.();
    connection.connect().then(
      () => {
        clearTimeout(timer);
        if (!this.#lines.has(line)) return;
        line.ready = true;
        this.#rest(line);
        this.#pump();
      },
      (err) => {
        clearTimeout(timer);
        failed(err);
      },
    );
  }

  #send(line, job) {
    clearTimeout(line.idleTimer);
    line.job = job;
    job.line = line;
    line.connection.send(job.path, job.attrs).then(
      (response) => {
        if (line.job !== job) return;
        this.#rest(line);
        job.resolve(response);
        this.#pump();
      },
      (err) => {
        if (line.job !== job) return;
        // Only an error that came from the device names its command. After anything else, such as a timeout, the answer
        // may still arrive, and must not be taken for the next command's.
        if (err.command) this.#rest(line);
        else this.#drop(line);
        job.reject(err);
        this.#pump();
      },
    );
  }

  /** A line with nothing to do is kept for a while. */
  #rest(line) {
    line.job = null;
    clearTimeout(line.idleTimer);
    line.idleTimer = setTimeout(() => this.#drop(line), this.#idleMs);
    line.idleTimer.unref?.();
  }

  #drop(line) {
    clearTimeout(line.idleTimer);
    line.job = null;
    if (this.#lines.delete(line)) void line.connection.close();
  }
}

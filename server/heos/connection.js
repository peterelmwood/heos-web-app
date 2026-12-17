/**
 * A single TCP connection to a HEOS device's CLI port.
 *
 * HEOS speakers process one command at a time, so commands are queued and
 * dispatched serially. Responses are correlated with the in-flight command by
 * comparing the command path; anything that arrives while nothing is in flight
 * (or that starts with `event/`) is emitted as an event instead.
 *
 * The exception is a command in `BACKGROUND_COMMANDS`: once the device has
 * acknowledged it, the others go ahead while its answer is awaited.
 */

import net from 'node:net';
import { EventEmitter } from 'node:events';
import {
  HEOS_PORT,
  buildCommand,
  parseResponse,
  responseError,
} from './protocol.js';

const DEFAULT_TIMEOUT = 15_000;
/** Browse calls against cloud services can be slow; give them more room. */
const SLOW_COMMANDS = new Set([
  'browse/browse',
  'browse/search',
  'browse/get_music_sources',
  'player/get_queue',
]);
const SLOW_TIMEOUT = 45_000;
/**
 * Commands that stop holding up the rest once the device acknowledges them.
 *
 * A stopped Denon AVR-S970H answers `get_queue` with "command under process"
 * and sends the queue exactly 20 seconds later, whatever range is asked for.
 * Meanwhile it answers everything else at once — except another `get_queue`,
 * which cancels the first. So only one of each is ever outstanding.
 */
const BACKGROUND_COMMANDS = new Set(['player/get_queue']);
/** The CLI drops idle connections, so poke it periodically. */
const HEARTBEAT_INTERVAL = 20_000;

export class HeosConnection extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} options.host device address
   * @param {number} [options.port]
   * @param {boolean} [options.autoReconnect]
   */
  constructor({ host, port = HEOS_PORT, autoReconnect = true }) {
    super();
    this.host = host;
    this.port = port;
    this.autoReconnect = autoReconnect;
    this.socket = null;
    this.connected = false;
    this.closing = false;
    this.buffer = '';
    /** @type {Array<{path: string, attrs: object, resolve: Function, reject: Function}>} */
    this.queue = [];
    this.inFlight = null;
    /** path → acknowledged {@link BACKGROUND_COMMANDS} entry still awaiting its answer */
    this.background = new Map();
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
  }

  /**
   * The local end of the socket: the address of the network interface that
   * reaches the device, and therefore one the device can reach us back on.
   */
  get localAddress() {
    return this.socket?.localAddress ?? null;
  }

  connect() {
    if (this.socket) return this.readyPromise ?? Promise.resolve();
    this.closing = false;
    this.readyPromise = new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      this.socket = socket;
      socket.setEncoding('utf8');
      socket.setKeepAlive(true, 10_000);

      const onError = (err) => {
        if (!this.connected) reject(err);
        this.#handleError(err);
      };

      socket.once('connect', () => {
        this.connected = true;
        this.reconnectAttempts = 0;
        this.#startHeartbeat();
        this.emit('connect');
        resolve();
      });
      socket.on('data', (chunk) => this.#handleData(chunk));
      socket.on('error', onError);
      socket.on('close', () => this.#handleClose());
    });
    return this.readyPromise;
  }

  /**
   * Send a command and resolve with the parsed response.
   *
   * @param {string} path e.g. `player/get_players`
   * @param {Record<string, unknown>} [attrs]
   * @returns {Promise<import('./protocol.js').parseResponse extends never ? never : any>}
   */
  send(path, attrs = {}) {
    if (BACKGROUND_COMMANDS.has(path)) {
      // These are reads, and slow ones: share one that has not been sent yet.
      // It moves to the back, so that it sees every change asked for before now.
      const line = buildCommand(path, attrs);
      const index = this.queue.findIndex((entry) => buildCommand(entry.path, entry.attrs) === line);
      if (index !== -1) {
        const [entry] = this.queue.splice(index, 1);
        this.queue.push(entry);
        return entry.promise;
      }
    }
    const entry = { path, attrs };
    entry.promise = new Promise((resolve, reject) => {
      Object.assign(entry, { resolve, reject });
    });
    this.queue.push(entry);
    this.#pump();
    return entry.promise;
  }

  async close() {
    this.closing = true;
    this.autoReconnect = false;
    clearTimeout(this.reconnectTimer);
    this.#stopHeartbeat();
    const socket = this.socket;
    this.socket = null;
    this.readyPromise = null;
    if (socket) {
      await new Promise((resolve) => {
        socket.end(resolve);
        socket.unref?.();
        setTimeout(resolve, 250).unref?.();
      });
      socket.destroy();
    }
    this.connected = false;
  }

  #pump() {
    if (this.inFlight || !this.connected || !this.socket) return;
    const index = this.queue.findIndex((waiting) => !this.background.has(waiting.path));
    if (index === -1) return;
    const [entry] = this.queue.splice(index, 1);
    this.inFlight = entry;
    const timeoutMs = SLOW_COMMANDS.has(entry.path) ? SLOW_TIMEOUT : DEFAULT_TIMEOUT;
    entry.timer = setTimeout(() => {
      this.#release(entry);
      entry.reject(new Error(`Timed out waiting for ${entry.path}`));
      this.#pump();
    }, timeoutMs);
    entry.timer.unref?.();
    this.socket.write(`${buildCommand(entry.path, entry.attrs)}\r\n`);
  }

  /** Stop waiting for an entry's answer. */
  #release(entry) {
    clearTimeout(entry.timer);
    if (this.inFlight === entry) this.inFlight = null;
    if (this.background.get(entry.path) === entry) this.background.delete(entry.path);
  }

  #handleData(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\r\n')) !== -1) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 2);
      if (line.trim()) this.#handleLine(line);
    }
    // Guard against a device that never sends a terminator.
    if (this.buffer.length > 1_000_000) this.buffer = '';
  }

  #handleLine(line) {
    let response;
    try {
      response = parseResponse(line);
    } catch {
      this.emit('parseError', line);
      return;
    }

    if (response.isEvent) {
      this.emit('event', response);
      return;
    }

    const entry = this.inFlight?.path === response.command ? this.inFlight : this.background.get(response.command);
    if (!entry) {
      // Out of band response for a command we already gave up on.
      if (!response.underProcess) this.emit('unsolicited', response);
      return;
    }

    // Long running commands acknowledge first and answer for real afterwards.
    if (response.underProcess) {
      if (entry === this.inFlight && BACKGROUND_COMMANDS.has(entry.path)) {
        this.inFlight = null;
        this.background.set(entry.path, entry);
        this.#pump();
      }
      return;
    }

    this.#release(entry);
    if (response.success) entry.resolve(response);
    else entry.reject(responseError(response));
    this.#pump();
  }

  #handleError(err) {
    this.emit('error', err);
  }

  #handleClose() {
    const wasConnected = this.connected;
    this.connected = false;
    this.#stopHeartbeat();
    this.socket = null;
    this.readyPromise = null;

    const failure = new Error('HEOS connection closed');
    for (const entry of [this.inFlight, ...this.background.values()]) {
      if (!entry) continue;
      this.#release(entry);
      entry.reject(failure);
    }
    for (const entry of this.queue.splice(0)) entry.reject(failure);

    if (wasConnected) this.emit('disconnect');
    if (this.autoReconnect && !this.closing) this.#scheduleReconnect();
  }

  #scheduleReconnect() {
    this.reconnectAttempts += 1;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.reconnectAttempts, 5));
    this.emit('reconnecting', { attempt: this.reconnectAttempts, delay });
    this.reconnectTimer = setTimeout(() => {
      this.connect().catch(() => {
        /* handled by the close handler */
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  #startHeartbeat() {
    this.#stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.send('system/heart_beat').catch(() => {
        /* the close handler deals with dead sockets */
      });
    }, HEARTBEAT_INTERVAL);
    this.heartbeatTimer.unref?.();
  }

  #stopHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }
}

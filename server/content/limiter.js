/**
 * Priority rate limiter for outbound catalogue calls: at most `limit` task
 * starts per sliding `intervalMs` window, kid-priority work always before
 * background work, and a `pause()` for when a service pushes back.
 */

/** Default timer: never keeps the process alive on its own. */
function defaultSetTimer(fn, ms) {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return timer;
}

export class RateLimiter {
  /**
   * @param {object} options
   * @param {number} options.limit  Maximum task starts per window.
   * @param {number} options.intervalMs  Window length in milliseconds.
   * @param {() => number} [options.now]  Clock (injectable for tests).
   * @param {(fn: () => void, ms: number) => any} [options.setTimer]  Timer (injectable for tests).
   */
  constructor({ limit, intervalMs, now = Date.now, setTimer = defaultSetTimer }) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer');
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new RangeError('intervalMs must be a positive finite number');
    this.limit = limit;
    this.intervalMs = intervalMs;
    this.now = now;
    this.setTimer = setTimer;
    /** Start times inside the current window, oldest first. */
    this.starts = [];
    this.queues = { kid: [], background: [] };
    this.pausedUntil = 0;
    this.timerArmed = false;
  }

  /** Number of tasks queued and not yet started. */
  get pending() {
    return this.queues.kid.length + this.queues.background.length;
  }

  /**
   * Queue a task; resolves or rejects with the task's own outcome.
   * @template T
   * @param {() => Promise<T>} task
   * @param {{priority: 'kid'|'background'}} options
   * @returns {Promise<T>}
   */
  schedule(task, { priority }) {
    const queue = priority === 'kid' ? this.queues.kid : this.queues.background;
    return new Promise((resolve, reject) => {
      queue.push({ task, resolve, reject });
      this.drain();
    });
  }

  /** Start nothing for the next `ms` milliseconds. */
  pause(ms) {
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + ms);
    this.drain();
  }

  /** Start as many queued tasks as the window allows, then re-arm the timer. */
  drain() {
    const now = this.now();
    while (this.starts.length && this.starts[0] <= now - this.intervalMs) this.starts.shift();
    while (this.pending && now >= this.pausedUntil && this.starts.length < this.limit) {
      const job = this.queues.kid.length ? this.queues.kid.shift() : this.queues.background.shift();
      this.starts.push(now);
      this.run(job);
    }
    if (!this.pending || this.timerArmed) return;
    const windowFree = this.starts.length >= this.limit ? this.starts[0] + this.intervalMs : now;
    const delay = Math.max(this.pausedUntil, windowFree) - now;
    this.timerArmed = true;
    this.setTimer(() => {
      this.timerArmed = false;
      this.drain();
    }, Math.max(delay, 0));
  }

  /** Run one job, routing its outcome to its own promise only. */
  run({ task, resolve, reject }) {
    try {
      Promise.resolve(task()).then(resolve, reject);
    } catch (error) {
      reject(error);
    }
  }
}

/**
 * Plays an announcement on a chosen set of outputs and then puts each of them
 * back the way it was.
 *
 * HEOS has no "announce" command. What it has is `browse/play_stream?url=`,
 * which makes a player fetch and play an audio file — replacing whatever it
 * was doing. So an announcement is a small transaction per output:
 *
 *   1. snapshot   what is playing, play state, volume and mute
 *   2. interrupt  set the announcement volume, play the clip's URL
 *   3. wait       until the player says the clip finished
 *   4. restore    volume and mute first, then whatever was playing
 *
 * Step 3 is the delicate one: the protocol does not say "the stream ended",
 * and the order of state events around a source change is not documented. See
 * `#waitForEnd` for how the end is recognised without trusting any one signal.
 */

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import { normaliseText } from './tts.js';
import { sniffAudio } from './wav.js';

/** HEOS firmware rejects stream URLs longer than this. */
const MAX_URL_LENGTH = 255;

const DEFAULT_TIMINGS = {
  /** How long after a clip's stated length we stop waiting for the player to say so. */
  endGraceMs: 4000,
  /** If a player never signals that it started, assume it did after this long. */
  startTimeoutMs: 8000,
  /** Ceiling for clips that do not state their own length (MP3, M4A, FLAC). */
  unknownLengthLimitMs: 10 * 60_000,
  /** A "stopped" report is only believed if the player still says so this much later. */
  stopConfirmMs: 700,
  /** Keep a clip around briefly after use in case a speaker is still reading it. */
  clipLingerMs: 60_000,
};

const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });

export class Announcer extends EventEmitter {
  /**
   * @param {object} deps
   * @param {{require: () => import('../heos/client.js').HeosClient, on: Function, off: Function}} deps.manager
   * @param {import('./clips.js').ClipStore} deps.clips
   * @param {import('./tts.js').Tts} deps.tts
   * @param {() => string} deps.getBaseUrl origin the *speakers* can reach this server at
   * @param {() => boolean} [deps.isSimulated] true while talking to the simulator
   * @param {object} [deps.limits]
   * @param {Partial<typeof DEFAULT_TIMINGS>} [deps.timings]
   */
  constructor({ manager, clips, tts, getBaseUrl, isSimulated = () => false, limits = {}, timings = {} }) {
    super();
    this.manager = manager;
    this.clips = clips;
    this.tts = tts;
    this.getBaseUrl = getBaseUrl;
    this.isSimulated = isSimulated;
    this.limits = { maxTextLength: 500, maxAudioBytes: 10 * 1024 * 1024, ...limits };
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
    /** The announcement in flight, or the most recent one. */
    this.current = null;
    this.busy = false;
    this.abort = null;
    /** Resolves when the announcement in flight has fully finished. */
    this.finished = Promise.resolve();
  }

  /** What the UI needs to know to offer the feature. */
  async capabilities() {
    const engine = await this.tts.engine({ allowPlaceholder: this.isSimulated() });
    return {
      speech: engine
        ? { available: true, engine: engine.id, label: engine.label, placeholder: engine.placeholder }
        : { available: false },
      maxTextLength: this.limits.maxTextLength,
      maxAudioBytes: this.limits.maxAudioBytes,
      audioFormats: ['wav', 'mp3', 'm4a', 'flac'],
    };
  }

  /** Speak `text` on the given outputs. Resolves once playback has been started. */
  async announceText({ text, pids, volume, resume }) {
    const clean = normaliseText(text, this.limits.maxTextLength);
    const allowPlaceholder = this.isSimulated();
    if (!(await this.tts.engine({ allowPlaceholder }))) {
      throw fail('No speech engine is available on this server. Record a message or send an audio file instead.', 503);
    }
    return this.#announce({
      kind: 'speech',
      text: clean,
      pids,
      volume,
      resume,
      prepare: async () => {
        const audio = await this.tts.synthesize(clean, { allowPlaceholder });
        return this.clips.add(audio, sniffAudio(audio));
      },
    });
  }

  /** Play a recorded or uploaded audio file on the given outputs. */
  async announceAudio({ buffer, label, pids, volume, resume }) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw fail('No audio was received', 400);
    if (buffer.length > this.limits.maxAudioBytes) throw fail('That audio file is too large to announce', 413);
    const format = sniffAudio(buffer);
    if (!format) throw fail('Unsupported audio. Send WAV, MP3, M4A or FLAC.', 415);
    const name = String(label ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80);
    return this.#announce({
      kind: 'audio',
      text: name || 'Audio message',
      pids,
      volume,
      resume,
      prepare: () => this.clips.add(buffer, format),
    });
  }

  /** Stop the announcement in flight and restore every output now. */
  async cancel() {
    if (!this.busy || !this.abort) throw fail('No announcement is playing', 409);
    this.abort.abort();
    await this.finished;
    return this.current;
  }

  // ---------------------------------------------------------------- set-up

  async #announce({ kind, text, pids, volume, resume = true, prepare }) {
    const wanted = [...new Set((Array.isArray(pids) ? pids : []).map(Number))];
    if (!wanted.length || wanted.some((pid) => !Number.isInteger(pid) || pid <= 0)) {
      throw fail('Choose at least one room to announce to', 400);
    }
    const level = volume === null || volume === undefined || volume === '' ? null : Number(volume);
    if (level !== null && (!Number.isFinite(level) || level < 0 || level > 100)) {
      throw fail('Volume must be between 0 and 100', 400);
    }

    // One at a time: a second announcement would snapshot the first one's
    // clip and volume as "what was playing" and restore the room to that.
    if (this.busy) throw fail('Another announcement is still playing', 409);
    this.busy = true;

    let state = null;
    try {
      const client = this.manager.require();
      const targets = await this.#resolveTargets(client, wanted);
      state = {
        id: randomUUID(),
        kind,
        text,
        phase: 'preparing',
        volume: level === null ? null : Math.round(level),
        resume: Boolean(resume),
        startedAt: Date.now(),
        durationMs: null,
        error: null,
        targets,
      };
      this.#publish(state);

      const clip = await prepare();
      const url = `${this.getBaseUrl()}/api/announce/clips/${clip.name}`;
      if (url.length > MAX_URL_LENGTH) {
        this.clips.remove(clip.name);
        throw fail('The address speakers would fetch the announcement from is too long for HEOS (255 characters)', 500);
      }
      state.durationMs = clip.durationMs;
      this.#publish(state);

      this.abort = new AbortController();
      this.finished = this.#run(client, state, clip, url, this.abort.signal)
        .catch((err) => {
          state.phase = 'failed';
          state.error = err.message;
        })
        .finally(() => {
          this.busy = false;
          this.abort = null;
          this.clips.remove(clip.name, this.timings.clipLingerMs);
          this.#publish(state);
        });
      return this.current;
    } catch (err) {
      this.busy = false;
      if (state) {
        state.phase = 'failed';
        state.error = err.message;
        this.#publish(state);
      }
      throw err;
    }
  }

  /**
   * Map the requested rooms onto the players that take commands.
   *
   * A grouped room cannot play something different from its group, so picking
   * any member announces to the whole group through its leader.
   */
  async #resolveTargets(client, pids) {
    const [players, groups] = await Promise.all([client.getPlayers(), client.getGroups()]);
    const byPid = new Map(players.map((player) => [player.pid, player]));
    const targets = new Map();

    for (const pid of pids) {
      if (!byPid.has(pid)) throw fail(`Unknown room: ${pid}`, 400);
      const group = groups.find((entry) => entry.players.some((member) => member.pid === pid));
      const leader = group ? group.leader ?? group.players[0].pid : pid;
      if (targets.has(leader)) continue;
      const members = group ? group.players.map((member) => member.pid) : [pid];
      targets.set(leader, {
        pid: leader,
        name: group ? group.name : byPid.get(pid).name,
        members,
        rooms: members.map((member) => byPid.get(member)?.name ?? String(member)),
        status: 'pending',
        error: null,
      });
    }
    return [...targets.values()];
  }

  #publish(state) {
    // Listeners get a copy without the private snapshot data.
    this.current = {
      ...state,
      targets: state.targets.map(({ pid, name, rooms, status, error }) => ({ pid, name, rooms, status, error })),
    };
    this.emit('update', this.current);
  }

  // ------------------------------------------------------------- the run

  async #run(client, state, clip, url, signal) {
    // 1. Snapshot. A room we cannot read is a room we could not restore, so it
    //    is skipped rather than interrupted.
    await Promise.all(
      state.targets.map(async (target) => {
        try {
          target.snapshot = await client.getPlayerState(target.pid);
          target.levels = await Promise.all(
            target.members.map(async (pid) => {
              const member = pid === target.pid ? target.snapshot : await client.getPlayerState(pid);
              return { pid, volume: member.volume, muted: member.muted };
            }),
          );
        } catch (err) {
          // Nothing was changed in this room, so there is nothing to restore.
          target.snapshot = null;
          target.levels = [];
          target.status = 'failed';
          target.error = `Could not read the room's state: ${err.message}`;
        }
      }),
    );
    const live = () => state.targets.filter((target) => target.status !== 'failed');

    // 2. Interrupt.
    if (state.volume !== null) {
      await Promise.all(
        live().flatMap((target) =>
          target.levels.map(async ({ pid, muted }) => {
            if (muted) await client.setMute(pid, false).catch(() => {});
            await client.setVolume(pid, state.volume).catch(() => {});
          }),
        ),
      );
    }

    state.phase = 'playing';
    this.#publish(state);

    // 3. Play and wait, each output independently so one slow or broken
    //    speaker does not hold up the rest.
    await Promise.all(
      live().map(async (target) => {
        // Cancelled before it began: do not start a clip only to stop it.
        if (signal.aborted) {
          target.status = 'cancelled';
          target.outcome = 'skipped';
          return;
        }
        const ended = this.#waitForEnd(client, target.pid, clip, signal);
        try {
          await client.playUrl(target.pid, url);
          target.status = 'playing';
          this.#publish(state);
        } catch (err) {
          ended.stop();
          target.status = 'failed';
          target.error = err.message;
          target.outcome = 'error';
          this.#publish(state);
          return;
        }
        const { outcome, detail } = await ended.promise;
        target.outcome = outcome;
        if (outcome === 'error') {
          target.status = 'failed';
          target.error = detail || 'The speaker could not play the announcement';
        } else {
          target.status = outcome === 'cancelled' ? 'cancelled' : 'done';
        }
        this.#publish(state);
      }),
    );

    // 4. Restore.
    state.phase = 'restoring';
    this.#publish(state);
    await Promise.all(state.targets.filter((target) => target.snapshot).map((target) => this.#restore(client, state, target)));

    if (signal.aborted) state.phase = 'cancelled';
    else if (state.targets.every((target) => target.status === 'failed')) {
      state.phase = 'failed';
      state.error = state.targets[0]?.error ?? 'The announcement could not be played';
    } else state.phase = 'done';
  }

  /**
   * Resolve when `pid` has finished playing the clip.
   *
   * Nothing in the protocol says so directly, so several signals are combined
   * and none is trusted alone:
   *
   * - **Started** is any sign of life after the play command: a `play` state,
   *   a now-playing change, or a progress tick. A player that was already
   *   playing may never report `play` again, so that event cannot be required.
   * - **Ended** is a stop/pause report — but only once started, and only if
   *   the player still says it is not playing a moment later. Switching source
   *   can emit a transient stop right before the new stream begins, and
   *   believing that one would cut the announcement off after a few hundred
   *   milliseconds.
   * - **A timer** backs both: the clip's own length plus a grace period, so a
   *   device that never reports the end still gets its room back.
   */
  #waitForEnd(client, pid, clip, signal) {
    let settle;
    const promise = new Promise((resolve) => {
      settle = resolve;
    });
    let started = false;
    let done = false;
    let startTimer = null;
    let endTimer = null;
    let confirmTimer = null;

    const finish = (outcome, detail) => {
      if (done) return;
      done = true;
      clearTimeout(endTimer);
      clearTimeout(confirmTimer);
      clearTimeout(startTimer);
      this.manager.off('heos-event', onEvent);
      signal.removeEventListener('abort', onAbort);
      settle({ outcome, detail });
    };

    const markStarted = () => {
      if (started) return;
      started = true;
      clearTimeout(startTimer);
      endTimer = setTimeout(() => finish('timeout'), (clip.durationMs ?? this.timings.unknownLengthLimitMs) + this.timings.endGraceMs);
    };

    const confirmStopped = () => {
      clearTimeout(confirmTimer);
      confirmTimer = setTimeout(async () => {
        try {
          if ((await client.getPlayState(pid)) !== 'play') finish('ended');
        } catch {
          finish('ended');
        }
      }, this.timings.stopConfirmMs);
    };

    const onEvent = (event) => {
      if (done || Number(event.pid) !== pid) return;
      switch (event.type) {
        case 'player_state_changed':
          if (event.state === 'play') {
            markStarted();
            clearTimeout(confirmTimer);
          } else if (started) {
            confirmStopped();
          }
          break;
        case 'player_now_playing_progress':
          markStarted();
          break;
        case 'player_now_playing_changed':
          if (!started) {
            markStarted();
            break;
          }
          // Something else began after our clip did. If it is a track from the
          // queue, someone took the room over on purpose: leave them to it.
          client
            .getNowPlaying(pid)
            .then((now) => {
              if (now.type === 'song' && now.qid) finish('replaced');
            })
            .catch(() => {});
          break;
        case 'player_playback_error':
          finish('error', typeof event.error === 'string' ? event.error : null);
          break;
        default:
          break;
      }
    };

    const onAbort = () => finish('cancelled');
    startTimer = setTimeout(markStarted, this.timings.startTimeoutMs);

    this.manager.on('heos-event', onEvent);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });

    return { promise, stop: () => finish('error') };
  }

  /** Put one output back: levels first so resumed music is never too loud. */
  async #restore(client, state, target) {
    const before = target.snapshot;
    const quiet = (action) => action.catch(() => {});

    if (target.outcome === 'cancelled') await quiet(client.setPlayState(target.pid, 'stop'));

    if (state.volume !== null) {
      for (const { pid, volume, muted } of target.levels) {
        await quiet(client.setVolume(pid, volume));
        if (muted) await quiet(client.setMute(pid, true));
      }
    }

    // Leave playback alone if a listener started a queue track during the
    // announcement (theirs now), or if this room was never interrupted at all.
    if (!state.resume || target.outcome === 'replaced' || target.outcome === 'skipped') return;

    const now = before.nowPlaying ?? {};
    const mid = now.mid ?? '';
    const replay = async () => {
      if (now.type === 'song' && now.qid) return client.playQueueItem(target.pid, now.qid);
      if (mid.startsWith('inputs/')) return client.playInput({ pid: target.pid, input: mid });
      if (/^https?:\/\//i.test(mid)) return client.playUrl(target.pid, mid);
      if (now.sid && mid) {
        return client.addToQueue({ pid: target.pid, sid: now.sid, mid, name: now.station ?? now.song, isStation: true });
      }
      return null;
    };

    if (before.state === 'play') {
      await quiet(replay());
    } else if (now.type === 'song' && now.qid) {
      // The room was paused or stopped on a queue track. Re-select it so the
      // room shows that track again rather than the announcement, and so that
      // pressing play resumes the music. HEOS cannot cue a track without
      // playing it, so this happens under mute.
      const leader = target.levels.find((entry) => entry.pid === target.pid);
      await quiet(client.setMute(target.pid, true));
      await quiet(client.playQueueItem(target.pid, now.qid));
      await quiet(client.setPlayState(target.pid, before.state === 'pause' ? 'pause' : 'stop'));
      if (!leader?.muted) await quiet(client.setMute(target.pid, false));
    }
  }
}

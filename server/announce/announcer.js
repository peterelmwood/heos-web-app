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
 * `#waitForEnd` for how "accepted the stream", "is playing" and "has finished"
 * are told apart.
 */

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import { checkVoice } from '../../public/js/checks.js';
import { URL_STREAM_TITLE } from '../heos/protocol.js';
import { normaliseText } from './tts.js';
import { padWav, sniffAudio } from './wav.js';

/** HEOS firmware rejects stream URLs longer than this. */
const MAX_URL_LENGTH = 255;

const DEFAULT_TIMINGS = {
  /** How long after a clip's stated length we stop waiting for the player to say so. */
  endGraceMs: 4000,
  /**
   * How near its stated length a clip must have played for whatever the player
   * does next to count as the clip running out. Players report the end a
   * little early or late; either way it falls inside the trailing silence.
   */
  endSlackMs: 500,
  /**
   * How long to wait for evidence that the clip is playing before asking the
   * player outright. Generous on purpose: giving up early cuts off a speaker
   * that is merely slow to buffer, while waiting only delays a failed one.
   */
  startTimeoutMs: 15_000,
  /** Ceiling for clips that do not state their own length (MP3, M4A, FLAC). */
  unknownLengthLimitMs: 10 * 60_000,
  /** A "stopped" report is only believed if the player still says so this much later. */
  stopConfirmMs: 700,
  /** Keep a clip around briefly after use in case a speaker is still reading it. */
  clipLingerMs: 60_000,
  /**
   * Silence put before a WAV clip's audio. Some receivers (a Denon AVR-S970H,
   * for one) take a moment to become audible when a stream starts, more so
   * coming out of mute, and the first words would fall into that gap.
   */
  leadMs: 750,
  /**
   * Silence put after a WAV clip's audio. The same receivers still hold the
   * last of a stream when they report it stopped, and either lose it to the
   * restore or play it at the start of the next stream.
   */
  tailMs: 1000,
};

const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });

/**
 * Whether a now-playing report is a queue track that a listener chose, as
 * opposed to a stream played from a URL — which is what our own clip is.
 *
 * The type and queue id alone do not tell them apart. A Denon AVR-S970H
 * reports a URL stream as a `song` with a queue id, and sends "now playing
 * changed" a second time when the stream starts; taking that for a listener's
 * track ended every announcement on it within half a second. Only the title
 * differs.
 *
 * @param {{type: string|null, qid: number|null, song: string|null}} now
 */
const isListenersQueueTrack = (now) => now.type === 'song' && Boolean(now.qid) && !isUrlStream(now);

/** Whether a now-playing report is a stream played from a URL, going by its title. */
const isUrlStream = (now) => now.song === URL_STREAM_TITLE;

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
   * @param {((line: string) => void) | null} [deps.log] where to write a timeline of each
   *   announcement, for diagnosing real speakers; none by default
   */
  constructor({ manager, clips, tts, getBaseUrl, isSimulated = () => false, limits = {}, timings = {}, log = null }) {
    super();
    this.manager = manager;
    this.clips = clips;
    this.tts = tts;
    this.getBaseUrl = getBaseUrl;
    this.isSimulated = isSimulated;
    this.limits = { maxTextLength: 500, maxAudioBytes: 10 * 1024 * 1024, ...limits };
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
    this.log = typeof log === 'function' ? log : null;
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
        ? {
            available: true,
            engine: engine.id,
            label: engine.label,
            placeholder: engine.placeholder,
            // Empty when there is no choice to offer.
            voices: await this.tts.voices(),
            // Null when the engine decides for itself.
            defaultVoice: this.tts.voice,
          }
        : { available: false },
      maxTextLength: this.limits.maxTextLength,
      maxAudioBytes: this.limits.maxAudioBytes,
      audioFormats: ['wav', 'mp3', 'm4a', 'flac'],
    };
  }

  /**
   * Speak `text` on the given outputs, in one of the voices `capabilities()`
   * lists or the default one. Resolves once playback has been started.
   */
  async announceText({ text, voice, pids, volume, resume }) {
    const clean = normaliseText(text, this.limits.maxTextLength);
    const allowPlaceholder = this.isSimulated();
    if (!(await this.tts.engine({ allowPlaceholder }))) {
      throw fail('No speech engine is available on this server. Record a message or send an audio file instead.', 503);
    }
    // The voices are only looked up when one was chosen: the default voice must
    // work, and work at once, on a server that cannot list them.
    const refusal = checkVoice(voice, voice ? await this.tts.voices() : []);
    if (refusal) throw fail(refusal, 400);
    const chosen = voice?.trim() || null;
    return this.#announce({
      kind: 'speech',
      text: clean,
      pids,
      volume,
      resume,
      prepare: async (state) => {
        this.#trace(state, null, 'voice', { id: chosen ?? this.tts.voice ?? 'default' });
        const audio = await this.tts.synthesize(clean, { allowPlaceholder, voice: chosen });
        return this.#prepareClip(state, audio, sniffAudio(audio));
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
      // The size limit above applies to what was sent, not to the padded clip.
      prepare: (state) => this.#prepareClip(state, buffer, format),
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

  /**
   * Store a clip for the speakers to fetch, with silence around a WAV's audio
   * (see `leadMs` and `tailMs`). The stored clip's length then includes the
   * silence, so every timer that goes by it allows for it.
   */
  async #prepareClip(state, buffer, format) {
    const { leadMs, tailMs } = this.timings;
    const audio = format.kind === 'wav' ? padWav(buffer, { leadMs, tailMs }) : buffer;
    const clip = await this.clips.add(audio, format);
    this.#trace(state, null, 'clip', {
      kind: state.kind,
      format: format.kind,
      durationMs: clip.durationMs ?? 'unknown',
      padded: audio === buffer ? 'no' : 'yes',
      leadMs,
      tailMs,
    });
    return clip;
  }

  /**
   * Write one line of an announcement's timeline, when diagnostics are on.
   *
   * Never pass the announcement's text or label: what people announce is
   * nobody else's business, and these lines end up in the system journal.
   *
   * @param {{id: string, startedAt: number}} state
   * @param {number|null} pid the room, or null for the announcement as a whole
   * @param {string} event
   * @param {Record<string, string|number>} [fields]
   */
  #trace(state, pid, event, fields = {}) {
    if (!this.log) return;
    const parts = [`[announce] ${state.id.slice(0, 8)} +${Date.now() - state.startedAt}ms ${pid ?? '-'} ${event}`];
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined || value === null) continue;
      const text = String(value);
      parts.push(`${key}=${/[\s"]/.test(text) ? JSON.stringify(text) : text}`);
    }
    try {
      this.log(parts.join(' '));
    } catch {
      /* diagnostics must never break an announcement */
    }
  }

  async #announce({ kind, text, pids, volume, resume = true, prepare }) {
    const wanted = [...new Set((Array.isArray(pids) ? pids : []).map(Number))];
    // HEOS pids are signed 32-bit integers and are often negative.
    if (!wanted.length || wanted.some((pid) => !Number.isInteger(pid) || pid === 0)) {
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

      const clip = await prepare(state);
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
          this.#trace(state, null, 'phase', { phase: state.phase });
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
    // Listeners get a copy without the private snapshot data. `outcome` says how
    // the wait for the clip ended (null until then): a room is "done" once it
    // has been put back, whether or not the clip was seen to play through.
    this.current = {
      ...state,
      targets: state.targets.map(({ pid, name, rooms, status, error, outcome = null }) => ({
        pid,
        name,
        rooms,
        status,
        error,
        outcome,
      })),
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
          // Captured now: our own clip is about to replace what the room is on.
          target.inputSource = client.inputSourceFor(target.pid, target.snapshot.nowPlaying?.mid);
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
    this.#trace(state, null, 'phase', { phase: state.phase });
    this.#publish(state);

    // 3. Play and wait, each output independently so one slow or broken
    //    speaker does not hold up the rest.
    await Promise.all(
      live().map(async (target) => {
        // Cancelled before it began: do not start a clip only to stop it.
        if (signal.aborted) {
          target.status = 'cancelled';
          target.outcome = 'skipped';
          this.#trace(state, target.pid, 'outcome', { outcome: target.outcome });
          return;
        }
        const trace = (event, fields) => this.#trace(state, target.pid, event, fields);
        const ended = this.#waitForEnd(client, target.pid, clip, signal, trace);
        try {
          trace('play', { url: clip.name });
          await client.playUrl(target.pid, url);
          target.status = 'playing';
          this.#publish(state);
        } catch (err) {
          ended.stop();
          target.status = 'failed';
          target.error = err.message;
          target.outcome = 'error';
          trace('outcome', { outcome: target.outcome });
          this.#publish(state);
          return;
        }
        const { outcome, detail } = await ended.promise;
        target.outcome = outcome;
        trace('outcome', { outcome });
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
    this.#trace(state, null, 'phase', { phase: state.phase });
    this.#publish(state);
    const traceRestore = (pid, action, fields) => this.#trace(state, pid, 'restore', { action, ...fields });
    await Promise.all(
      state.targets
        .filter((target) => target.snapshot)
        .map((target) => this.#restore(client, state, target, traceRestore)),
    );

    if (signal.aborted) state.phase = 'cancelled';
    else if (state.targets.every((target) => target.status === 'failed')) {
      state.phase = 'failed';
      state.error = state.targets[0]?.error ?? 'The announcement could not be played';
    } else state.phase = 'done';
  }

  /**
   * Resolve when `pid` has finished playing the clip.
   *
   * Nothing in the protocol says so directly, and the order of events around a
   * source change is not documented, so two different things are tracked and
   * kept apart:
   *
   * - **Switched**: the player reported a new now-playing after our command.
   *   That proves it accepted the stream — not that anything is audible yet. A
   *   speaker typically announces the switch, reports a stop as it drops the
   *   old source, and only then spends a while fetching and buffering.
   * - **Playing**: actual evidence of sound — a `play` state, or a progress
   *   tick after the switch (ticks before it belong to the old track).
   *
   * A stop only means "the clip ended" once the clip is known to have been
   * playing. Before that it is the old source going away, however long the
   * buffering takes; treating it as the end would restore the room before the
   * announcement had made a sound. Even then a stop is re-checked a moment
   * later, in case it is a blip.
   *
   * Timers back every stage, so a silent speaker still gets its room back: if
   * there is no evidence of playback after a while we ask the player outright,
   * and once playing, the clip's own length plus a grace period is the limit.
   *
   * Not every player stops when a clip runs out. A Denon AVR-S970H puts a URL
   * stream in its queue and carries on to the entry after it: it starts that
   * entry, or reports a playback error if it cannot. So once the clip has
   * played for about its own length (`ranOut`), a new now-playing or a
   * playback error is the clip ending — not a listener taking over, and not a
   * failed announcement.
   */
  #waitForEnd(client, pid, clip, signal, trace = () => {}) {
    let settle;
    const promise = new Promise((resolve) => {
      settle = resolve;
    });
    let switched = false;
    let playing = false;
    let playingSince = null;
    let progressTraced = false;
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

    const markPlaying = () => {
      if (playing) return;
      playing = true;
      playingSince = Date.now();
      clearTimeout(startTimer);
      endTimer = setTimeout(
        () => finish('timeout'),
        (clip.durationMs ?? this.timings.unknownLengthLimitMs) + this.timings.endGraceMs,
      );
    };

    /** Has the clip played for about as long as it lasts? Never true for a clip of unknown length. */
    const ranOut = () =>
      playing && clip.durationMs != null && Date.now() - playingSince >= clip.durationMs - this.timings.endSlackMs;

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
          trace('state', { state: event.state });
          if (event.state === 'play') {
            markPlaying();
            clearTimeout(confirmTimer);
          } else if (playing) {
            confirmStopped();
          }
          // A stop with no evidence of playback is the old source being
          // dropped while the clip is still being fetched: not an ending.
          break;
        case 'player_now_playing_progress':
          if (switched) {
            // Only the first: a tick a second would bury everything else.
            if (!progressTraced) trace('progress', { cur: event.cur_pos, duration: event.duration });
            progressTraced = true;
            markPlaying();
          }
          break;
        case 'player_now_playing_changed':
          trace('now_playing');
          if (!switched) {
            switched = true;
            break;
          }
          if (ranOut()) {
            finish('ended');
            break;
          }
          // Now-playing changed again after our clip was accepted. If a track
          // from the queue is what is playing, someone took the room over on
          // purpose: leave them to it. Our own clip can cause this event too
          // (see `isListenersQueueTrack`), and that is not a takeover.
          client
            .getNowPlaying(pid)
            .then((now) => {
              if (isListenersQueueTrack(now)) finish('replaced');
            })
            .catch(() => {});
          break;
        case 'player_playback_error':
          trace('playback_error', { error: typeof event.error === 'string' ? event.error : undefined });
          if (ranOut()) finish('ended');
          else finish('error', typeof event.error === 'string' ? event.error : null);
          break;
        default:
          break;
      }
    };

    const onAbort = () => finish('cancelled');

    // No sign of playback for a long time. Rather than guess, ask: a player
    // that says it is playing gets the full clip length from here; one that
    // does not either never started or came and went without telling us.
    startTimer = setTimeout(async () => {
      let state = null;
      try {
        state = await client.getPlayState(pid);
      } catch {
        /* treat an unreachable player as not playing */
      }
      if (done) return;
      if (state === 'play') markPlaying();
      else finish('timeout');
    }, this.timings.startTimeoutMs);

    this.manager.on('heos-event', onEvent);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });

    return { promise, stop: () => finish('error') };
  }

  /** Put one output back: levels first so resumed music is never too loud. */
  async #restore(client, state, target, trace = () => {}) {
    const before = target.snapshot;
    const quiet = (action) => action.catch(() => {});

    // If we are the ones ending it — cancelled, or we stopped waiting — the
    // clip may still be sounding. Silence it before anything is put back, or it
    // would carry on at the restored volume after being reported finished.
    // A clip that ran out gets the same: a player that carries on into its
    // queue afterwards would otherwise be left playing something nobody chose.
    if (target.outcome === 'cancelled' || target.outcome === 'timeout' || target.outcome === 'ended') {
      trace(target.pid, 'stop');
      await quiet(client.setPlayState(target.pid, 'stop'));
    }

    if (state.volume !== null) {
      for (const { pid, volume, muted } of target.levels) {
        trace(pid, 'volume', { level: volume });
        await quiet(client.setVolume(pid, volume));
        if (muted) {
          trace(pid, 'mute');
          await quiet(client.setMute(pid, true));
        }
      }
    }

    // Leave playback alone if a listener started a queue track during the
    // announcement (theirs now), or if this room was never interrupted at all.
    if (!state.resume || target.outcome === 'replaced' || target.outcome === 'skipped') return;

    const now = before.nowPlaying ?? {};
    const mid = now.mid ?? '';
    const replay = async () => {
      if (isListenersQueueTrack(now)) return client.playQueueItem(target.pid, now.qid);
      if (mid.startsWith('inputs/')) {
        return client.playInput({ pid: target.pid, input: mid, sourcePid: target.inputSource });
      }
      if (/^https?:\/\//i.test(mid)) return client.playUrl(target.pid, mid);
      // A URL stream reported without its address cannot be started again.
      if (isUrlStream(now)) return null;
      if (now.sid && mid) {
        return client.addToQueue({ pid: target.pid, sid: now.sid, mid, name: now.station ?? now.song, isStation: true });
      }
      return null;
    };

    if (before.state === 'play') {
      trace(target.pid, 'replay');
      await quiet(replay());
    } else if (isListenersQueueTrack(now)) {
      // The room was paused or stopped on a queue track. Re-select it so the
      // room shows that track again rather than the announcement, and so that
      // pressing play resumes the music. HEOS cannot cue a track without
      // playing it, so this happens under mute.
      const leader = target.levels.find((entry) => entry.pid === target.pid);
      trace(target.pid, 'cue');
      await quiet(client.setMute(target.pid, true));
      await quiet(client.playQueueItem(target.pid, now.qid));
      await quiet(client.setPlayState(target.pid, before.state === 'pause' ? 'pause' : 'stop'));
      if (!leader?.muted) await quiet(client.setMute(target.pid, false));
    }
  }
}

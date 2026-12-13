/**
 * The Announce tab — say something to any set of rooms.
 *
 * Three ways to make the message (type it, record it, pick a file), a list of
 * outputs to send it to, and the two things worth deciding per announcement:
 * how loud, and whether the music comes back afterwards.
 *
 * Unlike the other views this one is built once and patched in place. It holds
 * a text field and a recording, and a view that rebuilt itself on every device
 * event would wipe both mid-sentence.
 */

import { api } from '../api.js';
import { fill, formatTime, h } from '../dom.js';
import { icon } from '../icons.js';
import { toast } from '../components/toast.js';
import { Recorder, recordingSupport } from '../recorder.js';
import { groupOf, nowPlayingOf, refreshPlayers, setAnnouncement, state, store } from '../store.js';

const PREFS_KEY = 'heos.announce';
const MAX_RECORDING_SECONDS = 60;
const ACTIVE_PHASES = new Set(['preparing', 'playing', 'restoring']);

const MODES = [
  { id: 'speech', label: 'Speak text', icon: 'text' },
  { id: 'record', label: 'Record', icon: 'mic' },
  { id: 'file', label: 'Audio file', icon: 'upload' },
];

function loadPrefs() {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY)) ?? {};
  } catch {
    return {};
  }
}

/** Rooms as outputs: a group is one output, because it can only play one thing. */
export function announceOutputs() {
  const outputs = [];
  const seen = new Set();
  for (const player of state.players) {
    if (seen.has(player.pid)) continue;
    const group = groupOf(player.pid);
    if (group) {
      for (const member of group.players) seen.add(member.pid);
      const leader = state.players.find((entry) => entry.pid === (group.leader ?? group.players[0].pid)) ?? player;
      outputs.push({ pid: leader.pid, name: group.name, rooms: group.players.length, player: leader });
    } else {
      seen.add(player.pid);
      outputs.push({ pid: player.pid, name: player.name, rooms: 1, player });
    }
  }
  return outputs;
}

export class AnnounceView {
  constructor() {
    const prefs = loadPrefs();
    this.mode = MODES.some((mode) => mode.id === prefs.mode) ? prefs.mode : 'speech';
    /** @type {Set<number>} leader pids of the chosen outputs */
    this.selected = new Set(Array.isArray(prefs.pids) ? prefs.pids.map(Number) : []);
    this.hasChosenRooms = Array.isArray(prefs.pids);
    this.setVolume = prefs.setVolume !== false;
    this.volume = Number.isFinite(prefs.volume) ? prefs.volume : 40;
    this.resume = prefs.resume !== false;
    /** Id of the chosen voice, or '' for the server's default. May name a voice the server no longer has. */
    this.voice = typeof prefs.voice === 'string' ? prefs.voice : '';

    this.capabilities = null;
    this.text = '';
    /** @type {null | {blob: Blob, label: string, seconds?: number, url: string}} */
    this.clip = { record: null, file: null };
    this.recorder = new Recorder();
    this.recordingSeconds = 0;
    this.sending = false;

    this.element = h('section.screen', { id: 'screen-announce', tabindex: '-1' });
    this.header = h('header.header', null, h('div.header__title', null, 'Announce', h('span.header__sub', null, 'Say something to any room')));
    this.modes = h('div.segmented', { role: 'tablist', 'aria-label': 'How to make the announcement' });
    this.composer = h('div.announce__composer');
    this.rooms = h('div.rows', { role: 'group', 'aria-label': 'Rooms to announce to' });
    this.roomsTitle = h('div.section-title');
    this.options = h('div.announce__options');
    this.status = h('div.announce__status', { 'aria-live': 'polite' });
    this.sendButton = h('button.btn.btn--primary.btn--block', { type: 'button', onclick: () => this.send() });

    this.element.append(
      this.header,
      h(
        'div.scroll',
        null,
        h('div.announce', null, this.modes, this.composer),
        this.roomsTitle,
        this.rooms,
        h('div.section-title', null, 'Options'),
        this.options,
      ),
      // Pinned below the scrolling form: the one action this screen exists
      // for, and its progress, stay in view however long the room list is.
      h('footer.announce__send', null, this.status, this.sendButton),
    );

    this.buildSpeechField();
    this.renderModes();
    this.renderComposer();
    this.renderRooms();
    this.renderOptions();
    this.renderStatus();

    store.on('players', () => this.renderRooms());
    store.on('announcement', () => this.renderStatus());
  }

  async activate() {
    if (!state.players.length) await refreshPlayers().catch(() => {});
    try {
      const { capabilities, current } = await api.announceInfo();
      this.capabilities = capabilities;
      if (current) setAnnouncement(current);
    } catch {
      /* the composer explains what is unavailable */
    }
    this.renderComposer();
    this.renderRooms();
  }

  savePrefs() {
    try {
      localStorage.setItem(
        PREFS_KEY,
        JSON.stringify({
          mode: this.mode,
          pids: [...this.selected],
          setVolume: this.setVolume,
          volume: this.volume,
          resume: this.resume,
          voice: this.voice,
        }),
      );
    } catch {
      /* private browsing: the choices just do not persist */
    }
  }

  // ----------------------------------------------------------- the message

  renderModes() {
    refill(
      this.modes,
      MODES.map((mode) =>
        h(
          'button.segmented__item',
          {
            type: 'button',
            role: 'tab',
            dataset: { key: `mode-${mode.id}` },
            'aria-selected': String(this.mode === mode.id),
            class: this.mode === mode.id ? 'segmented__item--on' : '',
            onclick: () => this.setMode(mode.id),
          },
          icon(mode.icon),
          h('span', null, mode.label),
        ),
      ),
    );
  }

  async setMode(mode) {
    if (this.mode === mode) return;
    if (this.recorder.recording) await this.recorder.cancel();
    this.mode = mode;
    this.savePrefs();
    this.renderModes();
    this.renderComposer();
  }

  renderComposer() {
    if (this.mode === 'speech') {
      // Re-rendering must not disturb a text field that is already showing.
      const showing = this.speechUnavailable() ? 'unavailable' : 'field';
      if (this.composer.dataset.showing === showing) this.patchSpeechField();
      else fill(this.composer, this.speechComposer());
      this.composer.dataset.showing = showing;
    } else {
      fill(this.composer, this.mode === 'record' ? this.recordComposer() : this.fileComposer());
      this.composer.dataset.showing = this.mode;
    }
    this.renderSend();
  }

  /**
   * The text field and its footer, created exactly once.
   *
   * A text field that is being typed into must never be replaced: swapping the
   * node drops focus and the caret, and keystrokes that arrive afterwards land
   * nowhere. Everything that can change around it (the engine's name, the
   * length limit, the voices) is patched onto these same nodes instead.
   */
  buildSpeechField() {
    this.counter = h('span.announce__count');
    this.speechNote = h('span');
    this.textInput = h('textarea.announce__text', {
      rows: '3',
      placeholder: 'Dinner is ready…',
      'aria-label': 'Announcement text',
    });
    this.textInput.addEventListener('input', () => {
      this.text = this.textInput.value;
      this.patchSpeechField();
      this.renderSend();
    });
    this.textInput.addEventListener('keydown', (event) => {
      // Plain Enter is a new line, never "send": an announcement is heard by
      // the whole house and cannot be taken back, so it takes a deliberate act.
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
        event.preventDefault();
        void this.send();
      }
    });
    this.voiceMenu = h('select', {
      id: 'announce-voice',
      onchange: () => {
        this.voice = this.voiceMenu.value;
        this.savePrefs();
      },
    });
    this.voiceField = h('div.announce__voice', { hidden: true }, h('label', { for: 'announce-voice' }, 'Voice'), this.voiceMenu);
    this.speechField = [this.textInput, h('div.announce__meta', null, this.speechNote, this.counter), this.voiceField];
    this.patchSpeechField();
  }

  patchSpeechField() {
    const speech = this.capabilities?.speech;
    const max = this.capabilities?.maxTextLength ?? 500;
    this.textInput.setAttribute('maxlength', String(max));
    this.counter.textContent = `${this.text.length} / ${max}`;
    this.speechNote.textContent = speech?.placeholder
      ? 'Simulator: a chime stands in for the voice.'
      : speech?.label
        ? `Spoken by ${speech.label}.`
        : '';
    this.patchVoiceMenu();
  }

  /** Offer the server's voices. The options are replaced only when they change, so an open menu stays open. */
  patchVoiceMenu() {
    const voices = this.capabilities?.speech?.voices ?? [];
    const preset = this.capabilities?.speech?.defaultVoice;
    const presetLabel = voices.find((voice) => voice.id === preset)?.label ?? preset;
    const options = [
      { id: '', label: presetLabel ? `Default (${presetLabel})` : 'Default' },
      ...voices.filter((voice) => voice.id !== preset),
    ];
    const offered = JSON.stringify(options);
    if (this.voiceMenu.dataset.offered !== offered) {
      this.voiceMenu.dataset.offered = offered;
      fill(this.voiceMenu, options.map(({ id, label }) => h('option', { value: id }, label)));
      this.voiceMenu.value = this.offeredVoice() ?? '';
    }
    this.voiceField.hidden = !voices.length;
  }

  /**
   * The chosen voice if the server offers it, or null for its default. The
   * choice itself is kept, as a server that is restarting or cannot list its
   * voices right now looks the same as one that has lost them.
   */
  offeredVoice() {
    const voices = this.capabilities?.speech?.voices ?? [];
    return voices.some((voice) => voice.id === this.voice && voice.id !== this.capabilities.speech.defaultVoice)
      ? this.voice
      : null;
  }

  speechUnavailable() {
    return Boolean(this.capabilities?.speech && !this.capabilities.speech.available);
  }

  speechComposer() {
    if (this.speechUnavailable()) {
      return note(
        'No speech engine on the server',
        'Typed announcements need a voice on the machine running this app: macOS and Windows have one built in, Linux needs espeak-ng. You can still record a message or send an audio file.',
      );
    }
    this.patchSpeechField();
    return this.speechField;
  }

  recordComposer() {
    const support = recordingSupport();
    if (!support.ok) {
      return support.reason === 'insecure'
        ? note(
            'Recording needs a secure page',
            'Browsers only allow the microphone over https or on localhost. Open this app on the computer running it, or use typed text or an audio file from here.',
          )
        : note('Recording is not supported in this browser', 'Use typed text or an audio file instead.');
    }

    const clip = this.clip.record;
    if (this.recorder.recording) {
      this.recordTime = h('span.announce__timer', null, formatTime(0));
      this.recordLevel = h('span.announce__level', null, h('i'));
      return h(
        'div.announce__record',
        null,
        h(
          'button.recbtn.recbtn--live',
          { type: 'button', 'aria-label': 'Stop recording', onclick: () => this.stopRecording() },
          icon('stop'),
        ),
        h('div', null, h('div.announce__hint', null, 'Recording… tap to stop'), this.recordTime),
        this.recordLevel,
      );
    }

    return h(
      'div.announce__record',
      null,
      h(
        'button.recbtn',
        {
          type: 'button',
          'aria-label': clip ? 'Record again' : 'Start recording',
          onclick: () => this.startRecording(),
        },
        icon('mic'),
      ),
      clip
        ? h(
            'div.announce__clip',
            null,
            h('div.announce__hint', null, `Recorded ${formatTime(clip.seconds * 1000)} · tap the mic to redo`),
            preview(clip.url),
          )
        : h('div.announce__hint', null, `Tap to record up to ${MAX_RECORDING_SECONDS} seconds`),
    );
  }

  async startRecording() {
    try {
      await this.recorder.start({
        maxSeconds: MAX_RECORDING_SECONDS,
        onProgress: (seconds, level) => {
          this.recordingSeconds = seconds;
          if (this.recordTime) this.recordTime.textContent = formatTime(seconds * 1000);
          if (this.recordLevel) this.recordLevel.firstChild.style.width = `${Math.min(100, Math.round(level * 140))}%`;
        },
        onLimit: () => void this.stopRecording(),
      });
    } catch (err) {
      toast(
        err.name === 'NotAllowedError' ? 'Microphone access was not allowed' : `Could not start recording: ${err.message}`,
        { error: true },
      );
    }
    this.renderComposer();
  }

  async stopRecording() {
    const result = await this.recorder.stop();
    if (result && result.seconds >= 0.3) this.setClip('record', result.blob, 'Voice message', result.seconds);
    else if (result) toast('That recording was too short', { error: true });
    this.recordTime = null;
    this.recordLevel = null;
    this.renderComposer();
  }

  fileComposer() {
    const clip = this.clip.file;
    const formats = (this.capabilities?.audioFormats ?? ['wav', 'mp3', 'm4a', 'flac']).map((ext) => ext.toUpperCase());
    const input = h('input', {
      type: 'file',
      accept: 'audio/*,.wav,.mp3,.m4a,.flac',
      hidden: true,
      'aria-label': 'Audio file to announce',
    });
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) return;
      const limit = this.capabilities?.maxAudioBytes ?? 10 * 1024 * 1024;
      if (file.size > limit) {
        toast(`That file is larger than ${Math.round(limit / 1024 / 1024)} MB`, { error: true });
        return;
      }
      this.setClip('file', file, file.name);
      this.renderComposer();
    });

    return h(
      'div.announce__record',
      null,
      input,
      h('button.recbtn', { type: 'button', 'aria-label': 'Choose an audio file', onclick: () => input.click() }, icon('upload')),
      clip
        ? h('div.announce__clip', null, h('div.announce__hint', null, clip.label), preview(clip.url))
        : h('div.announce__hint', null, `Choose a chime or a message · ${formats.join(', ')}`),
    );
  }

  setClip(kind, blob, label, seconds) {
    if (this.clip[kind]) URL.revokeObjectURL(this.clip[kind].url);
    this.clip[kind] = { blob, label, seconds, url: URL.createObjectURL(blob) };
  }

  // --------------------------------------------------------------- outputs

  renderRooms() {
    const outputs = announceOutputs();
    const known = new Set(outputs.map((output) => output.pid));
    // Forget rooms that have gone away or been absorbed into a group — but only
    // once the rooms are known. Before they load, every saved room looks gone.
    if (outputs.length) {
      for (const pid of [...this.selected]) if (!known.has(pid)) this.selected.delete(pid);
    }
    // First visit: start with the room music is already being sent to.
    if (!this.hasChosenRooms && !this.selected.size && outputs.length) {
      const preferred = outputs.find((output) => output.pid === state.targetPid || groupOf(state.targetPid)?.leader === output.pid);
      this.selected.add((preferred ?? outputs[0]).pid);
    }

    const all = outputs.length > 0 && outputs.every((output) => this.selected.has(output.pid));
    refill(
      this.roomsTitle,
      h('span', null, 'Rooms'),
      outputs.length > 1
        ? h(
            'button.announce__all',
            {
              type: 'button',
              dataset: { key: 'all' },
              'aria-pressed': String(all),
              onclick: () => {
                this.hasChosenRooms = true;
                if (all) this.selected.clear();
                else for (const output of outputs) this.selected.add(output.pid);
                this.savePrefs();
                this.renderRooms();
              },
            },
            all ? 'Clear all' : 'Select all',
          )
        : null,
    );

    refill(
      this.rooms,
      outputs.length
        ? outputs.map((output) => this.roomRow(output))
        : h('div.empty', null, h('div.empty__title', null, 'No rooms yet'), 'Waiting for HEOS players to appear.'),
    );
    this.renderSend();
  }

  roomRow(output) {
    const on = this.selected.has(output.pid);
    const now = nowPlayingOf(output.player);
    const playing = output.player.state === 'play' && (now.song || now.station);
    const detail = [
      output.rooms > 1 ? `${output.rooms} rooms grouped` : null,
      playing ? `Playing ${now.song || now.station}` : 'Idle',
    ]
      .filter(Boolean)
      .join(' · ');

    return h(
      'button.row.announce__room',
      {
        type: 'button',
        role: 'checkbox',
        dataset: { key: `room-${output.pid}` },
        'aria-checked': String(on),
        class: on ? 'announce__room--on' : '',
        onclick: () => {
          this.hasChosenRooms = true;
          if (on) this.selected.delete(output.pid);
          else this.selected.add(output.pid);
          this.savePrefs();
          this.renderRooms();
        },
      },
      h('span.check', { class: on ? 'check--on' : '' }, on ? icon('check') : null),
      h('div.row__body', null, h('div.row__title', null, output.name), h('div.row__sub', null, detail)),
    );
  }

  // --------------------------------------------------------------- options

  renderOptions() {
    const readout = h('span.announce__value', null, String(this.volume));
    const slider = h('input', {
      type: 'range',
      min: '0',
      max: '100',
      value: String(this.volume),
      disabled: !this.setVolume,
      'aria-label': 'Announcement volume',
    });
    slider.addEventListener('input', () => {
      this.volume = Number(slider.value);
      readout.textContent = String(this.volume);
      this.savePrefs();
    });

    refill(
      this.options,
      toggleRow({
        key: 'set-volume',
        label: 'Set the volume',
        detail: this.setVolume
          ? 'Rooms play the announcement at this level, then go back to their own.'
          : 'Rooms play the announcement at whatever volume they are on.',
        on: this.setVolume,
        onChange: (on) => {
          this.setVolume = on;
          this.savePrefs();
          this.renderOptions();
        },
      }),
      h('div.volume.announce__volume', { class: this.setVolume ? '' : 'announce__volume--off' }, icon('volume'), slider, readout),
      toggleRow({
        key: 'resume',
        label: 'Resume music afterwards',
        detail: 'Whatever was playing starts again. HEOS cannot seek, so a track restarts from its beginning.',
        on: this.resume,
        onChange: (on) => {
          this.resume = on;
          this.savePrefs();
          this.renderOptions();
        },
      }),
    );
  }

  // ------------------------------------------------------------------ send

  /** What stands between the user and sending, or null when ready. */
  blocker() {
    if (!this.selected.size) return 'Choose a room';
    if (this.mode === 'speech') {
      if (this.capabilities?.speech && !this.capabilities.speech.available) return 'No speech engine';
      if (!this.text.trim()) return 'Type a message';
    } else if (this.recorder.recording) return 'Stop recording first';
    else if (!this.clip[this.mode]) return this.mode === 'record' ? 'Record a message' : 'Choose a file';
    return null;
  }

  renderSend() {
    const active = ACTIVE_PHASES.has(state.announcement?.phase);
    const blocker = this.blocker();
    const count = this.selected.size;
    this.sendButton.disabled = Boolean(blocker) || active || this.sending;
    fill(
      this.sendButton,
      icon('megaphone'),
      blocker && !active ? blocker : `Announce to ${count === 1 ? '1 room' : `${count} rooms`}`,
    );
  }

  async send() {
    if (this.blocker() || this.sending || ACTIVE_PHASES.has(state.announcement?.phase)) return;
    const options = {
      pids: [...this.selected],
      volume: this.setVolume ? this.volume : null,
      resume: this.resume,
    };
    this.sending = true;
    this.renderSend();
    try {
      const clip = this.clip[this.mode];
      const { announcement } =
        this.mode === 'speech'
          ? await api.announceText({ text: this.text, voice: this.offeredVoice(), ...options })
          : await api.announceAudio(clip.blob, { ...options, label: clip.label });
      setAnnouncement(announcement);
    } catch (err) {
      toast(err.message || 'The announcement could not be sent', { error: true });
    }
    this.sending = false;
    this.renderSend();
  }

  renderStatus() {
    clearTimeout(this.statusTimer);
    const announcement = state.announcement;
    this.renderSend();
    if (!announcement || this.dismissed === announcement.id) {
      fill(this.status);
      return;
    }

    const active = ACTIVE_PHASES.has(announcement.phase);
    const failed = announcement.targets.filter((target) => target.status === 'failed');
    const partial = announcement.phase === 'done' && failed.length > 0;
    const headline = partial
      ? 'Announced, but not everywhere'
      : {
          preparing: 'Preparing the announcement…',
          playing: 'Announcing…',
          restoring: 'Putting the rooms back…',
          done: 'Announced',
          cancelled: 'Announcement stopped',
          failed: 'The announcement failed',
        }[announcement.phase];
    const dismiss = () => {
      this.dismissed = announcement.id;
      this.renderStatus();
    };

    // One line while things go well; the footer this lives in is pinned, so
    // every row it grows is a row taken from the form. Rooms are only spelled
    // out when one of them failed and the user needs to know which and why.
    fill(
      this.status,
      h(
        'div.statuscard',
        { class: `statuscard--${partial ? 'failed' : announcement.phase}`, dataset: { phase: announcement.phase } },
        h(
          'div.statuscard__head',
          null,
          active ? h('div.spinner.spinner--small') : icon(announcement.phase === 'done' && !partial ? 'check' : 'info'),
          h(
            'div',
            { style: { minWidth: 0, flex: '1' } },
            h('div.statuscard__title', null, headline),
            h(
              'div.statuscard__text',
              null,
              announcement.phase === 'failed' && !failed.some((target) => target.error) && announcement.error
                ? announcement.error
                : announcement.targets.map((target) => target.name).join(', '),
            ),
          ),
          active
            ? h(
                'button.btn.btn--ghost',
                {
                  type: 'button',
                  onclick: () => api.cancelAnnouncement().catch((err) => toast(err.message, { error: true })),
                },
                'Stop',
              )
            : h('button.iconbtn', { type: 'button', 'aria-label': 'Dismiss', onclick: dismiss }, icon('close')),
        ),
        failed.length
          ? h(
              'ul.statuscard__rooms',
              null,
              failed.map((target) =>
                h('li', null, h('span', null, target.name), h('span.statuscard__state', null, target.error ?? 'Failed')),
              ),
            )
          : null,
      ),
    );

    // Good news does not need to linger; bad news stays until acknowledged.
    if (!active && !failed.length && announcement.phase !== 'failed') {
      this.statusTimer = setTimeout(dismiss, 6000);
    }
  }
}

/**
 * Replace a container's children without losing the user's place.
 *
 * Toggling a room or a switch redraws its list, and a redraw destroys the
 * control that had focus. For a keyboard user that would mean every Space
 * press throws them back to the top of the page, so focus is handed to the
 * new copy of the same control, matched by `data-key`.
 */
function refill(parent, ...children) {
  const active = document.activeElement;
  const key = active && parent.contains(active) ? active.dataset.key : null;
  fill(parent, ...children);
  if (key) parent.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus();
}

function note(title, message) {
  return h('div.announce__note', null, h('div.announce__note-title', null, title), message);
}

function preview(url) {
  return h('audio', { controls: true, src: url, preload: 'metadata', 'aria-label': 'Preview' });
}

function toggleRow({ key, label, detail, on, onChange }) {
  return h(
    'button.row.toggle',
    { type: 'button', role: 'switch', dataset: { key }, 'aria-checked': String(on), onclick: () => onChange(!on) },
    h('div.row__body', null, h('div.row__title', null, label), h('div.row__sub.toggle__detail', null, detail)),
    h('span.switch', { class: on ? 'switch--on' : '' }, h('i')),
  );
}

/** Bootstraps the shell: tab bar, mini player, and the screens. */

import { api } from './api.js';
import { artwork, fill, h } from './dom.js';
import { icon } from './icons.js';
import { transport } from './actions.js';
import { dismissSheet } from './components/sheet.js';
import { attempt } from './components/toast.js';
import { connectEvents } from './events.js';
import { SEARCH_TITLE, saveLevel } from './levels.js';
import { createRouter } from './router.js';
import { openDevicePicker, promptForHost } from './system.js';
import { AnnounceView } from './views/announce.js';
import { MusicView } from './views/music.js';
import { NowPlayingView } from './views/nowplaying.js';
import { RoomsView } from './views/rooms.js';
import {
  loadProfiles,
  nowPlayingOf,
  refreshPlayers,
  refreshQueue,
  refreshSources,
  refreshStatus,
  setTab,
  state,
  store,
  targetPlayer,
  viewerKey,
} from './store.js';

const TABS = [
  { id: 'rooms', label: 'Rooms', icon: 'speaker' },
  { id: 'music', label: 'Music', icon: 'music' },
  { id: 'now', label: 'Now Playing', icon: 'disc' },
  { id: 'announce', label: 'Announce', icon: 'megaphone' },
];

class App {
  constructor(root) {
    this.root = root;
    this.router = createRouter({
      window,
      show: (route, entry) => this.showEntry(route, entry),
      // With a sheet open, Back closes it instead of leaving the screen behind it.
      intercept: () => {
        const sheetWasOpen = dismissSheet();
        if (sheetWasOpen) this.keepFocusVisible();
        return sheetWasOpen;
      },
    });
    // Nothing is loaded for this screen until `start`, but the right tab is on show meanwhile.
    state.tab = this.router.start(viewerKey()).route.tab;
    this.views = {
      rooms: new RoomsView(),
      music: new MusicView({
        opened: (stack) => this.record({ stack, parentIsPrevious: true }),
        up: (stack) => this.goUp(stack),
        resolved: (stack) => {
          this.router.replace(...this.entryFor(stack));
          this.arrived();
        },
      }),
      now: new NowPlayingView(),
      announce: new AnnounceView(),
    };
    this.mini = h('button.mini', { type: 'button', 'aria-label': 'Open now playing', onclick: () => setTab('now') });
    this.miniBar = h('div.mini__bar', { style: { width: '0%' } });
    this.tabbar = h('nav.tabbar', { 'aria-label': 'Sections' });
    this.gate = null;

    fill(root, ...Object.values(this.views).map((view) => view.element), this.mini, this.tabbar);

    store.on('tab', ({ tab, record }) => {
      this.syncTabs();
      if (!record) return; // `showEntry` does the rest
      void this.views[tab].activate();
      this.record();
    });
    store.on('players', () => this.renderMini());
    store.on('target', () => this.renderMini());
    store.on('progress', (detail) => this.updateMiniProgress(detail));
    store.on('status', () => this.renderGate());
    store.on('profile', () => {
      state.queue = { pid: null, items: [], total: 0 };
      void refreshQueue().catch(() => {});
      // After MusicView has reset itself, because it subscribed first.
      this.router.replace({ tab: state.tab }, { viewer: viewerKey(), path: [] });
      this.arrived();
    });

    this.renderTabs();
    this.syncTabs();
  }

  // --------------------------------------------------------------- history

  /** Open the screen the address names. Called once, when players and sources have been requested. */
  start() {
    this.showEntry(this.router.route, this.router.current);
  }

  /** Display the screen of a history entry. Never adds an entry. */
  showEntry(route, { viewer, path }) {
    const now = viewerKey();
    if (viewer !== now) {
      // Someone else's place in the music is not shown, not even its title.
      route = { tab: route.tab };
      path = [];
      this.router.replace(route, { viewer: now, path });
    }
    setTab(route.tab, { record: false });
    if (route.tab === 'music' && (route.sid !== undefined || route.search) && !path.length) void this.views.music.showAddress(route);
    else if (route.tab === 'music') void this.views.music.showPath(path);
    else void this.views[route.tab].activate();
    this.arrived();
  }

  /** Add a history entry for the screen the user just opened. */
  record({ stack = this.views.music.stack, parentIsPrevious = false } = {}) {
    const [route, entry] = this.entryFor(stack);
    this.router.push(route, { ...entry, parentIsPrevious });
    this.arrived();
  }

  /** The address and saved entry for the screen on show. */
  entryFor(stack) {
    const viewer = viewerKey();
    if (state.tab !== 'music') return [{ tab: state.tab }, { viewer, path: [] }];
    const [, ...levels] = stack;
    const { kind, sid, cid, savedId } = levels.at(-1) ?? {};
    const route = kind === 'search' ? { tab: 'music', search: true, saved: savedId } : { tab: 'music', sid, cid };
    // An address that is still being looked up has no levels worth saving yet.
    return [route, { viewer, path: kind === 'address' ? [] : levels.map(saveLevel) }];
  }

  /** The Music header's Back arrow: one level up, wherever the user came from. */
  goUp(stack) {
    if (this.router.current.parentIsPrevious) {
      this.router.back();
      return;
    }
    void this.views.music.show(stack);
    this.record({ stack });
  }

  /** A screen was just displayed. */
  arrived() {
    const level = state.tab === 'music' ? this.views.music.stack[1] : null;
    // Titles end up in the browser's history, which is no place for the name of a saved search.
    const title = level?.kind === 'search' ? SEARCH_TITLE : level?.title;
    document.title = `${title ?? TABS.find(({ id }) => id === state.tab).label} · HEOS`;
    this.keepFocusVisible();
  }

  /** If what had focus is gone or hidden, focus the screen, so that the keyboard carries on from there. */
  keepFocusVisible() {
    const focused = document.activeElement;
    if (!focused || focused === document.body || !focused.getClientRects().length) {
      this.views[state.tab].element.focus({ preventScroll: true });
    }
  }

  // ------------------------------------------------------------------ shell

  renderTabs() {
    fill(
      this.tabbar,
      TABS.map((tab) =>
        h(
          'button.tab',
          {
            type: 'button',
            dataset: { tab: tab.id },
            'aria-current': state.tab === tab.id ? 'page' : null,
            onclick: () => setTab(tab.id),
          },
          icon(tab.icon),
          h('span', null, tab.label),
        ),
      ),
    );
  }

  syncTabs() {
    for (const [id, view] of Object.entries(this.views)) {
      const active = state.tab === id;
      if (!active) view.deactivate?.();
      view.element.hidden = !active;
    }
    for (const button of this.tabbar.children) {
      button.classList.toggle('tab--on', button.dataset.tab === state.tab);
      button.setAttribute('aria-current', button.dataset.tab === state.tab ? 'page' : 'false');
    }
    this.renderMini();
  }

  renderMini() {
    const player = targetPlayer();
    const now = nowPlayingOf(player);
    const title = now.song || now.station;
    const visible = Boolean(player && title) && state.tab !== 'now';
    this.mini.hidden = !visible;
    // Lets screens with a pinned footer sit directly above whatever is there.
    this.root.classList.toggle('app--mini', visible);
    if (!visible) return;

    fill(
      this.mini,
      artwork(now.image, title, 'mini__art', title),
      h(
        'div.mini__body',
        null,
        h('div.mini__title', null, title),
        h('div.mini__sub', null, [now.artist, player.name].filter(Boolean).join(' · ')),
      ),
      h(
        'span',
        { style: { display: 'flex' } },
        h(
          'button.iconbtn',
          {
            type: 'button',
            'aria-label': player.state === 'play' ? 'Pause' : 'Play',
            onclick: (event) => {
              event.stopPropagation();
              void transport(player.pid, player.state === 'play' ? 'pause' : 'play');
            },
          },
          icon(player.state === 'play' ? 'pause' : 'play'),
        ),
        h(
          'button.iconbtn',
          {
            type: 'button',
            'aria-label': 'Next track',
            onclick: (event) => {
              event.stopPropagation();
              void transport(player.pid, 'next');
            },
          },
          icon('next'),
        ),
      ),
      this.miniBar,
    );
    const progress = state.progress.get(player.pid);
    if (progress) this.updateMiniProgress({ pid: player.pid, ...progress });
  }

  updateMiniProgress({ pid, position, duration }) {
    const player = targetPlayer();
    if (!player || player.pid !== Number(pid) || !duration) return;
    this.miniBar.style.width = `${Math.min(100, (position / duration) * 100)}%`;
  }

  /** Full-screen takeover shown while there is nothing to control. */
  renderGate() {
    const { status } = state;
    if (status.connected) {
      this.gate?.remove();
      this.gate = null;
      return;
    }
    if (!this.gate) {
      this.gate = h('div.screen', {
        style: { position: 'absolute', inset: '0', background: 'var(--bg)', zIndex: '10' },
      });
      this.root.append(this.gate);
    }
    fill(
      this.gate,
      h(
        'div.empty',
        { style: { margin: 'auto' } },
        h('div.boot__logo', { style: { marginBottom: '18px' } }, 'HEOS'),
        h('div.empty__title', null, status.mode === 'connecting' ? 'Looking for your HEOS system…' : 'Not connected'),
        status.error ?? 'No HEOS device is currently reachable.',
        h(
          'div',
          { style: { marginTop: '18px', display: 'flex', gap: '8px', justifyContent: 'center', flexWrap: 'wrap' } },
          h(
            'button.btn.btn--primary',
            {
              type: 'button',
              onclick: async () => {
                const result = await attempt(() => api.discover());
                if (result) openDevicePicker(result.devices);
              },
            },
            icon('refresh'),
            'Search again',
          ),
          h(
            'button.btn.btn--ghost',
            { type: 'button', onclick: () => promptForHost() },
            icon('link'),
            'Enter an address',
          ),
        ),
      ),
    );
  }
}

async function boot() {
  const root = document.getElementById('app');
  // First, so the profile header is right before any view requests data. A failed
  // fetch keeps the remembered profile (its header still goes out) and retries.
  await loadProfiles();
  const app = new App(root);

  connectEvents();
  try {
    await refreshStatus();
  } catch {
    /* the gate will show the failure */
  }
  app.renderGate();

  if (state.status.connected) {
    await Promise.allSettled([refreshPlayers(), refreshSources()]);
  }
  app.start();
}

boot();

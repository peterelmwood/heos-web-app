/**
 * The Music tab — the HEOS app's music selection flow.
 *
 * A navigation stack of browse levels: sources → containers → tracks, with
 * per-source search, paging, and the "…" action sheet on every row. "Search
 * songs" opens a level of its own kind, whose content is in `search.js`.
 *
 * Every level has its own history entry. This view reports the levels the user
 * opens through `nav`, and `app.js` calls `showPath` when Back or Forward
 * lands on one.
 */

import { api } from '../api.js';
import { artwork, debounce, fill, h, listNote } from '../dom.js';
import { icon } from '../icons.js';
import { checkStreamUrl } from '../checks.js';
import { chooseRoom, describeType, openItemActions, playItem } from '../actions.js';
import { showFormSheet } from '../components/form-sheet.js';
import { itemRow, markNowPlaying, rememberRow } from '../components/item-row.js';
import { attempt, toast } from '../components/toast.js';
import { findMatch } from '../match.js';
import { createLevelCache, newLevelId, restoreLevel, searchLevel } from '../levels.js';
import { openProfilePicker } from '../profiles.js';
import { currentProfile, isKidProfile, setTab, state, store, targetPlayer } from '../store.js';
import { SearchScreen } from './search.js';

const PAGE_SIZE = 100;
const FAVORITES_SID = 1028;
/** Local Music and AUX Input: they list servers and inputs that have a source id of their own. */
const PARENT_SIDS = [1024, 1027];

export class MusicView {
  /**
   * @param {object} nav records in the browser history what the user does here
   * @param {(stack: object[]) => void} nav.opened a level was opened from its parent
   * @param {(stack: object[]) => void} nav.up go up to the last level of `stack`
   * @param {(stack: object[]) => void} nav.resolved the current address turned out to mean `stack`
   */
  constructor(nav) {
    this.nav = nav;
    this.element = h('section.screen', { id: 'screen-music', tabindex: '-1' });
    this.header = h('header.header');
    this.body = h('div.scroll');
    this.element.append(this.header, this.body);

    /** The source list: always the first level, and never replaced. */
    this.root = { kind: 'sources', title: 'Music', loading: true, scrollTop: 0 };
    /** @type {Array<object>} navigation stack; index 0 is the source list */
    this.stack = [this.root];
    /** Levels opened so far, so that returning to one does not load it again. */
    this.levels = createLevelCache(undefined, (level) => level.screen?.stop());
    /** Whether this tab is on screen. Its scroll position cannot be read while it is hidden. */
    this.active = false;
    this.rowNodes = new Map();
    /** Counts changes to the sources, so that a search level can tell whether its own list is out of date. */
    this.sourcesVersion = 0;

    store.on('sources', () => {
      this.sourcesVersion += 1;
      this.root.loading = false;
      this.root.error = null;
      const level = this.current();
      if (level === this.root) this.render();
      else if (this.active && level.kind === 'search') void this.load(level);
      // The system answers again: open what could not be opened before.
      else if (this.active && level.error && !level.loaded && !level.loading) void this.load(level);
    });
    store.on('players', () => this.applyNowPlaying());
    store.on('target', () => this.renderHeader());
    store.on('profile', () => {
      this.reset();
      void this.loadSources();
    });
    store.on('profiles', () => this.renderHeader());
    // Catalogue checks finished: a kid's list may now show songs that were still being checked.
    const recheck = debounce(() => void this.reloadChecking(), 500);
    store.on('verdicts', recheck);
    store.on('profile', () => recheck.cancel());

    this.render();
  }

  current() {
    return this.stack[this.stack.length - 1];
  }

  async activate() {
    await this.show(this.stack);
  }

  /** Called just before this tab is hidden. */
  deactivate() {
    this.rememberScroll();
    this.active = false;
  }

  async loadSources() {
    const level = this.root;
    level.loading = true;
    level.error = null;
    this.renderIfCurrent(level);
    const epoch = state.profileEpoch;
    try {
      const { sources } = await api.sources();
      if (epoch !== state.profileEpoch) return;
      state.sources = sources;
      store.emit('sources', sources);
    } catch (err) {
      if (epoch !== state.profileEpoch) return;
      level.error = err.message;
    }
    level.loading = false;
    this.renderIfCurrent(level);
  }

  // ------------------------------------------------------------ navigation

  /** Display a chain of levels, without adding a history entry. */
  async show(stack) {
    this.rememberScroll();
    this.active = true;
    this.stack = stack;
    const level = this.current();
    if (level !== this.root) {
      this.levels.touch(level);
      this.levels.trim(new Set(stack.map(({ id }) => id)));
    }
    this.render();
    this.body.scrollTop = level.scrollTop;
    // Another device may have saved or deleted one.
    if (level.kind === 'search') void level.screen.loadSaved();

    if (level === this.root) {
      if (!state.sources.length) await this.loadSources();
    } else if (level.kind === 'search' ? level.sourcesVersion !== this.sourcesVersion : !level.loaded) {
      if (!level.loading) await this.load(level);
    } else {
      await this.reloadChecking();
    }
  }

  /** Display the levels saved with a history entry, reusing the ones still in memory. */
  showPath(path) {
    return this.show([this.root, ...path.map((saved) => this.levels.get(saved.id) ?? restoreLevel(saved))]);
  }

  /** Display the level an address names when nothing else is known about it. */
  async showAddress({ sid, cid, search, saved }) {
    if (search) {
      const shown = this.show([this.root, searchLevel(saved)]);
      this.nav.resolved(this.stack);
      await shown;
      return;
    }
    await this.show([this.root, { kind: 'address', id: newLevelId(), title: 'Music', sid, cid, items: [], loading: false, loaded: false, scrollTop: 0 }]);
  }

  /** Work out which levels lead to an address, then display it as if the user had opened them. */
  async resolve(level) {
    level.loading = true;
    level.error = null;
    this.renderIfCurrent(level);
    const epoch = state.profileEpoch;
    let stack;
    try {
      stack = await this.stackTo(level);
    } catch (err) {
      level.error = err.message;
    }
    level.loading = false;
    if (epoch !== state.profileEpoch || this.current() !== level) return;
    if (level.error) {
      this.render();
      return;
    }
    // While another tab is on screen, the entry there is not this one. It is resolved on return.
    if (!this.active) return;
    const shown = this.show(stack);
    this.nav.resolved(stack);
    await shown;
  }

  /** The levels from the source list down to `sid` and `cid`, or just the source list if there is no such source. */
  async stackTo({ sid, cid }) {
    const sources = state.sources.length ? state.sources : (await api.sources()).sources;
    const known = sources.find((source) => source.sid === sid);
    const levels = known ? [sourceLevel(known)] : await this.findInside(sources, sid);
    if (!levels) return [this.root];
    // Only the source's name is known. The container's own name is not in its address.
    if (cid !== undefined) levels.push(restoreLevel({ id: newLevelId(), sid, cid, title: levels.at(-1).title }));
    return [this.root, ...levels];
  }

  /** Look for a source among the servers and inputs that other sources list. */
  async findInside(sources, sid) {
    let failure = null;
    for (const source of sources.filter((candidate) => PARENT_SIDS.includes(candidate.sid))) {
      const parent = sourceLevel(source);
      try {
        const { items } = await api.browse({ sid: source.sid, start: 0, count: PAGE_SIZE });
        const item = items.find((entry) => entry.container && entry.sid === sid);
        if (item) return [parent, containerLevel(item, parent)];
      } catch (err) {
        failure = err;
      }
    }
    // Not finding it means nothing if one of the lists could not be read.
    if (failure) throw failure;
    return null;
  }

  /** A saved search that was deleted, or that belongs to someone else. Show the search screen in its place. */
  savedSearchMissing(level) {
    // On return, it will be found to be missing again.
    if (!this.active || this.current() !== level) return;
    const above = this.stack.slice(0, -1);
    const stack = above.at(-1).kind === 'search' ? above : [...above, searchLevel()];
    toast('That saved search no longer exists', { error: true });
    void this.show(stack);
    this.nav.resolved(stack);
  }

  async open(level) {
    const shown = this.show([...this.stack, level]);
    this.nav.opened(this.stack);
    await shown;
  }

  /** Forget everything below the source list: someone else is looking now. */
  reset() {
    this.levels.clear();
    this.stack = [this.root];
    this.root.scrollTop = 0;
    this.body.scrollTop = 0;
  }

  rememberScroll() {
    if (this.active) this.current().scrollTop = this.body.scrollTop;
  }

  /** Jump straight to a source, used by the "Browse music" shortcuts. */
  async openSource(source) {
    await this.open(sourceLevel(source));
  }

  async openContainer(item, parent) {
    await this.open(containerLevel(item, parent));
  }

  async load(level, { append = false } = {}) {
    if (level.kind === 'address') {
      await this.resolve(level);
      return;
    }
    if (level.kind === 'search') {
      level.sourcesVersion = this.sourcesVersion;
      await level.screen.loadSources();
      return;
    }
    level.loading = true;
    if (!append) {
      level.items = [];
      level.rawOffset = 0;
      level.hidden = 0;
      level.checking = 0;
      level.loaded = false;
    }
    this.renderIfCurrent(level);
    const epoch = state.profileEpoch;
    try {
      // Kid pages hide rows, so paging follows what the server read, not what it returned.
      const start = append ? level.rawOffset : 0;
      const result = await api.browse({ sid: level.sid, cid: level.cid, start, count: PAGE_SIZE });
      if (epoch !== state.profileEpoch) return;
      level.items = append ? [...level.items, ...result.items] : result.items;
      level.rawOffset = start + (result.rawReturned ?? result.items.length);
      level.hidden = (append ? level.hidden : 0) + (result.hidden ?? 0);
      level.checking = (append ? level.checking : 0) + (result.checking ?? 0);
      level.total = result.total ?? level.rawOffset;
      level.options = result.options ?? [];
      level.error = null;
      level.loaded = true;
      if (level.searchable && level.criteria === undefined) void this.loadCriteria(level);
    } catch (err) {
      if (epoch !== state.profileEpoch) return;
      level.error = err.message;
    }
    level.loading = false;
    this.renderIfCurrent(level);
  }

  /**
   * Re-fetch what a kid is looking at once the catalogue has judged more songs.
   * Pages already loaded are fetched again from 0 up to `rawOffset` and swapped in
   * without a spinner, so scroll position and loaded pages survive.
   */
  async reloadChecking() {
    if (!isKidProfile()) return;
    const level = this.current();
    level.screen?.recheck();
    if (level.kind !== 'browse' || level.loading || level.searching) return;
    const epoch = state.profileEpoch;
    const apply = () => {
      if (epoch !== state.profileEpoch || this.current() !== level || level.loading || level.searching) return false;
      return true;
    };

    try {
      if (Array.isArray(level.results)) {
        if (!(level.resultsChecking > 0)) return;
        const { query, scid } = level;
        const result = await api.search({ sid: level.sid, q: query, scid, count: scid ? 60 : undefined });
        if (!apply() || level.query !== query || level.scid !== scid || !Array.isArray(level.results)) return;
        this.applyResults(level, result);
      } else {
        if (!(level.checking > 0)) return;
        const through = level.rawOffset;
        let items = [];
        let hidden = 0;
        let checking = 0;
        let offset = 0;
        let total = level.total;
        while (offset < through) {
          const result = await api.browse({ sid: level.sid, cid: level.cid, start: offset, count: PAGE_SIZE });
          if (!apply() || level.rawOffset !== through) return;
          const returned = result.rawReturned ?? result.items.length;
          items = items.concat(result.items);
          hidden += result.hidden ?? 0;
          checking += result.checking ?? 0;
          total = result.total ?? total;
          offset += returned;
          if (!returned) break;
        }
        level.items = items;
        level.hidden = hidden;
        level.checking = checking;
        level.total = total;
        level.rawOffset = offset;
      }
    } catch {
      return; // a failed refresh keeps the list as it was
    }
    this.rememberScroll();
    this.render();
    this.body.scrollTop = level.scrollTop;
  }

  applyResults(level, result) {
    const kid = isKidProfile();
    level.results = rankResults(result.items, level.query);
    level.resultsTotal = kid ? result.items.length : result.total ?? result.items.length;
    // Per-criteria counts are taken before the kid filter, so kids don't see them.
    level.resultGroups = kid ? null : result.groups ?? null;
    level.resultsHidden = result.hidden ?? 0;
    level.resultsChecking = result.checking ?? 0;
  }

  async loadCriteria(level) {
    try {
      const { criteria } = await api.searchCriteria(level.sid);
      level.criteria = criteria;
    } catch {
      level.criteria = [];
    }
    this.renderIfCurrent(level);
  }

  async runSearch(level, query, scid) {
    level.query = query;
    level.scid = scid;
    if (!query.trim()) {
      level.results = null;
      this.renderIfCurrent(level);
      return;
    }
    level.searching = true;
    this.renderIfCurrent(level);
    const epoch = state.profileEpoch;
    try {
      // No scid searches every criteria at once ("All").
      const result = await api.search({ sid: level.sid, q: query, scid, count: scid ? 60 : undefined });
      if (epoch !== state.profileEpoch) return;
      this.applyResults(level, result);
      level.error = null;
    } catch (err) {
      if (epoch !== state.profileEpoch) return;
      level.results = [];
      level.error = err.message;
    }
    level.searching = false;
    this.renderIfCurrent(level);
  }

  // --------------------------------------------------------------- render

  /** For answers that arrive late: the user may have moved to another level. */
  renderIfCurrent(level) {
    if (this.current() === level) this.render();
  }

  render() {
    this.renderHeader();
    this.rowNodes = new Map();
    const level = this.current();
    if (level.kind === 'search') this.renderSearch(level);
    else fill(this.body, level.kind === 'sources' ? this.renderSources() : this.renderBrowse(level));
    this.applyNowPlaying();
  }

  /** The screen updates itself. It stays the same for as long as its level is remembered. */
  renderSearch(level) {
    level.screen ??= new SearchScreen({
      savedId: level.savedId,
      onRows: () => {
        if (this.current() === level) this.applyNowPlaying();
      },
      onOpen: (id) => this.open(searchLevel(id)),
      onName: (name) => {
        level.title = name;
        if (this.current() === level) this.renderHeader();
      },
      onMissing: () => this.savedSearchMissing(level),
    });
    const { element } = level.screen;
    if (this.body.firstChild !== element) fill(this.body, element);
  }

  renderHeader() {
    const level = this.current();
    const player = targetPlayer();
    fill(
      this.header,
      this.stack.length > 1
        ? h('button.iconbtn', { type: 'button', 'aria-label': 'Back', onclick: () => this.nav.up(this.stack.slice(0, -1)) }, icon('back'))
        : null,
      h(
        'div.header__title',
        null,
        level.title,
        level.subtitle ? h('span.header__sub', null, level.subtitle) : null,
      ),
      level.kind === 'sources'
        ? h(
            'button.iconbtn',
            { type: 'button', 'aria-label': 'Refresh sources', onclick: () => this.loadSources() },
            icon('refresh'),
          )
        : null,
      h(
        'button.profilechip',
        { type: 'button', title: 'Choose who is listening', onclick: () => openProfilePicker() },
        icon('user'),
        h('span', null, currentProfile()?.name ?? "Who's listening?"),
      ),
      h(
        'button.roomchip',
        { type: 'button', title: 'Choose the room music plays in', onclick: () => chooseRoom() },
        icon('speaker'),
        h('span', null, player?.name ?? 'No room'),
      ),
    );
  }

  renderSources() {
    const level = this.current();
    if (level.loading) return loading();
    if (level.error) return errorState(level.error, () => this.loadSources());
    if (!state.sources.length) {
      return empty('No music sources', 'Sign in to a music service in the HEOS app, or add a media server.');
    }

    const local = state.sources.filter((source) => source.type !== 'music_service');
    const services = state.sources.filter((source) => source.type === 'music_service');

    return [
      h(
        'div.rows',
        null,
        h(
          'button.row',
          { type: 'button', onclick: () => this.open(searchLevel()) },
          h('span.row__art.row__art--icon', null, icon('search')),
          h('div.row__body', null, h('div.row__title', null, 'Search songs'), h('div.row__sub', null, 'All your music at once')),
          h('span.row__meta', null, icon('chevron')),
        ),
      ),
      local.length ? h('div.section-title', null, 'On this system') : null,
      h('div.rows', null, local.map((source) => this.sourceRow(source))),
      services.length ? h('div.section-title', null, 'Music services') : null,
      h('div.rows', null, services.map((source) => this.sourceRow(source))),
      isKidProfile()
        ? null
        : h(
            'div',
            { style: { padding: '18px 16px 8px' } },
            h(
              'button.btn.btn--ghost.btn--block',
              { type: 'button', onclick: () => this.promptForUrl() },
              icon('link'),
              'Play a stream URL',
            ),
          ),
    ];
  }

  sourceRow(source) {
    const disabled = !source.available;
    return h(
      'button.row',
      {
        type: 'button',
        class: disabled ? 'row--disabled' : '',
        disabled,
        onclick: disabled ? undefined : () => this.openSource(source),
      },
      artwork(source.image, source.name, 'row__art', source.name),
      h(
        'div.row__body',
        null,
        h('div.row__title', null, source.name),
        h('div.row__sub', null, source.username ?? describeType(source.type)),
      ),
      disabled ? h('span.row__badge', null, 'Sign in required') : h('span.row__meta', null, icon('chevron')),
    );
  }

  renderBrowse(level) {
    const showingResults = Array.isArray(level.results);
    const items = showingResults ? level.results : level.items;
    const nodes = [];

    if (level.searchable && level.criteria?.length) nodes.push(this.renderSearchBar(level));
    if (level.container) nodes.push(this.renderHero(level));

    if (level.loading || level.searching) {
      nodes.push(loading());
      return nodes;
    }
    if (level.error) {
      nodes.push(errorState(level.error, () => this.load(level)));
      return nodes;
    }
    const hidden = (showingResults ? level.resultsHidden : level.hidden) ?? 0;
    const checking = (showingResults ? level.resultsChecking : level.checking) ?? 0;
    const remaining = showingResults ? 0 : (level.total ?? 0) - (level.rawOffset ?? level.items.length);
    const note = listNote(hidden, checking);

    if (!items.length) {
      if (hidden > 0) {
        nodes.push(empty(`All ${hidden} hidden`, 'Nothing here is available on this profile.'));
        if (checking > 0) nodes.push(note);
      } else if (showingResults) {
        nodes.push(empty('No results', `Nothing matched “${level.query}”.`));
        if (note) nodes.push(note);
      } else {
        nodes.push(empty('Nothing here', 'This folder is empty.'));
        if (note) nodes.push(note);
      }
      if (remaining > 0) nodes.push(this.loadMoreButton(level, remaining));
      return nodes;
    }

    if (showingResults) {
      const breakdown = (level.resultGroups ?? [])
        .filter((group) => !group.error && group.total)
        .map((group) => `${group.name} ${group.total}`)
        .join(' · ');
      nodes.push(
        h(
          'div.section-title',
          null,
          `${level.resultsTotal ?? items.length} results for “${level.query}”`,
          breakdown ? h('span.section-title__detail', null, breakdown) : null,
        ),
      );
    }

    const numbered = !showingResults && items.every((item) => item.type === 'song');
    const query = showingResults ? level.query : null;
    nodes.push(
      h('div.rows', null, items.map((item, index) => this.itemRow(item, level, numbered ? index + 1 : null, query))),
    );

    if (note) nodes.push(note);
    if (remaining > 0) nodes.push(this.loadMoreButton(level, remaining));
    return nodes;
  }

  loadMoreButton(level, remaining) {
    return h(
      'div',
      { style: { padding: '14px 16px' } },
      h(
        'button.btn.btn--ghost.btn--block',
        { type: 'button', onclick: () => this.load(level, { append: true }) },
        `Load ${Math.min(remaining, PAGE_SIZE)} more`,
      ),
    );
  }

  renderSearchBar(level) {
    const input = h('input', {
      type: 'search',
      placeholder: `Search ${level.title}`,
      value: level.query ?? '',
      'aria-label': `Search ${level.title}`,
    });
    const select = level.criteria.length > 1
      ? h(
          'select',
          {
            'aria-label': 'Search for',
            onchange: () => run(),
          },
          [
            h('option', { value: '', selected: level.scid === undefined }, 'All'),
            ...level.criteria.map((criteria) =>
              h('option', { value: criteria.scid, selected: criteria.scid === level.scid }, criteria.name),
            ),
          ],
        )
      : null;

    const run = () =>
      this.runSearch(level, input.value, select ? (select.value ? Number(select.value) : undefined) : level.criteria[0]?.scid);
    const debounced = debounce(run, 350);

    input.addEventListener('input', debounced);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        debounced.cancel();
        run();
      }
      if (event.key === 'Escape') {
        input.value = '';
        run();
      }
    });

    return h(
      'div.searchbar',
      null,
      h('div.searchbar__input', null, icon('search'), input),
      select,
      level.results
        ? h(
            'button.iconbtn',
            {
              type: 'button',
              'aria-label': 'Clear search',
              onclick: () => this.runSearch(level, '', level.scid),
            },
            icon('close'),
          )
        : null,
    );
  }

  renderHero(level) {
    const item = level.container;
    const playable = item.playable !== false;
    return h(
      'div.hero',
      null,
      h(
        'div.hero__top',
        null,
        artwork(item.image, item.name, 'hero__art', item.name),
        h(
          'div.hero__meta',
          null,
          h('div.hero__kind', null, describeType(item.type)),
          h('div.hero__title', null, item.name),
          item.artist ? h('div.hero__sub', null, item.artist) : null,
          level.total ? h('div.hero__sub', null, `${level.total} items`) : null,
        ),
      ),
      h(
        'div.hero__actions',
        null,
        playable
          ? h(
              'button.btn.btn--primary',
              { type: 'button', onclick: () => playItem(item, 'PLAY_NOW', { containerCid: level.cid }) },
              icon('play'),
              'Play',
            )
          : null,
        playable
          ? h(
              'button.btn',
              { type: 'button', onclick: () => playItem(item, 'ADD_TO_END', { containerCid: level.cid }) },
              icon('addEnd'),
              'Add to Queue',
            )
          : null,
        // A server or device is only a place to look in: there is nothing to play or queue.
        item.cid
          ? h(
              'button.btn.btn--ghost',
              {
                type: 'button',
                'aria-label': 'More options',
                onclick: () => openItemActions(item, { containerCid: level.cid }),
              },
              icon('more'),
            )
          : null,
      ),
    );
  }

  /** @param {string|null} [query] set for search results: badge the type and highlight the match */
  itemRow(item, level, index, query = null) {
    const row = itemRow(item, {
      container: level.container,
      context: {
        containerCid: level.cid,
        isFavorite: level.sid === FAVORITES_SID,
        onChanged: () => this.load(level),
      },
      index,
      query,
      badge: Boolean(query),
      onOpen: () => this.openContainer(item, level),
    });
    rememberRow(this.rowNodes, item, row);
    return row;
  }

  /** Mark the row matching the target room's current track. */
  applyNowPlaying() {
    markNowPlaying(this.current().screen?.rowNodes ?? this.rowNodes, targetPlayer());
  }

  promptForUrl() {
    showFormSheet({
      title: 'Play a stream URL',
      subtitle: targetPlayer()?.name ?? '',
      fields: [
        { name: 'url', label: 'Stream URL', type: 'url', placeholder: 'http://stream.example.com/live.mp3', check: checkStreamUrl },
      ],
      actions: [
        {
          label: 'Play',
          icon: 'play',
          submit: ({ url }) =>
            attempt(() => {
              const player = targetPlayer();
              if (!player) throw new Error('Choose a room first');
              return api.playUrl(player.pid, url);
            }, { success: 'Streaming URL' }),
        },
      ],
      onDone: () => setTab('now'),
    });
  }
}

function sourceLevel(source) {
  return restoreLevel({ id: newLevelId(), sid: source.sid, title: source.name, subtitle: describeType(source.type) });
}

function containerLevel(item, parent) {
  return restoreLevel({
    id: newLevelId(),
    sid: item.sid ?? parent.sid,
    cid: item.cid,
    title: item.name,
    subtitle: item.artist ?? describeType(item.type),
    container: item,
  });
}

/** Results whose title contains the query first; otherwise keep the service's order. */
function rankResults(items, query) {
  const hit = (item) => (findMatch(item.name, query) ? 0 : 1);
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => hit(a.item) - hit(b.item) || a.index - b.index)
    .map(({ item }) => item);
}

function loading() {
  return h('div.loading', null, h('div.spinner', { role: 'status', 'aria-label': 'Loading' }));
}

function empty(title, message) {
  return h('div.empty', null, h('div.empty__title', null, title), message);
}

function errorState(message, retry) {
  return h(
    'div.empty',
    null,
    h('div.empty__title', null, 'Could not load'),
    message,
    h(
      'div',
      { style: { marginTop: '14px' } },
      h('button.btn.btn--ghost', { type: 'button', onclick: retry }, icon('refresh'), 'Try again'),
    ),
  );
}

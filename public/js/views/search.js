/**
 * The content of a "Search songs" level: one query over every source, and the
 * searches that were saved for later.
 *
 * Built once and then updated in parts. Results arrive for as long as a
 * library is being read, and must not replace the text someone is typing or
 * the checkbox they are on.
 */

import { api } from '../api.js';
import { checkSearchName, checkSearchQuery } from '../checks.js';
import { showFormSheet } from '../components/form-sheet.js';
import { itemRow, rememberRow } from '../components/item-row.js';
import { showSheet } from '../components/sheet.js';
import { attempt } from '../components/toast.js';
import { debounce, fill, h, listNote } from '../dom.js';
import { icon } from '../icons.js';
import { createSongSearch, defaultSearchName } from '../song-search.js';

/** How long typing must pause before the query box explains what is wrong, as in a form sheet. */
const EXPLAIN_AFTER_MS = 600;

const BUSY = ['waiting', 'searching', 'reading'];

const count = (number, noun) => `${number.toLocaleString()} ${noun}${number === 1 ? '' : 's'}`;

let screenCount = 0;

export class SearchScreen {
  /**
   * @param {object} options
   * @param {string} [options.savedId] the saved search to run
   * @param {() => void} options.onRows rows were added
   * @param {(id: string) => void} options.onOpen the user wants to see this saved search
   * @param {(name: string) => void} options.onName the name of the saved search on this screen
   * @param {() => void} options.onMissing the saved search of this screen does not exist
   */
  constructor({ savedId, onRows, onOpen, onName, onMissing }) {
    screenCount += 1;
    Object.assign(this, { savedId, onRows, onOpen, onName, onMissing });
    /** Rows by media id, to mark the song that is playing. */
    this.rowNodes = new Map();
    /** @type {Map<number, GroupView>} */
    this.groups = new Map();
    this.search = createSongSearch({ api, onChange: (group) => this.changed(group) });

    /** Every available source, or null until the server has said which there are. */
    this.sources = null;
    this.sourceLoads = 0;
    /** Sources the user does not want. The others are searched, also those that turn up later. */
    this.unticked = new Set();
    /** Instead of `unticked`, in a search that was saved for certain sources only: those sources. */
    this.only = null;

    /** The saved searches of whoever is listening, or null until they have been loaded. */
    this.saved = null;
    this.savedLoads = 0;
    /** What was searched for last, for "Save search". */
    this.ran = null;

    this.build();
    this.update();
  }

  build() {
    const id = (name) => `song-search-${name}-${screenCount}`;
    this.queryError = h('p.songsearch__error', { id: id('query'), 'aria-live': 'polite', hidden: true });
    this.input = h('input', {
      type: 'search',
      placeholder: 'Song, artist or album',
      'aria-label': 'Search songs',
      'aria-describedby': this.queryError.id,
      enterkeyhint: 'search',
      autocomplete: 'off',
    });
    this.submitButton = h('button.btn.btn--primary', { type: 'submit' }, 'Search');

    this.choices = h('div.songsearch__chips');
    this.sourceError = h('p.songsearch__error', { 'aria-live': 'polite', hidden: true });
    // Worth knowing once, not on every visit: folded away until asked for.
    this.excludedCount = h('summary');
    this.excludedReasons = h('ul');
    this.excluded = h('details.songsearch__excluded', { hidden: true }, this.excludedCount, this.excludedReasons);
    this.form = h(
      'form.songsearch',
      { role: 'search', novalidate: true },
      h('div.searchbar', null, h('div.searchbar__input', null, icon('search'), this.input), this.submitButton),
      this.queryError,
      h(
        'fieldset.songsearch__sources',
        null,
        h('legend', null, 'Search in'),
        h('div.songsearch__choices', null, this.choices, this.excluded),
      ),
      this.sourceError,
    );

    this.status = h('p.songsearch__status', { role: 'status' });
    this.saveButton = h('button.btn.btn--ghost', { type: 'button', hidden: true, onclick: () => this.promptSave() }, icon('star'), 'Save search');
    this.savedCount = h('span');
    this.savedRows = h('div.rows');
    this.savedList = h('details.savedsearches', { open: !this.savedId, hidden: true }, h('summary', null, 'Saved searches ', this.savedCount), this.savedRows);
    this.missing = h('p.songsearch__note', { hidden: true });
    this.results = h('div');
    this.element = h(
      'div',
      null,
      this.form,
      this.savedList,
      this.missing,
      h('div.songsearch__summary', null, this.status, this.saveButton),
      this.results,
    );

    const explainSoon = debounce(() => this.explain(), EXPLAIN_AFTER_MS);
    this.input.addEventListener('input', () => {
      this.update();
      explainSoon();
    });
    this.input.addEventListener('change', () => this.explain());
    // A disabled button also keeps Enter from submitting.
    this.form.addEventListener('submit', (event) => {
      event.preventDefault();
      this.submit();
    });
  }

  // -------------------------------------------------------------- sources

  async loadSources() {
    this.sourceLoads += 1;
    const load = this.sourceLoads;
    if (!this.sources) fill(this.choices, h('span.songsearch__note', null, 'Looking for sources…'));
    let sources;
    try {
      ({ sources } = await api.searchSources());
    } catch (err) {
      // The sources found before are better than none.
      if (load !== this.sourceLoads || this.sources) return;
      fill(
        this.choices,
        h('span.songsearch__note', null, `Could not load the sources: ${err.message}`),
        h('button.btn.btn--ghost', { type: 'button', onclick: () => this.loadSources() }, icon('refresh'), 'Try again'),
      );
      return;
    }
    if (load !== this.sourceLoads) return;
    if (JSON.stringify(sources) !== JSON.stringify(this.sources)) {
      this.sources = sources;
      this.renderSources();
    }
    this.update();
    this.runSaved();
  }

  searchable() {
    return (this.sources ?? []).filter(({ mode }) => mode !== 'none');
  }

  isChosen(sid) {
    return this.only ? this.only.has(sid) : !this.unticked.has(sid);
  }

  choose(sid, chosen) {
    const sids = this.only ?? this.unticked;
    if (chosen === Boolean(this.only)) sids.add(sid);
    else sids.delete(sid);
    this.update();
  }

  renderSources() {
    const focused = this.choices.contains(document.activeElement) ? document.activeElement.value : null;
    fill(
      this.choices,
      this.searchable().map(({ sid, name }) =>
        h(
          'label.songsearch__choice',
          null,
          h('input', {
            type: 'checkbox',
            value: sid,
            checked: this.isChosen(sid),
            onchange: (event) => this.choose(sid, event.target.checked),
          }),
          name,
        ),
      ),
    );
    if (focused !== null) this.choices.querySelector(`input[value="${focused}"]`)?.focus();

    const excluded = this.sources.filter(({ mode }) => mode === 'none');
    this.excludedCount.textContent = `${count(excluded.length, 'source')} can't be searched`;
    fill(this.excludedReasons, excluded.map(({ name, reason }) => h('li', null, `${name}: ${reason}`)));
    this.excluded.hidden = !excluded.length;
  }

  // ----------------------------------------------------------------- form

  isValid() {
    return checkSearchQuery(this.input.value) === null && this.searchable().some(({ sid }) => this.isChosen(sid));
  }

  update() {
    this.submitButton.disabled = !this.isValid();
    if (checkSearchQuery(this.input.value) === null) this.explain();

    let reason = null;
    if (this.sources && !this.searchable().length) reason = 'None of your sources can be searched';
    else if (this.sources && !this.searchable().some(({ sid }) => this.isChosen(sid))) reason = 'Choose at least one source';
    this.sourceError.textContent = reason ?? '';
    this.sourceError.hidden = !reason;
  }

  /** An empty box needs no explanation: the placeholder and the disabled button already give it. */
  explain() {
    const reason = this.input.value.trim() ? checkSearchQuery(this.input.value) : null;
    this.queryError.textContent = reason ?? '';
    this.queryError.hidden = !reason;
    if (reason) this.input.setAttribute('aria-invalid', 'true');
    else this.input.removeAttribute('aria-invalid');
  }

  submit() {
    if (!this.isValid()) return;
    // On a phone the keyboard would cover the results.
    if (window.matchMedia('(pointer: coarse)').matches) this.input.blur();
    this.missing.hidden = true;
    this.run();
  }

  /** Search for what the form says. @param {object} [saved] the saved search it was filled in from */
  run(saved = null) {
    const all = this.searchable();
    const sources = all.filter(({ sid }) => this.isChosen(sid));
    this.query = this.input.value.trim();
    this.ran = {
      query: this.query,
      // "Every source" is kept as such, so that it includes a service added later.
      sources: sources.length === all.length ? null : sources.map(({ sid, name }) => ({ sid, name })),
    };
    this.saveButton.hidden = Boolean(saved);
    this.savedList.open = false;
    this.search.run({ query: this.query, sources });
  }

  /** The level is gone for good. */
  stop() {
    this.sourceLoads += 1;
    this.savedLoads += 1;
    this.search.stop();
  }

  recheck() {
    this.search.recheck();
  }

  // ------------------------------------------------------- saved searches

  async loadSaved() {
    this.savedLoads += 1;
    const load = this.savedLoads;
    let saved;
    try {
      ({ searches: saved } = await api.savedSearches());
    } catch (err) {
      if (load !== this.savedLoads || this.saved) return;
      this.savedCount.textContent = '';
      fill(
        this.savedRows,
        h('div.savedsearches__error', null, `Could not load them: ${err.message}`),
        h('button.btn.btn--ghost', { type: 'button', onclick: () => this.loadSaved() }, icon('refresh'), 'Try again'),
      );
      this.savedList.open = true;
      this.savedList.hidden = false;
      return;
    }
    if (load !== this.savedLoads) return;
    this.saved = saved;
    this.renderSaved();
    this.runSaved();
  }

  renderSaved() {
    const focused = this.savedRows.contains(document.activeElement);
    this.savedCount.textContent = `(${this.saved.length})`;
    this.savedList.hidden = !this.saved.length;
    fill(this.savedRows, this.saved.map((search) => this.savedRow(search)));
    if (focused) this.savedList.querySelector('summary').focus();
  }

  savedRow(search) {
    const where = search.sources ? search.sources.map(({ name }) => name).join(', ') : 'Every source';
    return h(
      'div.row',
      null,
      h(
        'button.savedsearches__open',
        { type: 'button', onclick: () => this.onOpen(search.id) },
        h('div.row__title', null, search.name),
        h('div.row__sub', null, `“${search.query}” · ${where}`),
      ),
      h(
        'button.iconbtn',
        { type: 'button', 'aria-label': `Options for ${search.name}`, onclick: () => this.openSavedActions(search) },
        icon('more'),
      ),
    );
  }

  /** Run the saved search of this screen, once, when both it and the sources are known. */
  runSaved() {
    if (!this.savedId || !this.saved) return;
    const search = this.saved.find(({ id }) => id === this.savedId);
    if (!search) {
      // Deleted while it was open: its results are still of use, as those of any other search.
      if (this.filledIn) this.saveButton.hidden = !this.ran;
      else this.onMissing();
      return;
    }
    this.onName(search.name);
    if (this.filledIn || !this.sources) return;
    this.filledIn = true;

    this.input.value = search.query;
    this.only = search.sources && new Set(search.sources.map(({ sid }) => sid));
    this.renderSources();
    this.update();
    const available = new Set(this.searchable().map(({ sid }) => sid));
    const missing = (search.sources ?? []).filter(({ sid }) => !available.has(sid)).map(({ name }) => name);
    this.missing.textContent = `Not searched, because it is not available now: ${missing.join(', ')}`;
    this.missing.hidden = !missing.length;
    if (this.isValid()) this.run(search);
  }

  promptSave() {
    const { query, sources } = this.ran;
    const others = () => this.saved ?? [];
    showFormSheet({
      title: 'Save search',
      subtitle: `“${query}” · ${sources ? sources.map(({ name }) => name).join(', ') : 'Every source'}`,
      fields: [{ name: 'name', label: 'Name', value: defaultSearchName(query, others()), check: (name) => checkSearchName(name, others()) }],
      actions: [
        {
          label: 'Save',
          icon: 'star',
          submit: ({ name }) => this.change(() => api.saveSearch({ name, query, sources }), `Saved ${name}`),
        },
      ],
    });
  }

  openSavedActions(search) {
    const others = () => this.saved.filter(({ id }) => id !== search.id);
    showSheet({
      title: search.name,
      items: [
        {
          label: 'Rename',
          icon: 'text',
          onSelect: () =>
            showFormSheet({
              title: 'Rename search',
              subtitle: search.name,
              fields: [
                {
                  name: 'name',
                  label: 'Name',
                  value: search.name,
                  check: (name) => (name === search.name ? 'That is already the name' : checkSearchName(name, others())),
                },
              ],
              actions: [{ label: 'Rename', icon: 'text', submit: ({ name }) => this.change(() => api.renameSearch(search.id, name)) }],
            }),
        },
        {
          label: 'Delete',
          icon: 'trash',
          danger: true,
          onSelect: () =>
            showSheet({
              title: `Delete ${search.name}?`,
              subtitle: 'The music stays where it is',
              items: [
                {
                  label: `Delete ${search.name}`,
                  icon: 'trash',
                  danger: true,
                  onSelect: () => this.change(() => api.deleteSearch(search.id), `Deleted ${search.name}`),
                },
              ],
            }),
        },
      ],
    });
  }

  /** Change the saved searches, show any error as a toast, and load them again. */
  async change(action, success) {
    const result = await attempt(action, { success });
    await this.loadSaved();
    return result;
  }

  // -------------------------------------------------------------- results

  /** @param {import('../song-search.js').SongGroup|null} group null when a new search begins */
  changed(group) {
    if (group) {
      const view = this.groups.get(group.source.sid);
      this.place(view);
      view.update();
    } else {
      this.rowNodes.clear();
      this.groups = new Map(this.search.groups.map((entry) => [entry.source.sid, new GroupView(entry, this)]));
      fill(this.results, [...this.groups.values()].map(({ element }) => element));
    }
    this.renderStatus();
    this.onRows();
  }

  /**
   * Groups with songs come first, in the order they got them. So a group never
   * appears above songs that are already on screen, and pushes them away.
   */
  place(view) {
    if (view.placed || !view.group.items.length) return;
    view.placed = true;
    const before = [...this.groups.values()].filter((other) => !other.placed).map(({ element }) => element);
    const first = [...this.results.children].find((element) => element === view.element || before.includes(element));
    if (first === view.element) return;
    const focused = view.element.contains(document.activeElement) ? document.activeElement : null;
    this.results.insertBefore(view.element, first);
    focused?.focus({ preventScroll: true });
  }

  /** Read out by screen readers when it changes, so it leaves out what changes every two seconds. */
  renderStatus() {
    const { groups } = this.search;
    const withSongs = groups.filter(({ items }) => items.length);
    const busy = groups.filter(({ state }) => BUSY.includes(state)).length;
    const failed = groups.filter(({ state }) => state === 'failed').length;
    const songs = withSongs.reduce((sum, { items }) => sum + items.length, 0);
    const parts = [];
    if (songs) parts.push(`Showing ${count(songs, 'song')} from ${count(withSongs.length, 'source')}.`);
    else if (!busy) parts.push('No songs found.');
    if (busy) parts.push(`Still searching ${count(busy, 'source')}.`);
    if (failed) parts.push(`${count(failed, 'source')} failed.`);
    const text = parts.join(' ');
    if (this.status.textContent !== text) this.status.textContent = text;
  }
}

/** The songs found in one source, and how the search there is going. */
class GroupView {
  constructor(group, screen) {
    this.group = group;
    this.screen = screen;
    /** Whether it has its final place on the screen. */
    this.placed = false;
    this.shown = 0;

    const { sid, name, mode, libraryOnly } = group.source;
    const button = (label, iconName, onclick) =>
      h('button.btn.btn--ghost', { type: 'button', hidden: true, 'aria-label': `${label}: ${name}`, onclick }, iconName ? icon(iconName) : null, label);

    this.count = h('span.songgroup__count');
    this.heading = h(
      'h2.section-title.songgroup__title',
      { tabindex: '-1' },
      name,
      libraryOnly ? h('span.row__badge', null, 'Your library only') : null,
      this.count,
    );
    this.rows = h('div.rows');
    this.note = h('div');
    this.message = h('p.songgroup__message', { hidden: true });
    this.more = button('Show more', null, () => screen.search.showMore(sid));
    this.retry = button('Try again', 'refresh', () => screen.search.retry(sid));
    this.again = mode === 'library' ? button('Read again', 'refresh', () => screen.search.readAgain(sid)) : null;
    this.element = h(
      'section.songgroup',
      { 'aria-label': name, dataset: { sid } },
      this.heading,
      this.rows,
      this.note,
      this.message,
      h('div.songgroup__actions', null, this.more, this.retry, this.again),
    );
    this.update();
  }

  update() {
    const { group, screen } = this;
    const { state, items } = group;
    const busy = ['waiting', 'searching'].includes(state);

    const focused = this.element.contains(document.activeElement) ? document.activeElement : null;
    let firstNew = null;
    for (const song of items.slice(this.shown)) {
      const row = itemRow(song, { context: { containerCid: song.cid }, query: screen.query });
      rememberRow(screen.rowNodes, song, row);
      this.rows.append(row);
      firstNew ??= row;
    }
    this.shown = items.length;

    this.count.textContent = items.length ? `${count(items.length, 'song')}${group.more ? ', and more' : ''}` : '';
    fill(this.note, listNote(group.hidden, group.checking));
    const message = describe(group);
    this.message.textContent = message;
    this.message.hidden = !message;
    this.more.hidden = !group.more || busy || state === 'failed';
    this.retry.hidden = state !== 'failed';
    if (this.again) this.again.hidden = state !== 'done';

    // The button that was pressed has gone. Carry on at what it brought.
    if (focused && !focused.getClientRects().length) (firstNew ?? this.heading).focus({ preventScroll: true });
  }
}

/** How the search in one source is going, or an empty string when the songs speak for themselves. */
function describe({ state, items, songsRead, truncated, hidden, checking, error }) {
  switch (state) {
    case 'waiting':
      return 'Waiting for another search to finish…';
    case 'searching':
      return 'Searching…';
    case 'reading':
      return `Reading this library, which can take a few minutes. ${count(songsRead ?? 0, 'song')} read so far…`;
    case 'failed':
      return items.length ? `Not everything was searched: ${error}` : `Could not search: ${error}`;
    default:
      if (truncated) return 'This library is very long, so not every song was searched.';
      return items.length || hidden || checking ? '' : 'No songs found';
  }
}

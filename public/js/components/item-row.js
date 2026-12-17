/** One row of a Music list: a song, album, station, folder and so on. */

import { describeType, openItemActions, playItem } from '../actions.js';
import { artwork, h } from '../dom.js';
import { icon } from '../icons.js';
import { findMatch } from '../match.js';
import { isKidProfile } from '../store.js';

/**
 * @param {object} item normalised browse item
 * @param {object} [options]
 * @param {object} [options.container] the album, artist or folder the list belongs to, whose details are not repeated
 * @param {object} [options.context] for playing the item and its "…" menu; see `openItemActions`
 * @param {number|null} [options.index] track number, shown in place of artwork
 * @param {string|null} [options.query] for search results: highlight the match
 * @param {boolean} [options.badge] say what kind of item it is
 * @param {(item: object) => unknown} [options.onOpen] open an item that holds others
 */
export function itemRow(item, { container, context = {}, index = null, query = null, badge = false, onOpen } = {}) {
  const isContainer = item.container;

  const activate = () => {
    if (isContainer) return onOpen?.(item);
    if (item.playable) return playItem(item, 'PLAY_NOW', context);
    return undefined;
  };

  const row = h(
    'div.row',
    { role: 'button', tabindex: '0' },
    index ? h('span.row__index', null, index) : artwork(item.image, item.name, `row__art${item.type === 'artist' ? ' row__art--round' : ''}`, item.name),
    (() => {
      let subtitle = subtitleFor(item, container);
      let title = item.name;
      if (query) {
        title = highlight(item.name, query) ?? item.name;
        const subMatch = subtitle ? highlight(subtitle, query) : null;
        if (subMatch) subtitle = subMatch;
        else if (title === item.name && item.matchedBy?.length) {
          // The service matched on something it doesn't show (fuzzy or metadata).
          subtitle = [subtitle, `Matched ${item.matchedBy.join(', ').toLowerCase()}`].filter(Boolean).join(' · ');
        }
      }
      return h(
        'div.row__body',
        null,
        h('div.row__title', null, title),
        subtitle ? h('div.row__sub', null, subtitle) : null,
      );
    })(),
    h(
      'span.row__meta',
      null,
      badge ? h('span.row__badge', null, describeType(item.type) || item.matchedBy?.[0] || 'Item') : null,
      !isKidProfile() && item.rating === 'explicit'
        ? h('span.row__badge.row__badge--explicit', { title: 'Explicit' }, 'E')
        : null,
      !isKidProfile() && item.rating === 'unknown'
        ? h('span.row__badge', { title: 'Rating unknown' }, '?')
        : null,
      h('span', { class: 'row__eq' }),
      isContainer ? icon('chevron') : null,
      item.playable || (isContainer && item.cid)
        ? h(
            'button.iconbtn',
            {
              type: 'button',
              'aria-label': `Options for ${item.name}`,
              onclick: (event) => {
                event.stopPropagation();
                openItemActions(item, context);
              },
            },
            icon('more'),
          )
        : null,
    ),
  );

  row.addEventListener('click', activate);
  row.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      activate();
    }
  });
  return row;
}

/** Remember which rows show a media id, for {@link markNowPlaying}. */
export function rememberRow(rowNodes, item, row) {
  if (!item.mid) return;
  const list = rowNodes.get(item.mid) ?? [];
  list.push(row);
  rowNodes.set(item.mid, list);
}

/**
 * Mark the rows that show a room's current track.
 *
 * @param {Map<string, HTMLElement[]>} rowNodes rows by media id
 * @param {object|null} player
 */
export function markNowPlaying(rowNodes, player) {
  const mid = player?.nowPlaying?.mid;
  for (const [key, rows] of rowNodes) {
    const active = Boolean(mid) && key === mid;
    for (const row of rows) {
      row.classList.toggle('row--active', active);
      const slot = row.querySelector('.row__eq');
      if (!slot) continue;
      if (active) {
        slot.className = `row__eq equalizer${player.state === 'play' ? '' : ' equalizer--paused'}`;
        if (!slot.childElementCount) slot.append(h('i'), h('i'), h('i'));
      } else {
        slot.className = 'row__eq';
        slot.replaceChildren();
      }
    }
  }
}

/**
 * Row subtitle, minus whatever context the list already provides — inside an
 * album every track would otherwise repeat "Artist — Album".
 */
function subtitleFor(item, container) {
  if (item.type === 'song') {
    const parts = [];
    if (item.artist && item.artist !== container?.artist) parts.push(item.artist);
    if (item.album && container?.type !== 'album') parts.push(item.album);
    return parts.join(' — ');
  }
  if (item.type === 'station') return item.artist || 'Station';
  if (item.type === 'album') return item.artist || 'Album';
  return describeType(item.type);
}

/** `text` with the matched span wrapped in <mark>, or null when it doesn't match. */
function highlight(text, query) {
  const match = findMatch(text, query);
  if (!match) return null;
  const [start, end] = match;
  return [text.slice(0, start), h('mark.match', null, text.slice(start, end)), text.slice(end)];
}

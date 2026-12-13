/** Bottom action sheet, the HEOS app's primary way of offering choices. To ask for input, use `form-sheet.js`. */

import { h, artwork } from '../dom.js';
import { icon } from '../icons.js';

let openSheet = null;
/** True while the open sheet is waiting for an answer, so Back must not close it. */
let busy = false;

/**
 * @param {object} options
 * @param {string} [options.title]
 * @param {string} [options.subtitle]
 * @param {string} [options.image]
 * @param {string} [options.note] small print under the header
 * @param {Array<{label: string, icon?: string, danger?: boolean, active?: boolean, onSelect?: Function} | 'divider'>} options.items
 */
export function showSheet({ title, subtitle, image, note, items }) {
  closeSheet();

  const scrim = h('div.scrim', {
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': title ?? 'Options',
    onclick: (event) => {
      if (event.target === scrim) closeSheet();
    },
  });

  const sheet = h('div.sheet');
  sheet.append(h('div.sheet__grip'));

  if (title) {
    sheet.append(
      h(
        'div.sheet__head',
        null,
        image !== undefined ? artwork(image, title, 'sheet__art', title) : null,
        h('div', { style: { minWidth: 0 } }, h('div.sheet__title', null, title), subtitle ? h('div.sheet__sub', null, subtitle) : null),
      ),
    );
  }
  if (note) sheet.append(h('div.sheet__note', null, note));

  for (const item of items) {
    if (item === 'divider') {
      sheet.append(h('div', { style: { height: '1px', background: 'var(--line-soft)', margin: '6px 0' } }));
      continue;
    }
    sheet.append(
      sheetButton(item, async () => {
        closeSheet();
        await item.onSelect?.();
      }),
    );
  }

  scrim.append(sheet);
  document.body.append(scrim);
  openSheet = scrim;
  sheet.querySelector('.sheet__item')?.focus?.();
  document.addEventListener('keydown', onKeydown);
  return scrim;
}

/** One full-width choice in a sheet. */
export function sheetButton({ label, icon: iconName, danger, active }, onclick) {
  return h(
    'button.sheet__item',
    {
      type: 'button',
      class: [danger ? 'sheet__item--danger' : '', active ? 'sheet__item--on' : ''].filter(Boolean).join(' '),
      onclick,
    },
    iconName ? icon(iconName) : h('span', { style: { width: '20px' } }),
    h('span', null, label),
    active ? h('span', { style: { marginLeft: 'auto' } }, icon('check')) : null,
  );
}

function onKeydown(event) {
  if (event.key === 'Escape') closeSheet();
}

export function closeSheet() {
  document.removeEventListener('keydown', onKeydown);
  openSheet?.remove();
  openSheet = null;
  busy = false;
}

/** @param {HTMLElement} sheet what `showSheet` returned; ignored once it is no longer the open one */
export function setSheetBusy(sheet, value) {
  if (sheet === openSheet) busy = value;
}

/**
 * Back or Forward was pressed. Closes the open sheet, unless it is busy.
 *
 * @returns {boolean} whether a sheet was open, and so whether the screen must stay as it is
 */
export function dismissSheet() {
  if (!openSheet) return false;
  if (!busy) closeSheet();
  return true;
}

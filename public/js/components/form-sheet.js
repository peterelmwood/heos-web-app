/**
 * A sheet that asks for input. Use this for every form.
 *
 * Its actions stay disabled until every field is valid, and it stays open with
 * what the user typed until the action succeeds.
 */

import { debounce, h } from '../dom.js';
import { closeSheet, setSheetBusy, sheetButton, showSheet } from './sheet.js';

/** How long typing must pause before a field explains what is wrong with it. */
const EXPLAIN_AFTER_MS = 600;

let fieldCount = 0;

/**
 * @param {object} options
 * @param {string} options.title
 * @param {string} [options.subtitle]
 * @param {Array<{name: string, label: string, check: (value: string) => string|null, type?: string, value?: string,
 *   placeholder?: string, maxLength?: number, autocomplete?: string}>} options.fields
 *   `check` returns `null` when valid, or the reason it is not. Values are trimmed, except passwords.
 * @param {Array<{label: string, icon?: string, submit: (values: Record<string, string>) => Promise<unknown>}>} options.actions
 *   `submit` resolves to something truthy when it worked, which closes the sheet. Enter submits only when there is
 *   one action: with several, it would have to guess which was meant.
 * @param {() => void} [options.onDone] called after a success, unless the user has already dismissed the sheet
 */
export function showFormSheet({ title, subtitle, fields: specs, actions, onDone }) {
  let sending = false;

  const fields = specs.map(createField);
  const isValid = () => fields.every((field) => field.reason() === null);

  const submit = async (action) => {
    if (sending || !isValid()) return;
    sending = true;
    setSheetBusy(sheet, true);
    update();
    let done = false;
    try {
      done = Boolean(await action.submit(Object.fromEntries(fields.map((field) => [field.name, field.value()]))));
    } finally {
      sending = false;
      setSheetBusy(sheet, false);
      update();
    }
    // Dismissed meanwhile: whatever is on screen now is not ours to close.
    if (!sheet.isConnected) return;
    if (done) {
      closeSheet();
      onDone?.();
    } else {
      for (const field of fields) field.explain();
      fields[0].input.focus();
    }
  };

  const buttons = actions.map((action) => sheetButton(action, () => submit(action)));

  function update() {
    const ready = !sending && isValid();
    for (const button of buttons) button.disabled = !ready;
    for (const field of fields) field.clearIfValid();
  }

  const sheet = showSheet({ title, subtitle, items: [] });
  sheet.querySelector('.sheet__grip').after(h('div.sheet__fields', null, fields.map((field) => [field.input, field.error])));
  sheet.querySelector('.sheet').append(...buttons);

  // Password managers can fill fields without an input event, so look again on change and focus too.
  for (const type of ['input', 'change', 'focusin']) sheet.addEventListener(type, update);
  sheet.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing || event.repeat) return;
    if (actions.length === 1 && event.target instanceof HTMLInputElement) void submit(actions[0]);
  });

  update();
  fields[0].input.focus();
  fields[0].input.select();
  return sheet;
}

function createField({ name, label, check, type = 'text', value = '', placeholder = label, maxLength, autocomplete = 'off' }) {
  fieldCount += 1;
  const error = h('div.sheet__error', { id: `field-error-${fieldCount}`, 'aria-live': 'polite', hidden: true });
  const input = h('input.sheet__input', {
    type,
    value,
    placeholder,
    maxLength,
    autocomplete,
    'aria-label': label,
    'aria-describedby': error.id,
  });

  const read = () => (type === 'password' ? input.value : input.value.trim());
  const reason = () => check(read());

  const show = (text) => {
    error.textContent = text ?? '';
    error.hidden = !text;
    if (text) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  };
  // An empty field needs no explanation: the disabled button and the placeholder already say it.
  const explain = () => show(read() ? reason() : null);
  const explainSoon = debounce(explain, EXPLAIN_AFTER_MS);
  input.addEventListener('input', explainSoon);
  input.addEventListener('change', explain);

  return {
    name,
    input,
    error,
    value: read,
    reason,
    explain,
    clearIfValid: () => {
      if (reason() === null) show(null);
    },
  };
}

/**
 * A value to copy (a sign-in code, later a DNS record): a labelled read-only field and a Copy
 * button. "Copied" is announced in a polite live region for 1.5 s (design §9.6).
 */
import { m } from '@orqestria/i18n';
import { h, icon } from '../../src/dom';

/** How long "Copied" stays. */
export const COPIED_MS = 1500;
let fields = 0;

export function copyField(label: string, value: string): HTMLElement {
  const id = `pub-copy-${++fields}`;
  const input = h('input', { id, class: 'pub-copy__value', type: 'text', readonly: true, spellcheck: 'false', autocomplete: 'off' });
  input.value = value;
  const status = h('span', { class: 'pub-copy__status', role: 'status', 'aria-live': 'polite' });
  const copy = h('button', { type: 'button', class: 'cai-button pub-copy__button' }, icon('bx-copy'), m.common_copy());
  let timer: ReturnType<typeof setTimeout> | undefined;
  copy.addEventListener('click', () => {
    const announce = () => {
      status.textContent = m.common_copied();
      clearTimeout(timer);
      timer = setTimeout(() => { status.textContent = ''; }, COPIED_MS);
    };
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    if (clipboard?.writeText) {
      void clipboard.writeText(value).then(announce, () => input.select());
    } else {
      // No clipboard in this browser: the text is selected for the person to copy themselves.
      input.select();
    }
  });
  input.addEventListener('focus', () => input.select());
  return h('div', { class: 'pub-copy' }, h('label', { for: id }, label), h('div', { class: 'pub-copy__row' }, input, copy), status);
}

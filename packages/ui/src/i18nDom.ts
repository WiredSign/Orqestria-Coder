/**
 * Static HTML in the current language: elements carry data-i18n="key" for their text and
 * data-i18n-aria-label / -title / -placeholder / -alt for attributes (see packages/i18n/README.md).
 * An unknown key keeps the English that is already in the markup.
 */
import { getLocale, message } from '@orqestria/i18n';

const ATTRIBUTES = ['aria-label', 'title', 'placeholder', 'alt'] as const;

export function localizeStatic(root: ParentNode = document): void {
  for (const el of root.querySelectorAll<HTMLElement>('[data-i18n]')) {
    const text = message(el.dataset.i18n!);
    if (text !== undefined) el.textContent = text;
  }
  for (const attribute of ATTRIBUTES) {
    for (const el of root.querySelectorAll<HTMLElement>(`[data-i18n-${attribute}]`)) {
      const text = message(el.getAttribute(`data-i18n-${attribute}`)!);
      if (text !== undefined) el.setAttribute(attribute, text);
    }
  }
  const doc = (root as Node).ownerDocument ?? (root as Document);
  doc.documentElement.lang = getLocale();
}

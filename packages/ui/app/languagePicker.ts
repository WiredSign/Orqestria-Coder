/**
 * The System page's language card: English, Magyar or Deutsch for this browser. The choice is saved
 * (orqestria.locale) and the page reloads, because every page renders its text once.
 */
import { getLocale, LOCALE_NAMES, locales, m, saveLocale, type Locale } from '@orqestria/i18n';
import { h, icon } from '../src/dom';

export function languageCard(change: (locale: Locale) => void = saveLocale): HTMLElement {
  const current = getLocale();
  const select = h('select', { name: 'locale' },
    ...locales.map((locale) => h('option', { value: locale, lang: locale, selected: locale === current }, LOCALE_NAMES[locale])));
  select.addEventListener('change', () => change(select.value as Locale));
  return h('section', { class: 'int-card sys-language' },
    h('h2', {}, icon('bx-globe'), m.language_title()),
    h('label', { class: 'cai-field' }, m.language_label(), select),
    h('p', { class: 'cai-field__hint' }, m.language_hint()));
}

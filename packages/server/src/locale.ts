/**
 * The language of the request being handled. http.ts runs every request inside withRequestLocale()
 * with its Accept-Language (the UI sends the page's language), so each message rendered meanwhile,
 * error messages first of all, is in the language of the page that asked. Outside a request
 * (orchestrator runs, tests, agents calling without the header) messages are English.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { baseLocale, overwriteGetLocale, pickLocale, type Locale } from '@orqestria/i18n';

const store = new AsyncLocalStorage<Locale>();
overwriteGetLocale(() => store.getStore() ?? baseLocale);

export function withRequestLocale<T>(acceptLanguage: string | string[] | undefined, fn: () => T): T {
  return store.run(pickLocale(Array.isArray(acceptLanguage) ? acceptLanguage.join(',') : acceptLanguage), fn);
}

/**
 * Runs work that outlives the request in English: run loops, conversation notes, stored reasons.
 * Microtasks and timers inherit the language of the request that queued them, but what they write
 * is stored and read later by anyone, in any language.
 */
export function withBaseLocale<T>(fn: () => T): T {
  return store.run(baseLocale, fn);
}

/** Runs work in a language chosen elsewhere: a macOS notice, written in the language of the page the person last opened. */
export function withLocale<T>(locale: Locale, fn: () => T): T {
  return store.run(locale, fn);
}

/** A language's English name, for a prompt that tells a model which language the person reads. */
export const LANGUAGE_NAMES: Record<Locale, string> = { en: 'English', hu: 'Hungarian', de: 'German' }; // i18n-ignore: model input

export function currentLocale(): Locale {
  return store.getStore() ?? baseLocale;
}

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { compileMessages, OUTDIR } from '../src/build.ts';
import { LOCALE_NAMES, locales, m, message, pickLocale, verbatim } from '../src/index.ts';

describe('pickLocale', () => {
  it.each([
    ['de-AT,de;q=0.9', 'de'],
    ['hu-HU', 'hu'],
    ['fr-FR, en;q=0.1', 'en'],
    ['fr', 'en'],
    [undefined, 'en'],
    ['', 'en'],
    ['*', 'en'],
    ['en;q=0.2, hu;q=0.8', 'hu'],
    ['de;q=0, hu', 'hu'],
  ])('%s → %s', (header, expected) => {
    expect(pickLocale(header)).toBe(expected);
  });
});

describe('messages', () => {
  it('render in the locale passed', () => {
    expect(m.common_cancel({}, { locale: 'en' })).toBe('Cancel');
    expect(m.common_cancel({}, { locale: 'hu' })).toBe('Mégse');
    expect(m.common_cancel({}, { locale: 'de' })).toBe('Abbrechen');
  });

  it('look up by key, and an unknown key is undefined', () => {
    expect(message('common_close')).toBe('Close');
    expect(message('common_no_such_key')).toBeUndefined();
    expect(message('m')).toBeUndefined();
  });

  it('name every locale in its own language', () => {
    expect(Object.keys(LOCALE_NAMES)).toEqual([...locales]);
    expect(LOCALE_NAMES.hu).toBe('Magyar');
  });

  it('pass untranslatable text through verbatim', () => {
    expect(verbatim('fatal: not a git repository')).toBe('fatal: not a git repository');
  });
});

describe('compileMessages', () => {
  it('survives two compiles at once', async () => {
    const [a, b] = await Promise.all([compileMessages(), compileMessages()]);
    expect(a).toBe(b);
    expect(a).toBeGreaterThan(0);
    const files = readdirSync(OUTDIR, { recursive: true }).map(String);
    expect(files.filter((f) => f.includes('.tmp-'))).toEqual([]);
    expect(readFileSync(join(OUTDIR, 'messages/common_save.js'), 'utf8')).toContain('Speichern');
    // Two compiles of the whole catalog at once: at 2,300 messages (one file each) about 3 s on a Mac and
    // 26–30 s on GitHub's Windows runner, where one compile took 14 s; at 8,600 over 90 s there. The
    // limit grows with the catalog.
  }, 300_000);
});

describe('saved locale', () => {
  it('is what the picker saved, and nothing when none was', async () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
    try {
      const { getLocale } = await import('../src/index.ts');
      store.set('orqestria.locale', 'de');
      expect(getLocale()).toBe('de');
      // Nothing valid saved: the language comes from detection, and detection saves nothing.
      store.set('orqestria.locale', 'xx');
      expect(['en', 'hu', 'de']).toContain(getLocale());
      expect(store.get('orqestria.locale')).toBe('xx');
      const reload = vi.fn();
      Object.defineProperty(globalThis, 'location', { value: { reload }, configurable: true });
      const { saveLocale } = await import('../src/index.ts');
      saveLocale('hu');
      expect(store.get('orqestria.locale')).toBe('hu');
      expect(getLocale()).toBe('hu');
      expect(reload).toHaveBeenCalledTimes(1);
      saveLocale('hu');
      expect(reload).toHaveBeenCalledTimes(1);
      Reflect.deleteProperty(globalThis, 'location');
    } finally {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });
});

/**
 * The catalogs stay complete: every namespace in all three languages, with the same keys and the
 * same placeholders, so no language ever shows a raw key or drops a value.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..');
const LOCALES = ['en', 'hu', 'de'] as const;
const settings = JSON.parse(readFileSync(join(ROOT, 'project.inlang/settings.json'), 'utf8')) as {
  locales: string[];
  'plugin.inlang.messageFormat': { pathPattern: string[] };
};
const namespaces = readdirSync(join(ROOT, 'messages'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();

type Variant = { declarations?: string[]; match: Record<string, string> };
type Value = string | Variant[];

function read(namespace: string, locale: string): Record<string, Value> {
  const data = JSON.parse(readFileSync(join(ROOT, 'messages', namespace, `${locale}.json`), 'utf8')) as Record<string, Value>;
  delete data.$schema;
  return data;
}

/** The {placeholders} a message uses, or the inputs a variant message declares. */
function inputs(value: Value): string[] {
  if (typeof value === 'string') return [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
  return [...new Set(value.flatMap((v) => (v.declarations ?? []).filter((d) => d.startsWith('input ')).map((d) => d.slice(6).trim())))].sort();
}

function texts(value: Value): string[] {
  return typeof value === 'string' ? [value] : value.flatMap((v) => Object.values(v.match));
}

describe('message catalogs', () => {
  it('lists every namespace folder in the inlang settings, and nothing else', () => {
    const listed = settings['plugin.inlang.messageFormat'].pathPattern.map((p) => /^\.\/messages\/([^/]+)\/\{locale\}\.json$/.exec(p)?.[1] ?? p).sort();
    expect(listed).toEqual(namespaces);
    expect(settings.locales).toEqual([...LOCALES]);
  });

  for (const namespace of namespaces) {
    describe(namespace, () => {
      const catalogs = Object.fromEntries(LOCALES.map((l) => [l, read(namespace, l)])) as Record<(typeof LOCALES)[number], Record<string, Value>>;
      const prefix = `${namespace.replace(/-/g, '_')}_`;

      it('has the same keys in en, hu and de', () => {
        const en = Object.keys(catalogs.en).sort();
        expect(Object.keys(catalogs.hu).sort(), `${namespace}/hu.json`).toEqual(en);
        expect(Object.keys(catalogs.de).sort(), `${namespace}/de.json`).toEqual(en);
      });

      it(`names every key ${prefix}<snake_case>`, () => {
        const bad = Object.keys(catalogs.en).filter((k) => !k.startsWith(prefix) || !/^[a-z0-9_]+$/.test(k));
        expect(bad).toEqual([]);
      });

      it('uses the same placeholders in every language', () => {
        const mismatched = Object.keys(catalogs.en).flatMap((key) =>
          LOCALES.filter((l) => catalogs[l][key] !== undefined && inputs(catalogs[l][key]!).join() !== inputs(catalogs.en[key]!).join()).map((l) => `${l}:${key}`));
        expect(mismatched).toEqual([]);
      });

      it('has no empty text', () => {
        const empty = LOCALES.flatMap((l) => Object.entries(catalogs[l]).filter(([, v]) => texts(v).some((t) => !t.trim())).map(([k]) => `${l}:${k}`));
        expect(empty).toEqual([]);
      });
    });
  }

  it('never defines a key in two namespaces', () => {
    const seen = new Map<string, string>();
    const duplicates: string[] = [];
    for (const namespace of namespaces) {
      for (const key of Object.keys(read(namespace, 'en'))) {
        if (seen.has(key)) duplicates.push(`${key} (${seen.get(key)}, ${namespace})`);
        seen.set(key, namespace);
      }
    }
    expect(duplicates).toEqual([]);
  });
});

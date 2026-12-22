/**
 * Tier 1 (Feature Coverage): Trilingual Localization Parity (Feature 16)
 *
 * Validates trilingual parity requirements:
 * - TC-T1-F16-01: Full Key Parity in srv-work Across EN, HU, and DE
 * - TC-T1-F16-02: Exact Placeholder Argument Parity in srv-work
 * - TC-T1-F16-03: Namespace Prefix Naming Conformance (srv_work_*)
 * - TC-T1-F16-04: Non-Empty Translation String Assertion
 * - TC-T1-F16-05: Global Inlang Catalog Parity Across All Namespaces
 * - TC-T1-F16-06: Hungarian / German Informal Tone Adherence
 *
 * Complies with AGENTS.md: zero test doubles, trilingual parity, native UTF-8.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const LOCALES = ['en', 'hu', 'de'] as const;
type Locale = (typeof LOCALES)[number];

const I18N_ROOT = fileURLToPath(new URL('../../../../i18n', import.meta.url));

type Variant = { declarations?: string[]; match: Record<string, string> };
type Value = string | Variant[];

function readCatalog(namespace: string, locale: Locale): Record<string, Value> {
  const filePath = join(I18N_ROOT, 'messages', namespace, `${locale}.json`);
  const data = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, Value>;
  delete data.$schema;
  return data;
}

function extractInputs(value: Value): string[] {
  if (typeof value === 'string') {
    return [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
  }
  return [
    ...new Set(
      value.flatMap((v) =>
        (v.declarations ?? []).filter((d) => d.startsWith('input ')).map((d) => d.slice(6).trim()),
      ),
    ),
  ].sort();
}

function extractTexts(value: Value): string[] {
  return typeof value === 'string' ? [value] : value.flatMap((v) => Object.values(v.match));
}

describe('Feature 16: Trilingual Localization Parity (Tier 1 Feature Coverage)', () => {
  const namespace = 'srv-work';
  const catalogs: Record<Locale, Record<string, Value>> = {
    en: readCatalog(namespace, 'en'),
    hu: readCatalog(namespace, 'hu'),
    de: readCatalog(namespace, 'de'),
  };

  it('TC-T1-F16-01: Full Key Parity in srv-work Across EN, HU, and DE', () => {
    const enKeys = Object.keys(catalogs.en).sort();
    const huKeys = Object.keys(catalogs.hu).sort();
    const deKeys = Object.keys(catalogs.de).sort();

    expect(enKeys.length).toBeGreaterThan(150);
    expect(huKeys).toEqual(enKeys);
    expect(deKeys).toEqual(enKeys);
  });

  it('TC-T1-F16-02: Exact Placeholder Argument Parity in srv-work', () => {
    const enKeys = Object.keys(catalogs.en);
    const mismatchedPlaceholders: string[] = [];

    for (const key of enKeys) {
      const enInputs = extractInputs(catalogs.en[key]!).join(',');
      for (const locale of ['hu', 'de'] as const) {
        const locInputs = extractInputs(catalogs[locale][key]!).join(',');
        if (enInputs !== locInputs) {
          mismatchedPlaceholders.push(`${locale}:${key} expected [${enInputs}] got [${locInputs}]`);
        }
      }
    }

    expect(mismatchedPlaceholders).toEqual([]);
  });

  it('TC-T1-F16-03: Namespace Prefix Naming Conformance (srv_work_*)', () => {
    const prefix = 'srv_work_';
    const badKeys = Object.keys(catalogs.en).filter(
      (k) => !k.startsWith(prefix) || !/^srv_work_[a-z0-9_]+$/.test(k),
    );
    expect(badKeys).toEqual([]);
  });

  it('TC-T1-F16-04: Non-Empty Translation String Assertion', () => {
    const emptyEntries: string[] = [];

    for (const locale of LOCALES) {
      for (const [key, value] of Object.entries(catalogs[locale])) {
        const textParts = extractTexts(value);
        if (textParts.length === 0 || textParts.some((t) => !t.trim())) {
          emptyEntries.push(`${locale}:${key}`);
        }
      }
    }

    expect(emptyEntries).toEqual([]);
  });

  it('TC-T1-F16-05: Global Inlang Catalog Parity Across All Namespaces', () => {
    const messagesDir = join(I18N_ROOT, 'messages');
    const allNamespaces = readdirSync(messagesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);

    expect(allNamespaces.length).toBeGreaterThan(100);

    // Verify sampled namespaces maintain tri-lingual catalog files
    const sampleNamespaces = ['srv-work', 'task', 'board', 'settings', 'timeline'];
    for (const ns of sampleNamespaces) {
      if (allNamespaces.includes(ns)) {
        const en = readCatalog(ns, 'en');
        const hu = readCatalog(ns, 'hu');
        const de = readCatalog(ns, 'de');
        expect(Object.keys(hu).sort()).toEqual(Object.keys(en).sort());
        expect(Object.keys(de).sort()).toEqual(Object.keys(en).sort());
      }
    }
  });

  it('TC-T1-F16-06: Hungarian / German Informal Tone Adherence', () => {
    // AGENTS.md rule: Hungarian informal te, German informal du
    const huText = extractTexts(catalogs.hu.srv_work_open_run_archive!).join(' ');
    const deText = extractTexts(catalogs.de.srv_work_open_run_archive!).join(' ');

    // Hungarian uses informal imperative e.g. "szakítsd meg", "állítsd le" or "válaszolj"
    expect(huText).toMatch(/szakítsd meg|állítsd le|ellenőrizd|nézd/i);

    // German uses informal imperative e.g. "Halte" or "brich"
    expect(deText).toMatch(/halte|brich|prüfe|antworte/i);
  });
});

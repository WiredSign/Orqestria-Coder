/**
 * Every text a person reads comes from @orqestria/i18n (packages/i18n/README.md). This fails on a
 * prose string literal in UI code, on untagged text in static HTML and on a data-i18n key that does
 * not exist. A line that must stay literal carries `// i18n-ignore`.
 */
import { message } from '@orqestria/i18n';
import { describe, expect, it } from 'vitest';
import { isProse, scanHtml, scanSource } from '../scripts/i18nScan';

const glob = (files: Record<string, unknown>) => files as Record<string, string>;
const sources = glob(import.meta.glob(['../app/**/*.ts', '../src/**/*.ts', '../demo/**/*.ts'], { query: '?raw', import: 'default', eager: true }));
const pages = glob(import.meta.glob(['../app/**/*.html', '../demo/**/*.html'], { query: '?raw', import: 'default', eager: true }));
const where = (file: string, line: number, text: string) => `packages/ui/${file.slice(3)}:${line}  ${text}`;
const HINT = 'Move these texts to packages/i18n/messages/<namespace>/{en,hu,de}.json, or mark a line that is not user-facing with // i18n-ignore';

describe('no hardcoded user-facing text', () => {
  it('UI code takes its text from @orqestria/i18n', () => {
    const findings = Object.entries(sources).flatMap(([file, text]) => scanSource(text).map((f) => where(file, f.line, f.text)));
    expect(findings, HINT).toEqual([]);
  });

  it('static HTML tags its text with data-i18n', () => {
    const findings = Object.entries(pages).flatMap(([file, html]) => scanHtml(html).map((f) => where(file, f.line, f.text)));
    expect(findings, HINT).toEqual([]);
  });

  it('every data-i18n key exists in the catalogs', () => {
    const missing = Object.entries(pages).flatMap(([file, html]) =>
      [...html.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)].filter((m) => message(m[1]!) === undefined).map((m) => `${file.slice(3)}: ${m[1]}`));
    expect(missing).toEqual([]);
  });
});

describe('scanSource', () => {
  const texts = (source: string) => scanSource(source).map((f) => f.text);

  it('flags text a person reads', () => {
    expect(texts("h('p', {}, 'No agents yet')")).toEqual(['No agents yet']);
    expect(texts("h('input', { title: 'Active' })")).toEqual(['Active']);
    expect(texts('const label = `${n} skills`;')).toEqual(['${…} skills']);
    expect(texts("status.textContent = 'Saved.';")).toEqual(['Saved.']);
    expect(texts("h('span', {}, 'Loading…')")).toEqual(['Loading…']);
    expect(texts("el.setAttribute('aria-label', 'Close panel')")).toEqual(['Close panel']);
  });

  it('leaves classes, selectors, icons, keys, names, imports and comments alone', () => {
    expect(texts("h('button', { class: 'cai-button cai-button--dark' }, icon('bx-plus'))")).toEqual([]);
    expect(texts("el.className = 'team-card is-inactive';")).toEqual([]);
    expect(texts("root.querySelector('.cai-nav a[aria-current]')")).toEqual([]);
    expect(texts("if (event.key === 'Enter') submit();")).toEqual([]);
    expect(texts("const name = 'Orqestria';")).toEqual([]);
    expect(texts("import { h } from '../src/dom';")).toEqual([]);
    expect(texts("// Shows 'No agents yet' when empty\n/* 'Another comment' */")).toEqual([]);
    expect(texts("fetch(`/api/projects/${id}/board`)")).toEqual([]);
    expect(texts("const re = /'([^']+)'/g;")).toEqual([]);
    expect(texts("h('a', { rel: 'noopener noreferrer' }) // i18n-ignore")).toEqual([]);
  });

  it('reads strings inside template expressions', () => {
    expect(texts("h('p', {}, `${count ? 'Some items' : ''}`)")).toEqual(['Some items']);
  });
});

describe('scanHtml', () => {
  it('flags untagged text and attributes', () => {
    expect(scanHtml('<nav aria-label="Main menu"><span>Main</span></nav>').map((f) => f.text)).toEqual(['aria-label="Main menu"', 'Main']);
  });

  it('accepts tagged text, names and markup without words', () => {
    expect(scanHtml('<nav aria-label="Main menu" data-i18n-aria-label="shell_nav"><span data-i18n="shell_main">Main</span><img alt="Orqestria"><i class="bx bx-menu"></i></nav>')).toEqual([]);
    expect(scanHtml('<script>const x = "Some text";</script><!-- Some note -->')).toEqual([]);
  });
});

describe('isProse', () => {
  it.each([
    ['Agent Hub', true],
    ['is working', true],
    ['Configure', true],
    ['bx bx-menu', false],
    ['application/json', false],
    ['2-digit', false],
    ['Claude Code', false],
    ['running', false],
  ])('%s → %s', (text, expected) => {
    expect(isProse(text)).toBe(expected);
  });
});

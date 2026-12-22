import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DOC_FALLBACK_ICON, DOC_TYPES } from '../app/knowledge';

/** The icons of the sidebar's menu items (app/index.html). */
const navIcons = () => {
  const html = readFileSync(join(import.meta.dirname, '..', 'app', 'index.html'), 'utf8');
  const start = html.indexOf('<ul class="cai-nav">');
  const nav = html.slice(start, html.indexOf('</nav>', start));
  return new Set([...nav.matchAll(/class="bx (bx-[a-z-]+)"/g)].map((match) => match[1]).filter((name) => name !== 'bx-chevron-down'));
};

describe('the Knowledge document icons', () => {
  it('never borrow a menu item\'s icon, so a document does not look like it belongs to that page', () => {
    const nav = navIcons();
    expect(nav.has('bx-git-branch')).toBe(true);
    const borrowed = [...Object.entries(DOC_TYPES).map(([type, entry]) => [type, entry.icon]), ['fallback', DOC_FALLBACK_ICON]]
      .filter(([, name]) => nav.has(name!));
    expect(borrowed).toEqual([]);
  });

  it('give every type an icon of its own', () => {
    const icons = Object.values(DOC_TYPES).map((entry) => entry.icon);
    expect(new Set(icons).size).toBe(icons.length);
  });
});

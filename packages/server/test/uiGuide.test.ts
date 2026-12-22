import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { UI_GUIDE_ELEMENTS, UI_GUIDE_RULES } from '../src/chatFrame.ts';

const appHtml = readFileSync(new URL('../../ui/app/index.html', import.meta.url), 'utf8');

describe('UI guide (ContentTrail magic tag)', () => {
  it('lists every menu item with its magic tag', () => {
    const text = UI_GUIDE_RULES.join('\n');
    expect(text).toContain('AVAILABLE UI ELEMENTS ON CURRENT SCREEN FOR AI GUIDE');
    expect(text).toContain(': [>#nav-git]');
    expect(text).toContain(': [>#nav-integrations]');
    expect(text).toContain(': [>#global-search]');
  });

  it('names only elements that exist in the app shell', () => {
    for (const { id } of UI_GUIDE_ELEMENTS) expect(appHtml).toContain(`id="${id}"`);
    // Every menu item can be shown.
    const navIds = [...appHtml.matchAll(/<a href="#\/[^"]+" id="(nav-[\w-]+)"/g)].map((match) => match[1]);
    expect(navIds.length).toBeGreaterThan(10);
    for (const id of navIds) expect(UI_GUIDE_ELEMENTS.map((e) => e.id)).toContain(id);
  });
});

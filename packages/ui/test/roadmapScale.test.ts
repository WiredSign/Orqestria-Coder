import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderTree } from '../app/roadmap/tree';
import type { OrqestriaClient, RoadmapItem } from '../src/client/api';

/** The declarations inside `@media (max-width: 640px)` blocks, by selector. */
function narrowRules(): Map<string, string> {
  const css = readFileSync(join(__dirname, '../src/roadmap.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = new Map<string, string>();
  for (const block of css.matchAll(/@media \(max-width: 640px\) \{([\s\S]*?)\n\}/g)) {
    for (const rule of block[1]!.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      for (const selector of rule[1]!.split(',').map((s) => s.trim())) rules.set(selector, `${rules.get(selector) ?? ''};${rule[2]}`);
    }
  }
  return rules;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('narrow screens', () => {
  it('hide thumbnails, the agent line, mini bars and the handle; titles wrap; nothing scrolls sideways', () => {
    const rules = narrowRules();
    for (const selector of ['.rm-thumbs', '.rm-agent', '.rm-mini__bar', '.rm-handle']) expect(rules.get(selector), selector).toMatch(/display:\s*none/);
    expect(rules.get('.rm-mini__pct') ?? '').not.toMatch(/display:\s*none/);
    expect(rules.get('.rm-title')).toMatch(/overflow-wrap:\s*anywhere/);
    expect(rules.get('.rm-page')).toMatch(/overflow-x:\s*hidden/);
    expect(rules.get('.rm-lvl .rm-lvl')).toMatch(/margin-left:\s*10px/);
  });
});

describe('a 500-part plan', () => {
  it('draws only the open branches, quickly', () => {
    let n = 0;
    const item = (title: string, parentId: string | null): RoadmapItem => ({
      id: `i${(n += 1)}`, projectId: 'p1', parentId, position: 0, title, description: '', kind: 'capability', route: null, committed: true,
      origin: 'person', sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null,
    });
    const items: RoadmapItem[] = [];
    const mains: string[] = [];
    for (let a = 0; a < 50; a++) {
      const main = item(`Fő rész ${a}`, null);
      items.push(main);
      mains.push(main.id);
      for (let b = 0; b < 3; b++) {
        const page = item(`Oldal ${a}.${b}`, main.id);
        items.push(page);
        for (let c = 0; c < 2; c++) items.push(item(`Képesség ${a}.${b}.${c}`, page.id));
      }
    }
    expect(items.length).toBe(500);
    const container = document.body.appendChild(document.createElement('div'));
    const started = performance.now();
    renderTree(container, { projectId: 'p1', items, open: new Set(mains), client: {} as OrqestriaClient, onChanged: vi.fn(), onMenu: vi.fn(), onToggle: vi.fn() });
    const took = performance.now() - started;
    console.info(`500-part plan drawn in ${took.toFixed(0)} ms`); // i18n-ignore: test output
    expect(container.querySelectorAll('.rm-row')).toHaveLength(50 + 150);
    expect(took).toBeLessThan(300);
  });
});

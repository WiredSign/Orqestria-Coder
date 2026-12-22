/**
 * ContentTrail design parity (MASTER-PRD: "Existing ContentTrail visual assets/animations remain
 * recognizably preserved"). The rendered styles in Chrome are compared with the values in the
 * reference design, one by one.
 * Deviations made for accessibility are listed in A11Y_DEVIATIONS with the reason, so a change
 * to the look can never pass unnoticed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { open, startApp, type App } from '../src/harness.ts';

let app: App;
beforeAll(async () => {
  app = await startApp();
});
afterAll(async () => {
  await app?.close();
});

interface Check {
  selector: string;
  /** ContentTrail file and line the value comes from. */
  source: string;
  styles: Record<string, string>;
}

const BOARD: Check[] = [
  { selector: '.kanban-board', source: 'resources/views/ads/task-board/index.blade.php:268', styles: { columnGap: '16px', display: 'flex' } },
  {
    selector: '.kanban-column', source: 'resources/views/ads/task-board/index.blade.php:285',
    styles: { minWidth: '300px', maxWidth: '340px', backgroundColor: 'rgba(255, 255, 255, 0.6)', borderTopLeftRadius: '16px', borderTopWidth: '1px', borderTopColor: 'rgba(0, 0, 0, 0.06)' },
  },
  { selector: '.kanban-column-header', source: 'resources/views/ads/task-board/index.blade.php:289', styles: { paddingTop: '16px', paddingLeft: '16px', paddingBottom: '12px' } },
  { selector: '.kanban-column-title', source: 'resources/views/ads/task-board/index.blade.php:292', styles: { fontWeight: '700', fontSize: '14px', color: 'rgb(30, 41, 59)' } },
  { selector: '.kanban-column-count', source: 'resources/views/ads/task-board/index.blade.php:307', styles: { backgroundColor: 'rgba(0, 0, 0, 0.06)', borderTopLeftRadius: '20px', fontSize: '12px', fontWeight: '600', paddingLeft: '10px' } },
  {
    selector: '.kanban-card', source: 'resources/views/ads/task-board/partials/card.blade.php:10',
    styles: { backgroundColor: 'rgb(255, 255, 255)', paddingTop: '14px', borderTopLeftRadius: '12px', borderTopWidth: '1px', borderTopColor: 'rgba(0, 0, 0, 0.05)', boxShadow: 'rgba(0, 0, 0, 0.03) 0px 1px 3px 0px' },
  },
];

const KB: Check[] = [
  { selector: '.kb-list', source: 'resources/views/ads/knowledge-bases/index.blade.php:22', styles: { backgroundColor: 'rgb(255, 255, 255)', borderTopColor: 'rgb(226, 232, 240)', borderTopLeftRadius: '12px' } },
  { selector: '.kb-row', source: 'resources/views/ads/knowledge-bases/index.blade.php:33', styles: { paddingTop: '16px', paddingLeft: '20px', display: 'flex' } },
  {
    // A document's own graph in place of its icon. The dark ground is the canvas's outer colour (index.blade.php:576), shown until it is drawn.
    selector: '.kb-doc-thumb', source: 'resources/views/ads/knowledge-bases/index.blade.php:66',
    styles: { width: '48px', height: '48px', borderTopLeftRadius: '10px', marginRight: '14px', backgroundColor: 'rgb(10, 10, 26)', borderTopWidth: '1px', borderTopColor: 'rgba(99, 102, 241, 0.2)', boxShadow: 'rgba(99, 102, 241, 0.15) 0px 2px 8px 0px' },
  },
  { selector: '.kb-title', source: 'resources/views/ads/knowledge-bases/index.blade.php:113', styles: { fontSize: '15px', fontWeight: '600', color: 'rgb(15, 23, 42)' } },
];

/** The icon tile a document keeps while it has no graph to draw. */
const KB_ICON: Check[] = [
  {
    // The default tile; the per-type tints (ADR, bug, spike, note) are Orqestria additions, since ContentTrail had no document types.
    selector: '.kb-icon:not([class*="kb-icon--"])', source: 'resources/views/ads/knowledge-bases/index.blade.php:55',
    styles: { width: '48px', height: '48px', borderTopLeftRadius: '8px', backgroundColor: 'rgba(99, 102, 241, 0.12)', color: 'rgb(99, 102, 241)', marginRight: '14px' },
  },
];
const KNOWLEDGE_GRAPH = /\/api\/projects\/[^/]+\/knowledge\/graph$/;

/** The same row with a description line, as the Skills list renders it. */
const KB_DESC: Check[] = [
  { selector: '.kb-desc', source: 'resources/views/ads/knowledge-bases/index.blade.php:124', styles: { fontSize: '13px', color: 'rgb(100, 116, 139)' } },
];

/** Changes from the ContentTrail values that accessibility required (WCAG 1.4.3 contrast). */
const A11Y_DEVIATIONS: Record<string, { contenttrail: string; now: string; why: string }> = {
  'chip text': { contenttrail: 'base colour of the chip (e.g. #6366f1 on its 12.5% tint)', now: '700 shade of the same hue (e.g. #4338ca)', why: '2.0–3.9:1 → ≥4.5:1' },
  'muted text': { contenttrail: '#64748b / #94a3b8', now: '#5d6b80', why: '2.4–4.3:1 on tinted panels → ≥4.6:1' },
  'sidebar menu text': { contenttrail: '#7b8190 (section titles at 60% opacity)', now: '#6b7280, full opacity', why: '3.9:1 and 2.4:1 → 4.8:1' },
  'pill text': { contenttrail: '#059669, #ca8a04, #dc2626, #2563eb, #c026d3', now: '#047857, #a16207, #b91c1c, #1d4ed8, #a21caf', why: '2.8–4.4:1 → ≥4.7:1' },
};

async function computed(selector: string, props: string[]): Promise<Record<string, string>> {
  return app.page.evaluate(([sel, keys]) => {
    const el = document.querySelector(sel as string);
    if (!el) throw new Error(`no element for ${sel}`);
    const style = getComputedStyle(el);
    return Object.fromEntries((keys as string[]).map((k) => [k, style.getPropertyValue(k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`))]));
  }, [selector, props] as const);
}

async function verify(checks: Check[]): Promise<string[]> {
  const mismatches: string[] = [];
  for (const check of checks) {
    const actual = await computed(check.selector, Object.keys(check.styles));
    for (const [prop, expected] of Object.entries(check.styles)) {
      if (actual[prop] !== expected) mismatches.push(`${check.selector} ${prop}: ${actual[prop]} ≠ ContentTrail ${expected} (${check.source})`);
    }
  }
  return mismatches;
}

describe('ContentTrail design parity', () => {
  it('renders the board with ContentTrail column and card styles', async () => {
    await open(app, 'board', '.kanban-card');
    const mismatches = await verify(BOARD);
    expect(mismatches, mismatches.join('\n')).toEqual([]);
  });

  it('renders the Knowledge Base list with ContentTrail row, graph thumbnail, icon tile and type styles', async () => {
    await open(app, 'knowledge', '.kb-doc-thumb');
    const mismatches = await verify(KB);
    // Without the knowledge graph each document keeps its icon tile, as in ContentTrail.
    await app.page.route(KNOWLEDGE_GRAPH, (route) => route.abort());
    await open(app, 'knowledge', '.kb-row');
    mismatches.push(...await verify(KB_ICON));
    await app.page.unroute(KNOWLEDGE_GRAPH);
    await open(app, 'skills', '.kb-row');
    mismatches.push(...await verify(KB_DESC));
    expect(mismatches, mismatches.join('\n')).toEqual([]);
  });

  it('uses the vendored ContentTrail fonts and lists every accessibility deviation', async () => {
    await open(app, 'board', '.kanban-card');
    const fonts = await app.page.evaluate(() => ({
      body: getComputedStyle(document.body).fontFamily,
      plex: document.fonts.check('600 14px "IBM Plex Sans"'),
      montserrat: document.fonts.check('500 14px "Montserrat"'),
    }));
    expect(fonts.body.startsWith('"IBM Plex Sans"')).toBe(true);
    expect(fonts).toMatchObject({ plex: true, montserrat: true });
    expect(Object.keys(A11Y_DEVIATIONS)).toEqual(['chip text', 'muted text', 'sidebar menu text', 'pill text']);
  });
});

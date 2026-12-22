/**
 * Visual regression: each page is captured in Chrome at 1440×900 (a page may name its own size) with animations off and compared
 * pixel by pixel with its baseline in baseline/ (pixelmatch). Text that depends on the clock or
 * on random ids (relative times, paths, webhook URLs) is masked. On a mismatch the actual image
 * and a diff image are written to report/. `npm run update-baseline -w @orqestria/e2e` rewrites
 * the baselines after an intended change. Baselines are specific to macOS + Chrome rendering.
 *
 * report/visual.html puts the board and sidebar next to the ContentTrail reference screenshots
 * (packages/ui/baseline) for a person to compare; those differ in data, so they are not diffed.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { E2E_DIR, open, seedDomains, seedPublishedRun, startApp, type App } from '../src/harness.ts';

const BASELINE = join(E2E_DIR, 'baseline');
const REPORT = join(E2E_DIR, 'report');
const UPDATE = process.env.UPDATE_BASELINE === '1';
const MAX_DIFF_RATIO = 0.001;
const CONTENTTRAIL = resolve(E2E_DIR, '../ui/baseline');

let app: App;
beforeAll(async () => {
  app = await startApp();
  mkdirSync(REPORT, { recursive: true });
  mkdirSync(BASELINE, { recursive: true });
});
afterAll(async () => {
  await app?.close();
});

/**
 * Relative times and uptime ([data-time]); random paths, ids and sizes ([data-volatile]); the
 * live-stream dot; the Knowledge Base's graph thumbnails, whose layout is seeded by random document ids.
 */
const TIME_MASKS = ['[data-time]', '[data-volatile]', '#stream-status', '.kb-doc-thumb'];

/**
 * The Live environment's published run and its two domains, seeded once and when first asked for (seeding writes
 * publish events and a target to the project, which no page before them is meant to show).
 */
let published: ReturnType<typeof seedPublishedRun> | undefined;
const publishedRun = (): ReturnType<typeof seedPublishedRun> => (published ??= seedPublishedRun(app));
let domains: ReturnType<typeof seedDomains> | undefined;
const seededDomains = async (): Promise<ReturnType<typeof seedDomains>> => (domains ??= seedDomains(app, (await publishedRun()).targetId));

/**
 * The phone width a page may be shot at (the viewport is put back after it). The shell automatically
 * collapses the sidebar into a menu. A page may capture only its own content using `only`.
 */
const NARROW = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };

const PAGES: Array<{ name: string; route: string | (() => Promise<string>); ready: string; viewport?: { width: number; height: number }; only?: string; then?: () => Promise<void> }> = [
  { name: 'board', route: 'board', ready: '.kanban-card' },
  { name: 'task-modal', route: 'board', ready: '.kanban-card', then: async () => {
    await app.page.locator('.kanban-card', { hasText: 'Cache the build status' }).click();
    await app.page.waitForSelector('.task-modal[open] .td-meta');
    await app.page.waitForSelector('.task-modal[open] .td-comments > *');
    await app.page.waitForTimeout(300);
  } },
  // The project cards read the repositories after the page shows; a codebase part says they are in.
  { name: 'dashboard', route: 'dashboard', ready: '.dash-code__body' },
  { name: 'team', route: 'team', ready: '.team-card' },
  { name: 'knowledge', route: 'knowledge', ready: '.kb-row' },
  { name: 'knowledge-document', route: 'knowledge', ready: '.kb-row', then: async () => {
    await app.page.locator('.kb-row', { hasText: 'Service architecture' }).click();
    await app.page.waitForSelector('.kb-doc');
  } },
  { name: 'skills', route: 'skills', ready: '.kb-row' },
  // The tiles list each CLI on the first visit one after another; the last tile's time says all three answered.
  { name: 'integrations', route: 'integrations', ready: '.int-tile[aria-label="Antigravity"] time' },
  // Claude Code's Details page: its groups with the status pills and the summary bar.
  { name: 'integrations-mcp', route: 'integrations/mcp-claude-code', ready: '.int-mcp__table' },
  // The built-in Context7's settings page, in the harness's state (switched off, no key).
  { name: 'integrations-context7', route: 'integrations/context7', ready: '.int-c7-settings form' },
  { name: 'workflows', route: 'workflows', ready: '.wf-card' },
  { name: 'system', route: 'system', ready: '.sys-facts', then: async () => {
    // The data folder's path is masked, but it wraps by its length, and that depends on where the repository lives.
    await app.page.evaluate(() => {
      for (const code of document.querySelectorAll('.sys-facts code[data-volatile]')) code.textContent = '/path/to/the/data/folder';
    });
  } },
  { name: 'git', route: 'git', ready: '.git-row' },
  // Publish: the overview of a project with no environment set up (one sentence and Set Up Publishing).
  { name: 'publish', route: 'publish', ready: '.pub-empty' },
  // A finished run of the harness's scripted host. It comes last: seeding it writes publish events and a
  // target to the project, which no page above is meant to show.
  { name: 'publish-run', route: async () => `publish/runs/${(await publishedRun()).runId}`, ready: '.pub-run__summary .pub-run__app', then: async () => {
    // When each step ran, how long it took and the commit's id differ on every run; the layout must not.
    await app.page.evaluate(() => {
      for (const time of document.querySelectorAll('.pub-run .pub-step__time')) time.textContent = '10:00 AM · 1 sec';
      for (const commit of document.querySelectorAll('.pub-run code')) commit.textContent = '0a1b2c3';
    });
  } },
  // Connecting a domain (M2), after the run: it needs the Live environment and its published project. No DNS, RDAP or web
  // server is asked; the domains are written as the service leaves them (seedDomains), with fixed times.
  // The manual path: a DNS host Orqestria cannot change. The first of two records, its Type, Name, Value and TTL to copy,
  // and the old address it replaces.
  { name: 'publish-domain-guide', route: async () => `publish/domains/${(await seededDomains()).guideId}/setup`, ready: '.pub-pane[data-step="guide"] .pub-copy' },
  // The same screen at a phone's width: the page's own column, with the sidebar collapsed.
  { name: 'publish-domain-guide-narrow', route: async () => `publish/domains/${(await seededDomains()).guideId}/setup`, ready: '.pub-pane[data-step="guide"] .pub-copy', viewport: NARROW, only: '#publish-root', then: async () => {
    await app.page.waitForSelector('.cai-app[data-sidebar-size="sm"]');
    await app.page.waitForTimeout(400);
  } },
  // The primary domain's detail: its three states on lines of their own, the registrar Not known and the expiry from RDAP.
  { name: 'publish-domain-detail', route: async () => `publish/domains/${(await seededDomains()).detailId}`, ready: '.pub-detail__facts .pub-detail__expires' },
  // Disconnect…: the plan is made and shown before it is approved, with both hosts of the apex.
  { name: 'publish-domain-disconnect', route: async () => `publish/domains/${(await seededDomains()).detailId}`, ready: '.pub-detail__facts .pub-detail__expires', then: async () => {
    await app.page.locator('.pub-detail__actions [data-focus="disconnect"]').click();
    await app.page.waitForSelector('dialog.pub-disconnect-dialog[open] .pub-plan__list li');
    await app.page.waitForTimeout(500);
  } },
];

function compare(name: string, actual: Buffer): { ratio: number; pixels: number } {
  const file = join(BASELINE, `${name}.png`);
  if (UPDATE || !existsSync(file)) {
    writeFileSync(file, actual);
    if (!UPDATE) throw new Error(`No baseline for ${name}; wrote ${file}. Review it, then run the tests again.`);
    return { ratio: 0, pixels: 0 };
  }
  const expected = PNG.sync.read(readFileSync(file));
  const got = PNG.sync.read(actual);
  if (expected.width !== got.width || expected.height !== got.height) {
    writeFileSync(join(REPORT, `${name}.actual.png`), actual);
    return { ratio: 1, pixels: got.width * got.height };
  }
  const diff = new PNG({ width: got.width, height: got.height });
  const pixels = pixelmatch(expected.data, got.data, diff.data, got.width, got.height, { threshold: 0.1 });
  const ratio = pixels / (got.width * got.height);
  if (ratio > MAX_DIFF_RATIO) {
    writeFileSync(join(REPORT, `${name}.actual.png`), actual);
    writeFileSync(join(REPORT, `${name}.diff.png`), PNG.sync.write(diff));
  }
  return { ratio, pixels };
}

describe('Visual regression', () => {
  for (const page of PAGES) {
    it(`${page.name} matches its baseline`, async () => {
      await app.page.setViewportSize(page.viewport ?? DESKTOP);
      let shot: Buffer;
      try {
        await open(app, typeof page.route === 'function' ? await page.route() : page.route, page.ready);
        await page.then?.();
        const options = { animations: 'disabled', caret: 'hide', mask: TIME_MASKS.map((s) => app.page.locator(s)), maskColor: '#d946ef' } as const;
        // The whole page, or just the region of one element (cut from the full page, so the topbar does not lie over it).
        const clip = page.only
          ? await app.page.locator(page.only).evaluate((el) => {
            const box = el.getBoundingClientRect();
            return { x: box.x + window.scrollX, y: box.y + window.scrollY, width: box.width, height: box.height };
          })
          : undefined;
        shot = await app.page.screenshot({ ...options, fullPage: true, ...(clip && { clip }) });
      } finally {
        await app.page.setViewportSize(DESKTOP);
      }
      writeFileSync(join(REPORT, `${page.name}.png`), shot);
      const { ratio, pixels } = compare(page.name, shot);
      expect(ratio, `${page.name}: ${pixels} pixels differ (${(ratio * 100).toFixed(3)}%); see report/${page.name}.diff.png`).toBeLessThanOrEqual(MAX_DIFF_RATIO);
    });
  }

  it('writes the side-by-side ContentTrail comparison', () => {
    const refs = [['contenttrail-task-board-2026-09-20.png', 'board.png', 'Task board'], ['contenttrail-sidebar-agent-hub-2026-09-20.png', 'dashboard.png', 'Sidebar']];
    const rows: string[] = [];
    for (const [ct, ours, title] of refs) {
      if (existsSync(join(CONTENTTRAIL, ct!))) copyFileSync(join(CONTENTTRAIL, ct!), join(REPORT, ct!));
      rows.push(`<h2>${title}</h2><div class="pair"><figure><img src="${ct}" alt="ContentTrail ${title}"><figcaption>ContentTrail (reference)</figcaption></figure><figure><img src="${ours}" alt="Orqestria ${title}"><figcaption>Orqestria (this build)</figcaption></figure></div>`);
    }
    writeFileSync(join(REPORT, 'visual.html'), `<!doctype html><meta charset="utf-8"><title>Orqestria vs ContentTrail</title><style>body{font-family:system-ui;margin:24px;background:#f8f9fb}.pair{display:grid;grid-template-columns:1fr 1fr;gap:16px}img{width:100%;border:1px solid #e2e8f0;border-radius:8px;background:#fff}figcaption{font-size:13px;color:#475569}</style><h1>Orqestria vs ContentTrail</h1>${rows.join('')}`);
    expect(existsSync(join(REPORT, 'visual.html'))).toBe(true);
  });
});

/** Workflow navigation and online discovery use the real runtime; only the public HTTP feed is a fixture. */
import { mkdirSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createHttpServer } from '../../server/src/http.ts';
import type { Runtime } from '../../server/src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from '../../server/test/helpers.ts';

const output = resolve('report/workflow-catalog-journey');
const nativeFetch = globalThis.fetch;
const records: unknown[] = [], errors: string[] = [];
let rt: Runtime, server: Server, browser: Browser, page: Page, origin: string, dir: string;
beforeAll(async () => {
  dir = scratchDir(); mkdirSync(output, { recursive: true });
  rt = makeRuntime(dir, { supervisionIntervalMs: 0 });
  const at = new Date().toISOString();
  rt.db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('setup.completedAt', JSON.stringify(at), at);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir, 'catalog-navigation'), name: 'Catalog navigation fixture' }, 'test');
  globalThis.fetch = (async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== 'https://orqestria.com') return nativeFetch(input, init);
    if (url.pathname !== '/api/catalog/packages') throw new Error(`Unexpected catalog fixture request: ${url.pathname}`);
    return Response.json({ locale: url.searchParams.get('locale'), packages: [
      { id: 'published-workflow', slug: 'published-workflow', kind: 'workflow', name: 'Published workflow fixture', description: 'A workflow published after this app release.', version: '1.0.0+37450ced3b6ac5e0471f54b7' },
      { id: 'published-agent', slug: 'published-agent', kind: 'agent', name: 'Published agent fixture', description: 'An agent published after this app release.', version: '1.2.0-rc.1+37450ced3b6ac5e0471f54b7' },
    ] });
  }) as typeof fetch;
  server = createHttpServer(rt, { token: 'workflow-catalog-fixture', uiDir: resolve('../ui/dist') });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await context.addInitScript(id => localStorage.setItem('orqestria.project', id), project.id);
  page = await context.newPage(); page.setDefaultTimeout(12_000);
  page.on('pageerror', error => errors.push(error.message));
});
afterAll(async () => {
  globalThis.fetch = nativeFetch;
  writeFileSync(join(output, 'results.json'), JSON.stringify({ records, errors, retainedFixture: dir, externalModelCalls: false }, null, 2));
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  rt?.close();
  // Retain the runtime database and repository for recovery.
});

it.each(['en', 'hu', 'de'] as const)('opens the online workflow catalog and keeps tabs reachable at desktop and mobile widths in %s', async locale => {
  await page.goto(`${origin}/#/workflows`);
  await page.evaluate(value => localStorage.setItem('orqestria.locale', value), locale);
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await page.goto(`${origin}/#/workflows`); await page.reload();
    const dynamic = page.locator('#wf-tab-dynamic'); await dynamic.waitFor();
    await page.evaluate(async () => { await document.fonts.ready; });
    const geometry = await page.locator('.wf-tabs-row').evaluate(row => {
      const link = row.previousElementSibling!;
      return { gap: row.getBoundingClientRect().top - link.getBoundingClientRect().bottom, overflow: row.scrollWidth > row.clientWidth,
        scrollbar: getComputedStyle(row).scrollbarWidth, pageOverflow: document.documentElement.scrollWidth > innerWidth };
    });
    expect(geometry.gap).toBeGreaterThanOrEqual(16);
    expect(geometry.scrollbar).toBe('thin'); expect(geometry.pageOverflow).toBe(false);
    await dynamic.focus(); await page.keyboard.press('End');
    expect(await page.locator('.wf-tabs [role=tab]').last().evaluate(tab => tab === document.activeElement)).toBe(true);
    if (geometry.overflow) {
      await page.locator('.wf-tabs-row').hover(); await page.mouse.wheel(600, 0);
      await expect.poll(() => page.locator('.wf-tabs-row').evaluate(row => row.scrollLeft)).toBeGreaterThan(0);
    }
    await page.keyboard.press('Home');
    expect(await dynamic.evaluate(tab => tab === document.activeElement)).toBe(true);
    await page.screenshot({ path: join(output, `workflows-${locale}-${viewport.width}.png`), fullPage: true });
    const response = page.waitForResponse(value => new URL(value.url()).pathname === '/api/catalog/packages');
    await page.locator('a[href="#/catalog?kind=workflow"]').click();
    expect((await response).status()).toBe(200);
    await page.locator('.catalog-browser-card', { hasText: 'Published workflow fixture' }).waitFor();
    const workflowCard=page.locator('.catalog-browser-card', {hasText:'Published workflow fixture'});
    const workflowVersion=workflowCard.locator('.catalog-browser-card__meta span').last();
    expect(await workflowVersion.innerText()).toBe('1.0.0');
    expect(await workflowVersion.getAttribute('title')).toBe('1.0.0+37450ced3b6ac5e0471f54b7');
    expect(new URL((await workflowCard.getAttribute('href'))!.slice(1),'http://fixture').searchParams.get('version')).toBe('1.0.0+37450ced3b6ac5e0471f54b7');
    expect(await page.locator('.catalog-browser [role=alert]').count()).toBe(0);
    expect(await page.locator('[data-catalog-kind="workflow"]').getAttribute('aria-pressed')).toBe('true');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: join(output, `catalog-${locale}-${viewport.width}.png`), fullPage: true });
    await page.locator('[data-catalog-kind="agent"]').click();
    await page.locator('.catalog-browser-card', { hasText: 'Published agent fixture' }).waitFor();
    const agentVersion=page.locator('.catalog-browser-card', {hasText:'Published agent fixture'}).locator('.catalog-browser-card__meta span').last();
    expect(await agentVersion.innerText()).toBe('1.2.0-rc.1');
    expect(await agentVersion.getAttribute('title')).toBe('1.2.0-rc.1+37450ced3b6ac5e0471f54b7');
    records.push({ locale, viewport, geometry, catalogLoaded: true, kindSwitch: true, readableVersions: true, exactBuildLinks: true });
  }
  expect(errors).toEqual([]);
});

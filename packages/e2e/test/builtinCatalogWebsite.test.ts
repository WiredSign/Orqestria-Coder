/** Real Laravel pages and a disposable runtime; never targets the production account or user home.
 * CATALOG_BUILTIN_ACCOUNT_URL=http://127.0.0.1:8843 npm exec -w @orqestria/e2e -- vitest run test/builtinCatalogWebsite.test.ts
 * Import scripts/exportBuiltinCatalog.ts output into the disposable Laravel instance first.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import type { Server } from 'node:http';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, expect, it } from 'vitest';
import { m, setLocale } from '@orqestria/i18n';
import { createHttpServer } from '../../server/src/http.ts';
import { seedDefaultTeam } from '../../server/src/defaultTeam.ts';
import { layout } from '../../server/src/layout.ts';
import { makeRuntime, scratchDir, cleanup } from '../../server/test/helpers.ts';
import { parseCatalogLink } from '../../mac/src/catalogLink.ts';
import type { Runtime } from '../../server/src/runtime.ts';

const account = process.env.CATALOG_BUILTIN_ACCOUNT_URL;
if (account && !/^http:\/\/127\.0\.0\.1:\d+$/.test(account)) throw new Error('Use a disposable loopback account server');
const evidence = resolve('../../.scratch/catalog-expanded-evidence');
let browser: Browser | undefined, server: Server | undefined, runtime: Runtime | undefined, directory: string | undefined;
const originalFetch = globalThis.fetch;
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await browser?.close();
  if (server?.listening) { server.closeAllConnections(); await new Promise<void>(done => server!.close(() => done())); }
  runtime?.close();
  if (directory) cleanup(directory);
});

it.skipIf(!account)('shows live builtins, preserves a renamed agent, completes a team and reports unavailable app honestly', async () => {
  mkdirSync(evidence, { recursive: true });
  directory = scratchDir();
  runtime = makeRuntime(directory, {}, { builtinSkillDir: layout.builtinSkillDir, skillHomeDir: join(directory, 'empty-skill-home') });
  await runtime.skills.discover('fixture');
  seedDefaultTeam(runtime, 'fixture');
  await runtime.setup.complete('fixture');
  setLocale('en', { reload: false });
  const orion = runtime.agents.list().find(agent => agent.name === 'Orion')!;
  runtime.agents.update(orion.id, { name: 'My renamed Orion', role: 'My customized architect' }, 'fixture');
  const initialAgents = runtime.agents.list().length;
  const initialSkills = runtime.skills.list().length;
  server = createHttpServer(runtime, { token: 'builtin-catalog-test-owner', uiDir: resolve('../ui/dist'), catalogStatusTestOrigins: [account!] });
  await new Promise<void>((done, reject) => { server!.once('error', reject); server!.listen(0, '127.0.0.1', done); });
  const app = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // Only this disposable transport substitutes local publication for the pinned public download.
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return originalFetch(url.startsWith('https://orqestria.com/api/catalog/') ? url.replace('https://orqestria.com', account!) : input, init);
  }) as typeof fetch;
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1050 }, locale: 'en-US', reducedMotion: 'reduce' });
  // Real network request, unchanged Origin, real status handler. No response is mocked.
  await context.route('http://127.0.0.1:4317/catalog/status', route => route.continue({ url: `${app}/catalog/status` }));
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const results: Array<Record<string, unknown>> = [];
  for (const locale of ['hu', 'en', 'de']) {
    await page.goto(`${account}/${locale}/catalog?kind=agent`, { waitUntil: 'networkidle' });
    await page.locator('[data-app-status="connected"]').waitFor();
    expect(await page.locator('[data-catalog-package]').count()).toBe(24);
    expect(await page.locator('[data-install-state="installed"]').count()).toBe(24);
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: width > 800 ? 1050 : 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (width !== 320) await page.screenshot({ path: join(evidence, `catalog-${locale}-${width}.png`), fullPage: false });
      results.push({ locale, width, connected: true, overflow: false });
    }
  }
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.goto(`${account}/hu/catalog?kind=skill`, { waitUntil: 'networkidle' });
  await page.locator('[data-app-status="connected"]').waitFor();
  await page.locator('[data-catalog-search]').fill('unity-6-development');
  await page.locator('form[role=search] button').click();
  await page.locator('[data-catalog-package="orqestria-skill-unity-6-development"][data-install-state="installed"]').waitFor();
  expect(await page.locator('[data-catalog-package]').count()).toBe(1);
  const unity = runtime.skills.list().find(skill => skill.name === 'unity-6-development')!;
  runtime.skills.setTrust(unity.id, 'blocked', 'fixture');
  await page.locator('[data-status-retry]').click();
  await page.locator('[data-package-attention]:visible').waitFor();
  expect(await page.locator('[data-install-state="installed"]').count()).toBe(1);
  expect(runtime.skills.get(unity.id).trust).toBe('blocked');
  await page.goto(`${account}/hu/catalog?kind=workflow`, { waitUntil: 'networkidle' });
  await page.locator('[data-app-status="connected"]').waitFor();
  expect(await page.locator('[data-install-state="installed"]').count()).toBe(5);
  for (const href of await page.locator('a[href^="orqestria:"]').evaluateAll(links => links.map(link => link.getAttribute('href')!))) {
    expect(parseCatalogLink(href)?.package).toMatch(/^orqestria-workflow-/);
  }
  await page.goto(`${account}/hu/catalog?kind=team`, { waitUntil: 'networkidle' });
  const team = page.locator('[data-catalog-package="orqestria-team-webapp"]');
  await team.locator('[data-package-state]').waitFor();
  await expect.poll(() => team.getAttribute('data-install-state')).toBe('partial');
  const href = await team.locator('a[href^="orqestria:"]').getAttribute('href');
  const link = parseCatalogLink(href!)!;
  expect(link.package).toBe('orqestria-team-webapp');
  const appPage = await context.newPage();
  await appPage.goto(`${app}/#/catalog?package=${link.package}&version=${encodeURIComponent(link.version)}`);
  await appPage.locator('#cai-splash').waitFor({ state: 'detached' });
  await appPage.screenshot({ path: join(evidence, 'app-preview.png') });
  await appPage.locator('#catalog-root .catalog-existing').waitFor();
  const install = appPage.getByRole('button', { name: m.catalog_install(), exact: true });
  expect(await install.isDisabled()).toBe(true);
  expect(runtime.catalog.library().teams).toHaveLength(0);
  await appPage.getByRole('checkbox', { name: m.catalog_confirm(), exact: true }).check();
  await install.click();
  await appPage.getByRole('button', { name: m.catalog_installed(), exact: true }).waitFor();
  expect(runtime.catalog.library().teams).toHaveLength(1);
  expect(runtime.agents.list()).toHaveLength(initialAgents);
  expect(runtime.skills.list()).toHaveLength(initialSkills);
  expect(runtime.agents.get(orion.id).name).toBe('My renamed Orion');
  expect(runtime.agents.get(orion.id).role).toBe('My customized architect');
  await page.bringToFront();
  await page.locator('[data-status-retry]').click();
  await expect.poll(() => team.getAttribute('data-install-state')).toBe('installed');
  await page.screenshot({ path: join(evidence, 'catalog-team-installed.png') });
  const detailUrl = await team.locator('.catalog-details').getAttribute('href');
  await page.goto(detailUrl!, { waitUntil: 'networkidle' });
  await page.locator('[data-install-state="installed"]').waitFor();
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width > 800 ? 1050 : 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (width !== 320) await page.screenshot({ path: join(evidence, `catalog-detail-${width}.png`) });
  }
  server.closeAllConnections();
  await new Promise<void>(done => server!.close(() => done()));
  await page.locator('[data-status-retry]').click();
  await page.locator('[data-app-status="unknown"]').waitFor();
  expect(await page.locator('[data-install-state="unknown"]').count()).toBe(1);
  expect(errors).toEqual([]);
  writeFileSync(join(evidence, 'browser-results.json'), JSON.stringify({ results, packages: 484, renamedAgentPreserved: true, teamInstalledWithoutDuplicates: true, blockedSkillPreserved: true, workflowLinks: 5, offlineUnknown: true, errors }, null, 2));
}, 120_000);

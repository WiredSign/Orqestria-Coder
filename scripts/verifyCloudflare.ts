/** Local HTTP + real browser proof. Native CLI listing is synthetic; no Cloudflare login or resource call. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright-core';
import { loadOrCreateToken } from '../packages/server/src/auth.ts';
import { createHttpServer } from '../packages/server/src/http.ts';
import { makeRepo, makeRuntime } from '../packages/server/test/helpers.ts';

mkdirSync(resolve('.scratch'), { recursive: true });
const dir = mkdtempSync(resolve('.scratch/cloudflare-proof-'));
let commands = 0;
const rt = makeRuntime(dir, {}, {
  mcpHome: join(dir, 'cli-home'),
  mcpList: async adapter => ({ provider: adapter.id, servers: [], skipped: 0, checkedAt: new Date().toISOString() }),
  mcpRun: async () => { commands++; throw new Error('No CLI command is allowed in this fixture'); },
});
const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Cloudflare verification' }, 'test');
const other = await rt.projects.register({ repoPath: await makeRepo(dir, 'other'), name: 'Other project' }, 'test');
const owner = loadOrCreateToken(rt.config.tokenPath);
const server = createHttpServer(rt, { token: owner, defaultHome: join(dir, 'not-default'), uiDir: resolve('packages/ui/dist') });
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
let browser: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;
try {
  const path = `/api/projects/${project.id}/integrations/cloudflare`;
  const request = (url: string, method = 'GET', body?: unknown, authenticated = true) => fetch(base + url, {
    method, headers: { ...(authenticated ? { Authorization: `Bearer ${owner}` } : {}), 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const read = async (id = project.id) => {
    const response = await request(`/api/projects/${id}/integrations/cloudflare`); assert.equal(response.status, 200); return response.json();
  };
  assert.equal((await read()).enabled, false);
  assert.equal((await request(path, 'GET', undefined, false)).status, 401);
  assert.equal((await request(path, 'POST', { enabled: 'yes' })).status, 400);
  assert.equal((await request(path, 'POST', { enabled: true, token: 'must-not-be-stored' })).status, 400);
  assert.equal((await request('/api/projects/unknown/integrations/cloudflare')).status, 404);

  browser = await chromium.launchPersistentContext(join(dir, 'chrome-profile'), { channel: 'chrome', headless: true, viewport: { width: 1440, height: 1000 } });
  await browser.addInitScript(() => { if (!localStorage.getItem('orqestria.locale')) localStorage.setItem('orqestria.locale', 'en'); });
  const page = await browser.newPage();
  await page.goto(base + '/app/#/integrations');
  const tile = page.getByRole('article', { name: 'Cloudflare', exact: true });
  await tile.waitFor(); await page.locator('#cai-splash').waitFor({ state: 'hidden' });
  assert.equal(await tile.getByRole('switch').isChecked(), false);
  await tile.getByRole('link').click();
  const toggle = page.getByRole('switch', { name: /Cloudflare/ });
  await toggle.waitFor();
  const changed = page.waitForResponse(response => response.url().includes('/integrations/cloudflare') && response.request().method() === 'POST');
  await toggle.check(); const saved = await changed; assert.equal(saved.status(), 200);
  const selected = await saved.json();
  assert.equal((await read(selected.projectId)).enabled, true);
  const untouched = selected.projectId === project.id ? other.id : project.id;
  assert.equal((await read(untouched)).enabled, false);
  await page.reload(); await toggle.waitFor(); assert.equal(await toggle.isChecked(), true);
  await page.getByRole('button', { name: 'Connect Cloudflare', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('[data-field="url"]').waitFor();
  await page.waitForFunction(() => (document.querySelector('[data-field="url"]') as HTMLInputElement)?.value === 'https://mcp.cloudflare.com/mcp');
  assert.match(await dialog.locator('[data-field="name"]').inputValue(), /^orqestria-cloudflare-[a-f0-9]{12}$/);
  assert.equal(await dialog.locator('.int-mcpi__preset-select').inputValue(), 'cloudflare');
  await page.screenshot({ path: join(dir, 'preset.png'), fullPage: true });
  await page.keyboard.press('Escape');
  for (const [locale, label] of [['en', 'Connect Cloudflare'], ['hu', 'Cloudflare csatlakoztatása'], ['de', 'Cloudflare verbinden']] as const) {
    await page.evaluate(value => localStorage.setItem('orqestria.locale', value), locale);
    await page.setViewportSize(locale === 'en' ? { width: 1440, height: 1000 } : { width: 390, height: 844 });
    await page.reload(); await page.getByRole('button', { name: label, exact: true }).waitFor();
    await page.locator('#cai-splash').waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: join(dir, `${locale}.png`), fullPage: true });
  }
  const off = page.waitForResponse(response => response.url().includes('/integrations/cloudflare') && response.request().method() === 'POST');
  await toggle.uncheck(); assert.equal((await off).status(), 200);
  assert.equal((await read(selected.projectId)).enabled, false);
  assert.equal(commands, 0);
  const report = { result: 'passed', defaultOff: true, projectIsolation: true, uiTogglePersisted: true, invalidInputRefused: true, unauthenticatedRefused: true, officialPreset: true, installedOrAuthenticated: false, cloudflareResourceCalls: 0, locales: ['en', 'hu', 'de'], mobileNoOverflow: true, fixturePreserved: dir };
  writeFileSync(join(dir, 'verification.json'), JSON.stringify(report, null, 2));
  process.stdout.write(JSON.stringify({ result: 'passed', report: join(dir, 'verification.json') }) + '\n');
} catch (error) {
  const page = browser?.pages().at(-1);
  if (page) {
    await page.screenshot({ path: join(dir, 'failure.png'), fullPage: true });
    writeFileSync(join(dir, 'failure.txt'), `${page.url()}\n${await page.locator('body').innerText()}`);
  }
  process.stderr.write(`Preserved fixture: ${dir}\n`);
  throw error;
} finally {
  await browser?.close(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); rt.close();
}

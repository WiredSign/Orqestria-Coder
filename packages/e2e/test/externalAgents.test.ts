import { afterAll, beforeAll, expect, it } from 'vitest';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { chromium, type Browser, type Page } from 'playwright-core';
import { createHttpServer } from '../../server/src/http.ts';
import { makeRuntime, makeRepo, scratchDir } from '../../server/test/helpers.ts';
import type { Runtime } from '../../server/src/runtime.ts';

let app: { url: string; projectId: string; page: Page }, rt: Runtime, server: Server, browser: Browser;
beforeAll(async () => {
  const dir = scratchDir(); rt = makeRuntime(dir);
  const project = await rt.projects.registerExisting({ repoPath: await makeRepo(dir), name: 'External agent browser test' }, 'test');
  const stamp = new Date().toISOString();
  rt.db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('setup.completedAt', JSON.stringify(stamp), stamp);
  server = createHttpServer(rt, { token: 'browser-test-owner', uiDir: join(import.meta.dirname, '../../ui/dist') });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  const pairing = await fetch(url + '/api/owner-session', { method: 'POST', headers: { Authorization: 'Bearer browser-test-owner', 'Content-Type': 'application/json' }, body: '{}' });
  const { path } = await pairing.json() as { path: string };
  await page.goto(url + path + '#/external-agents');
  app = { url, projectId: project.id, page };
});
afterAll(async () => {
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  rt?.close();
  // Retain the fixture database under the repository's no-destruction rule.
});
it('connects an external agent from Settings and revokes its access', async () => {
  await app.page.locator('.external-settings').waitFor({ state: 'visible' });
  const page = app.page;
  expect(await page.locator('#nav-external-agents').getAttribute('href')).toBe('#/external-agents');
  expect(await page.locator('.external-settings').innerText()).toContain(`${app.url}/api/external/mcp`);
  expect(await page.locator('.external-settings').innerText()).toContain('orqestria agent watch');
  await page.locator(`.external-settings input[value="${app.projectId}"]`).check();
  await page.getByRole('button', { name: 'Create connection token', exact: true }).click();
  await page.getByText('Connection token is active', { exact: true }).waitFor();
  const token = (await page.locator('.external-code').filter({ has: page.getByRole('heading', { name: 'Connection token', exact: true }) }).locator('code').textContent())!;
  expect(token).toMatch(/^oq_ext_/);
  const response = await fetch(app.url + '/api/external/mcp', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_projects', arguments: {} } }) });
  const body = await response.json() as { result: { structuredContent: { projects: Array<{ id: string }> } } };
  expect(body.result.structuredContent.projects.map(project => project.id)).toEqual([app.projectId]);
  await page.getByRole('button', { name: 'Revoke connection', exact: true }).click();
  await page.getByText('No active connection token', { exact: true }).waitFor();
  expect(await page.locator('.external-settings').innerText()).not.toContain(token);
  expect((await fetch(app.url + '/api/external/mcp', { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
  await page.screenshot({ path: join(import.meta.dirname, '../../../.scratch/external-agents-settings.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

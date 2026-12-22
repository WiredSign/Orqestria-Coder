/** Real repository state, HTTP and built UI; no providers, release, or user data. */
import { writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { git } from '../../server/src/git.ts';
import { createHttpServer } from '../../server/src/http.ts';
import type { Runtime } from '../../server/src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../../server/test/helpers.ts';

let dir: string, rt: Runtime, server: Server, browser: Browser, page: Page, origin: string, projectId: string, otherId: string;
let blockedId: string;
const errors: string[] = [];
beforeAll(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { skillHomeDir: join(dir, 'skills'), setup: { home: dir } });
  const repo = await makeRepo(dir);
  projectId = (await rt.projects.register({ repoPath: repo, name: 'Állapotjelző próba' }, 'test')).id;
  otherId = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other'), name: 'Másik projekt' }, 'test')).id;
  for (const [index, title] of ['Biztonsági javítás', 'Adatbázis-módosítás', 'Dokumentáció'].entries()) {
    const item = rt.workItems.create({ projectId, type: 'subtask', title }, 'test');
    const wt = await rt.worktrees.create(item.id, { actor: 'test' });
    writeFileSync(join(wt.path, 'change.txt'), title);
    await git(wt.path, ['add', 'change.txt']);
    await git(wt.path, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', title]);
    if (index === 0) { blockedId = item.id; rt.db.prepare("UPDATE work_items SET state = 'blocked' WHERE id = ?").run(item.id); }
  }
  writeFileSync(join(repo, 'draft.txt'), 'draft');
  server = createHttpServer(rt, { token: 'git-status-browser-fixture', uiDir: resolve('../ui/dist') });
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'hu-HU', reducedMotion: 'reduce' });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await context.addInitScript((id: string) => {
    localStorage.setItem('orqestria.locale', 'hu');
    localStorage.setItem('orqestria.project', id);
  }, projectId);
  page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on('pageerror', error => errors.push(error.message));
});

afterAll(async () => {
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  if (rt) { rt.chat.stop(); await rt.chat.idle(); rt.close(); }
  if (dir) cleanup(dir);
});

it('keeps red above blue, opens the details by keyboard, fits a narrow screen and resets on project switch', async () => {
  await page.goto(`${origin}/#/board`);
  const trigger = page.locator('.git-status > button');
  const red = page.locator('.git-status__badge[data-tone="red"]');
  const blue = page.locator('.git-status__badge[data-tone="blue"]');
  await expect.poll(() => blue.textContent()).toBe('3');
  expect(await red.textContent()).toBe('1');
  await page.locator('[aria-controls="nav-group-project"]').click();
  expect(await page.locator('#nav-git').isVisible()).toBe(true);
  expect(await page.locator('#nav-git [data-tone="blue"]').innerText()).toMatch(/^3/);
  expect(await page.locator('#nav-git [data-tone="red"]').innerText()).toMatch(/^1/);
  const r = (await red.boundingBox())!, b = (await blue.boundingBox())!;
  expect(r.y).toBeLessThan(b.y);
  expect(r.width).toBe(r.height);
  expect(b.width).toBe(b.height);
  await trigger.focus();
  await page.keyboard.press('Enter');
  const menu = page.locator('#git-status-menu');
  await expect.poll(() => menu.isVisible()).toBe(true);
  expect(await menu.locator('[data-count="files"]').innerText()).toBe('1');
  expect(await menu.evaluate(node => node === document.activeElement)).toBe(true);
  await page.evaluate(async () => { await document.fonts.ready; });
  await page.screenshot({ path: '/tmp/orqestria-git-status-desktop.png', fullPage: true });
  await page.keyboard.press('Escape');
  expect(await menu.isVisible()).toBe(false);
  expect(await trigger.evaluate(node => node === document.activeElement)).toBe(true);
  await trigger.click();
  await menu.locator('[data-action="attention"]').click();
  await expect.poll(() => page.url()).toBe(`${origin}/#/git/item/${blockedId}`);
  await page.locator('#nav-board').click();

  await page.setViewportSize({ width: 390, height: 844 });
  await trigger.click();
  const bounds = (await menu.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  await page.screenshot({ path: '/tmp/orqestria-git-status-mobile.png', fullPage: true });
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1440, height: 1000 });
  // Expanding the responsive sidebar uses its own control, just as a person would.
  if (!(await page.locator('#project-switcher button').first().isVisible())) await page.locator('.cai-menu-btn--topbar').click();
  await page.locator('#project-switcher button').first().click();
  await page.locator(`.project-switcher__item[data-project-id="${otherId}"]`).click();
  await expect.poll(() => blue.isVisible()).toBe(false);
  expect(await red.isVisible()).toBe(false);
  await trigger.click();
  await expect.poll(() => menu.locator('[data-count="branches"]').textContent()).toBe('0');
  expect(await menu.innerText()).toContain('Másik projekt');
  expect(errors).toEqual([]);
});

import { mkdirSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type Locator, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { createHttpServer } from '../../server/src/http.ts';
import { seedDefaultTeam } from '../../server/src/defaultTeam.ts';
import { ScriptedBackend } from '../../server/src/execution/backend.ts';
import type { Runtime } from '../../server/src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../../server/test/helpers.ts';

const OUTPUT = resolve('report/project-lead-journey');
let dir: string, rt: Runtime, server: Server, browser: Browser, page: Page, origin: string, projectId: string;
const backend = new ScriptedBackend();
const errors: string[] = [];
const results: Record<string, unknown> = { actualHttpAndBuiltUi: true, externalModelCalls: false };

beforeAll(async () => {
  dir = scratchDir();
  mkdirSync(OUTPUT, { recursive: true });
  mkdirSync(join(dir, 'projects'), { recursive: true });
  rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend, skillHomeDir: join(dir, 'skill-home'), setup: { home: dir } });
  seedDefaultTeam(rt, 'test');
  projectId = (await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Project lead journey' }, 'test')).id;
  rt.chat.recover();
  server = createHttpServer(rt, { token: 'project-lead-browser-fixture', uiDir: resolve('../ui/dist') });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'hu-HU', reducedMotion: 'reduce' });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await context.addInitScript(() => { localStorage.setItem('orqestria.locale', 'hu'); });
  page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on('pageerror', error => errors.push(error.message));
});

afterEach(async test => {
  if (test.task.result?.state === 'fail' && page && !page.isClosed()) {
    await page.screenshot({ path: join(OUTPUT, 'failure.png'), fullPage: true });
    writeFileSync(join(OUTPUT, 'failure.txt'), `${page.url()}\n${await page.locator('body').innerText()}`);
  }
});

afterAll(async () => {
  writeFileSync(join(OUTPUT, 'results.json'), JSON.stringify({ ...results, errors, backendCalls: backend.calls.length }, null, 2));
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  if (rt) { rt.chat.stop(); await rt.chat.idle(); rt.close(); }
  if (dir) cleanup(dir);
});

async function open(route: string) {
  await page.goto(`${origin}/?load=${Date.now()}#/${route}`);
  await page.locator('.project-lead [data-lead-agent]').waitFor();
}
async function capture(name: string) {
  await page.evaluate(async () => { await document.fonts.ready; });
  await page.screenshot({ path: join(OUTPUT, `${name}.png`), fullPage: await page.locator('dialog[open]').count() === 0 });
}

async function chooseAgent(scope: Page | Locator, agent: { id: string; name: string }) {
  const picker = scope.locator('[data-lead-agent]');
  await picker.locator('.skill-add-button').click();
  await picker.locator('input[type="search"]').fill(agent.name);
  // Substring search for Leo also legitimately matches Cleo in the default team.
  const matches = picker.locator('.skill-picker-agent:visible');
  expect(await matches.count()).toBeGreaterThan(0);
  for (const text of await matches.allTextContents()) expect(text.toLowerCase()).toContain(agent.name.toLowerCase());
  expect(await picker.locator(`.skill-picker-agent:has(input[type="radio"][value="${agent.id}"])`).isVisible()).toBe(true);
  expect(backend.calls).toHaveLength(0);
  await picker.locator(`.skill-picker-agent:has(input[type="radio"][value="${agent.id}"])`).click();
  expect(await picker.locator('input[type="radio"]:checked').count()).toBe(1);
  expect(await picker.locator('.skill-agent-chip__name').innerText()).toBe(agent.name);
  expect(await picker.locator('.skill-picker-panel').isVisible()).toBe(false);
}

async function selectedAgent(scope: Page | Locator) {
  const selected = scope.locator('[data-lead-agent] input[type="radio"]:checked');
  return await selected.count() ? selected.inputValue() : null;
}

it('shares the lead and mandate across both pages, replaces and removes it without model calls', async () => {
  const orion = rt.agents.list().find(agent => agent.name === 'Orion')!;
  const leo = rt.agents.list().find(agent => agent.name === 'Leo')!;
  const mandate = '# Projektmegbízás\n\nA kész eredményt ellenőrzött linkkel és kipróbálási lépésekkel add át.';
  await open('project-skills');
  await chooseAgent(page, orion);
  expect(rt.projectLead.get(projectId).policy.agentId).toBeNull();
  await page.locator('[data-action="save-lead"]').click();
  await expect.poll(() => rt.projectLead.get(projectId).policy.agentId).toBe(orion.id);
  await capture('agents-desktop');

  await open('roadmap');
  expect(await selectedAgent(page)).toBe(orion.id);
  await page.locator('[data-lead-instructions]').fill(mandate);
  const beforeSavePage = (await page.locator('.rm-page').elementHandle())!;
  expect(beforeSavePage).not.toBeNull();
  await page.locator('[data-action="save-lead"]').click();
  await expect.poll(() => rt.projectLead.get(projectId).policy.instructions).toBe(mandate);
  // Persistence precedes the SSE redraw: interact only after the old page was replaced.
  await page.waitForFunction(node => !node.isConnected, beforeSavePage);
  await beforeSavePage.dispose();
  await page.locator('.project-lead [data-lead-agent] .skill-add-button:enabled').waitFor();
  await capture('roadmap-desktop');
  await page.locator('[data-lead-agent] .skill-add-button').click();
  await page.locator('[data-lead-agent] input[type="search"]').fill('leo');
  await capture('roadmap-search-desktop');
  expect(await selectedAgent(page)).toBe(orion.id);
  expect(rt.projectLead.get(projectId).policy.agentId).toBe(orion.id);
  await page.locator('[data-lead-agent] .skill-add-button').click();

  await page.setViewportSize({ width: 390, height: 844 });
  await chooseAgent(page, leo);
  expect(rt.projectLead.get(projectId).policy.agentId).toBe(orion.id);
  await page.locator('[data-lead-autonomy]').selectOption('approval');
  await page.locator('[data-action="save-lead"]').click();
  await expect.poll(() => rt.projectLead.get(projectId).policy.agentId).toBe(leo.id);
  await page.reload();
  await page.locator('[data-lead-instructions]').waitFor();
  expect(await page.locator('[data-lead-instructions]').inputValue()).toBe(mandate);
  expect(await page.locator('[data-lead-autonomy]').inputValue()).toBe('approval');
  await capture('roadmap-mobile');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await open('project-skills');
  expect(await selectedAgent(page)).toBe(leo.id);
  await page.locator('[data-lead-agent] .skill-agent-chip__remove').click();
  expect(await selectedAgent(page)).toBeNull();
  expect(rt.projectLead.get(projectId).policy.agentId).toBe(leo.id);
  await page.locator('[data-action="save-lead"]').click();
  await expect.poll(() => rt.projectLead.get(projectId).policy.agentId).toBe(null);
  await page.reload();
  await page.locator('[data-lead-agent]').waitFor();
  expect(await selectedAgent(page)).toBeNull();
  expect(rt.projectLead.get(projectId).policy.instructions).toBe(mandate);
  await capture('agents-disabled-mobile');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  for (let pass = 0; pass < 5; pass++) await rt.chat.supervise();
  expect(backend.calls).toHaveLength(0);
  expect(errors).toEqual([]);
  Object.assign(results, { searchableSingleAgentPicker: true, draftUntilSave: true, sharedPersistence: true, mandateReload: true, replacement: true, removal: true, healthyChecks: 5, healthyModelCalls: 0, mobileOverflow: false });
});

it('preselects existing Orion at creation and persists an explicit opt-out', async () => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const orion = rt.agents.list().find(agent => agent.name === 'Orion')!;
  for (const optedOut of [false, true]) {
    await page.goto(`${origin}/?load=${Date.now()}#/project-skills`);
    await page.locator('#project-switcher button').first().click();
    await page.locator('.project-switcher__new button').click();
    const dialog = page.locator('#project-dialog[open]');
    await dialog.locator('[data-lead-agent]').waitFor();
    await expect.poll(() => selectedAgent(dialog)).toBe(orion.id);
    expect(await dialog.locator('[data-lead-autonomy]').inputValue()).toBe('autonomous');
    const name = optedOut ? 'Project without lead' : 'Project with default Orion';
    await dialog.locator('#project-name').fill(name);
    await dialog.locator('#project-location').fill(join(dir, 'projects'));
    if (optedOut) {
      await dialog.locator('[data-lead-agent] .skill-agent-chip__remove').click();
      await page.setViewportSize({ width: 390, height: 844 });
      await dialog.locator('.project-lead').scrollIntoViewIfNeeded();
      await capture('create-optout-mobile');
    } else await capture('create-orion-desktop');
    await dialog.locator('button[type="submit"]').click();
    await dialog.waitFor({ state: 'hidden' });
    const created = rt.projects.list().find(project => project.name === name)!;
    expect(created).toBeDefined();
    expect(rt.projectLead.get(created.id)).toMatchObject({ configured: true, policy: { agentId: optedOut ? null : orion.id, autonomy: 'autonomous' } });
    expect(backend.calls).toHaveLength(0);
  }
  expect(errors).toEqual([]);
  Object.assign(results, { creationDefaultOrion: true, creationOptout: true });
});

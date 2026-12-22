/** Real HTTP, built UI and isolated runtime; no model or provider calls. */
import { writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { seedDefaultTeam } from '../../server/src/defaultTeam.ts';
import { ScriptedBackend } from '../../server/src/execution/backend.ts';
import { createHttpServer } from '../../server/src/http.ts';
import type { Runtime } from '../../server/src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../../server/test/helpers.ts';

let dir: string, rt: Runtime, server: Server, browser: Browser, page: Page, origin: string;
let projectId: string, otherProjectId: string;
const backend = new ScriptedBackend();
const errors: string[] = [];
const agents: Record<string, string> = {};
const cards: Record<string, string> = {};
const visibleCards = '.kanban-cards > .kanban-card:not([hidden])';

function createCard(title: string, lead?: string, reviewers: string[] = [], inProject = projectId): string {
  const item = rt.workItems.create({ projectId: inProject, type: 'task', title, preferredLeadAgentId: lead }, 'test');
  if (reviewers.length) rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: lead, reviewerAgentIds: reviewers } }, 'test');
  return item.id;
}

beforeAll(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend, skillHomeDir: join(dir, 'skill-home'), setup: { home: dir } });
  seedDefaultTeam(rt, 'test');
  for (const name of ['Orion', 'Leo', 'Aria', 'Cleo']) agents[name] = rt.agents.list().find(agent => agent.name === name)!.id;
  projectId = (await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Ügynökszűrő próba' }, 'test')).id;
  otherProjectId = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other'), name: 'Másik projekt' }, 'test')).id;
  cards.shared = createCard('Felületterv és ellenőrzés', agents.Orion, [agents.Aria!]);
  cards.leo = createCard('API megvalósítása', agents.Leo);
  cards.unassigned = createCard('Még kiosztatlan feladat');
  const archived = createCard('Archivált dokumentáció', agents.Cleo);
  rt.workItems.archive(archived, 'test');
  cards.otherOrion = createCard('Másik projekt tervezése', agents.Orion, [], otherProjectId);
  cards.otherLeo = createCard('Másik projekt fejlesztése', agents.Leo, [], otherProjectId);

  server = createHttpServer(rt, { token: 'board-agent-filter-browser-fixture', uiDir: resolve('../ui/dist') });
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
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

afterEach(async test => {
  if (test.task.result?.state === 'fail' && page && !page.isClosed()) {
    await page.screenshot({ path: '/tmp/orqestria-board-agent-filter-failure.png', fullPage: true });
    writeFileSync('/tmp/orqestria-board-agent-filter-failure.txt', `${page.url()}\n${await page.locator('body').innerText()}`);
  }
});

afterAll(async () => {
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  if (rt) { rt.chat.stop(); await rt.chat.idle(); rt.close(); }
  if (dir) cleanup(dir);
});

const filter = (name: string) => page.locator(`.board-agent-filter [data-filter-agent="${agents[name]}"]`);

async function expectVisible(ids: string[]) {
  await expect.poll(async () => (await page.locator(visibleCards).evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.taskId!))).sort()).toEqual([...ids].sort());
  // Column totals and empty states must describe the filtered view, including columns with no match.
  expect(await page.locator('.kanban-column').evaluateAll(columns => columns.every(column => {
    const count = column.querySelectorAll('.kanban-cards > .kanban-card:not([hidden])').length;
    return Number(column.querySelector('.kanban-column-count')?.textContent) === count;
  }))).toBe(true);
}

async function capture(name: string) {
  await page.evaluate(async () => { await document.fonts.ready; });
  await page.screenshot({ path: `/tmp/orqestria-board-agent-filter-${name}.png`, fullPage: true });
}

it('filters by involved agents, follows live assignments and resets on project switches on desktop and mobile', async () => {
  await page.goto(`${origin}/#/board`);
  await page.locator('.board-agent-filter').waitFor();
  await expectVisible([cards.shared!, cards.leo!, cards.unassigned!]);
  const roster = await page.locator('.board-agent-filter [data-filter-agent]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-filter-agent')));
  expect(roster.sort()).toEqual([agents.Orion, agents.Leo, agents.Aria].sort());
  expect(await filter('Cleo').count()).toBe(0);
  expect(await page.locator('.board-agent-filter [aria-pressed="true"]').count()).toBe(0);
  await capture('desktop-all');

  await filter('Orion').click();
  await expectVisible([cards.shared!]);
  expect(await filter('Orion').getAttribute('aria-pressed')).toBe('true');
  expect(await page.locator('.board-agent-filter .is-muted').count()).toBe(2);
  await capture('desktop-filtered');

  // Reviewer involvement counts too, and choosing another avatar replaces the active choice.
  await filter('Aria').click();
  await expectVisible([cards.shared!]);
  expect(await filter('Orion').getAttribute('aria-pressed')).toBe('false');
  expect(await filter('Aria').getAttribute('aria-pressed')).toBe('true');
  await filter('Leo').focus();
  await page.keyboard.press('Enter');
  await expectVisible([cards.leo!]);
  expect(await filter('Leo').getAttribute('aria-pressed')).toBe('true');
  await page.keyboard.press('Enter');
  await expectVisible([cards.shared!, cards.leo!, cards.unassigned!]);
  expect(await page.locator('.board-agent-filter .is-muted').count()).toBe(0);

  await filter('Orion').click();
  cards.liveMatch = createCard('Új tervezési feladat', agents.Orion);
  cards.liveOther = createCard('Új fejlesztési feladat', agents.Leo);
  await expect.poll(() => page.locator('.kanban-cards > .kanban-card').count()).toBe(5);
  await expectVisible([cards.shared!, cards.liveMatch!]);
  rt.workItems.update(cards.leo!, { allocation: { mode: 'manual', leadAgentId: agents.Leo, reviewerAgentIds: [agents.Orion!] } }, 'test');
  await expectVisible([cards.shared!, cards.liveMatch!, cards.leo!]);
  expect(await filter('Orion').getAttribute('aria-pressed')).toBe('true');

  // A settings event rebuilds the board controller from an HTTP snapshot of the same project.
  rt.boardSettings.save(projectId, { reviewColumn: true }, 'test');
  await page.locator('.kanban-column[data-column-id="review"]').waitFor();
  await expectVisible([cards.shared!, cards.liveMatch!, cards.leo!]);
  expect(await filter('Orion').getAttribute('aria-pressed')).toBe('true');

  await page.setViewportSize({ width: 390, height: 844 });
  await capture('mobile-filtered');
  const bounds = await page.locator('.board-agent-filter').boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  await filter('Orion').click();
  await expectVisible([cards.shared!, cards.leo!, cards.unassigned!, cards.liveMatch!, cards.liveOther!]);
  await capture('mobile-all');

  await page.setViewportSize({ width: 1440, height: 1000 });
  await filter('Orion').click();
  await page.goto(`${origin}/#/dashboard`);
  await expect.poll(() => page.locator('.board-agent-filter').isVisible()).toBe(false);
  await page.goto(`${origin}/#/board`);
  await expectVisible([cards.shared!, cards.liveMatch!, cards.leo!]);
  expect(await filter('Orion').getAttribute('aria-pressed')).toBe('true');
  await page.locator('#project-switcher button').first().click();
  await page.locator(`.project-switcher__item[data-project-id="${otherProjectId}"]`).click();
  await expectVisible([cards.otherOrion!, cards.otherLeo!]);
  expect(await page.locator('.board-agent-filter [aria-pressed="true"]').count()).toBe(0);
  expect(await page.locator('.board-agent-filter .is-muted').count()).toBe(0);
  expect(backend.calls).toHaveLength(0);
  expect(errors).toEqual([]);
});

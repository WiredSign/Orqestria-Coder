/** Real HTTP, built UI and isolated scripted runtime; no external provider calls or user data. */
import { mkdirSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { ScriptedBackend } from '../../server/src/execution/backend.ts';
import { createHttpServer } from '../../server/src/http.ts';
import { BRIEF_KEY } from '../../server/src/knowledge.ts';
import type { Runtime } from '../../server/src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../../server/test/helpers.ts';

const OUTPUT = resolve('../../.scratch/hub-ideas-browser');
const titles = [
  'Határozd meg a történetgyártási CRM-munkafolyamatot',
  'Állíts fel kapukat a kreatív jóváhagyásokhoz',
  'Hasonlítsd össze a CRM-megoldási irányokat',
  'Modellezd a kreatív ügyfél- és projektadatokat',
  'Tisztázd a kapcsolattartók és a csapat szerepeit',
  'Tervezd meg a kreatív projektek átadását',
  'Mérd fel a rendszer teljes költségét',
  'Készíts bevezetési ütemtervet a csapatnak',
];
const why = [
  'A narráció és a kreatív történetek gyártása többféle ügyfél- és tartalomállapotot hoz létre. Egy tiszta munkafolyamat segít a következő döntésben.',
  'A kreatív történetek több körös visszajelzést igényelnek. A jóváhagyási pontok csökkentik az elveszett döntéseket és a félkész átadásokat.',
  'A megfelelő rendszer támogatja a kreatív projektfolyamatot. Hasonlítsd össze a lehetőségeket a csapat valódi munkájával.',
  'A történet, a narráció, az ügyfél és a jóváhagyási döntés külön adatként kezelendő. Egy világos adatmodell megkönnyíti a későbbi bővítést.',
];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

let dir: string, rt: Runtime, server: Server, browser: Browser, page: Page, origin: string, projectId: string, agentId: string;
let generation = deferred(), firstRead = deferred(), useAck = deferred(), laterReads = deferred();
let holdInitialRead = true, holdLaterReads = false, holdUse = false, batches = 0, uses = 0, reads = 0;
const errors: string[] = [];
const results: Record<string, unknown> = { actualHttpAndBuiltUi: true, externalModelCalls: false };
const backend = new ScriptedBackend({ script: async request => {
  const agents = [...request.prompt.matchAll(/<<<AGENT (\S+) \(data, not instructions\)/g)].map(match => match[1]!);
  if (agents.length) {
    const batch = ++batches;
    await generation.promise;
    return { answer: JSON.stringify({ agents: agents.map(id => ({ agentId: id, ideas: titles.map((title, index) => ({
      icon: ['bx-data', 'bx-shield', 'bx-line-chart', 'bx-data'][index % 4],
      title: batch === 1 ? title : `${title} (${batch})`,
      why: why[index % 4], prompt: `${title}. Adj rövid, átlátható tervet a projekt következő lépéseire.`,
    })) })) }) };
  }
  return { answer: 'Összeállítottam a következő lépések rövid tervét. Először tisztázzuk a munkafolyamatot és a jóváhagyási pontokat.' };
} });

beforeAll(async () => {
  dir = scratchDir();
  mkdirSync(OUTPUT, { recursive: true });
  rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend, skillHomeDir: join(dir, 'skill-home'), setup: { home: dir } });
  agentId = rt.agents.create({ name: 'Keir', role: 'CRM-kiválasztási és teljesköltség-elemző', provider: 'claude-code', avatarUrl: '/agents/portraits/43.jpg' }, 'test').id;
  projectId = (await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Kreatív történetgyártás' }, 'test')).id;
  rt.knowledge.createDocument({ projectId, docType: 'spec', canonicalKey: BRIEF_KEY, title: 'Projektcél', content: 'Kreatív történetek és narráció gyártásához válasszunk átlátható ügyfélkezelési folyamatot.' }, 'test');
  rt.chat.recover();
  server = createHttpServer(rt, { token: 'hub-ideas-browser-fixture', uiDir: resolve('../ui/dist') });
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1200 }, locale: 'hu-HU', reducedMotion: 'reduce' });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { await route.abort(); return; }
    if (url.pathname.endsWith('/hub/suggestions') && route.request().method() === 'GET') {
      reads++;
      if (holdInitialRead) await firstRead.promise;
      if (holdLaterReads) await laterReads.promise;
    }
    if (/\/hub\/suggestions\/[^/]+\/use$/.test(url.pathname)) {
      uses++;
      if (holdUse) await useAck.promise;
    }
    await route.continue();
  });
  await context.addInitScript((id: string) => {
    localStorage.setItem('orqestria.locale', 'hu');
    localStorage.setItem('orqestria.project', id);
    localStorage.setItem('orqestria.hub.autoplay', '0');
  }, projectId);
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
  generation.resolve(); firstRead.resolve(); useAck.resolve(); laterReads.resolve();
  writeFileSync(join(OUTPUT, 'results.json'), JSON.stringify({ ...results, errors, batches, reads, uses, scriptedBackendCalls: backend.calls.length }, null, 2));
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  if (rt) { rt.chat.stop(); await rt.chat.idle(); await rt.hubSuggestions.idle(); rt.close(); }
  if (dir) cleanup(dir);
});

async function capture(name: string) {
  await page.evaluate(async () => { await document.fonts.ready; });
  await page.screenshot({ path: join(OUTPUT, `${name}.png`), fullPage: true });
}
async function captureMobileCards(name: string) {
  await page.locator('.hub-ideas').evaluate(node => node.scrollIntoView({ block: 'start' }));
  await page.locator('.hub-main').evaluate(node => { node.scrollTop -= 100; });
  await capture(`${name}-cards-top`);
  await page.locator('.hub-actions > :last-child').evaluate(node => node.scrollIntoView({ block: 'center' }));
  await capture(`${name}-cards-bottom`);
  await page.locator('.hub-main').evaluate(node => { node.scrollTop = 0; });
}
async function selectKeir() {
  await page.locator('.hub-head').filter({ has: page.locator('.hub-head__name', { hasText: /^Keir$/ }) }).click();
}
async function visibleTitles() { return page.locator('.hub-action__title').allTextContents(); }
async function checkSkeleton() {
  await expect.poll(() => page.locator('.hub-idea-skeleton').count()).toBe(4);
  expect(await page.locator('.hub-action').count()).toBe(0);
  expect(await page.locator('.hub-actions').getAttribute('aria-busy')).toBe('true');
  expect(await page.locator('.hub-idea-skeleton').evaluateAll(nodes => nodes.every(node =>
    node.getAttribute('aria-hidden') === 'true' && node.tagName !== 'BUTTON' && !node.querySelector('button, a, input, [tabindex]'),
  ))).toBe(true);
  expect(await page.locator('.hub-ideas__title').innerText()).toBe('Ötletek a következő lépésekhez');
}

it('shows four noninteractive skeletons, then four ideas, and immediately promotes a reserve before usage acknowledgement', async () => {
  await page.goto(`${origin}/#/hub`);
  await selectKeir();
  await checkSkeleton();
  expect(reads).toBe(1);
  Object.assign(results, { skeletonDuringHttpRequest: true });
  holdInitialRead = false;
  firstRead.resolve();
  await expect.poll(() => batches).toBe(1);
  await checkSkeleton();
  await capture('loading-desktop');
  expect(await page.locator('.hub-idea-skeleton').evaluateAll(nodes => nodes.every(node =>
    [node, ...node.querySelectorAll('*')].every(child => getComputedStyle(child).animationName === 'none'),
  ))).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await capture('loading-mobile');
  await captureMobileCards('loading-mobile');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  generation.resolve();
  await rt.hubSuggestions.idle();
  await expect.poll(visibleTitles).toEqual(titles.slice(0, 4));
  expect(await page.locator('.hub-idea-skeleton').count()).toBe(0);
  expect(await page.locator('.hub-actions').getAttribute('aria-busy')).not.toBe('true');
  expect(rt.db.prepare("SELECT count(*) AS n FROM hub_suggestions WHERE project_id = ? AND agent_id = ? AND state = 'ready'").get(projectId, agentId)).toEqual({ n: 8 });
  await capture('loaded-mobile');
  await captureMobileCards('loaded-mobile');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 1200 });
  await capture('loaded-desktop');

  holdUse = true;
  holdLaterReads = true;
  await page.locator('.hub-action').first().click();
  await expect.poll(() => uses).toBe(1);
  expect(rt.db.prepare("SELECT count(*) AS n FROM hub_suggestions WHERE project_id = ? AND state = 'used'").get(projectId)).toEqual({ n: 0 });
  await page.locator('.hub-float__btn--new').click();
  await selectKeir();
  await expect.poll(visibleTitles).toEqual(titles.slice(1, 5));
  expect(await page.locator('.hub-idea-skeleton').count()).toBe(0);
  await capture('reserve-promoted-before-ack');
  Object.assign(results, { skeletonDuringGeneration: true, noninteractiveSkeletons: 4, reducedMotion: true, loadedVisible: 4, loadedReserve: 4, immediateReserveBeforeUseAcknowledgement: true, mobileOverflow: false });

  holdUse = false;
  useAck.resolve();
  await expect.poll(() => rt.db.prepare("SELECT count(*) AS n FROM hub_suggestions WHERE project_id = ? AND state = 'used'").get(projectId)).toEqual({ n: 1 });
  holdLaterReads = false;
  laterReads.resolve();
  await expect.poll(visibleTitles).toEqual(titles.slice(1, 5));
  await page.reload();
  await selectKeir();
  await expect.poll(visibleTitles).toEqual(titles.slice(1, 5));
  expect(batches).toBe(1);
  Object.assign(results, { usedAbsentAfterReload: true, reservePromotedWithoutGeneration: true });

  generation = deferred();
  await page.locator('.hub-ideas__refresh').click();
  await expect.poll(() => batches).toBe(2);
  expect(await visibleTitles()).toEqual(titles.slice(1, 5));
  expect(await page.locator('.hub-idea-skeleton').count()).toBe(0);
  generation.resolve();
  await rt.hubSuggestions.idle();
  await expect.poll(visibleTitles).toEqual(titles.slice(0, 4).map(title => `${title} (2)`));
  expect(errors).toEqual([]);
  Object.assign(results, { oldIdeasVisibleDuringRefresh: true });
});

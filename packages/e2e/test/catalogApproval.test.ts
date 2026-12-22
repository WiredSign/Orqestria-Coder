/** Browser regression for website catalog links. Registry responses come from an exported
 * disposable fixture; installation uses the real local HTTP server and catalog service. */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type Locator, type Page } from 'playwright-core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { m, type Locale } from '@orqestria/i18n';
import { createHttpServer } from '../../server/src/http.ts';
import type { Runtime } from '../../server/src/runtime.ts';
import { catalogMetadata, createCatalogFixture } from '../../server/test/catalogFixture.ts';
import { makeRepo, makeRuntime, scratchDir } from '../../server/test/helpers.ts';

const evidence = resolve('../../.scratch/catalog-approval-evidence');
const dirs: string[] = [], runtimes: Runtime[] = [], servers: Server[] = [];
const pageErrors: string[] = [], registryRequests: string[] = [];
const nativeFetch = globalThis.fetch;
let browser: Browser, deepLink: string, packageId: string, packageName: string, packageVersion: string;
let registryFailure = false;

function fixtureRuntime() {
  const dir = scratchDir();
  dirs.push(dir);
  const rt = makeRuntime(dir);
  // A person may finish onboarding before adding a project. Avoid the separate first-run
  // assistant competing for focus when this fixture tests the global library destination.
  const completedAt = '2026-10-25T00:00:00.000Z';
  rt.db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('setup.completedAt', JSON.stringify(completedAt), completedAt);
  runtimes.push(rt);
  return { dir, rt };
}

async function receiver(activeProjectId?: string, rt = fixtureRuntime().rt) {
  const server = createHttpServer(rt, { token: 'catalog-approval-fixture', uiDir: resolve('../ui/dist') });
  servers.push(server);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US', reducedMotion: 'reduce' });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await context.addInitScript(projectId => {
    if (!localStorage.getItem('orqestria.locale')) localStorage.setItem('orqestria.locale', 'en');
    if (projectId) localStorage.setItem('orqestria.project', projectId);
  }, activeProjectId);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on('pageerror', error => pageErrors.push(error.message));
  return { rt, context, page, origin };
}

async function openApproval(page: Page, origin: string) {
  await page.goto(origin + '/' + deepLink);
  await page.locator('#cai-splash').waitFor({ state: 'detached' });
  const dialog = page.locator('dialog.catalog-install-dialog[open]');
  await dialog.getByRole('heading', { name: packageName, exact: true }).waitFor();
  return dialog;
}

async function assertInventory(dialog: Locator, locale: Locale = 'en') {
  const counts = await dialog.locator('.catalog-counts').evaluate(node => {
    const values: Record<string, string | null> = {};
    for (const label of node.querySelectorAll('dt')) values[label.textContent!] = label.nextElementSibling?.textContent ?? null;
    return values;
  });
  expect(counts).toEqual({
    [m.catalog_agents({}, { locale })]: '2',
    [m.catalog_skills({}, { locale })]: '1',
    [m.catalog_count_teams({}, { locale })]: '1',
  });
  const details = dialog.locator('details.catalog-package-details');
  expect(await details.getAttribute('open')).toBeNull();
  expect(await details.textContent()).toContain(packageId);
  expect(await details.textContent()).toContain(packageVersion);
  expect(await dialog.innerText()).not.toContain(packageId);
  expect(await dialog.innerText()).not.toContain(packageVersion);
  expect(await dialog.getByText('Node.js', { exact: true }).count()).toBe(0);
  await details.locator('summary').click();
  expect(await details.getByText(packageId, { exact: true }).isVisible()).toBe(true);
  expect(await details.getByText(packageVersion, { exact: true }).isVisible()).toBe(true);
  await details.locator('summary').click();
  expect(await details.getAttribute('open')).toBeNull();
}

async function capture(page: Page, dialog: Locator, name: string) {
  await page.evaluate(async () => { await document.fonts.ready; });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await dialog.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    return bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight && node.scrollWidth <= node.clientWidth + 1;
  })).toBe(true);
  await page.screenshot({ path: join(evidence, `${name}.png`) });
}

beforeAll(async () => {
  mkdirSync(evidence, { recursive: true });
  const source = fixtureRuntime();
  const fixture = await createCatalogFixture(source.rt, source.dir);
  const bundle = await source.rt.catalog.export({
    kind: 'team', id: fixture.team.id,
    package: { ...catalogMetadata('team'), version: '1.2.3+catalog-approval-fixture', name: 'Business specialists', description: 'Two specialists with one shared skill.' },
  });
  packageId = bundle.package.id;
  packageName = bundle.package.name;
  packageVersion = bundle.package.version;
  deepLink = `#/catalog?package=${bundle.package.id}&version=${encodeURIComponent(packageVersion)}`;
  const body = JSON.stringify(bundle);
  const registryUrl = `https://orqestria.com/api/catalog/packages/${bundle.package.id}/${encodeURIComponent(packageVersion)}`;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === registryUrl || url === `${registryUrl}/download`) {
      registryRequests.push(url);
      if (registryFailure) return Promise.resolve(new Response(null, { status: 404 }));
      return Promise.resolve(new Response(url.endsWith('/download') ? body : JSON.stringify({ sha256: createHash('sha256').update(body).digest('hex') })));
    }
    if (/^http:\/\/127\.0\.0\.1:\d+\//.test(url)) return nativeFetch(input, init);
    throw new Error(`Unexpected external request in disposable catalog test: ${url}`);
  }) as typeof fetch;
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
});

afterAll(async () => {
  writeFileSync(join(evidence, 'results.json'), JSON.stringify({ actualLocalHttp: true, productionRequests: false, registryRequests, pageErrors }, null, 2));
  globalThis.fetch = nativeFetch;
  await browser?.close();
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  }
  for (const rt of runtimes) rt.close();
  // Runtime fixture directories are retained for recovery (AGENTS.md).
});

it('opens the link as a reviewable modal, cancels without installing, and reopens the same link on desktop and mobile', async () => {
  const { rt, page, context, origin } = await receiver();
  const before = { agents: rt.agents.list().length, skills: rt.skills.list().length };
  let dialog = await openApproval(page, origin);
  expect(await dialog.evaluate(node => node.matches(':modal'))).toBe(true);
  await assertInventory(dialog);
  expect(await dialog.getByLabel(m.catalog_destination(), { exact: true }).inputValue()).toBe('');
  expect(await dialog.getByRole('button', { name: m.catalog_install(), exact: true }).isDisabled()).toBe(true);
  expect(rt.catalog.library().installations).toHaveLength(0);
  await capture(page, dialog, 'approval-desktop');
  await page.setViewportSize({ width: 390, height: 844 });
  await capture(page, dialog, 'approval-mobile');
  await dialog.getByRole('checkbox', { name: m.catalog_confirm(), exact: true }).scrollIntoViewIfNeeded();
  await capture(page, dialog, 'approval-mobile-confirmation');
  await dialog.getByRole('button', { name: m.catalog_cancel(), exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  expect(rt.catalog.library().installations).toHaveLength(0);
  expect(rt.agents.list()).toHaveLength(before.agents);
  expect(rt.skills.list()).toHaveLength(before.skills);
  // The native bridge emits hashchange explicitly when the website opens the same URL again.
  await page.evaluate(() => window.dispatchEvent(new HashChangeEvent('hashchange')));
  dialog = page.locator('dialog.catalog-install-dialog[open]');
  await dialog.getByRole('heading', { name: packageName, exact: true }).waitFor();
  await assertInventory(dialog);
  expect(await dialog.getByRole('checkbox', { name: m.catalog_confirm(), exact: true }).isChecked()).toBe(false);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  expect(rt.catalog.library().installations).toHaveLength(0);
  expect(pageErrors).toEqual([]);
  await page.evaluate(() => localStorage.setItem('orqestria.locale', 'hu'));
  await page.reload();
  dialog = page.locator('dialog.catalog-install-dialog[open]');
  await dialog.getByRole('heading', { name: packageName, exact: true }).waitFor();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await capture(page, dialog, 'approval-hu-desktop');
  await page.setViewportSize({ width: 390, height: 844 });
  await capture(page, dialog, 'approval-hu-mobile');
  await dialog.locator('.catalog-install-form input[type="checkbox"]').scrollIntoViewIfNeeded();
  await capture(page, dialog, 'approval-hu-mobile-confirmation');
  await context.close();
});

it('keeps a failed website preview inside a dismissible modal without creating an installation', async () => {
  const { rt, page, context, origin } = await receiver();
  registryFailure = true;
  try {
    await page.goto(origin + '/' + deepLink);
    const dialog = page.locator('dialog.catalog-install-dialog[open]');
    await dialog.getByText(m.srv_catalog_remote_failed(), { exact: true }).waitFor();
    expect(await dialog.evaluate(node => node.matches(':modal'))).toBe(true);
    expect(rt.catalog.library().installations).toHaveLength(0);
    await capture(page, dialog, 'approval-preview-error');
    await dialog.getByRole('button', { name: m.catalog_cancel(), exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    expect(pageErrors).toEqual([]);
  } finally {
    registryFailure = false;
    await context.close();
  }
});

it('requires approval and installs into the explicitly chosen project without replacing its existing team or skills', async () => {
  const target = fixtureRuntime();
  const active = await target.rt.projects.register({ repoPath: await makeRepo(target.dir, 'active-project'), name: 'Currently open project' }, 'test');
  const chosen = await target.rt.projects.register({ repoPath: await makeRepo(target.dir, 'chosen-project'), name: 'Destination project' }, 'test');
  const existingAgent = target.rt.agents.create({ name: 'Existing colleague', role: 'Developer', provider: 'codex' }, 'test');
  const existingSkill = target.rt.skills.importSkill({ name: 'Existing skill', content: '---\nname: existing\ndescription: already available\n---\nKeep this skill.' }, 'test');
  target.rt.skills.activate(chosen.id, [existingSkill.id], 'test');
  const { page, context, origin } = await receiver(active.id, target.rt);
  const installRequests: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/catalog/install' && request.method() === 'POST') installRequests.push(request.postData() ?? '');
  });
  let dialog = await openApproval(page, origin);
  await assertInventory(dialog);
  const destination = dialog.getByLabel(m.catalog_destination(), { exact: true });
  expect(await destination.inputValue()).toBe(active.id);
  await destination.selectOption(chosen.id);
  expect(target.rt.catalog.library().installations).toHaveLength(0);
  expect(target.rt.agents.list()).toHaveLength(1);
  const install = dialog.getByRole('button', { name: m.catalog_install(), exact: true });
  expect(await install.isDisabled()).toBe(true);
  await dialog.getByRole('checkbox', { name: m.catalog_confirm(), exact: true }).check();
  expect(await install.isEnabled()).toBe(true);
  const installed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/catalog/install' && response.request().method() === 'POST');
  await install.click();
  const response = await installed;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toMatchObject({ projectId: chosen.id, confirm: true });
  const installedButton = dialog.getByRole('button', { name: m.catalog_installed(), exact: true });
  await installedButton.waitFor();
  expect(await installedButton.isDisabled()).toBe(true);
  const receipt = target.rt.catalog.library().installations[0]!;
  expect(target.rt.catalog.library().installations).toHaveLength(1);
  const importedAgents = Object.values(receipt.mappedIds.agents), importedSkills = Object.values(receipt.mappedIds.skills);
  expect(importedAgents).toHaveLength(2);
  expect(importedSkills).toHaveLength(1);
  expect(target.rt.agents.listForProject(chosen.id).map(agent => agent.id).sort()).toEqual([existingAgent.id, ...importedAgents].sort());
  expect([...target.rt.skills.activeSkillIds(chosen.id)].sort()).toEqual([existingSkill.id, ...importedSkills].sort());
  expect([...target.rt.skills.activeSkillIds(active.id)]).toEqual([]);
  await capture(page, dialog, 'approval-project-installed');
  expect(installRequests).toHaveLength(1);
  const installedState = () => ({
    library: target.rt.catalog.library(),
    agents: target.rt.agents.list(),
    skills: target.rt.skills.list(),
    chosenAgents: target.rt.agents.listForProject(chosen.id).map(agent => agent.id).sort(),
    chosenSkills: [...target.rt.skills.activeSkillIds(chosen.id)].sort(),
    activeAgents: target.rt.agents.listForProject(active.id).map(agent => agent.id).sort(),
    assignments: target.rt.skills.assignments(),
    activeSkills: [...target.rt.skills.activeSkillIds(active.id)].sort(),
  });
  const beforeReopen = structuredClone(installedState());
  await dialog.getByRole('button', { name: m.common_close(), exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  // The native bridge repeats hashchange for a second click on the same website link.
  await page.evaluate(() => window.dispatchEvent(new HashChangeEvent('hashchange')));
  dialog = page.locator('dialog.catalog-install-dialog[open]');
  await dialog.getByText(m.catalog_installed(), { exact: true }).waitFor();
  await assertInventory(dialog);
  expect(await dialog.locator('form, input[type="checkbox"], select, button[type="submit"]').count()).toBe(0);
  expect(installRequests).toHaveLength(1);
  expect(installedState()).toEqual(beforeReopen);

  // Reopening the installed non-project package is status-only, even while a project is active.
  await page.evaluate(() => localStorage.setItem('orqestria.locale', 'hu'));
  await page.reload();
  dialog = page.locator('dialog.catalog-install-dialog[open]');
  await dialog.getByText(m.catalog_installed({}, { locale: 'hu' }), { exact: true }).waitFor();
  await assertInventory(dialog, 'hu');
  expect(await dialog.locator('form, input[type="checkbox"], select, button[type="submit"]').count()).toBe(0);
  await capture(page, dialog, 'approval-installed-hu-desktop');
  await page.setViewportSize({ width: 390, height: 844 });
  await capture(page, dialog, 'approval-installed-hu-mobile');
  expect(installRequests).toHaveLength(1);
  expect(installedState()).toEqual(beforeReopen);
  expect(pageErrors).toEqual([]);
  await context.close();
});

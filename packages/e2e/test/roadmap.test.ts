/** Roadmap acceptance on the real built UI and scratch runtime; no model or live data. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { BrowserContext } from 'playwright-core';
import { open, startApp, type App } from '../src/harness.ts';

const OUTPUT = resolve('../../.scratch/roadmap-review-evidence');
let app: App;
let context: BrowserContext;
let groupId: string;
let aId: string;
let bId: string;
const results: Record<string, unknown> = {};
const errors: string[] = [];
const row = (id: string) => app.page.locator(`.rm-item[data-id="${id}"] > .rm-row`);
const menu = async (id: string, action: string) => { await row(id).locator('.rm-dots').click(); await app.page.getByRole('menuitem', { name: action, exact: true }).click(); };
const shot = async (name: string) => app.page.screenshot({ path: join(OUTPUT, `${name}.png`) });

beforeAll(async () => {
  mkdirSync(OUTPUT, { recursive: true });
  app = await startApp();
  // The general harness clears localStorage on every load; this context exercises persisted folds.
  context = await app.browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US', reducedMotion: 'reduce' });
  app.page = await context.newPage();
  app.page.on('pageerror', (error) => errors.push(error.message));
  const add = (title: string, parentId: string | null, kind: 'group' | 'page' = 'page') => app.rt.roadmap.createItem({ projectId: app.projectId, parentId, title, kind, committed: true }, 'browser-test');
  groupId = add('Customers', null, 'group').id;
  aId = add('Customer list', groupId).id;
  bId = add('Customer details', groupId).id;
  app.rt.roadmap.addCriterion(app.projectId, aId, 'Saved customers remain after reload', 'browser-test');
  app.rt.roadmap.addCriterion(app.projectId, bId, 'The saved name is shown', 'browser-test');
});

afterAll(async () => {
  writeFileSync(join(OUTPUT, 'browser-results.json'), JSON.stringify({ ...results, pageErrors: errors }, null, 2));
  await context?.close();
  await app?.close();
});

it('renames by keyboard and remembers the collapsed branch across reloads', async () => {
  await open(app, 'roadmap', '.rm-row');
  await row(aId).locator('.rm-title').focus(); await app.page.keyboard.press('Enter');
  await row(aId).locator('.rm-title-field').fill('Customers list'); await app.page.keyboard.press('Enter');
  await app.page.waitForFunction((id) => document.querySelector(`[data-id="${id}"] > .rm-row .rm-title`)?.textContent === 'Customers list', aId);
  expect(app.rt.roadmap.item(app.projectId, aId).title).toBe('Customers list');
  await row(groupId).locator('.rm-chev').focus(); await app.page.keyboard.press('Enter');
  expect(await row(aId).count()).toBe(0);
  await app.page.reload(); await app.page.waitForSelector('.rm-row');
  expect(await row(aId).count()).toBe(0);
  expect(await row(groupId).locator('.rm-chev').getAttribute('aria-expanded')).toBe('false');
  await row(groupId).locator('.rm-chev').press('Enter'); await row(aId).waitFor();
  await shot('desktop-keyboard'); results.keyboardAndPersistence = true;
});

async function dragBefore(dragged: string, target: string): Promise<void> {
  await row(dragged).hover();
  const handle = await row(dragged).locator('.rm-handle').boundingBox();
  const destination = await row(target).boundingBox();
  if (!handle || !destination) throw new Error('The drag rows are not visible');
  await app.page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await app.page.mouse.down();
  await app.page.mouse.move(destination.x + 80, destination.y + 3, { steps: 8 });
  await app.page.mouse.up();
  await app.page.locator('.rm-toast__action').waitFor();
}

it('drags, undoes, and refuses undo after a later rename without losing a draft', async () => {
  await dragBefore(bId, aId);
  expect(app.rt.roadmap.item(app.projectId, bId).position).toBe(0);
  await shot('drag-undo-offered');
  await app.page.getByRole('button', { name: 'Undo', exact: true }).click();
  await app.page.waitForFunction(() => document.querySelector('.rm-toast__text')?.textContent === 'Undone.');
  expect(app.rt.roadmap.item(app.projectId, bId).position).toBe(1);

  await dragBefore(bId, aId);
  // The real API is changed by another writer while the toast is present, without ten-second click races.
  const current = app.rt.roadmap.item(app.projectId, bId);
  app.rt.roadmap.updateItem(app.projectId, bId, { title: 'Customer profile', expectedVersion: current.version }, 'concurrent-writer');
  await menu(aId, 'Details');
  const note = app.page.locator(`[data-id="${aId}"] .rm-details__new-note textarea`);
  await note.fill('Keep this draft through the undo refusal');
  await app.page.getByRole('button', { name: 'Undo', exact: true }).click();
  await app.page.waitForFunction(() => document.querySelector('.rm-toast__text')?.textContent?.includes('cannot be undone'));
  expect(await note.inputValue()).toBe('Keep this draft through the undo refusal');
  expect(app.rt.roadmap.item(app.projectId, bId).title).toBe('Customer profile');
  await shot('undo-refused-draft-preserved');
  await note.fill('');
  results.dragUndoAndRefusal = true;
});

it('links existing work and asks before confirming the whole subtree', async () => {
  await open(app, 'roadmap', '.rm-row');
  await menu(aId, 'Details');
  const details = app.page.locator(`[data-id="${aId}"] > .rm-details-slot`);
  await details.getByRole('button', { name: 'Link existing work', exact: true }).click();
  await details.getByRole('combobox', { name: 'Work to link' }).selectOption(app.ids.backlog!);
  await details.getByRole('button', { name: 'Link', exact: true }).click();
  await details.getByRole('button', { name: 'Compare cache stores', exact: true }).waitFor();
  expect(app.rt.roadmap.links(app.projectId).some((link) => link.itemId === aId && link.workItemId === app.ids.backlog)).toBe(true);
  await menu(groupId, 'I tried it, it works');
  const dialog = app.page.getByRole('alertdialog');
  expect(await dialog.innerText()).toContain('2 criteria');
  expect(app.rt.roadmapEvidence.verifications(app.projectId)).toHaveLength(0);
  await shot('confirm-subtree-count');
  await dialog.getByRole('button', { name: 'I tried it, it works', exact: true }).click();
  await app.page.waitForFunction(() => document.querySelector('.rm-strip__title')?.textContent?.includes('100%'));
  expect(app.rt.roadmapEvidence.verifications(app.projectId)).toHaveLength(2);
  results.manualLinkAndConfirmation = true;
});

it('keeps basic operations available at 375 pixels without horizontal scrolling', async () => {
  await app.page.setViewportSize({ width: 375, height: 812 });
  await open(app, 'roadmap', '.rm-row');
  const size = await app.page.evaluate(() => ({ viewport: innerWidth, width: document.documentElement.scrollWidth }));
  expect(size.width).toBeLessThanOrEqual(size.viewport);
  expect(await row(aId).locator('.rm-mini__pct').isVisible()).toBe(true);
  expect(await row(aId).locator('.rm-handle').isVisible()).toBe(false);
  await menu(aId, 'Move…');
  expect(await app.page.getByRole('dialog').isVisible()).toBe(true);
  await app.page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await shot('mobile-375'); results.mobile = size;
});

it('renders only open branches of a 500-part plan and still supports keyboard editing', async () => {
  await app.page.setViewportSize({ width: 1440, height: 900 });
  const mains: string[] = [];
  for (let a = 0; a < 50; a++) {
    const main = app.rt.roadmap.createItem({ projectId: app.projectId, parentId: null, title: `Scale main ${a}`, kind: 'group', committed: true }, 'browser-test'); mains.push(main.id);
    for (let b = 0; b < 3; b++) {
      const child = app.rt.roadmap.createItem({ projectId: app.projectId, parentId: main.id, title: `Scale page ${a}.${b}`, kind: 'page', committed: true }, 'browser-test');
      for (let c = 0; c < 2; c++) app.rt.roadmap.createItem({ projectId: app.projectId, parentId: child.id, title: `Scale feature ${a}.${b}.${c}`, committed: true }, 'browser-test');
    }
  }
  await app.page.evaluate(({ projectId, ids }) => localStorage.setItem(`orqestria.roadmap.open.${projectId}`, JSON.stringify(ids)), { projectId: app.projectId, ids: mains });
  const started = performance.now();
  await open(app, 'roadmap', '.rm-row');
  const loadMs = performance.now() - started;
  expect(app.rt.roadmap.items(app.projectId)).toHaveLength(503);
  expect(await app.page.locator('.rm-row').count()).toBe(201);
  await row(mains[0]!).locator('.rm-title').press('Enter');
  await row(mains[0]!).locator('.rm-title-field').fill('Scale main edited');
  await app.page.keyboard.press('Enter');
  await app.page.waitForFunction((id) => document.querySelector(`[data-id="${id}"] > .rm-row .rm-title`)?.textContent === 'Scale main edited', mains[0]!);
  expect(app.rt.roadmap.item(app.projectId, mains[0]!).title).toBe('Scale main edited');
  await shot('scale-503-parts'); results.scale = { parts: 503, renderedRows: 201, loadMs };
  expect(errors).toEqual([]);
});

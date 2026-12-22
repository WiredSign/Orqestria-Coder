import { afterEach, expect, it, vi } from 'vitest';
import { createFeatureDemo } from '../feature-demo/scene';
afterEach(() => { document.body.replaceChildren(); localStorage.clear(); vi.restoreAllMocks(); });
it('uses the real GitPage for expansion, selection and diff without network', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Demo must stay offline'));
  const demo = await createFeatureDemo(document.body);
  expect(document.querySelector('.git-toolbar')).not.toBeNull();
  expect(document.querySelectorAll('.git-row--development')).toHaveLength(1);
  await demo.show(1);
  expect(document.querySelectorAll('.git-row').length).toBeGreaterThan(3);
  await demo.show(2);
  expect(document.querySelector('.git-files__list')?.textContent).toContain('booking.ts');
  await demo.show(3);
  expect(document.querySelector('.git-files__diff')?.textContent).toContain('slot.isOpen');
  await demo.show(0);
  expect(document.querySelector('.git-files__diff')?.textContent ?? '').not.toContain('slot.isOpen');
  expect(fetch).not.toHaveBeenCalled();
  demo.destroy();
});

it('shows bundled agent portraits in the real Git view', async () => {
  const demo = await createFeatureDemo(document.body);
  await demo.show(2);
  expect(document.querySelector('img[src*="orion.webp"]')).not.toBeNull();
  demo.destroy();
});

it('moves the sample task through the real board columns and restores the initial state', async () => {
  const { createBoardDemo } = await import('../feature-demo/boardScene');
  const demo = await createBoardDemo(document.body, () => true);
  const state = () => document.querySelector('[data-task-id="demo-booking"]')?.closest('.kanban-column')?.getAttribute('data-column-id');
  expect(state()).toBe('ready');
  for (const [phase, column] of [[1, 'running'], [2, 'validating'], [3, 'done']] as const) {
    await demo.show(phase);
    expect(state()).toBe(column);
    expect(document.querySelector('img[src*="orion.webp"]')).not.toBeNull();
  }
  await demo.show(0);
  expect(state()).toBe('ready');
  demo.destroy();
});

it('shows the real Roadmap goal, parts, criteria and verified progress offline', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Offline demo'));
  const { createRoadmapDemo } = await import('../feature-demo/roadmapScene');
  const demo = await createRoadmapDemo(document.body);
  expect(document.querySelector('.rm-goal__text')?.textContent).toBeTruthy();
  await demo.show(1);
  expect(document.querySelectorAll('.rm-title').length).toBeGreaterThan(2);
  await demo.show(2);
  expect(document.querySelector('.rm-details-slot')?.textContent).toContain('available');
  await demo.show(3);
  expect(document.querySelector('.rm-strip')?.textContent).toContain('100');
  await demo.show(0);
  expect(document.querySelector('.rm-strip')?.textContent).not.toContain('100');
  expect(fetch).not.toHaveBeenCalled();
  demo.destroy();
});

it('uses the real knowledge list, search, document reader and revision comparison offline', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Offline demo'));
  const { createKnowledgeDemo } = await import('../feature-demo/knowledgeScene');
  const demo = await createKnowledgeDemo(document.body);
  expect(document.querySelectorAll('.kb-row')).toHaveLength(3);
  await demo.show(1);
  expect(document.querySelectorAll('.kb-row')).toHaveLength(1);
  await demo.show(2);
  expect(document.querySelector('.kb-doc__body')?.textContent).toContain('Orion');
  await demo.show(3);
  expect(document.querySelector('.kb-diff .diff__add')).not.toBeNull();
  await demo.show(0);
  expect(document.querySelectorAll('.kb-row')).toHaveLength(3);
  expect(fetch).not.toHaveBeenCalled();
  demo.destroy();
});

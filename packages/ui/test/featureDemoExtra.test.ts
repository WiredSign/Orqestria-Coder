import { afterEach, expect, it, vi } from 'vitest';
import { createHubDemo, createSkillsDemo, createSecurityDemo, createPublishDemo, createStatusDemo } from '../feature-demo/extraScenes';
afterEach(() => { document.body.replaceChildren(); localStorage.clear(); vi.restoreAllMocks(); });
const cases = [
  ['hub', createHubDemo, '.hub'],
  ['skills', createSkillsDemo, '.kb-list'],
  ['security', createSecurityDemo, '.sec-page'],
  ['publish', createPublishDemo, '.pub-cards'],
  ['status', createStatusDemo, '.ps-page'],
] as const;
for (const [name, create, selector] of cases) it(`${name}: renders four distinct real UI scenes offline and restores the first`, async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network'));
  const demo = await create(document.body);
  expect(document.querySelector(selector)).not.toBeNull();
  const snapshot = () => document.body.textContent + ':' + document.querySelectorAll('details[open]').length;
  const initial = snapshot();
  const scenes = new Set([initial]);
  for (const phase of [1, 2, 3]) { await demo.show(phase); scenes.add(snapshot()); }
  expect(scenes.size).toBe(4);
  if (name === 'hub') {
    expect(document.querySelector('img[src*="maya.webp"]')).not.toBeNull();
    expect(document.body.textContent).toContain('concurrent bookings');
  }
  if (name === 'skills') expect(document.querySelector('.assign-list')?.textContent).toContain('Maya');
  if (name === 'security') expect(document.querySelectorAll('.sec-finding-card[data-status="resolved"]')).toHaveLength(2);
  if (name === 'publish') expect(document.querySelector('a[href="https://booking.example.com"]')).not.toBeNull();
  if (name === 'status') expect(document.querySelectorAll('[data-source="application"] .ps-metric').length).toBeGreaterThanOrEqual(3);
  await demo.show(0);
  expect(snapshot()).toBe(initial);
  expect(fetch).not.toHaveBeenCalled();
  demo.destroy();
});

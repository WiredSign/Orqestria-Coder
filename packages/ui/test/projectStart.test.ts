import { m } from '@orqestria/i18n';
import { afterEach, expect, it } from 'vitest';
import { openProjectStart } from '../app/projectStart';
import type { OrqestriaClient } from '../src/client/api';
afterEach(() => { document.body.replaceChildren(); });
it('chooses the creation method before showing the manual form', () => {
  openProjectStart({ setupState: async () => ({platform: 'linux', templates: []}) } as unknown as OrqestriaClient, () => {});
  expect(document.querySelector('#project-dialog')).toBeNull();
  expect(document.querySelector('[data-start-cortex]')).not.toBeNull();
  expect(document.querySelector('[data-start-voice]')).not.toBeNull();
  expect(document.querySelector('[data-start-manual]')).not.toBeNull();
  expect(document.querySelector('[data-start-existing]')).not.toBeNull();
});

it.each([
  [[{ provider: 'claude-code', installed: true, auth: { state: 'logged_in' } }], true],
  [[{ provider: 'claude-code', installed: true, auth: { state: 'logged_in' } }, { provider: 'codex', installed: true, auth: { state: 'logged_out' } }], true],
  [[{ provider: 'codex', installed: true, auth: { state: 'logged_in' } }], false],
  [[{ provider: 'antigravity', installed: true, auth: { state: 'logged_in' } }], false],
])('offers talking it through only when a CLI that can speak is ready (%j)', async (health, disabled) => {
  openProjectStart({ setupState: async () => ({ platform: 'linux', templates: [] }), request: async () => ({ enabled: true }), providerHealth: async () => health } as unknown as OrqestriaClient, () => {});
  const voice = document.querySelector<HTMLButtonElement>('[data-start-voice]')!;
  expect(voice.disabled).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 0)); await new Promise(resolve => setTimeout(resolve, 0));
  expect(voice.disabled).toBe(disabled);
  expect(voice.title).toBe(disabled ? m.live_poc_connect_required() : '');
});

it.each(['manual', 'existing'])('opens the correct form for the %s card', async (mode) => {
  openProjectStart({ setupState: async () => ({platform: 'linux', templates: []}), team: async () => [] } as unknown as OrqestriaClient, () => {});
  document.querySelector<HTMLButtonElement>(`[data-start-${mode}]`)!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(document.querySelector('#project-start')).toBeNull();
  expect(document.querySelector('#project-dialog')).not.toBeNull();
  const existing = document.querySelector('#project-existing-name')!.closest<HTMLElement>('.project-dialog__pane')!;
  expect(existing.hidden).toBe(mode !== 'existing');
});

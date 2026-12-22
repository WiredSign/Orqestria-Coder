import { afterEach, expect, it, vi } from 'vitest';
import { openProjectStart } from '../app/projectStart';
import type { OrqestriaClient } from '../src/client/api';
const { opened } = vi.hoisted(() => ({ opened: vi.fn() }));
vi.mock('../app/liveVoice', () => ({ LiveVoiceDialog: class { open = opened; close() {} } }));
const tick = () => new Promise(r => setTimeout(r, 0));
afterEach(() => { document.querySelectorAll('dialog').forEach(d => { d.close(); d.remove(); }); localStorage.clear(); opened.mockClear(); });
function client(available: boolean) { return { startProjectIntake: async () => ({ id: 'voice-intake', state: 'discussing', messages: [], proposal: null }), setupState: async () => ({ templates: [], platform: 'linux' }), team: async () => [], request: async () => ({ enabled: available }), providerHealth: async () => [{ provider: 'codex', installed: true, auth: { state: 'logged_in' } }] } as unknown as OrqestriaClient; }
it('opens voice directly from the creation chooser once the intake and connection are ready', async () => {
  openProjectStart(client(true), () => {}); await tick(); await tick();
  const entry = document.querySelector<HTMLButtonElement>('[data-start-voice]'); expect(entry).not.toBeNull(); entry!.click();
  await tick(); await tick(); expect(opened).toHaveBeenCalledTimes(1);
});
it('keeps the voice entry off without a CLI that can speak, so nothing opens', async () => {
  openProjectStart(client(false), () => {});
  await tick(); await tick();
  const entry = document.querySelector<HTMLButtonElement>('[data-start-voice]')!;
  expect(entry.disabled).toBe(true);
  entry.click(); await tick(); await tick();
  expect(opened).not.toHaveBeenCalled(); expect(document.querySelector('#project-intake')).toBeNull();
});

it.each([
  [404, 'not_found', 'No such route', null, false],
  [404, 'not_found', 'Intake resource missing', null, false],
  [404, 'not_found', 'Nincs ilyen útvonal', { reason: 'route_not_found' }, true],
  [500, 'internal_error', 'Storage unavailable', null, false],
] as const)('preserves startup error %s / %s / %s without guessing the runtime version', async (status, code, message, details, missingRoute) => {
  const { ApiError } = await import('../src/client/api');
  const c = client(true);
  c.startProjectIntake = async () => { throw new ApiError(status, code, message, details); };
  openProjectStart(c, () => {}); await tick(); await tick();
  document.querySelector<HTMLButtonElement>('[data-start-voice]')!.click(); await tick(); await tick();
  expect(opened).not.toHaveBeenCalled();
  const error = document.querySelector('#project-intake [role="alert"]')?.textContent;
  expect(error).toContain(message);
  expect(error).toContain(String(status));
  expect(error).toContain(code);
  expect(error).toContain('POST /api/project-intakes');
  expect(error).toContain('Text messages and calls');
  expect(error).not.toContain('does not support');
  expect(error?.includes('endpoint was not found')).toBe(missingRoute);
  expect(document.querySelector<HTMLButtonElement>('.hub-send')?.disabled).toBe(true);
  expect(document.querySelector<HTMLButtonElement>('[data-voice-open]')?.disabled).toBe(true);
});

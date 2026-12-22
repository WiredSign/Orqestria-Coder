import { ApiError } from '../src/client/api';
import { expect, it, vi } from 'vitest';
import { MediaConnectionCard, updateMediaConnectionCards } from '../app/mediaConnections';
const view = { gemini: { configured: false, testedAt: null }, flow: { enabled: false }, flowMusic: { enabled: false } };
const tick = () => new Promise((r) => setTimeout(r, 0));
it('sends a secret only to the dedicated save API and clears it even on failure', async () => {
  const saveGeminiMedia = vi.fn().mockRejectedValue(new Error('secret-test-value'));
  const client = { projectMedia: vi.fn().mockResolvedValue(view), saveGeminiMedia, testGeminiMedia: vi.fn(), removeGeminiMedia: vi.fn(), setMediaEnabled: vi.fn() };
  const card = MediaConnectionCard(client, 'p1', 'gemini', view);
  const input = card.querySelector('input')!;
  expect(input.type).toBe('password');
  input.value = 'secret-test-value';
  card.querySelector<HTMLButtonElement>('[data-action="save"]')!.click();
  await tick();
  expect(saveGeminiMedia).toHaveBeenCalledWith('p1', 'secret-test-value');
  expect(input.value).toBe('');
  expect(card.textContent).not.toContain('secret-test-value');
});
it('keeps a failed toggle at its saved state', async () => {
  const client = { projectMedia: vi.fn(), saveGeminiMedia: vi.fn(), testGeminiMedia: vi.fn(), removeGeminiMedia: vi.fn(), setMediaEnabled: vi.fn().mockRejectedValue(new Error()) };
  const card = MediaConnectionCard(client, 'p1', 'flow', view);
  const toggle = card.querySelector('input')!;
  toggle.checked = true;
  toggle.dispatchEvent(new Event('change'));
  await tick();
  expect(toggle.checked).toBe(false);
  expect(client.setMediaEnabled).toHaveBeenCalledWith('p1', 'flow', true);
});

it('refreshes only matching project cards and ignores an older pending response', async () => {
  let finish!: (v: typeof view) => void;
  const client = { projectMedia: vi.fn(() => new Promise<typeof view>((resolve) => { finish = resolve; })), saveGeminiMedia: vi.fn(), testGeminiMedia: vi.fn(), removeGeminiMedia: vi.fn(), setMediaEnabled: vi.fn() };
  const current = MediaConnectionCard(client, 'current', 'flow');
  const other = MediaConnectionCard(client, 'other', 'flow', view);
  updateMediaConnectionCards('current', { ...view, flow: { enabled: true } });
  finish(view);
  await tick();
  expect(current.querySelector('input')!.checked).toBe(true);
  expect(other.querySelector('input')!.checked).toBe(false);
});

it('shows a backend explanation but removes any submitted credential from it', async () => {
  const client = { projectMedia: vi.fn(), saveGeminiMedia: vi.fn().mockRejectedValue(new ApiError(400, 'validation_error', 'Quota unavailable: private-key-value', null)), testGeminiMedia: vi.fn(), removeGeminiMedia: vi.fn(), setMediaEnabled: vi.fn() };
  const card = MediaConnectionCard(client, 'error-project', 'gemini', view);
  card.querySelector('input')!.value = 'private-key-value';
  card.querySelector<HTMLButtonElement>('[data-action="save"]')!.click();
  await tick();
  expect(card.textContent).toContain('Quota unavailable:');
  expect(card.textContent).not.toContain('private-key-value');
});

it.each(['gemini','flow','flow-music'] as const)('keeps the %s overview informational and links to its settings', provider => {
  const client = { projectMedia: vi.fn(), saveGeminiMedia: vi.fn(), testGeminiMedia: vi.fn(), removeGeminiMedia: vi.fn(), setMediaEnabled: vi.fn() };
  const card=MediaConnectionCard(client,'p1',provider,view,'overview');
  expect(card.querySelector('input')).toBeNull();
  expect(card.querySelector('[data-action=save]')).toBeNull();
  expect(card.querySelector<HTMLAnchorElement>('.int-tile__configure')?.getAttribute('href')).toBe(`#/integrations/${provider}`);
  expect(card.querySelector('.int-tile__logo')).not.toBeNull();
});

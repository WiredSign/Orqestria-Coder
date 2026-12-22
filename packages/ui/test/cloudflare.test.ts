import { afterEach, expect, it, vi } from 'vitest';
import { renderIntegrationsPage } from '../app/integrations';
import * as installer from '../app/mcpInstall';
import type { OrqestriaClient } from '../src/client/api';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function client() {
  let enabled = false;
  return {
    cloudflare: vi.fn(async () => ({ projectId: 'p1', enabled })),
    saveCloudflare: vi.fn(async (_project: string, input: { enabled: boolean }) => ({ projectId: 'p1', enabled: enabled = input.enabled })),
    mcp: vi.fn(async () => ({ snapshots: Object.fromEntries(['claude-code', 'codex', 'antigravity'].map(provider => [provider, { provider, cli: 'ok', servers: [], checkedAt: null, error: null }])), assignments: [] })),
    sentry: async () => ({ integration: null, issues: [] }),
  };
}
async function page(c: ReturnType<typeof client>, integration?: string) {
  const root = document.body.appendChild(document.createElement('div'));
  await renderIntegrationsPage(root, { client: c as unknown as OrqestriaClient, projectId: 'p1', openWorkItem: () => {}, integration });
  return root;
}
afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

it('shows Cloudflare off by default and saves only this project’s switch', async () => {
  const c = client(), root = await page(c);
  const tile = root.querySelector('[aria-label="Cloudflare"]');
  expect(tile).not.toBeNull();
  const toggle = tile!.querySelector<HTMLInputElement>('[role="switch"]')!;
  expect(toggle.checked).toBe(false);
  toggle.checked = true; toggle.dispatchEvent(new Event('change')); await tick();
  expect(c.saveCloudflare).toHaveBeenCalledWith('p1', { enabled: true });
  expect(tile!.classList.contains('is-inactive')).toBe(false);
  expect(tile!.textContent).not.toContain('Connected');
});

it('restores the switch after a failure and disables unavailable state', async () => {
  const c = client(); c.saveCloudflare.mockRejectedValueOnce(new Error('Save failed'));
  let root = await page(c);
  const toggle = root.querySelector<HTMLInputElement>('[aria-label="Cloudflare"] [role="switch"]')!;
  expect(toggle).not.toBeNull();
  toggle.checked = true; toggle.dispatchEvent(new Event('change')); await tick();
  expect(toggle.checked).toBe(false); expect(root.textContent).toContain('Save failed');
  c.cloudflare.mockRejectedValueOnce(new Error('Offline')); root = await page(c);
  expect(root.querySelector<HTMLInputElement>('[aria-label="Cloudflare"] [role="switch"]')!.disabled).toBe(true);
});

it('opens the official preset without installing or switching the integration on implicitly', async () => {
  const c = client(); const open = vi.spyOn(installer, 'openAddDialog').mockReturnValue(document.createElement('dialog'));
  const root = await page(c, 'cloudflare');
  const setup = [...root.querySelectorAll('button')].find(button => button.textContent === 'Connect Cloudflare');
  expect(setup).toBeDefined(); setup!.click();
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', initialPreset: 'cloudflare', providersOk: ['claude-code', 'codex'] }));
  expect(c.saveCloudflare).not.toHaveBeenCalled();
  expect(root.querySelector('a[href="#/integrations/mcp-codex"]')).not.toBeNull();
  expect(root.textContent).toContain('new agent runs');
});

it('keeps the chosen switch position while saving the settings', async () => {
  const c = client(); let finish!: (view: { projectId: string; enabled: boolean }) => void;
  c.saveCloudflare.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const root = await page(c, 'cloudflare');
  const toggle = root.querySelector<HTMLInputElement>('[role="switch"]')!;
  expect(toggle).not.toBeNull();
  toggle.checked = true; toggle.dispatchEvent(new Event('change'));
  expect(toggle.checked).toBe(true); expect(toggle.disabled).toBe(true);
  finish({ projectId: 'p1', enabled: true }); await tick();
  expect(toggle.checked).toBe(true); expect(toggle.disabled).toBe(false);
});

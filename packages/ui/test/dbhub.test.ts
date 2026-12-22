import { afterEach, expect, it, vi } from 'vitest';
import { renderIntegrationsPage } from '../app/integrations';
import type { OrqestriaClient } from '../src/client/api';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const initial = { projectId: 'p1', enabled: true, configured: false, check: 'untested', checkedAt: null };
function client() {
  let view = { ...initial };
  return {
    dbhub: vi.fn(async () => ({ ...view })),
    saveDBHub: vi.fn(async (_project: string, input: { enabled?: boolean; dsn?: string | null }) => {
      view = { ...view, enabled: input.enabled ?? view.enabled, configured: input.dsn === undefined ? view.configured : input.dsn !== null };
      return { ...view };
    }),
    checkDBHub: vi.fn(async () => ({ ...view, check: 'passed', checkedAt: '2026-10-31T12:00:00.000Z' })),
    sentry: async () => ({ integration: null, issues: [] }),
  };
}
async function page(c: ReturnType<typeof client>, integration?: string) {
  const root = document.body.appendChild(document.createElement('div'));
  await renderIntegrationsPage(root, { client: c as unknown as OrqestriaClient, projectId: 'p1', openWorkItem: () => {}, ...(integration ? { integration } : {}) });
  return root;
}
afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

it('shows DBHub enabled with setup needed and a working switch on the integration grid', async () => {
  const c = client(); const root = await page(c);
  const tile = root.querySelector('[aria-label="DBHub"]');
  expect(tile).not.toBeNull();
  expect(tile!.textContent).toContain('Setup needed');
  const toggle = tile!.querySelector<HTMLInputElement>('[role="switch"]')!;
  expect(toggle.checked).toBe(true);
  toggle.checked = false; toggle.dispatchEvent(new Event('change')); await tick();
  expect(c.saveDBHub).toHaveBeenCalledWith('p1', { enabled: false });
  expect(tile!.classList.contains('is-inactive')).toBe(true);
});

it('rolls the switch back after a failed save', async () => {
  const c = client(); c.saveDBHub.mockRejectedValueOnce(new Error('Unable to save'));
  const root = await page(c); const toggle = root.querySelector<HTMLInputElement>('[aria-label="DBHub"] [role="switch"]');
  expect(toggle).not.toBeNull();
  toggle!.checked = false; toggle!.dispatchEvent(new Event('change')); await tick();
  expect(toggle!.checked).toBe(true); expect(root.textContent).toContain('Unable to save');
});

it('keeps the settings switch in the chosen position while saving', async () => {
  const c = client();
  let finish!: (value: typeof initial) => void;
  c.saveDBHub.mockImplementationOnce(async () => new Promise(resolve => { finish = resolve; }));
  const root = await page(c, 'dbhub');
  const toggle = root.querySelector<HTMLInputElement>('[role="switch"]')!;
  toggle.checked = false; toggle.dispatchEvent(new Event('change'));
  expect(toggle.disabled).toBe(true);
  expect(toggle.checked).toBe(false);
  finish({ ...initial, enabled: false }); await tick();
  expect(toggle.disabled).toBe(false); expect(toggle.checked).toBe(false);
});

it('keeps the DSN write-only, saves before checking, and clears it on success', async () => {
  const c = client(); const root = await page(c, 'dbhub');
  const input = root.querySelector<HTMLInputElement>('input[type="password"]');
  expect(input).not.toBeNull();
  expect(input!.value).toBe('');
  input!.value = 'postgres://reader:SENTINEL@localhost/dev';
  root.querySelector<HTMLInputElement>('[name="readOnlyUser"]')!.checked = true;
  root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true })); await tick();
  expect(c.saveDBHub).toHaveBeenCalledWith('p1', { dsn: 'postgres://reader:SENTINEL@localhost/dev', readOnlyUser: true });
  expect(input!.value).toBe(''); expect(root.textContent).not.toContain('SENTINEL');
  expect(c.checkDBHub).not.toHaveBeenCalled();
  const check = [...root.querySelectorAll('button')].find(b => b.textContent === 'Test connection')!;
  check.click(); await tick();
  expect(c.checkDBHub).toHaveBeenCalledWith('p1'); expect(root.textContent).toContain('Last test passed');
});

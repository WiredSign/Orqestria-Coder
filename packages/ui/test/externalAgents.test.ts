import { afterEach, expect, it, vi } from 'vitest';
import type { OrqestriaClient } from '../src/client/api';
import { renderExternalAgents } from '../app/externalAgents';

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
it('shows connection instructions, grants selected projects and revokes the token', async () => {
  const view = { enabled: false, projectIds: [], allowNewProjects: false };
  const client = {
    baseUrl: 'http://127.0.0.1:4141',
    externalAccess: vi.fn().mockResolvedValue(view),
    projects: vi.fn().mockResolvedValue([{ id: 'database', name: 'Database migration' }, { id: 'legal', name: 'Contract review' }]),
    issueExternalAccess: vi.fn().mockResolvedValue({ ...view, enabled: true, projectIds: ['database'], token: 'oq_ext_test' }),
    revokeExternalAccess: vi.fn().mockResolvedValue(view),
  };
  const root = document.body.appendChild(document.createElement('div'));
  await renderExternalAgents(root, client as unknown as OrqestriaClient);
  expect(root.textContent).toContain('http://127.0.0.1:4141/api/external/mcp');
  expect(root.textContent).toContain('orqestria agent watch');
  expect(root.querySelector<HTMLInputElement>('input[value="database"]')!.closest('[hidden]')).not.toBeNull();
  const only = root.querySelector<HTMLInputElement>('input[name="external-scope"][value="selected"]')!;
  only.checked = true; only.dispatchEvent(new Event('change'));
  const selected = root.querySelector<HTMLInputElement>('input[value="database"]')!;
  expect(selected.closest('[hidden]')).toBeNull();
  expect(root.textContent).toContain('Choose at least one project');
  selected.checked = true; selected.dispatchEvent(new Event('change'));
  expect(root.textContent).toContain('1 selected');
  const button = (text: string) => [...root.querySelectorAll('button')].find(b => b.textContent === text)!;
  button('Create connection token').click(); await tick();
  expect(client.issueExternalAccess).toHaveBeenCalledWith({ projectIds: ['database'], allProjects: false, allowNewProjects: false });
  expect(root.textContent).toContain('oq_ext_test');
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  button('Copy full agent command').click(); await tick();
  expect(writeText.mock.calls[0]?.[0]).toContain('oq_ext_test');
  expect(writeText.mock.calls[0]?.[0]).toContain('http://127.0.0.1:4141/api/external/mcp');
  button('Revoke connection').click(); await tick();
  expect(client.revokeExternalAccess).toHaveBeenCalledOnce();
  expect(root.textContent).not.toContain('oq_ext_test');
});
it('grants every project by default without listing them', async () => {
  const view = { enabled: false, projectIds: [], allProjects: false, allowNewProjects: false };
  const client = {
    baseUrl: '', externalAccess: vi.fn().mockResolvedValue(view),
    projects: vi.fn().mockResolvedValue([{ id: 'garden', name: 'Garden planner' }]),
    issueExternalAccess: vi.fn().mockResolvedValue({ ...view, enabled: true, allProjects: true, token: 'oq_ext_all' }),
  };
  const root = document.body.appendChild(document.createElement('div'));
  await renderExternalAgents(root, client as unknown as OrqestriaClient);
  expect(root.querySelector<HTMLInputElement>('input[name="external-scope"][value="all"]')!.checked).toBe(true);
  [...root.querySelectorAll('button')].find(b => b.textContent === 'Create connection token')!.click(); await tick();
  expect(client.issueExternalAccess).toHaveBeenCalledWith({ projectIds: [], allProjects: true, allowNewProjects: false });
});
it('keeps failures visible without pretending a credential was issued', async () => {
  const client = { baseUrl: '', externalAccess: async () => ({ enabled: false, projectIds: [], allowNewProjects: false }), projects: async () => [], issueExternalAccess: async () => { throw new Error('offline'); } };
  const root = document.body.appendChild(document.createElement('div'));
  await renderExternalAgents(root, client as unknown as OrqestriaClient);
  [...root.querySelectorAll('button')].find(b => b.textContent === 'Create connection token')!.click(); await tick();
  expect(root.querySelector('[role="alert"]')!.textContent).toContain('offline');
  expect(root.textContent).not.toContain('Connection token is active');
});

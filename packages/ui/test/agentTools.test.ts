import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentToolsDialog } from '../app/agentTools';
import type { AgentToolInventory } from '../src/client/agentHosting';
import { LOCALES, setLocale, settle, stubClient } from './publishFixtures';

function inventory(agentId = 'a1'): AgentToolInventory {
  return { projectId: 'p1', agent: { id: agentId, name: 'Leo', provider: 'antigravity' }, integrations: [
    { name: 'Docs', tools: ['search_docs'], mode: 'read_only', available: true },
    { name: 'Cloud', tools: ['app_status'], mode: 'choose', available: false },
  ], hosting: { providers: [{ provider: 'vercel', supported: true }, { provider: 'sftp', supported: true }], tools: ['publish_inventory'], targets: [
    { id: 'target-1', provider: 'sftp', environment: 'live', component: 'app', state: 'ready', ready: true, setupUrl: '#/publish/setup/live', operations: [{ operation: 'publish', permission: 'ask' }, { operation: 'overwrite', permission: 'deny' }] },
  ] } };
}
function mount(agentId: string | null = 'a1') {
  const client = stubClient({ agentTools: vi.fn(async () => inventory()) });
  const dialog = new AgentToolsDialog({ client, projectId: 'p1', agentId, context: 'task', agents: [{ id: 'a1', name: 'Leo' }, { id: 'a2', name: 'Maya' }] });
  dialog.show();
  return { client, dialog, root: document.querySelector<HTMLDialogElement>('.agent-tools')! };
}
afterEach(() => { document.body.replaceChildren(); localStorage.clear(); });

describe('the shared agent tool inventory', () => {
  it.each(LOCALES)('shows actual selected tools, availability and hosting permissions in %s', async (locale) => {
    setLocale(locale); const f = mount(); await settle();
    expect(f.client.agentTools).toHaveBeenCalledWith('p1', 'a1', 'task');
    expect(f.root.textContent).toContain(m.pub_agent_tools_title());
    expect(f.root.textContent).toContain('search_docs');
    expect(f.root.textContent).toContain('app_status');
    expect(f.root.textContent).toContain(m.pub_agent_tools_unavailable());
    expect(f.root.textContent).toContain(m.pub_agent_tools_ask());
    expect(f.root.textContent).toContain(m.pub_agent_tools_deny());
    expect(f.root.querySelector('a[href="#/publish/setup/live"]')).not.toBeNull();
    expect(f.root.querySelector('a[href="#/integrations"]')).not.toBeNull();
    expect(f.client.startPublishRun).not.toHaveBeenCalled();
  });
  it('offers an explicit agent choice before allocation and reads no inventory until chosen', async () => {
    const f = mount(null); await settle();
    expect(f.client.agentTools).not.toHaveBeenCalled();
    expect(f.root.textContent).toContain(m.pub_agent_tools_no_agent());
    const select = f.root.querySelector<HTMLSelectElement>('select')!; select.value = 'a1'; select.dispatchEvent(new Event('change')); await settle();
    expect(f.client.agentTools).toHaveBeenCalledWith('p1', 'a1', 'task');
  });
  it('uses the chosen Cortex engine instead of silently falling back to another one', async () => {
    const client = stubClient({ agentTools: vi.fn(async () => ({ ...inventory('cortex'), agent: { id: 'cortex', name: 'Cortex', provider: 'antigravity' } })) });
    const dialog = new AgentToolsDialog({ client, projectId: 'p1', agentId: 'cortex', context: 'chat', cortexProvider: 'antigravity', agents: [{ id: 'cortex', name: 'Cortex' }] });
    dialog.show(); await settle();
    expect(client.agentTools).toHaveBeenCalledWith('p1', 'cortex', 'chat', 'antigravity'); dialog.close();
  });
  it('drops a stale agent response and never shows a foreign project', async () => {
    const f = mount(); await settle();
    let finish!: (value: AgentToolInventory) => void;
    vi.mocked(f.client.agentTools).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    f.root.querySelector<HTMLButtonElement>('[data-refresh]')!.click();
    const select = f.root.querySelector<HTMLSelectElement>('select')!; select.value = 'a2'; select.dispatchEvent(new Event('change')); await settle();
    finish(inventory('a1')); await settle();
    expect(f.root.textContent).not.toContain('search_docs');
    expect(f.root.querySelector('[role="alert"]')).not.toBeNull();
    vi.mocked(f.client.agentTools).mockResolvedValue({ ...inventory('a2'), projectId: 'other' });
    f.root.querySelector<HTMLButtonElement>('[data-refresh]')!.click(); await settle();
    expect(f.root.textContent).not.toContain('search_docs');
  });
  it('deduplicates a refresh and ignores responses after the dialog closes', async () => {
    const f = mount(); await settle();
    let finish!: (value: AgentToolInventory) => void;
    vi.mocked(f.client.agentTools).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const refresh = f.root.querySelector<HTMLButtonElement>('[data-refresh]')!; refresh.click(); refresh.click();
    expect(f.client.agentTools).toHaveBeenCalledTimes(2);
    f.dialog.close(); finish(inventory()); await settle();
    expect(document.querySelector('.agent-tools')).toBeNull();
  });
  it('supports a first-time project and rejects hostile setup URLs', async () => {
    const f = mount(); vi.mocked(f.client.agentTools).mockResolvedValue({ ...inventory(), hosting: { providers: inventory().hosting.providers, tools: [], targets: [] } });
    await settle(); f.root.querySelector<HTMLButtonElement>('[data-refresh]')!.click(); await settle();
    expect(f.root.textContent).toContain(m.pub_agent_tools_no_targets());
    vi.mocked(f.client.agentTools).mockResolvedValue({ ...inventory(), hosting: { ...inventory().hosting, targets: [{ ...inventory().hosting.targets[0]!, setupUrl: '/owner-session?ticket=secret' }] } });
    f.root.querySelector<HTMLButtonElement>('[data-refresh]')!.click(); await settle();
    expect(f.root.innerHTML).not.toContain('ticket=secret');
  });
});

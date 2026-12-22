import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublishPage } from '../app/publish/page';
import type { McpAssignment, McpPresetView, McpServerRow, ProviderId } from '../src/client/api';
import { aTarget, LOCALES, setLocale, settle, stubClient } from './publishFixtures';

const pages: PublishPage[] = [];
const supabase: McpServerRow = { name: 'supabase-project', kind: 'own', transport: 'http', host: 'mcp.supabase.com', status: 'connected', inProject: 'this', scope: 'local' };
function mount(withTarget = false, servers: McpServerRow[] = [supabase]) {
  const snapshot = (provider: ProviderId) => ({ provider, cli: provider === 'codex' ? 'not_signed_in' as const : 'ok' as const, checkedAt: null, servers: provider === 'claude-code' ? servers : [], error: null });
  const snapshots = { codex: snapshot('codex'), 'claude-code': snapshot('claude-code'), antigravity: snapshot('antigravity') };
  const client = stubClient({
    publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: withTarget ? [aTarget()] : [] })),
    mcp: vi.fn(async () => ({ snapshots, assignments: [] as McpAssignment[] })),
    mcpPresets: vi.fn(async (): Promise<McpPresetView> => ({ projectPath: '/project', unity: { version: null, pipeline: null, cli: false, status: 'not_unity' }, presets: [
      { id: 'supabase', name: 'Supabase', docsUrl: 'https://supabase.com/docs/guides/ai-tools/mcp', providers: ['claude-code', 'codex'], spec: null },
    ] })),
    previewMcpInstall: vi.fn(async () => ({ problems: [], commands: [] })),
    prepareSupabaseMcp: vi.fn(), installMcp: vi.fn(),
  });
  const root = document.body.appendChild(document.createElement('div'));
  const page = new PublishPage(root, { client, go: vi.fn() }); pages.push(page);
  return { root, page, client, snapshots, show: () => page.show('p1', null) };
}
const connect = (root: HTMLElement) => root.querySelector<HTMLButtonElement>('[data-supabase-connect]');
afterEach(() => { for (const page of pages.splice(0)) page.hide(); document.body.replaceChildren(); localStorage.clear(); });

describe('Supabase setup from publishing', () => {
  it.each([
    [],
    [{ ...supabase, host: 'mcp.example.com' }],
    [{ ...supabase, inProject: 'all' as const, scope: 'user' as const }],
    [{ ...supabase, inProject: 'off' as const, status: 'off' as const }],
  ].map(servers => [servers] as const))('hides Supabase without a project connection (%j)', async servers => {
    const f = mount(true, servers); await f.show();
    expect(f.root.querySelector('.pub-card[data-env="live"]')).not.toBeNull();
    expect(connect(f.root)).toBeNull();
  });

  it('shows a shared connection only when assigned to this project', async () => {
    const f = mount(true, [{ ...supabase, inProject: 'all', scope: 'user' }]);
    const assignment = { id: 'a1', projectId: 'p1', provider: 'claude-code' as const, serverName: supabase.name, agentId: 'agent1', instruction: '', createdBy: 'user', createdAt: '', updatedAt: '' };
    f.client.mcp.mockResolvedValue({ snapshots: f.snapshots, assignments: [assignment] });
    await f.show(); expect(connect(f.root)).not.toBeNull();
    f.client.mcp.mockResolvedValue({ snapshots: f.snapshots, assignments: [{ ...assignment, projectId: 'other' }] });
    await f.show(); expect(connect(f.root)).toBeNull();
  });

  it('keeps hosting available when connections cannot be read', async () => {
    const f = mount(true); f.client.mcp.mockRejectedValueOnce(new Error('unavailable'));
    await f.show();
    expect(f.root.querySelector('.pub-card[data-env="live"]')).not.toBeNull();
    expect(connect(f.root)).toBeNull();
  });

  it.each(LOCALES)('opens the shared scoped installer in %s only when requested', async locale => {
    setLocale(locale); const f = mount(); await f.show();
    expect(connect(f.root)).not.toBeNull();
    expect(connect(f.root)!.textContent).toBe(m.publish_supabase_connect());
    expect(document.querySelector('dialog.int-mcpi')).toBeNull();
    connect(f.root)!.click(); connect(f.root)!.click(); await settle();
    expect(document.querySelectorAll('dialog.int-mcpi')).toHaveLength(1);
    expect(document.querySelector<HTMLSelectElement>('.int-mcpi__preset-select')?.value).toBe('supabase');
    expect(document.querySelector<HTMLInputElement>('.int-mcpi__cli[value="codex"]')?.disabled).toBe(true);
    expect(f.client.prepareSupabaseMcp).not.toHaveBeenCalled();
    expect(f.client.installMcp).not.toHaveBeenCalled();
    expect(f.client.startPublishRun).not.toHaveBeenCalled();
    f.page.hide();
    expect(document.querySelector('dialog.int-mcpi')).toBeNull();
  });

  it('also offers the connection alongside an existing hosting target', async () => {
    const f = mount(true); await f.show();
    expect(f.root.querySelector('.pub-card[data-env="live"]')).not.toBeNull();
    expect(connect(f.root)).not.toBeNull();
    expect(f.client.mcp).toHaveBeenCalledWith('p1');
  });

  it('drops a client check that finishes after leaving the project', async () => {
    const f = mount(); let finish!: () => void;
    await f.show();
    f.client.mcp.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ snapshots: f.snapshots, assignments: [] }); }));
    expect(connect(f.root)).not.toBeNull();
    connect(f.root)!.click(); f.page.hide(); finish(); await settle();
    expect(document.querySelector('dialog.int-mcpi')).toBeNull();
  });

  it('shows a failed client check and lets the owner retry', async () => {
    const f = mount(); await f.show(); f.client.mcp.mockRejectedValueOnce(new Error('unavailable'));
    expect(connect(f.root)).not.toBeNull();
    connect(f.root)!.click(); await settle();
    expect(f.root.querySelector('[role="alert"]')).not.toBeNull();
    expect(connect(f.root)!.disabled).toBe(false);
    expect(document.querySelector('dialog.int-mcpi')).toBeNull();
    connect(f.root)!.click(); await settle();
    expect(document.querySelectorAll('dialog.int-mcpi')).toHaveLength(1);
  });
});

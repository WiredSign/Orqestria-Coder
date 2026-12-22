import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublishPage, publishRoute } from '../app/publish/page';
import type { McpSetupRequest } from '../src/client/agentHosting';
import type { McpServerSpec } from '../src/client/api';
import { LOCALES, setLocale, settle, stubClient } from './publishFixtures';

function mount(over: Partial<McpSetupRequest> = {}) {
  const view: McpSetupRequest = { id: 'mcp-1', projectId: 'p1', agentId: 'a1', owner: { type: 'work_item', id: 'w1' }, provider: 'antigravity', spec: { name: 'cloud-tools', url: 'https://tools.example/mcp' }, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), status: 'pending', reviewUrl: '#/publish/mcp-requests/mcp-1', ...over };
  const snapshot = (provider: 'codex' | 'claude-code' | 'antigravity') => ({ provider, cli: 'ok' as const, checkedAt: null, servers: [], error: null });
  const client = stubClient({ mcpSetupRequest: vi.fn(async () => view), mcp: vi.fn(async () => ({ snapshots: { codex: snapshot('codex'), 'claude-code': snapshot('claude-code'), antigravity: snapshot('antigravity') }, assignments: [] })),
    previewMcpInstall: vi.fn(async (_spec: McpServerSpec) => ({ problems: [], commands: [] })), installMcp: vi.fn(async () => []), assignMcp: vi.fn() });
  const root = document.createElement('div'); document.body.append(root); const go = vi.fn(), page = new PublishPage(root, { client, go });
  return { root, client, go, page, view, show: () => page.show('p1', 'mcp-requests/mcp-1') };
}
afterEach(() => { document.body.replaceChildren(); localStorage.clear(); });
const continueButton = (root: HTMLElement) => [...root.querySelectorAll('button')].find((button) => button.textContent === m.pub_agent_request_integration_continue());

describe('owner-reviewed external tool proposals', () => {
  it.each(LOCALES)('shows public values in %s, then opens the existing installer only on owner click', async (locale) => {
    setLocale(locale); const f = mount(); await f.show();
    expect(publishRoute('mcp-requests/mcp-1')).toEqual({ kind: 'mcp-request', requestId: 'mcp-1' });
    expect(f.root.textContent).toContain(m.pub_agent_request_integration_title());
    expect(f.root.textContent).toContain('cloud-tools'); expect(f.root.textContent).toContain('https://tools.example/mcp');
    expect(document.querySelector('dialog.int-mcpi')).toBeNull();
    continueButton(f.root)!.click(); continueButton(f.root)!.click(); await settle();
    expect(f.client.mcp).toHaveBeenCalledOnce();
    expect(document.querySelectorAll('dialog.int-mcpi')).toHaveLength(1);
    expect(document.querySelector<HTMLInputElement>('[data-field="name"]')?.value).toBe('cloud-tools');
    expect(document.querySelector<HTMLInputElement>('[data-field="url"]')?.value).toBe('https://tools.example/mcp');
    expect(f.client.installMcp).not.toHaveBeenCalled(); expect(f.client.assignMcp).not.toHaveBeenCalled();
    f.page.hide(); expect(document.querySelector('dialog.int-mcpi')).toBeNull();
  });
  it.each([{ projectId: 'other' }, { id: 'other' }, { status: 'expired' as const }, { expiresAt: '2000-01-01T00:00:00Z' }])('blocks foreign and expired requests: %j', async (over) => {
    const f = mount(over); await f.show(); expect(continueButton(f.root)).toBeUndefined(); expect(f.root.querySelector('[role="alert"]')).not.toBeNull();
  });
  it('does not open the installer when its read completes after leaving', async () => {
    const f = mount(); let done!: () => void;
    f.client.mcp.mockImplementationOnce(() => new Promise((resolve) => { done = () => resolve({ snapshots: {} as never, assignments: [] }); }));
    await f.show(); continueButton(f.root)!.click(); f.page.hide(); done(); await settle();
    expect(document.querySelector('dialog.int-mcpi')).toBeNull(); expect(f.client.installMcp).not.toHaveBeenCalled();
  });
});

import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublishPage, publishRoute } from '../app/publish/page';
import { ApiError } from '../src/client/api';
import type { PublishSetupRequest } from '../src/client/agentHosting';
import { HASH, LOCALES, setLocale, settle, stubClient } from './publishFixtures';

function request(over: Partial<PublishSetupRequest> = {}): PublishSetupRequest {
  return { id: 'req-1', projectId: 'p1', agentId: 'a1', owner: { type: 'conversation', id: 'chat-1' },
    input: { provider: 'ssh_docker', environment: 'live', component: 'app', settings: { host: 'my.server.example', port: 22, username: 'deploy' } },
    requestHash: HASH, status: 'pending', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    reviewUrl: '#/publish/requests/req-1', continueUrl: null, targetId: null, ...over };
}
function mount(over: Partial<PublishSetupRequest> = {}) {
  const view = request(over), root = document.createElement('div'); document.body.append(root);
  const client = stubClient({ publishSetupRequest: vi.fn(async () => view),
    applyPublishSetupRequest: vi.fn(async (): Promise<PublishSetupRequest> => ({ ...view, status: 'applied', targetId: 'target-1', continueUrl: '#/publish/setup/live' })),
    rejectPublishSetupRequest: vi.fn(async () => ({ ...view, status: 'rejected' as const })) });
  const go = vi.fn(), page = new PublishPage(root, { client, go });
  return { view, root, client, go, page, show: () => page.show('p1', 'requests/req-1') };
}
afterEach(() => { document.body.replaceChildren(); localStorage.clear(); });
const action = (root: HTMLElement, name: string) => [...root.querySelectorAll('button')].find((button) => button.textContent === name)!;

describe('owner review of a public setup request', () => {
  it.each(LOCALES)('shows exact settings in %s and applies only the reviewed hash after a click', async (locale) => {
    setLocale(locale); const f = mount(); await f.show();
    expect(publishRoute('requests/req-1')).toEqual({ kind: 'request', requestId: 'req-1' });
    expect(f.client.publishSetupRequest).toHaveBeenCalledWith('p1', 'req-1');
    expect(f.root.textContent).toContain(m.pub_agent_request_title());
    expect(f.root.textContent).toContain('my.server.example');
    expect(f.root.textContent).toContain('deploy');
    expect(f.root.textContent).toContain(m.pub_agent_request_no_publish());
    expect(f.client.applyPublishSetupRequest).not.toHaveBeenCalled();
    action(f.root, m.pub_agent_request_apply()).click(); await settle();
    expect(f.client.applyPublishSetupRequest).toHaveBeenCalledWith('p1', 'req-1', HASH);
    expect(f.root.textContent).toContain(m.pub_agent_request_applied());
    action(f.root, m.pub_agent_request_continue()).click();
    expect(f.go).toHaveBeenCalledWith('#/publish/setup/live');
    expect(f.client.startPublishRun).not.toHaveBeenCalled();
  });
  it.each([{ projectId: 'other' }, { id: 'another-request' }, { status: 'expired' as const }, { status: 'stale' as const }, { expiresAt: '2000-01-01T00:00:00Z' }])('refuses a foreign, expired or changed request: %j', async (over) => {
    const f = mount(over); await f.show();
    expect(f.root.querySelector('[role="alert"]')).not.toBeNull();
    expect(action(f.root, m.pub_agent_request_apply())).toBeUndefined();
    expect(f.client.applyPublishSetupRequest).not.toHaveBeenCalled();
  });
  it('requires explicit plain FTP consent and sends it only for FTP', async () => {
    const f = mount({ input: { provider: 'sftp', environment: 'live', component: 'app', settings: { protocol: 'ftp', host: 'ftp.example', port: 21, username: 'site', auth: 'password' } } }); await f.show();
    const apply = action(f.root, m.pub_agent_request_apply());
    expect(apply.disabled).toBe(true); apply.click(); expect(f.client.applyPublishSetupRequest).not.toHaveBeenCalled();
    expect(f.root.textContent).toContain(m.publish_files_plain_confirm());
    const checkbox = f.root.querySelector<HTMLInputElement>('input[type="checkbox"]')!; checkbox.checked = true; checkbox.dispatchEvent(new Event('change'));
    apply.click(); await settle(); expect(f.client.applyPublishSetupRequest).toHaveBeenCalledWith('p1', 'req-1', HASH, { allowPlainFtp: true });
  });
  it('shows every DigitalOcean selection and never renders unexpected secret fields', async () => {
    const f = mount({ input: { provider: 'do_app', environment: 'test', component: 'web', settings: { appName: 'my-app', region: 'fra', instanceSize: 'basic-xs', registryName: 'my-storage', registryRegion: 'fra1', registryTier: 'starter', createRegistry: true, database: { mode: 'development', name: 'db', engine: 'PG' }, token: 'never-show' } } as unknown as PublishSetupRequest['input'] }); await f.show();
    for (const value of ['my-app', 'fra', 'basic-xs', 'my-storage', 'fra1', 'starter', 'db', 'PG']) expect(f.root.textContent).toContain(value);
    expect(f.root.textContent).not.toContain('never-show');
    expect(f.root.querySelector('input[type="password"]')).toBeNull();
  });
  it('deduplicates owner clicks and prevents a late apply response from navigating after leaving', async () => {
    const f = mount(); let finish!: (view: PublishSetupRequest) => void;
    f.client.applyPublishSetupRequest.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await f.show(); const apply = action(f.root, m.pub_agent_request_apply()); apply.click(); apply.click();
    expect(f.client.applyPublishSetupRequest).toHaveBeenCalledOnce();
    f.page.hide(); finish({ ...f.view, status: 'applied', continueUrl: '#/publish/setup/live' }); await settle();
    expect(f.go).not.toHaveBeenCalled();
    expect(f.root.textContent).not.toContain(m.pub_agent_request_applied());
  });
  it.each(['applying', 'needs_attention'] as const)('does not repeat a partially applied %s request and provides safe recovery', async (status) => {
    const f = mount({ status, targetId: 'target-1', continueUrl: '#/publish/setup/live' }); await f.show();
    expect(action(f.root, m.pub_agent_request_apply())).toBeUndefined();
    action(f.root, m.pub_agent_request_continue()).click(); expect(f.go).toHaveBeenCalledWith('#/publish/setup/live');
    expect(f.client.applyPublishSetupRequest).not.toHaveBeenCalled();
  });
  it('declines only the exact request and rejects unsafe recovery links', async () => {
    const f = mount(); await f.show(); action(f.root, m.pub_agent_request_reject()).click(); await settle();
    expect(f.client.rejectPublishSetupRequest).toHaveBeenCalledWith('p1', 'req-1', HASH);
    expect(f.root.textContent).toContain(m.pub_agent_request_rejected());
    const bad = mount({ status: 'needs_attention', continueUrl: '/owner-session?ticket=secret' }); await bad.show();
    expect(action(bad.root, m.pub_agent_request_continue())).toBeUndefined();
    expect(bad.root.innerHTML).not.toContain('ticket=secret');
  });
  it('refreshes a stale response without replaying the request', async () => {
    const f = mount(); await f.show();
    f.client.applyPublishSetupRequest.mockRejectedValueOnce(new ApiError(409, 'conflict', 'Changed', null));
    f.client.publishSetupRequest.mockResolvedValue({ ...f.view, status: 'stale' });
    action(f.root, m.pub_agent_request_apply()).click(); await settle();
    expect(f.client.applyPublishSetupRequest).toHaveBeenCalledOnce();
    expect(f.client.publishSetupRequest).toHaveBeenCalledTimes(2);
    expect(action(f.root, m.pub_agent_request_apply())).toBeUndefined();
  });
});

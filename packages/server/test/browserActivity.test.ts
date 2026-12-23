import { expect, it, vi } from 'vitest';
import { BrowserService } from '../src/browser/service.ts';

it('previews and opens the last used tab, without stealing focus or changing its overlay', async () => {
  const tabs: any[] = [];
  const service = new BrowserService({
    driver: { available: () => true, open: async () => {
      const listeners: (() => void)[] = [];
      const tab = { id: `tab${tabs.length}`, url: () => 'https://example.com/private',
        onClosed: (fn: () => void) => listeners.push(fn), close: async () => listeners.forEach(fn => fn()),
        front: vi.fn(async () => {}), overlay: vi.fn(async () => {}),
        screenshot: vi.fn(async () => Buffer.from(`image${tabs.length}`)), snapshot: async () => '' };
      tabs.push(tab);
      return tab;
    } },
    waits: { cancelFor() {}, endTab() {}, timedOutTab: () => false }, secrets: { list: () => [] }, tunnel: {}, portrait: async () => null, titleOf: () => 'Research',
  } as any);
  service.listening(1234);
  const access = service.runAccess({ id: 'agent', name: 'Researcher', provider: 'codex', avatarUrl: null } as any, 'p', { mode: 'workspace_write', owner: { type: 'work_item', workItemId: 't' } })!;
  const ctx = service.contextFor((access.claude.headers as { Authorization: string }).Authorization.slice(7))!;
  let id = 0;
  const call = (name: string, args: object) => service.handle(ctx, { jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } });
  await call('browser_open', { url: 'https://example.com' });
  await call('browser_open', { url: 'https://example.com' });
  const sessionId = service.activity()[0]!.id;
  expect(typeof service.previewSession).toBe('function');
  expect(await service.previewSession(sessionId)).toEqual({ image: Buffer.from('image2').toString('base64') });
  expect(tabs[1].screenshot).toHaveBeenCalledOnce();
  expect(tabs[1].front).not.toHaveBeenCalled();
  expect(tabs[1].overlay).not.toHaveBeenCalled();
  await call('browser_snapshot', { tab: tabs[0].id });
  await service.showSession(sessionId);
  await service.previewSession(sessionId);
  expect(tabs[0].front).toHaveBeenCalledOnce();
  expect(tabs[0].screenshot).toHaveBeenCalledOnce();
  await tabs[0].close();
  await service.showSession(sessionId);
  expect(tabs[1].front).toHaveBeenCalledOnce();
  let finish!: (image: Buffer) => void;
  tabs[1].screenshot.mockImplementationOnce(() => new Promise<Buffer>(resolve => { finish = resolve; }));
  const captures = tabs[1].screenshot.mock.calls.length;
  const pending = service.previewSession(sessionId);
  const concurrent = service.previewSession(sessionId);
  expect(tabs[1].screenshot).toHaveBeenCalledTimes(captures + 1);
  access.release();
  finish(Buffer.from('late'));
  await expect(pending).rejects.toThrow();
  await expect(concurrent).rejects.toThrow();
  await expect(service.previewSession(sessionId)).rejects.toThrow();
});

it('reports only sessions with real tabs, fronts the existing tab and removes released sessions', async () => {
  const front = vi.fn(async () => {});
  const service = new BrowserService({
    driver: { available: () => true, open: async () => ({ id: 'tab1', url: () => 'https://example.com/private', onClosed() {}, front, close: async () => {} }) },
    waits: { cancelFor() {}, timedOutTab: () => false }, secrets: { list: () => [] }, tunnel: {}, portrait: async () => null, titleOf: () => 'Task',
  } as any);
  service.listening(1234);
  const access = service.runAccess({ id: 'agent', name: 'Agent', provider: 'codex', avatarUrl: null } as any, 'p', { mode: 'workspace_write', owner: { type: 'work_item', workItemId: 't' } })!;
  const token = (access.claude.headers as { Authorization: string }).Authorization.slice(7);
  expect(service.activity()).toEqual([]);
  await service.handle(service.contextFor(token)!, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_open', arguments: { url: 'https://example.com' } } });
  const rows = service.activity();
  expect(rows).toEqual([{ id: expect.any(String), kind: 'browser', projectId: 'p', agentName: 'Agent', agentId: 'agent', avatarUrl: null, title: 'Task', owner: { type: 'work_item', workItemId: 't' } }]);
  expect(JSON.stringify(rows)).not.toContain(token);
  expect(JSON.stringify(rows)).not.toContain('https:');
  await service.showSession(rows[0]!.id);
  expect(front).toHaveBeenCalledOnce();
  access.release();
  expect(service.activity()).toEqual([]);
  await expect(service.showSession(rows[0]!.id)).rejects.toThrow();
});


it('identifies chat work by its real conversation title and keeps portrait and navigation data per session', async () => {
  const service = new BrowserService({
    driver: { available: () => true, open: async () => ({ id: 'tab', url: () => 'https://example.com', onClosed() {}, close: async () => {} }) },
    waits: { cancelFor() {}, timedOutTab: () => false }, secrets: { list: () => [] }, tunnel: {}, portrait: async () => null,
    titleOf: () => 'Compare sources', chatTitleOf: (id: string) => id === 'security-chat' ? 'Check access controls' : null,
  } as any);
  service.listening(1234);
  const access = service.runAccess({ id: 'kai', name: 'Kai', provider: 'codex', avatarUrl: '/avatars/kai.png' } as any, 'other-project', {
    mode: 'workspace_write', owner: { type: 'chat_reply', conversationId: 'security-chat', messageId: 'reply' },
  })!;
  const ctx = service.contextFor((access.claude.headers as { Authorization: string }).Authorization.slice(7))!;
  await service.handle(ctx, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_open', arguments: { url: 'https://example.com' } } });
  expect(service.activity()).toEqual([{
    id: ctx.key, kind: 'browser', projectId: 'other-project', agentId: 'kai', agentName: 'Kai', avatarUrl: '/avatars/kai.png', title: 'Check access controls',
    owner: { type: 'chat_reply', conversationId: 'security-chat', messageId: 'reply' },
  }]);
  access.release();
});

it('starts a local server like Open project when browsing a stopped localhost URL, and shows the session while opening', async () => {
  const openedUrls: string[] = [];
  const navigatedUrls: string[] = [];
  const ephemeral: Array<{ projectId: string; type: string }> = [];
  let releaseGate!: () => void;
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  let localReleases = 0;
  let localStarts = 0;
  let serverStarted!: () => void;
  const serverGate = new Promise<void>((r) => { serverStarted = r; });
  const service = new BrowserService({
    driver: {
      available: () => true,
      open: async (url: string) => {
        await gate;
        openedUrls.push(url);
        return {
          id: 'tab1',
          url: () => url,
          goto: async (next: string) => { navigatedUrls.push(next); },
          onClosed() {},
          front: async () => {},
          close: async () => {},
          screenshot: async () => Buffer.from('live-shot'),
        };
      },
    },
    waits: { cancelFor() {}, endTab() {}, timedOutTab: () => false },
    secrets: { list: () => [] },
    tunnel: {},
    portrait: async () => null,
    titleOf: () => 'Verify local UI',
    events: {
      append: (() => {}) as any,
      publishEphemeral: (ev: { projectId: string; type: string }) => { ephemeral.push({ projectId: ev.projectId, type: ev.type }); },
    },
    answers: async (url: string) => url.startsWith('http://127.0.0.1:54321'),
    localServer: async () => {
      localStarts++;
      await serverGate;
      return {
        url: 'http://127.0.0.1:54321/docs/elokeszites/ux/index.html',
        release: async () => { localReleases++; },
      };
    },
  } as any);
  service.listening(4317);
  const access = service.runAccess({ id: 'aria', name: 'Aria', provider: 'codex', avatarUrl: null } as any, 'proj-1', {
    mode: 'workspace_write',
    owner: { type: 'work_item', workItemId: 'task-1' },
  })!;
  const ctx = service.contextFor((access.claude.headers as { Authorization: string }).Authorization.slice(7))!;
  const openPromise = service.handle(ctx, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'browser_open', arguments: { url: 'http://127.0.0.1:49241/docs/elokeszites/keret/index.html#/levelek?ugyfel=kovacs-kft-41' } },
  });
  await new Promise(r => setTimeout(r, 10));
  // While the local server / page is still opening, activity() already reports the session for the floating preview.
  expect(service.activity()).toEqual([{
    id: ctx.key, kind: 'browser',
    projectId: 'proj-1',
    agentId: 'aria',
    agentName: 'Aria',
    avatarUrl: null,
    title: 'Verify local UI',
    owner: { type: 'work_item', workItemId: 'task-1' },
  }]);
  expect(await service.previewSession(ctx.key)).toEqual({ image: '', loading: true, starting: true });
  serverStarted();
  await new Promise(r => setTimeout(r, 10));
  // The app answers; only its page is still loading.
  expect(await service.previewSession(ctx.key)).toEqual({ image: '', loading: true });
  releaseGate();
  await openPromise;
  expect(openedUrls).toEqual(['http://127.0.0.1:54321/docs/elokeszites/keret/index.html#/levelek?ugyfel=kovacs-kft-41']);
  expect(localStarts).toBe(1);
  // Subsequent navigation to another stopped localhost port reuses the started local server.
  await service.handle(ctx, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'browser_navigate', arguments: { tab: 'tab1', url: 'http://localhost:3000/' } },
  });
  expect(navigatedUrls).toEqual(['http://127.0.0.1:54321/docs/elokeszites/ux/index.html']);
  expect(localStarts).toBe(1);
  expect(ephemeral.some(e => e.type === 'browser.activity' && e.projectId === 'proj-1')).toBe(true);
  access.release();
  await new Promise(r => setTimeout(r, 10));
  expect(localReleases).toBe(1);
});

it('reports a capture the tab cannot give as no preview, and logs it once until it works again', async () => {
  const stuck = Object.assign(new Error('page.screenshot: Timeout 30000ms exceeded.'), { name: 'TimeoutError' });
  const screenshot = vi.fn(async (): Promise<Buffer> => { throw stuck; });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const service = new BrowserService({
    driver: { available: () => true, open: async () => ({ id: 'tab1', url: () => 'https://example.com', onClosed() {}, front: async () => {}, close: async () => {}, screenshot }) },
    waits: { cancelFor() {}, timedOutTab: () => false }, secrets: { list: () => [] }, tunnel: {}, portrait: async () => null, titleOf: () => 'Task',
  } as any);
  try {
    service.listening(1234);
    const access = service.runAccess({ id: 'agent', name: 'Agent', provider: 'codex', avatarUrl: null } as any, 'p', { mode: 'workspace_write', owner: { type: 'work_item', workItemId: 't' } })!;
    const token = (access.claude.headers as { Authorization: string }).Authorization.slice(7);
    await service.handle(service.contextFor(token)!, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_open', arguments: { url: 'https://example.com' } } });
    const id = service.activity()[0]!.id;
    expect(await service.previewSession(id)).toEqual({ image: '' });
    expect(await service.previewSession(id)).toEqual({ image: '' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]!.join(' ')).toContain('Timeout 30000ms');
    screenshot.mockImplementationOnce(async () => Buffer.from('ok'));
    expect(await service.previewSession(id)).toEqual({ image: Buffer.from('ok').toString('base64') });
    await service.previewSession(id);
    expect(warn).toHaveBeenCalledTimes(2);
    access.release();
  } finally { warn.mockRestore(); }
});


it('lists an app an agent opened next to its browser, with a picture of its window, until it closes', async () => {
  const window = { id: 77, pid: 4242, title: 'Tide Planner', x: 0, y: 0, width: 800, height: 600 };
  const native = {
    access: async () => ({ accessibility: true, screen: true }),
    windows: async (pgid: number) => (pgid === 4242 ? [window] : []),
    screenshot: vi.fn(async () => Buffer.from('appimage')),
    focus: vi.fn(async () => {}),
  };
  const service = new BrowserService({
    driver: { available: () => true, open: async () => ({ id: 'tab', url: () => 'https://example.com', onClosed() {}, close: async () => {} }) },
    waits: { cancelFor() {}, timedOutTab: () => false }, secrets: { list: () => [] }, tunnel: {}, portrait: async () => null, titleOf: () => 'Tide app',
    localApp: async () => ({ pgid: 4242, release: async () => {} }), offersApp: () => true, nativeApps: native,
  } as any);
  service.listening(1234);
  const access = service.runAccess({ id: 'agent', name: 'Builder', provider: 'codex', avatarUrl: null } as any, 'p', { mode: 'workspace_write', owner: { type: 'work_item', workItemId: 't' } })!;
  const ctx = service.contextFor((access.claude.headers as { Authorization: string }).Authorization.slice(7))!;
  const call = (name: string) => service.handle(ctx, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } });
  expect(service.activity()).toEqual([]);
  await call('app_open');
  const rows = service.activity();
  expect(rows).toEqual([expect.objectContaining({ kind: 'app', agentName: 'Builder', title: 'Tide app' })]);
  expect(await service.previewSession(rows[0]!.id)).toEqual({ image: Buffer.from('appimage').toString('base64') });
  await service.showSession(rows[0]!.id);
  expect(native.focus).toHaveBeenCalledWith(4242);
  await call('app_close');
  expect(service.activity()).toEqual([]);
  await expect(service.previewSession(rows[0]!.id)).rejects.toThrow();
  access.release();
});

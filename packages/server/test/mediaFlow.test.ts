import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FlowController, FLOW_URLS, flowToolsFor } from '../src/media/flow.ts';
import type { BrowserRunContext } from '../src/browser/mcpServer.ts';
const ctx = { key: 'run1', projectId: 'p1', mode: 'workspace_write' } as BrowserRunContext;
function setup(enabled = true) {
  let url = FLOW_URLS.video;
  const handle = vi.fn(async (_ctx, req) => {
    const { name, arguments: a } = req.params;
    const data = name === 'browser_open' ? { tab: 't1', url: (url = a.url) } : name === 'browser_tabs' ? { tabs: [{ tab: 't1', url }] } : name === 'browser_snapshot' ? { url, snapshot: '- textbox [ref=e1]' } : name === 'browser_wait_for_user' ? { answer: 'approved' } : { outcome: 'done' };
    return { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data } };
  });
  return { flow: new FlowController({ handle } as never, () => enabled), handle, setUrl: (v: string) => { url = v; } };
}
describe('Flow browser controller', () => {
  it('opens the official music site and delegates prompt input without submitting', async () => {
    const { flow, handle } = setup();
    await flow.call(ctx, 'flow_open', { provider: 'music' });
    expect(handle.mock.calls[0]![1].params.arguments.url).toBe('https://www.flowmusic.app/');
    await flow.call(ctx, 'flow_snapshot', { tab: 't1' });
    await flow.call(ctx, 'flow_action', { tab: 't1', action: 'type', ref: 'e1', text: 'A gentle melody' });
    expect(handle.mock.calls.at(-1)![1].params).toEqual({ name: 'browser_type', arguments: { tab: 't1', ref: 'e1', text: 'A gentle melody', submit: false } });
  });
  it('blocks disabled projects, read-only actions, foreign tabs and released contexts', async () => {
    await expect(setup(false).flow.call(ctx, 'flow_open', { provider: 'video' })).rejects.toThrow();
    const { flow } = setup();
    await flow.call(ctx, 'flow_open', { provider: 'video' });
    await expect(flow.call({ ...ctx, key: 'other' }, 'flow_snapshot', { tab: 't1' })).rejects.toThrow();
    await expect(flow.call({ ...ctx, mode: 'read_only' }, 'flow_action', { tab: 't1', action: 'click', ref: 'e1' })).rejects.toThrow();
    flow.release(ctx.key);
    await expect(flow.call(ctx, 'flow_snapshot', { tab: 't1' })).rejects.toThrow();
    expect(flowToolsFor('read_only').map(t => t.name)).toEqual(['flow_open', 'flow_snapshot']);
  });
  it('requires approval for possible submissions and never acts after denial', async () => {
    const { flow, handle } = setup();
    await flow.call(ctx, 'flow_open', { provider: 'video' });
    await flow.call(ctx, 'flow_snapshot', { tab: 't1' });
    handle.mockImplementationOnce(async () => ({ result: { structuredContent: { tabs: [{ tab: 't1', url: FLOW_URLS.video }] } } }) as never);
    handle.mockImplementationOnce(async () => ({ result: { structuredContent: { answer: 'declined' } } }) as never);
    const result = await flow.call(ctx, 'flow_action', { tab: 't1', action: 'click', ref: 'e1', reason: 'Generate for 20 credits', cost: '20 credits' });
    expect((result as any).structuredContent.answer).toBe('declined');
    expect(handle.mock.calls.some(c => c[1].params.name === 'browser_click')).toBe(false);
  });
  it('captures a download in a unique trusted working directory after approval', async () => {
    const { handle } = setup();
    const cwd = await mkdtemp(join(tmpdir(), 'flow-cwd-'));
    const download = vi.fn(async (_ctx, _tab, _ref, directory) => {
      const path = join(directory, 'asset.mp4');
      await writeFile(path, 'media');
      return { path, bytes: 5, mimeType: 'video/mp4' };
    });
    try {
      const flow = new FlowController({ handle, download } as never, () => true);
      await flow.call(ctx, 'flow_open', { provider: 'video' });
      await flow.call(ctx, 'flow_snapshot', { tab: 't1' });
      const result = await flow.call(ctx, 'flow_download', { tab: 't1', ref: 'e1', reason: 'Download the completed clip' }, undefined, cwd) as any;
      expect(result.structuredContent.path).toMatch(/orqestria-media-[^/]+\/asset\.mp4$/);
      expect(download).toHaveBeenCalledOnce();
      expect(handle.mock.calls.some(c => c[1].params.name === 'browser_wait_for_user')).toBe(true);
      expect(handle.mock.calls.some(c => c[1].params.name === 'browser_click')).toBe(false);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
  it('denies a provider independently', async () => {
    const { handle } = setup();
    const flow = new FlowController({ handle } as never, (_project, provider) => provider === 'video');
    await expect(flow.call(ctx, 'flow_open', { provider: 'music' })).rejects.toThrow();
    expect(handle).not.toHaveBeenCalled();
    await expect(flow.call(ctx, 'flow_open', { provider: 'video' })).resolves.toBeDefined();
  });
  it('leaves password fields on provider pages to the person', async () => {
    const { handle } = setup();
    const flow = new FlowController({ handle, isPassword: async () => true } as never, () => true);
    await flow.call(ctx, 'flow_open', { provider: 'music' });
    await flow.call(ctx, 'flow_snapshot', { tab: 't1' });
    await expect(flow.call(ctx, 'flow_action', { tab: 't1', action: 'type', ref: 'e1', text: 'password' })).rejects.toThrow();
    expect(handle.mock.calls.some(c => c[1].params.name === 'browser_type')).toBe(false);
  });
  it('blocks Google authentication and redirects outside the provider', async () => {
    const { flow, setUrl } = setup();
    await flow.call(ctx, 'flow_open', { provider: 'video' });
    setUrl('https://accounts.google.com/signin');
    await expect(flow.call(ctx, 'flow_action', { tab: 't1', action: 'type', ref: 'e1', text: 'secret' })).rejects.toThrow();
    setUrl('https://example.com/');
    await expect(flow.call(ctx, 'flow_snapshot', { tab: 't1' })).rejects.toThrow();
  });
});

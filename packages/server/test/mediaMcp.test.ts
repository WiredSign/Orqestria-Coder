import { describe, expect, it, vi } from 'vitest';
import { MediaAccess } from '../src/media/access.ts';
import { handleMediaMcp } from '../src/media/mcpServer.ts';

const context = { projectId: 'project', agentId: 'agent', cwd: '/tmp', owner: { type: 'work_item' as const, id: 'task' }, mode: 'read_only' as const, readOnly: false };
function setup() {
  const service = { view: vi.fn(() => ({ providers: [] })), requestConnection: vi.fn(() => ({ requested: true })), speechGenerate: vi.fn(async () => ({ path: '/tmp/speech.wav' })) };
  const db = { prepare: () => ({ get: () => ({ status: 'active' }) }) } as any;
  const access = new MediaAccess({ db, service }); access.listening(12345);
  return { service, access };
}
describe('media MCP access', () => {
  it('advertises and invokes only permitted tools, rejecting secret fields', async () => {
    const { access, service } = setup(); const run = access.mint(context);
    expect(access.tools(run.token).map(t => t.name)).toContain('speech_generate');
    const call = (name: string, args: object) => handleMediaMcp(access, run.token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    expect((await call('media_request_connection', { provider: 'gemini', apiKey: 'secret' }))?.result).toMatchObject({ isError: true });
    expect(service.requestConnection).not.toHaveBeenCalled();
    expect((await call('media_request_connection', { provider: 'gemini' }))?.result).toMatchObject({ structuredContent: { requested: true } });
    run.release(); expect(access.contextFor(run.token)).toBeNull();
    expect((await call('speech_generate', { text: 'hello' }))?.result).toMatchObject({ isError: true });
    expect(service.speechGenerate).not.toHaveBeenCalled();
  });
  it('enforces reviewer restrictions on calls as well as listings', async () => {
    const { access, service } = setup(); const run = access.mint({ ...context, readOnly: true });
    expect(access.tools(run.token).map(t => t.name)).toEqual(['media_connections']);
    await expect(access.call(run.token, 'speech_generate', { text: 'hello' })).rejects.toThrow();
    await expect(access.call(run.token, 'media_request_connection', { provider: 'flow' })).rejects.toThrow();
    expect(service.speechGenerate).not.toHaveBeenCalled();
  });
  it('aborts active operations when the owning project becomes inactive', async () => {
    let active = true;
    const service = { view: () => ({}), requestConnection: () => ({}), speechGenerate: vi.fn(async (_ctx: unknown, _args: unknown, _options?: { signal: AbortSignal }) => ({})) };
    const db = { prepare: () => ({ get: () => ({ status: active ? 'active' : 'archived' }) }) } as any;
    const access = new MediaAccess({ db, service }); const run = access.mint(context);
    await access.call(run.token, 'speech_generate', { text: 'hello' });
    const signal = service.speechGenerate.mock.calls[0]![2]!.signal;
    active = false; expect(access.contextFor(run.token)).toBeNull(); expect(signal.aborted).toBe(true);
  });
  it('mints only run tokens for providers and revokes on cancellation', () => {
    const { access } = setup(); const abort = new AbortController();
    const agent = { id: 'agent', name: 'Agent', provider: 'codex' } as any;
    const run = access.runAccess(agent, 'project', '/tmp', { mode: 'workspace_write', owner: { type: 'work_item', workItemId: 'task' }, designChat: { signal: abort.signal } } as any)!;
    expect(Object.keys(run.codex.env!)).toEqual(['ORQESTRIA_MEDIA_TOKEN']);
    const token = run.codex.env!.ORQESTRIA_MEDIA_TOKEN!;
    expect(token.length).toBeGreaterThan(30); expect(access.contextFor(token)?.projectId).toBe('project');
    expect(run.codex.define!.orqestria_media).toMatchObject({ bearerTokenEnvVar: 'ORQESTRIA_MEDIA_TOKEN' });
    abort.abort(); expect(access.contextFor(token)).toBeNull();
  });
  it('rejects results of generation after the run is released', async () => {
    const { access, service } = setup(); const run = access.mint(context);
    let done!: (value: { path: string }) => void;
    service.speechGenerate.mockImplementation(() => new Promise(resolve => { done = resolve; }));
    const pending = access.call(run.token, 'speech_generate', { text: 'hello' });
    run.release(); done({ path: '/tmp/speech.wav' });
    await expect(pending).rejects.toThrow();
    const options = (service.speechGenerate.mock.calls[0] as unknown as unknown[])[2] as { signal: AbortSignal };
    expect(options.signal.aborted).toBe(true);
  });
  it('never relays unexpected provider error text', async () => {
    const { access, service } = setup(); const run = access.mint(context);
    service.speechGenerate.mockRejectedValue(new Error('secret-provider-token'));
    const reply = await handleMediaMcp(access, run.token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'speech_generate', arguments: { text: 'hello' } } });
    expect(reply?.result).toMatchObject({ isError: true }); expect(JSON.stringify(reply)).not.toContain('secret-provider-token');
  });
});

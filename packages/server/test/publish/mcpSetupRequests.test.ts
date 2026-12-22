import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runtime } from '../../src/runtime.ts';
import type { PublishCore } from '../../src/publish/service/core.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../helpers.ts';
let dir: string, rt: Runtime, projectId: string;
const owner = {type: 'conversation' as const, id: 'conversation-one'};
beforeEach(async () => { dir = scratchDir(); rt = makeRuntime(dir); projectId = (await rt.projects.register({repoPath: await makeRepo(dir)}, 'user')).id; });
afterEach(async () => { if (rt) { await rt.publish.idle(); rt.close(); } if (dir) cleanup(dir); });
const propose = (input: unknown) => rt.publish.mcpSetupRequests.propose(projectId, 'agent-one', owner, 'antigravity', input);
describe('owner-reviewed external MCP proposals', () => {
  it('stores a scoped public proposal without installing or assigning tools', () => {
    const request = propose({name: 'digitalocean', url: 'https://mcp.example.com/mcp'});
    expect(request).toMatchObject({projectId, agentId: 'agent-one', owner, provider: 'antigravity', status: 'pending', spec: {name: 'digitalocean', url: 'https://mcp.example.com/mcp'}});
    expect(request.reviewUrl).toBe(`#/publish/mcp-requests/${request.id}`);
    expect(propose(request.spec).id).toBe(request.id);
    expect(rt.publish.store.targetsOf(projectId)).toHaveLength(0);
  });
  it.each([
    {name: 'tool', url: 'http://mcp.example.com'},
    {name: 'tool', url: 'https://owner:secret@mcp.example.com'},
    {name: 'tool', url: 'https://mcp.example.com/?token=secret'},
    {name: 'tool', url: 'https://mcp.example.com/#secret'},
    {name: 'tool', url: 'https://127.0.0.1/mcp'},
    {name: 'tool', url: 'https://[::1]/mcp'},
    {name: 'tool', url: 'https://service.local/mcp'},
    {name: 'tool', url: 'https://mcp.example.com:3000/mcp'},
    {name: 'orqestria_publish', url: 'https://mcp.example.com'},
    {name: 'tool', url: 'https://mcp.example.com', command: 'rm -rf /'},
    {name: 'tool', url: 'https://mcp.example.com', headers: {Authorization: 'secret'}},
  ])('rejects unsafe or secret-bearing proposals without persisting them', input => {
    const before = rt.events.lastId(); expect(() => propose(input)).toThrow(); expect(rt.events.lastId()).toBe(before);
  });
  it('isolates projects and expires rather than silently reusing an old proposal', async () => {
    const request = propose({name: 'tool', url: 'https://mcp.example.com'});
    const other = (await rt.projects.register({repoPath: await makeRepo(dir, 'other')}, 'user')).id;
    expect(() => rt.publish.mcpSetupRequests.get(other, request.id)).toThrow();
    const core = (rt.publish as unknown as {core: PublishCore}).core;
    core.now = () => new Date(Date.parse(request.expiresAt) + 1);
    expect(rt.publish.mcpSetupRequests.get(projectId, request.id).status).toBe('expired');
    expect(propose(request.spec).id).not.toBe(request.id);
  });
});

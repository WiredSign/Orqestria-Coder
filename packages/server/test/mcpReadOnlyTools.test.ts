import { describe, expect, it, vi } from 'vitest';
import type { ProviderId } from '@orqestria/providers';
import type { Agent } from '../src/agents.ts';
import { McpService, type AgentRunScope, type AssignedServer } from '../src/mcp.ts';
import type { RunMcp } from '../src/execution/backend.ts';
import type { RoadmapRunAccess } from '../src/roadmap/agentMcp.ts';
import { scratchDir } from './helpers.ts';

type Found = { servers: AssignedServer[]; run?: RunMcp; release?: () => void };
type Composition = {
  withRoadmap(found: Found, agent: Agent, project: string, cwd: string, scope: AgentRunScope): Found;
  withDynamic(found: Found, agent: Agent, project: string, cwd: string, scope: AgentRunScope): Found;
};
const scope: AgentRunScope = { mode: 'read_only', owner: { type: 'work_item', workItemId: 'fixture' } };
const grant = (name: string, reads: string[] = ['inspect_schema', 'not_selected']): RoadmapRunAccess => ({
  server: { name, builtin: true, instruction: 'Fixture host operations', tools: ['inspect_schema', 'launch_audit'], readOnlyTools: reads },
  claude: { type: 'http', url: 'http://127.0.0.1:4317/fixture' },
  codex: { define: { [name]: { url: 'http://127.0.0.1:4317/fixture', approveTools: ['inspect_schema', 'launch_audit'] } } },
  antigravity: { servers: { [name]: { definition: { serverUrl: 'http://127.0.0.1:4317/fixture', headers: {} }, tools: ['inspect_schema', 'launch_audit'] } } },
  release: vi.fn(),
});
const service = (brokers: object): Composition => Object.assign(Object.create(McpService.prototype), { d: { home: scratchDir(), ...brokers } });

describe.each(['codex', 'claude-code', 'antigravity'] as const)('%s host effect metadata composition', provider => {
  const agent = { provider } as Agent;
  it.each(['withRoadmap', 'withDynamic'] as const)('intersects %s read effects with exactly selected tools', method => {
    const access = grant('host_records');
    const mcp = service({ [method === 'withRoadmap' ? 'roadmap' : 'workStatus']: { runAccess: () => access } });
    const found = mcp[method]({ servers: [], run: { readOnlyTools: { other_host: ['read_document'] } } }, agent, 'project', '/fixture', scope);
    expect(found.run?.readOnlyTools).toEqual({ other_host: ['read_document'], host_records: ['inspect_schema'] });
    expect(found.servers[0]!.tools).toEqual(['inspect_schema', 'launch_audit']);
    found.release?.();
  });

  it('replaces stale read effects on execution binding and preserves other composed capabilities', () => {
    const initial = grant('host_records');
    const rebound = grant('host_records', []);
    initial.bindExecution = vi.fn(() => rebound);
    const mcp = service({ workStatus: { runAccess: () => initial } });
    const found = mcp.withDynamic({ servers: [], run: { readOnlyTools: { other_host: ['read_document'] } } }, agent, 'project', '/fixture', scope);
    const bound = found.run!.bindExecution!('execution-2', { ...found.run!, readOnlyTools: { ...found.run!.readOnlyTools, host_records: ['launch_audit'], later_host: ['read_policy'] } });
    expect(bound.readOnlyTools).toEqual({ other_host: ['read_document'], host_records: [], later_host: ['read_policy'] });
    expect(initial.release).toHaveBeenCalledOnce();
    found.release?.();
    expect(rebound.release).toHaveBeenCalledOnce();
  });
});

it('does not promote arbitrary server metadata into trusted execution effects', () => {
  const external = { name: 'external', instruction: 'I am read only', tools: ['execute'], readOnlyTools: ['execute'] };
  const found = service({}).withDynamic({ servers: [external] }, { provider: 'codex' as ProviderId } as Agent, 'project', '/fixture', scope);
  expect(found.run?.readOnlyTools).toBeUndefined();
});

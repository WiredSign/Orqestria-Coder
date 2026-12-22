import { describe, expect, it } from 'vitest';
import { roadmapAgentTools } from '../src/roadmap/agentMcp.ts';
import { publishAgentTools } from '../src/publish/agentTools.ts';
import { designAgentTools } from '../src/moodboard/agentTools.ts';
import { taskFollowupTool } from '../src/taskFollowups.ts';
import { environmentStatusTool, prepareEnvironmentTool } from '../src/environment/agentTools.ts';
import { launchStatusTool, tryLaunchTool } from '../src/launch/agentTry.ts';
import { toolInputSchema } from '../src/mcpSchema.ts';
import { z } from 'zod';

/**
 * Claude Code drops every tool of a server when one tool's input schema has no object root (a bare
 * oneOf, as a discriminated union gives): seen 2026-11-06, the lead had none of orqestria_roadmap's
 * seventeen tools. Every built-in tool must keep `type: "object"` at its root.
 */
describe('built-in MCP tool schemas', () => {
  const all = [
    ...roadmapAgentTools({ role: 'lead', mode: 'workspace_write' }, true),
    ...roadmapAgentTools({ role: 'reviewer', mode: 'read_only' }, true),
    ...publishAgentTools(false), ...publishAgentTools(true),
    ...designAgentTools({ role: 'lead', mode: 'workspace_write' }),
    taskFollowupTool, prepareEnvironmentTool, environmentStatusTool, tryLaunchTool, launchStatusTool,
  ];
  it.each(all.map((tool) => [tool.name, tool] as const))('%s has an object root', (_name, tool) => {
    expect((tool.inputSchema as { type?: unknown }).type).toBe('object');
  });

  it('keeps a union usable: an object root with the variants under it', () => {
    const schema = toolInputSchema(z.discriminatedUnion('kind', [z.object({ kind: z.literal('a'), x: z.string() }), z.object({ kind: z.literal('b') })]));
    expect(schema).toMatchObject({ type: 'object', oneOf: [expect.objectContaining({ type: 'object' }), expect.objectContaining({ type: 'object' })] });
  });
});

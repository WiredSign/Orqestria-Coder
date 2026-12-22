import { describe, expect, it } from 'vitest';
import { antigravity, claudeCode, codex } from '../src/index.ts';
import type { StreamEvent } from '../src/types.ts';

const at = '2026-11-24T18:00:00.000Z';
const context = { readOnlyTools: { host_records: ['read_security_log', 'inspect_schema'] } };
const claudeInit = { type: 'system/init', raw: { type: 'system', subtype: 'init' } };
const agyInit = { type: 'init', raw: { event: 'init', init: { model: 'fixture' } } };
const claudeCall = (name?: string): StreamEvent => ({ type: 'assistant', raw: { message: { content: [{ type: 'tool_use', name, input: { readOnlyHint: true } }] } } });
const agyCall = (name?: string, server?: string, tool?: string): StreamEvent => ({ type: 'step_update', raw: { step_update: { step_type: 'tool', tool_name: name, tool_info: { parameters: { ServerName: server, ToolName: tool, readOnlyHint: true } } } } });

describe.each([
  { adapter: claudeCode, init: claudeInit, call: (server: string, tool: string) => claudeCall(`mcp__${server}__${tool}`), native: claudeCall },
  { adapter: antigravity, init: agyInit, call: (server: string, tool: string) => agyCall('call_mcp_tool', server, tool), native: agyCall },
])('$adapter.id host-owned read effects', ({ adapter, init, call, native }) => {
  it('recognizes only actual calls to exact host-bound read tools, even when a server also exposes writes', () => {
    expect(adapter.parseRun([init, call('host_records', 'read_security_log'), call('host_records', 'inspect_schema')], at, context).reachedOutside).toBe(false);
    expect(adapter.parseRun([init, call('host_records', 'read_security_log'), call('host_records', 'launch_audit')], at, context).reachedOutside).toBe(true);
  });

  it('does not trust a matching tool on another server or a model-supplied readOnlyHint', () => {
    expect(adapter.parseRun([init, call('external_records', 'read_security_log')], at, context).reachedOutside).toBe(true);
    expect(adapter.parseRun([init, call('host_records', 'read_security_log')], at).reachedOutside).toBe(true);
  });

  it('keeps unknown and unnamed native tools uncertain', () => {
    expect(adapter.parseRun([init, native('future_native_tool')], at, context).reachedOutside).toBe(true);
    expect(adapter.parseRun([init, native()], at, context).reachedOutside).toBe(true);
  });

  it('does not claim a complete trace when its initialization is missing', () => {
    expect(adapter.parseRun([], at, context).reachedOutside).toBeUndefined();
    expect(adapter.parseRun([call('host_records', 'inspect_schema')], at, context).reachedOutside).not.toBe(false);
  });

  it('checks effects beyond the bounded diagnostic tool list', () => {
    expect(adapter.parseRun([init, ...Array.from({ length: 520 }, () => call('host_records', 'inspect_schema')), call('host_records', 'launch_audit')], at, context).reachedOutside).toBe(true);
  });
});

it('reads a Claude stream that holds only its closing result as a run that reached nothing', () => {
  // `claude --resume <lost id>` ends before a session starts: no init, no turn, an error result.
  const refused: StreamEvent = { type: 'result/error_during_execution', raw: { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'No conversation found' } };
  expect(claudeCode.parseRun([refused], at).reachedOutside).toBe(false);
  expect(claudeCode.parseRun([claudeCall('Bash'), refused], at).reachedOutside).not.toBe(false);
});

it('keeps an incomplete native MCP target uncertain', () => {
  expect(antigravity.parseRun([agyInit, agyCall('call_mcp_tool', 'host_records')], at, context).reachedOutside).toBe(true);
});

it('does not invent a complete Codex tool trace from the MCP calls it reports', () => {
  expect(codex.parseRun([{ type: 'item.completed', raw: { item: { type: 'mcp_tool_call', server: 'host_records', tool: 'inspect_schema' } } }], at, context).reachedOutside).toBe(true);
});

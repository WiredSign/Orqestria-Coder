import { describe, expect, it } from 'vitest';
import { antigravity } from '../src/adapters/antigravity.ts';
import { claudeCode } from '../src/adapters/claude.ts';
import { codex } from '../src/adapters/codex.ts';

describe('the tools a run called', () => {
  it('reads Claude Code tool_use parts, MCP and built-in alike', () => {
    const run = claudeCode.parseRun([
      { type: 'assistant', raw: { type: 'assistant', message: { content: [{ type: 'text', text: 'Making the clip' }, { type: 'tool_use', id: 't1', name: 'mcp__media-studio__flow_chat', input: {} }] } } },
      { type: 'assistant', raw: { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: {} }] } } },
      { type: 'result/success', raw: { type: 'result', result: 'Done', session_id: 's' } },
    ], new Date().toISOString());
    expect(run.toolCalls).toEqual(['mcp__media-studio__flow_chat', 'Bash']);
  });

  it('reads Codex MCP tool calls in the same form', () => {
    const run = codex.parseRun([
      { type: 'item.completed', raw: { item: { type: 'mcp_tool_call', server: 'media-studio', tool: 'flow_chat' } } },
      { type: 'item.completed', raw: { item: { type: 'agent_message', text: 'Done' } } },
    ], new Date().toISOString());
    expect(run.toolCalls).toEqual(['mcp__media-studio__flow_chat']);
  });

  it('reads Antigravity built-in and MCP tool calls without duplicating ACTIVE and DONE updates for the same step', () => {
    const run = antigravity.parseRun([
      { type: 'step_update', raw: { event: 'step_update', step_update: { step_index: 1, step_type: 'tool', state: 'ACTIVE', tool_name: 'read_file', tool_info: { parameters: { Path: '/work/README.md' } } } } },
      { type: 'step_update', raw: { event: 'step_update', step_update: { step_index: 1, step_type: 'tool', state: 'DONE', tool_name: 'read_file', tool_info: { parameters: { Path: '/work/README.md' } } } } },
      { type: 'step_update', raw: { event: 'step_update', step_update: { step_index: 2, step_type: 'tool', state: 'ACTIVE', tool_name: 'call_mcp_tool', tool_info: { parameters: { ServerName: 'media-studio', ToolName: 'flow_chat' } } } } },
      { type: 'step_update', raw: { event: 'step_update', step_update: { step_index: 2, step_type: 'tool', state: 'DONE', tool_name: 'call_mcp_tool', tool_info: { parameters: { ServerName: 'media-studio', ToolName: 'flow_chat' } } } } },
      { type: 'result', raw: { event: 'result', result: { status: 'SUCCESS', response: 'Done' } } },
    ], new Date().toISOString());
    expect(run.toolCalls).toEqual(['read_file', 'mcp__media-studio__flow_chat']);
  });

  it('says nothing when no tool was called', () => {
    expect(codex.parseRun([{ type: 'item.completed', raw: { item: { type: 'agent_message', text: 'Done' } } }], new Date().toISOString()).toolCalls).toBeUndefined();
  });
});

describe('whether a Claude Code run reached beyond this machine', () => {
  const init = { type: 'system/init', raw: { type: 'system', subtype: 'init', session_id: 's', model: 'claude-opus-5-5' } };
  const call = (name: string) => ({ type: 'assistant', raw: { type: 'assistant', message: { content: [{ type: 'tool_use', id: name, name, input: {} }] } } });
  // ugyfelkapu-letolto (2026-11-06): a reviewer that only read images broke off, and the run waited on the person.
  it('says no for a run that only read, searched and listed, even when it broke off', () => {
    expect(claudeCode.parseRun([init, call('Read'), call('Glob'), call('Grep')], new Date().toISOString()).reachedOutside).toBe(false);
  });

  it('says yes once any other tool was called: a shell, the web or an MCP server', () => {
    for (const name of ['Bash', 'WebFetch', 'mcp__media-studio__flow_chat']) {
      expect(claudeCode.parseRun([init, call('Read'), call(name)], new Date().toISOString()).reachedOutside).toBe(true);
    }
  });

  it('says nothing when the stream never started', () => {
    expect(claudeCode.parseRun([], new Date().toISOString()).reachedOutside).toBeUndefined();
  });
});

describe('whether a Codex run reached beyond this machine', () => {
  const at = new Date().toISOString();
  const thread = { type: 'thread.started', raw: { type: 'thread.started', thread_id: 't' } };
  const item = (event: string, type: string) => ({ type: event, raw: { type: event, item: { type, text: 'x' } } });
  // hacker-gyakorlat (2026-11-24): a Codex lead exited 1 before any tool, and every answer of the person replayed the same hold.
  it('says no for a run that only thought and talked, or failed before its first item', () => {
    expect(codex.parseRun([thread, item('item.completed', 'reasoning'), item('item.completed', 'agent_message')], at).reachedOutside).toBe(false);
    expect(codex.parseRun([thread, { type: 'turn.failed', raw: { type: 'turn.failed', error: { message: 'boom' } } }], at).reachedOutside).toBe(false);
    expect(codex.parseRun([], at).reachedOutside).toBe(false);
  });

  it('says yes once any item does something: a command (started is enough), a file change, an MCP call, a search or an unknown kind', () => {
    for (const [event, type] of [['item.started', 'command_execution'], ['item.completed', 'file_change'], ['item.completed', 'mcp_tool_call'], ['item.completed', 'web_search'], ['item.completed', 'future_tool']]) {
      expect(codex.parseRun([thread, item(event!, type!)], at).reachedOutside).toBe(true);
    }
    expect(codex.parseRun([{ type: 'item/started', raw: { method: 'item/started', params: { item: { type: 'commandExecution' } } } }], at).reachedOutside).toBe(true);
  });
});

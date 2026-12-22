import { afterEach, describe, expect, it, vi } from 'vitest';
import { progressFromLine, runConsultation } from '../src/execution/consultProgress.ts';
import type { ExecutionRequest, ExecutionResult } from '../src/execution/backend.ts';

const result = (cancelled = false): ExecutionResult => ({ ok: !cancelled, cancelled, timedOut: false, exitCode: cancelled ? null : 0, quota: [], log: '', durationMs: 0 });
const request = (signal = new AbortController().signal) => ({ signal } as ExecutionRequest);
afterEach(() => vi.useRealTimers());

describe('consultation progress deadline', () => {
  it('does not dispatch a consultation already stopped by the person', async () => {
    const controller = new AbortController();
    controller.abort('person');
    const run = vi.fn(async () => result());
    expect(await runConsultation(run, request(controller.signal), 100)).toMatchObject({ ok: false, cancelled: true });
    expect(run).not.toHaveBeenCalled();
  });

  it('waits for idle engine cleanup before returning a retryable result', async () => {
    vi.useFakeTimers();
    let cleaned = false;
    let returned = false;
    const pending = runConsultation(async req => new Promise(resolve => req.signal.addEventListener('abort', () => {
      setTimeout(() => { cleaned = true; resolve(result(true)); }, 20);
    }, { once: true })), request(), 100).then(value => { returned = true; return value; });
    await vi.advanceTimersByTimeAsync(101);
    expect(returned).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(await pending).toMatchObject({ errorClass: 'turn_timeout' });
    expect(cleaned).toBe(true);
  });

  it('ends an idle engine as retryable without cancelling the parent', async () => {
    vi.useFakeTimers();
    let child!: AbortSignal;
    const parent = request();
    const pending = runConsultation(async req => {
      child = req.signal;
      return new Promise(resolve => child.addEventListener('abort', () => resolve(result(true)), { once: true }));
    }, parent, 100);
    await vi.advanceTimersByTimeAsync(101);
    expect(child.aborted).toBe(true);
    expect(parent.signal.aborted).toBe(false);
    expect(await pending).toMatchObject({ ok: false, cancelled: false, timedOut: true, errorClass: 'turn_timeout' });
  });

  it('allows new evidence past the initial deadline but ignores repeated evidence', async () => {
    vi.useFakeTimers();
    let active!: ExecutionRequest;
    const pending = runConsultation(async req => {
      active = req;
      return new Promise(resolve => req.signal.addEventListener('abort', () => resolve(result(true)), { once: true }));
    }, request(), 100);
    await vi.advanceTimersByTimeAsync(80);
    active.onProgress?.('read:file-a');
    await vi.advanceTimersByTimeAsync(80);
    expect(active.signal.aborted).toBe(false);
    active.onProgress?.('read:file-a');
    await vi.advanceTimersByTimeAsync(21);
    expect(active.signal.aborted).toBe(true);
    await pending;
  });

  it('bounds even a run that continually reports new evidence and cleans up timers', async () => {
    vi.useFakeTimers();
    let active!: ExecutionRequest;
    const pending = runConsultation(async req => {
      active = req;
      return new Promise(resolve => req.signal.addEventListener('abort', () => resolve(result(true)), { once: true }));
    }, request(), 100);
    for (let i = 0; i < 7; i++) {
      await vi.advanceTimersByTimeAsync(80);
      active.onProgress?.('new-' + i);
    }
    expect(active.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(41);
    expect(await pending).toMatchObject({ errorClass: 'turn_timeout' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves a person stopping the entire run', async () => {
    const controller = new AbortController();
    const pending = runConsultation(async req => new Promise(resolve => req.signal.addEventListener('abort', () => resolve(result(true)), { once: true })), request(controller.signal), 100);
    controller.abort('person');
    expect(await pending).toMatchObject({ cancelled: true, timedOut: false });
  });
});

describe('provider progress evidence', () => {
  it('recognizes Codex goal-loop evidence without treating starts, failures or waiting as progress', () => {
    const progress = progressFromLine();
    const event = (item: Record<string, unknown>, method = 'item/completed') => JSON.stringify({ method, params: { threadId: 't1', item } });
    const command = { type: 'commandExecution', command: 'rg archive', aggregatedOutput: 'archive reference', exitCode: 0 };
    const evidence = progress(event(command));
    expect(evidence).toBeTypeOf('string');
    expect(progress(event(command, 'item/started'))).toBeNull();
    expect(progress(event({ ...command, exitCode: 1 }))).toBeNull();
    expect(progress(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'rg archive', aggregated_output: 'archive reference', exit_code: 0 } }))).toBe(evidence);
    const tool = { type: 'mcpToolCall', server: 'archive', tool: 'search', status: 'completed', arguments: { query: 'preservation' }, result: { content: ['evidence'] } };
    expect(progress(event(tool))).toBeTypeOf('string');
    expect(progress(event({ ...tool, tool: 'wait' }))).toBeNull();
    expect(progress(event({ ...tool, status: 'failed', error: { message: 'Unavailable' } }))).toBeNull();
    expect(progress(event({ type: 'webSearch', query: 'archive preservation sources' }))).toBeTypeOf('string');
    expect(progress(event({ type: 'agentMessage', text: 'Evidence from the archive.' }))).toBeTypeOf('string');
    expect(progress(JSON.stringify({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { total: { outputTokens: 5 } } } }))).toBeNull();
  });
  // Shapes from OpenAI's official sdk/typescript/src/items.ts.
  it('counts completed Codex research results, excluding failures and waiting calls', () => {
    const progress = progressFromLine();
    const mcp = (tool: string, status = 'completed', error?: object) => JSON.stringify({ type: 'item.completed', item: {
      type: 'mcp_tool_call', server: 'reference', tool, status, arguments: { query: 'documentation' },
      result: { content: [{ type: 'text', text: 'Source evidence' }], structured_content: null }, ...(error ? { error } : {}),
    } });
    expect(progress(mcp('search'))).toBeTypeOf('string');
    expect(progress(mcp('search', 'failed', { message: 'Unavailable' }))).toBeNull();
    expect(progress(mcp('wait'))).toBeNull();
    expect(progress(JSON.stringify({ type: 'item.completed', item: { type: 'web_search', query: 'official documentation' } }))).toBeTypeOf('string');
    expect(progress(JSON.stringify({ type: 'item.started', item: { type: 'web_search', query: 'official documentation' } }))).toBeNull();
  });

  it('recognizes Antigravity tool_info parameters on successful completion without counting its errors', () => {
    const progress = progressFromLine();
    const step = (state: string, path: string, error?: object) => JSON.stringify({ event: 'step_update', step_update: {
      step_index: 2, step_type: 'tool', state, tool_name: 'read_file',
      tool_info: { name: 'read_file', parameters: { Path: path }, ...(error ? { error } : {}) },
    } });
    expect(progress(step('ACTIVE', 'a.md'))).toBeNull();
    expect(progress(step('ERROR', 'a.md', { type: 'TOOL_ERROR' }))).toBeNull();
    expect(progress(step('DONE', 'a.md', { type: 'TOOL_ERROR' }))).toBeNull();
    const completed = progress(step('DONE', 'a.md'));
    expect(completed).toBeTypeOf('string');
    expect(progress(step('DONE', 'a.md'))).toBe(completed);
    expect(progress(step('DONE', 'b.md'))).not.toBe(completed);
  });

  it('tracks Claude tools even when an assistant message contains text before the tool', () => {
    const progress = progressFromLine();
    progress(JSON.stringify({ type: 'assistant', message: { content: [
      { type: 'text', text: 'Inspecting the reference.' },
      { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'reference.md' } },
    ] } }));
    expect(progress(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'reference' }] } }))).toBeTypeOf('string');
  });

  it('recognizes the observed Antigravity response stream with a newline-only DONE event', () => {
    const progress = progressFromLine();
    expect(progress(JSON.stringify({ step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'A useful planning result.' } }))).toBeNull();
    expect(progress(JSON.stringify({ step_update: { step_type: 'agent_response', state: 'DONE', text_delta: '\n' } }))).toBeTypeOf('string');
  });

  it('matches Claude successful tool results to inputs and ignores errors', () => {
    const progress = progressFromLine();
    const start = (id: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: 'reference.md' } }] } });
    const end = (id: string, is_error = false) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error, content: 'reference contents' }] } });
    expect(progress(start('one'))).toBeNull();
    const first = progress(end('one'));
    expect(first).toBeTypeOf('string');
    progress(start('two'));
    expect(progress(end('two'))).toBe(first);
    progress(start('error'));
    expect(progress(end('error', true))).toBeNull();
  });

  it('accepts successful command results but not starts, failures or waiting tools', () => {
    const progress = progressFromLine();
    const command = (type: string, exit_code: number) => JSON.stringify({ type, item: { type: 'command_execution', command: 'rg references', aggregated_output: 'found reference', exit_code } });
    expect(progress(command('item.started', 0))).toBeNull();
    expect(progress(command('item.completed', 1))).toBeNull();
    expect(progress(command('item.completed', 0))).toBeTypeOf('string');
    expect(progress(JSON.stringify({ step_update: { step_type: 'tool', state: 'DONE', tool_name: 'wait', output: 'still waiting' } }))).toBeNull();
  });
});

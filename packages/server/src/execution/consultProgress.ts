import { createHash } from 'node:crypto';
import type { ExecutionRequest, ExecutionResult } from './backend.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const record = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
export const CONSULTATION_MAX_IDLE_WINDOWS = 6;

const waiting = /^(?:wait(?:_\d+_seconds)?|command_status|list_permissions)$/i;

/** Evidence only, never UI text. Starts, usage counters and waiting heartbeats do not renew a run. */
export function progressFromLine(): (line: string) => string | null {
  const tools = new Map<string, { name: string; input: unknown }>();
  let response = '';
  return (line) => {
    let event: Record<string, unknown> | null;
    try { event = record(JSON.parse(line)); } catch { return null; }
    if (!event) return null;
    // Codex exec and its goal-loop app-server report the same evidence with different wire shapes.
    const goalItem = event.method === 'item/completed' ? record(record(event.params)?.item) : null;
    const item = goalItem ?? record(event.item);
    if ((event.type === 'item.completed' || goalItem) && item) {
      if ((item.type === 'command_execution' || item.type === 'commandExecution') && (item.exit_code ?? item.exitCode) === 0 && typeof item.command === 'string') return digest(['command', item.command, item.aggregated_output ?? item.aggregatedOutput]);
      if ((item.type === 'mcp_tool_call' || item.type === 'mcpToolCall') && item.status === 'completed' && !item.error
        && typeof item.tool === 'string' && !waiting.test(item.tool) && item.result !== undefined) return digest([item.server, item.tool, item.arguments, item.result]);
      if ((item.type === 'web_search' || item.type === 'webSearch') && typeof item.query === 'string' && item.query.trim()) return digest(['web_search', item.query.trim()]);
      if ((item.type === 'agent_message' || item.type === 'agentMessage') && typeof item.text === 'string' && item.text.trim()) return digest(['answer', item.text.trim()]);
    }
    const message = record(event.message);
    if (Array.isArray(message?.content)) {
      let evidence: string | null = null;
      for (const block of message.content) {
        const part = record(block);
        if (!part) continue;
        if (part.type === 'tool_use' && typeof part.id === 'string' && typeof part.name === 'string' && tools.size < 512) tools.set(part.id, { name: part.name, input: part.input });
        if (part.type === 'tool_result' && typeof part.tool_use_id === 'string') {
          const tool = tools.get(part.tool_use_id);
          tools.delete(part.tool_use_id);
          if (tool && !waiting.test(tool.name) && !part.is_error && part.content !== undefined) evidence = digest([tool.name, tool.input, part.content]);
        }
        if (event.type === 'assistant' && part.type === 'text' && typeof part.text === 'string' && part.text.trim()) evidence = digest(['answer', part.text.trim()]);
      }
      if (evidence) return evidence;
    }
    const step = record(event.step_update);
    if (step?.step_type === 'agent_response') {
      if (typeof step.text_delta === 'string') response = (response + step.text_delta).slice(-8192);
      if (step.state === 'DONE' || response.trim().length >= 256) {
        const text = response.trim();
        response = '';
        if (text) return digest(['answer', text]);
      }
    }
    if (step?.state === 'DONE') {
      // Do not infer progress from a tool name or a changing step id alone.
      const info = record(step.tool_info);
      const input = step.input ?? step.arguments ?? info?.parameters;
      const output = step.output ?? step.result;
      const parameters = record(input);
      if (step.step_type === 'tool' && typeof step.tool_name === 'string' && !waiting.test(step.tool_name)
        && step.is_error !== true && !info?.error && (output !== undefined || (parameters && Object.keys(parameters).length > 0))) return digest([step.tool_name, input, output]);
    }
    return null;
  };
}

/** Stop one idle engine, await its cleanup, then let the engine chain continue. Parent stops remain stops. */
export async function runConsultation(
  run: (request: ExecutionRequest) => Promise<ExecutionResult>, request: ExecutionRequest, idleMs: number,
): Promise<ExecutionResult> {
  if (request.signal.aborted) return { ok: false, processStarted: false, cancelled: true, timedOut: false, exitCode: null, quota: [], log: '', durationMs: 0 };
  const controller = new AbortController();
  const seen = new Set<string>();
  const stop = () => controller.abort('consultation_idle');
  let timer = setTimeout(stop, idleMs);
  // Progress can extend the initial deadline, but never create an unbounded invocation.
  const ceiling = setTimeout(stop, idleMs * CONSULTATION_MAX_IDLE_WINDOWS);
  const signal = AbortSignal.any([request.signal, controller.signal]);
  try {
    const result = await run({ ...request, signal, onProgress: (evidence) => {
      if (signal.aborted || seen.has(evidence) || seen.size >= 512) return;
      seen.add(evidence);
      clearTimeout(timer);
      timer = setTimeout(stop, idleMs);
      request.onProgress?.(evidence);
    } });
    return controller.signal.aborted && !request.signal.aborted
      ? { ...result, ok: false, cancelled: false, timedOut: true, errorClass: 'turn_timeout' }
      : result;
  } finally {
    clearTimeout(timer);
    clearTimeout(ceiling);
  }
}

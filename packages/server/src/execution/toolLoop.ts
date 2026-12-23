/**
 * Finds an agent that keeps making the same tool calls and getting the same results back, fast:
 * it writes all the time, so the silence watchdog never fires, and only the run's frame would end it.
 *
 * A completed call is its name, its input and its result, read from the CLI's own stream (Claude Code's
 * tool_use/tool_result pair, a Codex item when it completes, an Antigravity tool step when it is done).
 * A loop is a cycle of one to five such calls repeated back to back, whole, `repeats` times within
 * `windowMs`. Polling a long job is not one: its result changes, or it waits between calls.
 * A result that only acknowledges (`{"outcome":"done"}`) shows nothing of the state it left, so a cycle of such
 * calls alone (Tab pressed through a page) is one only after ten times as many repeats.
 * (The rule follows gemini-cli's loopDetectionService, which stops on a cycle of identical calls.)
 */

export interface ToolLoop {
  /** How many calls the repeated stretch held. */
  calls: number;
  /** The tool the cycle ended on. */
  tool: string;
}

/** How many times more repeats a cycle needs whose results only acknowledge. */
const ACKNOWLEDGED = 10;

interface Call { key: string; tool: string; acknowledged: boolean }
interface Completed extends Call { at: number }

export class ToolLoopWatch {
  private readonly repeats: number;
  private readonly maxCycle: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly pending = new Map<string, { tool: string; input: string }>();
  private readonly calls: Completed[] = [];
  private found: ToolLoop | null = null;

  constructor(options: { repeats?: number; maxCycle?: number; windowMs?: number; now?: () => number } = {}) {
    this.repeats = options.repeats ?? 10;
    this.maxCycle = options.maxCycle ?? 5;
    this.windowMs = options.windowMs ?? 200_000;
    this.now = options.now ?? Date.now;
  }

  /** The loop found so far, if any. */
  get loop(): ToolLoop | null {
    return this.found;
  }

  /** Reads one stdout line; returns the loop once one is found. */
  feed(line: string): ToolLoop | null {
    if (this.found) return this.found;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return null;
    }
    if (!isRecord(event)) return null;
    for (const call of this.completed(event)) {
      this.calls.push({ ...call, at: this.now() });
      if (this.calls.length > this.maxCycle * this.repeats * ACKNOWLEDGED) this.calls.shift();
      this.found = this.check();
      if (this.found) break;
    }
    return this.found;
  }

  private completed(event: Record<string, unknown>): Call[] {
    const out: Call[] = [];
    // Claude Code: the call in an assistant message, its result in the next user message.
    const content = isRecord(event.message) && Array.isArray(event.message.content) ? event.message.content : [];
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (event.type === 'assistant' && block.type === 'tool_use' && typeof block.name === 'string' && typeof block.id === 'string') {
        this.pending.set(block.id, { tool: block.name, input: stable(block.input) });
      }
      if (event.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        const call = this.pending.get(block.tool_use_id);
        if (!call) continue;
        this.pending.delete(block.tool_use_id);
        out.push({ tool: call.tool, acknowledged: acknowledges(block.content), key: `${call.tool}\u0000${call.input}\u0000${stable(block.content)}\u0000${block.is_error === true}` });
      }
    }
    // Codex: an item when it completes, with its result in it; the app-server's the same, in camelCase.
    const item = event.type === 'item.completed' && isRecord(event.item) ? event.item
      : event.method === 'item/completed' && isRecord(event.params) && isRecord(event.params.item) ? event.params.item : undefined;
    if (item && typeof item.type === 'string') {
      const { id: _id, ...rest } = item;
      // An item that names only its kind (Codex's view_image) says nothing of its input or result: no evidence of a repeat.
      const said = Object.keys(rest).some((key) => key !== 'type' && key !== 'tool' && key !== 'status');
      if (said) out.push({ tool: typeof item.tool === 'string' ? item.tool : item.type, acknowledged: acknowledges(item.result), key: stable(rest) });
    }
    // Antigravity: a tool step when it is done, with its parameters and output.
    const step = isRecord(event.step_update) ? event.step_update : undefined;
    if (step?.step_type === 'tool' && step.state === 'DONE' && typeof step.tool_name === 'string') {
      const info = isRecord(step.tool_info) ? step.tool_info : {};
      out.push({ tool: step.tool_name, acknowledged: acknowledges(info.output), key: `${step.tool_name}\u0000${stable(info.parameters)}\u0000${stable(info.output)}` });
    }
    return out;
  }

  private check(): ToolLoop | null {
    const calls = this.calls;
    for (let cycle = 1; cycle <= this.maxCycle; cycle++) {
      const blind = calls.slice(-cycle).every((call) => call.acknowledged);
      const span = cycle * this.repeats * (blind ? ACKNOWLEDGED : 1);
      if (calls.length < span) continue;
      const start = calls.length - span;
      if (calls[calls.length - 1]!.at - calls[start]!.at > this.windowMs) continue;
      let repeated = true;
      for (let i = start + cycle; i < calls.length && repeated; i++) repeated = calls[i]!.key === calls[i - cycle]!.key;
      if (repeated) return { calls: span, tool: calls[calls.length - 1]!.tool };
    }
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a tool's result says only that the call was carried out: a flat JSON object of `true` and "done". */
function acknowledges(result: unknown): boolean {
  if (Array.isArray(result)) return result.length > 0 && result.every(acknowledges);
  if (isRecord(result)) return acknowledges(result.content ?? result.text);
  if (typeof result !== 'string') return false;
  try {
    const said: unknown = JSON.parse(result);
    const values = isRecord(said) ? Object.values(said) : [];
    return values.length > 0 && values.every((value) => value === true || value === 'done');
  } catch {
    return false;
  }
}

/** JSON with object keys sorted, so the same input written in another order is the same call. */
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => isRecord(inner)
    ? Object.fromEntries(Object.keys(inner).sort().map((key) => [key, inner[key]])) : inner) ?? '';
}

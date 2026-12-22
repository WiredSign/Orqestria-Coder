import type { ErrorClass, StreamEvent } from './types.ts';

/** Parses JSON Lines output; non-JSON lines become `text` events so nothing is silently lost. */
export function parseJsonLines(text: string): StreamEvent[] {
  const events: StreamEvent[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const raw: unknown = JSON.parse(trimmed);
      events.push({ type: eventType(raw), raw });
    } catch {
      events.push({ type: 'text', raw: trimmed });
    }
  }
  return events;
}

/** Claude and Codex name events with `type`; Antigravity's agy uses `event`. */
export function eventType(raw: unknown): string {
  if (!isRecord(raw)) return 'unknown';
  const type = typeof raw.type === 'string'
    ? raw.type
    : typeof raw.event === 'string'
      ? raw.event
      : isRecord(raw.msg) && typeof raw.msg.type === 'string' ? raw.msg.type
        // A JSON-RPC notification (Codex's app-server): its method names it.
        : typeof raw.method === 'string' ? raw.method : 'unknown';
  return typeof raw.subtype === 'string' ? `${type}/${raw.subtype}` : type;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Whether a message carries a block a program reads: JSON in a fenced block under a tag, or as the whole message.
 * A code snippet is no such block.
 */
export function carriesBlock(text: string): boolean {
  const fenced = [...text.matchAll(/(?:^|\n)```[^\s`][^\n]*\n([\s\S]*?)\n```/g)].map((match) => match[1] ?? '');
  return [text, ...fenced].some((body) => {
    const value = body.trim();
    if (!/^[[{]/.test(value)) return false;
    try {
      JSON.parse(value);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * A run's answer among the messages that closed a turn since its last tool call (`closed`), `last` being the run's
 * final one, or none when it ended without one. A goal loop sends a finished run on when its judge disagrees, and
 * with nothing left to do the next message may only point back ("the blocks are in my previous answer", a run of
 * 2026-11-10). The run did nothing between those messages, so the latest one that carries a block still stands.
 * A last message with a block of its own is the answer as it is, also where it left another block out on purpose.
 */
export function standingAnswer(last: string | undefined, closed: readonly string[]): string | undefined {
  return last !== undefined && carriesBlock(last) ? last : closed.findLast(carriesBlock) ?? last;
}

/** Every object anywhere in the stream whose key looks like rate-limit or quota data. */
export function findRateLimitNodes(raw: unknown, path = '$'): Array<{ path: string; key: string; value: unknown }> {
  const found: Array<{ path: string; key: string; value: unknown }> = [];
  if (Array.isArray(raw)) {
    raw.forEach((item, i) => found.push(...findRateLimitNodes(item, `${path}[${i}]`)));
  } else if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (/rate_?limit|ratelimit|quota|usage_?limit/i.test(key)) found.push({ path: `${path}.${key}`, key, value });
      found.push(...findRateLimitNodes(value, `${path}.${key}`));
    }
  }
  return found;
}

/** Converts epoch seconds or milliseconds, or an ISO string, to ISO. */
export function toIso(value: unknown): string | undefined {
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  const n = num(value);
  if (n === undefined) return undefined;
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();
}

/** Shared error taxonomy; adapters add CLI-specific signals on top. */
export function classifyText(text: string, timedOut = false): ErrorClass {
  if (timedOut) return 'timeout';
  // A dot between digits (`gpt-5.6-luna`) is part of a model id; any other dot ends the sentence or names a file.
  if (/model\b(?:[^.]|(?<=\d)\.(?=\d)){0,80}?\b(not supported|not found|not available|does not exist)/i.test(text)) return 'model_unsupported'; // keyword-ok: CLI error text
  // Claude Code's wording for an unknown model, and the API's 404 body (`not_found_error` … `"model: <id>"`).
  if (/issue with the selected model\b|\bnot_found_error\b[^\n]{0,120}?\bmodel: /i.test(text)) return 'model_unsupported'; // keyword-ok: CLI error text
  if (/permission that headless mode cannot prompt|no approval surface|permission for this tool use was denied/i.test(text)) return 'permission_denied';
  // A request that cannot fit must be reduced/replanned, not charged to the account's
  // quota or replayed unchanged on every provider. Keep the existing non-retryable class.
  const accountLimit = /quota|credits|billing|usage limit|weekly limit|5-hour limit|rate.?limit|\b429\b|too many requests|\b[tr]pm\b|per (?:minute|hour|day)/i.test(text);
  if (!accountLimit && (/context[_ -](?:length|window)[_ -](?:exceeded|limit)|maximum context length|exceed(?:s|ed)?[^.\n]{0,60}context (?:window|length)/i.test(text)
    || /(?:prompt|input)(?: is)? too long/i.test(text)
    || /(?:input|output)[_ -]tokens?(?:[_ -]limit)?[_ -](?:reached|exceeded)|max(?:imum)?[_ -](?:output[_ -])?tokens?[^.\n]{0,40}(?:exceeded|reached)/i.test(text))) return 'invalid_output';
  if (/usage limit|quota|limit reached|exceeded your|out of credits|weekly limit|5-hour limit|hit your limit/i.test(text)) return 'quota_exhausted';
  if (/rate.?limit|\b429\b|too many requests|overloaded|\b529\b|model is at capacity/i.test(text)) return 'rate_limited';
  if (/not logged in|unauthori[sz]ed|\b401\b|please log ?in|authenticat/i.test(text)) return 'auth';
  if (/\bspawn \S+ ENOENT\b/.test(text)) return 'not_installed';
  // Node's codes, and Codex's (Rust) wording for a request that never reached its service.
  if (/ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|network error|fetch failed|stream disconnected before completion|error sending request for url|dns error|failed to lookup address/i.test(text)) return 'network'; // keyword-ok: CLI error text
  return 'unknown';
}

/**
 * A run's error class: the CLI's own error events first, stderr only when they name nothing. Stderr also
 * carries what MCP servers from a person's own CLI config log while starting (an OAuth header, a refused
 * connection), which says nothing about why this run ended.
 */
export function classifyRun(stderr: string, events: StreamEvent[]): ErrorClass {
  const own = classifyText(errorText(events));
  return own !== 'unknown' ? own : classifyText(`${stderr}\n${errorText(events)}`);
}

export function errorText(events: StreamEvent[]): string {
  return events
    .filter((e) => /error|fail/i.test(e.type) || (isRecord(e.raw) && (e.raw.is_error === true || Boolean(e.raw.error))))
    .map((e) => JSON.stringify(e.raw))
    .join('\n');
}

const STRUCTURAL_KEYS = new Set([
  'event', 'type', 'subtype', 'method', 'id', 'item_id', 'tool_use_id',
  'conversation_id', 'session_id', 'thread_id', 'turn_id',
  'state', 'status', 'step_type', 'tool_name', 'name',
  'server', 'ServerName', 'tool', 'ToolName',
  'model', 'agent_mode', 'permission_mode', 'cwd',
  'path', 'Path', 'file_path', 'DirectoryPath', 'SearchPath', 'TargetFile',
  'command', 'CommandLine', 'cmd', 'url', 'Url', 'uri', 'Uri',
  'error_class', 'code', 'reason', 'window',
]);

const DIAGNOSTIC_KEYS = new Set(['error', 'message', 'stderr']);

function compactJsonValue(value: unknown, key = ''): unknown {
  if (typeof value === 'string') {
    const limit = STRUCTURAL_KEYS.has(key) ? 1024 : DIAGNOSTIC_KEYS.has(key) ? 600 : 200;
    return value.length > limit ? `${value.slice(0, limit)}…` : value;
  }
  if (Array.isArray(value)) return value.map((item) => compactJsonValue(item, key));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = compactJsonValue(v, k);
    return out;
  }
  return value;
}

function codexItemId(raw: Record<string, unknown>, kind: 'started' | 'completed'): string | undefined {
  const type = eventType(raw);
  if (type !== `item.${kind}` && type !== `item/${kind}`) return undefined;
  const item = isRecord(raw.item) ? raw.item : isRecord(raw.params) && isRecord(raw.params.item) ? raw.params.item : undefined;
  return item ? str(item.id) : undefined;
}

/**
 * Compacts a complete `stream-json` execution transcript so verbose streaming deltas, duplicated
 * `ACTIVE`/`DONE` or `item.started`/`item.completed` events, and multi-kilobyte file contents or
 * command outputs fit within the stored execution log without losing the `init` header, tool call
 * sequence, file paths, commands, usage, or terminal error diagnostics.
 */
export function compactStreamLog(text: string): string {
  const lines = text.split('\n');
  type ParsedLine = { raw?: Record<string, unknown>; text: string };
  const parsed: ParsedLine[] = [];
  const lastToolStepLine = new Map<number, number>();
  const completedCodexItems = new Set<string>();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const val: unknown = JSON.parse(trimmed);
      if (isRecord(val)) {
        const idx = parsed.length;
        parsed.push({ raw: val, text: trimmed });
        if (val.event === 'step_update' && isRecord(val.step_update) && val.step_update.step_type === 'tool') {
          const stepIndex = num(val.step_update.step_index);
          if (stepIndex !== undefined) lastToolStepLine.set(stepIndex, idx);
        }
        const completedId = codexItemId(val, 'completed');
        if (completedId) completedCodexItems.add(completedId);
        continue;
      }
    } catch {
      // Keep non-JSON stderr/stdout lines in place.
    }
    parsed.push({ text: trimmed });
  }

  const out: string[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const entry = parsed[i]!;
    const raw = entry.raw;
    if (!raw) {
      out.push(entry.text.length > 600 ? `${entry.text.slice(0, 600)}…` : entry.text);
      continue;
    }
    if (raw.event === 'step_update' && isRecord(raw.step_update)) {
      const step = raw.step_update;
      const stepIndex = num(step.step_index);
      if (step.step_type === 'tool' && stepIndex !== undefined && lastToolStepLine.get(stepIndex) !== i) {
        continue;
      }
      if (step.step_type === 'agent_response' || step.step_type === 'thinking') {
        let delta = str(step.text_delta) ?? '';
        let state = step.state;
        let usage = step.usage;
        while (i + 1 < parsed.length) {
          const nextRaw = parsed[i + 1]?.raw;
          if (!nextRaw || nextRaw.event !== 'step_update' || !isRecord(nextRaw.step_update)) break;
          const nextStep = nextRaw.step_update;
          if (nextStep.step_type !== step.step_type || num(nextStep.step_index) !== stepIndex) break;
          if (delta.length < 240) delta += str(nextStep.text_delta) ?? '';
          state = nextStep.state ?? state;
          usage = nextStep.usage ?? usage;
          i++;
        }
        const folded: Record<string, unknown> = {
          ...raw,
          step_update: {
            ...step,
            ...(state !== undefined ? { state } : {}),
            ...(delta ? { text_delta: delta } : {}),
            ...(usage !== undefined ? { usage } : {}),
          },
        };
        out.push(JSON.stringify(compactJsonValue(folded)));
        continue;
      }
    }
    const startedId = codexItemId(raw, 'started');
    if (startedId && completedCodexItems.has(startedId)) continue;
    out.push(JSON.stringify(compactJsonValue(raw)));
  }
  return out.join('\n');
}

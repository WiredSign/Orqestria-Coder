/**
 * Google Antigravity CLI (`agy`). The PRD made Antigravity conditional on a controllable,
 * supported interface; `agy -p --output-format stream-json` is that interface.
 *
 * Observed stream (agy 1.3.6, 2026-10-16), one JSON object per line keyed by `event`:
 *   {"event":"init","conversation_id":"…","init":{"model":"…","cwd":"…","tools":[…],"permission_mode":"request-review"}}
 *   {"event":"step_update","step_update":{"step_type":"agent_response","state":"ACTIVE","text_delta":"OK"}}
 *   {"event":"step_update","step_update":{…,"state":"DONE","usage":{"input_tokens":…,"output_tokens":…,"cache_read_tokens":…}}}
 *   {"event":"result","result":{"status":"SUCCESS","response":"OK\n","usage":{…},"num_turns":1}}
 */
import { foldEffortVariants } from '../modelOptions.ts';
import { classifyRun, findRateLimitNodes, isRecord, num, str, toIso } from '../stream.ts';
import type { ParsedRun, ParseRunContext, ProviderAdapter, QuotaObservation, StreamEvent, UsageObservation } from '../types.ts';

export const antigravity: ProviderAdapter = {
  id: 'antigravity',
  displayName: 'Antigravity',
  binary: 'agy',
  // `agy models` gives ids and names, nothing that says which family is the small one, and its families
  // were renamed before (flash and argon, then neon, carbon and hydrogen): none is named here.
  cheapModel: null,

  smokeArgs(prompt, _cwd, model) {
    return [
      '-p', prompt,
      '--output-format', 'stream-json',
      '--mode', 'plan', // planning mode: no edits
      ...(model ? ['--model', model] : []),
      '--print-timeout', '120s',
    ];
  },

  taskArgs(prompt, options) {
    // The whole turn's limit: 150 s, or what the run asks for (a tool whose calls can take minutes).
    const turn = options.turnTimeoutSec;
    const args = [
      '-p', prompt,
      '--output-format', 'stream-json',
      '--print-timeout', `${turn !== undefined && Number.isSafeInteger(turn) && turn > 0 ? turn : 150}s`,
    ];
    if (options.model) args.push('--model', options.model);
    if (options.expertContext || options.mode === 'read_only') args.push('--mode', 'plan');
    else {
      args.push('--mode', 'accept-edits');
      // Orqestria already confines this process and every command it starts. A nested
      // native sandbox cannot start there (macOS sandbox_apply returns EPERM).
      // Standalone runs retain Antigravity's own terminal restrictions.
      if (!options.externallySandboxed) args.push('--sandbox');
    }
    // Attached files, readable from their folders ("Add a directory to the workspace", repeatable).
    if (options.expertContext?.repository !== 'none') for (const dir of options.readDirs ?? []) args.push('--add-dir', dir);
    if (options.expertContext) args.push('--disable-slash-commands');
    if (options.expertContext?.repository === 'none') {
      // Native local tools are unnecessary when all model input is in the prompt. The OS boundary
      // independently denies the project's roots. search_web has no supported native switch.
      args.push('--settings', JSON.stringify({ permissions: { deny: ['read_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)'] } }));
    }
    // Listed models carry their effort in the name; --effort is for one that does not.
    if (options.effort) args.push('--effort', options.effort);
    if (options.resumeSessionId && !options.expertContext) args.push('--conversation', options.resumeSessionId);
    return args;
  },

  authArgs() {
    // agy has no auth status command; listing models needs a signed-in account.
    return ['models'];
  },

  parseAuth(stdout, exitCode) {
    if (exitCode === null) return { state: 'error', source: 'agy models' };
    const models = stdout.split('\n').filter((line) => {
      const [id, name] = line.split('\t');
      return id?.trim() && name?.trim();
    }).length;
    if (exitCode === 0 && models > 0) return { state: 'logged_in', source: `agy models (${models} models listed)` };
    if (/\b(?:not (?:logged|signed) in|not authenticated|authentication required|please (?:log|sign) ?in)\b/i.test(stdout)) {
      return { state: 'logged_out', source: 'agy models' };
    }
    return { state: 'error', source: 'agy models' };
  },

  modelArgs() {
    return ['models'];
  },

  /** `agy models` prints one `<id>\t<display name>` line per model ("Fetching…" goes to stderr). */
  parseModels(stdout) {
    return stdout.split('\n').flatMap((line) => {
      const [id, name] = line.split('\t');
      return name !== undefined && id?.trim() ? [id.trim()] : [];
    });
  },

  // `agy models` on 2026-10-16 (agy 1.3.6), Gemini only. A dated list: agy 1.5.27 offers none of these, and a run
  // takes a model only from the CLI's own list.
  knownModels: ['gemini-3.8-flash-low', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-high', 'gemini-4-argon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high'],

  /** `agy models` lists one model per effort ("claude-opus-5-5-low" … "-high"): one entry each. */
  modelOptions(models) {
    return foldEffortVariants(models);
  },

  resolveModel(option, effort) {
    const level = effort ?? option.defaultEffort;
    return option.efforts.length && level ? { model: `${option.id}-${level}`, effort: null } : { model: option.id, effort: null };
  },

  parseRun(events: StreamEvent[], observedAt: string, context?: ParseRunContext): ParsedRun {
    const run: ParsedRun = { quota: [] };
    const tools: string[] = [];
    const stepTools = new Map<number, number>();
    let streamed = '';
    for (const { type, raw } of events) {
      if (!isRecord(raw)) continue;
      run.sessionId = str(raw.conversation_id) ?? run.sessionId;
      if (type === 'init' && isRecord(raw.init)) {
        run.reachedOutside ??= false;
        run.model = str(raw.init.model) ?? run.model;
      }
      if (type === 'step_update' && isRecord(raw.step_update)) {
        const step = raw.step_update;
        if (step.step_type === 'agent_response') streamed += str(step.text_delta) ?? '';
        if (step.step_type === 'tool') {
          const toolName = str(step.tool_name);
          const params = isRecord(step.tool_info) && isRecord(step.tool_info.parameters) ? step.tool_info.parameters : undefined;
          const server = params ? (str(params.ServerName) ?? str(params.server)) : undefined;
          const mcpTool = params ? (str(params.ToolName) ?? str(params.tool)) : undefined;
          const hostRead = toolName === 'call_mcp_tool' && server && mcpTool
            && Object.hasOwn(context?.readOnlyTools ?? {}, server) && context?.readOnlyTools?.[server]?.includes(mcpTool);
          // Only the host's exact grant can classify an MCP call as read-only; unknown tools stay uncertain.
          if (!LOCAL_TOOLS.has(toolName ?? '') && !hostRead) run.reachedOutside = true;
          if (toolName) {
            const recorded = toolName === 'call_mcp_tool' && server && mcpTool ? `mcp__${server}__${mcpTool}` : toolName;
            const stepIndex = num(step.step_index);
            const existing = stepIndex !== undefined ? stepTools.get(stepIndex) : undefined;
            if (existing !== undefined) {
              tools[existing] = recorded;
            } else {
              if (stepIndex !== undefined) stepTools.set(stepIndex, tools.length);
              tools.push(recorded);
            }
          }
        }
        if (isRecord(step.usage)) run.usage = usageOf(step.usage);
        if (str(step.state) === 'ERROR' || str(step.state) === 'FAILED') {
          run.isError = true;
          // A headless run ends on a denied call: the retry is told which one (chat.ts, orchestrator.ts).
          if (step.step_type === 'tool') {
            const toolName = str(step.tool_name);
            const params = isRecord(step.tool_info) && isRecord(step.tool_info.parameters) ? step.tool_info.parameters : undefined;
            const server = params ? (str(params.ServerName) ?? str(params.server)) : undefined;
            const mcpTool = params ? (str(params.ToolName) ?? str(params.tool)) : undefined;
            const command = params ? (str(params.CommandLine) ?? str(params.command)) : undefined;
            const failed = command?.trim() || (server && mcpTool ? `mcp__${server}__${mcpTool}` : toolName);
            if (failed) run.failedCall = failed.slice(0, 300);
          }
        }
      }
      if (type === 'result' && isRecord(raw.result)) {
        const result = raw.result;
        run.answer = str(result.response) ?? run.answer;
        run.sessionId = str(result.conversation_id) ?? run.sessionId;
        run.isError = str(result.status) !== 'SUCCESS';
        if (isRecord(result.usage)) run.usage = usageOf(result.usage);
      }
      if (/error/i.test(type)) run.isError = true;
      for (const node of findRateLimitNodes(raw)) {
        if (!isRecord(node.value)) continue;
        const observation: QuotaObservation = {
          provider: 'antigravity',
          window: str(node.value.window) ?? str(node.value.type) ?? node.key,
          source: `agy stream-json ${node.path}`,
          observedAt,
        };
        const used = num(node.value.used_percent) ?? num(node.value.usedPercent);
        if (used !== undefined) observation.usedPercent = used;
        const resetsAt = toIso(node.value.resets_at ?? node.value.resetsAt);
        if (resetsAt) observation.resetsAt = resetsAt;
        run.quota.push(observation);
      }
    }
    // At `--print-timeout` agy returns what it had as a SUCCESS result and says so only on stderr: that
    // text is cut off mid-turn, not an answer (gemini-cli learned the same of its exit-0 partial turns).
    if (context?.stderr && PRINT_TIMEOUT.test(context.stderr)) run.isError = true;
    if (run.answer === undefined && streamed) run.answer = streamed;
    if (run.answer !== undefined) run.answer = run.answer.trim();
    if (tools.length) run.toolCalls = tools;
    // Its successful result is the stream's last event: a run stopped while agy still lingered has finished (ParsedRun.settled).
    const last = events.at(-1);
    if (last?.type === 'result' && !run.isError && run.answer) run.settled = true;
    return run;
  },

  classifyError(stderr, events) {
    const found = classifyRun(stderr, events);
    // `--print-timeout` ran out mid-turn: agy ends with exit 0 and whatever it had, often nothing.
    return found === 'unknown' && PRINT_TIMEOUT.test(stderr) ? 'turn_timeout' : found;
  },
};

/** agy's own stderr line when its turn limit ends a run (machine text). */
const PRINT_TIMEOUT = /\[agy\] print timeout\b/; // keyword-ok: CLI stderr marker

/**
 * agy's tools that only read, search or wait on the machine the run is on, or note the run's own step
 * list (update_steps, agy 1.5.20 in plan mode). run_command is one of them
 * in a read-only run, which allows reading commands only (publish/ssh/agy.ts) inside a read-only OS
 * sandbox; a writing run is held on any failure anyway.
 */
const LOCAL_TOOLS = new Set(['view_file', 'read_file', 'list_dir', 'grep_search', 'find_by_name', 'run_command', 'command_status', 'wait', 'wait_5_seconds', 'finish', 'list_permissions', 'update_steps']);

function usageOf(usage: Record<string, unknown>): UsageObservation {
  const out: UsageObservation = {};
  const input = num(usage.input_tokens);
  const output = num(usage.output_tokens);
  const cacheRead = num(usage.cache_read_tokens);
  if (input !== undefined) out.inputTokens = input;
  if (output !== undefined) out.outputTokens = output;
  if (cacheRead !== undefined) out.cacheReadTokens = cacheRead;
  return out;
}

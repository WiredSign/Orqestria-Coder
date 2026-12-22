/** OpenAI Codex CLI (`codex exec --json`; a goal run speaks to `codex app-server`, codexGoal.ts). */
import { codexGoalDriver, codexNotificationThread, codexRequestedThread } from '../codexGoal.ts';
import { isBareTomlKey, isCodexPluginKey } from '../mcp.ts';
import { orderEfforts } from '../modelOptions.ts';
import { classifyRun, classifyText, findRateLimitNodes, isRecord, num, standingAnswer, str, toIso } from '../stream.ts';
import type { ModelOption, ParsedRun, ProbeResult, ProviderAdapter, QuotaObservation, StreamEvent, TaskMcp, TaskOptions } from '../types.ts';

/** Task runs use low reasoning unless the person picks another level (cost first). */
const CODEX_DEFAULT_EFFORT = 'low';
/** Levels `codex debug models` reported for most models on 2026-10-18; used when it cannot be read. */
const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** Codex features an expert-context run switches off; a prompt-only one also loses its local tools. */
export const CODEX_EXPERT_DISABLED_FEATURES = ['memories', 'apps', 'browser_use', 'computer_use', 'multi_agent', 'hooks', 'goals'] as const;
export const CODEX_PROMPT_ONLY_DISABLED_FEATURES = ['shell_tool', 'unified_exec', 'view_image'] as const;

export const codex: ProviderAdapter = {
  id: 'codex',
  // `exec resume` reports the thread's total in `turn.completed`, not the resumed turn's.
  reportsSessionTotals: true,
  displayName: 'Codex CLI',
  binary: 'codex',
  cheapModel: 'luna',

  smokeArgs(prompt, cwd, model) {
    return [
      'exec',
      '--json',
      '--ephemeral', // no session files
      '--skip-git-repo-check', // smoke tests run in an empty temp folder
      '--sandbox', 'read-only',
      // A model from `codex debug models`: config.toml may name one this account cannot use
      // (gpt-6.1-sol: 400 invalid_request_error for ChatGPT-account auth, observed 2026-10-16).
      ...(model ? ['--model', model] : []),
      '-c', 'model_reasoning_effort="low"',
      '--cd', cwd,
      prompt,
    ];
  },

  taskArgs(prompt, options) {
    const sandbox = codexSandbox(options);
    const promptOnly = options.expertContext?.repository === 'none';
    // `-` makes Codex read the prompt from stdin, for `exec` and for `exec resume` alike.
    const promptArg = options.promptOnStdin ? '-' : prompt;
    const common = [
      '--json',
      '--skip-git-repo-check',
      ...(options.model ? ['--model', options.model] : []), // none: config.toml's default
      ...codexRunConfig(options, sandbox),
      ...(options.expertContext ? [
        '--ignore-user-config', '--ignore-rules', '--ephemeral', '-c', 'project_doc_max_bytes=0',
        ...[...CODEX_EXPERT_DISABLED_FEATURES,
          ...(promptOnly ? CODEX_PROMPT_ONLY_DISABLED_FEATURES : [])].flatMap(feature => ['--disable', feature]),
      ] : []),
      ...codexMcpArgs(options.expertContext ? withoutUserConfig(options.mcp) : options.mcp),
    ];
    // Attached pictures go with the prompt, each behind its own --image: `exec` takes several values
    // per flag, `exec resume` only one (codex-cli 0.155), so a second picture would become the
    // session id there. A flag follows them (the prompt is never read as a picture). Other attached
    // files are read from their paths: both sandboxes allow reading anywhere.
    const images = !promptOnly ? (options.images ?? []).flatMap((image) => ['--image', image]) : [];
    // Ordinary runs keep sessions for quota.ts. Expert context and results are recorded by the host;
    // their fresh, ephemeral turns never resume the CLI's own conversation or memory.
    if (options.resumeSessionId && !options.expertContext) return ['exec', 'resume', ...images, ...common, options.resumeSessionId, promptArg];
    return ['exec', ...images, ...common, '--sandbox', sandbox, '--cd', options.cwd, promptArg];
  },

  /**
   * A task step in Codex's own goal loop (codexGoal.ts): the app-server with the run's settings as
   * configuration, and the driver that sets the goal and ends the run with it. Model, folder and
   * sandbox go with the thread. Attached pictures are read from their paths, which the prompt lists.
   */
  goalRun(objective, options) {
    const sandbox = codexSandbox(options);
    return {
      args: ['app-server', '--listen', 'stdio://', ...codexRunConfig(options, sandbox), ...codexMcpArgs(options.mcp)],
      driver: codexGoalDriver({ cwd: options.cwd, objective, sandbox, ...(options.model ? { model: options.model } : {}),
        ...(options.instructions ? { instructions: options.instructions.text } : {}) }),
    };
  },
  takesInstructions: true,

  authArgs() {
    return ['login', 'status'];
  },

  parseAuth(stdout, exitCode) {
    const text = stdout.trim();
    const source = 'codex login status';
    if (exitCode === null) return { state: 'error', source };
    if (/^not logged in\b/im.test(text)) return { state: 'logged_out', source };
    // codex-cli 0.172 says "API key configured - ***" for a saved key. keyword-ok: CLI output, machine text
    if (exitCode === 0 && /^(?:logged in\b|API key configured\b)/im.test(text)) {
      // The API-key status includes a key suffix; publish only the authentication method.
      const method = /^logged in using ChatGPT\b/im.test(text) ? 'ChatGPT'
        : /^(?:logged in using (?:an? )?API key|API key configured)\b/im.test(text) ? 'API key' : undefined;
      return { state: 'logged_in', ...(method ? { method } : {}), source: 'codex login status' };
    }
    return { state: 'error', source };
  },

  modelArgs() {
    return ['debug', 'models'];
  },

  /**
   * `codex debug models` (0.155.0) prints the catalog as one JSON object,
   * { "models": [{ "slug", "display_name", "visibility": "list" | "hide", "priority", … }] },
   * already in the CLI's own order. Hidden entries are internal (codex-auto-review).
   */
  parseModels(stdout) {
    let data: unknown;
    try {
      data = JSON.parse(stdout);
    } catch {
      return [];
    }
    if (!isRecord(data) || !Array.isArray(data.models)) return [];
    return data.models.flatMap((m) => (isRecord(m) && m.visibility !== 'hide' && str(m.slug) ? [str(m.slug)!] : []));
  },

  imagesWithPrompt: true,

  // `codex debug models` on 2026-10-16, cheapest first.
  knownModels: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol', 'gpt-6-luna', 'gpt-6-sol', 'gpt-6-astra'],

  /** Each model's `supported_reasoning_levels` and `display_name` from `codex debug models`. */
  modelOptions(models, stdout) {
    const meta = new Map<string, Record<string, unknown>>();
    try {
      const data = JSON.parse(stdout ?? '') as unknown;
      if (isRecord(data) && Array.isArray(data.models)) for (const m of data.models) if (isRecord(m) && str(m.slug)) meta.set(str(m.slug)!, m);
    } catch {
      // no listing: the known levels
    }
    return models.map((id): ModelOption => {
      const m = meta.get(id);
      const listed = Array.isArray(m?.supported_reasoning_levels)
        ? m.supported_reasoning_levels.flatMap((l) => (isRecord(l) && str(l.effort) ? [str(l.effort)!] : []))
        : [];
      const observedEfforts = Array.isArray(m?.supported_reasoning_levels);
      const efforts = orderEfforts(m && observedEfforts ? listed : CODEX_EFFORTS);
      const fallback = str(m?.default_reasoning_level);
      const contextWindow = num(m?.context_window);
      const inputModalities = Array.isArray(m?.input_modalities) && m.input_modalities.every((value) => typeof value === 'string')
        ? [...new Set(m.input_modalities as string[])] : undefined;
      return {
        id,
        label: str(m?.display_name) ?? id,
        ...(str(m?.description)?.trim() ? { description: str(m?.description)!.trim().slice(0, 2000) } : {}),
        efforts,
        ...(m && !observedEfforts ? { effortsSource: 'fallback' as const } : {}),
        defaultEffort: efforts.includes(CODEX_DEFAULT_EFFORT) ? CODEX_DEFAULT_EFFORT : fallback && efforts.includes(fallback) ? fallback : efforts[0] ?? null,
        ...(contextWindow !== undefined && Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
        ...(inputModalities ? { inputModalities } : {}),
      };
    });
  },

  resolveModel(option, effort) {
    return { model: option.id, effort };
  },

  parseRun(events: StreamEvent[], observedAt: string): ParsedRun {
    // Codex reaches its tools only through items, and its stream names every item from the first one
    // (ParsedRun.reachedOutside): a run with none, one that died before its first turn included, did nothing.
    const run: ParsedRun = { quota: [], reachedOutside: false };
    const turns: Turns = { closed: [] };
    const appThread = events.flatMap(({ raw }) => isRecord(raw) ? [codexRequestedThread(raw)] : []).find(Boolean)
      ?? events.flatMap(({ raw }) => isRecord(raw) && raw.method === 'thread/started' ? [codexNotificationThread(raw)] : []).find(Boolean);
    if (appThread) run.sessionId = appThread;
    // A stream `error` the CLI recovers from ("Reconnecting... 1/5") is followed by its turn completing; only one
    // that no completed turn follows fails the run.
    let openError = false;
    for (const { type, raw } of events) {
      if (!isRecord(raw)) continue;
      const itemEvent = type.startsWith('item.') ? raw.item : typeof raw.method === 'string' && raw.method.startsWith('item/') && isRecord(raw.params) ? raw.params.item : undefined;
      if (isRecord(itemEvent) && !EFFECT_FREE_ITEMS.has(str(itemEvent.type) ?? str(itemEvent.item_type) ?? '')) run.reachedOutside = true;
      // Delegated tools may have effects, but their answers, usage and completion never close the lead's run.
      const eventThread = codexNotificationThread(raw);
      if (appThread && eventThread && eventThread !== appThread) continue;
      if (type === 'thread.started') run.sessionId = str(raw.thread_id) ?? run.sessionId;
      if (type === 'item.completed' && isRecord(raw.item)) {
        const item = raw.item;
        const itemType = str(item.type) ?? str(item.item_type);
        noteItem(run, turns, itemType, item.text, isWarningItem(item));
        const server = itemType === 'mcp_tool_call' ? str(item.server) : undefined;
        const tool = server ? str(item.tool) : undefined;
        if (server && tool && (run.toolCalls ??= []).length < 512) run.toolCalls.push(`mcp__${server}__${tool}`);
      }
      if (type === 'turn.completed') { closeTurn(turns); openError = false; }
      // From codex-cli 0.178 one exec follows a goal's automatic turns, each turn.completed reporting that turn alone
      // (its first one after `exec resume` still starts from the session's total), so a run's usage is their sum.
      if (type === 'turn.completed' && isRecord(raw.usage)) {
        run.usage = addUsage(run.usage, {
          inputTokens: freshInput(num(raw.usage.input_tokens), num(raw.usage.cached_input_tokens)),
          outputTokens: num(raw.usage.output_tokens),
          cacheReadTokens: num(raw.usage.cached_input_tokens),
        });
      }
      if (type === 'turn.failed') run.isError = true;
      if (type === 'error' && raw.method === undefined) openError = true;
      if (typeof raw.method === 'string') appServerEvent(run, turns, raw.method, raw);
      else if (raw.type === undefined && raw.id !== undefined && raw.error !== undefined) run.isError = true; // a refused app-server request
      if (!run.model) run.model = str(raw.model) ?? (isRecord(raw.result) ? str(raw.result.model) : undefined);
      for (const node of findRateLimitNodes(raw)) run.quota.push(...codexQuota(node.value, observedAt));
    }
    if (openError) run.isError = true;
    closeTurn(turns);
    // A goal's later turn may only point back to the answer (stream.ts standingAnswer).
    const answer = standingAnswer(run.answer, turns.closed);
    if (answer !== undefined) run.answer = answer;
    const rejected = run.isError ? rejectedFirstTurnRequest(events) : undefined;
    if (rejected) {
      run.rejectedBeforeWork = true;
      if (rejected.model) run.model ??= rejected.model;
    }
    return run;
  },

  classifyError(stderr, events) {
    return classifyRun(stderr, events);
  },
};

/** The messages that closed a turn since the run's last tool call, and the open turn's latest one (stream.ts standingAnswer). */
interface Turns {
  open?: string;
  closed: string[];
}

/** The agent's own words, as `exec --json` and as the app-server name the item. */
const MESSAGE_ITEMS = new Set(['agent_message', 'assistant_message', 'agentMessage']);
/** Items that are no work either: the agent's thinking and what it was told. Any other item counts as a tool call. */
const QUIET_ITEMS = new Set(['reasoning', 'user_message', 'userMessage']);
/** Items that act on nothing: words, thinking, the plan and a reported error. Any other kind, an unknown one too, may have had an effect. */
const EFFECT_FREE_ITEMS = new Set([...MESSAGE_ITEMS, ...QUIET_ITEMS, 'todo_list', 'plan', 'error']);

/** A completed item: the agent's message is the answer so far; a tool call leaves no earlier message standing. */
function noteItem(run: ParsedRun, turns: Turns, itemType: string | undefined, text: unknown, warning = false): void {
  // A warning (codex-cli 0.178 reports it as an `error` item with severity "warning") is no step of the work.
  if (warning) return;
  const said = MESSAGE_ITEMS.has(itemType ?? '') ? str(text) : undefined;
  if (said) {
    run.answer = said;
    turns.open = said;
  } else if (!MESSAGE_ITEMS.has(itemType ?? '') && !QUIET_ITEMS.has(itemType ?? '')) {
    delete turns.open;
    turns.closed = [];
  }
}

function closeTurn(turns: Turns): void {
  if (turns.open !== undefined) turns.closed.push(turns.open);
  delete turns.open;
}

/** One app-server notification of a goal run (codexGoal.ts), folded like its `exec --json` counterpart. */
/**
 * Codex counts cached input inside its input tokens; Orqestria's usage means fresh input, the cache apart, as Claude
 * reports it. Without this a long Codex thread read as hundreds of millions of tokens (2026-12-15: 509M, 97% cache).
 */
/** An `error` item that only warns: codex-cli 0.178 marks it with severity "warning" (machine field, not prose). */
function isWarningItem(item: Record<string, unknown>): boolean {
  return item.type === 'error' && item.severity === 'warning';
}

function addUsage(sum: ParsedRun['usage'], turn: NonNullable<ParsedRun['usage']>): ParsedRun['usage'] {
  if (!sum) return turn;
  const add = (a: number | undefined, b: number | undefined) => a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  return { inputTokens: add(sum.inputTokens, turn.inputTokens), outputTokens: add(sum.outputTokens, turn.outputTokens), cacheReadTokens: add(sum.cacheReadTokens, turn.cacheReadTokens) };
}

function freshInput(input: number | undefined, cached: number | undefined): number | undefined {
  return input === undefined ? undefined : Math.max(0, input - (cached ?? 0));
}

function appServerEvent(run: ParsedRun, turns: Turns, method: string, raw: Record<string, unknown>): void {
  const params = isRecord(raw.params) ? raw.params : {};
  if (method === 'thread/started' && isRecord(params.thread)) run.sessionId = str(params.thread.id) ?? run.sessionId;
  if (method === 'turn/completed') closeTurn(turns);
  if (method === 'item/completed' && isRecord(params.item)) {
    const item = params.item;
    noteItem(run, turns, str(item.type), item.text);
    const server = item.type === 'mcpToolCall' ? str(item.server) : undefined;
    const tool = server ? str(item.tool) : undefined;
    if (server && tool && (run.toolCalls ??= []).length < 512) run.toolCalls.push(`mcp__${server}__${tool}`);
  }
  if (method === 'thread/tokenUsage/updated' && isRecord(params.tokenUsage) && isRecord(params.tokenUsage.total)) {
    const total = params.tokenUsage.total;
    run.usage = { inputTokens: freshInput(num(total.inputTokens), num(total.cachedInputTokens)), outputTokens: num(total.outputTokens), cacheReadTokens: num(total.cachedInputTokens) };
  }
  // A retried error is no failure; a final one, a failed turn or a used-up allowance is.
  if (method === 'error' && params.willRetry === false) run.isError = true;
  if (method === 'turn/completed' && isRecord(params.turn) && (params.turn.status === 'failed' || params.turn.status === 'interrupted')) run.isError = true;
  if (method === 'thread/goal/updated' && isRecord(params.goal) && params.goal.status === 'usageLimited') run.isError = true;
  // How the loop ended (ParsedRun.goalEnd): the last state said counts, and a goal turning again has not ended.
  if (method === 'thread/goal/updated' && isRecord(params.goal)) {
    const end = GOAL_END[str(params.goal.status) ?? ''];
    if (end) run.goalEnd = end; else delete run.goalEnd;
  }
}

/** Codex's goal states that end the loop with something to act on; a used-up account limit is a failed run instead. */
const GOAL_END: Record<string, NonNullable<ParsedRun['goalEnd']>> = { complete: 'met', blocked: 'blocked', budgetLimited: 'budget' };

/** Codex's own sandbox for a run: none inside Orqestria's protection, read-only for reading runs. */
function codexSandbox(options: TaskOptions): 'read-only' | 'workspace-write' | 'danger-full-access' {
  return options.externallySandboxed ? 'danger-full-access' : options.expertContext || options.mode === 'read_only' ? 'read-only' : 'workspace-write';
}

/** The configuration every run gets, `exec` or app-server alike (both take `-c`). */
function codexRunConfig(options: TaskOptions, sandbox: string): string[] {
  return [
    // Only plain words reach the TOML value; anything else falls back to the default.
    '-c', `model_reasoning_effort="${options.effort && /^[a-z]+$/.test(options.effort) ? options.effort : CODEX_DEFAULT_EFFORT}"`,
    '-c', 'approval_policy="never"', // never wait for a human; denied actions fail back to the model
    '-c', `sandbox_mode="${sandbox}"`, // `exec resume` has no --sandbox flag
    // Codex's own sandbox on Windows, which needs no administrator rights. Writes only: read-only needs none,
    // and a run inside Orqestria's protection starts none of its own.
    ...((options.platform ?? process.platform) === 'win32' && sandbox === 'workspace-write' ? ['-c', 'windows.sandbox="unelevated"'] : []),
    // No skills of its own: Orqestria decides which skills reach a run (verified 2026-10-16,
    // codex 0.155.0: with these two keys the model sees no skill list).
    '-c', 'skills.include_instructions=false',
    '-c', 'skills.bundled.enabled=false',
    // No image tool of its own either: a run's pictures come from Orqestria's image server (a loopback MCP server it defines).
    '-c', 'features.image_generation=false',
    // live searches and opens current pages (0.155.0 takes live, indexed, cached or disabled).
    ...(options.webSearch === undefined && !options.expertContext ? [] : ['-c', `web_search="${options.webSearch ? 'live' : 'disabled'}"`]),
  ];
}

/** Only the observed first-turn account rejection is proof. Unknown events may represent work. */
function rejectedFirstTurnRequest(events: StreamEvent[]): { model?: string } | undefined {
  const relevant = events.filter(({ type, raw }) => {
    if (type !== 'item.completed' || !isRecord(raw) || !isRecord(raw.item) || raw.item.type !== 'error') return true;
    if (isWarningItem(raw.item)) return false;
    // Older CLIs mark no severity: their two known warnings are named by text.
    const message = str(raw.item.message) ?? '';
    return !/^Model metadata for `[\w.-]+` not found\. Defaulting to fallback metadata;/.test(message)
      && !message.startsWith('Skill descriptions were shortened to fit the skills context budget.');
  });
  const [thread, turn, error, failed] = relevant;
  if (relevant.length !== 4 || thread?.type !== 'thread.started' || turn?.type !== 'turn.started'
    || error?.type !== 'error' || failed?.type !== 'turn.failed' || !isRecord(error.raw)
    || !isRecord(failed.raw) || !isRecord(failed.raw.error)) return undefined;
  const message = str(error.raw.message);
  if (!message || failed.raw.error.message !== message) return undefined;
  try {
    const response: unknown = JSON.parse(message);
    if (isRecord(response) && response.type === 'error' && response.status === 400
      && isRecord(response.error) && response.error.type === 'invalid_request_error'
      && (response.error.code === undefined || response.error.code === 'model_not_found')) {
      // keyword-ok: exact machine error from Codex's structured first-request rejection, never model prose.
      const model = /^The '([\w.-]+)' model is not supported when using Codex with a ChatGPT account\.$/.exec(str(response.error.message) ?? '')?.[1];
      if (model) return { model };
    }
  } catch {
    // Non-JSON first-turn errors still go through classifyText below.
  }
  const kind = classifyText(message);
  return kind === 'quota_exhausted' || kind === 'rate_limited' || kind === 'auth' ? {} : undefined;
}

/** Whether Codex is signed in with a ChatGPT account (`codex login status`: "Logged in using ChatGPT"), not an API key. */
export function isChatGptAuth(auth: ProbeResult['auth'] | undefined): boolean {
  return auth?.state === 'logged_in' && /^chatgpt\b/i.test(auth.method ?? '');
}

/**
 * What a run's MCP overrides keep under `--ignore-user-config`: Codex loads none of the user's servers
 * or plugins then, and switching one off names a table with no transport, on which Codex refuses to
 * start (coffee run 16). Only the servers the run defines, with their tool lists, stay.
 */
function withoutUserConfig(mcp: TaskMcp | undefined): TaskMcp | undefined {
  if (!mcp?.define) return undefined;
  const enabledTools = Object.fromEntries(Object.entries(mcp.enabledTools ?? {}).filter(([name]) => name in mcp.define!));
  return { define: mcp.define, ...(Object.keys(enabledTools).length ? { enabledTools } : {}) };
}

/**
 * The `-c` overrides that give a Codex run its MCP servers: the servers, plugins and servers inside a
 * plugin it must not reach switched off, the servers a policy narrows left with only its tools, and
 * the servers the run defines for itself. A server name that is not a bare TOML key, or a plugin id
 * that is not a dotted key (isCodexPluginKey), cannot be addressed and is left out. McpService checks
 * the same overrides with `codex mcp list` before a run, all but the definitions: they name no table
 * Codex has, and each is a whole server with its transport.
 */
export function codexMcpArgs(mcp: TaskMcp | undefined): string[] {
  const pluginServers = Object.entries(mcp?.disablePluginServers ?? {}).filter(([id]) => isCodexPluginKey(id));
  return [
    ...(mcp?.disable ?? []).filter(isBareTomlKey).flatMap((name) => ['-c', `mcp_servers.${name}.enabled=false`]),
    ...codexEnabledTools(mcp?.enabledTools),
    ...(mcp?.disablePlugins ?? []).filter(isCodexPluginKey).flatMap((id) => ['-c', `plugins.${id}.enabled=false`]),
    ...pluginServers.flatMap(([id, names]) => names.filter(isBareTomlKey).flatMap((name) => ['-c', `plugins.${id}.mcp_servers.${name}.enabled=false`])),
    ...codexDefinitions(mcp?.define),
  ];
}

/**
 * An https URL, or Orqestria's own server on this machine (`http://127.0.0.1:<port>/<path>`, the one
 * plain-http host a definition may name), that can stand inside a TOML basic string as it is: no quote,
 * backslash or white space.
 */
const CODEX_DEFINED_URL = /^(?:https:\/\/[^"\\\s]+|http:\/\/127\.0\.0\.1:\d{1,5}\/[^"\\\s]*)$/;
/** An environment variable name as Codex reads it, and as it stands in a TOML string as it is. */
const CODEX_ENV_VAR = /^[A-Z_][A-Z0-9_]*$/;

/**
 * `-c mcp_servers.<name>.url="<url>"`, and `-c mcp_servers.<name>.bearer_token_env_var="<VAR>"` when it
 * has a token: a streamable HTTP server for this run only. The token itself is in the process's
 * environment (TaskMcp.env), never here. A tool call that outlasts Codex's default tool timeout
 * (a picture takes minutes) gets `-c mcp_servers.<name>.tool_timeout_sec=<n>`, a whole number of seconds
 * from 1 to 3600. Each tool in `approveTools` gets `-c mcp_servers.<name>.tools.<tool>.approval_mode="approve"`:
 * Codex 0.155.0 asks before any MCP tool not marked read-only, and with `approval_policy="never"` it refuses
 * the call itself ("MCP tool call requires approval, but approval policy is never"; with this key the call
 * reaches the server, verified 2026-10-21). A definition with a part that cannot be written as it is gives
 * nothing at all, so a run never gets half a server or one without the token it was meant to send.
 *
 * The variable is also blanked in the model's shell (`-c shell_environment_policy.set.<VAR>=""`): Codex
 * 0.155.0 hands a variable named `*KEY*` to every shell command by default, so `printenv` in a run printed
 * the token (verified 2026-10-21). Codex reads the bearer token from its own environment, so the server
 * still gets it, and a dotted key leaves the person's other `set` entries as they are.
 */
function codexDefinitions(define: TaskMcp['define']): string[] {
  return Object.entries(define ?? {}).flatMap(([name, server]) => {
    const token = server.bearerTokenEnvVar;
    const timeout = server.toolTimeoutSec;
    const approve = server.approveTools ?? [];
    if (!isBareTomlKey(name) || !CODEX_DEFINED_URL.test(server.url) || (token !== undefined && !CODEX_ENV_VAR.test(token))) return [];
    if (timeout !== undefined && !(Number.isInteger(timeout) && timeout >= 1 && timeout <= 3600)) return [];
    if (!approve.every(isBareTomlKey)) return [];
    return [
      '-c', `mcp_servers.${name}.url="${server.url}"`,
      ...(token !== undefined ? ['-c', `mcp_servers.${name}.bearer_token_env_var="${token}"`, '-c', `shell_environment_policy.set.${token}=""`] : []),
      ...(timeout !== undefined ? ['-c', `mcp_servers.${name}.tool_timeout_sec=${timeout}`] : []),
      ...approve.flatMap((tool) => ['-c', `mcp_servers.${name}.tools.${tool}.approval_mode="approve"`]),
    ];
  });
}

/** A tool name that can stand inside a TOML string as it is. */
const CODEX_TOOL_NAME = /^[A-Za-z0-9_.-]+$/;

/**
 * `-c mcp_servers.<name>.enabled_tools=["t1","t2"]` per server: the run gets only those tools. A server
 * whose name is not a bare TOML key cannot be addressed and is left out. Tool names that could not
 * stand in the TOML string as they are are dropped, and a server with no tool left is switched off
 * instead, so a dropped name never leaves it with all of its tools.
 */
function codexEnabledTools(enabled: Record<string, string[]> | undefined): string[] {
  return Object.entries(enabled ?? {}).filter(([name]) => isBareTomlKey(name)).flatMap(([name, tools]) => {
    const named = tools.filter((tool) => CODEX_TOOL_NAME.test(tool));
    if (!named.length) return ['-c', `mcp_servers.${name}.enabled=false`];
    return ['-c', `mcp_servers.${name}.enabled_tools=[${named.map((tool) => `"${tool}"`).join(',')}]`];
  });
}

/**
 * Codex reports rate limits as { primary, secondary } windows with used_percent; its app-server
 * (a goal run) writes the same windows in camelCase (usedPercent, windowDurationMins, resetsAt).
 */
export function codexQuota(value: unknown, observedAt: string, source = 'codex exec --json rate_limits'): QuotaObservation[] {
  if (!isRecord(value)) return [];
  const out: QuotaObservation[] = [];
  const plan = str(value.plan_type) ?? str(value.planType);
  for (const [name, window] of Object.entries(value)) {
    if (!isRecord(window)) continue;
    const usedPercent = num(window.used_percent) ?? num(window.usedPercent);
    if (usedPercent === undefined) continue;
    const minutes = num(window.window_minutes) ?? num(window.windowDurationMins);
    const observation: QuotaObservation = {
      provider: 'codex',
      window: minutes ? `${name} (${minutes} min)` : name,
      usedPercent,
      source,
      observedAt,
      ...(plan ? { plan } : {}),
    };
    const resetsAt = toIso(window.resets_at ?? window.resetsAt) ?? (num(window.resets_in_seconds) !== undefined
      ? new Date(Date.parse(observedAt) + (num(window.resets_in_seconds) ?? 0) * 1000).toISOString()
      : undefined);
    if (resetsAt) observation.resetsAt = resetsAt;
    out.push(observation);
  }
  return out;
}

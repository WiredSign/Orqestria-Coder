/** Claude Code CLI (`claude`), print mode with stream-json output. */
import { claudeToolId } from '../mcp.ts';
import { modelLabel } from '../modelOptions.ts';
import { carriesBlock, classifyRun, isRecord, num, standingAnswer, str, toIso } from '../stream.ts';
import type { ParsedRun, ParseRunContext, ProbeResult, ProviderAdapter, QuotaObservation, StreamEvent } from '../types.ts';

/** `claude --help` (2.1.299): "--effort <level> … (low, medium, high, xhigh, max)". */
/** Claude Code's tools that only read this machine's files: a run that called nothing else had no effect elsewhere. */
const LOCAL_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'TodoWrite', 'ExitPlanMode']);

export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** Claude Code's shell tools on Windows: `Bash` needs Git for Windows, `PowerShell` is its native one. */
const WINDOWS_SHELLS = ['Bash', 'PowerShell'];
/**
 * Stream events Claude Code writes about background tasks while it waits on them after its result (2.1.x, 2026-12-15).
 * Any other event after a result, a new turn's `system/init` above all, means the run went on working.
 */
const BACKGROUND_BOOKKEEPING = new Set(['system/task_started', 'system/task_updated', 'system/task_notification', 'system/background_tasks_changed']);
const ALIAS_LABEL: Record<string, string> = { fable: 'Fable (latest)', opus: 'Opus (latest)', sonnet: 'Sonnet (latest)', haiku: 'Haiku (latest)' };

export const claudeCode: ProviderAdapter = {
  id: 'claude-code',
  displayName: 'Claude Code',
  binary: 'claude',
  cheapModel: 'haiku',
  takesInstructions: true,

  smokeArgs(prompt, _cwd, model) {
    return [
      '-p', prompt,
      '--output-format', 'stream-json',
      '--verbose', // required by the CLI for stream-json in print mode
      ...(model ? ['--model', model] : []),
      '--tools', '', // no tools at all
      '--permission-prompts', 'none', // anything that would ask is denied
      '--no-session-persistence',
      '--safe-mode', // no user hooks, plugins, MCP servers or CLAUDE.md
    ];
  },

  taskArgs(prompt, options) {
    const mode = options.expertContext ? 'read_only' : options.mode;
    const promptOnly = options.expertContext?.repository === 'none';
    const webSearch = options.webSearch === true;
    const scopedExternalOperations = !options.expertContext && mode === 'read_only' && options.mcp?.scopedExternalOperations === true;
    if (scopedExternalOperations && (options.externallySandboxed !== true || !options.mcp?.configFile?.trim()
      || !Array.isArray(options.mcp.allow) || options.mcp.allow.length === 0
      || !options.mcp.allow.every((entry) => typeof entry === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(entry)))) {
      throw new Error('invalid_scoped_external_operations'); // i18n-ignore: internal caller error, never a user-facing message
    }
    const windows = (options.platform ?? process.platform) === 'win32';
    const args = [
      // `-p` alone reads the prompt from stdin (claude 2.1.289, checked 2026-10-19).
      ...(options.promptOnStdin ? ['-p'] : ['-p', prompt]),
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-prompts', 'none', // nobody answers prompts: anything outside the allowed set is denied
      // The assigned MCP servers only: no settings, hooks or plugins, and no server outside the file.
      // Without any, --safe-mode as before.
      ...(options.expertContext && !options.mcp?.allow?.length ? ['--safe-mode']
        : options.mcp?.configFile ? ['--setting-sources', '', '--strict-mcp-config', '--mcp-config', options.mcp.configFile] : ['--safe-mode']),
    ];
    if (options.expertContext) args.push('--disable-slash-commands');
    if (options.model) args.push('--model', options.model);
    // The full instructions join the system prompt from their file (claude 2.1.327, also with --safe-mode).
    if (options.instructions) args.push('--append-system-prompt-file', options.instructions.path);
    // Attached files: Read may open them (pictures and PDFs too). The list takes several values,
    // so it stands before the next flag and never swallows another argument.
    if (!promptOnly && options.readDirs?.length) args.push('--add-dir', ...options.readDirs);
    // The assigned servers' tools may run without a prompt (nobody answers one), all of a server's or
    // only the ones its policy allows, and WebSearch when the run searches; any other is denied. Variadic like --add-dir.
    // Inside Orqestria's protection Claude's own sandbox cannot start (sandbox-exec within sandbox-exec:
    // "sandbox_apply: Operation not permitted", every Bash command fails), so a run that writes gets Bash
    // without it, allowed as the sandbox allowed it: the protection keeps it to the working directory,
    // off the git folders and off Orqestria's files instead (isolation.ts).
    const outerBash = mode === 'workspace_write' && options.externallySandboxed === true;
    // On Windows there is no sandbox that would auto-allow the shell, and nobody can answer its prompt,
    // so a write run names its shell tools: Bash when Git Bash is installed, PowerShell otherwise
    // (claude 2.1.289 offers either or both), and both here since the run cannot know which exists.
    const shells = mode === 'workspace_write' && windows ? WINDOWS_SHELLS : outerBash ? ['Bash'] : [];
    const allowed = [...(options.mcp?.allow ?? []).map(claudeToolId), ...(webSearch ? ['WebSearch', 'WebFetch'] : []), ...shells];
    if (allowed.length) args.push('--allowedTools', ...allowed);
    // A plan run searches only with WebSearch both among its tools and allowed (claude 2.1.289, 2026-10-21);
    // WebFetch reads the pages it finds.
    const web = webSearch ? ',WebSearch,WebFetch' : '';
    const settings: Record<string, unknown> = {};
    // --setting-sources "" leaves auto memory on (claude 2.1.289, 2026-10-19): the run would read and write
    // the person's own memory folder for its working directory. --safe-mode does not.
    if (options.mcp?.configFile || options.expertContext) settings.autoMemoryEnabled = false;
    // Permission rules, and the sandbox's file system rules, which only a run with Bash has. A deny wins over every allow.
    const deny: string[] = [];
    const filesystem: Record<string, string[]> = {};
    if (mode === 'read_only') {
      // Also with assigned servers: plan mode runs an allowed MCP tool only if the server marks it read-only,
      // and refuses the others before they reach the server (claude 2.1.289, 2026-10-19).
      // A scoped broker capability changes only MCP permission checks; no write or shell built-in is added.
      args.push('--permission-mode', scopedExternalOperations ? 'dontAsk' : 'plan', '--tools', promptOnly ? web.slice(1) : `Read,Glob,Grep${web}`);
    } else {
      args.push(
        '--permission-mode', 'acceptEdits', // auto-accepts edits inside the working directory only
        // --safe-mode leaves out every tool that runs commands unless --tools names it.
        '--tools', `Read,Glob,Grep,Write,Edit,Bash,Task,Agent${windows ? ',PowerShell' : ''}${web}`,
      );
      if (options.gitDirs?.length) {
        // The repository's git folders stay read-only, also where the sandbox would let git write them
        // (it opens a linked worktree's gitdir). Edit deny rules cover Write and Edit; the sandbox's
        // denyWrite covers Bash, or Orqestria's protection where that sandbox cannot start (outerBash).
        deny.push(...options.gitDirs.flatMap((dir) => [`Edit(/${globLiteral(dir)})`, `Edit(/${globLiteral(dir)}/**)`]));
        filesystem.denyWrite = options.gitDirs.map(globLiteral);
      }
    }
    // Orqestria's secrets, Publish's folders, its API token and its database stay unread, in both modes (D28). Read deny
    // rules cover Read, Glob and Grep, which a read-only run has; in a run that writes the sandbox's denyRead covers Bash,
    // or Orqestria's protection where that sandbox cannot start (outerBash).
    const unreadDirs = options.denyReadDirs ?? [];
    const unreadFiles = options.denyReadFiles ?? [];
    deny.push(...unreadDirs.flatMap((dir) => [`Read(/${globLiteral(dir)})`, `Read(/${globLiteral(dir)}/**)`]));
    deny.push(...unreadFiles.map((file) => `Read(/${globLiteral(file)})`));
    if (mode === 'workspace_write' && unreadDirs.length + unreadFiles.length > 0) filesystem.denyRead = [...unreadDirs, ...unreadFiles].map(globLiteral);
    if (deny.length) settings.permissions = { deny };
    // OS-level sandbox for Bash: writes confined to the working directory. Windows has none, so
    // it is not requested there; Orqestria's run guard watches the checkout instead.
    if (mode === 'workspace_write' && !outerBash && !windows) {
      settings.sandbox = { enabled: true, autoAllowBashIfSandboxed: true, ...(Object.keys(filesystem).length ? { filesystem } : {}) };
    }
    if (Object.keys(settings).length) args.push('--settings', JSON.stringify(settings));
    if (options.effort) args.push('--effort', options.effort);
    if (options.resumeSessionId && !options.expertContext) args.push('--resume', options.resumeSessionId);
    if (options.expertContext || (!options.persistSession && !options.resumeSessionId)) args.push('--no-session-persistence');
    return args;
  },

  authArgs() {
    return ['auth', 'status', '--json'];
  },

  parseAuth(stdout, exitCode): ProbeResult['auth'] {
    const source = 'claude auth status --json';
    if (exitCode === null) return { state: 'error', source };
    try {
      const data: unknown = JSON.parse(stdout);
      if (isRecord(data) && (data.loggedIn === false || (data.loggedIn === true && exitCode === 0))) {
        return {
          state: data.loggedIn ? 'logged_in' : 'logged_out',
          method: str(data.authMethod),
          plan: str(data.subscriptionType),
          source,
        };
      }
    } catch {
      // fall through
    }
    return { state: 'error', source };
  },

  modelArgs() {
    // Claude Code 2.1.289 has no model listing; `--model` takes these aliases or a full model name.
    return null;
  },

  parseModels() {
    return [];
  },

  // Full names this account accepted with --effort on 2026-10-18 (claude-haiku-5-5 was unrecognized;
  // the "haiku" alias runs claude-haiku-4-5). The aliases fable, opus, sonnet and haiku work too.
  knownModels: ['claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5'],
  modelAliases: Object.keys(ALIAS_LABEL),

  modelOptions(models) {
    // --effort applies to every model; without it the CLI picks.
    return models.map((id) => ({ id, label: ALIAS_LABEL[id] ?? modelLabel(id.replace(/^claude-/, '')), efforts: [...CLAUDE_EFFORTS], defaultEffort: null }));
  },

  resolveModel(option, effort) {
    return { model: option.id, effort };
  },

  parseRun(events: StreamEvent[], observedAt: string, context?: ParseRunContext): ParsedRun {
    const run: ParsedRun = { quota: [] };
    // The answer is the text of the result event, or the message it points back to (standingAnswer). A run that ends
    // without one falls back to the fullest message that closed a turn: `/goal`'s checker can end a run with
    // `"result": ""` after blocking it nine times (claude 2.1.327, 2026-11-19), and by then the model has restated its
    // final answer or only refers back to it.
    let result: string | undefined;
    let fullest: string | undefined;
    // The messages that closed a turn since the run's last tool call.
    let closed: string[] = [];
    // The model's latest text that no tool call has followed: narration before a tool call closes nothing.
    let open: string | undefined;
    // The latest closed turn that carries a block, kept across later tool calls (ParsedRun.closedAnswer).
    let closedAnswer: string | undefined;
    const close = () => {
      if (open !== undefined) {
        if (open.length >= (fullest?.length ?? 0)) fullest = open;
        if (carriesBlock(open)) closedAnswer = open;
        closed.push(open);
      }
      open = undefined;
    };
    // Whether the latest result succeeded and only background-task bookkeeping has come since (ParsedRun.settled).
    let settled = false;
    for (const { type, raw } of events) {
      if (!isRecord(raw)) continue;
      if (type.startsWith('result')) settled = raw.is_error !== true && type === 'result/success';
      else if (!BACKGROUND_BOOKKEEPING.has(type)) settled = false;
      if (type === 'system/init') {
        // From here every tool the run calls is named in the stream (ParsedRun.reachedOutside).
        run.reachedOutside ??= false;
        run.model = str(raw.model) ?? run.model;
        run.sessionId = str(raw.session_id) ?? run.sessionId;
      } else if (type.startsWith('result')) {
        result = str(raw.result) ?? result;
        run.sessionId = str(raw.session_id) ?? run.sessionId;
        run.isError = raw.is_error === true || type !== 'result/success';
        const usage = isRecord(raw.usage) ? raw.usage : {};
        run.usage = {
          inputTokens: num(usage.input_tokens),
          outputTokens: num(usage.output_tokens),
          cacheReadTokens: num(usage.cache_read_input_tokens),
          cacheWriteTokens: num(usage.cache_creation_input_tokens),
          costUsd: num(raw.total_cost_usd),
        };
      }
      // A slash command answers with its own words as an assistant message (`/goal`: "Goal set: …"): not the model's.
      if (type === 'assistant' && raw.local_command_run === undefined && isRecord(raw.message) && Array.isArray(raw.message.content)) {
        const text = raw.message.content
          .filter((c): c is Record<string, unknown> => isRecord(c) && c.type === 'text')
          .map((c) => str(c.text) ?? '')
          .join('');
        // A subagent's messages carry the tool call that started it: its words are not the run's answer either.
        const own = raw.parent_tool_use_id === undefined || raw.parent_tool_use_id === null;
        if (text && own) open = text;
        if (!run.model) run.model = str(raw.message.model);
        for (const part of raw.message.content) {
          const name = isRecord(part) && part.type === 'tool_use' ? str(part.name) : undefined;
          if (name && own) {
            open = undefined;
            closed = [];
          }
          if (name && (run.toolCalls ??= []).length < 512) run.toolCalls.push(name);
          const hostRead = name && Object.entries(context?.readOnlyTools ?? {}).some(([server, tools]) => tools.some(tool => claudeToolId(`${server}/${tool}`) === name));
          // Unknown or unnamed tools cannot establish repeatable reads, even if their arguments claim otherwise.
          if (isRecord(part) && part.type === 'tool_use' && (!name || !LOCAL_TOOLS.has(name) && !hostRead)) run.reachedOutside = true;
        }
      }
      // The checker's or a person's words end the turn a text closed, as the result does; a tool result continues it.
      const toolResult = type === 'user' && isRecord(raw.message) && Array.isArray(raw.message.content)
        && raw.message.content.some((c) => isRecord(c) && c.type === 'tool_result');
      if ((type === 'user' && !toolResult) || type.startsWith('result')) close();
      const info = isRecord(raw.rate_limit_info) ? raw.rate_limit_info : null;
      if (info) run.quota.push(...claudeQuota(info, observedAt));
    }
    close();
    // A stream of nothing but its closing result ended before a session started (`--resume` of a lost id): no turn ran.
    if (events.length && events.every(({ type }) => type.startsWith('result'))) run.reachedOutside ??= false;
    const answer = standingAnswer(result, closed) ?? fullest;
    if (answer !== undefined) run.answer = answer;
    if (settled && answer?.trim()) run.settled = true;
    if (closedAnswer) run.closedAnswer = closedAnswer;
    return run;
  },

  classifyError(stderr, events, exitCode) {
    const cls = classifyRun(stderr, events);
    if (cls !== 'unknown') return cls;
    if (events.some((e) => isRecord(e.raw) && isRecord(e.raw.rate_limit_info) && e.raw.rate_limit_info.status === 'rejected')) {
      return 'quota_exhausted';
    }
    if (exitCode === 0) return cls;
    return 'unknown';
  },
};

/**
 * Claude Code 2.1.x emits
 *   {"type":"rate_limit_event","rate_limit_info":{"status":"allowed","rateLimitType":"five_hour",
 *    "resetsAt":<epoch s>,"unifiedWindows":{"five_hour":{"utilization":0.03,"resetsAt":…},
 *    "seven_day":{"utilization":0.06,"resetsAt":…}}}}
 * Each unified window becomes one observation; utilization is a 0..1 fraction.
 */
function claudeQuota(info: Record<string, unknown>, observedAt: string): QuotaObservation[] {
  const source = 'claude stream-json rate_limit_event';
  const status = str(info.status);
  const limitType = str(info.rateLimitType);
  const windows = isRecord(info.unifiedWindows) ? info.unifiedWindows : null;
  const out: QuotaObservation[] = [];
  if (windows) {
    for (const [name, window] of Object.entries(windows)) {
      if (!isRecord(window)) continue;
      const observation: QuotaObservation = { provider: 'claude-code', window: name, source, observedAt };
      const utilization = num(window.utilization);
      if (utilization !== undefined) observation.usedPercent = round1(utilization <= 1 ? utilization * 100 : utilization);
      const resetsAt = toIso(window.resetsAt);
      if (resetsAt) observation.resetsAt = resetsAt;
      if (status && name === limitType) observation.status = status;
      if (observation.status === 'rejected' && (observation.usedPercent === undefined || observation.usedPercent < 100)) {
        observation.usedPercent = 100;
      }
      out.push(observation);
    }
  }
  if (status === 'rejected' && limitType && !out.some((o) => o.window === limitType)) {
    const observation: QuotaObservation = { provider: 'claude-code', window: limitType, usedPercent: 100, status, source, observedAt };
    const resetsAt = toIso(info.resetsAt);
    if (resetsAt) observation.resetsAt = resetsAt;
    out.push(observation);
  }
  if (!out.length) {
    const observation: QuotaObservation = { provider: 'claude-code', window: limitType ?? 'unknown', source, observedAt };
    if (status) observation.status = status;
    const utilization = num(info.utilization);
    if (utilization !== undefined) observation.usedPercent = round1(utilization <= 1 ? utilization * 100 : utilization);
    if (observation.status === 'rejected' && (observation.usedPercent === undefined || observation.usedPercent < 100)) {
      observation.usedPercent = 100;
    }
    const resetsAt = toIso(info.resetsAt);
    if (resetsAt) observation.resetsAt = resetsAt;
    out.push(observation);
  }
  return out;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** A path as a pattern that matches only itself: glob characters are escaped. */
function globLiteral(path: string): string {
  return path.replace(/[\\*?[\]{}]/g, '\\$&');
}

/**
 * Provider contract from ai-dev-spec/ENGINEERING.md ("Provider contract"): probe_installation,
 * version, auth_probe, smoke_test, start, stream_events, cancel, classify_error, checkpoint,
 * quota_if_supported. This proof of concept implements probe, version, auth, smoke test,
 * stream parsing, error classification and quota observation; start/cancel/checkpoint follow
 * with the orchestrator.
 */
import type { LineDriver } from './process.ts';

export type ProviderId = 'claude-code' | 'codex' | 'antigravity';

export type ErrorClass =
  | 'rate_limited'
  | 'quota_exhausted'
  | 'auth'
  /** The requested model is not available for this account; retry with another model. */
  | 'model_unsupported'
  /** A tool call needed approval that a headless run cannot give (agy ends the run on this). */
  | 'permission_denied'
  /** The operating-system sandbox could not be set up, so Orqestria did not start the CLI. */
  | 'isolation_unavailable'
  | 'not_installed'
  | 'timeout'
  /**
   * The CLI's own limit for a turn ended the run before it answered (agy `--print-timeout`): nothing is
   * wrong with the account, and the agent's next CLI can take the run (engines.ts MOVE_ON).
   */
  | 'turn_timeout'
  | 'network'
  | 'invalid_output'
  /** No valid licence key: Orqestria did not start the CLI (packages/server/src/licence/gate.ts). */
  | 'licence'
  /** The runtime scheduler refused admission (manual pause, hard hold or degradation); no CLI started. */
  | 'provider_unavailable'
  | 'unknown';

export interface ProbeResult {
  provider: ProviderId;
  installed: boolean;
  binaryPath?: string;
  version?: string;
  /** CLI evidence only. `error` means the check failed; `unknown` means no check is available. */
  auth: { state: 'logged_in' | 'logged_out' | 'unknown' | 'error'; method?: string; plan?: string; source: string;
    /** When the saved login ends for good and needs a sign-in in the browser (Claude's refresh-token lifetime). */
    endsAt?: string };
  error?: string;
  /** What a failed check printed, redacted and cut: for the runtime's log and problem reports, not for a page to show. */
  errorDetail?: string;
}

export interface ModelList {
  provider: ProviderId;
  models: string[];
  /** `live`: read from the installed CLI. `fallback`: retained catalog or adapter defaults, not fresh evidence. */
  source: 'live' | 'fallback';
  /** The listing command, when it ran. */
  command?: string;
  /** Why the fallback is shown; absent for a live list. */
  reason?: string;
  /** The models as people pick them: one entry per version, with the effort levels it takes. */
  options?: ModelOption[];
  /** The "latest" families an agent can name instead of a version: `opus`, `astra`, `argon`. */
  families?: string[];
  /** The family that took over from one this CLI no longer lists, by the retired family's name. */
  successors?: Readonly<Record<string, string>>;
}

/** Effort levels, lowest first; a CLI or model takes a subset of them. */
export const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

/**
 * One model version and its effort levels. Claude Code and Codex take the effort as a separate
 * setting; Antigravity lists one model per effort (`claude-opus-5-5-low`), folded into one entry.
 */
export interface ModelOption {
  /** The `--model` value (Claude Code, Codex), or the name an Antigravity model's variants share. */
  id: string;
  /** How people know it: "Opus 5.5", "GPT-6-Astra", "Gemini 4 Argon". */
  label: string;
  /** Bounded description observed in the CLI catalog; absent means unknown. */
  description?: string;
  /** Effort levels the model takes, lowest first; empty when it takes none. */
  efforts: string[];
  /** Legacy adapter effort defaults, rather than observed support in a live catalog. */
  effortsSource?: 'fallback';
  /** The level a run uses when none is picked; null when the CLI decides. */
  defaultEffort: string | null;
  /** Context window advertised by this CLI's live catalog; absent means unknown. */
  contextWindow?: number;
  /** Input modalities advertised by this CLI's live catalog; absent means unknown. */
  inputModalities?: string[];
}

export interface UsageObservation {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Cost the CLI itself reports; subscription plans may report a notional value. */
  costUsd?: number;
}

/**
 * A quota or rate-limit value exactly as a CLI reported it. The UI must show `source` and
 * `observedAt`, and show "unknown" when no observation exists (MASTER-PRD "CLI and quotas").
 */
export interface QuotaObservation {
  provider: ProviderId;
  window: string;
  usedPercent?: number;
  status?: string;
  resetsAt?: string;
  source: string;
  observedAt: string;
  /** The subscription the CLI names beside its limits (Codex `plan_type`: "plus", "pro"). */
  plan?: string;
}

export interface StreamEvent {
  /** Event type as named by the CLI, e.g. "system/init", "result/success", "turn.completed". */
  type: string;
  raw: unknown;
}

export interface SmokeResult {
  provider: ProviderId;
  ok: boolean;
  argv: string[];
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  answer?: string;
  /** Model the CLI reported it used; absent when the stream does not say (Codex). */
  model?: string;
  /** Model passed on the command line. */
  requestedModel?: string;
  sessionId?: string;
  usage?: UsageObservation;
  quota: QuotaObservation[];
  eventTypes: string[];
  errorClass?: ErrorClass;
  stderrTail?: string;
}

/** Host-owned read effects for the exact dispatched grant, never external MCP annotations or model input. */
export interface ParseRunContext {
  readOnlyTools?: Readonly<Record<string, readonly string[]>>;
  /** The run's stderr, where a CLI may say that the answer on stdout is not the whole one. */
  stderr?: string;
}

export interface ParsedRun {
  answer?: string;
  model?: string;
  sessionId?: string;
  usage?: UsageObservation;
  quota: QuotaObservation[];
  isError?: boolean;
  /** The provider rejected the first model request before any assistant output or tool activity. */
  rejectedBeforeWork?: true;
  /**
   * Whether the run called a tool that may have effects beyond local reads (a browser, a URL, an
   * unclassified MCP operation, a subagent). Exact host-owned read tools are also safe to repeat.
   * Only a CLI whose stream names every tool can establish false; absent when it does not.
   */
  reachedOutside?: boolean;
  /**
   * How the CLI's own goal loop ended, for a CLI that says: `met` (its judge calls the goal complete), `blocked` (by its
   * own account more turns would not reach it) or `budget` (the goal's own allowance ran out first). Absent: the run had
   * no goal, the loop was still turning, or the CLI does not say.
   */
  goalEnd?: 'met' | 'blocked' | 'budget';
  /** The tools the run called, as `mcp__<server>__<tool>` for an MCP tool or the CLI's own name; absent when none (at most 512). */
  toolCalls?: string[];
  /** The last tool call the CLI reported as failed: a command line, `mcp__<server>__<tool>` or the tool's name; absent when none or not said. */
  failedCall?: string;
  /**
   * The run's last successful result closed its work: after it the CLI wrote only its own bookkeeping (Claude Code
   * waiting on background tasks the agent left running). A run stopped while it still waited has finished, with that
   * result as its answer. Absent when anything else followed, or the CLI does not say.
   */
  settled?: true;
  /**
   * The latest turn the model closed with a block a program reads, over the whole run: kept when later turns came
   * (a goal judge sent the run on). A read-only run stopped by its frame changed nothing since, so this still answers.
   */
  closedAnswer?: string;
}

/**
 * How much a task run may change. `read_only`: nothing may be written. `workspace_write`: writes
 * only inside the task's working directory (its Git worktree); everything else is refused by
 * the CLI's runtime (permission layer or OS sandbox), not merely by instructions.
 */
export type TaskMode = 'read_only' | 'workspace_write';

/** Trusted host policy for one expert consultation; never accepted from model-provided arguments. */
export interface ExpertContextAccess {
  repository: 'none' | 'read_only';
  deniedReadDirs: string[];
}

export interface TaskOptions {
  cwd: string;
  mode: TaskMode;
  /** A fresh consultation that receives its prepared prompt without native remembered context. */
  expertContext?: ExpertContextAccess;
  model?: string;
  /** Continue an earlier session of the same CLI (sessions are not portable between CLIs). */
  resumeSessionId?: string;
  /** Keep the session on disk so it can be resumed later (Codex always keeps it: quota.ts). */
  persistSession?: boolean;
  /** Effort level for the run (one of the model's ModelOption.efforts); absent: the adapter's default. */
  effort?: string;
  /**
   * Folders outside the working directory the run may read (attached files). The CLIs that confine
   * reads to their workspace get them added (Claude Code, Antigravity --add-dir); Codex reads
   * anywhere in both of its sandboxes.
   */
  readDirs?: string[];
  /** Pictures to give the model with the prompt (Codex --image); the others open them from readDirs. */
  images?: string[];
  /** Which MCP servers the run reaches; absent: as before (Claude Code none, the others whatever their own configuration enables). */
  mcp?: TaskMcp;
  /**
   * The run's full instructions, for the CLI to take into its system prompt once instead of a file the
   * model reads in pieces: Claude Code reads `path` (`--append-system-prompt-file`), a Codex goal thread
   * takes `text` as its developer instructions. Only for an adapter with `takesInstructions`.
   */
  instructions?: { path: string; text: string };
  /**
   * Web search for the run. true (runs that only read): Claude Code gets WebSearch, never WebFetch, which
   * opens any address the model writes; Codex its cached search, which opens no live page. false (runs that
   * write code, background runs): Codex's search is turned off. Absent: Claude Code none, Codex as its
   * configuration says (0.155.0 searches by default). Antigravity has no switch: its search_web runs in
   * every mode (agy 1.4.3, 2026-10-21).
   */
  webSearch?: boolean;
  /**
   * The repository's git folders (gitDirsOf), which a `workspace_write` run must not write, also
   * where they lie inside its working directory. Claude Code gets them as deny rules; Codex's
   * sandbox keeps them read-only as it is, and inside Orqestria's protection that protection does
   * (externallySandboxed); Antigravity has no per-run rules (PROVIDER-SMOKE-REPORT, "Git folders in runs that write").
   */
  gitDirs?: string[];
  /**
   * Folders the run must not read: Orqestria's secret values and Publish's sign-ins, logs and exports
   * (Publish design D28). Claude Code gets them as Read deny rules, which cover Read, Glob and Grep in
   * both modes, and, where a run has Bash, as the sandbox's denyRead. Codex reads anywhere in both of
   * its sandboxes and Antigravity has no per-run rules: for them the option changes nothing.
   */
  denyReadDirs?: string[];
  /**
   * Single files the run must not read, with the same effect as `denyReadDirs` for a file: Orqestria's API
   * token and database files. Claude Code gets a Read deny rule for the file alone (no `/**`) and the
   * sandbox's denyRead where a run has Bash; Codex and Antigravity have nothing to deny with.
   */
  denyReadFiles?: string[];
  /**
   * Antigravity: how long the run's whole turn may take, in seconds (`--print-timeout`); absent, or not a
   * whole number above zero: 150. A run with a tool whose calls can take minutes (the image tool) asks for
   * more. The other CLIs have no limit of their own for a turn.
   */
  turnTimeoutSec?: number;
  /**
   * The run starts inside Orqestria's own OS sandbox (isolation.ts). Codex cannot start its sandbox
   * inside it (sandbox-exec within sandbox-exec: "sandbox_apply: Operation not permitted", every shell
   * command fails), so it runs its commands without one, and the protection keeps a read-only run off
   * its working directory instead (AgentIsolationInput.readOnly). Claude Code's Bash sandbox cannot
   * start there either: a run that writes gets Bash without it. Antigravity writing runs also
   * omit their nested terminal sandbox; their native permission rules remain in force.
   */
  externallySandboxed?: boolean;
  /** Whose confinement the run gets (Windows has no Seatbelt or bubblewrap). Defaults to the running platform; injectable for tests. */
  platform?: NodeJS.Platform;
  /**
   * The prompt reaches the CLI on stdin instead of its command line, which Windows limits to 32,767
   * characters. The caller then passes the prompt as `input` to runProcess. Claude Code leaves the
   * positional prompt out and Codex reads `-`; Antigravity ignores this, because its `-p` always
   * needs its value attached (agy 1.4.2: "flag needs an argument: -p").
   */
  promptOnStdin?: boolean;
}

/** What a run gets of the person's MCP servers. Antigravity ignores it. */
export interface TaskMcp {
  /**
   * Trusted runtime grant for scoped broker operations in an otherwise read-only turn, never model input.
   * Claude requires an outer OS sandbox, a private config and exact server/tool allow entries; only its
   * native MCP permission mode changes. Local built-ins and the working directory remain read-only.
   */
  scopedExternalOperations?: true;
  /** Claude Code: a 0600 JSON file { "mcpServers": {...} } with exactly the assigned servers. */
  configFile?: string;
  /**
   * Claude Code: what the run may call without a prompt, each a server name (all of its tools) or
   * `<server>/<tool>` (that tool only); each becomes --allowedTools <claudeToolId(entry)>.
   */
  allow?: string[];
  /** Codex: enabled servers the run must not reach. */
  disable?: string[];
  /**
   * Codex: plugins (`<plugin>@<marketplace>`) switched off for the run, with their MCP servers: a
   * server a plugin brings takes no `mcp_servers.<name>` override. An id that cannot be written as a
   * dotted `-c` key (isCodexPluginKey) is left out.
   */
  disablePlugins?: string[];
  /**
   * Codex: servers switched off inside a plugin that stays on, by plugin id
   * (`plugins.<id>.mcp_servers.<name>.enabled=false`). A server whose name is not a bare TOML key, or
   * whose plugin id cannot be addressed, is left out.
   */
  disablePluginServers?: Record<string, string[]>;
  /**
   * Codex: the only tools the run gets of these servers (`enabled_tools`). A server whose name is not
   * a bare TOML key is left out; a tool name other than letters, digits, `_`, `.` and `-` is dropped,
   * and a server left with no tool is switched off for the run.
   */
  enabledTools?: Record<string, string[]>;
  /**
   * Codex: servers this run defines for itself, by name: a streamable HTTP server at `url`, with the
   * bearer token Codex reads from the environment variable `bearerTokenEnvVar` (never from the argv).
   * Each becomes `mcp_servers.<name>.url` and `.bearer_token_env_var`, written whole or not at all:
   * only for a bare TOML key, an https URL (or `http://127.0.0.1:<port>/…`, Orqestria's own server) that
   * stands in a TOML string as it is, an upper-case variable name and, when `toolTimeoutSec` is set
   * (`.tool_timeout_sec`), a whole number of seconds from 1 to 3600, and tool names in `approveTools` that
   * are bare TOML keys; the variable is blanked in the model's shell (`shell_environment_policy.set`).
   * `approveTools` are the server's tools the run calls without a question (`.tools.<tool>.approval_mode`):
   * Codex asks before any tool not marked read-only, and a run's policy ("never") turns that into a
   * refusal. Never for a name Codex already has: an override on an existing table can break its config.
   */
  define?: Record<string, { url: string; bearerTokenEnvVar?: string; toolTimeoutSec?: number; approveTools?: string[] }>;
  /** What the backend adds to the CLI process's environment for this run (the variable a definition names). No adapter prints it. */
  env?: Record<string, string>;
}

export interface ProviderAdapter {
  readonly id: ProviderId;
  readonly displayName: string;
  readonly binary: string;
  /**
   * The smallest model, as a family or an alias and never a version: smoke tests and the phase 0 checks
   * run on it as the CLI lists it now (`lightModel`), to spend as little quota as possible. Null when
   * the CLI's list does not say which of its families is the small one: a check then names no model.
   */
  readonly cheapModel: string | null;
  /** argv (without the binary) for a single non-interactive, tool-less prompt; without `model` the CLI picks its own default. */
  smokeArgs(prompt: string, cwd: string, model?: string | null): string[];
  /** argv for a confined task run with tools enabled; without `options.model` the CLI picks its own default. */
  taskArgs(prompt: string, options: TaskOptions): string[];
  /**
   * A task step in the CLI's own goal loop, for a CLI whose loop is a conversation and not its
   * print mode (Codex's app-server): argv, and the driver that speaks to it over stdin and stdout.
   */
  goalRun?(objective: string, options: TaskOptions): { args: string[]; driver: LineDriver };
  /**
   * A new goal run of this CLI takes `TaskOptions.instructions` into its system prompt (Claude Code's
   * task args, Codex's goal thread). A resumed session keeps the system prompt it started with.
   */
  readonly takesInstructions?: boolean;
  /** A resumed session's usage counts everything the session ever used, not the turn alone. */
  readonly reportsSessionTotals?: boolean;
  /** argv for the CLI's own auth status command, if it has one. */
  authArgs(): string[] | null;
  parseAuth(stdout: string, exitCode: number | null): ProbeResult['auth'];
  /** argv for the CLI's own model listing, if it has one. */
  modelArgs(): string[] | null;
  /** Model ids from that listing's stdout, in the CLI's order; empty when none can be read. */
  parseModels(stdout: string): string[];
  /** Models offered when the CLI cannot list its own (no listing, not installed, logged out). */
  readonly knownModels: readonly string[];
  /** Short names `--model` also takes, which the CLI resolves itself (Claude Code's `opus`). */
  readonly modelAliases?: readonly string[];
  /**
   * The CLI hands pictures to the model with the prompt (Codex --image), so a model must be shown to take them.
   * Absent: the agent opens pictures from their files (TaskOptions.images), and only a listing that says a model
   * takes no pictures refuses it.
   */
  readonly imagesWithPrompt?: boolean;
  /** The listed models as versions with their effort levels; `stdout` is the listing's output. */
  modelOptions(models: string[], stdout?: string): ModelOption[];
  /** The `--model` value and effort a run gets for a version and an effort level. */
  resolveModel(option: ModelOption, effort: string | null): { model: string; effort: string | null };
  /** Folds the JSON event stream of one run into the facts the orchestrator needs. */
  parseRun(events: StreamEvent[], observedAt: string, context?: ParseRunContext): ParsedRun;
  classifyError(stderr: string, events: StreamEvent[], exitCode: number | null): ErrorClass;
}

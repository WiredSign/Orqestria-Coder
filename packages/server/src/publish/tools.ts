/**
 * The provider CLIs Publish runs (design D3): where they are, installing the pinned one, and the one
 * place that starts them. Every call to a CLI goes through `PublishTools.run`, which fixes what
 * spike S1 found a call must look like (spikes doc §1.2):
 *
 * - a private config folder (`-Q <cliDir>/<tool>`, the short flag S1 measured), so the person's publishing
 *   sign-in is not the sign-in of any other `vercel` on the machine, and an agent's own `vercel` is
 *   not signed in with it;
 * - `--non-interactive`, because a command that wants to prompt otherwise exits 0 and does
 *   nothing. Three calls go without it, as S1 recorded them: `vercel curl` (it forwards the flag to
 *   curl), `vercel logout` and the `--version` probe;
 * - the agent environment variables removed, so the CLI does not change its output for agents,
 *   and no token variable that would override the private sign-in;
 * - `VERCEL_TELEMETRY_DISABLED=1`;
 * - `CI=1` on every call, not only the sign-in: without it a call that finds no sign-in starts a
 *   device login and opens the OS browser by itself, where the person's own Vercel session can approve
 *   it unseen (Task 22's real run). With it the call exits 1 at once with "No existing credentials
 *   found", which the adapter reads as a lost sign-in;
 * - its own process group (runProcess), which a cancel stops as a whole: on macOS the npm shim
 *   leaves the native binary behind otherwise.
 *
 * A value for the CLI goes to its stdin, never into argv.
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, constants, mkdirSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { m } from '@orqestria/i18n';
import { redact, runProcess, type RunResult } from '@orqestria/providers';
import { DomainError } from '../errors.ts';
import type { ErrorReason, SanitizedError } from './types.ts';

export type ToolId = 'vercel';

/**
 * `pinned` is what Orqestria installs; `minimum` is the oldest version it accepts on PATH. Only 65.0.0
 * was exercised (spikes doc §11), so both are 65.0.0.
 */
export const TOOL_VERSIONS: Record<ToolId, { pinned: string; minimum: string }> = {
  vercel: { pinned: '65.0.0', minimum: '65.0.0' },
};

/**
 * Throws a validation error unless `tool` is a tool Publish knows. A tool id becomes a folder name,
 * and a route passes it in from the URL, so nothing else may get as far as a path.
 */
export function assertTool(tool: string): asserts tool is ToolId {
  if (!Object.hasOwn(TOOL_VERSIONS, tool)) throw new DomainError('validation_error', m.srv_publish_tool_unknown({ tool }), { reason: 'unknown_tool' });
}

export interface ToolStatus { installed: boolean; version: string | null; path: string | null; meetsMinimum: boolean }
export interface InstallJob {
  id: string;
  tool: ToolId;
  state: 'running' | 'done' | 'failed';
  /** What the installer printed, redacted; the last 500 lines. */
  log: string[];
  error: SanitizedError | null;
}
export interface ToolAccount { account: { id: string; name: string }; plan: string | null }
export interface ToolRunOptions {
  /** A folder that is not a project of the person's: the CLI reads a project link from its working folder. */
  cwd: string;
  /** Written to the CLI's stdin once; the only way a value reaches it. */
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Called with each line as it arrives, escape sequences removed. A line is handed over once and not kept. */
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
  /** Called with the process group id once the CLI has started. */
  onSpawn?: (pgid: number) => void;
  /** Variables added to the child's environment (the login adds `CI=1`). */
  env?: Record<string, string>;
}
export interface PublishToolsOptions {
  run?: typeof runProcess;
  /** The managed installs: `<toolsDir>/<tool>/node_modules/.bin/<tool>` (`~/.orqestria/tools`). */
  toolsDir: string;
  /** The private config folders: `<cliDir>/<tool>` (`~/.orqestria/publish/cli`). */
  cliDir: string;
  /** The npm to install with. Default: the npm next to the Node that runs Orqestria. */
  npmPath?: string;
  /** A fixed program per tool, used instead of looking on PATH and in the tools folder (tests). */
  binaries?: Partial<Record<ToolId, string>>;
  /** The environment the children are made from. Default: this process's. */
  env?: NodeJS.ProcessEnv;
}

const VERSION_PROBE_TIMEOUT_MS = 20_000;
const DEFAULT_RUN_TIMEOUT_MS = 120_000;
const WHOAMI_TIMEOUT_MS = 30_000;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const KEEP_LINES = 500;
const LOG_TAIL_CHARS = 600;
/** `vercel --version` on stdout, trimmed (spikes doc §11). */
const BARE_VERSION = /^\d+\.\d+\.\d+$/;
/** CSI sequences: erase, cursor movement and column, cursor show and hide (spikes doc §1.6). */
const CONTROL_SEQUENCE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const NETWORK_TROUBLE = /\b(ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH)\b|getaddrinfo|fetch failed/i;

/** Environment variables that switch the CLI into agent mode, or override the private sign-in (spikes doc §1.2). */
const SCRUBBED_NAMES = new Set(['AI_AGENT', 'CLAUDECODE', 'GEMINI_CLI', 'ANTIGRAVITY_AGENT', 'AUGMENT_AGENT', 'REPL_ID', 'VERCEL_TOKEN', 'VERCEL_ORG_ID', 'VERCEL_PROJECT_ID']);
const SCRUBBED_PREFIXES = ['CLAUDE_CODE', 'CLAUDE_AGENT_SDK', 'CURSOR_', 'CODEX_', 'OPENCODE', 'COPILOT_'];
/** These replace the sign-in or the config folder of a call; a caller must not pass them. */
const FORBIDDEN_FLAGS = new Set(['-Q', '--global-config', '-t', '--token']);
/** The calls that get `-Q` only: curl forwards unknown flags to curl; logout and `--version` are the argv S1 recorded (fixtures `logout-ok`, `version-ok`). */
const WITHOUT_NON_INTERACTIVE = new Set(['curl', 'logout', '--version']);

const NOT_INSTALLED: ToolStatus = { installed: false, version: null, path: null, meetsMinimum: false };

/** The environment without the variables that make a CLI think an agent runs it, and without token variables. */
export function scrubAgentEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || SCRUBBED_NAMES.has(name) || SCRUBBED_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    kept[name] = value;
  }
  return kept;
}

export function stripControlSequences(text: string): string {
  return text.replace(CONTROL_SEQUENCE, '');
}

/** Negative when `a` is older than `b`, zero when equal, positive when newer; numeric per part. */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** The reason to give for text a CLI or installer printed when it failed. */
export function failureReason(text: string): ErrorReason {
  return NETWORK_TROUBLE.test(text) ? 'network' : 'unknown';
}

/** The end of `lines`, redacted, for a `SanitizedError.logTail`. */
export function logTailOf(lines: readonly string[]): string {
  return redact(lines.join('\n')).slice(-LOG_TAIL_CHARS);
}

/** Puts the flags every call needs before a `--`, where the arguments for a program behind the CLI (curl) begin. */
function buildArgs(args: string[], configDir: string): string[] {
  const split = args.indexOf('--');
  const head = split === -1 ? args : args.slice(0, split);
  const tail = split === -1 ? [] : args.slice(split);
  for (const arg of head) {
    if (FORBIDDEN_FLAGS.has(arg) || arg.startsWith('--global-config=') || arg.startsWith('--token=')) {
      // A caller's bug, never text a person reads.
      throw new Error(`The private config folder and sign-in belong to PublishTools; do not pass ${arg}`); // i18n-ignore
    }
  }
  const flags = [...(WITHOUT_NON_INTERACTIVE.has(head[0] ?? '') ? [] : ['--non-interactive']), '-Q', configDir];
  return [...head, ...flags, ...tail];
}

function copyOf(job: InstallJob): InstallJob {
  return { ...job, log: [...job.log], error: job.error && { ...job.error } };
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findOnPath(name: string, pathVariable: string | undefined): Promise<string | null> {
  for (const dir of (pathVariable ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/** Hands whole, cleaned lines to `onLine`; a carriage return ends a line too (progress meters redraw one). */
function lineSink(onLine: ToolRunOptions['onLine'], stream: 'stdout' | 'stderr'): ((line: string) => void) | undefined {
  if (!onLine) return undefined;
  return (line) => {
    for (const part of stripControlSequences(line).split('\r')) {
      if (part.trim() !== '') onLine(part, stream);
    }
  };
}

/** What `vercel whoami --json` says when someone is signed in; null when nobody is (spikes doc §3). */
function parseVercelWhoami(stdout: string): ToolAccount | null {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null) return null;
  const fields = data as { loggedIn?: unknown; username?: unknown; plan?: unknown; team?: { id?: unknown } | null };
  if (fields.loggedIn === false || typeof fields.username !== 'string' || fields.username === '') return null;
  const teamId = typeof fields.team?.id === 'string' && fields.team.id !== '' ? fields.team.id : null;
  return { account: { id: teamId ?? fields.username, name: fields.username }, plan: typeof fields.plan === 'string' ? fields.plan : null };
}

export class PublishTools {
  private readonly options: PublishToolsOptions;
  /** The program a run uses, once a probe found one that meets the minimum. */
  private readonly resolved = new Map<ToolId, ToolStatus>();
  private readonly jobs = new Map<string, InstallJob>();
  private readonly installing = new Map<ToolId, InstallJob>();

  constructor(options: PublishToolsOptions) {
    // Absolute, so a later change of the working folder cannot move them (the CLI is started from other folders).
    this.options = { ...options, toolsDir: resolve(options.toolsDir), cliDir: resolve(options.cliDir) };
  }

  /**
   * The private config folder of `tool`, created when it is not there and made owner-only even when
   * it was (it will hold the sign-in).
   */
  configDir(tool: ToolId): string {
    assertTool(tool);
    const dir = join(this.options.cliDir, tool);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    return dir;
  }

  /**
   * Which program would run, and its version. The candidates are, in order: a vercel on PATH, then the
   * managed install in the tools folder; the first that meets the minimum wins (design D3). A program
   * that does not print a bare version for `--version` is not counted as installed.
   */
  async status(tool: ToolId): Promise<ToolStatus> {
    assertTool(tool);
    const { minimum } = TOOL_VERSIONS[tool];
    let tooOld: ToolStatus | null = null;
    for (const candidate of await this.candidates(tool)) {
      const version = await this.probe(tool, candidate);
      if (version === null) continue;
      const status: ToolStatus = { installed: true, version, path: candidate, meetsMinimum: compareVersions(version, minimum) >= 0 };
      if (status.meetsMinimum) {
        this.resolved.set(tool, status);
        return status;
      }
      tooOld ??= status;
    }
    this.resolved.delete(tool);
    return tooOld ?? NOT_INSTALLED;
  }

  /**
   * Installs the pinned version into the tools folder with npm, in the background, and verifies it
   * with `--version`. One install per tool runs at a time; asking again returns that job.
   */
  install(tool: ToolId): InstallJob {
    assertTool(tool);
    const running = this.installing.get(tool);
    if (running) return copyOf(running);
    for (const [id, old] of this.jobs) if (old.tool === tool) this.jobs.delete(id);
    const job: InstallJob = { id: randomUUID(), tool, state: 'running', log: [], error: null };
    this.jobs.set(job.id, job);
    this.installing.set(tool, job);
    void this.runInstall(job).finally(() => this.installing.delete(tool));
    return copyOf(job);
  }

  job(id: string): InstallJob | null {
    const job = this.jobs.get(id);
    return job ? copyOf(job) : null;
  }

  /**
   * Runs the CLI with the private config folder and the rest of the contract in the header. Throws a
   * DomainError when the CLI is not installed or is older than the minimum; a failing command is the
   * caller's to read from the result.
   */
  async run(tool: ToolId, args: string[], options: ToolRunOptions): Promise<RunResult> {
    const configDir = this.configDir(tool);
    const argv = buildArgs(args, configDir);
    const status = this.resolved.get(tool) ?? (await this.status(tool));
    if (!status.installed || status.path === null) {
      throw new DomainError('conflict', m.srv_publish_tool_missing({ tool }), { reason: 'tool_missing', tool });
    }
    if (!status.meetsMinimum) {
      const { minimum } = TOOL_VERSIONS[tool];
      throw new DomainError('conflict', m.srv_publish_tool_outdated({ tool, version: status.version ?? '', minimum }), {
        reason: 'version_mismatch',
        tool,
        version: status.version,
      });
    }
    const result = await this.spawn(status.path, argv, options);
    // The program was not started at all (it was removed since the probe): look again next time.
    if (result.exitCode === null && result.signal === null && !result.timedOut && !result.cancelled) this.resolved.delete(tool);
    return result;
  }

  /** The signed-in account, proven by the CLI itself; null when nobody is signed in, or the CLI cannot answer. */
  async whoami(tool: ToolId, signal?: AbortSignal): Promise<ToolAccount | null> {
    const options: ToolRunOptions = { cwd: this.configDir(tool), timeoutMs: WHOAMI_TIMEOUT_MS };
    if (signal) options.signal = signal;
    let result: RunResult;
    try {
      result = await this.run(tool, ['whoami', '--json'], options);
    } catch (error) {
      if (error instanceof DomainError) return null;
      throw error;
    }
    return result.exitCode === 0 ? parseVercelWhoami(result.stdout) : null;
  }

  /**
   * Signs the private config folder out (`vercel logout -Q <dir>`, which deletes its auth.json). The
   * caller reads the exit code; whether anybody is still signed in is `whoami`'s to say.
   */
  logout(tool: ToolId, signal?: AbortSignal): Promise<RunResult> {
    const options: ToolRunOptions = { cwd: this.configDir(tool), timeoutMs: WHOAMI_TIMEOUT_MS };
    if (signal) options.signal = signal;
    return this.run(tool, ['logout'], options);
  }

  // ------------------------------------------------------------ internals

  private get baseEnv(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  /** The Node that runs Orqestria first on PATH: the CLI shims and npm start with `#!/usr/bin/env node`. */
  private withNodeOnPath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return { ...env, PATH: [dirname(process.execPath), env.PATH].filter(Boolean).join(delimiter) };
  }

  private childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return { ...this.withNodeOnPath(scrubAgentEnv(this.baseEnv)), ...extra, CI: '1', VERCEL_TELEMETRY_DISABLED: '1' };
  }

  private spawn(binary: string, argv: string[], options: ToolRunOptions): Promise<RunResult> {
    const stdout = lineSink(options.onLine, 'stdout');
    const stderr = lineSink(options.onLine, 'stderr');
    return (this.options.run ?? runProcess)(binary, argv, {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS,
      env: this.childEnv(options.env),
      ...(options.stdin !== undefined && { input: options.stdin }),
      ...(options.signal && { signal: options.signal }),
      ...(options.onSpawn && { onSpawn: options.onSpawn }),
      ...(stdout && { onStdoutLine: stdout }),
      ...(stderr && { onStderrLine: stderr }),
    });
  }

  private managedPath(tool: ToolId): string {
    return join(this.options.toolsDir, tool, 'node_modules', '.bin', tool);
  }

  private async candidates(tool: ToolId): Promise<string[]> {
    const fixed = this.options.binaries?.[tool];
    if (fixed) return [fixed];
    const onPath = await findOnPath(tool, this.baseEnv.PATH);
    return [onPath, this.managedPath(tool)].filter((path): path is string => path !== null);
  }

  /** The bare version `binary --version` prints, or null when the program is missing or prints something else. */
  private async probe(tool: ToolId, binary: string): Promise<string | null> {
    if (!(await isExecutableFile(binary))) return null;
    // The config folder flag also on a probe: without it the CLI writes into the person's own config folder (spikes doc §1.1).
    const result = await this.spawn(binary, buildArgs(['--version'], this.configDir(tool)), { cwd: this.configDir(tool), timeoutMs: VERSION_PROBE_TIMEOUT_MS });
    const version = result.stdout.trim();
    return result.exitCode === 0 && BARE_VERSION.test(version) ? version : null;
  }

  private async findNpm(): Promise<string | null> {
    if (this.options.npmPath) return (await isExecutableFile(this.options.npmPath)) ? this.options.npmPath : null;
    const next = join(dirname(process.execPath), 'npm');
    return (await isExecutableFile(next)) ? next : findOnPath('npm', this.baseEnv.PATH);
  }

  private async runInstall(job: InstallJob): Promise<void> {
    const push = (line: string) => {
      job.log.push(redact(line));
      if (job.log.length > KEEP_LINES) job.log.splice(0, job.log.length - KEEP_LINES);
    };
    const fail = (error: SanitizedError) => {
      job.error = error;
      job.state = 'failed';
    };
    try {
      const npm = await this.findNpm();
      if (npm === null) return fail({ reason: 'tool_missing' });
      const prefix = join(this.options.toolsDir, job.tool);
      mkdirSync(prefix, { recursive: true, mode: 0o700 });
      // --include=optional: the CLI's native binary is an optional dependency (spikes doc §1.2).
      const argv = ['install', '--prefix', prefix, '--include=optional', '--no-audit', '--no-fund', `${job.tool}@${TOOL_VERSIONS[job.tool].pinned}`];
      const result = await (this.options.run ?? runProcess)(npm, argv, {
        cwd: prefix,
        timeoutMs: INSTALL_TIMEOUT_MS,
        env: this.withNodeOnPath(this.baseEnv),
        onStdoutLine: push,
        onStderrLine: push,
      });
      if (result.timedOut || result.exitCode !== 0) {
        const tail = logTailOf(job.log);
        return fail({ reason: failureReason(tail), logTail: tail });
      }
      // The program npm made, not whichever one a status() would pick: a vercel on PATH must not make a broken install look good.
      const version = await this.probe(job.tool, this.managedPath(job.tool));
      this.resolved.delete(job.tool);
      if (version === null) return fail({ reason: 'tool_missing', logTail: logTailOf(job.log) });
      if (compareVersions(version, TOOL_VERSIONS[job.tool].minimum) < 0) return fail({ reason: 'version_mismatch', params: { version } });
      job.state = 'done';
    } catch (error) {
      fail({ reason: 'unknown', logTail: redact(error instanceof Error ? error.message : String(error)).slice(-LOG_TAIL_CHARS) });
    }
  }
}

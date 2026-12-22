/**
 * The setup assistant's machine side: which official installer and sign-in each agent CLI has,
 * finding CLIs installed into ~/.local/bin, and finding Git without setting off the macOS stub.
 *
 * The installers are the vendors' own scripts (checked 2026-10-19). Each installs into the home
 * folder, so nothing needs sudo. All three land in ~/.local/bin (Codex links its standalone
 * install there). On Windows they are the vendors' PowerShell scripts, and where they put the
 * program (the user PATH in the registry) is read after each install, since this server's own
 * environment never sees that change.
 */
import { spawn } from 'node:child_process';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
import { m, verbatim, type LocalizedString } from '@orqestria/i18n';
import { runProcess, windowsPowerShellEnv, type ProviderId } from '@orqestria/providers';
import type { ShellKind } from './shellNotifier.ts';
import { createSignInBrowserHelper } from './setupBrowserBridge.ts';

export type SetupProviderId = ProviderId;

export interface ProviderSetupInfo {
  id: SetupProviderId;
  /** The subscription the person pays for. */
  subscription: 'Claude' | 'ChatGPT' | 'Google AI';
  /** The CLI that uses it. */
  tool: 'Claude Code' | 'Codex' | 'Antigravity';
  binary: string;
  installCommand: string;
  signInArgs: string[];
  /** What the person would type: the binary name and signInArgs. */
  signInCommand: string;
  /** Where the browser asks them to sign in. */
  signInHost: string;
}

export const SETUP_ORDER: SetupProviderId[] = ['claude-code', 'codex', 'antigravity'];

/** The macOS and Linux table; `providerSetup` swaps the installer for the platform's own. */
export const PROVIDER_SETUP: Record<SetupProviderId, ProviderSetupInfo> = {
  'claude-code': {
    id: 'claude-code',
    subscription: 'Claude',
    tool: 'Claude Code',
    binary: 'claude',
    installCommand: 'curl -fsSL https://claude.ai/install.sh | bash',
    signInArgs: ['auth', 'login'],
    signInCommand: 'claude auth login',
    signInHost: 'claude.ai',
  },
  codex: {
    id: 'codex',
    subscription: 'ChatGPT',
    tool: 'Codex',
    binary: 'codex',
    installCommand: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
    signInArgs: ['login'],
    signInCommand: 'codex login',
    signInHost: 'chatgpt.com',
  },
  // agy has no login command: its first interactive run signs in.
  antigravity: {
    id: 'antigravity',
    subscription: 'Google AI',
    tool: 'Antigravity',
    binary: 'agy',
    installCommand: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    signInArgs: [],
    signInCommand: 'agy',
    signInHost: 'accounts.google.com',
  },
};

/** The vendors' PowerShell installers (checked 2026-10-19). They install into the person's profile and need no administrator rights. */
const WINDOWS_INSTALL_COMMANDS: Record<SetupProviderId, string> = {
  'claude-code': 'irm https://claude.ai/install.ps1 | iex',
  codex: 'irm https://chatgpt.com/codex/install.ps1 | iex',
  antigravity: 'irm https://antigravity.google/cli/install.ps1 | iex',
};

/** What the assistant knows about a CLI on this platform: the same everywhere but the installer. */
export function providerSetup(id: SetupProviderId, platform: NodeJS.Platform = process.platform): ProviderSetupInfo {
  const info = PROVIDER_SETUP[id];
  return platform === 'win32' ? { ...info, installCommand: WINDOWS_INSTALL_COMMANDS[id] } : info;
}

// ---------------------------------------------------------------- PATH

/** A variable by name; on Windows the name is case-insensitive (`Path`). */
function envKey(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? (Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase()) ?? name) : name;
}

/** Appends the folders PATH lacks, after the ones it has. Windows ignores case, slash direction and a trailing slash. */
function addToPath(env: NodeJS.ProcessEnv, dirs: string[], platform: NodeJS.Platform): boolean {
  const windows = platform === 'win32';
  const separator = windows ? ';' : ':';
  const same = windows ? (p: string) => p.replace(/^"(.*)"$/, '$1').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : (p: string) => p;
  const key = envKey(env, 'PATH', platform);
  const parts = (env[key] ?? '').split(separator).filter(Boolean);
  const known = new Set(parts.map(same));
  const added = dirs.filter((dir) => {
    if (known.has(same(dir))) return false;
    known.add(same(dir));
    return true;
  });
  if (!added.length) return false;
  env[key] = [...parts, ...added].join(separator);
  return true;
}

/**
 * Appends the folders the installers use to PATH when they are missing, so a CLI installed a minute
 * ago is found without a restart (a server started from a GUI or an old shell may not have them).
 * Also when a folder does not exist yet: on a fresh machine the first installer creates it.
 * macOS and Linux: ~/.local/bin; on macOS also Homebrew's folders (/opt/homebrew/bin, /usr/local/bin), which an
 * app started from the Dock lacks when the login shell's environment could not be read. Windows: %USERPROFILE%\.local\bin (Claude Code, Codex),
 * %LOCALAPPDATA%\agy\bin (Antigravity) and %APPDATA%\npm (anything installed through npm).
 */
export function ensureLocalBinOnPath(env: NodeJS.ProcessEnv = process.env, home = homedir(), platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'darwin') return addToPath(env, [posix.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'], platform);
  if (platform !== 'win32') return addToPath(env, [posix.join(home, '.local', 'bin')], platform);
  const folder = (name: string, fallback: string) => env[envKey(env, name, platform)] || win32.join(home, 'AppData', fallback);
  return addToPath(env, [
    win32.join(home, '.local', 'bin'),
    win32.join(folder('LOCALAPPDATA', 'Local'), 'agy', 'bin'),
    win32.join(folder('APPDATA', 'Roaming'), 'npm'),
  ], platform);
}

/** Runs a tool to its end; `options.env` is the environment it gets (the server's own when absent). */
export type RunTool = (binary: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => Promise<{ exitCode: number | null; stdout: string }>;

export interface PathRefreshDeps {
  platform?: NodeJS.Platform;
  /** The environment whose PATH is extended. */
  env?: NodeJS.ProcessEnv;
  /** Starts PowerShell. */
  run?: RunTool;
}

const TOOL_TIMEOUT_MS = 15_000;

/**
 * A Windows system tool by its full path. A bare name could be found in the working folder first,
 * and the setup assistant starts these while it is looking at folders the person works in.
 */
function windowsTool(relative: string, env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(env[envKey(env, 'SYSTEMROOT', 'win32')] || 'C:\\Windows', 'System32', relative);
}

const POWERSHELL = 'WindowsPowerShell\\v1.0\\powershell.exe';

const powerShell: RunTool = async (binary, args, options = {}) => {
  const result = await runProcess(binary, args, { cwd: homedir(), timeoutMs: TOOL_TIMEOUT_MS, platform: 'win32', ...(options.env ? { env: options.env } : {}) });
  return { exitCode: result.exitCode, stdout: result.stdout };
};

/**
 * The PowerShell that prints the PATH of the given registry scopes as UTF-8 in base64. PowerShell
 * writes text in the console's code page (852, 850, 437 ...), which would turn a profile folder
 * such as C:\Users\Gábor into garbage; base64 survives any code page and any pipe.
 */
const readPathScript = (...scopes: Array<'Machine' | 'User'>) =>
  `$p = @(${scopes.map((scope) => `[Environment]::GetEnvironmentVariable('Path','${scope}')`).join(', ')}) -join ';'; if ($p) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($p)) }`;

async function refreshPathFrom(script: string, deps: PathRefreshDeps): Promise<boolean> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') return false;
  const env = deps.env ?? process.env;
  try {
    // Without PowerShell 7's module path (windowsPowerShellEnv), which Windows PowerShell cannot use.
    const out = await (deps.run ?? powerShell)(windowsTool(POWERSHELL), ['-NoProfile', '-NonInteractive', '-Command', script], { env: windowsPowerShellEnv(env) });
    // base64 has no white space; a console that wraps its output must not turn it into a failure.
    // Only absolute entries are taken over: `bin`, `.\tools`, `%VAR%\x` or `C:tools` would be searched
    // relative to some working folder, where an agent could have planted a program.
    const encoded = out.stdout.replace(/\s+/g, '');
    if (out.exitCode !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false;
    const dirs = Buffer.from(encoded, 'base64').toString('utf8').split(';').map((dir) => dir.trim().replace(/^"(.*)"$/, '$1')).filter((dir) => win32.isAbsolute(dir));
    return addToPath(env, dirs, platform);
  } catch {
    return false;
  }
}

/**
 * Adds the folders of the person's user PATH (registry) that this process's PATH lacks. An
 * installer changes the registry and tells new programs, not the ones already running. Windows only;
 * true when PATH changed. Nothing already on PATH is removed or reordered.
 */
export function refreshUserPath(deps: PathRefreshDeps = {}): Promise<boolean> {
  return refreshPathFrom(readPathScript('User'), deps);
}

/** The same for the machine PATH and then the user PATH: a program installed for all users, such as Git for Windows, is on the machine PATH. */
export function refreshSystemPath(deps: PathRefreshDeps = {}): Promise<boolean> {
  return refreshPathFrom(readPathScript('Machine', 'User'), deps);
}

export interface GitStatus {
  found: boolean;
  version: string | null;
  /** 2.38 or newer, as `orqestria doctor` requires (worktree support). */
  ok: boolean;
}

export interface GitDeps {
  platform: NodeJS.Platform;
  which: (binary: string) => Promise<string | null>;
  run: (binary: string, args: string[]) => Promise<{ exitCode: number | null; stdout: string }>;
}

const MISSING: GitStatus = { found: false, version: null, ok: false };

/**
 * On a Mac without the Command Line Tools, /usr/bin/git is a stub that opens Apple's install
 * dialog when it runs. So it only runs once `xcode-select -p` says the tools are there.
 */
export async function detectGit(deps: GitDeps): Promise<GitStatus> {
  const path = await deps.which('git');
  if (!path) return MISSING;
  if (deps.platform === 'darwin' && path === '/usr/bin/git') {
    const tools = await deps.run('xcode-select', ['-p']).catch(() => null);
    if (tools?.exitCode !== 0) return MISSING;
  }
  const out = await deps.run(path, ['--version']).catch(() => null);
  const match = out?.exitCode === 0 ? /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(out.stdout) : null;
  if (!match) return MISSING;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return { found: true, version: match.slice(1).filter(Boolean).join('.'), ok: major > 2 || (major === 2 && minor >= 38) };
}

// ---------------------------------------------------------------- installs

export type InstallState = 'running' | 'succeeded' | 'failed';

export interface InstallJob {
  provider: SetupProviderId;
  state: InstallState;
  /** The installer's output, stdout and stderr together; the last 500 lines. */
  lines: string[];
  exitCode: number | null;
  /** Why it failed, in the language of the request that started the install; the installer's own words as they are. */
  error: LocalizedString | null;
  startedAt: string;
  finishedAt: string | null;
}

/** Runs one install command, reporting each output line; resolves when it has finished. */
/** `timeoutMs`: a longer limit for a big download (the Android tools); the default is five minutes. */
export type InstallRunner = (command: string, onLine: (line: string) => void, timeoutMs?: number) => Promise<{ exitCode: number | null; timedOut: boolean }>;

const INSTALL_TIMEOUT_MS = 5 * 60_000;
const KEEP_LINES = 500;

type RunProcess = typeof runProcess;

/**
 * Windows PowerShell writes text in the console's code page (852, 850, 437 ...), so an accent in an
 * installer's output would arrive as garbage. The person never sees this line: the page shows the
 * vendor's command.
 */
const UTF8_CONSOLE = 'try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch {};';

/**
 * Runs an installer, stdin closed (a question takes its default) and stderr folded into the output.
 * macOS and Linux: the official script under bash. Windows: the official PowerShell script, with no
 * profile, no prompts and the execution policy lifted for this one process, since the script comes
 * through `irm | iex` and Windows' default policy is meant for script files. It runs in Windows
 * PowerShell without PowerShell 7's module path (windowsPowerShellEnv): with it, the installer's
 * `Get-FileHash` is missing. `env` is the environment it starts from (the server's own).
 *
 * `2>&1` cannot catch everything: an error that stops the script (an installer that sets
 * `$ErrorActionPreference = 'Stop'`) is written by PowerShell itself, on stderr. Whatever arrives
 * there is added to the output after the run, so the job shows it and its reason comes from it.
 */
export function createInstallRunner(platform: NodeJS.Platform = process.platform, run: RunProcess = runProcess, env: NodeJS.ProcessEnv = process.env): InstallRunner {
  return async (command, onLine, timeoutMs = INSTALL_TIMEOUT_MS) => {
    const result = platform === 'win32'
      ? await run(
        windowsTool(POWERSHELL, env),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `& { ${UTF8_CONSOLE} ${command} } 2>&1`],
        { cwd: homedir(), timeoutMs, onStdoutLine: onLine, platform, env: windowsPowerShellEnv(env) },
      )
      : await run('/bin/bash', ['-c', `exec 2>&1; ${command}`], { cwd: homedir(), timeoutMs, onStdoutLine: onLine });
    if (result.stderr) for (const line of result.stderr.replace(/\r?\n$/, '').split('\n')) onLine(line);
    return { exitCode: result.exitCode, timedOut: result.timedOut };
  };
}

/** The lines Windows PowerShell 5.1 adds under an error's message: where it happened, the source and its markers, the category. */
const POWERSHELL_ERROR_DETAIL = /^(?:\+ |At line:|At .+ char:\d+|CategoryInfo\b|FullyQualifiedErrorId\b)/;

/** The start of a PowerShell error message: the command that failed, then " : " (`irm : The remote name ...`). */
const POWERSHELL_COMMAND_START = /^\S+ : /;

/** PowerShell breaks a message line only where the console is full, so every part of a wrapped message but the last is this long (trimmed). */
const WRAPPED_LINE_MIN = 60;

/**
 * Why a PowerShell installer failed. Its error view ends with `At line:1 char:5`, the source line,
 * `+ CategoryInfo ...` and `+ FullyQualifiedErrorId ...`, none of which tells the person anything.
 * The view follows the line printed before it directly, so it is found by those detail lines, not by
 * a blank line. PowerShell also breaks a detail line at the console width and continues it on an
 * indented line (`...[Invoke-RestMethod], WebExc` / `   eption`): an indented line directly after a
 * detail line is part of it, which is why the lines are classified before they are trimmed.
 *
 * When the output ends in such a view, the reason is its message, the line just above the first
 * detail line of the last view. A message the console wrapped is joined into one line: it starts at
 * a `command : ` line, and every line from there to its last part but the last is long. Plain output
 * keeps its last line as the reason, as everywhere.
 */
function windowsFailureReason(lines: string[]): string | null {
  const raw = lines.filter((line) => line.trim());
  const text = raw.map((line) => line.trim());
  const detail: boolean[] = [];
  raw.forEach((line, i) => {
    detail[i] = POWERSHELL_ERROR_DETAIL.test(text[i]!) || (i > 0 && detail[i - 1] === true && /^\s/.test(line));
  });
  const last = text.length - 1;
  if (last < 0) return null;
  if (!detail[last]) return text[last]!;
  let first = last;
  while (first > 0 && detail[first - 1]) first--;
  // No message above the detail (it starts the output): nothing better than the last line.
  const end = first - 1;
  if (end < 0) return text[last]!;
  if (POWERSHELL_COMMAND_START.test(text[end]!)) return text[end]!;
  // Up to five wrapped lines, each long, up to the line that starts the message.
  for (let line = end - 1; line >= 0 && line > end - 5 && !detail[line] && text[line]!.length >= WRAPPED_LINE_MIN; line--) {
    if (POWERSHELL_COMMAND_START.test(text[line]!)) return text.slice(line, end + 1).join(' ');
  }
  return text[end]!;
}

/**
 * One install at a time per CLI, kept in memory so the page can poll it, and so a reload finds
 * the job still running instead of starting a second one.
 */
export class InstallJobs {
  private readonly jobs = new Map<SetupProviderId, InstallJob>();
  private readonly platform: NodeJS.Platform;
  private readonly runner: InstallRunner;
  private readonly verify: (provider: SetupProviderId) => Promise<boolean>;
  private readonly refreshPath: () => Promise<unknown>;

  constructor(deps: {
    runner?: InstallRunner;
    verify: (provider: SetupProviderId) => Promise<boolean>;
    platform?: NodeJS.Platform;
    /** Windows: reads the user PATH again after an install, before `verify`. */
    refreshPath?: () => Promise<unknown>;
  }) {
    this.platform = deps.platform ?? process.platform;
    this.runner = deps.runner ?? createInstallRunner(this.platform);
    this.verify = deps.verify;
    this.refreshPath = deps.refreshPath ?? (() => refreshUserPath({ platform: this.platform }));
  }

  start(provider: SetupProviderId): InstallJob {
    const current = this.jobs.get(provider);
    if (current?.state === 'running') return current;
    const job: InstallJob = { provider, state: 'running', lines: [], exitCode: null, error: null, startedAt: new Date().toISOString(), finishedAt: null };
    this.jobs.set(provider, job);
    void this.run(job);
    return job;
  }

  get(provider: SetupProviderId): InstallJob | null {
    return this.jobs.get(provider) ?? null;
  }

  private async run(job: InstallJob): Promise<void> {
    const info = providerSetup(job.provider, this.platform);
    const push = (line: string) => {
      job.lines.push(line.replace(/\r$/, ''));
      if (job.lines.length > KEEP_LINES) job.lines.splice(0, job.lines.length - KEEP_LINES);
    };
    // The reasons below are rendered here, in the language of the request that started the install:
    // the job lives in memory and the same page reads it. That is deliberately not locale.ts's
    // withBaseLocale rule for text that is stored and read later by anyone.
    let error: LocalizedString | null = null;
    try {
      const result = await this.runner(info.installCommand, push);
      job.exitCode = result.exitCode;
      if (result.timedOut) error = m.srv_setup_install_timeout();
      else if (result.exitCode !== 0) {
        const reason = this.platform === 'win32' ? windowsFailureReason(job.lines) : job.lines.filter((l) => l.trim()).at(-1)?.trim();
        error = reason ? verbatim(reason) : m.srv_setup_install_exit({ code: result.exitCode ?? '?' });
      } else {
        // The installer changed the user PATH in the registry; this process does not see that by itself.
        if (this.platform === 'win32') {
          try {
            await this.refreshPath();
          } catch {
            // The probe below says whether the CLI can be found.
          }
        }
        if (!(await this.verify(job.provider))) error = m.srv_setup_install_not_found({ binary: info.binary });
      }
    } catch (e) {
      error = m.srv_setup_install_not_started({ reason: (e as Error).message });
    }
    job.error = error;
    job.state = error ? 'failed' : 'succeeded';
    job.finishedAt = new Date().toISOString();
  }
}

// ---------------------------------------------------------------- sign-in

export interface SignInResult {
  /** Whether a terminal window was opened; otherwise the person runs the command themself. */
  opened: boolean;
  command: string;
  host: string;
}

export interface SignInDeps {
  platform: NodeJS.Platform;
  shell?: ShellKind | null;
  /** Orqestria's data folder; the .command, .sh and .cmd files go in its setup/ folder. */
  dataDir: string;
  which: (binary: string) => Promise<string | null>;
  open: (file: string) => Promise<void>;
  openBrowser?: (url: string) => Promise<void>;
  signal?: AbortSignal;
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** Runs a program and says how it ended, without keeping its output. */
type StartWindow = (binary: string, args: string[], options: { cwd: string }) => Promise<{ exitCode: number | null; stderr: string }>;

/**
 * Starts the program that opens a window for the person, and returns once it has run. Its output
 * goes nowhere on purpose: the window it opens would inherit a pipe and keep the run "open" for as
 * long as the window stays up. No shell, no console window of its own (`start` makes the visible one).
 */
const startWindow: StartWindow = (binary, args, { cwd }) => new Promise((resolve) => {
  const child = spawn(binary, args, { cwd, shell: false, detached: false, stdio: 'ignore', windowsHide: true });
  const timer = setTimeout(() => { child.kill(); resolve({ exitCode: null, stderr: `${binary} did not finish` }); }, TOOL_TIMEOUT_MS);
  child.once('error', (error) => { clearTimeout(timer); resolve({ exitCode: null, stderr: error.message }); });
  child.once('exit', (exitCode) => { clearTimeout(timer); resolve({ exitCode, stderr: '' }); });
});

/**
 * A visible terminal window running the file. macOS: `open -a Terminal` on a .command file, without
 * asking for Automation rights. Windows: `cmd.exe /d /c start "" <file>`, which gives a .cmd file its
 * own console window. The file is named relative to its folder, which becomes the working folder: a
 * path with `&` and no space is not quoted by Node, and cmd.exe would run what follows the `&`. The
 * leading `.\` keeps cmd.exe from looking for the name anywhere else (it may skip the working folder).
 */
export const openInTerminal = async (
  file: string,
  platform: NodeJS.Platform = process.platform,
  deps: { start?: StartWindow; run?: RunProcess } = {},
): Promise<void> => {
  if (platform === 'win32') {
    const result = await (deps.start ?? startWindow)(windowsTool('cmd.exe'), ['/d', '/c', 'start', '', `.\\${win32.basename(file)}`], { cwd: win32.dirname(file) });
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `cmd exited with ${result.exitCode}`);
    return;
  }
  const result = await (deps.run ?? runProcess)('open', ['-a', 'Terminal', file], { cwd: homedir(), timeoutMs: TOOL_TIMEOUT_MS });
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `open exited with ${result.exitCode}`);
};

/**
 * What cmd.exe would read as something other than text inside a quoted word of a batch file: a
 * quote (ends the word), % (variables), ! (delayed expansion, when switched on) and ^ (CALL doubles
 * it), and line breaks and other control characters. Such a path is not written down at all.
 */
const UNSAFE_IN_BATCH = /["%^!\u0000-\u001f\u007f]/;

function batchWord(value: string): string {
  if (UNSAFE_IN_BATCH.test(value)) throw new Error('a path that a batch file cannot hold safely');
  return `"${value}"`;
}

/** An argument of a CLI that Orqestria itself defined; quoted unless it is plain. */
const batchArg = (value: string) => (/^[\w.-]+$/.test(value) ? value : batchWord(value));

/**
 * A batch file that runs the lines in a console window the person can see and keeps it open
 * (`pause`) so a message does not vanish. cmd.exe reads a batch file in the OEM code page; a name
 * with accents is written as UTF-8 and the window is told so first.
 */
function batchFile(lines: string[]): string {
  const utf8 = lines.some((line) => /[^\u0000-\u007f]/.test(line));
  return [...['@echo off', ...(utf8 ? ['chcp 65001 >nul'] : []), ...lines, 'pause'], ''].join('\r\n');
}

/** Writes `setup/<name>` in the data folder and opens it; false when that failed or the content could not be made safe. */
async function openBatch(dataDir: string, name: string, lines: () => string[], open: (file: string) => Promise<void>): Promise<boolean> {
  const dir = join(dataDir, 'setup');
  const file = join(dir, name);
  try {
    const content = batchFile(lines());
    await mkdir(dir, { recursive: true });
    await writeFile(file, content);
    await open(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Every CLI signs in through its own interactive flow in a terminal (agy has no other way), so
 * Orqestria opens one running it: Terminal on macOS, a console window on Windows, and a terminal
 * of the Windows desktop shell. Orqestria never sees what is typed there.
 */
export async function openSignIn(provider: SetupProviderId, deps: SignInDeps): Promise<SignInResult> {
  const info = PROVIDER_SETUP[provider];
  const result: SignInResult = { opened: false, command: info.signInCommand, host: info.signInHost };
  if (deps.platform === 'win32') {
    const binary = (await deps.which(info.binary)) ?? info.binary;
    const opened = await openBatch(deps.dataDir, `${provider}-sign-in.cmd`, () => [['call', batchWord(binary), ...info.signInArgs.map(batchArg)].join(' ')], deps.open);
    return { ...result, opened };
  }
  const isWindowsShell = deps.platform === 'linux' && deps.shell === 'windows';
  if (deps.platform !== 'darwin' && !isWindowsShell) return result;
  const binary = (await deps.which(info.binary)) ?? info.binary;
  const dir = join(deps.dataDir, 'setup');
  let browser: Awaited<ReturnType<typeof createSignInBrowserHelper>> | undefined;
  try {
    await mkdir(dir, { recursive: true });
    if (isWindowsShell) {
      if (!deps.openBrowser) return result;
      browser = await createSignInBrowserHelper(deps.openBrowser, deps.signal);
      const file = join(dir, `${provider}-sign-in.sh`);
      await writeFile(file, `#!/bin/bash -l\nexport BROWSER=${shellQuote(browser.file)}\nexport PATH=${shellQuote(dirname(browser.file))}:"$PATH"\n${[binary, ...info.signInArgs].map(shellQuote).join(' ')}\n`);
      await chmod(file, 0o755);
      await deps.open(file);
      return { ...result, opened: true };
    }
    const file = join(dir, `${provider}-sign-in.command`);
    await writeFile(file, `#!/bin/zsh -l\n${[binary, ...info.signInArgs].map(shellQuote).join(' ')}\n`);
    await chmod(file, 0o755);
    await deps.open(file);
    return { ...result, opened: true };
  } catch {
    browser?.close();
    return result;
  }
}

/** Apple's own installer for the Command Line Tools, which bring Git. macOS only. */
export async function installCommandLineTools(platform: NodeJS.Platform, run: (binary: string, args: string[]) => Promise<unknown>): Promise<{ started: boolean }> {
  if (platform !== 'darwin') return { started: false };
  await run('xcode-select', ['--install']);
  return { started: true };
}

const WINGET_GIT = 'winget install --id Git.Git -e --source winget';

/**
 * Windows: a console window running winget's Git package, which the person watches (and where
 * Windows may ask for permission). `started` says the window opened, not that Git is installed:
 * the page keeps checking for Git.
 */
export async function installGitWithWinget(deps: { dataDir: string; open: (file: string) => Promise<void> }): Promise<{ started: boolean }> {
  return { started: await openBatch(deps.dataDir, 'install-git.cmd', () => [WINGET_GIT], deps.open) };
}

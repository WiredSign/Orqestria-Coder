/**
 * Child-process runner. Commands are spawned from an argv array with `shell: false`, so prompt
 * text is never parsed by a shell (the injection class found in ContentTrail's local runner,
 * CONTENTTRAIL-AUDIT.md finding 5). Output is bounded and every run has a hard timeout.
 *
 * Each CLI runs as the leader of its own process group, and cancellation signals the whole
 * group: agent CLIs start helper processes (shells, sandboxes, language servers) that would
 * otherwise survive a kill of the CLI process alone. Windows has no process groups; there the same
 * guarantee comes from `taskkill /T`, which stops a process and everything it started.
 *
 * On Windows the same guarantee needs `resolveCommand`: a `.cmd` file can only run through
 * cmd.exe, which would parse the arguments as code. So the program is found on PATH with PATHEXT,
 * and an npm-installed CLI (whose launcher is such a `.cmd` shim) starts as `node <its script>`.
 * Only a batch file the person configured themselves (`allowBatch`) runs through cmd.exe, with
 * every argument escaped; agent CLIs never do.
 */
import { execFileSync, spawn } from 'node:child_process';
import { access, constants, readFile, stat } from 'node:fs/promises';
import { delimiter, dirname, extname, join, resolve as resolvePath, win32 } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { RunClock } from './runClock.ts';

export interface RunOptions {
  cwd: string;
  timeoutMs: number;
  /** While this clock is held, the timeout does not count down. */
  clock?: RunClock;
  env?: NodeJS.ProcessEnv;
  /** Upper bound for captured stdout+stderr; extra output is dropped. */
  maxBytes?: number;
  /**
   * Past `maxBytes`, also keep the end of each stream, on a line of its own: an agent CLI writes its result last.
   * Without it the kept output is the streams' beginning only, which a caller that reads a bounded page relies on.
   */
  keepEnd?: boolean;
  /** Aborting cancels the run: SIGTERM to the process group, SIGKILL after the grace period. */
  signal?: AbortSignal;
  /** Grace period between SIGTERM and SIGKILL. */
  killGraceMs?: number;
  /** Finish only after any descendants left in the CLI process group have been stopped. */
  cleanupGroupOnExit?: boolean;
  /**
   * Ends the run as stalled (and timed out) when neither stdout nor stderr has written anything for
   * this long: a CLI that says nothing that long has hung (spine Part D). A held clock does not count.
   */
  silenceMs?: number;
  onSpawn?: (pid: number) => void;
  /**
   * Text for the child's stdin. When it is set, stdin is a pipe: the text is written once and the
   * pipe is closed. When it is not, stdin is closed from the start (`ignore`).
   */
  input?: string;
  /** A conversation over stdin and stdout (LineDriver); set instead of `input`. */
  driver?: LineDriver;
  onStdoutLine?: (line: string) => void;
  /** Like `onStdoutLine`, for stderr: whole lines as they arrive, a trailing partial line at close. */
  onStderrLine?: (line: string) => void;
  /** Lets a batch file that is not an npm shim run through cmd.exe on Windows. Only for commands the person configured; never for agent CLIs. */
  allowBatch?: boolean;
  /** Defaults to the running platform; injectable for tests. */
  platform?: NodeJS.Platform;
}

/**
 * A child that speaks a line protocol on stdin and stdout (Codex's app-server). `start` gets the
 * writer once the child is spawned. Every whole stdout line reaches `line`, also past `maxBytes`,
 * so the conversation never loses its end. The driver closes stdin when the conversation is over.
 */
export interface LineDriver {
  start(io: { write(line: string): void; end(): void }): void;
  line(text: string): void;
  /** The child has exited: the driver clears what it still holds (timers). */
  stop?(): void;
}

export interface RunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  /** The run ended because it wrote nothing for silenceMs; timedOut is set too. */
  stalled?: boolean;
  cancelled: boolean;
  /** Process group id of the run (equals the CLI's pid); undefined if spawning failed. */
  pgid?: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  /** The host started nothing because no login is saved for this CLI: the person is signed out. */
  loginMissing?: boolean;
  /** When the saved login the host passed ends for good (ms since epoch). */
  loginEndsAt?: number;
}

export async function runProcess(binary: string, args: string[], options: RunOptions): Promise<RunResult> {
  const maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
  // An agent run that reads pictures or PDFs fills the bound with base64 long before its result (RunOptions.keepEnd).
  const tailChars = options.keepEnd ? Math.min(maxBytes, 512 * 1024) : 0;
  const grace = options.killGraceMs ?? 3000;
  const started = performance.now();
  const platform = options.platform ?? process.platform;
  let command: ResolvedCommand;
  try {
    command = await resolveCommand(binary, args, { allowBatch: options.allowBatch, env: options.env, platform, cwd: options.cwd });
  } catch (error) {
    // Refused or not found: a failed run, like a program that cannot be spawned.
    const durationMs = Math.round(performance.now() - started);
    return { exitCode: null, signal: null, timedOut: false, cancelled: false, durationMs, stdout: '', stderr: (error as Error).message, truncated: false };
  }
  return new Promise((resolve) => {
    const windows = platform === 'win32';
    const child = spawn(command.file, command.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      // Own process group, so the whole tree can be signalled. On Windows detaching would give
      // the CLI its own console window instead.
      detached: !windows,
      stdio: [options.input === undefined && !options.driver ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      ...(windows ? { windowsHide: true } : {}),
      ...(command.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    if (options.input !== undefined) {
      // A child that exits without reading its input closes the pipe: that is its answer, not an error here.
      child.stdin?.on('error', () => {});
      child.stdin?.end(options.input);
    }
    const driver = options.input === undefined ? options.driver : undefined;
    if (driver && child.stdin) {
      const stdin = child.stdin;
      stdin.on('error', () => {});
      driver.start({
        write: (line) => { if (stdin.writable) stdin.write(`${line}\n`); },
        end: () => { if (stdin.writable) stdin.end(); },
      });
    }
    let driverPending = '';
    const toDriver = (text: string) => {
      driverPending += text;
      let nl = driverPending.indexOf('\n');
      while (nl !== -1) {
        driver!.line(driverPending.slice(0, nl));
        driverPending = driverPending.slice(nl + 1);
        nl = driverPending.indexOf('\n');
      }
    };
    const pgid = child.pid;
    if (pgid !== undefined) options.onSpawn?.(pgid);
    let stdout = '';
    let stderr = '';
    let pending = '';
    let pendingErr = '';
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let stalled = false;
    let cancelled = false;
    let silenceTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    // One decoder per stream: a character that a pipe chunk ends in the middle of is completed by
    // the next chunk, instead of turning into replacement characters on both sides of the cut.
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');

    let stdoutTail = '';
    let stderrTail = '';
    /** The chunk's text, and whether it is still within the bound; past it the caller keeps at most the stream's end. */
    const take = (chunk: Buffer, decoder: StringDecoder): { text: string; kept: boolean } => {
      const text = decoder.write(chunk);
      if (bytes >= maxBytes) {
        truncated = true;
        return { text, kept: false };
      }
      bytes += chunk.length;
      return { text, kept: true };
    };

    // Any output, kept or dropped by the byte bound, shows the CLI is alive.
    const heard = () => {
      if (!options.silenceMs || timedOut || options.clock?.held) return;
      clearTimeout(silenceTimer);
      silenceTimer = setTimeout(() => {
        stalled = true;
        timedOut = true;
        terminate();
      }, options.silenceMs);
    };
    // Lines reach their callback whether or not the byte bound still keeps the text (a loop watch reads them).
    const addStdout = (text: string, keep = true) => {
      if (keep) stdout += text;
      if (options.onStdoutLine) {
        pending += text;
        let nl = pending.indexOf('\n');
        while (nl !== -1) {
          options.onStdoutLine(pending.slice(0, nl));
          pending = pending.slice(nl + 1);
          nl = pending.indexOf('\n');
        }
      }
    };

    const addStderr = (text: string, keep = true) => {
      if (keep) stderr += text;
      if (options.onStderrLine) {
        pendingErr += text;
        let nl = pendingErr.indexOf('\n');
        while (nl !== -1) {
          options.onStderrLine(pendingErr.slice(0, nl));
          pendingErr = pendingErr.slice(nl + 1);
          nl = pendingErr.indexOf('\n');
        }
      }
    };

    // stdout and stderr are always piped (see stdio above).
    child.stdout!.on('data', (chunk: Buffer) => {
      heard();
      if (driver) {
        // The driver hears every line; only the kept output is bounded.
        const text = stdoutDecoder.write(chunk);
        toDriver(text);
        if (bytes >= maxBytes) { truncated = true; if (tailChars) stdoutTail = (stdoutTail + text).slice(-tailChars); addStdout(text, false); }
        else { bytes += chunk.length; addStdout(text); }
        return;
      }
      const { text, kept } = take(chunk, stdoutDecoder);
      addStdout(text, kept);
      if (!kept && tailChars) stdoutTail = (stdoutTail + text).slice(-tailChars);
    });
    child.stderr!.on('data', (chunk: Buffer) => {
      heard();
      const { text, kept } = take(chunk, stderrDecoder);
      addStderr(text, kept);
      if (!kept && tailChars) stderrTail = (stderrTail + text).slice(-tailChars);
    });

    // Windows only. Once the CLI has exited, taskkill has no root to find the tree from and the id
    // may already belong to another program, so nothing is stopped by it any more.
    let rootExited = false;
    if (windows) child.on('exit', () => (rootExited = true));
    // `close` waits for every holder of stdout and stderr. A helper left behind by an exited process
    // that no stop can reach would keep the run open for good, so the pipes are cut instead.
    const releasePipes = () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.stdin?.destroy();
    };

    const terminate = () => {
      if (pgid === undefined || killTimer) return;
      if (windows) {
        if (rootExited) releasePipes();
        else signalGroup(pgid, 'SIGTERM', platform);
        killTimer = setTimeout(() => {
          if (!rootExited) signalGroup(pgid, 'SIGKILL', platform);
          // The last stop is done; a run that has not ended a grace period later is cut loose.
          killTimer = setTimeout(releasePipes, grace);
        }, grace);
        return;
      }
      signalGroup(pgid, 'SIGTERM', platform);
      killTimer = setTimeout(() => {
        signalGroup(pgid, 'SIGKILL', platform);
        // A helper that left the group (a daemon) is out of reach and may hold the pipes: cut them, as on Windows.
        killTimer = setTimeout(releasePipes, grace);
      }, grace);
    };
    // The timeout counts only time the clock is not held.
    let remaining = options.timeoutMs;
    let armedAt = 0;
    let timer: NodeJS.Timeout | undefined;
    const arm = () => {
      armedAt = Date.now();
      timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, remaining);
    };
    const onClock = () => {
      if (options.clock?.held) clearTimeout(silenceTimer);
      else heard();
      if (options.clock?.held) {
        if (!timer) return;
        clearTimeout(timer);
        timer = undefined;
        remaining = Math.max(0, remaining - (Date.now() - armedAt));
      } else if (!timer && !timedOut) arm();
    };
    const leaveClock = options.clock?.onChange(onClock);
    if (!options.clock?.held) arm();
    heard();
    const onAbort = () => {
      cancelled = true;
      terminate();
    };
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });

    let finishing = false;
    const finish = async (exitCode: number | null, signal: NodeJS.Signals | null, error?: Error) => {
      if (finishing) return;
      finishing = true;
      clearTimeout(timer);
      clearTimeout(silenceTimer);
      driver?.stop?.();
      leaveClock?.();
      options.signal?.removeEventListener('abort', onAbort);
      // The CLI is gone; make sure nothing it started is left in its group. Not on Windows: the
      // tree was stopped while the CLI still existed (taskkill needs the root to find the tree), and
      // a finished process's id may already belong to an unrelated program.
      if (pgid !== undefined && (timedOut || cancelled) && !windows) {
        signalGroup(pgid, 'SIGKILL', platform);
      }
      if (killTimer) clearTimeout(killTimer);
      // Not on Windows, for the same reason: the CLI's id may already belong to another program.
      if (pgid !== undefined && options.cleanupGroupOnExit && !windows) await stopGroup(pgid, grace, platform);
      // Both streams have ended. A character that never completed becomes one replacement character.
      // The kept end starts on a new line: the line the bound cut and the one the end begins in are both partial.
      // The kept end's lines already reached the callbacks as they came: only the decoder's last character is new.
      const outEnd = stdoutDecoder.end();
      const errEnd = stderrDecoder.end();
      if (stdoutTail) stdout += `\n${stdoutTail}`;
      if (stderrTail) stderr += `\n${stderrTail}`;
      addStdout(outEnd);
      addStderr(errEnd);
      if (pending && options.onStdoutLine) options.onStdoutLine(pending);
      if (pendingErr && options.onStderrLine) options.onStderrLine(pendingErr);
      const result: RunResult = {
        exitCode,
        signal,
        timedOut,
        ...(stalled ? { stalled } : {}),
        cancelled,
        durationMs: Math.round(performance.now() - started),
        stdout,
        stderr: error ? `${stderr}${error.message}` : stderr,
        truncated,
      };
      if (pgid !== undefined) result.pgid = pgid;
      resolve(result);
    };
    child.on('error', (error) => finish(null, null, error));
    child.on('close', (code, signal) => finish(code, signal));
  });
}

/**
 * Signals a whole process group (POSIX), or stops a whole process tree (Windows). Windows has no
 * graceful signal for a console CLI: `taskkill /T` without `/F` only asks the program's windows to
 * close, and a CLI has none, so it keeps running. So SIGTERM and SIGKILL both force.
 */
export function signalGroup(pgid: number, signal: NodeJS.Signals, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') {
    try {
      execFileSync(windowsTool('taskkill.exe'), taskkillArgs(pgid), { stdio: 'ignore', timeout: WINDOWS_TOOL_TIMEOUT_MS, windowsHide: true });
    } catch {
      // tree already gone (taskkill fails for a process that does not exist)
    }
    return;
  }
  try {
    process.kill(-pgid, signal);
  } catch {
    // group already gone
  }
}

/** The arguments that stop `pid` and every process it started, forcibly. */
export function taskkillArgs(pid: number): string[] {
  return ['/PID', String(pid), '/T', '/F'];
}

/**
 * True while any process of the group is alive. On Windows, while the root process is: nothing
 * else ties a process tree together, and the root is what Orqestria starts and records.
 */
export function groupAlive(pgid: number, platform: NodeJS.Platform = process.platform): boolean {
  try {
    process.kill(platform === 'win32' ? pgid : -pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * The environment for Windows PowerShell 5.1 (`powershell.exe`): a copy of `env` without
 * PSModulePath, in any casing. PowerShell 7 puts its own module folders into that variable, and a
 * program started from a PowerShell 7 window passes it on; Windows PowerShell started with it cannot
 * load the functions of its own modules (`Get-FileHash` among them, which the Claude Code installer
 * needs). Without the variable it builds its default module path. `env` itself is not changed.
 */
export function windowsPowerShellEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const key of Object.keys(copy)) if (key.toUpperCase() === 'PSMODULEPATH') delete copy[key];
  return copy;
}

/** When a process started, from `ps` (PowerShell on Windows); null if it is gone or the tool is unavailable. */
export function processStartTime(pid: number, platform: NodeJS.Platform = process.platform): Date | null {
  try {
    if (platform === 'win32') {
      // The number is formatted here and checked first, so nothing but digits reaches PowerShell.
      if (!Number.isSafeInteger(pid) || pid <= 0) return null;
      const out = execFileSync(
        windowsTool('WindowsPowerShell\\v1.0\\powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`],
        { encoding: 'utf8', timeout: WINDOWS_TOOL_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: windowsPowerShellEnv() },
      ).trim();
      const t = Date.parse(out);
      return Number.isFinite(t) ? new Date(t) : null;
    }
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      env: { ...process.env, LC_ALL: 'C' },
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const t = Date.parse(out);
    return Number.isFinite(t) ? new Date(t) : null;
  } catch {
    return null;
  }
}

/**
 * Stops a whole process group: SIGTERM, up to `graceMs` for it to exit, then SIGKILL.
 * Resolves true once no process of the group is left.
 */
export async function stopGroup(pgid: number, graceMs = 3000, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  if (!groupAlive(pgid, platform)) return true;
  signalGroup(pgid, 'SIGTERM', platform);
  for (const end = Date.now() + graceMs; Date.now() < end && groupAlive(pgid, platform);) await wait(100);
  if (groupAlive(pgid, platform)) signalGroup(pgid, 'SIGKILL', platform);
  for (const end = Date.now() + 1000; Date.now() < end && groupAlive(pgid, platform);) await wait(50);
  return !groupAlive(pgid, platform);
}

/** taskkill and PowerShell are quick; this only keeps a hung one from blocking the server for good. */
const WINDOWS_TOOL_TIMEOUT_MS = 10_000;

/**
 * A Windows system tool by full path under `%SystemRoot%\System32`. A bare name would be looked up
 * in the working folder first, where an agent could have planted a program of that name.
 */
function windowsTool(relative: string): string {
  return win32.join(getEnv(process.env, 'SYSTEMROOT') ?? 'C:\\Windows', 'System32', relative);
}

/**
 * Finds a binary on PATH without a shell (`which` semantics). On Windows it tries the name with
 * each PATHEXT extension (default `.COM;.EXE;.BAT;.CMD`) in every absolute PATH folder, and never the
 * working folder, where an agent could have planted a program: a relative entry (`bin`, `.\tools`,
 * `C:tools`) would be looked up from it, so it is skipped.
 */
export async function whichBinary(binary: string, options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}): Promise<string | null> {
  const env = options.env ?? process.env;
  if ((options.platform ?? process.platform) === 'win32') {
    const extensions = pathExtensions(env);
    for (const entry of (getEnv(env, 'PATH') ?? '').split(';')) {
      const dir = entry.replace(/^"(.*)"$/, '$1');
      if (!win32.isAbsolute(dir)) continue;
      const found = await findExecutable(join(dir, binary), extensions);
      if (found) return found;
    }
    return null;
  }
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, binary);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

export interface ResolvedCommand {
  file: string;
  args: string[];
  /** Set for the cmd.exe route: the arguments are escaped already and must reach cmd.exe as written. */
  windowsVerbatimArguments?: boolean;
}

/**
 * What to spawn for `binary` so that no shell is involved. POSIX: the binary unchanged, no lookup.
 * Windows: the full path found on PATH; for an npm shim, node with the shim's script. A program
 * not on PATH is refused, and so is any other batch file unless `allowBatch` is set, in which case
 * it runs through `cmd.exe /d /s /c` with every argument escaped by `cmdQuote`.
 */
export async function resolveCommand(
  binary: string,
  args: string[],
  options: { allowBatch?: boolean; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; cwd?: string } = {},
): Promise<ResolvedCommand> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return { file: binary, args };
  const env = options.env ?? process.env;
  const file = /[\\/]/.test(binary)
    ? ((await findExecutable(resolvePath(options.cwd ?? '.', binary), pathExtensions(env))) ?? binary)
    : await whichBinary(binary, { env, platform });
  if (!file) throw new Error(`${binary} not found on PATH`);
  const extension = extname(file).toLowerCase();
  if (extension !== '.cmd' && extension !== '.bat') return { file, args };
  const script = parseNpmShim(await readFile(file, 'utf8'), file);
  if (script) {
    // Like the shim itself, prefer a node.exe installed next to it.
    const shimNode = join(dirname(file), 'node.exe');
    return { file: (await isFile(shimNode)) ? shimNode : process.execPath, args: [script, ...args] };
  }
  if (!options.allowBatch) {
    throw new Error(`Orqestria cannot start ${file} safely: it is a batch file, not an npm-installed program. Install the native version.`);
  }
  const line = [file.replace(CMD_META, '^$1'), ...args.map(cmdQuote)].join(' ');
  const comspec = getEnv(env, 'COMSPEC') ?? 'C:\\Windows\\System32\\cmd.exe';
  return { file: comspec, args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true };
}

/** cmd-shim's launcher (npm 7 and later): `"%_prog%"  "%dp0%\…\x.js" %*`, where `_prog` is node. */
const CMD_SHIM = /"%_prog%"\s+"%dp0%\\([^"%\r\n]+\.[cm]?js)"\s+%\*/i;
/** Older cmd-shim: `node  "%~dp0\…\x.js" %*`. */
const OLD_CMD_SHIM = /(?:^|\s)node\s+"%~dp0\\([^"%\r\n]+\.[cm]?js)"\s+%\*/im;
/** Node's bundled npm.cmd / npx.cmd: `SET "NPM_CLI_JS=%~dp0\node_modules\npm\bin\npm-cli.js"`. */
const NPM_CMD = /SET "(NP[MX]_CLI_JS)=%~dp0\\([^"%\r\n]+\.js)"/i;

/**
 * The absolute path of the JavaScript file an npm shim runs with node, or null if `content` is not
 * an npm shim. `%dp0%` and `%~dp0` are the shim's own folder. npm.cmd may switch to the npm of a
 * global prefix; that override is ignored and Node's bundled npm runs.
 */
export function parseNpmShim(content: string, shimPath: string): string | null {
  let script: string | undefined;
  const shim = CMD_SHIM.exec(content);
  if (shim && /SET "_prog=node"/i.test(content)) script = shim[1];
  script ??= OLD_CMD_SHIM.exec(content)?.[1];
  const npm = NPM_CMD.exec(content);
  if (!script && npm && content.includes(`"%NODE_EXE%" "%${npm[1]}%" %*`)) script = npm[2];
  return script ? win32.join(win32.dirname(shimPath), script) : null;
}

/** cmd.exe metacharacters (cross-spawn's set). */
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/**
 * One argument for `cmd.exe /d /s /c "…"`, escaped with the rules cross-spawn uses: every run of
 * backslashes before a quote or the end is doubled, quotes backslash-escaped, the whole wrapped in
 * quotes, and then every metacharacter, the wrapping quotes included, caret-escaped. So cmd.exe
 * never enters a quoted region, removes every caret, and hands the program `"a b"` for `a b`.
 *
 * The backslash step is the original qntm.org/cmd algorithm. cross-spawn's ReDoS-safe regex
 * doubles only the last backslash of a run, which loses the quote in `a\\"b`.
 */
export function cmdQuote(arg: string): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  return quoted.replace(CMD_META, '^$1');
}

/** `base` if it ends in a PATHEXT extension, else `base` plus the first extension that exists. */
async function findExecutable(base: string, extensions: string[]): Promise<string | null> {
  const lower = base.toLowerCase();
  const candidates = extensions.some((ext) => lower.endsWith(ext.toLowerCase())) ? [base] : extensions.map((ext) => base + ext);
  for (const candidate of candidates) if (await isFile(candidate)) return candidate;
  return null;
}

const isFile = (p: string) => stat(p).then((s) => s.isFile(), () => false);

const pathExtensions = (env: NodeJS.ProcessEnv) => (getEnv(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);

/** A variable by name; Windows names are case-insensitive (`Path`, `ComSpec`). */
function getEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = name in env ? name : Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

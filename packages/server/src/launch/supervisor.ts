/**
 * Supervisor for what a launch runs: setup steps (short commands whose output is a log, line by
 * line) and services (dev servers, queue workers, anything that keeps running), plus the buffer
 * and the relay that carry their output to the person.
 *
 * Every command is an argv list run without a shell, as the leader of its own process group, so a
 * stop reaches what the command started (`npm run dev` starts the real server as a child).
 *
 * A service is "ready" when the checks it has pass (`http`, `port`, `log`; all of them when there
 * are several), or when it has stayed alive for a few seconds if it has none. A web service with no
 * check of its own is given an `http` check by the plan (plan.ts), so a dev server that is up but
 * never answers is not taken for a running app. A service
 * that stops before that fails the wait at once, with its whole output already logged: a bad
 * command or a port taken in between must not look like "still starting" until a 90 s timeout.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { connect } from 'node:net';
import { m } from '@orqestria/i18n';
import { groupAlive, runProcess, stopGroup } from '@orqestria/providers';
import { answerStatus, extractLocalUrl, isPreviewAddress } from '../preview.ts';
import type { ProgramOptions, ProviderProbeRunner } from '../execution/providerProbe.ts';
import type { ReadyCheck } from './recipe.ts';
import { LaunchError } from './workspace.ts';

/** The log kept per tab (spec: 64 KiB). */
const DEFAULT_LOG_BYTES = 64 * 1024;
const RELAY_INTERVAL_MS = 250;
/** One published batch never carries more than this many lines. */
const RELAY_BATCH_LINES = 200;
/** A line longer than this (a minified bundle, a progress bar without newlines) is cut into pieces. */
const MAX_LINE_CHARS = 64 * 1024;
const POLL_MS = 500;
/** With no readiness check, a service is taken as ready once it has stayed alive this long. */
const ALIVE_MS = 3000;
const STOP_GRACE_MS = 5000;
/**
 * After a service's process exits, how long its output pipes get to drain before the exit is
 * reported anyway (a child that inherited them keeps them open).
 */
const DRAIN_GRACE_MS = 500;
/** Lines kept so a `log` check also sees what was printed before it was asked for. */
const HISTORY_LINES = 1000;
/**
 * `runProcess` hands out lines only up to this many bytes of output, then stops: a step that
 * prints more than that loses the rest of its log.
 */
const STEP_MAX_BYTES = 16 * 1024 * 1024;

// ---------------------------------------------------------------------------------------------
// Log buffer and relay
// ---------------------------------------------------------------------------------------------

/** The last `limitBytes` (UTF-8) of a log: whole lines, the oldest dropped first. */
export class LogBuffer {
  private readonly limit: number;
  private readonly lines: Array<{ text: string; bytes: number }> = [];
  /** Index of the oldest line still held; lines before it were dropped. */
  private head = 0;
  /** Size of `text()`: the lines held plus a newline between each two. */
  private bytes = 0;

  constructor(limitBytes: number = DEFAULT_LOG_BYTES) {
    this.limit = Math.max(1, Math.floor(limitBytes));
  }

  push(line: string): void {
    const entry = { text: line, bytes: Buffer.byteLength(line) };
    if (this.lines.length > this.head) this.bytes += 1;
    this.lines.push(entry);
    this.bytes += entry.bytes;
    while (this.bytes > this.limit && this.lines.length - this.head > 1) {
      const dropped = this.lines[this.head]!;
      this.head += 1;
      this.bytes -= dropped.bytes + 1;
    }
    if (this.bytes > this.limit) {
      // One line alone is over the limit: its end is what is kept.
      entry.text = lastBytes(entry.text, this.limit);
      entry.bytes = Buffer.byteLength(entry.text);
      this.bytes = entry.bytes;
    }
    if (this.head > 1024 && this.head * 2 > this.lines.length) {
      this.lines.splice(0, this.head);
      this.head = 0;
    }
  }

  text(): string {
    const held: string[] = [];
    for (let i = this.head; i < this.lines.length; i++) held.push(this.lines[i]!.text);
    return held.join('\n');
  }
}

/** The last `limit` bytes of `text`, without starting in the middle of a character. */
function lastBytes(text: string, limit: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= limit) return text;
  let start = buffer.length - limit;
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start += 1;
  return buffer.subarray(start).toString('utf8');
}

/**
 * Collects lines and publishes them in batches, so a chatty service is one event every
 * `intervalMs` rather than one per line. The timer starts with the first push after an empty
 * buffer; `flush()` publishes now; after `close()` pushes are ignored.
 */
export class LogRelay {
  private readonly publish: (lines: string[]) => void;
  private readonly intervalMs: number;
  private pending: string[] = [];
  private timer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(publish: (lines: string[]) => void, intervalMs: number = RELAY_INTERVAL_MS) {
    this.publish = publish;
    this.intervalMs = intervalMs;
  }

  push(line: string): void {
    if (this.closed) return;
    this.pending.push(line);
    if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        try {
          this.drain();
        } catch {
          // A subscriber that throws must not take the server down from a timer.
        }
      }, this.intervalMs);
    }
  }

  flush(): void {
    this.clearTimer();
    this.drain();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimer();
    this.drain();
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private drain(): void {
    const lines = this.pending;
    this.pending = [];
    for (let i = 0; i < lines.length; i += RELAY_BATCH_LINES) this.publish(lines.slice(i, i + RELAY_BATCH_LINES));
  }
}

// ---------------------------------------------------------------------------------------------
// Lines
// ---------------------------------------------------------------------------------------------

/** Hands `line` on without its carriage return, in pieces of at most MAX_LINE_CHARS. */
function emitLine(line: string, emit: (line: string) => void): void {
  const clean = line.replace(/\r+$/, '');
  let from = 0;
  do {
    emit(clean.slice(from, from + MAX_LINE_CHARS));
    from += MAX_LINE_CHARS;
  } while (from < clean.length);
}

/** Splits a stream of text chunks into lines; a last line without a newline comes out at `end()`. */
class LineSplitter {
  private readonly emit: (line: string) => void;
  private pending = '';

  constructor(emit: (line: string) => void) {
    this.emit = emit;
  }

  write(text: string): void {
    const data = this.pending + text;
    let from = 0;
    for (let nl = data.indexOf('\n', from); nl !== -1; nl = data.indexOf('\n', from)) {
      emitLine(data.slice(from, nl), this.emit);
      from = nl + 1;
    }
    this.pending = data.slice(from);
    // A line that never ends is not held in memory; it goes out in pieces.
    while (this.pending.length > MAX_LINE_CHARS) {
      this.emit(this.pending.slice(0, MAX_LINE_CHARS));
      this.pending = this.pending.slice(MAX_LINE_CHARS);
    }
  }

  end(): void {
    const rest = this.pending;
    this.pending = '';
    if (rest) emitLine(rest, this.emit);
  }
}

// ---------------------------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------------------------

export interface StepResult {
  /** Exit code 0, and neither timed out nor cancelled. */
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
}

/**
 * Runs one setup step to its end. Its output goes to `onLine` line by line, stdout and stderr
 * each in the order they arrived. Aborting the signal, or the timeout, stops the whole group.
 */
export async function runStep(input: {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal: AbortSignal;
  onLine: (line: string) => void;
  programs?: Pick<ProviderProbeRunner, 'runProgram'>;
  access?: Pick<ProgramOptions, 'allowedLoopbackPorts' | 'readPaths' | 'writePaths' | 'applicationEnv' | 'desktopApps' | 'ownPermissions' | 'display'>;
}): Promise<StepResult> {
  const [binary, ...args] = input.argv;
  if (binary === undefined) throw new LaunchError(m.srv_launch_step_no_command(), 'task');
  if (input.signal.aborted) return { ok: false, exitCode: null, timedOut: false, cancelled: true, durationMs: 0 };
  const emit = (line: string) => emitLine(line, input.onLine);
  const result = await (input.programs ? input.programs.runProgram.bind(input.programs) : runProcess)(binary, args, {
    cwd: input.cwd,
    env: input.env,
    timeoutMs: input.timeoutMs,
    signal: input.signal,
    maxBytes: STEP_MAX_BYTES,
    onStdoutLine: emit,
    onStderrLine: emit,
    cleanupGroupOnExit: true,
    ...input.access,
  });
  // Without a process group the command never started (not found, not executable); the reason is all there is to log.
  if (result.pgid === undefined && result.stderr.trim()) emit(result.stderr.trim());
  return {
    ok: result.exitCode === 0 && !result.timedOut && !result.cancelled,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    cancelled: result.cancelled,
    durationMs: result.durationMs,
  };
}

// ---------------------------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------------------------

/** How a process ended, for a message: the signal that stopped it, or its exit code. */
export function exitHow(code: number | null, signal: string | null): string {
  return signal ?? m.srv_launch_exit_code({ code: String(code) });
}

/** True when something accepts a TCP connection on 127.0.0.1:`port`. */
function connects(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(3000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

export class ServiceProcess {
  readonly pid: number | null;
  readonly startedAt: string;
  private readonly d: { id: string; onLine: (line: string) => void; onExit: (code: number | null, signal: string | null) => void };
  private readonly child: ChildProcess;
  private readonly spawnedAt = Date.now();
  private readonly out: LineSplitter;
  private readonly err: LineSplitter;
  private readonly history: string[] = [];
  /** Called with every line while a `log` check waits. */
  private readonly lineHooks = new Set<(line: string) => void>();
  /** Wake-ups of waits that are napping between polls. */
  private readonly wakers = new Set<() => void>();
  private readonly drained: Promise<void>;
  private resolveDrained: () => void = () => {};
  private drainTimer: NodeJS.Timeout | null = null;
  private url: string | null = null;
  private exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private spawnError: Error | null = null;
  private reported = false;
  /** Its process group was empty when it exited; the pid may belong to someone else by now. */
  private gone = false;
  private readonly release?: () => Promise<void>;
  private stopping?: Promise<void>;
  private readonly expectedPort?: number | null;

  static async start(input: ConstructorParameters<typeof ServiceProcess>[0] & {
    programs?: Pick<ProviderProbeRunner, 'prepareProgram'>;
    access?: Pick<ProgramOptions, 'allowedLoopbackPorts' | 'readPaths' | 'writePaths' | 'applicationEnv' | 'desktopApps' | 'ownPermissions' | 'display'>;
  }): Promise<ServiceProcess> {
    if (!input.programs) return new ServiceProcess(input);
    const [binary, ...args] = input.argv;
    if (!binary) throw new LaunchError(m.srv_launch_service_no_command({ id: input.id }), 'task');
    const command = await input.programs.prepareProgram({ binary, args, cwd: input.cwd, env: input.env, ...input.access });
    try { return new ServiceProcess({ ...input, argv: [command.binary, ...command.args], cwd: command.cwd, env: command.env, release: command.release }); }
    catch (error) { await command.release(); throw error; }
  }

  constructor(input: {
    id: string;
    argv: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    onLine: (line: string) => void;
    onExit: (code: number | null, signal: string | null) => void;
    release?: () => Promise<void>;
    expectedPort?: number | null;
  }) {
    const [binary, ...args] = input.argv;
    if (binary === undefined) throw new LaunchError(m.srv_launch_service_no_command({ id: input.id }), 'task');
    this.d = { id: input.id, onLine: input.onLine, onExit: input.onExit };
    this.release = input.release;
    this.expectedPort = input.expectedPort;
    this.drained = new Promise((resolve) => {
      this.resolveDrained = resolve;
    });
    this.out = new LineSplitter((line) => this.take(line));
    this.err = new LineSplitter((line) => this.take(line));
    this.startedAt = new Date(this.spawnedAt).toISOString();
    this.child = spawn(binary, args, {
      cwd: input.cwd,
      // BROWSER=none: a dev server that opens a browser tab on start does not. No colour codes in the log.
      env: { ...input.env, BROWSER: 'none', NO_COLOR: '1', FORCE_COLOR: '0' },
      shell: false,
      detached: true, // its own process group, so the whole tree can be signalled
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.pid = this.child.pid ?? null;
    this.child.stdout?.setEncoding('utf8');
    this.child.stderr?.setEncoding('utf8');
    this.child.stdout?.on('data', (text: string) => this.out.write(text));
    this.child.stderr?.on('data', (text: string) => this.err.write(text));
    this.child.on('error', (error) => {
      this.spawnError = error;
      this.take(error.message);
      this.wake();
      this.report(null, null);
    });
    this.child.on('exit', (code, signal) => {
      this.exit = { code, signal };
      this.wake();
      // The pipes usually close with the process; if a child holds them open, do not wait for it.
      this.drainTimer = setTimeout(() => this.report(code, signal), DRAIN_GRACE_MS);
    });
    this.child.on('close', (code, signal) => this.report(code, signal));
  }

  /** The first local address the service printed (Vite, Next and most dev servers print one); null until then. */
  get printedUrl(): string | null {
    return this.url;
  }

  /**
   * Resolves once the service is ready, with the address that answered (or null when there is
   * none to give). Throws a LaunchError: `environment` when the service stopped, could not start,
   * did not answer in time or the start was cancelled; `task` when the check itself cannot run.
   *
   * Every check given has to pass; with none, the service has to stay alive for a few seconds.
   * `http` is probed at the configured address (`opts.url`), else at the one the service printed,
   * else at `http://localhost:<opts.port>`, and passes with an HTTP status below 500: a server error
   * is not a working app (spec section 8). When it never answers, the error says where it asked.
   * A service that stops fails the wait even if something else answers on its address: the port
   * may have been taken in between. When it fails because the service stopped, the output the
   * service printed is already logged and `onExit` has been called.
   */
  async waitReady(
    check: ReadyCheck | undefined,
    opts: { url: string | null; port: number | null; timeoutMs: number; signal: AbortSignal;
      /** The windows on screen of a process group, for a `window` check; absent where windows cannot be seen. */
      windows?: (pid: number) => Promise<unknown[]>;
      /** For a `device` check: true once the phone booted and runs the app (launch/androidDevice.ts); its errors fail the start. */
      device?: () => Promise<boolean> },
  ): Promise<string | null> {
    const id = this.d.id;
    const wantHttp = check?.http;
    const wantPort = check?.port === true;
    const wantLog = check?.log;
    const wantWindow = check?.window === true;
    const wantDevice = check?.device === true;
    const none = wantHttp === undefined && !wantPort && wantLog === undefined && !wantWindow && !wantDevice;
    if (wantWindow && (!opts.windows || this.pid === null)) throw new LaunchError(m.srv_launch_service_no_windows({ id }), 'task');
    if (wantDevice && !opts.device) throw new LaunchError(m.srv_launch_device_no_sdk(), 'environment');

    const pattern = wantLog === undefined ? null : this.logPattern(wantLog);
    const port = opts.port;
    if (wantPort && port === null) throw new LaunchError(m.srv_launch_service_no_port({ id }), 'task');

    const deadline = Date.now() + opts.timeoutMs;
    let httpUrl: string | null = null;
    /** Where the http check asked last, for the error when it never answers. */
    let asked: string | null = null;
    /** The server error it answered with last: an app that answers 500 is not ready (spec section 8). */
    let serverError: number | null = null;
    let portOpen = false;
    let windowSeen = false;
    let deviceReady = false;
    let logSeen = pattern !== null && this.history.some((line) => pattern.test(line));
    const hook = pattern
      ? (line: string) => {
          if (!pattern.test(line)) return;
          logSeen = true;
          this.wake();
        }
      : null;
    if (hook) this.lineHooks.add(hook);
    try {
      for (;;) {
        await this.assertRunning(opts.signal);
        let wait = POLL_MS;
        if (none) {
          const alive = Date.now() - this.spawnedAt;
          if (alive >= ALIVE_MS) return opts.url ?? this.url;
          wait = Math.min(POLL_MS, Math.max(10, ALIVE_MS - alive));
        } else {
          const base = opts.url ?? this.url ?? (port === null ? null : `http://localhost:${port}`);
          if (base !== null && this.expectedPort !== undefined && (this.expectedPort === null || !isPreviewAddress(base, this.expectedPort))) throw new LaunchError(m.srv_ssh_agent_preview_address(), 'environment');
          if (wantHttp !== undefined && httpUrl === null && base !== null) {
            const target = this.probeTarget(base, wantHttp);
            asked = target;
            const status = await answerStatus(target);
            serverError = status !== null && status >= 500 ? status : null;
            if (status !== null && status < 500) httpUrl = wantHttp === '/' ? base : target;
          }
          if (wantPort && !portOpen && port !== null) portOpen = await connects(port);
          if (wantWindow && !windowSeen) windowSeen = (await opts.windows!(this.pid!).catch(() => [])).length > 0;
          // A phone that cannot take the app (no package, a failed install) fails the start with that reason.
          if (wantDevice && !deviceReady) deviceReady = await opts.device!();
          // The probes took time, and what answered may not be this service.
          await this.assertRunning(opts.signal);
          if ((wantHttp === undefined || httpUrl !== null) && (!wantPort || portOpen) && (!wantWindow || windowSeen) && (!wantDevice || deviceReady) && (pattern === null || logSeen)) {
            return httpUrl ?? opts.url ?? this.url;
          }
        }
        const left = deadline - Date.now();
        if (left <= 0) {
          const seconds = Math.round(opts.timeoutMs / 1000);
          if (wantHttp !== undefined && httpUrl === null && asked !== null && serverError !== null) throw new LaunchError(m.srv_launch_service_server_error({ id, url: asked, status: String(serverError), seconds }), 'environment');
          if (wantHttp !== undefined && httpUrl === null && asked !== null) throw new LaunchError(m.srv_launch_service_no_answer({ id, url: asked, seconds }), 'environment');
          if (wantWindow && !windowSeen) throw new LaunchError(m.srv_launch_service_no_window({ id, seconds }), 'environment');
          throw new LaunchError(m.srv_launch_service_not_ready({ id, seconds }), 'environment');
        }
        await this.nap(Math.min(wait, left), opts.signal);
      }
    } finally {
      if (hook) this.lineHooks.delete(hook);
    }
  }

  /**
   * Ends the whole process group: SIGTERM, five seconds to leave, then SIGKILL. Safe to call twice
   * or after it exited; once it exited with nothing left in its group, the pid is not signalled
   * again (it may have been given to an unrelated process since).
   */
  async stop(): Promise<void> {
    this.stopping ??= (async () => {
      try { if (this.pid !== null && !this.gone) await stopGroup(this.pid, STOP_GRACE_MS); }
      finally { await this.release?.(); }
    })();
    await this.stopping;
  }

  /** SIGTERM to the whole group, now and synchronously (a shutdown handler cannot wait). Errors, such as the group being gone, are ignored. */
  kill(): void {
    if (this.pid === null || this.gone) return;
    try {
      process.kill(-this.pid, 'SIGTERM');
    } catch {
      // already gone
    }
  }

  /** One line of output, from either stream. */
  private take(line: string): void {
    this.history.push(line);
    if (this.history.length > HISTORY_LINES * 2) this.history.splice(0, HISTORY_LINES);
    const printed = extractLocalUrl(line);
    if (printed && (this.expectedPort === undefined || (this.expectedPort !== null && isPreviewAddress(printed, this.expectedPort)))) this.url ??= printed;
    this.d.onLine(line);
    for (const hook of this.lineHooks) hook(line);
  }

  /** The process is done and its output read: flush what was left, tell the owner once. */
  private report(code: number | null, signal: string | null): void {
    if (this.reported) return;
    this.reported = true;
    this.gone = this.pid === null || !groupAlive(this.pid);
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.out.end();
    this.err.end();
    this.resolveDrained();
    this.d.onExit(code, signal);
    if (this.release) void this.stop().catch(() => undefined);
  }

  /** Throws if the start was cancelled or the process could not start or has stopped. */
  private async assertRunning(signal: AbortSignal): Promise<void> {
    const id = this.d.id;
    if (signal.aborted) throw new LaunchError(m.srv_launch_service_cancelled({ id }), 'environment');
    if (this.spawnError) {
      await this.drained;
      throw new LaunchError(m.srv_launch_service_not_started({ id, reason: this.spawnError.message }), 'environment');
    }
    if (this.exit) {
      // Its last words are part of why it stopped: let them reach the log first.
      await this.drained;
      throw new LaunchError(m.srv_launch_service_stopped_early({ id, how: exitHow(this.exit.code, this.exit.signal) }), 'environment', true);
    }
  }

  private logPattern(source: string): RegExp {
    try {
      return new RegExp(source);
    } catch {
      throw new LaunchError(m.srv_launch_service_bad_log_pattern({ id: this.d.id }), 'task');
    }
  }

  /** The address `path` stands for at `base`; a path that leads away from the service is the recipe's mistake. */
  private probeTarget(base: string, path: string): string {
    const id = this.d.id;
    let target: URL;
    try {
      target = new URL(path, base);
      if (target.origin !== new URL(base).origin) throw new LaunchError(m.srv_launch_service_check_outside({ id, path: JSON.stringify(path) }), 'task');
    } catch (error) {
      if (error instanceof LaunchError) throw error;
      throw new LaunchError(m.srv_launch_service_check_unusable({ id, path: JSON.stringify(path) }), 'task');
    }
    return target.href;
  }

  private nap(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', wake);
        this.wakers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      signal.addEventListener('abort', wake, { once: true });
      this.wakers.add(wake);
    });
  }

  private wake(): void {
    for (const wake of [...this.wakers]) wake();
  }
}

/** Host provider diagnostics can start configured MCP children; they use the agent boundary too. */
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readdir, readlink, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join, relative, resolve } from 'node:path';
import { m } from '@orqestria/i18n';
import { blockedList } from '../blockReasons.ts';
import {
  adapters, isolateAgentCommand, isolatedAgentEnvironment, prepareProviderAuthentication, probeAgentIsolation, runProcess,
  type ProviderAuthentication, type ProviderId, type RunOptions, type RunResult, hostFaultCode } from '@orqestria/providers';
import { hostFaultMessage } from './hostFaultMessage.ts';
import { runtimeCodePaths } from '../layout.ts';
import type { PrepareStdio } from '../mcpTools.ts';
import { DomainError } from '../errors.ts';
import { runtimeReadBoundary, type DenyReadFiles } from './backend.ts';
import { isolationMissing, managedSshAgentGate } from './sshIsolation.ts';

export interface ProviderProbeContext extends DenyReadFiles {
  home: string;
  protectedWritePaths?: string[];
  runtimePort?: number | (() => number | undefined);
  /** Owner CLI config home, including fixture homes supplied by tests. */
  originalHome?: string;
  /** Original host environment, supplied only by the runtime (tests use a fixture home). */
  env?: NodeJS.ProcessEnv;
}
export interface ProviderProbeDeps {
  run?: typeof runProcess;
  isolate?: typeof isolateAgentCommand;
  probeIsolation?: typeof probeAgentIsolation;
  authenticate?: typeof prepareProviderAuthentication;
  platform?: NodeJS.Platform;
  /** Counts a CLI call as use of that CLI (ProviderMonitor.use): it waits while the CLI is held for its update. */
  use?: (provider: ProviderId, signal?: AbortSignal) => Promise<() => void>;
}
export interface ProgramOptions extends RunOptions {
  /** Exact host-selected development server ports; never the owner's runtime API port. */
  allowedLoopbackPorts?: number[];
  readPaths?: string[];
  writePaths?: string[];
  /** Only a host-created development database/copy recipe may supply these; never process.env. */
  applicationEnv?: Partial<Record<'DB_CONNECTION' | 'DB_DATABASE' | 'DB_HOST' | 'DB_PORT' | 'DB_USERNAME' | 'DB_PASSWORD' | 'REDIS_HOST' | 'REDIS_PORT' | 'REDIS_PASSWORD' | 'REDIS_URL', string>>;
  /** The project keys the person stored (projectKeys.ts), for the project's tests and dev server. */
  projectKeys?: Record<string, string>;
  /** Host-selected development-environment bin folder, resolved for PATH and read-only sandbox access. */
  pathPrefix?: string;
  /** The project's tests: they may connect to servers they start (isolation.ts `reachesOwnServers`). */
  reachesOwnServers?: boolean;
  /** The project lets its code open desktop apps (board setting `desktopApps`, isolation.ts). */
  desktopApps?: boolean;
  /** With desktopApps: the program runs as its own owner for macOS privacy (isolation.ts `ownPermissions`). */
  ownPermissions?: boolean;
  /** With desktopApps on Linux: the X display its windows go to (isolation.ts `display`). */
  display?: string;
}
export type ProgramInput = Omit<ProgramOptions, 'timeoutMs'> & { binary: string; args: string[] };
export interface PreparedProgram {
  binary: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv;
  release(): Promise<void>;
  /** What the isolation refused the run, "kind path" (isolation.ts); read before release. */
  blocked?: () => Promise<string[]>;
}
/** A program run, with what the isolation refused it when it failed. */
export type ProgramResult = RunResult & { blocked?: string[] };


const refused = (stderr: string): RunResult => ({ exitCode: 1, signal: null, stdout: '', stderr,
  timedOut: false, cancelled: false, durationMs: 0, truncated: false });
const cancelledProbe = (): RunResult => ({ ...refused(''), exitCode: null, cancelled: true });
class ProgramNotFoundError extends DomainError {
  constructor(binary: string) { super('not_found', m.srv_mcp_install_binary_missing({ binary })); }
}
const mask = (text: string, secrets: readonly string[]) => [...secrets].filter(Boolean).sort((a, b) => b.length - a.length)
  .reduce((value, secret) => value.replaceAll(secret, '••••'), text);
const inside = (path: string, parent: string): boolean => {
  const tail = relative(parent, path);
  return tail === '' || (tail !== '..' && !tail.startsWith('../') && !isAbsolute(tail));
};

/** The runtime injects this runner into probes, listings, quota checks, and MCP installation. */
export class ProviderProbeRunner {
  private readonly context: ProviderProbeContext;
  private readonly d: ProviderProbeDeps;
  constructor(context: ProviderProbeContext, deps: ProviderProbeDeps = {}) { this.context = context; this.d = deps; }

  forProvider(provider: ProviderId): typeof runProcess {
    return (binary, args, options) => this.run(provider, binary, args, options);
  }

  /** Image jobs use one exact job folder and the native image output folder, with model auth. */
  forImageGeneration(codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')): typeof runProcess {
    return (binary, args, options) => this.run('codex', binary, args, options, {
      preserveCwd: true, writePaths: [join(codexHome, 'generated_images')],
    });
  }

  /** Project code and package lifecycle hooks receive no provider or inherited owner credentials. */
  prepareProgram = async (input: ProgramInput): Promise<PreparedProgram> => {
    const lease = managedSshAgentGate(this.context.home).acquireRun();
    let cleanup: (() => Promise<void>) | undefined; let released = false;
    const release = async () => {
      if (released) return; released = true;
      try { await cleanup?.(); } finally { lease.release(); }
    };
    try {
      const status = await (this.d.probeIsolation ?? probeAgentIsolation)();
      // No sandbox, nothing runs: native Windows has none, its agents run in WSL.
      if (!status.supported) throw new DomainError('forbidden', isolationMissing(status.reason));
      const source: NodeJS.ProcessEnv = { ...(this.context.env ?? process.env), ...(this.context.originalHome ? { HOME: this.context.originalHome } : {}) };
      // Callers often pass process.env with one generated test variable. Unchanged host secrets
      // must not become explicit grants simply because that whole object was supplied.
      const additions = Object.fromEntries(Object.entries(input.env ?? {}).filter((entry): entry is [string, string] =>
        entry[0] !== 'HOME' && entry[1] !== undefined && entry[1] !== source[entry[0]]));
      const env: NodeJS.ProcessEnv = { ...source, ...input.env, HOME: source.HOME };
      // The owner link selects a tool generation. Resolve it before entering the sandbox: reading
      // the canonical bin alone cannot traverse an otherwise private owner alias on child exec.
      const requestedPrefix = input.pathPrefix ? resolve(input.cwd, input.pathPrefix) : undefined;
      const pathPrefix = requestedPrefix ? await realpath(requestedPrefix).catch(() => requestedPrefix) : undefined;
      if (pathPrefix) env.PATH = [pathPrefix, env.PATH].filter(Boolean).join(delimiter);
      // A selected tool can itself link through a managed build out-link. Grant those exact
      // host-selected targets as well, not the other environments or the whole build store.
      const toolReads = pathPrefix ? await readdir(pathPrefix, { withFileTypes: true }).then(entries => Promise.all(entries
        .filter(entry => entry.isSymbolicLink()).map(async entry => resolve(pathPrefix, await readlink(join(pathPrefix, entry.name))))))
        .catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []; throw error; }) : [];
      const runtimePort = typeof this.context.runtimePort === 'function' ? this.context.runtimePort() : this.context.runtimePort;
      const ports = [...new Set(input.allowedLoopbackPorts ?? [])];
      if (ports.some((port) => !Number.isInteger(port) || port < 1024 || port > 65535 || port === runtimePort)) {
        throw new DomainError('forbidden', m.srv_ssh_isolation_required());
      }
      const cwd = await realpath(input.cwd).catch(() => resolve(input.cwd));
      const boundary = await runtimeReadBoundary(this.context.home, this.context);
      const command = status.supported ? await (this.d.isolate ?? isolateAgentCommand)({
        binary: input.binary, args: input.args, cwd, runtimeHome: this.context.home, ...boundary,
        env, additions, ...(input.projectKeys ? { projectKeys: input.projectKeys } : {}), authorityHome: source.HOME ?? homedir(),
        readPaths: pathPrefix ? [...(input.readPaths ?? []), pathPrefix, ...toolReads] : input.readPaths, writePaths: input.writePaths,
        protectedWritePaths: this.context.protectedWritePaths ?? runtimeCodePaths(), allowedLoopbackPorts: ports,
        // A program run is the project's own code (its tests, its launch).
        runsProjectCode: true, ...(input.reachesOwnServers ? { reachesOwnServers: true } : {}), ...(input.desktopApps ? { desktopApps: true, ...(input.ownPermissions ? { ownPermissions: true } : {}), ...(input.display ? { display: input.display } : {}) } : {}),
      }) : null;
      if (status.supported && !command?.ok) throw new DomainError('forbidden', m.srv_ssh_isolation_required());
      if (command?.ok) cleanup = command.cleanup;
      const applicationEnv = Object.entries(input.applicationEnv ?? {});
      // The explicit channel carries only the database the host chose and the environment's own managed services.
      if (applicationEnv.some(([key, value]) => !/^(DB_(CONNECTION|DATABASE|HOST|PORT|USERNAME|PASSWORD)|REDIS_(HOST|PORT|PASSWORD|URL))$/.test(key) || typeof value !== 'string')) { // keyword-ok: environment variable names, machine text
        throw new DomainError('forbidden', m.srv_ssh_isolation_required());
      }
      const childEnv = command?.ok ? command.env : { ...isolatedAgentEnvironment(env, additions, undefined, input.projectKeys), ...(input.desktopApps && input.display ? { DISPLAY: input.display } : {}) };
      // sandbox-exec itself starts even when its child does not exist. Check only after the
      // boundary is valid so an isolation refusal cannot be disguised as a missing program.
      if (!await executableExists(input.binary, cwd, childEnv.PATH ?? '')) throw new ProgramNotFoundError(input.binary);
      return { binary: command?.ok ? command.binary : input.binary, args: command?.ok ? command.args : input.args, cwd,
        env: { ...childEnv, ...Object.fromEntries(applicationEnv) }, release, ...(command?.ok && command.blocked ? { blocked: command.blocked } : {}) };
    } catch (error) { await release(); throw error; }
  };

  runProgram = async (binary: string, args: string[], options: ProgramOptions): Promise<ProgramResult> => {
    let program: PreparedProgram | undefined;
    try {
      program = await this.prepareProgram({ ...options, binary, args });
      const result = await (this.d.run ?? runProcess)(program.binary, program.args, { ...options, cwd: program.cwd,
        env: program.env, cleanupGroupOnExit: true });
      // A failed run of the project's code (its tests) names what the protection refused it: the
      // failure can be the machine's, not the code's, and whoever reads the output should see that.
      const blocked = result.exitCode !== 0 && !result.cancelled ? await program.blocked?.().catch(() => []) ?? [] : [];
      if (!blocked.length) return result;
      return { ...result, blocked, stderr: [result.stderr.trimEnd(), m.srv_ssh_isolation_blocked({ list: blockedList(blocked) })].filter(Boolean).join('\n') };
    } catch (error) {
      if (error instanceof ProgramNotFoundError) return { ...refused(error.message), exitCode: null };
      const fault = hostFaultCode(error);
      return refused(fault ? hostFaultMessage(fault) : m.srv_ssh_isolation_required());
    }
    finally { await program?.release().catch(() => undefined); }
  };

  /** An external MCP listing receives only its explicit environment, never inherited authority. */
  prepareMcpStdio: PrepareStdio = async (source) => {
    const lease = managedSshAgentGate(this.context.home).acquireRun();
    let work: string | undefined; let released = false; let commandCleanup: (() => Promise<void>) | undefined;
    const release = async () => {
      if (released) return; released = true;
      try { await commandCleanup?.(); if (work) await rm(work, { recursive: true, force: true }); }
      finally { lease.release(); }
    };
    try {
      const status = await (this.d.probeIsolation ?? probeAgentIsolation)();
      // No sandbox, nothing runs: native Windows has none, its agents run in WSL.
      if (!status.supported) throw new DomainError('forbidden', isolationMissing(status.reason));
      const env = { ...(this.context.env ?? process.env), ...(this.context.originalHome ? { HOME: this.context.originalHome } : {}) };
      const [root, requested] = await Promise.all([realpath(this.context.home).catch(() => resolve(this.context.home)),
        realpath(source.cwd ?? this.context.home).catch(() => resolve(source.cwd ?? this.context.home))]);
      let cwd = requested;
      if (inside(requested, root)) {
        const base = join(root, 'provider-probes'); await mkdir(base, { recursive: true, mode: 0o700 });
        work = await mkdtemp(join(base, 'mcp-')); cwd = work;
      }
      const boundary = await runtimeReadBoundary(this.context.home, this.context);
      const port = typeof this.context.runtimePort === 'function' ? this.context.runtimePort() : this.context.runtimePort;
      const command = status.supported ? await (this.d.isolate ?? isolateAgentCommand)({
        binary: source.command, args: source.args, cwd, runtimeHome: this.context.home, ...boundary,
        env, additions: source.env, authorityHome: env.HOME ?? homedir(), protectedWritePaths: this.context.protectedWritePaths ?? runtimeCodePaths(),
        allowedLoopbackPorts: port ? [port] : [],
      }) : null;
      if (status.supported && !command?.ok) throw new DomainError('forbidden', m.srv_ssh_isolation_required());
      if (command?.ok) commandCleanup = command.cleanup;
      const childEnv = command?.ok ? command.env : isolatedAgentEnvironment(env, source.env);
      return { source: { kind: 'stdio', command: command?.ok ? command.binary : source.command,
        args: command?.ok ? command.args : source.args, cwd,
        env: Object.fromEntries(Object.entries(childEnv).filter((entry): entry is [string, string] => entry[1] !== undefined)) }, release };
    } catch (error) { await release(); throw error; }
  };

  /** McpInstallService's existing runner signature. No caller can request a weaker sandbox. */
  cli = (binary: string, args: string[], cwd: string, timeoutMs: number): Promise<RunResult> => {
    const name = basename(binary).replace(/\.exe$/i, '');
    const provider = name === 'agy' ? 'antigravity' : name === 'claude' ? 'claude-code' : name === 'codex' ? 'codex' : null;
    return provider ? this.run(provider, binary, args, { cwd, timeoutMs }) : Promise.resolve(refused(m.srv_ssh_isolation_required()));
  };

  async run(provider: ProviderId, binary: string, args: string[], options: RunOptions, scope: { preserveCwd?: boolean; readPaths?: string[]; writePaths?: string[] } = {}): Promise<RunResult> {
    if (options.signal?.aborted) return cancelledProbe();
    // The CLI's version and sign-in checks never wait for its update: the health check reads them
    // throughout, and the updater checks its own work with them. Every other call waits.
    const authArgs = adapters[provider].authArgs();
    const check = (args.length === 1 && args[0] === '--version')
      || (!!authArgs && args.length === authArgs.length && args.every((arg, index) => arg === authArgs[index]));
    let using: (() => void) | undefined;
    if (!check && this.d.use) {
      try { using = await this.d.use(provider, options.signal); } catch (error) {
        // The runtime's own refusal (turned off) is written for the person; an aborted wait is a cancel.
        return error instanceof DomainError && !options.signal?.aborted ? refused(error.message) : cancelledProbe();
      }
    }
    try { return await this.runNow(provider, binary, args, options, scope); } finally { using?.(); }
  }

  private async runNow(provider: ProviderId, binary: string, args: string[], options: RunOptions, scope: { preserveCwd?: boolean; readPaths?: string[]; writePaths?: string[] }): Promise<RunResult> {
    if (options.signal?.aborted) return cancelledProbe();
    const execute = this.d.run ?? runProcess;
    const lease = managedSshAgentGate(this.context.home).acquireRun();
    let auth: Extract<ProviderAuthentication, { ok: true }> | undefined;
    let work: string | undefined;
    let commandCleanup: (() => Promise<void>) | undefined;
    try {
      const status = await (this.d.probeIsolation ?? probeAgentIsolation)();
      if (options.signal?.aborted) return cancelledProbe();
      if (!status.supported) return refused(isolationMissing(status.reason));
      const platform = this.d.platform ?? process.platform;
      const source = { ...(this.context.env ?? process.env), ...(this.context.originalHome ? { HOME: this.context.originalHome } : {}) };
      // Config commands never need model credentials, and must read/write the owner's real config.
      // Antigravity model/usage probes receive only a disposable native login, without global MCP.
      const configCommand = args[0] === 'mcp' && ['list', 'add', 'remove'].includes(args[1] ?? '');
      const setup = configCommand && (args[1] === 'add' || args[1] === 'remove');
      const credentialFree = configCommand || (args.length === 1 && args[0] === '--version');
      // Native status reports the selected login; it does not start a model run. Only this
      // exact command may inspect a login whose access token needs the owner's CLI to renew.
      const authStatus = provider === 'claude-code' && /^claude(?:\.exe)?$/i.test(basename(binary))
        && args.length === 3 && args[0] === 'auth' && args[1] === 'status' && args[2] === '--json';
      const temporaryRoot = join(this.context.home, 'provider-auth');
      if (!credentialFree) await mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
      const prepared = credentialFree ? { ok: true as const, env: {}, secrets: [] }
        : await (this.d.authenticate ?? prepareProviderAuthentication)({ provider, source, isolated: status.supported,
          runTimeoutMs: options.timeoutMs, platform, temporaryRoot, ...(options.signal ? { signal: options.signal } : {}),
          ...(authStatus ? { purpose: 'auth_status' as const } : {}) });
      if (!prepared.ok) return options.signal?.aborted ? cancelledProbe()
        : prepared.reason === 'host_fault' ? refused(hostFaultMessage(prepared.code))
        : { ...refused(m.srv_ssh_provider_auth_required({ provider: adapters[provider].binary })), ...(prepared.reason === 'login_missing' ? { loginMissing: true } : {}) };
      auth = prepared;
      if (options.signal?.aborted) return cancelledProbe();
      const env = { ...source, ...auth.env };
      const [root, requested] = await Promise.all([
        realpath(this.context.home).catch(() => resolve(this.context.home)), realpath(options.cwd).catch(() => resolve(options.cwd)),
      ]);
      let cwd = requested;
      // A host probe's usual cwd is the runtime data folder: never expose that entire folder.
      if (inside(requested, root) && !scope.preserveCwd) {
        const base = join(root, 'provider-probes'); await mkdir(base, { recursive: true, mode: 0o700 });
        work = await mkdtemp(join(base, `${provider}-`)); cwd = work;
      }
      const invocation = await trustedMcpFiles(args, requested);
      const boundary = await runtimeReadBoundary(this.context.home, this.context);
      const port = typeof this.context.runtimePort === 'function' ? this.context.runtimePort() : this.context.runtimePort;
      const command = status.supported ? await (this.d.isolate ?? isolateAgentCommand)({
        binary, args: invocation.args, cwd, runtimeHome: this.context.home, ...boundary,
        env, provider, authorityHome: auth.originalHome ?? source.HOME ?? homedir(), readPaths: [...(auth.readPaths ?? []), ...invocation.paths, ...(scope.readPaths ?? [])],
        writePaths: [...(auth.readPaths ?? []), ...(scope.writePaths ?? [])],
        protectedWritePaths: this.context.protectedWritePaths ?? runtimeCodePaths(),
        ...(setup ? { trustedProviderSetup: true } : {}), allowedLoopbackPorts: port ? [port] : [],
      }) : null;
      if (command?.ok) commandCleanup = command.cleanup;
      if (options.signal?.aborted) return cancelledProbe();
      if (status.supported && !command?.ok) return refused(m.srv_ssh_isolation_required());
      const result = await execute(command?.ok ? command.binary : binary, command?.ok ? command.args : invocation.args, {
        ...options, cwd, env: command?.ok ? command.env : isolatedAgentEnvironment(env, {}, provider), cleanupGroupOnExit: true,
        ...(options.onStdoutLine ? { onStdoutLine: (line: string) => options.onStdoutLine?.(mask(line, auth!.secrets)) } : {}),
        ...(options.onStderrLine ? { onStderrLine: (line: string) => options.onStderrLine?.(mask(line, auth!.secrets)) } : {}),
      });
      // A failed check names what the protection refused: the log line then carries the cause.
      const blocked = result.exitCode !== 0 && command?.ok ? await command.blocked?.().catch(() => []) ?? [] : [];
      const note = blocked.length ? m.srv_ssh_isolation_blocked({ list: blockedList(blocked) }) : '';
      const stderr = note ? [result.stderr.trimEnd(), note].filter(Boolean).join('\n') : result.stderr;
      return { ...result, stdout: mask(result.stdout, auth.secrets), stderr: mask(stderr, auth.secrets), ...(auth.loginEndsAt ? { loginEndsAt: auth.loginEndsAt } : {}) };
    } catch (error) {
      if (options.signal?.aborted) return cancelledProbe();
      // The runtime's own refusals (automation off) are written for the person and carry no argv or login.
      if (error instanceof DomainError) return refused(error.message);
      const fault = hostFaultCode(error);
      if (fault) return refused(hostFaultMessage(fault));
      // Other errors may contain argv or native login contents: none are surfaced verbatim.
      return refused(m.srv_ssh_isolation_required());
    } finally {
      await commandCleanup?.().catch(() => undefined);
      await auth?.cleanup?.().catch(() => undefined);
      if (work) await rm(work, { recursive: true, force: true }).catch(() => undefined);
      lease.release();
    }
  }
}

async function executableExists(binary: string, cwd: string, path: string): Promise<boolean> {
  const candidates = isAbsolute(binary) || binary.includes('/') || binary.includes('\\') ? [resolve(cwd, binary)]
    : path.split(delimiter).map((folder) => resolve(cwd, folder, binary));
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); if ((await stat(candidate)).isFile()) return true; } catch { /* Not executable here. */ }
  }
  return false;
}

/** Only exact host-created MCP files are exposed, never a directory or a child program's argv. */
async function trustedMcpFiles(given: string[], cwd: string): Promise<{ args: string[]; paths: string[] }> {
  const args = [...given]; const paths: string[] = [];
  for (let index = 0; index < args.length && args[index] !== '--'; index++) {
    const flag = args[index]!;
    if (flag !== '--mcp-config' && !flag.startsWith('--mcp-config=')) continue;
    const separate = flag === '--mcp-config';
    const value = separate ? args[index + 1] : flag.slice('--mcp-config='.length);
    if (!value) throw new Error('invalid_mcp_config');
    const path = resolve(cwd, value); const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('invalid_mcp_config');
    paths.push(path);
    if (separate) args[++index] = path; else args[index] = `--mcp-config=${path}`;
  }
  return { args, paths };
}

/**
 * Shared desktop RuntimeHost boundary (Sections 3 & 5 of Windows Electron + WSL2 design).
 *
 * - Keeps desktop target (`darwin`, `win32` or `linux`, `x64` vs `arm64`) and runtime platform
 *   (`darwin`, or `linux` natively or inside WSL2) distinct without spoofing `process.platform`.
 * - Mac and Linux branch (`LocalRuntimeHost`): the runtime runs natively beside the shell, with the
 *   existing `RuntimeProcess`, `readLoginEnv`/`runtimeEnv`, and `dataFolder`.
 * - Windows branch (`WindowsRuntimeHost`) verifies Windows/WSL2 prerequisites, ensures the owned
 *   `Orqestria` WSL2 distribution (`ensureOrqestriaDistro`), launches the Linux runtime via
 *   `WslRuntimeHost`, keeps the Linux owner token only in memory, and stops only the owned Linux
 *   runtime process on quit.
 */
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataFolder } from './dataFolder.ts';
import { readLoginEnv, runtimeEnv } from './loginEnv.ts';
import { RuntimeProcess } from './runtimeProcess.ts';
import {
  checkWindowsPrerequisites,
  DISTRO_RUNTIME_DIR,
  ensureDistroRuntime,
  ensureOrqestriaDistro,
  type WindowsArch,
  type WindowsPrerequisiteResult,
} from './wslDistro.ts';
import { WslRuntimeHost, openWslExternalUrl, openWslProjectInExplorer, openWslProviderSignIn, type WslExecCommand } from './wslRuntime.ts';
export { openWslExternalUrl, openWslProjectInExplorer, openWslProviderSignIn };

export interface DesktopTarget {
  desktopPlatform: 'darwin' | 'win32' | 'linux';
  desktopArch: 'x64' | 'arm64';
  runtimePlatform: 'darwin' | 'linux';
}

export function createDesktopTarget(
  platform: 'darwin' | 'win32' | 'linux',
  arch: 'x64' | 'arm64',
): DesktopTarget {
  return {
    desktopPlatform: platform,
    desktopArch: arch,
    runtimePlatform: platform === 'darwin' ? 'darwin' : 'linux',
  };
}

export interface RuntimeHost extends EventEmitter {
  readonly target: DesktopTarget;
  readonly dataDir: string;
  readonly shellStateDir: string;
  prepare(): Promise<void>;
  refreshToken(): Promise<string | null>;
  cachedToken(): string | null;
  hasOwnedRuntime(): boolean;
  start(port: number, healthTimeoutMs?: number): Promise<void>;
  stop(): Promise<void>;
  output(): string;
}

export interface LocalRuntimeHostOptions {
  /** Where the shell runs; the runtime runs natively beside it. */
  platform: 'darwin' | 'linux';
  arch: 'x64' | 'arm64';
  homeDir: string;
  processEnv: NodeJS.ProcessEnv;
  nodeBinary?: string;
  entryPath?: string;
  readLogin?: () => Promise<Record<string, string> | null>;
}

export class LocalRuntimeHost extends EventEmitter implements RuntimeHost {
  readonly target: DesktopTarget;
  private readonly opts: LocalRuntimeHostOptions;
  private resolvedDataDir: string;
  private resolvedEnv: Record<string, string> = {};
  private child: RuntimeProcess | null = null;
  private tokenCache: string | null = null;

  constructor(opts: LocalRuntimeHostOptions) {
    super();
    this.opts = opts;
    this.target = createDesktopTarget(opts.platform, opts.arch);
    this.resolvedDataDir = dataFolder(this.opts.processEnv, this.opts.homeDir);
  }

  get dataDir(): string {
    return this.resolvedDataDir;
  }

  get shellStateDir(): string {
    return this.resolvedDataDir;
  }

  setLoginEnv(login: Record<string, string> | null): void {
    this.resolvedDataDir = dataFolder(this.opts.processEnv, this.opts.homeDir);
    this.resolvedEnv = runtimeEnv(login, this.opts.processEnv);
  }

  async prepare(): Promise<void> {
    const login = await (this.opts.readLogin ? this.opts.readLogin() : readLoginEnv());
    this.setLoginEnv(login);
  }

  cachedToken(): string | null {
    try {
      const value = readFileSync(join(this.resolvedDataDir, 'token'), 'utf8').trim();
      this.tokenCache = value || null;
      return this.tokenCache;
    } catch {
      return null;
    }
  }

  async refreshToken(): Promise<string | null> {
    return this.cachedToken();
  }

  hasOwnedRuntime(): boolean {
    return this.child?.pid !== undefined;
  }

  output(): string {
    return this.child?.output() ?? '';
  }

  start(port: number, healthTimeoutMs = 30_000): Promise<void> {
    const proc = new RuntimeProcess({
      node: this.opts.nodeBinary ?? join(process.resourcesPath, 'node', 'node'),
      entry: this.opts.entryPath ?? join(process.resourcesPath, 'runtime', 'orqestria.mjs'),
      port,
      env: this.resolvedEnv,
      shell: this.opts.platform === 'linux' ? 'linux' : 'mac',
      healthTimeoutMs,
    });
    this.child = proc;
    proc.on('output', (line: string) => this.emit('output', line));
    proc.on('notice', (notice: unknown) => this.emit('notice', notice));
    proc.on('exit', (code: number | null, signal: NodeJS.Signals | null) => this.emit('exit', code, signal));
    return proc.start();
  }

  async stop(): Promise<void> {
    const proc = this.child;
    if (!proc) return;
    await proc.stop();
    if (this.child === proc) this.child = null;
  }
}

export interface WindowsRuntimeHostOptions {
  arch: WindowsArch;
  localAppData: string;
  rootfsTarPath: string;
  expectedRootfsSha256: string;
  runtimeVersion: string;
  /** The installer's runtime folder on Windows (`resources\runtime`); prepare() copies it into the distribution. */
  runtimeDir: string;
  distroName?: string;
  linuxUser?: string;
  linuxNodePath?: string;
  linuxEntryPath?: string;
  linuxDataDir?: string;
  wslBinary?: string;
  execCommand?: WslExecCommand;
  prerequisiteOverrides?: {
    processArch?: string;
    env?: NodeJS.ProcessEnv;
    osRelease?: string;
    freeDiskBytes?: number;
  };
  spawnArgsOverrideForPort?: (port: number) => string[];
  /** More variables for the runtime in WSL (the host channel token, the Windows browser profile). */
  extraEnv?: Readonly<Record<string, string>>;
}

export class WindowsPrerequisiteError extends Error {
  readonly result: WindowsPrerequisiteResult;

  constructor(result: WindowsPrerequisiteResult) {
    super(`Windows prerequisites not met: ${result.issues.join(', ')}\n${result.diagnostics}`); // i18n-ignore
    this.name = 'WindowsPrerequisiteError'; // i18n-ignore
    this.result = result;
  }
}

export class WindowsRuntimeHost extends EventEmitter implements RuntimeHost {
  readonly target: DesktopTarget;
  readonly dataDir: string;
  readonly shellStateDir: string;
  private readonly opts: WindowsRuntimeHostOptions;
  private readonly distroName: string;
  private readonly linuxUser: string;
  private readonly linuxNodePath: string;
  private readonly linuxEntryPath: string;
  private currentHost: WslRuntimeHost | null = null;
  private tokenInMemory: string | null = null;

  constructor(opts: WindowsRuntimeHostOptions) {
    super();
    this.opts = opts;
    this.target = createDesktopTarget('win32', opts.arch);
    this.distroName = opts.distroName ?? 'Orqestria';
    this.linuxUser = opts.linuxUser ?? 'orqestria';
    this.linuxNodePath = opts.linuxNodePath ?? '/usr/bin/node';
    this.linuxEntryPath = opts.linuxEntryPath ?? `${DISTRO_RUNTIME_DIR}/orqestria.mjs`;
    this.dataDir = opts.linuxDataDir ?? `/home/${this.linuxUser}/.orqestria`;
    this.shellStateDir = join(opts.localAppData, 'Orqestria');
  }

  async prepare(): Promise<void> {
    mkdirSync(this.shellStateDir, { recursive: true, mode: 0o700 });
    const prereq = await checkWindowsPrerequisites({
      expectedArch: this.opts.arch,
      localAppData: this.shellStateDir,
      ...(this.opts.wslBinary ? { wslBinary: this.opts.wslBinary } : {}),
      ...(this.opts.execCommand ? { execCommand: this.opts.execCommand } : {}),
      ...this.opts.prerequisiteOverrides,
    });
    if (!prereq.ok) {
      throw new WindowsPrerequisiteError(prereq);
    }
    await ensureOrqestriaDistro({
      localAppData: this.shellStateDir,
      arch: this.opts.arch,
      rootfsTarPath: this.opts.rootfsTarPath,
      expectedRootfsSha256: this.opts.expectedRootfsSha256,
      runtimeVersion: this.opts.runtimeVersion,
      distroName: this.distroName,
      linuxUser: this.linuxUser,
      ...(this.opts.wslBinary ? { wslBinary: this.opts.wslBinary } : {}),
      ...(this.opts.execCommand ? { execCommand: this.opts.execCommand } : {}),
    });
    await ensureDistroRuntime({
      runtimeDirWindowsPath: this.opts.runtimeDir,
      runtimeVersion: this.opts.runtimeVersion,
      distroName: this.distroName,
      ...(this.opts.wslBinary ? { wslBinary: this.opts.wslBinary } : {}),
      ...(this.opts.execCommand ? { execCommand: this.opts.execCommand } : {}),
    });
  }

  cachedToken(): string | null {
    return this.tokenInMemory;
  }

  async refreshToken(): Promise<string | null> {
    const reader = this.currentHost ?? this.buildWslHost(4317);
    try {
      this.tokenInMemory = await reader.readToken();
      return this.tokenInMemory;
    } catch {
      return this.tokenInMemory;
    }
  }

  hasOwnedRuntime(): boolean {
    return this.currentHost?.pid !== undefined;
  }

  output(): string {
    return this.currentHost?.output() ?? '';
  }

  toWindowsPath(linuxPath: string): Promise<string> {
    const reader = this.currentHost ?? this.buildWslHost(4317);
    return reader.toWindowsPath(linuxPath);
  }

  private buildWslHost(port: number, healthTimeoutMs = 30_000): WslRuntimeHost {
    return new WslRuntimeHost({
      distroName: this.distroName,
      linuxUser: this.linuxUser,
      linuxNodePath: this.linuxNodePath,
      linuxEntryPath: this.linuxEntryPath,
      linuxDataDir: this.dataDir,
      port,
      healthTimeoutMs,
      ...(this.opts.wslBinary ? { wslBinary: this.opts.wslBinary } : {}),
      ...(this.opts.execCommand ? { execCommand: this.opts.execCommand } : {}),
      ...(this.opts.spawnArgsOverrideForPort ? { spawnArgsOverride: this.opts.spawnArgsOverrideForPort(port) } : {}),
      ...(this.opts.extraEnv ? { extraEnv: this.opts.extraEnv } : {}),
    });
  }

  async start(port: number, healthTimeoutMs = 30_000): Promise<void> {
    const host = this.buildWslHost(port, healthTimeoutMs);
    this.currentHost = host;
    host.on('output', (line: string) => this.emit('output', line));
    host.on('notice', (notice: unknown) => this.emit('notice', notice));
    host.on('exit', (code: number | null, signal: NodeJS.Signals | null) => this.emit('exit', code, signal));
    await host.start();
    await this.refreshToken();
  }

  async stop(): Promise<void> {
    const host = this.currentHost;
    if (!host) return;
    await host.stop();
    if (this.currentHost === host) this.currentHost = null;
  }
}

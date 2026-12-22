/**
 * Windows -> WSL2 Runtime Host adapter (Sections 3 & 5 of Windows Electron + WSL2 design).
 *
 * - Launches the Linux runtime inside the dedicated WSL2 distribution by explicit distribution name
 *   and Linux user using argv arrays (never building a shell command string from user paths).
 * - Reads the owner token from the Linux data folder into memory via a fixed argv invocation,
 *   never from a Windows file and never logging the token into diagnostic output.
 * - Translates paths via wslpath with argv arrays.
 * - Stops only the owned runtime process on quit; never calls global `wsl --shutdown` or `wsl --terminate`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { hostname } from 'node:os';
import { createInterface } from 'node:readline';
export interface ShellNotice {
  type: 'notice';
  title: string;
  subtitle?: string;
  body: string;
  url?: string;
}

export type WslShellMessage =
  | ShellNotice
  | { type: 'notice-allow' }
  | { type: 'notice-settings' }
  | { type: 'open-sign-in'; scriptPath: string }
  | { type: 'open-external'; url: string }
  | { type: 'open-folder'; path: string };

export interface WslExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export type WslExecCommand = (binary: string, args: string[], timeoutMs?: number) => Promise<WslExecResult>;

export interface WslRuntimeHostOptions {
  distroName: string;
  linuxUser: string;
  linuxNodePath: string;
  linuxEntryPath: string;
  linuxDataDir: string;
  port: number;
  host?: string;
  wslBinary?: string;
  healthPath?: string;
  healthTimeoutMs?: number;
  stopTimeoutMs?: number;
  hostMachineId?: string;
  hostComputerName?: string;
  extraEnv?: Readonly<Record<string, string>>;
  execCommand?: WslExecCommand;
  /** Test-only overrides for running fakeRuntime.mjs on non-Windows hosts. */
  spawnArgsOverride?: string[];
  spawnEnvOverride?: NodeJS.ProcessEnv;
}

const SAFE_NAME = /^[a-zA-Z0-9._-]{1,64}$/;
const SAFE_LINUX_PATH = /^\/[^\r\n\0]*$/;
const SAFE_ENV_KEY = /^[A-Z][A-Z0-9_]{0,127}$/;
const RING = 200;

function validateOptions(opts: WslRuntimeHostOptions): void {
  if (!SAFE_NAME.test(opts.distroName)) {
    throw new Error('Invalid WSL distroName'); // i18n-ignore
  }
  if (!SAFE_NAME.test(opts.linuxUser)) {
    throw new Error('Invalid WSL linuxUser'); // i18n-ignore
  }
  if (!SAFE_LINUX_PATH.test(opts.linuxNodePath)) {
    throw new Error('Invalid WSL linuxNodePath'); // i18n-ignore
  }
  if (!SAFE_LINUX_PATH.test(opts.linuxEntryPath)) {
    throw new Error('Invalid WSL linuxEntryPath'); // i18n-ignore
  }
  if (!SAFE_LINUX_PATH.test(opts.linuxDataDir)) {
    throw new Error('Invalid WSL linuxDataDir'); // i18n-ignore
  }
  if (!Number.isInteger(opts.port) || opts.port <= 0 || opts.port > 65535) {
    throw new Error('Invalid WSL runtime port'); // i18n-ignore
  }
}

function defaultExecCommand(binary: string, args: string[], timeoutMs = 10_000): Promise<WslExecResult> {
  return new Promise<WslExecResult>((resolve, reject) => {
    const child = spawn(binary, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

export function parseShellMessage(line: string): WslShellMessage | null {
  if (!line.startsWith('{')) return null;
  try {
    const value = JSON.parse(line) as Record<string, unknown>;
    if (value.type === 'notice' && typeof value.title === 'string' && typeof value.body === 'string') {
      return {
        type: 'notice',
        title: value.title,
        ...(typeof value.subtitle === 'string' ? { subtitle: value.subtitle } : {}),
        body: value.body,
        ...(typeof value.url === 'string' ? { url: value.url } : {}),
      };
    }
    if (value.type === 'notice-allow') return { type: 'notice-allow' };
    if (value.type === 'notice-settings') return { type: 'notice-settings' };
    if (value.type === 'open-sign-in' && typeof value.scriptPath === 'string') {
      return { type: 'open-sign-in', scriptPath: value.scriptPath };
    }
    if (value.type === 'open-external' && typeof value.url === 'string') {
      return { type: 'open-external', url: value.url };
    }
    if (value.type === 'open-folder' && typeof value.path === 'string') {
      return { type: 'open-folder', path: value.path };
    }
    return null;
  } catch {
    return null;
  }
}

export class WslRuntimeHost extends EventEmitter {
  private readonly opts: WslRuntimeHostOptions;
  private readonly wslBinary: string;
  private readonly exec: WslExecCommand;
  private child: ChildProcess | null = null;
  private readonly lines: string[] = [];
  private stopping = false;

  constructor(opts: WslRuntimeHostOptions) {
    super();
    validateOptions(opts);
    this.opts = opts;
    this.wslBinary = opts.wslBinary ?? 'wsl.exe';
    this.exec = opts.execCommand ?? defaultExecCommand;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  output(): string {
    return this.lines.join('\n');
  }

  buildStartArgs(): string[] {
    const host = this.opts.host ?? '127.0.0.1';
    const envPairs = [
      `PORT=${this.opts.port}`,
      `ORQESTRIA_PORT=${this.opts.port}`,
      `HOST=${host}`,
      'ORQESTRIA_SHELL=windows',
      `ORQESTRIA_HOME=${this.opts.linuxDataDir}`,
      `ORQESTRIA_DATA_DIR=${this.opts.linuxDataDir}`,
    ];
    if (this.opts.hostMachineId) {
      if (/[\r\n\0]/.test(this.opts.hostMachineId)) {
        throw new Error('Invalid hostMachineId'); // i18n-ignore
      }
      envPairs.push(`ORQESTRIA_HOST_MACHINE_ID=${this.opts.hostMachineId}`);
    }
    if (this.opts.hostComputerName) {
      if (/[\r\n\0]/.test(this.opts.hostComputerName)) {
        throw new Error('Invalid hostComputerName'); // i18n-ignore
      }
      envPairs.push(`ORQESTRIA_HOST_COMPUTER_NAME=${this.opts.hostComputerName}`);
    }
    for (const [k, v] of Object.entries(this.opts.extraEnv ?? {})) {
      if (!SAFE_ENV_KEY.test(k) || /[\r\n\0]/.test(v)) {
        throw new Error(`Invalid WSL runtime env entry: ${k}`); // i18n-ignore
      }
      envPairs.push(`${k}=${v}`);
    }
    return [
      '--distribution', this.opts.distroName,
      '--user', this.opts.linuxUser,
      '--exec', '/usr/bin/env',
      ...envPairs,
      this.opts.linuxNodePath,
      '--disable-warning=ExperimentalWarning',
      this.opts.linuxEntryPath,
      'start',
      '--port',
      String(this.opts.port),
    ];
  }

  async start(): Promise<void> {
    if (this.child) return;
    this.stopping = false;
    this.lines.length = 0;

    const args = this.opts.spawnArgsOverride ?? this.buildStartArgs();
    const child = spawn(this.wslBinary, args, {
      ...(this.opts.spawnEnvOverride ? { env: this.opts.spawnEnvOverride } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    const record = (line: string) => {
      this.lines.push(line);
      if (this.lines.length > RING) this.lines.shift();
      this.emit('output', line);
    };
    createInterface({ input: child.stdout }).on('line', (line) => {
      const msg = parseShellMessage(line);
      if (msg) this.emit('notice', msg);
      else record(line);
    });
    createInterface({ input: child.stderr }).on('line', record);

    const exited = new Promise<never>((_, reject) => {
      child.once('error', (err) => {
        record(String(err));
        reject(new Error(`the WSL runtime exited before it was ready\n${this.output()}`)); // i18n-ignore
      });
      child.once('exit', (code, signal) => {
        this.child = null;
        if (!this.stopping) {
          this.emit('exit', code, signal);
          reject(new Error(`the WSL runtime exited (${code ?? signal}) before it was ready\n${this.output()}`)); // i18n-ignore
        }
      });
    });

    try {
      await Promise.race([this.waitHealthy(), exited]);
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  /**
   * Reads the runtime token from the Linux data directory into memory via a fixed argv invocation.
   * Never logs the token into diagnostic output.
   */
  async readToken(): Promise<string> {
    const tokenPath = `${this.opts.linuxDataDir.replace(/\/+$/, '')}/token`;
    const res = await this.exec(this.wslBinary, [
      '--distribution', this.opts.distroName,
      '--user', this.opts.linuxUser,
      '--exec', '/bin/cat',
      '--',
      tokenPath,
    ]);
    if (res.exitCode !== 0) {
      throw new Error('Failed to read Linux runtime token from WSL distribution'); // i18n-ignore
    }
    const token = res.stdout.trim();
    if (!token || /[\r\n\0\s]/.test(token)) {
      throw new Error('Invalid Linux runtime token content'); // i18n-ignore
    }
    return token;
  }

  async toWslPath(windowsPath: string): Promise<string> {
    if (!windowsPath || /[\r\n\0]/.test(windowsPath)) {
      throw new Error('Invalid Windows path'); // i18n-ignore
    }
    const res = await this.exec(this.wslBinary, [
      '--distribution', this.opts.distroName,
      '--user', this.opts.linuxUser,
      '--exec', '/usr/bin/wslpath',
      '-u',
      '--',
      windowsPath,
    ]);
    if (res.exitCode !== 0) {
      throw new Error(`wslpath -u failed: ${res.stderr.trim()}`); // i18n-ignore
    }
    const translated = res.stdout.trim();
    if (!translated.startsWith('/')) {
      throw new Error('Unexpected wslpath -u output'); // i18n-ignore
    }
    return translated;
  }

  async toWindowsPath(linuxPath: string): Promise<string> {
    if (!SAFE_LINUX_PATH.test(linuxPath)) {
      throw new Error('Invalid Linux path'); // i18n-ignore
    }
    const res = await this.exec(this.wslBinary, [
      '--distribution', this.opts.distroName,
      '--user', this.opts.linuxUser,
      '--exec', '/usr/bin/wslpath',
      '-w',
      '--',
      linuxPath,
    ]);
    if (res.exitCode !== 0) {
      throw new Error(`wslpath -w failed: ${res.stderr.trim()}`); // i18n-ignore
    }
    const translated = res.stdout.trim();
    if (!translated) {
      throw new Error('Unexpected wslpath -w output'); // i18n-ignore
    }
    return translated;
  }

  private async readLinuxRuntimePid(): Promise<number | null> {
    const lockPath = `${this.opts.linuxDataDir.replace(/\/+$/, '')}/runtime.lock`;
    try {
      const res = await this.exec(this.wslBinary, [
        '--distribution', this.opts.distroName,
        '--user', this.opts.linuxUser,
        '--exec', '/bin/cat',
        '--',
        lockPath,
      ]);
      if (res.exitCode !== 0) return null;
      const first = res.stdout.trim().split(/\s+/)[0];
      const pid = Number(first);
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    } catch {
      return null;
    }
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    const timeoutMs = this.opts.stopTimeoutMs ?? 5_000;
    const linuxPid = await this.readLinuxRuntimePid();
    if (linuxPid !== null) {
      await this.exec(this.wslBinary, [
        '--distribution', this.opts.distroName,
        '--user', this.opts.linuxUser,
        '--exec', '/bin/kill',
        '-TERM',
        '--',
        String(linuxPid),
      ]).catch(() => undefined);
    }
    await new Promise<void>((done) => {
      const killTimer = setTimeout(() => {
        if (linuxPid !== null) {
          void this.exec(this.wslBinary, [
            '--distribution', this.opts.distroName,
            '--user', this.opts.linuxUser,
            '--exec', '/bin/kill',
            '-KILL',
            '--',
            String(linuxPid),
          ]).catch(() => undefined);
        }
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }, timeoutMs);
      child.once('exit', () => {
        clearTimeout(killTimer);
        this.child = null;
        done();
      });
      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        this.child = null;
        done();
      }
    });
  }

  private async waitHealthy(): Promise<void> {
    const host = this.opts.host ?? '127.0.0.1';
    const url = `http://${host}:${this.opts.port}${this.opts.healthPath ?? '/api/health'}`;
    const deadline = Date.now() + (this.opts.healthTimeoutMs ?? 20_000);
    while (Date.now() < deadline) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(1_000) });
        if (res.ok) return;
      } catch {
        // Not ready yet
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`the WSL runtime did not become healthy at ${url}\n${this.output()}`); // i18n-ignore
  }
}

export type WindowsFolderRejectionReason =
  | 'invalid_path'
  | 'drive_root_unsupported'
  | 'network_share'
  | 'onedrive_unsupported';

export type WindowsFolderValidation =
  | { ok: true }
  | { ok: false; reason: WindowsFolderRejectionReason };

export function validateWindowsProjectFolder(
  windowsPath: string,
  distroName = 'Orqestria',
  env: NodeJS.ProcessEnv = process.env,
): WindowsFolderValidation {
  const trimmed = windowsPath.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    return { ok: false, reason: 'invalid_path' };
  }

  const wslPrefixRe = new RegExp(`^\\\\\\\\(?:wsl\\.localhost|wsl\\$)\\\\${distroName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\\\[^\\\\]+`, 'i');
  if (wslPrefixRe.test(trimmed)) {
    return { ok: true };
  }

  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return { ok: false, reason: 'network_share' };
  }

  if (!/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return { ok: false, reason: 'invalid_path' };
  }

  if (/^[a-zA-Z]:[\\/]*$/.test(trimmed)) {
    return { ok: false, reason: 'drive_root_unsupported' };
  }

  const normalized = trimmed.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  if (/\\onedrive(?:\s*-[^\\]+)?(?:\\|$)/i.test(normalized)) {
    return { ok: false, reason: 'onedrive_unsupported' };
  }
  for (const key of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'] as const) {
    const root = env[key]?.trim();
    if (!root) continue;
    const normRoot = root.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
    if (normRoot && (normalized === normRoot || normalized.startsWith(`${normRoot}\\`))) {
      return { ok: false, reason: 'onedrive_unsupported' };
    }
  }

  return { ok: true };
}

export type PickWindowsProjectFolderResult =
  | { ok: true; canceled: true }
  | { ok: true; canceled: false; windowsPath: string; linuxPath: string }
  | { ok: false; canceled: false; reason: WindowsFolderRejectionReason };

export interface PickWindowsProjectFolderDeps {
  distroName?: string;
  env?: NodeJS.ProcessEnv;
  showOpenDialog: () => Promise<{ canceled: boolean; filePaths: string[] }>;
  toWslPath: (windowsPath: string) => Promise<string>;
}

export async function pickWindowsProjectFolder(
  deps: PickWindowsProjectFolderDeps,
): Promise<PickWindowsProjectFolderResult> {
  const picked = await deps.showOpenDialog();
  const windowsPath = picked.filePaths[0];
  if (picked.canceled || !windowsPath) {
    return { ok: true, canceled: true };
  }
  const validation = validateWindowsProjectFolder(windowsPath, deps.distroName ?? 'Orqestria', deps.env);
  if (!validation.ok) {
    return { ok: false, canceled: false, reason: validation.reason };
  }
  const linuxPath = await deps.toWslPath(windowsPath);
  return {
    ok: true,
    canceled: false,
    windowsPath,
    linuxPath,
  };
}

export async function openWslProjectInExplorer(
  linuxPath: string,
  deps: {
    toWindowsPath: (linuxPath: string) => Promise<string>;
    openPath: (windowsPath: string) => Promise<string>;
  },
): Promise<string> {
  const winPath = await deps.toWindowsPath(linuxPath);
  await deps.openPath(winPath);
  return winPath;
}

function defaultLaunchVisibleWsl(wslBinary: string, wslArgs: string[]): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(wslBinary, wslArgs, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

export async function openWslProviderSignIn(
  scriptPath: string,
  deps: {
    distroName: string;
    linuxUser: string;
    linuxDataDir: string;
    wslBinary?: string;
    launch?: (wslBinary: string, args: string[]) => Promise<void>;
  },
): Promise<void> {
  if (!SAFE_NAME.test(deps.distroName) || !SAFE_NAME.test(deps.linuxUser)) {
    throw new Error('Invalid WSL distribution or user'); // i18n-ignore
  }
  const expectedPrefix = `${deps.linuxDataDir.replace(/\/+$/, '')}/setup/`;
  const allowedScripts = new Set([
    `${expectedPrefix}claude-code-sign-in.sh`,
    `${expectedPrefix}codex-sign-in.sh`,
    `${expectedPrefix}antigravity-sign-in.sh`,
  ]);
  if (!allowedScripts.has(scriptPath) || /[\r\n\0]/.test(scriptPath)) {
    throw new Error('Invalid WSL provider sign-in script path'); // i18n-ignore
  }
  const wslBinary = deps.wslBinary ?? 'wsl.exe';
  const args = [
    '--distribution', deps.distroName,
    '--user', deps.linuxUser,
    '--exec', '/bin/bash',
    '-l',
    '--',
    scriptPath,
  ];
  const launch = deps.launch ?? defaultLaunchVisibleWsl;
  await launch(wslBinary, args);
}

export async function openWslExternalUrl(
  rawUrl: string,
  deps: {
    openExternal: (url: string) => Promise<void>;
  },
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid external OAuth URL'); // i18n-ignore
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname || /[\r\n\0]/.test(rawUrl)) {
    throw new Error('Invalid external OAuth URL'); // i18n-ignore
  }
  await deps.openExternal(parsed.toString());
}

/**
 * Reads the Windows host's stable MachineGuid and computer name via a fixed argv invocation so
 * per-machine licensing inside the WSL runtime does not rely on a cloneable Linux `/etc/machine-id`.
 */
export async function readWindowsHostMachineIdentity(
  deps: {
    execCommand?: WslExecCommand;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<{ machineId: string | null; computerName: string }> {
  const exec = deps.execCommand ?? defaultExecCommand;
  const env = deps.env ?? process.env;
  const computerName = env.COMPUTERNAME?.trim() || hostname();
  try {
    const res = await exec('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], 5_000);
    if (res.exitCode !== 0) {
      return { machineId: null, computerName };
    }
    const match = /MachineGuid\s+REG_SZ\s+([^\r\n\s]+)/i.exec(res.stdout);
    return {
      machineId: match?.[1]?.trim() || null,
      computerName,
    };
  } catch {
    return { machineId: null, computerName };
  }
}

/**
 * Dedicated Orqestria WSL2 distribution and Windows prerequisite manager
 * (Section 4 of docs/superpowers/specs/2026-10-27-windows-electron-wsl2-design.hu.md).
 *
 * - Verifies Windows 10 2004 or newer (>= build 19041, the first with WSL 2), actual Windows processor architecture (x64 vs arm64,
 *   including WoW64 detection via PROCESSOR_ARCHITEW6432), free disk space, and WSL2/virtualization.
 * - Imports a dedicated `Orqestria` WSL2 distribution into `%LOCALAPPDATA%\Orqestria\wsl` after
 *   verifying the Debian 13 rootfs tarball SHA-256 hash against the release manifest.
 * - Writes an ownership installation ID (`/etc/orqestria-install-id`) matched against
 *   `%LOCALAPPDATA%\Orqestria\wsl-install.json`. Never hijacks, overwrites, or unregisters a
 *   foreign distribution of the same name, and recovers idempotently from an interrupted import.
 * - Enforces `/etc/wsl.conf` (`interop.enabled=false`, `interop.appendWindowsPath=false`,
 *   `user.default=orqestria`) and generates a fresh `/etc/machine-id` per installation.
 * - Leaves an empty `/nix` that belongs to the Linux user, where the runtime installs Nix at a
 *   project's first need without root; the image itself carries no Nix.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { release as osReleaseFn } from 'node:os';
import { join } from 'node:path';
import { isAllowedDownload } from './guards.ts';
import type { WslExecCommand, WslExecResult } from './wslRuntime.ts';

export type WindowsArch = 'x64' | 'arm64';

export type WslPrerequisiteIssue =
  | 'arch_mismatch'
  | 'unsupported_windows_version'
  | 'insufficient_disk_space'
  | 'wsl_missing'
  | 'virtualization_disabled'
  | 'reboot_required';

export interface WindowsPrerequisiteResult {
  ok: boolean;
  actualArch: WindowsArch;
  issues: WslPrerequisiteIssue[];
  requiresAdmin: boolean;
  requiresReboot: boolean;
  /** What `wsl --status` answered and whether Windows servicing waits for a restart, for the log. */
  diagnostics: string;
}

export interface WslCommandCall {
  binary: string;
  args: string[];
}

export interface WslInstallRecord {
  distroName: string;
  installId: string;
  arch: WindowsArch;
  rootfsSha256: string;
  runtimeVersion: string;
  state: 'importing' | 'ready';
  createdAt: string;
}

export interface EnsureOrqestriaDistroOptions {
  localAppData: string;
  arch: WindowsArch;
  rootfsTarPath: string;
  expectedRootfsSha256: string;
  runtimeVersion: string;
  distroName?: string;
  linuxUser?: string;
  wslBinary?: string;
  execCommand?: WslExecCommand;
}

export interface EnsureOrqestriaDistroResult {
  distroName: string;
  linuxUser: string;
  installDir: string;
  installId: string;
  imported: boolean;
}

export class WslDistroConflictError extends Error {
  readonly code = 'foreign_distro_conflict' as const;
  readonly distroName: string;

  constructor(distroName: string) {
    super(`Existing WSL distribution ${distroName} belongs to another installation`); // i18n-ignore
    this.name = 'WslDistroConflictError'; // i18n-ignore
    this.distroName = distroName;
  }
}

const MIN_WINDOWS_BUILD = 19_041;
/** Microsoft's step-by-step guide to turning on virtualization in the BIOS/UEFI; it opens in the reader's language. */
export const VIRTUALIZATION_GUIDE_URL = 'https://support.microsoft.com/windows/enable-virtualization-on-windows-c5578302-6e43-4b4b-a449-8ced115f58e1';
const MIN_FREE_DISK_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const DEFAULT_DISTRO_NAME = 'Orqestria';
const DEFAULT_LINUX_USER = 'orqestria';
const INSTALL_STATE_FILE = 'wsl-install.json';
const SAFE_HEX_SHA256 = /^[0-9a-fA-F]{64}$/;

function defaultExecWsl(binary: string, args: string[], timeoutMs = 60_000): Promise<WslExecResult> {
  return new Promise<WslExecResult>((resolve, reject) => {
    const child = spawn(binary, args, {
      env: { ...process.env, WSL_UTF8: '1' },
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
        stdout: normalizeWslText(Buffer.concat(out)),
        stderr: normalizeWslText(Buffer.concat(err)),
      });
    });
  });
}

function normalizeWslText(input: Buffer | string): string {
  const raw = typeof input === 'string' ? input : input.toString('utf8');
  // Strip UTF-16LE NUL bytes and BOM when wsl.exe prints UTF-16LE on older Windows builds.
  return raw.replace(/\uFEFF/g, '').replace(/\0/g, '');
}

/**
 * Detects the actual Windows host processor architecture even if a process was started under
 * WoW64 emulation (`PROCESSOR_ARCHITEW6432=ARM64`).
 */
export function detectActualWindowsArch(o: {
  processArch?: string;
  env?: NodeJS.ProcessEnv;
} = {}): WindowsArch {
  const env = o.env ?? process.env;
  const nativeArch = (env.PROCESSOR_ARCHITEW6432 ?? env.PROCESSOR_ARCHITECTURE ?? o.processArch ?? process.arch).toLowerCase();
  if (nativeArch.includes('arm64') || nativeArch.includes('aarch64')) {
    return 'arm64';
  }
  return 'x64';
}

function parseWindowsBuild(releaseStr: string): number {
  // os.release() format: "10.0.19045" (Windows 10) or "10.0.26100" (Windows 11)
  const parts = releaseStr.trim().split('.');
  const build = Number(parts[2] ?? 0);
  return Number.isFinite(build) ? build : 0;
}

function defaultFreeDiskBytes(targetPath: string): number {
  try {
    const stat = statfsSync(targetPath);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return MIN_FREE_DISK_BYTES;
  }
}

export async function checkWindowsPrerequisites(o: {
  expectedArch: WindowsArch;
  processArch?: string;
  env?: NodeJS.ProcessEnv;
  osRelease?: string;
  localAppData?: string;
  freeDiskBytes?: number;
  wslBinary?: string;
  execCommand?: WslExecCommand;
}): Promise<WindowsPrerequisiteResult> {
  const actualArch = detectActualWindowsArch({
    ...(o.processArch ? { processArch: o.processArch } : {}),
    ...(o.env ? { env: o.env } : {}),
  });
  const issues: WslPrerequisiteIssue[] = [];
  let requiresAdmin = false;
  let requiresReboot = false;

  if (actualArch !== o.expectedArch) {
    issues.push('arch_mismatch');
  }

  const build = parseWindowsBuild(o.osRelease ?? osReleaseFn());
  if (build < MIN_WINDOWS_BUILD) {
    issues.push('unsupported_windows_version');
  }

  const freeBytes = o.freeDiskBytes ?? defaultFreeDiskBytes(o.localAppData ?? process.cwd());
  if (freeBytes < MIN_FREE_DISK_BYTES) {
    issues.push('insufficient_disk_space');
  }

  const exec = o.execCommand ?? defaultExecWsl;
  const wslBinary = o.wslBinary ?? 'wsl.exe';
  const diagnostics: string[] = [];
  try {
    const status = await exec(wslBinary, ['--status'], 15_000);
    const output = `${ normalizeWslText(status.stdout) }\n${ normalizeWslText(status.stderr) }`.trim();
    const combined = output.toLowerCase();
    diagnostics.push(`wsl --status exit ${ status.exitCode }: ${ output }`); // i18n-ignore: the log
    // The exit code and WSL's own error code decide; a word in its prose is no verdict (its help
    // text says "restart" both when it works and when a restart cannot fix it).
    const asksRestart = status.exitCode !== 0 && /reboot|restart/.test(combined); // keyword-ok: wsl.exe output
    if (combined.includes('wsl_e_wsl_optional_component_required')) { // keyword-ok: WSL's error code
      // A restart alone does not finish it: `wsl --install --no-distribution` as administrator does.
      issues.push('wsl_missing');
      requiresAdmin = true;
    } else {
      if (
        combined.includes('virtual machine platform') || // i18n-ignore
        combined.includes('virtualization') || // i18n-ignore
        combined.includes('0x80370102') || // i18n-ignore
        combined.includes('hcs_e_hypervisor_not_present') // i18n-ignore
      ) {
        issues.push('virtualization_disabled');
        requiresAdmin = true;
      } else if (status.exitCode !== 0 && !asksRestart) {
        issues.push('wsl_missing');
        requiresAdmin = true;
      }
      if (asksRestart) {
        issues.push('reboot_required');
        requiresReboot = true;
      }
    }
  } catch (err) {
    diagnostics.push(`wsl --status failed: ${ err instanceof Error ? err.message : String(err) }`); // i18n-ignore: the log
    issues.push('wsl_missing');
    requiresAdmin = true;
  }

  const machine = await readMachineState(exec, o.env ?? process.env);
  if (machine.rebootPending !== null) diagnostics.push(`reboot pending ${ machine.rebootPending ? 'True' : 'False' }`); // i18n-ignore: the log
  if (!issues.includes('virtualization_disabled') && machine.virtualizationOff) {
    issues.push('virtualization_disabled');
    requiresAdmin = true;
  }

  return {
    ok: issues.length === 0,
    actualArch,
    issues,
    requiresAdmin,
    requiresReboot,
    diagnostics: diagnostics.join('\n'),
  };
}

function windowsSystemPath(env: NodeJS.ProcessEnv, ...parts: string[]): string {
  return [env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows', 'System32', ...parts].join('\\');
}

/**
 * WSL 2 needs hardware virtualization, which `wsl --status` does not report until an import fails.
 * A running hypervisor hides the firmware flag, so either one counts; an unreadable answer is not a block.
 * The same call reads whether Windows servicing still waits for a restart, for the log only.
 */
async function readMachineState(exec: WslExecCommand, env: NodeJS.ProcessEnv): Promise<{ virtualizationOff: boolean; rebootPending: boolean | null }> {
  const script =
    "$c = Get-CimInstance Win32_ComputerSystem; $p = Get-CimInstance Win32_Processor | Select-Object -First 1; $r = Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\RebootPending'; \"orq-vt $($c.HypervisorPresent) $($p.VirtualizationFirmwareEnabled) $r\""; // i18n-ignore
  try {
    const res = await exec(windowsSystemPath(env, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], 30_000);
    const match = /orq-vt (True|False) (True|False)(?: (True|False))?/i.exec(normalizeWslText(res.stdout));
    if (!match) return { virtualizationOff: false, rebootPending: null };
    return {
      virtualizationOff: match[1]!.toLowerCase() === 'false' && match[2]!.toLowerCase() === 'false',
      rebootPending: match[3] ? match[3].toLowerCase() === 'true' : null,
    };
  } catch {
    return { virtualizationOff: false, rebootPending: null };
  }
}

/**
 * Installs WSL without a Linux distribution (Orqestria imports its own) through the Windows
 * administrator prompt and waits for it. False when the prompt was declined or the install failed;
 * 3010 is Windows' "succeeded, restart required".
 */
export async function installWslElevated(deps: { execCommand?: WslExecCommand; env?: NodeJS.ProcessEnv } = {}): Promise<boolean> {
  const exec = deps.execCommand ?? defaultExecWsl;
  const env = deps.env ?? process.env;
  const script =
    "try { $p = Start-Process -FilePath 'wsl.exe' -ArgumentList '--install','--no-distribution' -Verb RunAs -Wait -PassThru; exit $p.ExitCode } catch { exit 1 }"; // i18n-ignore
  try {
    const res = await exec(windowsSystemPath(env, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], 30 * 60_000);
    return res.exitCode === 0 || res.exitCode === 3010;
  } catch {
    return false;
  }
}

/** Restarts Windows right away, after the person chose to, so a WSL install can finish. */
export async function restartWindows(deps: { execCommand?: WslExecCommand; env?: NodeJS.ProcessEnv } = {}): Promise<void> {
  const exec = deps.execCommand ?? defaultExecWsl;
  await exec(windowsSystemPath(deps.env ?? process.env, 'shutdown.exe'), ['/r', '/t', '0'], 15_000);
}

/**
 * Re-runs the full prerequisite check after any system installation/reboot step so success is
 * reported only after verification passes (Section 4.1).
 */
export async function verifyPrerequisitesAfterInstall(
  o: Parameters<typeof checkWindowsPrerequisites>[0],
): Promise<WindowsPrerequisiteResult> {
  return checkWindowsPrerequisites(o);
}

function readInstallRecord(statePath: string): WslInstallRecord | null {
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<WslInstallRecord>;
    if (
      typeof raw.distroName === 'string' &&
      typeof raw.installId === 'string' &&
      (raw.arch === 'x64' || raw.arch === 'arm64') &&
      typeof raw.rootfsSha256 === 'string' &&
      typeof raw.runtimeVersion === 'string' &&
      (raw.state === 'importing' || raw.state === 'ready') &&
      typeof raw.createdAt === 'string'
    ) {
      return raw as WslInstallRecord;
    }
    return null;
  } catch {
    return null;
  }
}

function writeInstallRecord(statePath: string, record: WslInstallRecord): void {
  writeFileSync(statePath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

function buildWslConf(linuxUser: string): string {
  return [
    '[interop]', // i18n-ignore
    'enabled=false', // i18n-ignore
    'appendWindowsPath=false', // i18n-ignore
    '',
    '[user]', // i18n-ignore
    `default=${linuxUser}`,
    '',
    // WSL makes /dev/kvm root's at every start; a mobile app's virtual phone (the server's launch/androidDevice.ts) needs it.
    '[boot]', // i18n-ignore
    `command=chown root:${linuxUser} /dev/kvm; chmod 0660 /dev/kvm`, // i18n-ignore
    '',
  ].join('\n');
}

async function listRegisteredDistros(exec: WslExecCommand, wslBinary: string): Promise<string[]> {
  const res = await exec(wslBinary, ['--list', '--quiet'], 15_000);
  if (res.exitCode !== 0) return [];
  return normalizeWslText(res.stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function readDistroFile(
  exec: WslExecCommand,
  wslBinary: string,
  distroName: string,
  linuxPath: string,
): Promise<string | null> {
  const res = await exec(wslBinary, [
    '--distribution', distroName,
    '--user', 'root',
    '--exec', '/bin/cat',
    '--',
    linuxPath,
  ], 15_000);
  if (res.exitCode !== 0) return null;
  return normalizeWslText(res.stdout).trim();
}

/**
 * What the host runs as root in its own distribution, at import and whenever another app version
 * starts (ensureOrqestriaDistro), with `-- <installId> <wsl.conf> <machineId> <linuxUser>`. Every
 * step can run again. It leaves an empty /nix that belongs to the Linux user when there is none, so
 * the runtime can install Nix as that user at a project's first need (the server's nixLinux.ts)
 * without root; it never installs Nix and never removes anything.
 */
export const DISTRO_PROVISION_SCRIPT = [
  'set -eu', // i18n-ignore
  'printf "%s\\n" "$1" > /etc/orqestria-install-id', // i18n-ignore
  'chmod 0644 /etc/orqestria-install-id', // i18n-ignore
  'printf "%s" "$2" > /etc/wsl.conf', // i18n-ignore
  'chmod 0644 /etc/wsl.conf', // i18n-ignore
  'if [ ! -s /etc/machine-id ]; then printf "%s\\n" "$3" > /etc/machine-id && chmod 0644 /etc/machine-id; fi', // i18n-ignore
  'if ! id -u "$4" >/dev/null 2>&1; then useradd -m -s /bin/bash "$4"; fi', // i18n-ignore
  'install -d -m 0700 -o "$4" -g "$4" "/home/$4/.orqestria"', // i18n-ignore
  'install -d -m 0755 -o "$4" -g "$4" "/home/$4/Projects"', // i18n-ignore
  '[ -e /nix ] || install -d -m 0755 -o "$4" -g "$4" /nix', // i18n-ignore
  // Now as well as at the next start ([boot] in wsl.conf): Windows 11 gives WSL hardware virtualization.
  'if [ -e /dev/kvm ]; then chown root:"$4" /dev/kvm && chmod 0660 /dev/kvm; fi', // i18n-ignore
].join('; ');

async function provisionOwnedDistro(
  exec: WslExecCommand,
  wslBinary: string,
  distroName: string,
  linuxUser: string,
  installId: string,
): Promise<void> {
  const wslConf = buildWslConf(linuxUser);
  const machineId = randomBytes(16).toString('hex');

  const res = await exec(wslBinary, [
    '--distribution', distroName,
    '--user', 'root',
    '--exec', '/bin/sh',
    '-c',
    DISTRO_PROVISION_SCRIPT,
    '--',
    installId,
    wslConf,
    machineId,
    linuxUser,
  ], 30_000);
  if (res.exitCode !== 0) {
    throw new Error(`Failed to provision WSL distribution ${distroName}: ${normalizeWslText(res.stderr).trim()}`); // i18n-ignore
  }
}

export async function ensureOrqestriaDistro(
  opts: EnsureOrqestriaDistroOptions,
): Promise<EnsureOrqestriaDistroResult> {
  const distroName = opts.distroName ?? DEFAULT_DISTRO_NAME;
  const linuxUser = opts.linuxUser ?? DEFAULT_LINUX_USER;
  const wslBinary = opts.wslBinary ?? 'wsl.exe';
  const exec = opts.execCommand ?? defaultExecWsl;

  if (!SAFE_HEX_SHA256.test(opts.expectedRootfsSha256)) {
    throw new Error('Invalid expectedRootfsSha256'); // i18n-ignore
  }
  mkdirSync(opts.localAppData, { recursive: true, mode: 0o700 });
  const installDir = join(opts.localAppData, 'wsl');
  const statePath = join(opts.localAppData, INSTALL_STATE_FILE);
  const existingRecord = readInstallRecord(statePath);
  const registered = await listRegisteredDistros(exec, wslBinary);
  const isRegistered = registered.some((name) => name.toLowerCase() === distroName.toLowerCase());

  if (isRegistered) {
    const distroInstallId = await readDistroFile(exec, wslBinary, distroName, '/etc/orqestria-install-id');
    if (existingRecord && distroInstallId && distroInstallId === existingRecord.installId) {
      // Already owned and provisioned by this installation.
      if (existingRecord.state !== 'ready' || existingRecord.runtimeVersion !== opts.runtimeVersion) {
        await provisionOwnedDistro(exec, wslBinary, distroName, linuxUser, existingRecord.installId);
        writeInstallRecord(statePath, {
          ...existingRecord,
          runtimeVersion: opts.runtimeVersion,
          state: 'ready',
        });
      }
      return {
        distroName,
        linuxUser,
        installDir,
        installId: existingRecord.installId,
        imported: false,
      };
    }

    // Check if an import started by this installation was interrupted before /etc/orqestria-install-id was written.
    if (existingRecord && existingRecord.state === 'importing' && !distroInstallId) {
      const baseMarker = await readDistroFile(exec, wslBinary, distroName, '/etc/orqestria-base-image');
      if (baseMarker && baseMarker.startsWith(`orqestria-debian13-${opts.arch}`)) {
        await provisionOwnedDistro(exec, wslBinary, distroName, linuxUser, existingRecord.installId);
        await exec(wslBinary, ['--terminate', distroName], 15_000);
        writeInstallRecord(statePath, {
          ...existingRecord,
          runtimeVersion: opts.runtimeVersion,
          state: 'ready',
        });
        return {
          distroName,
          linuxUser,
          installDir,
          installId: existingRecord.installId,
          imported: false,
        };
      }
    }

    // Foreign distro with the same name: never hijack, overwrite, or delete.
    throw new WslDistroConflictError(distroName);
  }

  // Distro is not registered yet: verify rootfs tarball SHA-256 before importing.
  if (!existsSync(opts.rootfsTarPath)) {
    throw new Error(`Missing WSL rootfs archive: ${opts.rootfsTarPath}`); // i18n-ignore
  }
  const actualSha256 = await sha256OfFile(opts.rootfsTarPath);
  if (actualSha256.toLowerCase() !== opts.expectedRootfsSha256.toLowerCase()) {
    throw new Error(`WSL rootfs SHA-256 mismatch (expected ${opts.expectedRootfsSha256}, got ${actualSha256})`); // i18n-ignore
  }

  mkdirSync(installDir, { recursive: true, mode: 0o700 });
  const installId = existingRecord?.installId ?? randomUUID();
  const record: WslInstallRecord = {
    distroName,
    installId,
    arch: opts.arch,
    rootfsSha256: actualSha256,
    runtimeVersion: opts.runtimeVersion,
    state: 'importing',
    createdAt: existingRecord?.createdAt ?? new Date().toISOString(),
  };
  writeInstallRecord(statePath, record);

  const importRes = await exec(
    wslBinary,
    ['--import', distroName, installDir, opts.rootfsTarPath, '--version', '2'],
    180_000,
  );
  if (importRes.exitCode !== 0) {
    throw new Error(`wsl --import failed (exit ${importRes.exitCode}): ${`${normalizeWslText(importRes.stdout)} ${normalizeWslText(importRes.stderr)}`.trim()}`); // i18n-ignore
  }

  await provisionOwnedDistro(exec, wslBinary, distroName, linuxUser, installId);
  // Terminate only our newly imported distro once so WSL2 reloads /etc/wsl.conf (interop=false, default user).
  await exec(wslBinary, ['--terminate', distroName], 15_000);
  writeInstallRecord(statePath, { ...record, state: 'ready' });

  return {
    distroName,
    linuxUser,
    installDir,
    installId,
    imported: true,
  };
}

/** Where the runtime lives in the distribution; WindowsRuntimeHost starts `orqestria.mjs` from it. */
export const DISTRO_RUNTIME_DIR = '/opt/orqestria/runtime';
const DISTRO_RUNTIME_VERSION_FILE = `${DISTRO_RUNTIME_DIR}/.orqestria-version`;

/**
 * Copies the installer's runtime folder (`$1`, as the distribution sees it) to DISTRO_RUNTIME_DIR
 * and marks it with the version `$2`. It runs as root, so the Linux user can read and run the
 * runtime but not change it. The copy is made beside the old runtime and swapped in at the end: a
 * copy that stops half way leaves the old one, and no marker, so the next start copies again.
 */
export const DISTRO_RUNTIME_INSTALL_SCRIPT = [
  'set -eu', // i18n-ignore
  '[ -f "$1/orqestria.mjs" ] || { echo "no runtime in $1" >&2; exit 1; }', // i18n-ignore
  `rt=${DISTRO_RUNTIME_DIR}`,
  'rm -rf "$rt.new" "$rt.old"', // i18n-ignore
  'mkdir -p "$(dirname "$rt")"', // i18n-ignore
  'cp -R "$1" "$rt.new"', // i18n-ignore
  'chmod -R u=rwx,go=rx "$rt.new"', // i18n-ignore
  'printf "%s\\n" "$2" > "$rt.new/.orqestria-version"', // i18n-ignore
  'if [ -e "$rt" ]; then mv "$rt" "$rt.old"; fi', // i18n-ignore
  'mv "$rt.new" "$rt"', // i18n-ignore
  'rm -rf "$rt.old"', // i18n-ignore
].join('; ');

/**
 * Puts this app version's runtime into the distribution when it is not there yet: after the
 * import, after an app update, and in a distribution an earlier version left without one. The
 * rootfs image has no runtime of its own; the installer carries it as `resources\runtime`.
 */
export async function ensureDistroRuntime(opts: {
  runtimeDirWindowsPath: string;
  runtimeVersion: string;
  distroName?: string;
  wslBinary?: string;
  execCommand?: WslExecCommand;
}): Promise<{ installed: boolean }> {
  const distroName = opts.distroName ?? DEFAULT_DISTRO_NAME;
  const wslBinary = opts.wslBinary ?? 'wsl.exe';
  const exec = opts.execCommand ?? defaultExecWsl;
  if (/[\r\n\0]/.test(opts.runtimeDirWindowsPath) || /[\r\n\0]/.test(opts.runtimeVersion)) {
    throw new Error('Invalid runtime folder or version'); // i18n-ignore
  }

  const installedVersion = await readDistroFile(exec, wslBinary, distroName, DISTRO_RUNTIME_VERSION_FILE);
  if (installedVersion === opts.runtimeVersion) return { installed: false };

  const asRoot = ['--distribution', distroName, '--user', 'root', '--exec'];
  const pathRes = await exec(wslBinary, [...asRoot, '/usr/bin/wslpath', '-u', '--', opts.runtimeDirWindowsPath], 15_000);
  const linuxPath = normalizeWslText(pathRes.stdout).trim();
  if (pathRes.exitCode !== 0 || !linuxPath) {
    throw new Error(`Failed to find the runtime folder ${opts.runtimeDirWindowsPath} in WSL: ${normalizeWslText(pathRes.stderr).trim()}`); // i18n-ignore
  }
  // Thousands of small files through the Windows drive mount: minutes on a slow disk.
  const copyRes = await exec(wslBinary, [...asRoot, '/bin/sh', '-c', DISTRO_RUNTIME_INSTALL_SCRIPT, '--', linuxPath, opts.runtimeVersion], 600_000);
  if (copyRes.exitCode !== 0) {
    throw new Error(`Failed to copy the runtime into WSL distribution ${distroName}: ${`${normalizeWslText(copyRes.stdout)} ${normalizeWslText(copyRes.stderr)}`.trim()}`); // i18n-ignore
  }
  return { installed: true };
}

/**
 * What Windows says of an installer's Authenticode signature. `unsigned` is a build without one (the
 * test builds are not signed yet); `invalid` is a signature that does not hold, or a check that failed.
 */
export type InstallerSignature = 'valid' | 'unsigned' | 'invalid';

/**
 * PowerShell's arguments for an installer's signature check. The path goes into the script as a
 * single-quoted literal: Windows PowerShell joins whatever follows `-Command` into the command text,
 * so a trailing argument never reaches `$args` (it stayed empty and every installer read as invalid).
 * Inside single quotes only quote characters are special, and PowerShell takes all four kinds.
 */
export function authenticodeCheckArgs(installerPath: string): string[] {
  const literal = `'${installerPath.replace(/['\u2018\u2019\u201A\u201B]/g, (q) => q + q)}'`;
  return [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `$sig = Get-AuthenticodeSignature -LiteralPath ${literal}; if ($sig.Status -eq 'Valid') { exit 0 } elseif ($sig.Status -eq 'NotSigned') { exit 2 } else { exit 1 }`, // i18n-ignore
  ];
}

async function defaultVerifyAuthenticodeSignature(installerPath: string, exec = defaultExecWsl): Promise<InstallerSignature> {
  try {
    const res = await exec('powershell.exe', authenticodeCheckArgs(installerPath), 15_000);
    return res.exitCode === 0 ? 'valid' : res.exitCode === 2 ? 'unsigned' : 'invalid';
  } catch {
    return 'invalid';
  }
}

/** SHA-256 of a file read in pieces: an installer is ~450 MB and the machine may have little free memory. */
async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

/**
 * Verifies a freshly downloaded Windows installer at the download boundary (allowed HTTPS URL for
 * the target architecture, SHA-256 integrity, and Authenticode signature). An unsigned build passes
 * on its SHA-256 from orqestria.com's own feed; a signature that is there must hold. Deletes the
 * file on any check failure and never falls back to a cached installer (Section 8).
 */
export async function verifyDownloadedWindowsInstaller(opts: {
  downloadUrl: string;
  arch: WindowsArch;
  installerPath: string;
  expectedSha256: string;
  verifySignature?: (installerPath: string) => Promise<InstallerSignature>;
}): Promise<{ sha256: string }> {
  const removeBadInstaller = () => {
    try {
      rmSync(opts.installerPath, { force: true });
    } catch {
      /* ignore */
    }
  };

  if (!isAllowedDownload(opts.downloadUrl, { platform: 'win32', arch: opts.arch })) {
    removeBadInstaller();
    throw new Error('Disallowed Windows installer download URL'); // i18n-ignore
  }
  if (!SAFE_HEX_SHA256.test(opts.expectedSha256) || !existsSync(opts.installerPath)) {
    removeBadInstaller();
    throw new Error('Missing or invalid Windows installer file'); // i18n-ignore
  }
  const actualSha256 = await sha256OfFile(opts.installerPath);
  if (actualSha256.toLowerCase() !== opts.expectedSha256.toLowerCase()) {
    removeBadInstaller();
    throw new Error('Windows installer SHA-256 verification failed'); // i18n-ignore
  }
  const verifySig = opts.verifySignature ?? defaultVerifyAuthenticodeSignature;
  if ((await verifySig(opts.installerPath)) === 'invalid') {
    removeBadInstaller();
    throw new Error('Windows installer Authenticode signature verification failed'); // i18n-ignore
  }
  return { sha256: actualSha256 };
}

export interface StageWindowsRuntimeUpdateOptions {
  localAppData: string;
  distroName?: string;
  linuxUser?: string;
  newVersion: string;
  runtimeArchiveWindowsPath: string;
  expectedRuntimeSha256: string;
  stopRuntime: () => Promise<void>;
  startAndCheckHealth: () => Promise<void>;
  wslBinary?: string;
  execCommand?: WslExecCommand;
}

/**
 * Stages and activates a Linux runtime update inside the owned WSL2 distribution in strict order:
 * staging -> SHA-256 integrity check -> orderly runtime stop -> atomic `/opt/orqestria/current` swap
 * -> startup health check. User data (`/home/orqestria/.orqestria`, `/home/orqestria/Projects`) is
 * never touched, and if the new runtime fails its health check, `/opt/orqestria/previous` is
 * restored automatically (Section 8).
 */
export async function stageWindowsRuntimeUpdate(opts: StageWindowsRuntimeUpdateOptions): Promise<void> {
  const distroName = opts.distroName ?? DEFAULT_DISTRO_NAME;
  const wslBinary = opts.wslBinary ?? 'wsl.exe';
  const exec = opts.execCommand ?? defaultExecWsl;

  if (!/^\d+\.\d+\.\d+$/.test(opts.newVersion)) {
    throw new Error('Invalid runtime update version'); // i18n-ignore
  }
  if (!SAFE_HEX_SHA256.test(opts.expectedRuntimeSha256) || !existsSync(opts.runtimeArchiveWindowsPath)) {
    throw new Error('Invalid or missing staged runtime archive'); // i18n-ignore
  }
  const actualSha256 = await sha256OfFile(opts.runtimeArchiveWindowsPath);
  if (actualSha256.toLowerCase() !== opts.expectedRuntimeSha256.toLowerCase()) {
    throw new Error('Staged runtime archive SHA-256 mismatch'); // i18n-ignore
  }

  const statePath = join(opts.localAppData, INSTALL_STATE_FILE);
  const record = readInstallRecord(statePath);
  const distroInstallId = await readDistroFile(exec, wslBinary, distroName, '/etc/orqestria-install-id');
  if (!record || !distroInstallId || distroInstallId !== record.installId) {
    throw new WslDistroConflictError(distroName);
  }

  const wslPathRes = await exec(wslBinary, [
    '--distribution', distroName,
    '--user', 'root',
    '--exec', '/usr/bin/wslpath',
    '-u',
    '--',
    opts.runtimeArchiveWindowsPath,
  ], 15_000);
  if (wslPathRes.exitCode !== 0) {
    throw new Error('Failed to translate staged runtime archive path'); // i18n-ignore
  }
  const archiveLinuxPath = normalizeWslText(wslPathRes.stdout).trim();

  // 1. Stage into /opt/orqestria/staging-<version> while existing runtime may still be running
  const stageScript = 'set -eu; rm -rf "/opt/orqestria/staging-$1"; mkdir -p "/opt/orqestria/staging-$1"; tar -xzf "$2" -C "/opt/orqestria/staging-$1"'; // i18n-ignore
  const stageRes = await exec(wslBinary, [
    '--distribution', distroName,
    '--user', 'root',
    '--exec', '/bin/sh',
    '-c',
    stageScript,
    '--',
    opts.newVersion,
    archiveLinuxPath,
  ], 60_000);
  if (stageRes.exitCode !== 0) {
    throw new Error('Failed to extract staged runtime archive'); // i18n-ignore
  }

  // 2. Orderly stop of the running runtime
  await opts.stopRuntime();

  // 3. Atomic swap: current -> previous, staging-<version> -> current
  const activateScript = 'set -eu; activate=1; rm -rf /opt/orqestria/previous; if [ -d /opt/orqestria/current ]; then mv /opt/orqestria/current /opt/orqestria/previous; fi; mv "/opt/orqestria/staging-$1" /opt/orqestria/current'; // i18n-ignore
  const activateRes = await exec(wslBinary, [
    '--distribution', distroName,
    '--user', 'root',
    '--exec', '/bin/sh',
    '-c',
    activateScript,
    '--',
    opts.newVersion,
  ], 30_000);
  if (activateRes.exitCode !== 0) {
    throw new Error('Failed to activate staged runtime'); // i18n-ignore
  }

  // 4. Startup & health verification; rollback to previous release on failure
  try {
    await opts.startAndCheckHealth();
  } catch (err) {
    await opts.stopRuntime().catch(() => undefined);
    const rollbackScript = 'set -eu; rollback=1; rm -rf /opt/orqestria/failed; if [ -d /opt/orqestria/current ]; then mv /opt/orqestria/current /opt/orqestria/failed; fi; if [ -d /opt/orqestria/previous ]; then mv /opt/orqestria/previous /opt/orqestria/current; fi'; // i18n-ignore
    await exec(wslBinary, [
      '--distribution', distroName,
      '--user', 'root',
      '--exec', '/bin/sh',
      '-c',
      rollbackScript,
    ], 30_000).catch(() => undefined);
    await opts.startAndCheckHealth().catch(() => undefined);
    throw err;
  }

  writeInstallRecord(statePath, {
    ...record,
    runtimeVersion: opts.newVersion,
    state: 'ready',
  });
}

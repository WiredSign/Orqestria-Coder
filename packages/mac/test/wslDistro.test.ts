import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkWindowsPrerequisites,
  installWslElevated,
  restartWindows,
  detectActualWindowsArch,
  DISTRO_PROVISION_SCRIPT,
  DISTRO_RUNTIME_INSTALL_SCRIPT,
  ensureDistroRuntime,
  ensureOrqestriaDistro,
  stageWindowsRuntimeUpdate,
  verifyDownloadedWindowsInstaller,
  verifyPrerequisitesAfterInstall,
  WslDistroConflictError,
  type WslCommandCall,
  authenticodeCheckArgs,
} from '../src/wslDistro.ts';

describe('wslDistro prerequisite and dedicated distribution manager', () => {
  const tempDirs: string[] = [];
  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'orq-wsl-distro-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects actual Windows ARM64 host even when running under x64 WoW64 emulation and rejects arch mismatch', async () => {
    expect(
      detectActualWindowsArch({
        processArch: 'x64',
        env: { PROCESSOR_ARCHITECTURE: 'AMD64', PROCESSOR_ARCHITEW6432: 'ARM64' },
      }),
    ).toBe('arm64');

    const res = await checkWindowsPrerequisites({
      expectedArch: 'x64',
      processArch: 'x64',
      env: { PROCESSOR_ARCHITECTURE: 'AMD64', PROCESSOR_ARCHITEW6432: 'ARM64' },
      osRelease: '10.0.22631',
      freeDiskBytes: 20 * 1024 * 1024 * 1024,
      execCommand: async () => ({
        exitCode: 0,
        stdout: 'Default Version: 2\nKernel version: 5.15.153.1\n',
        stderr: '',
      }),
    });

    expect(res.ok).toBe(false);
    expect(res.actualArch).toBe('arm64');
    expect(res.issues).toContain('arch_mismatch');
  });

  it('checks Windows build, disk space, virtualization, WSL2 status (including UTF-16LE output) and requires re-check before reporting success', async () => {
    const preInstall = await checkWindowsPrerequisites({
      expectedArch: 'x64',
      processArch: 'x64',
      env: { PROCESSOR_ARCHITECTURE: 'AMD64' },
      osRelease: '10.0.18363', // Windows 10 1909, before WSL 2 import
      freeDiskBytes: 512 * 1024 * 1024, // 512 MB (< 2 GB minimum)
      execCommand: async () => ({
        exitCode: 1,
        stdout: Buffer.from('Please enable the Virtual Machine Platform Windows feature and ensure virtualization is enabled in the BIOS.\r\nThe requested operation requires a system reboot.', 'utf16le').toString('utf8'),
        stderr: '',
      }),
    });

    expect(preInstall.ok).toBe(false);
    expect(preInstall.issues).toEqual(
      expect.arrayContaining([
        'unsupported_windows_version',
        'insufficient_disk_space',
        'virtualization_disabled',
        'reboot_required',
      ]),
    );
    expect(preInstall.requiresAdmin).toBe(true);
    expect(preInstall.requiresReboot).toBe(true);

    let checks = 0;
    const postInstall = await verifyPrerequisitesAfterInstall({
      expectedArch: 'arm64',
      processArch: 'arm64',
      env: { PROCESSOR_ARCHITECTURE: 'ARM64' },
      osRelease: '10.0.26100',
      freeDiskBytes: 15 * 1024 * 1024 * 1024,
      execCommand: async (binary: string) => {
        if (binary === 'wsl.exe') checks += 1;
        return {
          exitCode: 0,
          stdout: Buffer.from('Default Version: 2\r\nWSL version: 2.3.26.0\r\nKernel version: 5.15.167.4-1\r\n', 'utf16le').toString('utf8'),
          stderr: '',
        };
      },
    });

    expect(checks).toBe(1);
    expect(postInstall.ok).toBe(true);
    expect(postInstall.issues).toEqual([]);
    expect(postInstall.requiresAdmin).toBe(false);
    expect(postInstall.requiresReboot).toBe(false);
  });

  it('accepts Windows 10 from build 19041, where WSL 2 can import a distribution, and rejects older builds', async () => {
    const wslReady = async () => ({ exitCode: 0, stdout: 'Default Version: 2\n', stderr: '' });
    const base = {
      expectedArch: 'x64' as const,
      processArch: 'x64',
      env: { PROCESSOR_ARCHITECTURE: 'AMD64' },
      freeDiskBytes: 20 * 1024 * 1024 * 1024,
      execCommand: wslReady,
    };

    const win10 = await checkWindowsPrerequisites({ ...base, osRelease: '10.0.19045' });
    expect(win10.ok).toBe(true);
    expect(win10.issues).toEqual([]);

    const tooOld = await checkWindowsPrerequisites({ ...base, osRelease: '10.0.18363' });
    expect(tooOld.ok).toBe(false);
    expect(tooOld.issues).toEqual(['unsupported_windows_version']);
  });

  it('decides from the exit code and WSL\'s error code, not from a word in what it printed', async () => {
    const base = {
      expectedArch: 'x64' as const,
      processArch: 'x64',
      env: { PROCESSOR_ARCHITECTURE: 'AMD64', SystemRoot: 'C:\\Windows' },
      osRelease: '10.0.19045',
      freeDiskBytes: 20 * 1024 * 1024 * 1024,
    };
    const wslSays = (exitCode: number, stdout: string, rebootPending = 'False') => async (binary: string) =>
      binary === 'wsl.exe'
        ? { exitCode, stdout, stderr: '' }
        : { exitCode: 0, stdout: `orq-vt True True ${rebootPending}\r\n`, stderr: '' };

    // Windows 10 with the Store WSL whose optional component a pending servicing step holds back:
    // a restart alone never clears it, `wsl --install --no-distribution` as administrator does.
    const componentMissing = await checkWindowsPrerequisites({
      ...base,
      execCommand: wslSays(
        -1,
        'This application requires the Windows Subsystem for Linux Optional Component.\r\nInstall it by running: wsl.exe --install --no-distribution\r\nThe system may need to be restarted so the changes can take effect.\r\nError code: Wsl/WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED\r\n',
        'True',
      ),
    });
    expect(componentMissing.issues).toEqual(['wsl_missing']);
    expect(componentMissing.requiresAdmin).toBe(true);
    expect(componentMissing.diagnostics).toContain('exit -1');
    expect(componentMissing.diagnostics).toContain('WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED');
    expect(componentMissing.diagnostics).toContain('reboot pending True');

    const healthy = await checkWindowsPrerequisites({
      ...base,
      execCommand: wslSays(0, 'Default Version: 2\r\nThe WSL kernel was updated; run wsl --shutdown to restart it.\r\n'),
    });
    expect(healthy.ok).toBe(true);
    expect(healthy.issues).toEqual([]);
  });

  it('flags virtualization turned off in the firmware even when WSL itself reports no problem', async () => {
    const base = {
      expectedArch: 'x64' as const,
      processArch: 'x64',
      env: { PROCESSOR_ARCHITECTURE: 'AMD64', SystemRoot: 'C:\\Windows' },
      osRelease: '10.0.19045',
      freeDiskBytes: 20 * 1024 * 1024 * 1024,
    };
    const machine = (vt: string) => async (binary: string) => ({
      exitCode: 0,
      stdout: binary.endsWith('powershell.exe') ? `orq-vt ${vt}\r\n` : 'Default Version: 2\n',
      stderr: '',
    });

    const off = await checkWindowsPrerequisites({ ...base, execCommand: machine('False False') });
    expect(off.issues).toEqual(['virtualization_disabled']);
    expect(off.ok).toBe(false);

    // A running hypervisor (Hyper-V, WSL) hides the firmware flag, so either one is enough.
    expect((await checkWindowsPrerequisites({ ...base, execCommand: machine('True False') })).ok).toBe(true);
    expect((await checkWindowsPrerequisites({ ...base, execCommand: machine('False True') })).ok).toBe(true);

    // An unreadable answer does not block the start.
    expect((await checkWindowsPrerequisites({ ...base, execCommand: machine('') })).ok).toBe(true);
  });

  it('installs WSL without a distribution through an administrator prompt and reports whether it finished', async () => {
    const calls: WslCommandCall[] = [];
    const exec = (exitCode: number) => async (binary: string, args: string[]) => {
      calls.push({ binary, args });
      return { exitCode, stdout: '', stderr: '' };
    };
    const env = { SystemRoot: 'C:\\Windows' };

    expect(await installWslElevated({ execCommand: exec(0), env })).toBe(true);
    expect(calls[0]!.binary).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    const script = calls[0]!.args.at(-1)!;
    expect(script).toContain("-ArgumentList '--install','--no-distribution'");
    expect(script).toContain('-Verb RunAs');
    expect(script).toContain('-Wait');

    // A declined administrator prompt or a failed install is not success.
    expect(await installWslElevated({ execCommand: exec(1), env })).toBe(false);
    expect(await installWslElevated({ execCommand: async () => { throw new Error('spawn failed'); }, env })).toBe(false);

    calls.length = 0;
    await restartWindows({ execCommand: exec(0), env });
    expect(calls).toEqual([{ binary: 'C:\\Windows\\System32\\shutdown.exe', args: ['/r', '/t', '0'] }]);
  });

  it('verifies rootfs SHA-256 before import, imports dedicated Orqestria distro, writes ownership ID and wsl.conf, and reuses it on restart without touching other distros', async () => {
    const dir = makeTempDir();
    const rootfsPath = join(dir, 'debian13-rootfs.tar');
    const rootfsContent = Buffer.from('fake-debian13-rootfs-archive-content');
    writeFileSync(rootfsPath, rootfsContent);
    const rootfsSha256 = createHash('sha256').update(rootfsContent).digest('hex');

    await expect(
      ensureOrqestriaDistro({
        localAppData: dir,
        arch: 'x64',
        rootfsTarPath: rootfsPath,
        expectedRootfsSha256: '0'.repeat(64),
        runtimeVersion: '0.5.800',
        execCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      }),
    ).rejects.toThrow(/SHA-256/i);

    const calls: WslCommandCall[] = [];
    const virtualFiles = new Map<string, string>();
    let imported = false;

    const execCommand = async (binary: string, args: string[]) => {
      calls.push({ binary, args });
      if (args[0] === '--list' && args[1] === '--quiet') {
        const list = imported ? 'Ubuntu\r\nDebian\r\nOrqestria\r\n' : 'Ubuntu\r\nDebian\r\n';
        return { exitCode: 0, stdout: Buffer.from(list, 'utf16le').toString('utf8'), stderr: '' };
      }
      if (args[0] === '--import') {
        imported = true;
        virtualFiles.set('/etc/orqestria-base-image', 'orqestria-debian13-x64\n');
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === '--terminate' && args[1] === 'Orqestria') {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === '--distribution' && args[1] === 'Orqestria') {
        const execIdx = args.indexOf('--exec');
        const cmd = args.slice(execIdx + 1);
        if (cmd[0] === '/bin/cat' && cmd[1] === '--') {
          const target = cmd[2]!;
          const content = virtualFiles.get(target);
          if (content === undefined) return { exitCode: 1, stdout: '', stderr: 'No such file' };
          return { exitCode: 0, stdout: content, stderr: '' };
        }
        if (cmd[0] === '/bin/sh' && cmd[1] === '-c') {
          // Provisioning script receives '--' ($0), installId ($1), wslConf ($2), machineId ($3), linuxUser ($4)
          const installId = cmd[4]!;
          const wslConf = cmd[5]!;
          const machineId = cmd[6]!;
          virtualFiles.set('/etc/orqestria-install-id', `${installId}\n`);
          virtualFiles.set('/etc/wsl.conf', wslConf);
          virtualFiles.set('/etc/machine-id', `${machineId}\n`);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const first = await ensureOrqestriaDistro({
      localAppData: dir,
      arch: 'x64',
      rootfsTarPath: rootfsPath,
      expectedRootfsSha256: rootfsSha256,
      runtimeVersion: '0.5.800',
      execCommand,
    });

    expect(first.distroName).toBe('Orqestria');
    expect(first.linuxUser).toBe('orqestria');
    expect(first.imported).toBe(true);
    expect(virtualFiles.get('/etc/orqestria-install-id')?.trim()).toBe(first.installId);
    expect(virtualFiles.get('/etc/wsl.conf')).toContain('[interop]\nenabled=false\nappendWindowsPath=false');
    expect(virtualFiles.get('/etc/wsl.conf')).toContain('[user]\ndefault=orqestria');
    // A mobile app's virtual phone needs /dev/kvm, which WSL makes root's at every start.
    expect(virtualFiles.get('/etc/wsl.conf')).toContain('[boot]\ncommand=chown root:orqestria /dev/kvm; chmod 0660 /dev/kvm');
    expect(DISTRO_PROVISION_SCRIPT).toContain('if [ -e /dev/kvm ]; then chown root:"$4" /dev/kvm && chmod 0660 /dev/kvm; fi');
    expect(virtualFiles.get('/etc/machine-id')?.trim()).toMatch(/^[0-9a-f]{32}$/);

    // Verify no global shutdown or unregister or foreign distro commands were run
    for (const c of calls) {
      expect(c.args).not.toContain('--shutdown');
      expect(c.args).not.toContain('--unregister');
      expect(c.args).not.toContain('Ubuntu');
      expect(c.args).not.toContain('Debian');
    }

    // Second launch (restart): reuses existing owned distro without re-importing
    calls.length = 0;
    const second = await ensureOrqestriaDistro({
      localAppData: dir,
      arch: 'x64',
      rootfsTarPath: rootfsPath,
      expectedRootfsSha256: rootfsSha256,
      runtimeVersion: '0.5.800',
      execCommand,
    });

    expect(second.imported).toBe(false);
    expect(second.installId).toBe(first.installId);
    expect(calls.some((c) => c.args[0] === '--import')).toBe(false);
  });

  it('refuses to hijack or overwrite a foreign Orqestria distro and recovers idempotently from an interrupted own import', async () => {
    const dir = makeTempDir();
    const rootfsPath = join(dir, 'debian13-rootfs.tar');
    const rootfsContent = Buffer.from('fake-debian13-rootfs');
    writeFileSync(rootfsPath, rootfsContent);
    const rootfsSha256 = createHash('sha256').update(rootfsContent).digest('hex');

    // Case 1: Foreign distro named Orqestria already registered when no host wsl-install.json exists
    const foreignCalls: WslCommandCall[] = [];
    await expect(
      ensureOrqestriaDistro({
        localAppData: dir,
        arch: 'x64',
        rootfsTarPath: rootfsPath,
        expectedRootfsSha256: rootfsSha256,
        runtimeVersion: '0.5.800',
        execCommand: async (binary, args) => {
          foreignCalls.push({ binary, args });
          if (args[0] === '--list') {
            return { exitCode: 0, stdout: 'Orqestria\n', stderr: '' };
          }
          if (args.includes('/etc/orqestria-install-id')) {
            return { exitCode: 1, stdout: '', stderr: 'No such file' };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      }),
    ).rejects.toBeInstanceOf(WslDistroConflictError);
    expect(foreignCalls.some((c) => c.args[0] === '--import' || c.args[0] === '--unregister')).toBe(false);

    // Case 2: Interrupted own import (wsl-install.json has state='importing' and base image marker matches)
    const stateDir = join(dir, 'Orqestria');
    rmSync(stateDir, { recursive: true, force: true });
    const interruptedInstallId = '11111111-2222-4333-8444-555555555555';
    writeFileSync(
      join(dir, 'wsl-install.json'),
      JSON.stringify({
        distroName: 'Orqestria',
        installId: interruptedInstallId,
        arch: 'arm64',
        rootfsSha256,
        runtimeVersion: '0.5.800',
        state: 'importing',
        createdAt: '2026-10-27T10:00:00.000Z',
      }),
    );

    const virtualFiles = new Map<string, string>([
      ['/etc/orqestria-base-image', 'orqestria-debian13-arm64\n'],
    ]);
    const recoveryCalls: WslCommandCall[] = [];
    const recovered = await ensureOrqestriaDistro({
      localAppData: dir,
      arch: 'arm64',
      rootfsTarPath: rootfsPath,
      expectedRootfsSha256: rootfsSha256,
      runtimeVersion: '0.5.800',
      execCommand: async (binary, args) => {
        recoveryCalls.push({ binary, args });
        if (args[0] === '--list') return { exitCode: 0, stdout: 'Orqestria\n', stderr: '' };
        if (args[0] === '--distribution' && args[1] === 'Orqestria') {
          const execIdx = args.indexOf('--exec');
          const cmd = args.slice(execIdx + 1);
          if (cmd[0] === '/bin/cat' && cmd[1] === '--') {
            const content = virtualFiles.get(cmd[2]!);
            return content !== undefined
              ? { exitCode: 0, stdout: content, stderr: '' }
              : { exitCode: 1, stdout: '', stderr: 'missing' };
          }
          if (cmd[0] === '/bin/sh' && cmd[1] === '-c') {
            virtualFiles.set('/etc/orqestria-install-id', `${cmd[4]!}\n`);
            virtualFiles.set('/etc/wsl.conf', cmd[5]!);
            virtualFiles.set('/etc/machine-id', `${cmd[6]!}\n`);
            return { exitCode: 0, stdout: '', stderr: '' };
          }
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });

    expect(recovered.installId).toBe(interruptedInstallId);
    expect(recovered.imported).toBe(false);
    expect(recoveryCalls.some((c) => c.args[0] === '--import')).toBe(false);
    expect(virtualFiles.get('/etc/orqestria-install-id')?.trim()).toBe(interruptedInstallId);
    const savedState = JSON.parse(readFileSync(join(dir, 'wsl-install.json'), 'utf8')) as { state: string };
    expect(savedState.state).toBe('ready');
  });

  it('prepares an empty /nix of the Linux user at import and for a distribution an earlier version imported, and never installs Nix', async () => {
    const dir = makeTempDir();
    const rootfsPath = join(dir, 'debian13-rootfs.tar');
    writeFileSync(rootfsPath, 'fake-debian13-rootfs');
    const rootfsSha256 = createHash('sha256').update('fake-debian13-rootfs').digest('hex');
    const files = new Map<string, string>();
    const scripts: string[] = [];
    let imported = false;
    const execCommand = async (_binary: string, args: string[]) => {
      const ok = { exitCode: 0, stdout: '', stderr: '' };
      if (args[0] === '--list') return { ...ok, stdout: imported ? 'Orqestria\n' : '' };
      if (args[0] === '--import') {
        imported = true;
        return ok;
      }
      const cmd = args.slice(args.indexOf('--exec') + 1);
      if (cmd[0] === '/bin/cat') {
        const content = files.get(cmd[2]!);
        return content === undefined ? { exitCode: 1, stdout: '', stderr: 'missing' } : { ...ok, stdout: content };
      }
      if (cmd[0] === '/bin/sh') {
        scripts.push(cmd[2]!);
        files.set('/etc/orqestria-install-id', `${cmd[4]!}\n`);
      }
      return ok;
    };
    const ensure = (runtimeVersion: string) => ensureOrqestriaDistro({ localAppData: dir, arch: 'x64', rootfsTarPath: rootfsPath, expectedRootfsSha256: rootfsSha256, runtimeVersion, execCommand });

    await ensure('0.5.800');
    // The same version again provisions nothing; the next version (an update) provisions again, /nix with it.
    await ensure('0.5.800');
    await ensure('0.5.900');
    expect(scripts).toHaveLength(2);
    for (const script of scripts) {
      expect(script).toContain('[ -e /nix ] || install -d -m 0755 -o "$4" -g "$4" /nix');
      expect(script).not.toMatch(/\brm\b|releases\.nixos\.org|nix-(env|store|build)|chown -R/);
    }
  });

  it('gives PowerShell the installer path inside the -Command script, since Windows PowerShell joins trailing arguments into the command and leaves $args empty', () => {
    const path = "C:\\Users\\O'Brien\u2019s\\AppData\\Local\\Temp\\Orqestria-Setup-0.5.2146-x64.exe";
    const args = authenticodeCheckArgs(path);
    expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
    // The script is the last argument: nothing after it for PowerShell to glue on.
    expect(args).toHaveLength(4);
    const script = args[3];
    expect(script).not.toContain('$args');
    // A single-quoted literal, with every kind of single quote PowerShell honours doubled.
    expect(script).toContain("-LiteralPath 'C:\\Users\\O''Brien\u2019\u2019s\\AppData\\Local\\Temp\\Orqestria-Setup-0.5.2146-x64.exe'");
  });

  it('verifies downloaded Windows installer URL, SHA-256 and Authenticode signature and removes invalid installers without falling back to cache', async () => {
    const dir = makeTempDir();
    const installerPath = join(dir, 'Orqestria-Setup-0.5.810-arm64.exe');
    const content = Buffer.from('signed-installer-binary-arm64');
    writeFileSync(installerPath, content);
    const sha256 = createHash('sha256').update(content).digest('hex');

    await expect(
      verifyDownloadedWindowsInstaller({
        downloadUrl: 'https://orqestria.com/download/0.5.810/Orqestria-Setup-0.5.810-x64.exe',
        arch: 'arm64',
        installerPath,
        expectedSha256: sha256,
        verifySignature: async () => 'valid',
      }),
    ).rejects.toThrow(/download URL/i);

    // Signature failure deletes the bad file and rejects
    writeFileSync(installerPath, content);
    await expect(
      verifyDownloadedWindowsInstaller({
        downloadUrl: 'https://orqestria.com/download/0.5.810/Orqestria-Setup-0.5.810-arm64.exe',
        arch: 'arm64',
        installerPath,
        expectedSha256: sha256,
        verifySignature: async () => 'invalid',
      }),
    ).rejects.toThrow(/signature/i);

    writeFileSync(installerPath, content);
    await expect(
      verifyDownloadedWindowsInstaller({
        downloadUrl: 'https://orqestria.com/download/0.5.810/Orqestria-Setup-0.5.810-arm64.exe',
        arch: 'arm64',
        installerPath,
        expectedSha256: sha256,
        verifySignature: async () => 'valid',
      }),
    ).resolves.toEqual({ sha256 });

    // An unsigned build is accepted on its SHA-256 alone; a broken signature never is.
    writeFileSync(installerPath, content);
    await expect(
      verifyDownloadedWindowsInstaller({
        downloadUrl: 'https://orqestria.com/download/0.5.810/Orqestria-Setup-0.5.810-arm64.exe',
        arch: 'arm64',
        installerPath,
        expectedSha256: sha256,
        verifySignature: async () => 'unsigned',
      }),
    ).resolves.toEqual({ sha256 });
  });

  it('stages a Windows runtime update in order (verify -> stop -> swap -> health check) and rolls back to the previous release if health check fails without touching user data', async () => {
    const dir = makeTempDir();
    const installId = '22222222-3333-4444-8555-666666666666';
    writeFileSync(
      join(dir, 'wsl-install.json'),
      JSON.stringify({
        distroName: 'Orqestria',
        installId,
        arch: 'x64',
        rootfsSha256: 'a'.repeat(64),
        runtimeVersion: '0.5.800',
        state: 'ready',
        createdAt: '2026-10-27T10:00:00.000Z',
      }),
    );

    const archivePath = join(dir, 'runtime-0.5.810.tar.gz');
    const archiveBytes = Buffer.from('staged-runtime-bundle-0.5.810');
    writeFileSync(archivePath, archiveBytes);
    const runtimeSha256 = createHash('sha256').update(archiveBytes).digest('hex');

    const steps: string[] = [];
    let activeRelease = '0.5.800';

    // Case 1: New runtime fails startup health check -> rolls back to 0.5.800 and leaves wsl-install.json at 0.5.800
    await expect(
      stageWindowsRuntimeUpdate({
        localAppData: dir,
        distroName: 'Orqestria',
        linuxUser: 'orqestria',
        newVersion: '0.5.810',
        runtimeArchiveWindowsPath: archivePath,
        expectedRuntimeSha256: runtimeSha256,
        stopRuntime: async () => {
          steps.push('stop');
        },
        startAndCheckHealth: async () => {
          steps.push(`start:${activeRelease}`);
          if (activeRelease === '0.5.810') {
            throw new Error('new runtime failed health check');
          }
        },
        execCommand: async (_bin, args) => {
          if (args.includes('/etc/orqestria-install-id')) {
            return { exitCode: 0, stdout: `${installId}\n`, stderr: '' };
          }
          if (args.includes('/usr/bin/wslpath')) {
            return { exitCode: 0, stdout: '/mnt/c/temp/runtime-0.5.810.tar.gz\n', stderr: '' };
          }
          const script = args[args.indexOf('-c') + 1] ?? '';
          if (script.includes('tar -xzf')) {
            steps.push('stage');
          } else if (script.includes('activate=1')) {
            steps.push('swap:0.5.810');
            activeRelease = '0.5.810';
          } else if (script.includes('rollback=1')) {
            steps.push('rollback:0.5.800');
            activeRelease = '0.5.800';
          }
          expect(script).not.toContain('.orqestria');
          expect(script).not.toContain('Projects');
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      }),
    ).rejects.toThrow(/health check/);

    expect(steps).toEqual([
      'stage',
      'stop',
      'swap:0.5.810',
      'start:0.5.810',
      'stop',
      'rollback:0.5.800',
      'start:0.5.800',
    ]);
    expect(activeRelease).toBe('0.5.800');
    expect((JSON.parse(readFileSync(join(dir, 'wsl-install.json'), 'utf8')) as { runtimeVersion: string }).runtimeVersion).toBe('0.5.800');

    // Case 2: New runtime passes startup health check -> commits 0.5.810 in wsl-install.json
    steps.length = 0;
    await stageWindowsRuntimeUpdate({
      localAppData: dir,
      distroName: 'Orqestria',
      linuxUser: 'orqestria',
      newVersion: '0.5.810',
      runtimeArchiveWindowsPath: archivePath,
      expectedRuntimeSha256: runtimeSha256,
      stopRuntime: async () => {
        steps.push('stop');
      },
      startAndCheckHealth: async () => {
        steps.push(`start:${activeRelease}`);
      },
      execCommand: async (_bin, args) => {
        if (args.includes('/etc/orqestria-install-id')) {
          return { exitCode: 0, stdout: `${installId}\n`, stderr: '' };
        }
        if (args.includes('/usr/bin/wslpath')) {
          return { exitCode: 0, stdout: '/mnt/c/temp/runtime-0.5.810.tar.gz\n', stderr: '' };
        }
        const script = args[args.indexOf('-c') + 1] ?? '';
        if (script.includes('tar -xzf')) steps.push('stage');
        else if (script.includes('activate=1')) {
          steps.push('swap:0.5.810');
          activeRelease = '0.5.810';
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    expect(steps).toEqual(['stage', 'stop', 'swap:0.5.810', 'start:0.5.810']);
    expect((JSON.parse(readFileSync(join(dir, 'wsl-install.json'), 'utf8')) as { runtimeVersion: string }).runtimeVersion).toBe('0.5.810');
  });
});

describe('the runtime inside the app\'s WSL distribution', () => {
  const WINDOWS_RUNTIME = 'C:\\Users\\Gábor\\AppData\\Local\\Programs\\Orqestria\\resources\\runtime';
  const LINUX_RUNTIME = '/mnt/c/Users/Gábor/AppData/Local/Programs/Orqestria/resources/runtime';

  /** A distribution whose runtime marker reads `installedVersion` (null: no runtime yet). */
  function fakeDistro(installedVersion: string | null, copyResult = { exitCode: 0, stdout: '', stderr: '' }) {
    const calls: string[][] = [];
    const execCommand = async (_bin: string, args: string[]) => {
      const cmd = args.slice(args.indexOf('--exec') + 1);
      calls.push(cmd);
      if (cmd[0] === '/bin/cat') {
        return installedVersion === null
          ? { exitCode: 1, stdout: '', stderr: 'No such file or directory' }
          : { exitCode: 0, stdout: `${installedVersion}\n`, stderr: '' };
      }
      if (cmd[0] === '/usr/bin/wslpath') return { exitCode: 0, stdout: `${LINUX_RUNTIME}\n`, stderr: '' };
      return copyResult;
    };
    return { calls, execCommand };
  }

  it('copies the installer\'s runtime into a distribution that has none, as root, and marks its version', async () => {
    const { calls, execCommand } = fakeDistro(null);
    const res = await ensureDistroRuntime({ runtimeDirWindowsPath: WINDOWS_RUNTIME, runtimeVersion: '0.5.2074', execCommand });

    expect(res.installed).toBe(true);
    expect(calls.find((c) => c[0] === '/usr/bin/wslpath')).toEqual(['/usr/bin/wslpath', '-u', '--', WINDOWS_RUNTIME]);
    const copy = calls.find((c) => c[0] === '/bin/sh')!;
    expect(copy).toEqual(['/bin/sh', '-c', DISTRO_RUNTIME_INSTALL_SCRIPT, '--', LINUX_RUNTIME, '0.5.2074']);
    // Where the app starts it from (WindowsRuntimeHost's entry path).
    expect(DISTRO_RUNTIME_INSTALL_SCRIPT).toContain('/opt/orqestria/runtime');
  });

  it('replaces the runtime of another version and leaves the same version alone', async () => {
    const older = fakeDistro('0.5.2073');
    expect((await ensureDistroRuntime({ runtimeDirWindowsPath: WINDOWS_RUNTIME, runtimeVersion: '0.5.2074', execCommand: older.execCommand })).installed).toBe(true);
    expect(older.calls.some((c) => c[0] === '/bin/sh')).toBe(true);

    const same = fakeDistro('0.5.2074');
    expect((await ensureDistroRuntime({ runtimeDirWindowsPath: WINDOWS_RUNTIME, runtimeVersion: '0.5.2074', execCommand: same.execCommand })).installed).toBe(false);
    expect(same.calls.some((c) => c[0] === '/bin/sh' || c[0] === '/usr/bin/wslpath')).toBe(false);
  });

  it('fails with the copy\'s own reason', async () => {
    const { execCommand } = fakeDistro(null, { exitCode: 1, stdout: '', stderr: 'cp: error writing: No space left on device\n' });
    await expect(ensureDistroRuntime({ runtimeDirWindowsPath: WINDOWS_RUNTIME, runtimeVersion: '0.5.2074', execCommand }))
      .rejects.toThrow(/No space left on device/);
  });
});

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDesktopTarget,
  LocalRuntimeHost,
  WindowsRuntimeHost,
} from '../src/runtimeHost.ts';
import { DISTRO_RUNTIME_INSTALL_SCRIPT } from '../src/wslDistro.ts';

const fixture = (name: string) => join(import.meta.dirname, 'fixtures', name);
const freePort = () => new Promise<number>((done) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = (s.address() as { port: number }).port;
    s.close(() => done(p));
  });
});

describe('RuntimeHost shared desktop lifecycle contract (Mac + Windows/WSL2)', () => {
  const tempDirs: string[] = [];
  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'orq-runtime-host-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('keeps desktopTarget (win32/x64, win32/arm64, darwin) distinct from runtimePlatform (linux vs darwin)', () => {
    expect(createDesktopTarget('darwin', 'arm64')).toEqual({
      desktopPlatform: 'darwin',
      desktopArch: 'arm64',
      runtimePlatform: 'darwin',
    });
    expect(createDesktopTarget('win32', 'x64')).toEqual({
      desktopPlatform: 'win32',
      desktopArch: 'x64',
      runtimePlatform: 'linux',
    });
    expect(createDesktopTarget('win32', 'arm64')).toEqual({
      desktopPlatform: 'win32',
      desktopArch: 'arm64',
      runtimePlatform: 'linux',
    });
    expect(createDesktopTarget('linux', 'x64')).toEqual({
      desktopPlatform: 'linux',
      desktopArch: 'x64',
      runtimePlatform: 'linux',
    });
  });

  it('LocalRuntimeHost runs the runtime on Linux as on the Mac, telling it which desktop app it is in', async () => {
    const home = makeTempDir();
    const port = await freePort();
    const host = new LocalRuntimeHost({
      platform: 'linux',
      arch: 'x64',
      homeDir: home,
      processEnv: {},
      nodeBinary: process.execPath,
      entryPath: fixture('fakeRuntime.mjs'),
      readLogin: async () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin' }),
    });
    expect(host.target).toEqual({ desktopPlatform: 'linux', desktopArch: 'x64', runtimePlatform: 'linux' });
    await host.prepare();
    expect(host.dataDir).toBe(join(home, '.orqestria'));
    const lines: string[] = [];
    host.on('output', (line: string) => lines.push(line));
    await host.start(port, 10_000);
    try {
      expect(lines).toContain('shell=linux');
    } finally {
      await host.stop();
    }
  });

  it('LocalRuntimeHost starts, reads token from Mac data folder, emits notices/output, and stops cleanly', async () => {
    const home = makeTempDir();
    const dataDir = join(home, '.orqestria');
    const port = await freePort();

    const host = new LocalRuntimeHost({
      platform: 'darwin',
      arch: 'arm64',
      homeDir: home,
      processEnv: { ORQESTRIA_HOME: dataDir },
      nodeBinary: process.execPath,
      entryPath: fixture('fakeRuntime.mjs'),
      readLogin: async () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin' }),
    });

    await host.prepare();
    expect(host.dataDir).toBe(dataDir);
    expect(host.shellStateDir).toBe(dataDir);

    writeFileSync(join(home, 'token-tmp'), 'mac-token-123\n');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'token'), 'mac-token-123\n', { flag: 'w' });
    expect(await host.refreshToken()).toBe('mac-token-123');
    expect(host.cachedToken()).toBe('mac-token-123');

    await host.start(port, 10_000);
    expect(host.hasOwnedRuntime()).toBe(true);
    await host.stop();
    expect(host.hasOwnedRuntime()).toBe(false);
  });

  it('WindowsRuntimeHost ensures dedicated WSL distro, keeps token only in memory (not on Windows disk), and does not stop an attached runtime', async () => {
    const localAppData = makeTempDir();
    const rootfsPath = join(localAppData, 'rootfs.tar');
    const rootfsBytes = Buffer.from('debian13-rootfs');
    writeFileSync(rootfsPath, rootfsBytes);
    const rootfsSha256 = createHash('sha256').update(rootfsBytes).digest('hex');
    const port = await freePort();

    const virtualFiles = new Map<string, string>();
    let distroImported = false;
    const killedPids: string[] = [];
    const runtimeCopies: Array<{ from: string; version: string }> = [];

    const execCommand = async (_bin: string, args: string[]) => {
      if (args[0] === '--status') {
        return { exitCode: 0, stdout: 'Default Version: 2\n', stderr: '' };
      }
      if (args[0] === '--list') {
        return { exitCode: 0, stdout: distroImported ? 'Orqestria\n' : '', stderr: '' };
      }
      if (args[0] === '--import') {
        distroImported = true;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === '--distribution' && args[1] === 'Orqestria') {
        const execIdx = args.indexOf('--exec');
        const cmd = args.slice(execIdx + 1);
        if (cmd[0] === '/bin/cat' && cmd[1] === '--') {
          const target = cmd[2]!;
          if (target === '/home/orqestria/.orqestria/token') {
            return { exitCode: 0, stdout: 'wsl-memory-only-token-777\n', stderr: '' };
          }
          if (target === '/home/orqestria/.orqestria/runtime.lock') {
            return { exitCode: 0, stdout: '55111 1761550000\n', stderr: '' };
          }
          const v = virtualFiles.get(target);
          return v !== undefined ? { exitCode: 0, stdout: v, stderr: '' } : { exitCode: 1, stdout: '', stderr: 'missing' };
        }
        if (cmd[0] === '/usr/bin/wslpath') {
          return { exitCode: 0, stdout: '/mnt/c/Program Files/Orqestria/resources/runtime\n', stderr: '' };
        }
        if (cmd[0] === '/bin/sh' && cmd[2] === DISTRO_RUNTIME_INSTALL_SCRIPT) {
          runtimeCopies.push({ from: cmd[4]!, version: cmd[5]! });
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (cmd[0] === '/bin/sh' && cmd[1] === '-c') {
          virtualFiles.set('/etc/orqestria-install-id', `${cmd[4]!}\n`);
          virtualFiles.set('/etc/wsl.conf', cmd[5]!);
          virtualFiles.set('/etc/machine-id', `${cmd[6]!}\n`);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (cmd[0] === '/bin/kill' && cmd[1] === '-TERM') {
          killedPids.push(cmd[3]!);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const winHost = new WindowsRuntimeHost({
      arch: 'x64',
      localAppData,
      rootfsTarPath: rootfsPath,
      expectedRootfsSha256: rootfsSha256,
      runtimeVersion: '0.5.800',
      runtimeDir: 'C:\\Program Files\\Orqestria\\resources\\runtime',
      // Target paths stay Linux paths; spawnArgsOverride executes the local fixture.
      linuxNodePath: '/usr/bin/node',
      linuxEntryPath: '/opt/orqestria/fakeRuntime.mjs',
      wslBinary: process.execPath,
      execCommand,
      prerequisiteOverrides: {
        processArch: 'x64',
        env: { PROCESSOR_ARCHITECTURE: 'AMD64' },
        osRelease: '10.0.22631',
        freeDiskBytes: 20 * 1024 * 1024 * 1024,
      },
      spawnArgsOverrideForPort: (p) => [
        '-e',
        `const http=require('node:http');const s=http.createServer((q,r)=>{r.writeHead(200);r.end('ok')});s.listen(${p},'127.0.0.1');process.on('SIGTERM',()=>s.close(()=>process.exit(0)));`,
      ],
    });

    await winHost.prepare();
    // The image has no runtime: prepare() copies the installer's into the distribution.
    expect(runtimeCopies).toEqual([{ from: '/mnt/c/Program Files/Orqestria/resources/runtime', version: '0.5.800' }]);
    expect(winHost.target).toEqual({
      desktopPlatform: 'win32',
      desktopArch: 'x64',
      runtimePlatform: 'linux',
    });
    expect(await winHost.refreshToken()).toBe('wsl-memory-only-token-777');
    expect(winHost.cachedToken()).toBe('wsl-memory-only-token-777');

    // When attached (never started an owned runtime), stop() is a no-op and never kills the Linux PID
    expect(winHost.hasOwnedRuntime()).toBe(false);
    await winHost.stop();
    expect(killedPids).toEqual([]);

    // When starting an owned runtime, stop() sends orderly SIGTERM to the owned Linux runtime PID
    await winHost.start(port, 10_000);
    expect(winHost.hasOwnedRuntime()).toBe(true);
    await winHost.stop();
    expect(winHost.hasOwnedRuntime()).toBe(false);
    expect(killedPids).toEqual(['55111']);
  });
});

import { createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WslRuntimeHost,
  readWindowsHostMachineIdentity,
  validateWindowsProjectFolder,
  pickWindowsProjectFolder,
  openWslProjectInExplorer,
  openWslProviderSignIn,
  openWslExternalUrl,
  parseShellMessage,
} from '../src/wslRuntime.ts';

const fixture = (name: string) => join(import.meta.dirname, 'fixtures', name);
const freePort = () => new Promise<number>((done) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = (s.address() as { port: number }).port;
    s.close(() => done(p));
  });
});

const hosts: WslRuntimeHost[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.stop();
});

describe('WslRuntimeHost (Windows -> WSL2 runtime bridge)', () => {
  it('constructs exact wsl.exe argv arrays without shell interpolation and rejects invalid distro/user names', () => {
    expect(() => new WslRuntimeHost({
      distroName: 'Orqestria; rm -rf /',
      linuxUser: 'orqestria',
      linuxNodePath: '/usr/bin/node',
      linuxEntryPath: '/opt/orqestria/server/main.ts',
      linuxDataDir: '/home/orqestria/.orqestria',
      port: 3333,
    })).toThrow(/distroName/i);

    const host = new WslRuntimeHost({
      distroName: 'Orqestria',
      linuxUser: 'orqestria',
      linuxNodePath: '/usr/bin/node',
      linuxEntryPath: '/opt/orqestria/server/main.ts',
      linuxDataDir: '/home/orqestria/.orqestria',
      port: 3333,
    });
    expect(host.buildStartArgs()).toEqual([
      '--distribution', 'Orqestria',
      '--user', 'orqestria',
      '--exec', '/usr/bin/env',
      'PORT=3333',
      'ORQESTRIA_PORT=3333',
      'HOST=127.0.0.1',
      'ORQESTRIA_SHELL=windows',
      'ORQESTRIA_HOME=/home/orqestria/.orqestria',
      'ORQESTRIA_DATA_DIR=/home/orqestria/.orqestria',
      '/usr/bin/node',
      '--disable-warning=ExperimentalWarning',
      '/opt/orqestria/server/main.ts',
      'start',
      '--port',
      '3333',
    ]);
  });

  it('starts the runtime, hears notices, reads the Linux token into memory without logging it, and stops without wsl --shutdown', async () => {
    const port = await freePort();
    const execCalls: Array<{ bin: string; args: string[] }> = [];
    const execCommand = vi.fn(async (bin: string, args: string[]) => {
      execCalls.push({ bin, args });
      if (args.includes('/bin/cat') && args.includes('/home/orqestria/.orqestria/token')) {
        return { exitCode: 0, stdout: '  linux-secret-owner-token-999 \n', stderr: '' };
      }
      if (args.includes('/bin/cat') && args.includes('/home/orqestria/.orqestria/runtime.lock')) {
        return { exitCode: 0, stdout: '42420 1761550000\n', stderr: '' };
      }
      if (args.includes('/usr/bin/wslpath') && args.includes('-u')) {
        return { exitCode: 0, stdout: '/mnt/c/Users/Alice/Project\n', stderr: '' };
      }
      if (args.includes('/usr/bin/wslpath') && args.includes('-w')) {
        return { exitCode: 0, stdout: '\\\\wsl.localhost\\Orqestria\\home\\orqestria\\Projects\\demo\r\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    // Use local node to simulate wsl.exe executing the runtime entry
    const host = new WslRuntimeHost({
      distroName: 'Orqestria',
      linuxUser: 'orqestria',
      // Target paths stay Linux paths; spawnArgsOverride executes the local fixture.
      linuxNodePath: '/usr/bin/node',
      linuxEntryPath: '/opt/orqestria/fakeRuntime.mjs',
      linuxDataDir: '/home/orqestria/.orqestria',
      port,
      wslBinary: process.execPath,
      spawnArgsOverride: [
        '-e',
        `const http=require('node:http');console.log(JSON.stringify({type:'notice',title:'T',body:'B'}));const s=http.createServer((q,r)=>{r.writeHead(200);r.end('ok')});s.listen(${port},'127.0.0.1');process.on('SIGTERM',()=>s.close(()=>process.exit(0)));`,
      ],
      spawnEnvOverride: { ...process.env, ORQESTRIA_SHELL: 'windows' },
      execCommand,
    });
    hosts.push(host);

    const notices: unknown[] = [];
    host.on('notice', (n) => notices.push(n));
    await host.start();
    await new Promise((r) => setTimeout(r, 100));
    expect(notices).toEqual([{ type: 'notice', title: 'T', body: 'B' }]);

    const token = await host.readToken();
    expect(token).toBe('linux-secret-owner-token-999');
    expect(host.output()).not.toContain('linux-secret-owner-token-999');
    expect(execCalls[0]).toEqual({
      bin: process.execPath,
      args: [
        '--distribution', 'Orqestria',
        '--user', 'orqestria',
        '--exec', '/bin/cat',
        '--',
        '/home/orqestria/.orqestria/token',
      ],
    });

    const wslPath = await host.toWslPath('C:\\Users\\Alice\\Project');
    expect(wslPath).toBe('/mnt/c/Users/Alice/Project');
    const winPath = await host.toWindowsPath('/home/orqestria/Projects/demo');
    expect(winPath).toBe('\\\\wsl.localhost\\Orqestria\\home\\orqestria\\Projects\\demo');

    await host.stop();
    // Sends orderly SIGTERM to the Linux runtime PID read from runtime.lock inside WSL
    expect(execCalls).toContainEqual({
      bin: process.execPath,
      args: [
        '--distribution', 'Orqestria',
        '--user', 'orqestria',
        '--exec', '/bin/kill',
        '-TERM',
        '--',
        '42420',
      ],
    });
    // Never issues global wsl --shutdown or wsl --terminate
    for (const call of execCalls) {
      expect(call.args).not.toContain('--shutdown');
      expect(call.args).not.toContain('--terminate');
    }
  });

  it('validates Windows project folders, translates local NTFS paths, and rejects network/OneDrive/drive-root paths', async () => {
    expect(validateWindowsProjectFolder('C:\\Users\\Alice\\Projects\\MyApp', 'Orqestria', {}))
      .toEqual({ ok: true });
    expect(validateWindowsProjectFolder('\\\\wsl.localhost\\Orqestria\\home\\orqestria\\Projects\\MyApp', 'Orqestria', {}))
      .toEqual({ ok: true });
    expect(validateWindowsProjectFolder('C:\\', 'Orqestria', {}))
      .toEqual({ ok: false, reason: 'drive_root_unsupported' });
    expect(validateWindowsProjectFolder('\\\\fileserver\\teamshare\\MyApp', 'Orqestria', {}))
      .toEqual({ ok: false, reason: 'network_share' });
    expect(validateWindowsProjectFolder('\\\\wsl.localhost\\Ubuntu\\home\\alice\\MyApp', 'Orqestria', {}))
      .toEqual({ ok: false, reason: 'network_share' });
    expect(validateWindowsProjectFolder('C:\\Users\\Alice\\OneDrive\\Projects\\MyApp', 'Orqestria', {}))
      .toEqual({ ok: false, reason: 'onedrive_unsupported' });
    expect(validateWindowsProjectFolder('D:\\Sync\\Work\\MyApp', 'Orqestria', { OneDrive: 'D:\\Sync' }))
      .toEqual({ ok: false, reason: 'onedrive_unsupported' });

    const toWslPath = vi.fn(async (winPath: string) => `/mnt/c/${winPath.slice(3).replace(/\\/g, '/')}`);
    const picked = await pickWindowsProjectFolder({
      distroName: 'Orqestria',
      showOpenDialog: async () => ({ canceled: false, filePaths: ['C:\\Users\\Alice\\Repo'] }),
      toWslPath,
    });
    expect(picked).toEqual({
      ok: true,
      canceled: false,
      windowsPath: 'C:\\Users\\Alice\\Repo',
      linuxPath: '/mnt/c/Users/Alice/Repo',
    });

    const rejected = await pickWindowsProjectFolder({
      distroName: 'Orqestria',
      showOpenDialog: async () => ({ canceled: false, filePaths: ['C:\\Users\\Alice\\OneDrive\\Repo'] }),
      toWslPath,
    });
    expect(rejected).toEqual({
      ok: false,
      canceled: false,
      reason: 'onedrive_unsupported',
    });
  });

  it('opens WSL project paths in Explorer, launches validated WSL sign-in scripts, and opens https:// OAuth URLs', async () => {
    const toWindowsPath = vi.fn(async () => '\\\\wsl.localhost\\Orqestria\\home\\orqestria\\Projects\\MyApp');
    const openPath = vi.fn(async () => '');
    expect(await openWslProjectInExplorer('/home/orqestria/Projects/MyApp', { toWindowsPath, openPath }))
      .toBe('\\\\wsl.localhost\\Orqestria\\home\\orqestria\\Projects\\MyApp');
    expect(openPath).toHaveBeenCalledWith('\\\\wsl.localhost\\Orqestria\\home\\orqestria\\Projects\\MyApp');

    const launch = vi.fn(async () => {});
    await openWslProviderSignIn('/home/orqestria/.orqestria/setup/claude-code-sign-in.sh', {
      distroName: 'Orqestria',
      linuxUser: 'orqestria',
      linuxDataDir: '/home/orqestria/.orqestria',
      launch,
    });
    expect(launch).toHaveBeenCalledWith('wsl.exe', [
      '--distribution', 'Orqestria',
      '--user', 'orqestria',
      '--exec', '/bin/bash',
      '-l',
      '--',
      '/home/orqestria/.orqestria/setup/claude-code-sign-in.sh',
    ]);
    await expect(openWslProviderSignIn('/tmp/evil.sh', {
      distroName: 'Orqestria',
      linuxUser: 'orqestria',
      linuxDataDir: '/home/orqestria/.orqestria',
      launch,
    })).rejects.toThrow(/Invalid WSL provider sign-in script path/);

    const openExternal = vi.fn(async () => {});
    await openWslExternalUrl('https://claude.ai/oauth/authorize?client_id=test', { openExternal });
    expect(openExternal).toHaveBeenCalledTimes(1);
    await expect(openWslExternalUrl('file:///C:/Windows/System32/cmd.exe', { openExternal })).rejects.toThrow(/Invalid external OAuth URL/);
    await expect(openWslExternalUrl('http://127.0.0.1:4317/api/token', { openExternal })).rejects.toThrow(/Invalid external OAuth URL/);

    expect(parseShellMessage('{"type":"notice-allow"}')).toEqual({ type: 'notice-allow' });
    expect(parseShellMessage('{"type":"notice-settings"}')).toEqual({ type: 'notice-settings' });
    expect(parseShellMessage('{"type":"open-sign-in","scriptPath":"/home/orqestria/.orqestria/setup/codex-sign-in.sh"}')).toEqual({
      type: 'open-sign-in',
      scriptPath: '/home/orqestria/.orqestria/setup/codex-sign-in.sh',
    });
    expect(parseShellMessage('{"type":"open-external","url":"https://chatgpt.com/auth"}')).toEqual({
      type: 'open-external',
      url: 'https://chatgpt.com/auth',
    });
    expect(parseShellMessage('{"type":"open-folder","path":"/home/orqestria/Projects/MyApp"}')).toEqual({
      type: 'open-folder',
      path: '/home/orqestria/Projects/MyApp',
    });
  });

  it('reads the Windows host MachineGuid and computer name and passes them to the WSL runtime startup argv', async () => {
    const identity = await readWindowsHostMachineIdentity({
      env: { COMPUTERNAME: 'Gabor-Surface-ARM64' },
      execCommand: async (binary, args) => {
        expect(binary).toBe('reg.exe');
        expect(args).toEqual(['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid']);
        return {
          exitCode: 0,
          stdout: '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    12345678-aaaa-bbbb-cccc-0123456789ab\r\n\r\n',
          stderr: '',
        };
      },
    });
    expect(identity).toEqual({
      machineId: '12345678-aaaa-bbbb-cccc-0123456789ab',
      computerName: 'Gabor-Surface-ARM64',
    });

    const host = new WslRuntimeHost({
      distroName: 'Orqestria',
      linuxUser: 'orqestria',
      linuxNodePath: '/usr/bin/node',
      linuxEntryPath: '/opt/orqestria/server/main.js',
      linuxDataDir: '/home/orqestria/.orqestria',
      port: 4317,
      hostMachineId: identity.machineId!,
      hostComputerName: identity.computerName,
    });
    const startArgs = host.buildStartArgs();
    expect(startArgs).toContain('ORQESTRIA_HOST_MACHINE_ID=12345678-aaaa-bbbb-cccc-0123456789ab');
    expect(startArgs).toContain('ORQESTRIA_HOST_COMPUTER_NAME=Gabor-Surface-ARM64');
  });
});

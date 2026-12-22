import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MenuItemConstructorOptions } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shellTexts } from '../src/texts.ts';
import { VIRTUALIZATION_GUIDE_URL } from '../src/wslDistro.ts';

const preloadedTexts = vi.hoisted(() => ({
  byLang: new Map<string, ReturnType<typeof shellTexts>>(),
}));

vi.mock('../src/texts.ts', async (importOriginal) => {
  if (preloadedTexts.byLang.size === 0) {
    const mod = await importOriginal<typeof import('../src/texts.ts')>();
    preloadedTexts.byLang.set('en', mod.shellTexts('en'));
    preloadedTexts.byLang.set('hu', mod.shellTexts('hu'));
    preloadedTexts.byLang.set('de', mod.shellTexts('de'));
  }
  return {
    shellTexts: (lang: string) => preloadedTexts.byLang.get(lang) ?? preloadedTexts.byLang.get('en')!,
  };
});

const fake = vi.hoisted(() => ({
  dir: '',
  loaded: [] as string[],
  appMenu: [] as MenuItemConstructorOptions[],
  trayMenu: [] as MenuItemConstructorOptions[],
  dialog: vi.fn(),
  exit: vi.fn(),
  openPath: vi.fn(async () => ''),
  openExternal: vi.fn(async () => {}),
  ipcListeners: new Map<string, (...args: unknown[]) => void>(),
  downloadedInstallerPath: '',
  verifyInstallerError: null as Error | null,
  verifiedInstallers: [] as Array<{ downloadUrl: string; arch: string; installerPath: string; expectedSha256: string }>,
  updatesResponse: { current: '0.5.990', enabled: true, failed: false, available: false, latest: null } as unknown,
  attached: false,
  healthy: true,
  wslStatusExitCode: 0,
  prereqIssues: null as string[] | null,
  wslInstallOk: true,
  distroError: null as Error | null,
  wslInstalls: 0,
  restarts: 0,
  wslStatusStdout: 'Default Version: 2\n',
  foreignDistro: false,
  imported: false,
  runtimeInstalls: [] as Array<{ runtimeDirWindowsPath: string; runtimeVersion: string }>,
  virtualFiles: new Map<string, string>(),
  killedPids: [] as string[],
  wslOpts: [] as Array<{ extraEnv?: Record<string, string> }>,
  tunnels: [] as Array<{ runtimePort: number; token: string }>,
}));

vi.mock('node:net', async (importOriginal) => {
  const { EventEmitter: EE } = await import('node:events');
  return {
    ...(await importOriginal<typeof import('node:net')>()),
    createServer: () =>
      new (class extends EE {
        listen(_port: number, _host: string, done: () => void) {
          queueMicrotask(done);
          return this;
        }
        close(done: () => void) {
          done();
        }
      })(),
  };
});

vi.mock('electron', async () => {
  const { EventEmitter: EE } = await import('node:events');
  const appEvents = new EE();
  return {
    app: Object.assign(appEvents, {
      whenReady: async () => undefined,
      getLocale: () => 'hu',
      getVersion: () => '0.5.990',
      getAppPath: () => fake.dir,
      getPath: (name: string) => join(fake.dir, name),
      setAboutPanelOptions() {},
      getLoginItemSettings: () => ({ openAtLogin: false }),
      requestSingleInstanceLock: () => true,
      isPackaged: false,
      exit: fake.exit,
    }),
    BrowserWindow: class extends EE {
      webContents = Object.assign(new EE(), {
        mainFrame: { url: 'http://127.0.0.1:4318/' },
        setWindowOpenHandler() {},
        getURL: () => fake.loaded.at(-1) ?? '',
        send() {},
      });
      async loadFile() {}
      async loadURL(url: string) {
        fake.loaded.push(url);
      }
      isDestroyed() {
        return false;
      }
      isVisible() {
        return true;
      }
      setProgressBar() {}
    },
    powerSaveBlocker: { start: () => 1, stop() {}, isStarted: () => false },
    Tray: class extends EE {
      setToolTip() {}
      setContextMenu(menu: MenuItemConstructorOptions[]) {
        fake.trayMenu = menu;
      }
    },
    Notification: class extends EE {
      show() {}
    },
    Menu: {
      buildFromTemplate: (menu: MenuItemConstructorOptions[]) => menu,
      setApplicationMenu: (menu: MenuItemConstructorOptions[]) => {
        fake.appMenu = menu;
      },
    },
    nativeImage: { createFromPath: () => ({ setTemplateImage() {} }) },
    nativeTheme: { themeSource: 'system' },
    session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
    ipcMain: {
      on(channel: string, listener: (...args: unknown[]) => void) {
        fake.ipcListeners.set(channel, listener);
      },
      handle() {},
    },
    dialog: { showMessageBox: fake.dialog },
    shell: { openExternal: fake.openExternal, showItemInFolder() {}, openPath: fake.openPath },
  };
});

vi.mock('../src/portChoice.ts', () => ({
  choosePort: async () => ({ port: 4318, attach: fake.attached }),
}));

vi.mock('../src/wslRuntime.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/wslRuntime.ts')>();
  const { EventEmitter: EE } = await import('node:events');
  return {
    ...actual,
    WslRuntimeHost: class extends EE {
      pid: number | undefined;
      constructor(opts: { extraEnv?: Record<string, string> }) {
        super();
        fake.wslOpts.push(opts);
      }
      async start() {
        this.pid = 7777;
      }
      async stop() {
        if (this.pid !== undefined) fake.killedPids.push('7777');
        this.pid = undefined;
      }
      async readToken() {
        return 'win-wsl-token-abc';
      }
      output() {
        return 'wsl runtime log';
      }
    },
  };
});

vi.mock('../src/browserTunnel.ts', () => ({
  startBrowserTunnel: (o: { runtimePort: number; token: string }) => {
    fake.tunnels.push({ runtimePort: o.runtimePort, token: o.token });
    return { stop: () => undefined };
  },
}));

vi.mock('../src/updateDownload.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/updateDownload.ts')>();
  return {
    ...actual,
    downloadUpdate: async () => fake.downloadedInstallerPath,
  };
});

vi.mock('../src/wslDistro.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/wslDistro.ts')>();
  return {
    ...actual,
    checkWindowsPrerequisites: async () => ({
      ok: fake.wslStatusExitCode === 0,
      actualArch: 'x64' as const,
      issues: fake.wslStatusExitCode === 0 ? [] : (fake.prereqIssues ?? ['wsl_missing']),
      requiresAdmin: fake.wslStatusExitCode !== 0,
      requiresReboot: false,
    }),
    installWslElevated: async () => {
      fake.wslInstalls += 1;
      return fake.wslInstallOk;
    },
    restartWindows: async () => {
      fake.restarts += 1;
    },
    ensureOrqestriaDistro: async () => {
      if (fake.distroError) throw fake.distroError;
      if (fake.foreignDistro) {
        throw new actual.WslDistroConflictError('Orqestria');
      }
      const wasImported = !fake.imported;
      fake.imported = true;
      return {
        distroName: 'Orqestria',
        linuxUser: 'orqestria',
        installDir: join(fake.dir, 'Orqestria', 'wsl'),
        installId: 'owned-install-id',
        imported: wasImported,
      };
    },
    ensureDistroRuntime: async (opts: { runtimeDirWindowsPath: string; runtimeVersion: string }) => {
      fake.runtimeInstalls.push({ runtimeDirWindowsPath: opts.runtimeDirWindowsPath, runtimeVersion: opts.runtimeVersion });
      return { installed: true };
    },
    verifyDownloadedWindowsInstaller: async (opts: {
      downloadUrl: string;
      arch: string;
      installerPath: string;
      expectedSha256: string;
    }) => {
      fake.verifiedInstallers.push(opts);
      if (fake.verifyInstallerError) throw fake.verifyInstallerError;
      return { sha256: opts.expectedSha256 };
    },
  };
});

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  fake.dir = mkdtempSync(join(tmpdir(), 'orq-win-desktop-'));
  mkdirSync(join(fake.dir, 'logs'), { recursive: true });
  mkdirSync(join(fake.dir, 'wsl'), { recursive: true });
  const rootfs = Buffer.from('debian13-rootfs');
  writeFileSync(join(fake.dir, 'wsl', 'rootfs.tar'), rootfs);
  writeFileSync(
    join(fake.dir, 'wsl', 'manifest.json'),
    JSON.stringify({ rootfsSha256: createHash('sha256').update(rootfs).digest('hex') }),
  );
  fake.loaded = [];
  fake.appMenu = [];
  fake.trayMenu = [];
  fake.ipcListeners.clear();
  fake.downloadedInstallerPath = join(fake.dir, 'Orqestria-Setup-0.5.995-x64.exe');
  fake.verifyInstallerError = null;
  fake.verifiedInstallers = [];
  fake.updatesResponse = { current: '0.5.990', enabled: true, failed: false, available: false, latest: null };
  fake.attached = false;
  fake.healthy = true;
  fake.wslStatusExitCode = 0;
  fake.prereqIssues = null;
  fake.wslInstallOk = true;
  fake.distroError = null;
  fake.wslInstalls = 0;
  fake.restarts = 0;
  fake.foreignDistro = false;
  fake.imported = false;
  fake.runtimeInstalls = [];
  fake.killedPids = [];
  fake.wslOpts = [];
  fake.tunnels = [];

  vi.stubGlobal(
    'process',
    new Proxy(process, {
      get: (target, key) => {
        if (key === 'platform') return 'win32';
        if (key === 'arch') return 'x64';
        if (key === 'getSystemVersion') return () => '10.0.22631';
        if (key === 'resourcesPath') return fake.dir;
        if (key === 'env') return { ...target.env, LOCALAPPDATA: fake.dir };
        return Reflect.get(target, key);
      },
    }),
  );

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/api/shell/state')) {
        return Response.json({ locale: 'hu', agents: { running: 0, waiting: 0 } });
      }
      if (url.endsWith('/api/updates') || url.endsWith('/api/updates/check')) {
        return Response.json(fake.updatesResponse);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(fake.dir, { recursive: true, force: true });
});

describe('Windows desktop shell startup and WSL2 lifecycle', () => {
  it('gives the runtime a host channel token and opens the browser tunnel with it', async () => {
    await import('../src/main.ts');
    await vi.waitFor(() => expect(fake.loaded).toEqual(['http://127.0.0.1:4318/']));
    const env = fake.wslOpts.at(-1)!.extraEnv!;
    expect(env.ORQESTRIA_HOST_MCP_CHANNEL_TOKEN).toMatch(/^[\w-]{43}$/);
    expect(env.ORQESTRIA_BROWSER_PROFILE_DIR).toMatch(/Orqestria[\\/]browser-profile$/);
    await vi.waitFor(() => expect(fake.tunnels).toEqual([{ runtimePort: 4318, token: env.ORQESTRIA_HOST_MCP_CHANNEL_TOKEN }]));
  });

  it('hands the installer\'s runtime folder to the Linux environment before it starts the runtime', async () => {
    await import('../src/main.ts');
    await vi.waitFor(() => expect(fake.loaded).toEqual(['http://127.0.0.1:4318/']));
    expect(fake.runtimeInstalls).toHaveLength(1);
    expect(fake.runtimeInstalls[0]!.runtimeDirWindowsPath).toBe(join(fake.dir, 'runtime'));
    expect(fake.runtimeInstalls[0]!.runtimeVersion).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('prompts when WSL2 prerequisites are missing, rechecks on user request, and starts only after recheck passes', async () => {
    fake.wslStatusExitCode = 1;
    fake.dialog.mockImplementationOnce(async () => {
      // User enables WSL2 and clicks "Újraellenőrzés" (response 1)
      fake.wslStatusExitCode = 0;
      return { response: 1 };
    });

    await import('../src/main.ts');
    await vi.waitFor(() => expect(fake.loaded).toEqual(['http://127.0.0.1:4318/']));

    const t = shellTexts('hu');
    expect(fake.dialog).toHaveBeenCalledOnce();
    expect(fake.dialog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        message: t.wslMissingMessage,
        detail: t.wslMissingDetail,
        buttons: [t.wslInstall, t.recheck, t.reportProblem, t.quit],
      }),
    );
  });

  it('installs WSL from the dialog and offers to restart Windows afterwards', async () => {
    fake.wslStatusExitCode = 1;
    fake.dialog
      .mockResolvedValueOnce({ response: 0 }) // Install WSL
      .mockResolvedValueOnce({ response: 0 }); // Restart now

    await import('../src/main.ts');
    await vi.waitFor(() => expect(fake.restarts).toBe(1));

    const t = shellTexts('hu');
    expect(fake.wslInstalls).toBe(1);
    expect(fake.dialog).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ message: t.wslInstalledMessage, buttons: [t.restartNow, t.later] }),
    );
  });

  it('asks again when the WSL install was declined or failed', async () => {
    fake.wslStatusExitCode = 1;
    fake.wslInstallOk = false;
    fake.dialog
      .mockResolvedValueOnce({ response: 0 }) // Install WSL, declined
      .mockResolvedValueOnce({ response: 3 }); // Quit

    await import('../src/main.ts');
    await vi.waitFor(() => expect(fake.exit).toHaveBeenCalledWith(1));

    const t = shellTexts('hu');
    expect(fake.wslInstalls).toBe(1);
    expect(fake.restarts).toBe(0);
    expect(fake.dialog).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ message: t.wslMissingMessage, buttons: [t.wslInstall, t.recheck, t.reportProblem, t.quit] }),
    );
  });

  it.each([
    ['unsupported_windows_version', 'wslWindowsVersionMessage', 'wslWindowsVersionDetail', 2],
    ['virtualization_disabled', 'wslVirtualizationMessage', 'wslVirtualizationDetail', 3],
  ] as const)('names the actual cause when the prerequisite check finds %s', async (issue, messageKey, detailKey, quit) => {
    fake.wslStatusExitCode = 1;
    fake.prereqIssues = [issue];
    fake.dialog.mockResolvedValueOnce({ response: quit }); // Quit

    await import('../src/main.ts');
    await vi.waitFor(() => expect(fake.exit).toHaveBeenCalledWith(1));

    const t = shellTexts('hu');
    expect(fake.dialog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ message: t[messageKey], detail: t[detailKey] }),
    );
  });

  it('opens the virtualization guide from the dialog and asks again', async () => {
    fake.wslStatusExitCode = 1;
    fake.prereqIssues = ['virtualization_disabled'];
    fake.dialog
      .mockResolvedValueOnce({ response: 0 }) // How to turn it on
      .mockResolvedValueOnce({ response: 3 }); // Quit

    await import('../src/main.ts');
    await vi.waitFor(() => expect(fake.exit).toHaveBeenCalledWith(1));

    const t = shellTexts('hu');
    expect(fake.openExternal).toHaveBeenCalledWith(VIRTUALIZATION_GUIDE_URL);
    expect(fake.dialog).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ message: t.wslVirtualizationMessage, buttons: [t.wslVirtualizationGuide, t.recheck, t.reportProblem, t.quit] }),
    );
  });

  it('shows the reason and writes it to the log when preparing the Linux environment fails', async () => {
    fake.distroError = new Error('wsl --import failed (exit 4294967295): Error code: Wsl/Service/RegisterDistro/0x80370102');
    fake.dialog.mockResolvedValueOnce({ response: 2 }); // Quit

    await import('../src/main.ts');
    await vi.waitFor(() => expect(fake.exit).toHaveBeenCalledWith(1));

    const t = shellTexts('hu');
    expect(fake.dialog).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ message: t.startFailed, detail: expect.stringContaining('0x80370102') }));
    expect(readFileSync(join(fake.dir, 'logs', 'orqestria.log'), 'utf8')).toContain('0x80370102');
  });

  it('refuses to start or overwrite when a foreign Orqestria WSL distribution exists', async () => {
    fake.foreignDistro = true;
    fake.dialog.mockResolvedValueOnce({ response: 2 }); // Quit

    await import('../src/main.ts');
    await vi.waitFor(() => expect(fake.exit).toHaveBeenCalledWith(1));

    const t = shellTexts('hu');
    expect(fake.dialog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        message: t.wslConflictMessage,
        buttons: [t.recheck, t.reportProblem, t.quit],
      }),
    );
    expect(fake.loaded).toEqual([]);
  });

  it('downloads, verifies, stops the WSL runtime, and launches the matching Windows architecture installer on update', async () => {
    const sha = 'b'.repeat(64);
    const exeUrl = 'https://orqestria.com/download/0.5.995/Orqestria-Setup-0.5.995-x64.exe';
    fake.updatesResponse = {
      current: '0.5.990',
      enabled: true,
      failed: false,
      available: true,
      latest: {
        version: '0.5.995',
        windows: {
          x64: {
            installer: exeUrl,
            sha256: sha,
            runtimeSha256: sha,
            rootfsSha256: sha,
          },
        },
      },
    };
    fake.dialog.mockResolvedValueOnce({ response: 0 }); // Quit and Open

    await import('../src/main.ts');
    await vi.waitFor(() => expect(fake.loaded).toEqual(['http://127.0.0.1:4318/']));

    const onDownload = fake.ipcListeners.get('download-update');
    expect(onDownload).toBeTypeOf('function');
    onDownload?.({ senderFrame: { url: 'http://127.0.0.1:4318/' } }, exeUrl);

    await vi.waitFor(() => expect(fake.openPath).toHaveBeenCalledWith(fake.downloadedInstallerPath));
    expect(fake.verifiedInstallers).toEqual([
      {
        downloadUrl: exeUrl,
        arch: 'x64',
        installerPath: fake.downloadedInstallerPath,
        expectedSha256: sha,
      },
    ]);
    expect(fake.killedPids).toContain('7777');
    expect(fake.exit).toHaveBeenCalledWith(0);
  });
});

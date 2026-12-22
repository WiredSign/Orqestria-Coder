import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Load the real catalogs during collection, before the timed dynamic desktop launches.
// Otherwise a cold parallel suite can time out while compiling i18n and leak a pending launch.
import '../src/texts.ts';

const fake = vi.hoisted(() => ({
  dir: '', healthy: true, attached: true, occupied: false, failStart: false,
  startGate: null as Promise<void> | null,
  loaded: [] as string[], children: [] as Array<EventEmitter & { pid: number | undefined }>,
  window: null as null | { webContents: EventEmitter & { mainFrame: { url: string } } },
  appEvents: null as EventEmitter | null,
  handlers: new Map<string, (event: unknown) => boolean | Promise<boolean>>(),
  starts: vi.fn(), stops: vi.fn(), dialog: vi.fn(), exit: vi.fn(),
}));

vi.mock('node:net', async () => {
  const { EventEmitter } = await import('node:events');
  return { createServer: () => new class extends EventEmitter {
    listen(_port: number, _host: string, done: () => void) {
      queueMicrotask(() => fake.occupied ? this.emit('error', new Error('occupied')) : done());
      return this;
    }
    close(done: () => void) { done(); }
  }() };
});
vi.mock('../src/runtimeProcess.ts', async () => {
  const { EventEmitter } = await import('node:events');
  return { RuntimeProcess: class extends EventEmitter {
    pid: number | undefined;
    readonly options: unknown;
    constructor(options: unknown) { super(); this.options = options; fake.children.push(this); }
    async start() {
      fake.starts(this.options);
      if (fake.failStart) throw new Error('runtime failed');
      this.pid = 123;
      await fake.startGate;
      fake.healthy = true;
    }
    async stop() { fake.stops(); this.pid = undefined; fake.healthy = false; this.emit('exit', 0); }
    output() { return ''; }
  } };
});
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  fake.appEvents = new EventEmitter();
  return {
    app: Object.assign(fake.appEvents, {
      whenReady: async () => undefined, getLocale: () => 'en', getVersion: () => '0.5.990',
      getAppPath: () => fake.dir, getPath: (name: string) => join(fake.dir, name),
      setAboutPanelOptions() {}, getLoginItemSettings: () => ({ openAtLogin: false }),
      requestSingleInstanceLock: () => true, isPackaged: false, exit: fake.exit,
    }),
    BrowserWindow: class extends EventEmitter {
      webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: 'http://127.0.0.1:4318/' },
        setWindowOpenHandler() {}, getURL: () => fake.loaded.at(-1) ?? '',
      });
      constructor() { super(); fake.window = this; }
      async loadFile() {}
      async loadURL(url: string) { fake.loaded.push(url); }
      isDestroyed() { return false; }
      isVisible() { return true; }
    },
    powerSaveBlocker: { start: () => 1, stop() {}, isStarted: () => false },
    Tray: class extends EventEmitter { setToolTip() {} setContextMenu() {} },
    Notification: class extends EventEmitter { show() {} },
    Menu: { buildFromTemplate: (menu: unknown) => menu, setApplicationMenu() {} },
    nativeImage: { createFromPath: () => ({ setTemplateImage() {} }) },
    nativeTheme: { themeSource: 'system' },
    session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
    ipcMain: { on() {}, handle: (name: string, handler: (event: unknown) => boolean | Promise<boolean>) => fake.handlers.set(name, handler) },
    dialog: { showMessageBox: fake.dialog },
    shell: { openExternal() {}, showItemInFolder() {} },
  };
});
vi.mock('../src/portChoice.ts', () => ({ choosePort: async () => ({ port: 4318, attach: fake.attached }) }));
vi.mock('../src/loginEnv.ts', () => ({ readLoginEnv: async () => ({}), runtimeEnv: () => ({}) }));
// The start sound's own hidden window is not this flow's.
vi.mock('../src/startSound.ts', () => ({ playStartSound() {} }));
vi.mock('../src/dataFolder.ts', () => ({ dataFolder: () => fake.dir }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
  fake.dir = mkdtempSync(join(tmpdir(), 'orq-recovery-flow-'));
  mkdirSync(join(fake.dir, 'logs'));
  writeFileSync(join(fake.dir, 'token'), 'test-token');
  fake.healthy = true; fake.attached = true; fake.occupied = false; fake.failStart = false;
  fake.startGate = null;
  fake.loaded = []; fake.children = []; fake.window = null; fake.handlers.clear();
  fake.dialog.mockResolvedValue({ response: 1 });
  vi.stubGlobal('process', new Proxy(process, { get: (target, key) => key === 'platform' ? 'darwin' : key === 'getSystemVersion' ? () => '15.0' : key === 'resourcesPath' ? fake.dir : Reflect.get(target, key) }));
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/api/shell/state')) {
      if (!fake.healthy) throw new Error('connection refused');
      return Response.json({ locale: 'en', agents: { running: 0, waiting: 0 } });
    }
    if (url.endsWith('/api/updates')) return Response.json({ current: '0.5.990', enabled: true, failed: false, available: false, latest: null });
    throw new Error(`Unexpected request: ${url}`);
  }));
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rmSync(fake.dir, { recursive: true, force: true });
});

async function start() {
  await import('../src/main.ts');
  await vi.waitFor(() => expect(fake.loaded).toEqual(['http://127.0.0.1:4318/']));
}
function request() {
  const sender = fake.window!.webContents;
  return fake.handlers.get('recover-runtime')!({ sender, senderFrame: sender.mainFrame });
}

describe('desktop recovery integration', () => {
  it('waits for the first launch when navigation and recovery arrive during startup', async () => {
    fake.attached = false;
    fake.healthy = false;
    let finishStart!: () => void;
    fake.startGate = new Promise<void>((resolve) => { finishStart = resolve; });
    await import('../src/main.ts');
    await vi.waitFor(() => expect(fake.starts).toHaveBeenCalledTimes(1));
    fake.window!.webContents.emit('did-fail-load', {}, -102, 'connection refused', 'http://127.0.0.1:4318/', true);
    const result = request();
    await vi.advanceTimersByTimeAsync(3000);
    expect(fake.stops).not.toHaveBeenCalled();
    expect(fake.starts).toHaveBeenCalledTimes(1);
    finishStart();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toBe(true);
    expect(fake.starts).toHaveBeenCalledTimes(1);
    expect(fake.dialog).not.toHaveBeenCalled();
  });

  it('recovers an attached runtime through trusted IPC without replacing the loaded page', async () => {
    await start();
    fake.healthy = false;
    const result = request();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toBe(true);
    expect(fake.starts).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ port: 4318, healthTimeoutMs: 15_000 }));
    expect(fake.loaded).toEqual(['http://127.0.0.1:4318/']);
    expect(fake.dialog).not.toHaveBeenCalled();
  });

  it('refuses another window, an iframe and a foreign page', async () => {
    await start();
    fake.healthy = false;
    const sender = fake.window!.webContents;
    const handler = fake.handlers.get('recover-runtime')!;
    expect(await handler({ sender: {}, senderFrame: sender.mainFrame })).toBe(false);
    expect(await handler({ sender, senderFrame: { url: sender.mainFrame.url } })).toBe(false);
    sender.mainFrame.url = 'https://example.com/';
    expect(await request()).toBe(false);
    expect(fake.starts).not.toHaveBeenCalled();
  });

  it('detects a disappeared attached runtime without a renderer request', async () => {
    await start();
    fake.healthy = false;
    await vi.advanceTimersByTimeAsync(11_000);
    expect(fake.starts).toHaveBeenCalledTimes(1);
    expect(fake.loaded).toHaveLength(1);
  });

  it('leaves a foreign process on the chosen port untouched', async () => {
    await start();
    fake.healthy = false;
    fake.occupied = true;
    const result = request();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toBe(false);
    expect(fake.starts).not.toHaveBeenCalled();
    expect(fake.stops).not.toHaveBeenCalled();
  });

  it('does not restart after the person quits during recovery', async () => {
    await start();
    fake.healthy = false;
    const result = request();
    fake.appEvents!.emit('before-quit', { preventDefault() {} });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toBe(false);
    expect(fake.exit).toHaveBeenCalledWith(0);
    expect(fake.starts).not.toHaveBeenCalled();
  });

  it('automatically recovers its own unexpected child exit without showing a dialog', async () => {
    fake.attached = false;
    await start();
    fake.healthy = false;
    const child = fake.children[0]!;
    child.pid = undefined;
    child.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.starts).toHaveBeenCalledTimes(2);
    expect(fake.loaded).toHaveLength(1);
    expect(fake.dialog).not.toHaveBeenCalled();
  });

  it('returns failure after two starts and keeps polling without another start or a quit dialog', async () => {
    await start();
    fake.healthy = false;
    fake.failStart = true;
    const result = request();
    await vi.advanceTimersByTimeAsync(1500);
    expect(await result).toBe(false);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(fake.starts).toHaveBeenCalledTimes(2);
    expect(fake.loaded).toHaveLength(1);
    expect(fake.dialog).not.toHaveBeenCalled();
    expect(fake.exit).not.toHaveBeenCalled();
  });
});

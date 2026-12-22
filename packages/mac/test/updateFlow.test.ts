import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MenuItemConstructorOptions } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shellTexts } from '../src/texts.ts';

const fake = vi.hoisted(() => ({
  dir: '',
  loaded: '',
  files: [] as string[],
  activity: null as unknown,
  appMenu: [] as MenuItemConstructorOptions[],
  trayMenu: [] as MenuItemConstructorOptions[],
  notices: [] as EventEmitter[],
  appEvents: null as EventEmitter | null,
  ipc: new Map<string, (event: { senderFrame: { url: string } }, url: string) => void>(),
  dialog: vi.fn(),
  openExternal: vi.fn(),
  openPath: vi.fn(),
}));

// Only the desktop boundary is fake: menus, update parsing, checks and the DMG writer are real.
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  fake.appEvents = new EventEmitter();
  return {
    app: Object.assign(fake.appEvents, {
      whenReady: async () => undefined,
      getLocale: () => 'en',
      getVersion: () => '0.5.841',
      getAppPath: () => fake.dir,
      getPath: (name: string) => join(fake.dir, name),
      setAboutPanelOptions: vi.fn(),
      getLoginItemSettings: () => ({ openAtLogin: false }),
      requestSingleInstanceLock: () => true,
      isPackaged: false,
      exit: vi.fn(),
    }),
    BrowserWindow: class extends EventEmitter {
      webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler: vi.fn(),
        getURL: () => fake.loaded,
        send: vi.fn(),
      });
      async loadFile(file: string) { fake.files.push(file); }
      async loadURL(url: string) { fake.loaded = url; }
      isDestroyed() { return false; }
      isVisible() { return true; }
      setProgressBar() {}
      setMenuBarVisibility() {}
      show() {}
      focus() {}
    },
    powerSaveBlocker: { start: () => 1, stop() {}, isStarted: () => false },
    Tray: class extends EventEmitter {
      setToolTip() {}
      setContextMenu(menu: MenuItemConstructorOptions[]) { fake.trayMenu = menu; }
    },
    Notification: class extends EventEmitter {
      constructor() { super(); fake.notices.push(this); }
      show() {}
    },
    Menu: {
      buildFromTemplate: (menu: MenuItemConstructorOptions[]) => menu,
      setApplicationMenu: (menu: MenuItemConstructorOptions[]) => { fake.appMenu = menu; },
    },
    nativeImage: { createFromPath: () => ({ setTemplateImage() {} }) },
    nativeTheme: { themeSource: 'system' },
    session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
    ipcMain: { on: (name: string, callback: (event: { senderFrame: { url: string } }, url: string) => void) => fake.ipc.set(name, callback), handle: vi.fn() },
    dialog: { showMessageBox: fake.dialog },
    shell: { openExternal: fake.openExternal, openPath: fake.openPath },
  };
});
vi.mock('../src/portChoice.ts', () => ({ choosePort: async () => ({ port: 4318, attach: true }) }));
vi.mock('../src/loginEnv.ts', () => ({ readLoginEnv: async () => ({}), runtimeEnv: () => ({}) }));
// The start sound's own hidden window is not this flow's.
vi.mock('../src/startSound.ts', () => ({ playStartSound() {} }));
vi.mock('../src/dataFolder.ts', () => ({ dataFolder: () => fake.dir }));

const OLD = '0.5.882';
const NEW = '0.5.900';
const dmgUrl = (version: string) => `https://orqestria.com/download/${version}/Orqestria-${version}-test.dmg`;
const state = (version: string | null = OLD, extra: Record<string, unknown> = {}) => ({
  current: '0.5.841', enabled: true, failed: false, available: version !== null,
  latest: version ? { version, mac: { dmg: dmgUrl(version) } } : null,
  ...extra,
});
const t = shellTexts('en');
let cached: ReturnType<typeof state>;
let checked: ReturnType<typeof state> | Error | Promise<ReturnType<typeof state>>;
let manifest: Record<string, unknown> | Error;
let requests: Array<{ url: string; method: string }>;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
  fake.dir = mkdtempSync(join(tmpdir(), 'orq-update-flow-'));
  for (const name of ['downloads', 'logs', 'userData']) mkdirSync(join(fake.dir, name));
  writeFileSync(join(fake.dir, 'token'), 'test-token');
  fake.loaded = '';
  fake.files = [];
  fake.appMenu = [];
  fake.trayMenu = [];
  fake.ipc.clear();
  fake.notices = [];
  fake.appEvents?.removeAllListeners();
  fake.dialog.mockResolvedValue({ response: 1 });
  cached = state();
  checked = state(NEW);
  manifest = { version: NEW, mac: { dmg: dmgUrl(NEW) } };
  requests = [];
  fake.activity = null;
  vi.stubGlobal('process', new Proxy(process, { get: (target, key) => key === 'platform' ? 'darwin' : key === 'getSystemVersion' ? () => '15.0' : Reflect.get(target, key) }));
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? 'GET' });
    if (url.endsWith('/api/shell/activity')) return fake.activity ? Response.json(fake.activity) : new Response('', { status: 503 });
    if (url.endsWith('/api/shell/state')) return Response.json({ locale: 'en', agents: { running: 0, waiting: 0 } });
    if (url.endsWith('/api/updates/check')) {
      const result = await checked;
      if (result instanceof Error) throw result;
      return Response.json(result);
    }
    if (url.endsWith('/api/updates')) return Response.json(cached);
    if (url.endsWith('/updates/latest.json')) {
      if (manifest instanceof Error) throw manifest;
      return Response.json(manifest);
    }
    if (url.endsWith('.dmg')) return new Response(`DMG from ${url}`);
    throw new Error(`Unexpected request: ${url}`);
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rmSync(fake.dir, { recursive: true, force: true });
});

async function start() {
  await import('../src/main.ts');
  await vi.waitFor(() => expect(fake.loaded).toBe('http://127.0.0.1:4318/'));
  requests = [];
}

type Entry = 'menu' | 'tray' | 'renderer';
function click(entry: Entry) {
  if (entry === 'renderer') {
    fake.ipc.get('download-update')!({ senderFrame: { url: 'http://127.0.0.1:4318/#/system' } }, dmgUrl(OLD));
  } else if (entry === 'menu') {
    const submenu = fake.appMenu[0]!.submenu as MenuItemConstructorOptions[];
    (submenu[3]!.click as () => void)();
  } else {
    const item = fake.trayMenu.find((item) => item.label === t.menu.downloadUpdate(OLD));
    expect(item).toBeDefined();
    (item!.click as () => void)();
  }
}

function dialogs() {
  return fake.dialog.mock.calls.map((args) => args.at(-1) as { message: string });
}

async function expectDownloaded(version: string) {
  await vi.waitFor(() => expect(dialogs()).toContainEqual(expect.objectContaining({ message: t.updateReadyMessage })));
  const files = readdirSync(join(fake.dir, 'downloads'));
  expect(files).toEqual([`Orqestria-${version}-test.dmg`]);
  expect(readFileSync(join(fake.dir, 'downloads', files[0]!), 'utf8')).toBe(`DMG from ${dmgUrl(version)}`);
}

async function expectStopped(message: string) {
  await vi.waitFor(() => expect(dialogs()).toContainEqual(expect.objectContaining({ message })));
  expect(requests.filter(({ url }) => url.endsWith('.dmg'))).toEqual([]);
  expect(readdirSync(join(fake.dir, 'downloads'))).toEqual([]);
}

describe('checking again at the Mac download boundary', () => {
  it.each<Entry>(['menu', 'tray', 'renderer'])('replaces the stale %s offer with the freshly checked release', async (entry) => {
    await start();
    click(entry);
    await expectDownloaded(NEW);
    expect(requests).toEqual([
      { url: 'http://127.0.0.1:4318/api/updates/check', method: 'POST' },
      { url: dmgUrl(NEW), method: 'GET' },
    ]);
  });

  it('does not download an available cached release when the fresh check failed', async () => {
    checked = state(OLD, { failed: true });
    await start();
    click('renderer');
    await expectStopped(t.updateUnreachable);
    expect(fake.openExternal).not.toHaveBeenCalled();
  });

  it('does not bypass runtime eligibility when the runtime cannot answer', async () => {
    checked = new Error('Runtime unreachable');
    await start();
    click('renderer');
    await expectStopped(t.updateUnreachable);
    expect(requests.map(({ url }) => url)).toEqual(['http://127.0.0.1:4318/api/updates/check']);
  });

  it('allows another click to check again after a failed attempt', async () => {
    checked = new Error('Temporary outage');
    await start();
    click('renderer');
    await expectStopped(t.updateUnreachable);
    checked = state(NEW);
    click('renderer');
    await expectDownloaded(NEW);
    expect(requests.filter(({ method }) => method === 'POST')).toHaveLength(2);
  });

  it('checks the app manifest when the fresh runtime response explicitly disables its checker', async () => {
    checked = state(null, { enabled: false });
    await start();
    click('renderer');
    await expectDownloaded(NEW);
    expect(requests).toEqual([
      { url: 'http://127.0.0.1:4318/api/updates/check', method: 'POST' },
      { url: 'https://orqestria.com/updates/latest.json', method: 'GET' },
      { url: dmgUrl(NEW), method: 'GET' },
    ]);
  });

  it('does not reuse the previous offer when the app manifest check fails', async () => {
    checked = state(null, { enabled: false });
    manifest = new Error('Manifest unreachable');
    await start();
    click('renderer');
    await expectStopped(t.updateUnreachable);
  });

  it('downloads nothing when the latest runtime check says the installed version is current', async () => {
    checked = state(null);
    await start();
    click('renderer');
    await expectStopped(t.updateLatest);
  });

  it('downloads nothing when the own manifest version equals the installed version', async () => {
    checked = state(null, { enabled: false });
    manifest = { version: '0.5.841', mac: { dmg: dmgUrl('0.5.841') } };
    await start();
    click('renderer');
    await expectStopped(t.updateLatest);
  });

  it('uses the fresh renewal requirement instead of downloading the previously covered release', async () => {
    const renew = 'https://orqestria.com/price?renew=latest';
    checked = state(NEW, { covered: false, renewUrl: renew });
    await start();
    click('renderer');
    await vi.waitFor(() => expect(fake.openExternal).toHaveBeenCalledWith(renew));
    expect(requests.filter(({ url }) => url.endsWith('.dmg'))).toEqual([]);
    expect(readdirSync(join(fake.dir, 'downloads'))).toEqual([]);
  });

  it('rejects an untrusted DMG URL returned by a successful fresh check', async () => {
    checked = state(NEW, { latest: { version: NEW, mac: { dmg: 'https://other.example/Orqestria.dmg' } } });
    await start();
    click('renderer');
    await expectStopped(t.updateFailed);
    expect(fake.openExternal).not.toHaveBeenCalled();
  });

  it('offers Report a Problem under a failed update, and opens the report window when chosen', async () => {
    checked = state(NEW, { latest: { version: NEW, mac: { dmg: 'https://other.example/Orqestria.dmg' } } });
    fake.dialog.mockResolvedValue({ response: 1 });
    await start();
    click('renderer');
    await expectStopped(t.updateFailed);
    expect(dialogs()).toContainEqual(expect.objectContaining({ message: t.updateFailed, buttons: [t.ok, t.reportProblem] }));
    await vi.waitFor(() => expect(fake.files.some((file) => file.endsWith('problemReport.html'))).toBe(true));
  });

  it('closes a failed update with OK, without a report window', async () => {
    checked = state(NEW, { latest: { version: NEW, mac: { dmg: 'https://other.example/Orqestria.dmg' } } });
    fake.dialog.mockResolvedValue({ response: 0 });
    await start();
    click('renderer');
    await expectStopped(t.updateFailed);
    expect(fake.files.some((file) => file.endsWith('problemReport.html'))).toBe(false);
  });

  it('rechecks after a download dialog has been open while a newer release appears', async () => {
    cached = state(null);
    checked = state(OLD);
    let answer!: (reply: { response: number }) => void;
    fake.dialog.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await start();
    click('menu');
    await vi.waitFor(() => expect(dialogs()).toContainEqual(expect.objectContaining({ message: t.updateAvailable(OLD) })));
    checked = state(NEW);
    answer({ response: 0 });
    await expectDownloaded(NEW);
    expect(requests).toEqual([
      { url: 'http://127.0.0.1:4318/api/updates/check', method: 'POST' },
      { url: 'http://127.0.0.1:4318/api/updates/check', method: 'POST' },
      { url: dmgUrl(NEW), method: 'GET' },
    ]);
  });

  it('checks again when a previously displayed update notification is clicked', async () => {
    cached = state(null, { enabled: false });
    checked = state(null, { enabled: false });
    manifest = { version: OLD, mac: { dmg: dmgUrl(OLD) } };
    await start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fake.notices).toHaveLength(1);
    requests = [];
    manifest = { version: NEW, mac: { dmg: dmgUrl(NEW) } };
    fake.notices[0]!.emit('click');
    await expectDownloaded(NEW);
    expect(requests.map(({ url }) => url)).toEqual([
      'http://127.0.0.1:4318/api/updates/check',
      'https://orqestria.com/updates/latest.json',
      dmgUrl(NEW),
    ]);
  });

  it('ignores a second click while the fresh check is still running', async () => {
    let answer!: (reply: ReturnType<typeof state>) => void;
    checked = new Promise((resolve) => { answer = resolve; });
    await start();
    click('renderer');
    click('renderer');
    expect(requests).toEqual([{ url: 'http://127.0.0.1:4318/api/updates/check', method: 'POST' }]);
    answer(state(NEW));
    await expectDownloaded(NEW);
    expect(requests.filter(({ url }) => url.endsWith('.dmg'))).toHaveLength(1);
  });
});


it('refreshes task activity in the desktop menu and clears it when the runtime is unavailable', async () => {
  fake.activity = { projects: [{ id: 'p', name: 'Project' }], running: [{ id: 't', title: 'Task', projectId: 'p', projectName: 'Project', reason: null }], waiting: [], browsers: [] };
  await start();
  expect(fake.trayMenu.map(item => item.label)).toContain('Project — Task');
  fake.activity = null;
  await vi.advanceTimersByTimeAsync(5000);
  expect(fake.trayMenu.map(item => item.label)).not.toContain('Project — Task');
  expect(fake.trayMenu.map(item => item.label)).toContain(t.activity.unavailable);
});

/**
 * Native app windows on macOS: what Orqestria needs to see and drive an app it started itself (a
 * launch service of kind `app`). It runs Orqestria's small helper (native/macos/AppHelper.swift),
 * which lists the windows of given processes, reads their accessibility tree and posts mouse and
 * keyboard events to those processes only, never to the frontmost app or the person's cursor.
 *
 * - The release ships the helper next to its Node (Contents/Resources/app-helper); a checkout
 *   builds it once with `swiftc` into `<home>/bin`, keyed by the source's hash.
 * - Seeing a window's pixels needs Screen Recording, driving it needs Accessibility; macOS asks the
 *   person for both, for Orqestria. Without them a call fails with what to allow, never silently.
 * - On Linux (and in Windows' WSL distribution) linuxApps.ts does the same with X11 tools; on native Windows every call
 *   says there is no helper.
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import { createLinuxApps } from './linuxApps.ts';

export interface AppWindow { id: number; pid: number; title: string; x: number; y: number; width: number; height: number }
export interface AppNode { id: string; depth: number; role: string; title?: string; value?: string; x?: number; y?: number; width?: number; height?: number; enabled?: boolean }
export interface AppAccess { accessibility: boolean; screen: boolean }
export type ClickKind = 'left' | 'right' | 'double';

export interface NativeApps {
  /** Whether Orqestria may see (screen) and drive (accessibility) app windows; `prompt` lets macOS ask the person. */
  access(prompt?: boolean): Promise<AppAccess>;
  /** The windows on screen of every process in the process group `pgid`. */
  windows(pgid: number): Promise<AppWindow[]>;
  /**
   * The command that runs a program as its own owner for macOS privacy (the helper's `own`), to put before its argv;
   * null where there is no such thing (another platform, no helper).
   */
  ownLauncher(): Promise<string[] | null>;
  /**
   * The X display a window goes to on Linux: the person's when they will see it (`shown`), a virtual one of Orqestria's
   * otherwise; null where windows need no display (macOS).
   */
  display(shown: boolean): Promise<string | null>;
  /** A PNG of the window. */
  screenshot(windowId: number): Promise<Buffer>;
  tree(pid: number, maxNodes?: number): Promise<AppNode[]>;
  press(pid: number, elementId: string): Promise<void>;
  /** `window`: the CGWindowID the events are for, so an app in the background takes them too. */
  click(pid: number, x: number, y: number, kind: ClickKind, focus: boolean, window?: number): Promise<void>;
  scroll(pid: number, x: number, y: number, dy: number, window?: number): Promise<void>;
  type(pid: number, text: string): Promise<void>;
  key(pid: number, combo: string): Promise<void>;
  /** Brings the app to the front: it takes the person's focus, so only on request. */
  focus(pid: number): Promise<void>;
}

type Run = (binary: string, args: string[], timeoutMs: number) => Promise<{ code: number | null; stdout: string; stderr: string }>;

const run: Run = (binary, args, timeoutMs) => new Promise((resolve) => {
  execFile(binary, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
    const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : null) : 0;
    resolve({ code, stdout, stderr });
  });
});

const SOURCE = fileURLToPath(new URL('../../native/macos/AppHelper.swift', import.meta.url));
const HELPER = 'orqestria-app-helper';
const CALL_MS = 30_000;
const BUILD_MS = 300_000;

/** The helper the release ships beside its Node, or null in a checkout. */
function shippedHelper(execPath: string): string | null {
  const path = join(dirname(execPath), '..', 'app-helper', HELPER);
  return existsSync(path) ? path : null;
}

export function createNativeApps(o: { home: string; platform?: NodeJS.Platform; execPath?: string; run?: Run; source?: string }): NativeApps {
  const platform = o.platform ?? process.platform;
  if (platform === 'linux') return createLinuxApps({});
  const exec = o.run ?? run;
  const source = o.source ?? SOURCE;
  let building: Promise<string> | null = null;

  const helper = (): Promise<string> => {
    if (platform !== 'darwin') return Promise.reject(new DomainError('conflict', m.srv_launch_app_unsupported()));
    const shipped = shippedHelper(o.execPath ?? process.execPath);
    if (shipped) return Promise.resolve(shipped);
    building ??= (async () => {
      if (!existsSync(source)) throw new DomainError('conflict', m.srv_launch_app_helper_missing());
      const hash = createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 16);
      const binary = join(o.home, 'bin', `${HELPER}-${hash}`);
      if (existsSync(binary)) return binary;
      mkdirSync(dirname(binary), { recursive: true });
      const partial = `${binary}.${randomUUID().slice(0, 8)}.partial`;
      const built = await exec('xcrun', ['swiftc', '-O', '-o', partial, source], BUILD_MS);
      if (built.code !== 0 || !existsSync(partial)) {
        rmSync(partial, { force: true });
        console.error('native apps: could not build the helper', built.stderr.slice(-2000));
        throw new DomainError('conflict', m.srv_launch_app_helper_missing());
      }
      renameSync(partial, binary);
      return binary;
    })();
    // A failed build is tried again on the next call (the tools may have been installed since).
    building.catch(() => { building = null; });
    return building;
  };

  const call = async (args: string[]): Promise<Record<string, unknown>> => {
    const result = await exec(await helper(), args, CALL_MS);
    if (result.code === 0) return JSON.parse(result.stdout) as Record<string, unknown>;
    let failure: { error?: string; detail?: string } = {};
    try { failure = JSON.parse(result.stderr.trim().split('\n').at(-1) ?? '{}') as typeof failure; } catch { /* Not the helper's own words. */ }
    if (failure.error === 'no_accessibility') throw new DomainError('forbidden', m.srv_launch_app_no_accessibility());
    if (failure.error === 'no_element') throw new DomainError('not_found', m.srv_launch_app_no_element({ id: failure.detail ?? '' }));
    if (failure.error === 'unknown_key') throw new DomainError('validation_error', m.srv_launch_app_unknown_key({ combo: failure.detail ?? '' }));
    throw new DomainError('conflict', m.srv_launch_app_failed({ detail: (failure.error ?? result.stderr.trim()).slice(0, 300) || String(result.code) }));
  };

  /** The processes of a group, its leader first. */
  const members = async (pgid: number): Promise<number[]> => {
    const listed = await exec('/usr/bin/pgrep', ['-g', String(pgid)], CALL_MS);
    const pids = listed.stdout.split('\n').map((line) => Number(line.trim())).filter((pid) => Number.isInteger(pid) && pid > 0);
    return [pgid, ...pids.filter((pid) => pid !== pgid)];
  };

  const ok = async (args: string[]): Promise<void> => { await call(args); };

  return {
    access: async (prompt = false) => await call(['access', ...(prompt ? ['--prompt'] : [])]) as unknown as AppAccess,
    ownLauncher: async () => await helper().then((binary) => [binary, 'own'], () => null),
    display: async () => null,
    windows: async (pgid) => (await call(['windows', ...(await members(pgid)).map(String)])).windows as AppWindow[],
    screenshot: async (windowId) => {
      const { screen } = await call(['access']) as unknown as AppAccess;
      // Without the permission macOS gives the desktop picture instead of the window, without an error.
      if (!screen) throw new DomainError('forbidden', m.srv_launch_app_no_screen());
      const file = join(tmpdir(), `orqestria-app-${randomUUID()}.png`);
      try {
        const shot = await exec('/usr/sbin/screencapture', ['-x', '-o', `-l${windowId}`, '-t', 'png', file], CALL_MS);
        if (shot.code !== 0 || !existsSync(file)) throw new DomainError('conflict', m.srv_launch_app_failed({ detail: shot.stderr.trim().slice(0, 300) || 'screencapture' }));
        return readFileSync(file);
      } finally {
        rmSync(file, { force: true });
      }
    },
    tree: async (pid, maxNodes = 400) => (await call(['tree', String(pid), String(maxNodes)])).nodes as AppNode[],
    press: (pid, elementId) => ok(['press', String(pid), elementId]),
    click: (pid, x, y, kind, focus, window) => ok(['click', String(pid), String(x), String(y), kind, ...(focus ? ['--focus'] : []), ...(window === undefined ? [] : ['--window', String(window)])]),
    scroll: (pid, x, y, dy, window) => ok(['scroll', String(pid), String(x), String(y), String(dy), ...(window === undefined ? [] : ['--window', String(window)])]),
    type: (pid, text) => ok(['type', String(pid), text]),
    key: (pid, combo) => ok(['key', String(pid), combo]),
    focus: (pid) => ok(['focus', String(pid)]),
  };
}

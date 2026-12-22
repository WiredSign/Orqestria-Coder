/**
 * The agents' browser on Windows: the installed Chrome (or Edge, or Brave), visible, with
 * Orqestria's own profile under %APPDATA%, never the person's everyday one. The runtime lives in
 * WSL, where Chrome cannot run with a window; the app starts Chrome here, with its debugging
 * endpoint on 127.0.0.1 only, and the browser tunnel (browserTunnel.ts) carries it into WSL.
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { join, win32 } from 'node:path';

const PORT_WAIT_MS = 20_000;

export function findWindowsChrome(env: NodeJS.ProcessEnv, exists: (path: string) => boolean = existsSync): string | null {
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter((r): r is string => Boolean(r));
  const products = [
    ['Google', 'Chrome', 'Application', 'chrome.exe'], // i18n-ignore: install paths
    ['Microsoft', 'Edge', 'Application', 'msedge.exe'], // i18n-ignore: install paths
    ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'], // i18n-ignore: install paths
  ];
  for (const product of products) {
    for (const root of roots) {
      const path = win32.join(root, ...product);
      if (exists(path)) return path;
    }
  }
  return null;
}

export function windowsProfileDir(env: NodeJS.ProcessEnv): string {
  return win32.join(env.APPDATA ?? '', 'Orqestria', 'browser-profile');
}

export function windowsChromeArgs(profileDir: string): string[] {
  return [`--user-data-dir=${profileDir}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', '--no-first-run', '--no-default-browser-check'];
}

/** Whether something listens on a local port: a Chrome left open with the profile is used as it is. */
function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

export interface WindowsChromeOptions {
  env: NodeJS.ProcessEnv;
  profileDir?: string;
  exists?: (path: string) => boolean;
  spawn?: (binary: string, args: string[]) => ChildProcess;
  probe?: (port: number) => Promise<boolean>;
  pollMs?: number;
}

export class WindowsChrome {
  private readonly o: WindowsChromeOptions;
  private starting: Promise<{ port: number }> | null = null;

  constructor(o: WindowsChromeOptions) {
    this.o = o;
  }

  available(): boolean {
    return findWindowsChrome(this.o.env, this.o.exists) !== null;
  }

  profileDir(): string {
    return this.o.profileDir ?? windowsProfileDir(this.o.env);
  }

  /** Chrome's debugging port, starting Chrome first when it is not running with the profile. */
  start(): Promise<{ port: number }> {
    this.starting ??= this.launch().catch((error: unknown) => {
      this.starting = null;
      throw error;
    });
    return this.starting;
  }

  /** The next start checks again: the person may have closed the window. */
  forget(): void {
    this.starting = null;
  }

  private async launch(): Promise<{ port: number }> {
    const binary = findWindowsChrome(this.o.env, this.o.exists);
    if (!binary) throw new Error('no_chrome'); // i18n-ignore: a code the tunnel reports, not shown
    const file = join(this.profileDir(), 'DevToolsActivePort');
    const probe = this.o.probe ?? listening;
    const known = this.port(file);
    if (known && await probe(known)) return { port: known };
    rmSync(file, { force: true });
    const child = (this.o.spawn ?? ((b, a) => nodeSpawn(b, a, { detached: true, stdio: 'ignore', windowsHide: false })))(binary, windowsChromeArgs(this.profileDir()));
    child.unref();
    const until = Date.now() + PORT_WAIT_MS;
    while (Date.now() < until) {
      const port = this.port(file);
      if (port) return { port };
      await new Promise((resolve) => setTimeout(resolve, this.o.pollMs ?? 100));
    }
    throw new Error('chrome_no_port'); // i18n-ignore: a code the tunnel reports, not shown
  }

  private port(file: string): number | null {
    try {
      const port = Number(readFileSync(file, 'utf8').split('\n')[0]);
      return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
    } catch {
      return null;
    }
  }
}

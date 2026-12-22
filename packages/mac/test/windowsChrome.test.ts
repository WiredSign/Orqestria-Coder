import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findWindowsChrome, WindowsChrome, windowsChromeArgs, windowsProfileDir } from '../src/windowsChrome.ts';

const ENV = { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local', APPDATA: 'C:\\Users\\a\\AppData\\Roaming' };
const CHROME = win32.join(ENV.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe');
const EDGE = win32.join(ENV['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe');
const BRAVE = win32.join(ENV.LOCALAPPDATA, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe');

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('Chrome on the Windows side', () => {
  it('finds Chrome first, then Edge and Brave', () => {
    expect(findWindowsChrome(ENV, (p) => [CHROME, EDGE, BRAVE].includes(p))).toBe(CHROME);
    expect(findWindowsChrome(ENV, (p) => [EDGE, BRAVE].includes(p))).toBe(EDGE);
    expect(findWindowsChrome(ENV, (p) => p === BRAVE)).toBe(BRAVE);
    expect(findWindowsChrome(ENV, () => false)).toBeNull();
    const perUser = win32.join(ENV.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe');
    expect(findWindowsChrome(ENV, (p) => p === perUser)).toBe(perUser);
  });

  it('the profile is Orqestria\'s own, under APPDATA, never Chrome\'s', () => {
    expect(windowsProfileDir(ENV)).toBe(win32.join(ENV.APPDATA, 'Orqestria', 'browser-profile'));
    expect(windowsProfileDir(ENV)).not.toContain('Google');
  });

  it('the debug endpoint stays on this machine', () => {
    const args = windowsChromeArgs('D:\\profile');
    expect(args).toEqual(expect.arrayContaining(['--user-data-dir=D:\\profile', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', '--no-first-run', '--no-default-browser-check']));
  });

  it('starts Chrome once and reads the port it chose', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'orq-chrome-'));
    dirs.push(profile);
    const spawned: string[][] = [];
    const chrome = new WindowsChrome({
      env: ENV, exists: (p) => p === CHROME, profileDir: profile,
      spawn: (binary, args) => {
        spawned.push([binary, ...args]);
        setTimeout(() => writeFileSync(join(profile, 'DevToolsActivePort'), '53111\n/devtools/browser/abc\n'), 20);
        return { once: () => undefined, unref: () => undefined, exitCode: null } as never;
      },
      pollMs: 5,
    });
    expect(await chrome.start()).toEqual({ port: 53111 });
    expect(await chrome.start()).toEqual({ port: 53111 });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]![0]).toBe(CHROME);
  });

  it('without Chrome it says so', async () => {
    const chrome = new WindowsChrome({ env: ENV, exists: () => false, profileDir: 'D:\\p', spawn: () => { throw new Error('not spawned'); } });
    expect(chrome.available()).toBe(false);
    await expect(chrome.start()).rejects.toThrow('no_chrome');
  });
});

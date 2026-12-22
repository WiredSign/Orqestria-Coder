import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loginShell, parseEnvZero, readLoginEnv, runShell, runtimeEnv } from '../src/loginEnv.ts';

describe('the login shell’s environment', () => {
  it('keeps only the variables, whatever the shell printed first', () => {
    expect(parseEnvZero('Welcome!\nPATH=/usr/bin\0HOME=/Users/a\0BAD LINE\0X=1=2\0')).toEqual({ PATH: '/usr/bin', HOME: '/Users/a', X: '1=2' });
  });

  it('keeps a value with a newline in it', () => {
    expect(parseEnvZero('A=one\ntwo\0B=3\0')).toEqual({ A: 'one\ntwo', B: '3' });
  });

  it('gives up on a shell that does not answer', async () => {
    const run = () => new Promise<string>(() => {});
    expect(await readLoginEnv({ shell: '/bin/zsh', run, timeoutMs: 50 })).toBeNull();
  });

  it('gives up on a shell that fails', async () => {
    expect(await readLoginEnv({ shell: '/bin/zsh', run: async () => { throw new Error('exit 1'); } })).toBeNull();
  });

  it('asks the login shell for env -0', async () => {
    const calls: Array<[string, string[]]> = [];
    const env = await readLoginEnv({ shell: '/bin/fish', run: async (shell, args) => { calls.push([shell, args]); return 'PATH=/opt/homebrew/bin\0'; } });
    expect(calls).toEqual([['/bin/fish', ['-ilc', 'env -0']]]);
    expect(env).toEqual({ PATH: '/opt/homebrew/bin' });
  });

  it('reads the person’s own shell, or the system’s usual one when none is named', () => {
    expect(loginShell({ SHELL: '/usr/bin/fish' }, 'linux')).toBe('/usr/bin/fish');
    expect(loginShell({}, 'darwin')).toBe('/bin/zsh');
    expect(loginShell({}, 'linux')).toBe('/bin/sh');
  });

  it('gives the runtime the login shell’s environment with the app’s own Orqestria settings, so both use one data folder', () => {
    const login = { PATH: '/opt/homebrew/bin:/usr/bin', ORQESTRIA_HOME: '/Users/a/dev-home', ORQESTRIA_PORT: '5000', ORQESTRIA_SHELL: 'x' };
    const own = { PATH: '/usr/bin', ORQESTRIA_HOME: '/tmp/scratch', ORQESTRIA_UPDATE_URL: 'http://127.0.0.1:9/latest.json', ELECTRON_RUN_AS_NODE: '1' };
    expect(runtimeEnv(login, own)).toEqual({ PATH: '/opt/homebrew/bin:/usr/bin', ORQESTRIA_HOME: '/tmp/scratch', ORQESTRIA_UPDATE_URL: 'http://127.0.0.1:9/latest.json' });
    expect(runtimeEnv({ PATH: '/usr/bin', ORQESTRIA_HOME: '/Users/a/dev-home' }, { PATH: '/usr/bin' })).toEqual({ PATH: '/usr/bin' });
    // No login shell: the app's own environment, without what makes Electron's binary a plain Node.
    expect(runtimeEnv(null, { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1', ORQESTRIA_HOME: '/tmp/scratch' })).toEqual({ PATH: '/usr/bin', ORQESTRIA_HOME: '/tmp/scratch' });
  });

  it('keeps what the AppImage starter adds for the app itself out of the runtime and its agents', () => {
    const appDir = '/tmp/.mount_OrqABC';
    const own = { APPDIR: appDir, APPIMAGE: '/home/a/Orqestria.AppImage', ARGV0: './Orqestria.AppImage', OWD: '/home/a', PATH: `${appDir}:${appDir}/usr/sbin:/usr/bin` };
    const login = { ...own, PATH: `${appDir}:${appDir}/usr/sbin:/home/a/.local/bin:/usr/bin`, LD_LIBRARY_PATH: `${appDir}/usr/lib`, XDG_DATA_DIRS: `${appDir}/usr/share/:/usr/local/share/:/usr/share/`, GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`, HOME: '/home/a' };
    expect(runtimeEnv(login, own)).toEqual({ PATH: '/home/a/.local/bin:/usr/bin', XDG_DATA_DIRS: '/usr/local/share/:/usr/share/', HOME: '/home/a' });
    expect(runtimeEnv(null, own)).toEqual({ PATH: '/usr/bin' });
  });

  it.skipIf(process.platform === 'win32')('gives the login shell no input to wait for', async () => {
    expect(await runShell('/bin/sh', ['-c', 'cat; echo done'], 3_000)).toBe('done\n');
  });

  it.skipIf(process.platform === 'win32')('kills a login shell that does not finish, even one that ignores a polite stop', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orq-shell-'));
    try {
      const pidFile = join(dir, 'pid');
      const begun = Date.now();
      await expect(runShell('/bin/sh', ['-c', `trap "" TERM; echo $$ > ${pidFile}; exec sleep 5`], 300)).rejects.toThrow();
      expect(Date.now() - begun).toBeLessThan(2_000);
      expect(existsSync(pidFile)).toBe(true);
      const pid = Number(readFileSync(pidFile, 'utf8'));
      await new Promise((r) => setTimeout(r, 200));
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A login shell with a heavy rc file (nvm, conda) can take seconds.
  it.skipIf(process.platform === 'win32')('reads the real login shell', async () => {
    const env = await readLoginEnv({ timeoutMs: 10_000 });
    expect(env?.PATH).toBeTruthy();
  }, 15_000);
});

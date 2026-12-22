/**
 * Native app windows (launch/nativeApp.ts): the helper's answers and refusals as Orqestria reports
 * them, the process group's members, and, on a Mac, the real helper built from its source.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DomainError } from '../src/errors.ts';
import { createNativeApps } from '../src/launch/nativeApp.ts';
import { withRequestLocale } from '../src/locale.ts';
import { cleanup, scratchDir } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) cleanup(dir); });

type Call = { binary: string; args: string[] };

function fake(answer: (call: Call) => { code: number | null; stdout?: string; stderr?: string }) {
  const calls: Call[] = [];
  const home = scratchDir();
  dirs.push(home);
  // A shipped helper beside a fake Node: no build.
  const apps = createNativeApps({
    home, platform: 'darwin', execPath: '/nowhere/node/node', source: '/nowhere/AppHelper.swift',
    run: async (binary, args) => { calls.push({ binary, args }); const a = answer({ binary, args }); return { code: a.code, stdout: a.stdout ?? '', stderr: a.stderr ?? '' }; },
  });
  return { apps, calls };
}

describe('native apps', () => {
  it('says where it cannot work instead of failing silently', async () => {
    const apps = createNativeApps({ home: '/tmp', platform: 'win32' });
    await expect(apps.windows(1)).rejects.toBeInstanceOf(DomainError);
    // No shipped helper and no source to build from.
    const { apps: mac } = fake(() => ({ code: 0 }));
    await expect(withRequestLocale('en', () => mac.access())).rejects.toThrow(/Command Line Tools/);
  });

  it('names the permission to give when macOS has not given it', async () => {
    const home = scratchDir();
    dirs.push(home);
    const { writeFileSync } = await import('node:fs');
    const source = `${home}/AppHelper.swift`;
    writeFileSync(source, '// test');
    const calls: Call[] = [];
    const apps = createNativeApps({
      home, platform: 'darwin', execPath: '/nowhere/node/node', source,
      run: async (binary, args) => {
        calls.push({ binary, args });
        if (binary === 'xcrun') { writeFileSync(args[args.indexOf('-o') + 1]!, ''); return { code: 0, stdout: '', stderr: '' }; }
        if (args[0] === 'access') return { code: 0, stdout: '{"accessibility":false,"screen":false}', stderr: '' };
        return { code: 2, stdout: '', stderr: '{"error":"no_accessibility","detail":""}\n' };
      },
    });
    await expect(withRequestLocale('en', () => apps.click(42, 10, 10, 'left', false))).rejects.toThrow(/Accessibility/);
    await expect(withRequestLocale('en', () => apps.screenshot(7))).rejects.toThrow(/Screen & System Audio Recording/);
    // Built once, and the screenshot was never taken without the permission.
    expect(calls.filter((c) => c.binary === 'xcrun')).toHaveLength(1);
    expect(calls.some((c) => c.binary === '/usr/sbin/screencapture')).toBe(false);
  });

  it('lists the windows of the whole process group', async () => {
    const home = scratchDir();
    dirs.push(home);
    const { writeFileSync } = await import('node:fs');
    const source = `${home}/AppHelper.swift`;
    writeFileSync(source, '// test');
    const calls: Call[] = [];
    const apps = createNativeApps({
      home, platform: 'darwin', execPath: '/nowhere/node/node', source,
      run: async (binary, args) => {
        calls.push({ binary, args });
        if (binary === 'xcrun') { writeFileSync(args[args.indexOf('-o') + 1]!, ''); return { code: 0, stdout: '', stderr: '' }; }
        if (binary === '/usr/bin/pgrep') return { code: 0, stdout: '100\n101\n102\n', stderr: '' };
        return { code: 0, stdout: '{"windows":[{"id":5,"pid":102,"title":"Game","x":0,"y":0,"width":800,"height":600}]}', stderr: '' };
      },
    });
    await expect(apps.windows(100)).resolves.toEqual([{ id: 5, pid: 102, title: 'Game', x: 0, y: 0, width: 800, height: 600 }]);
    expect(calls.at(-1)!.args).toEqual(['windows', '100', '101', '102']);
  });

  it.runIf(process.platform === 'darwin')('builds the real helper on a Mac and asks it', async () => {
    const home = scratchDir();
    dirs.push(home);
    const apps = createNativeApps({ home, execPath: '/nowhere/node/node' });
    const access = await apps.access();
    expect(typeof access.accessibility).toBe('boolean');
    // This test's own process group has no window.
    await expect(apps.windows(process.pid)).resolves.toEqual([]);
    // A program it runs as its own privacy owner ends as the program ends.
    const own = await apps.ownLauncher();
    expect(own?.[1]).toBe('own');
    const { spawnSync } = await import('node:child_process');
    expect(spawnSync(own![0]!, ['own', '/bin/sh', '-c', 'exit 3']).status).toBe(3);
  }, 300_000);

  it('has no own launcher where there is no helper', async () => {
    await expect(createNativeApps({ home: '/tmp', platform: 'win32' }).ownLauncher()).resolves.toBeNull();
  });
});

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appBundle, signingTeam, stageUpdate, SWAP_SCRIPT, type Run } from '../src/selfUpdate.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orq-self-'));
  dirs.push(dir);
  return dir;
}

describe('where the running app lives', () => {
  it('is the .app around the executable', () => {
    expect(appBundle('/Applications/Orqestria.app/Contents/MacOS/Orqestria')).toBe('/Applications/Orqestria.app');
  });
  it('is nothing for a development Electron or a Windows build', () => {
    expect(appBundle('/Users/x/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')).toBe('/Users/x/node_modules/electron/dist/Electron.app');
    expect(appBundle('C:\\Program Files\\Orqestria\\Orqestria.exe')).toBeNull();
  });
});

describe('whose signature the app carries', () => {
  it('reads the team from codesign', async () => {
    const run: Run = async () => ({ stdout: '', stderr: 'Identifier=com.orqestria.app\nTeamIdentifier=43X585QJL4\nSealed Resources version=2\n' });
    expect(await signingTeam('/Applications/Orqestria.app', run)).toBe('43X585QJL4');
  });
  it('has none for an ad hoc signed test build or a failing codesign', async () => {
    expect(await signingTeam('/a.app', async () => ({ stdout: '', stderr: 'Signature=adhoc\nTeamIdentifier=not set\n' }))).toBeNull();
    expect(await signingTeam('/a.app', async () => { throw new Error('no'); })).toBeNull();
  });
});

describe('preparing the new version beside the running one', () => {
  function fakeMac(o: { version?: string; verify?: boolean } = {}) {
    const calls: string[][] = [];
    const run: Run = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === 'hdiutil' && args[0] === 'attach') {
        const mount = args[args.indexOf('-mountpoint') + 1]!;
        mkdirSync(join(mount, 'Orqestria.app', 'Contents'), { recursive: true });
      }
      if (cmd === 'codesign' && o.verify === false) throw new Error('code object is not signed');
      if (cmd === 'plutil') return { stdout: `${o.version ?? '0.5.1200'}\n`, stderr: '' };
      if (cmd === 'ditto') mkdirSync(args[1]!, { recursive: true });
      return { stdout: '', stderr: '' };
    };
    return { run, calls };
  }

  it('checks the signature and version, copies it next to the app, and always detaches the dmg', async () => {
    const apps = folder();
    const { run, calls } = fakeMac();
    const staged = await stageUpdate({ dmg: '/dl/Orqestria-0.5.1200.dmg', bundle: join(apps, 'Orqestria.app'), version: '0.5.1200', team: '43X585QJL4', run, temp: folder() });
    expect(staged).toBe(join(apps, '.Orqestria-0.5.1200.app'));
    const requirement = 'anchor apple generic and certificate leaf[subject.OU] = "43X585QJL4"';
    const verifies = calls.filter((c) => c[0] === 'codesign');
    expect(verifies).toHaveLength(2);
    for (const v of verifies) expect(v).toContain(`-R=${requirement}`);
    expect(verifies[1]!.at(-1)).toBe(staged);
    expect(calls.at(-1)![0]).toBe('hdiutil');
    expect(calls.at(-1)![1]).toBe('detach');
  });

  it('gives full bundle reads and copies time on slow volumes without extending metadata checks', async () => {
    const mac = fakeMac();
    const run: Run = async (cmd, args, timeout = 120_000) => {
      if (cmd === 'ditto' || cmd === 'codesign') {
        if (timeout < 180_000) throw new Error(`${cmd} timed out`);
        expect(timeout).toBeLessThanOrEqual(600_000);
      } else {
        expect(timeout).toBe(120_000);
      }
      return mac.run(cmd, args);
    };
    const staged = await stageUpdate({ dmg: '/dl/x.dmg', bundle: join(folder(), 'Orqestria.app'), version: '0.5.1200', team: '43X585QJL4', run, temp: folder() });
    expect(existsSync(staged)).toBe(true);
    expect(mac.calls.filter(([cmd]) => cmd === 'codesign')).toHaveLength(2);
  });

  it('refuses a dmg signed by someone else, and leaves nothing behind', async () => {
    const apps = folder();
    const { run, calls } = fakeMac({ verify: false });
    await expect(stageUpdate({ dmg: '/dl/x.dmg', bundle: join(apps, 'Orqestria.app'), version: '0.5.1200', team: '43X585QJL4', run, temp: folder() })).rejects.toThrow();
    expect(calls.some((c) => c[0] === 'ditto')).toBe(false);
    expect(calls.at(-1)![1]).toBe('detach');
  });

  it('leaves a copy staged before when a later dmg is refused', async () => {
    const apps = folder();
    const earlier = join(apps, '.Orqestria-0.5.1200.app');
    mkdirSync(earlier);
    const { run } = fakeMac({ verify: false });
    await expect(stageUpdate({ dmg: '/dl/x.dmg', bundle: join(apps, 'Orqestria.app'), version: '0.5.1200', team: '43X585QJL4', run, temp: folder() })).rejects.toThrow();
    expect(existsSync(earlier)).toBe(true);
  });

  it('refuses a dmg that holds another version than offered', async () => {
    const apps = folder();
    const { run } = fakeMac({ version: '0.5.1100' });
    await expect(stageUpdate({ dmg: '/dl/x.dmg', bundle: join(apps, 'Orqestria.app'), version: '0.5.1200', team: '43X585QJL4', run, temp: folder() })).rejects.toThrow('0.5.1100');
    expect(existsSync(join(apps, '.Orqestria-0.5.1200.app'))).toBe(false);
  });
});

// The production Mac swap script requires a POSIX shell.
describe.skipIf(process.platform === 'win32')('swapping the app once it has quit', () => {
  function swap(app: string, staged: string, relaunch = '0') {
    // The app's process is long gone (pid 999999), and `open` is not run with relaunch 0.
    execFileSync('/bin/sh', ['-c', SWAP_SCRIPT, 'swap', '999999', app, staged, `${app}.old`, relaunch]);
  }

  it('puts the new version in place of the old one, even in a folder with spaces', () => {
    const dir = join(folder(), 'My Apps');
    mkdirSync(join(dir, 'Orqestria.app'), { recursive: true });
    writeFileSync(join(dir, 'Orqestria.app', 'v'), 'old');
    mkdirSync(join(dir, '.Orqestria-2.app'));
    writeFileSync(join(dir, '.Orqestria-2.app', 'v'), 'new');
    swap(join(dir, 'Orqestria.app'), join(dir, '.Orqestria-2.app'));
    expect(readFileSync(join(dir, 'Orqestria.app', 'v'), 'utf8')).toBe('new');
    expect(existsSync(join(dir, '.Orqestria-2.app'))).toBe(false);
    expect(existsSync(join(dir, 'Orqestria.app.old'))).toBe(false);
  });

  it('keeps the old version when the new one is missing', () => {
    const dir = folder();
    mkdirSync(join(dir, 'Orqestria.app'));
    writeFileSync(join(dir, 'Orqestria.app', 'v'), 'old');
    swap(join(dir, 'Orqestria.app'), join(dir, '.Orqestria-2.app'));
    expect(readFileSync(join(dir, 'Orqestria.app', 'v'), 'utf8')).toBe('old');
  });
});

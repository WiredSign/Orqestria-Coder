/**
 * The "Orqestria" helper app that posts the macOS notices under Orqestria's name and logo (spec
 * goal 4). A fake `run` stands in for every macOS tool, so no test builds an app, opens one or posts
 * a real notice; the data folder is a scratch one.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { runProcess } from '@orqestria/providers';
import { afterEach, describe, expect, it } from 'vitest';
import { createMacNotifier, macNotifierFor } from '../src/macNotifier.ts';
import { cleanup, scratchDir } from './helpers.ts';

let dir: string | undefined;

afterEach(() => {
  if (dir) cleanup(dir);
  dir = undefined;
});

interface Call {
  binary: string;
  args: string[];
  /** For `open`: the queued notices at that moment, whether the finished app was in place, and its time limit. */
  queued?: unknown[];
  appInPlace?: boolean;
  timeoutMs?: number;
}

/**
 * Records every command; osacompile makes the bundle it would make, and an opened app posts (takes)
 * every queued notice. `fails` names the commands that exit 1, `stalls` an open that times out.
 */
function fakeRun(home: string, fails: (binary: string, args: string[]) => boolean = () => false, options: { stalls?: boolean; openMs?: number } = {}) {
  const calls: Call[] = [];
  const app = join(home, 'notifier', 'Orqestria.app');
  let opening = 0;
  let mostAtOnce = 0;
  const run: typeof runProcess = async (binary, args, runOptions) => {
    const call: Call = { binary, args };
    calls.push(call);
    const failed = fails(binary, args);
    if (binary === 'osacompile' && !failed) {
      const bundle = args[args.indexOf('-o') + 1]!;
      mkdirSync(join(bundle, 'Contents', 'Resources'), { recursive: true });
      writeFileSync(join(bundle, 'Contents', 'Info.plist'), '<plist/>');
    }
    if (binary === 'open' && args.includes('-g')) {
      mostAtOnce = Math.max(mostAtOnce, ++opening);
      const queue = join(home, 'notifier', 'queue');
      const files = existsSync(queue) ? readdirSync(queue) : [];
      call.queued = files.map((f) => JSON.parse(readFileSync(join(queue, f), 'utf8')) as unknown);
      call.appInPlace = existsSync(join(app, 'Contents', 'Info.plist'));
      call.timeoutMs = runOptions.timeoutMs;
      await new Promise((r) => setTimeout(r, options.openMs ?? 0));
      if (!failed && !options.stalls) for (const f of files) rmSync(join(queue, f));
      opening--;
      if (options.stalls) return { exitCode: null, signal: 'SIGKILL', timedOut: true, cancelled: false, durationMs: 15_000, stdout: '', stderr: '', truncated: false };
    }
    return { exitCode: failed ? 1 : 0, signal: null, timedOut: false, cancelled: false, durationMs: 1, stdout: '', stderr: '', truncated: false };
  };
  return { run, calls, mostAtOnce: () => mostAtOnce };
}

const NOTICE = { title: 'Leo is waiting', subtitle: 'Add health check', body: 'Out of quota: Codex CLI. Leo continues at 14:05.' };
const names = (calls: Call[]) => calls.map((c) => basename(c.binary));
const ICON = () => {
  const path = join(dir!, 'icon-512.png');
  writeFileSync(path, 'png');
  return path;
};

describe('the macOS notifier', () => {
  it('builds the helper app once, with its icon, name and id, before macOS first sees it', async () => {
    dir = scratchDir();
    const home = join(dir, 'home');
    const { run, calls } = fakeRun(home);
    const notifier = createMacNotifier({ home, iconPng: ICON(), run });

    expect(await notifier.post(NOTICE)).toBe('applet');
    expect(names(calls)).toEqual(['osacompile', ...Array(10).fill('sips'), 'iconutil', 'plutil', 'plutil', 'codesign', 'lsregister', 'open']);

    // Built in a staging folder beside its place, from the shipped script.
    const staged = calls[0]!.args[calls[0]!.args.indexOf('-o') + 1]!;
    expect(calls[0]!.args.slice(0, 2)).toEqual(['-l', 'JavaScript']);
    expect(calls[0]!.args.at(-1)).toMatch(/src\/notifier\/notifier\.js$/);
    expect(staged).not.toBe(join(home, 'notifier', 'Orqestria.app'));
    expect(staged.startsWith(join(home, 'notifier'))).toBe(true);
    // All ten sizes of the icon set.
    expect(calls.filter((c) => c.binary === 'sips').map((c) => basename(c.args.at(-1)!)).sort()).toEqual([
      'icon_128x128.png', 'icon_128x128@2x.png', 'icon_16x16.png', 'icon_16x16@2x.png', 'icon_256x256.png',
      'icon_256x256@2x.png', 'icon_32x32.png', 'icon_32x32@2x.png', 'icon_512x512.png', 'icon_512x512@2x.png',
    ]);
    expect(calls.find((c) => c.binary === 'sips' && c.args.at(-1)!.endsWith('icon_16x16@2x.png'))!.args.slice(0, 3)).toEqual(['-z', '32', '32']);
    expect(calls.find((c) => c.binary === 'sips' && c.args.at(-1)!.endsWith('icon_512x512@2x.png'))!.args.slice(0, 3)).toEqual(['-z', '1024', '1024']);
    expect(calls.find((c) => c.binary === 'iconutil')!.args).toEqual(['-c', 'icns', expect.stringMatching(/\.iconset$/), '-o', join(staged, 'Contents', 'Resources', 'applet.icns')]);
    expect(calls.filter((c) => c.binary === 'plutil').map((c) => c.args.slice(0, 4))).toEqual([
      ['-replace', 'CFBundleName', '-string', 'Orqestria'],
      ['-replace', 'CFBundleIdentifier', '-string', 'hu.orqestria.notices'],
    ]);
    expect(calls.find((c) => c.binary === 'codesign')!.args).toEqual(['--force', '--sign', '-', staged]);
    // Registered and opened only in its place, in a normal folder.
    const app = join(home, 'notifier', 'Orqestria.app');
    expect(calls.find((c) => basename(c.binary) === 'lsregister')!.args).toEqual(['-f', app]);
    const open = calls.at(-1)!;
    expect(open.args.at(-1)).toBe(app);
    expect(open.args).toContain('-g');
    expect(open.appInPlace).toBe(true);
    expect(open.queued).toEqual([NOTICE]);
    expect(existsSync(staged)).toBe(false);

    // Built once: the next notice only opens it.
    calls.splice(0);
    expect(await notifier.post({ title: 'Leo continues', body: 'Add health check' })).toBe('applet');
    expect(names(calls)).toEqual(['open']);
  });

  it('uses the app a previous runtime built while its script is the same', async () => {
    dir = scratchDir();
    const home = join(dir, 'home');
    const icon = ICON();
    await createMacNotifier({ home, iconPng: icon, run: fakeRun(home).run }).post(NOTICE);

    const { run, calls } = fakeRun(home);
    expect(await createMacNotifier({ home, iconPng: icon, run }).post(NOTICE)).toBe('applet');
    expect(names(calls)).toEqual(['open']);

    // A changed script (another Orqestria version) builds it again.
    writeFileSync(join(home, 'notifier', 'script.sha256'), 'old');
    const again = fakeRun(home);
    await createMacNotifier({ home, iconPng: icon, run: again.run }).post(NOTICE);
    expect(names(again.calls)[0]).toBe('osacompile');
  });

  it('falls back to osascript when the app cannot be built', async () => {
    dir = scratchDir();
    const home = join(dir, 'home');
    const { run, calls } = fakeRun(home, (binary) => binary === 'osacompile');
    const notifier = createMacNotifier({ home, iconPng: ICON(), run });

    expect(await notifier.post(NOTICE)).toBe('osascript');
    expect(names(calls)).toEqual(['osacompile', 'osascript']);
    const osascript = calls.at(-1)!;
    expect(osascript.args.slice(0, 3)).toEqual(['-l', 'JavaScript', '-e']);
    expect(osascript.args.slice(4)).toEqual([NOTICE.title, NOTICE.subtitle, NOTICE.body]);
    expect(existsSync(join(home, 'notifier', 'Orqestria.app'))).toBe(false);

    // A build that failed is not tried for every notice.
    calls.splice(0);
    expect(await notifier.post(NOTICE)).toBe('osascript');
    expect(names(calls)).toEqual(['osascript']);
  });

  it('falls back to osascript when macOS does not open the app, and leaves no notice queued', async () => {
    dir = scratchDir();
    const home = join(dir, 'home');
    const { run, calls } = fakeRun(home, (binary, args) => binary === 'open' && args.includes('-g'));
    expect(await createMacNotifier({ home, iconPng: ICON(), run }).post(NOTICE)).toBe('osascript');
    expect(names(calls).slice(-2)).toEqual(['open', 'osascript']);
    expect(readdirSync(join(home, 'notifier', 'queue'))).toEqual([]);
  });

  it('opens the app for one notice at a time, and it posts every queued one', async () => {
    dir = scratchDir();
    const home = join(dir, 'home');
    const { run, calls, mostAtOnce } = fakeRun(home, () => false, { openMs: 30 });
    const notifier = createMacNotifier({ home, iconPng: ICON(), run });

    const second = { title: 'Ada is waiting', body: 'Out of quota: Codex CLI. Ada continues at 15:00.' };
    expect(await Promise.all([notifier.post(NOTICE), notifier.post(second)])).toEqual(['applet', 'applet']);
    const opens = calls.filter((c) => c.binary === 'open');
    expect(opens).toHaveLength(2);
    expect(opens.every((c) => c.args.join(' ').startsWith('-W -g'))).toBe(true);
    expect(mostAtOnce()).toBe(1);
    expect(opens.flatMap((c) => c.queued)).toEqual(expect.arrayContaining([NOTICE, second]));
    expect(readdirSync(join(home, 'notifier', 'queue'))).toEqual([]);
    expect(names(calls)).not.toContain('osascript');
  });

  it('drops a notice the app did not take when it does not quit in time, without posting it through osascript too', async () => {
    dir = scratchDir();
    const home = join(dir, 'home');
    const { run, calls } = fakeRun(home, () => false, { stalls: true });
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      const notifier = createMacNotifier({ home, iconPng: ICON(), run });
      expect(await notifier.post(NOTICE)).toBeNull();
      expect(await notifier.post(NOTICE)).toBeNull();
    } finally {
      console.error = original;
    }
    expect(calls.filter((c) => c.binary === 'open').map((c) => c.timeoutMs)).toEqual([15_000, 15_000]);
    expect(names(calls)).not.toContain('osascript');
    expect(readdirSync(join(home, 'notifier', 'queue'))).toEqual([]);
    // Logged once.
    expect(errors).toHaveLength(1);
  });

  it('answers null when not even osascript posts', async () => {
    dir = scratchDir();
    const home = join(dir, 'home');
    const { run } = fakeRun(home, () => true);
    expect(await createMacNotifier({ home, iconPng: null, run }).post(NOTICE)).toBeNull();
  });

  it('asks macOS for the permission through the app, or through a script in Script Editor', async () => {
    dir = scratchDir();
    const home = join(dir, 'home');
    const applet = fakeRun(home);
    expect(await createMacNotifier({ home, iconPng: ICON(), run: applet.run }).allow()).toBe('applet');
    expect(applet.calls.at(-1)!.queued).toEqual([{ title: 'Test notification', body: 'This is how Orqestria tells you when an agent waits for a quota and when it continues.' }]);

    const other = join(dir, 'other');
    const script = fakeRun(other, (binary) => binary === 'osacompile');
    expect(await createMacNotifier({ home: other, iconPng: null, run: script.run }).allow()).toBe('osascript');
    const file = join(other, 'notifier', 'allow.applescript');
    expect(readFileSync(file, 'utf8')).toBe('display notification "This is how Orqestria tells you when an agent waits for a quota and when it continues." with title "Test notification"\n');
    expect(script.calls.at(-1)).toMatchObject({ binary: 'open', args: ['-a', 'Script Editor', file] });
  });

  it('says when it could not ask macOS at all', async () => {
    dir = scratchDir();
    const home = join(dir, 'home');
    const editor = fakeRun(home, (binary) => binary === 'osacompile' || binary === 'open');
    expect(await createMacNotifier({ home, iconPng: null, run: editor.run }).allow()).toBeNull();

    // The script cannot be written (its folder is a file).
    const other = join(dir, 'other');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'notifier'), 'not a folder');
    const blocked = fakeRun(other, (binary) => binary === 'osacompile');
    expect(await createMacNotifier({ home: other, iconPng: null, run: blocked.run }).allow()).toBeNull();
    expect(names(blocked.calls)).not.toContain('open');
  });

  it('opens the Notifications pane of System Settings', async () => {
    dir = scratchDir();
    const home = join(dir, 'home');
    const { run, calls } = fakeRun(home);
    await createMacNotifier({ home, iconPng: null, run }).openSettings();
    expect(calls).toEqual([{ binary: 'open', args: ['x-apple.systempreferences:com.apple.Notifications-Settings.extension'] }]);
  });

  it('is made only on a Mac, with the built UI\'s logo', () => {
    dir = scratchDir();
    const home = join(dir, 'home');
    const { run, calls } = fakeRun(home);
    expect(macNotifierFor({ platform: 'linux', home, uiDir: undefined, run })).toBeNull();
    expect(macNotifierFor({ platform: 'win32', home, uiDir: undefined, run })).toBeNull();
    expect(macNotifierFor({ platform: 'darwin', home, uiDir: undefined, run })).not.toBeNull();
    // Nothing runs until a notice is posted.
    expect(calls).toEqual([]);
    expect(existsSync(join(home, 'notifier'))).toBe(false);
  });
});

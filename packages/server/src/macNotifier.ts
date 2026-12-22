/**
 * Posts Orqestria's notices to the macOS Notification Center (spec goal 4). A notice sent by plain
 * `osascript` shows Script Editor's name and icon, and macOS never asks whether Script Editor may
 * notify, so Orqestria builds a tiny helper app named "Orqestria" with macOS's own tools and posts
 * through it: the permission request and System Settings › Notifications then show Orqestria's name
 * and logo. Nothing is downloaded. When the app cannot be built or opened, the notice goes out
 * through `osascript` (the nativeFolder.ts way) after all.
 *
 * What a trial on macOS 15.3.1 showed, and the build keeps: Launch Services never finds an app in a
 * temporary folder (its notices get a blank icon), and an app macOS sees before its icon is in place
 * keeps the blank one. So the app is built in a staging folder beside its place in the data folder,
 * with the whole icon set, renamed, re-signed, and only then moved into place, registered and opened.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { runProcess } from '@orqestria/providers';
import { layout } from './layout.ts';

/** How a notice reached the Notification Center: through the Orqestria app, or through osascript (Script Editor). */
/** shell: through the Mac app the runtime runs inside (shellNotifier.ts). */
export type MacNoticeRoute = 'applet' | 'osascript' | 'shell';

export interface MacNotifier {
  /** Null when not even osascript could post it. */
  post(n: { title: string; subtitle?: string; body: string }): Promise<MacNoticeRoute | null>;
  /**
   * Has macOS ask the person once whether Orqestria may notify: the app's first notice does that.
   * Without the app, Script Editor opens a one-line script; run, it makes macOS ask for Script Editor.
   * Null when neither could be opened.
   */
  allow(): Promise<MacNoticeRoute | null>;
  /** Opens System Settings › Notifications, for later changes. Orqestria never changes them itself. */
  openSettings(): Promise<void>;
}

const APP_NAME = 'Orqestria';
const BUNDLE_ID = 'hu.orqestria.notices';
/** The app's script: on run it posts every notice queued beside it, then quits. */
const SCRIPT = layout.notifierScript;
/** The source of the logo when the UI is not built (packages/ui/assets/brand). */
const SOURCE_ICON = layout.brandIcon;
const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
/** An icon set has each of these sizes and its double (@2x). */
const ICON_SIZES = [16, 32, 128, 256, 512];
const SETTINGS_URL = 'x-apple.systempreferences:com.apple.Notifications-Settings.extension';
const TIMEOUT_MS = 60_000;
/** The app posts and quits within a second or two; one that takes longer is not waited for. */
const OPEN_TIMEOUT_MS = 15_000;

// JavaScript for Automation, as nativeFolder.ts runs it: title, subtitle (may be empty) and body as arguments.
const NOTIFY = `function run(argv) {
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  const options = { withTitle: argv[0] };
  if (argv[1]) options.subtitle = argv[1];
  app.displayNotification(argv[2], options);
}`;

/** An AppleScript string literal. */
const appleString = (text: string) => `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * The server's notifier: on a Mac only, with the logo of the built UI (or of its source when the UI
 * is not built). Nothing runs until the first notice.
 */
export function macNotifierFor(deps: { platform: NodeJS.Platform; home: string; uiDir: string | undefined; run?: typeof runProcess }): MacNotifier | null {
  if (deps.platform !== 'darwin') return null;
  const iconPng = [...(deps.uiDir ? [join(deps.uiDir, 'brand', 'icon-512.png')] : []), SOURCE_ICON].find((path) => existsSync(path)) ?? null;
  return createMacNotifier({ home: deps.home, iconPng, ...(deps.run ? { run: deps.run } : {}) });
}

/** Builds `<home>/notifier/Orqestria.app` on the first notice, unless the one there was built from the same script and logo. */
export function createMacNotifier(deps: { home: string; iconPng: string | null; run?: typeof runProcess }): MacNotifier {
  const run = deps.run ?? runProcess;
  const dir = join(deps.home, 'notifier');
  const app = join(dir, `${APP_NAME}.app`);
  const queue = join(dir, 'queue');
  const hashFile = join(dir, 'script.sha256');
  const exec = (binary: string, args: string[], timeoutMs = TIMEOUT_MS) => run(binary, args, { cwd: deps.home, timeoutMs });
  const ok = async (binary: string, args: string[]) => (await exec(binary, args)).exitCode === 0;
  let built: Promise<boolean> | null = null;
  let stallLogged = false;
  // One app at a time: an app already running when it is opened again does not read its queue again.
  let opening: Promise<unknown> = Promise.resolve();

  /** What the app is built from: a different script or logo (another Orqestria version) builds it again. */
  const fingerprint = () => {
    const hash = createHash('sha256').update(readFileSync(SCRIPT)).update(BUNDLE_ID);
    if (deps.iconPng) hash.update(readFileSync(deps.iconPng));
    return hash.digest('hex');
  };

  async function build(): Promise<boolean> {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const hash = fingerprint();
      if (existsSync(join(app, 'Contents', 'Info.plist')) && existsSync(hashFile) && readFileSync(hashFile, 'utf8') === hash) return true;
      const staging = join(dir, 'build');
      rmSync(staging, { recursive: true, force: true });
      mkdirSync(staging);
      const staged = join(staging, `${APP_NAME}.app`);
      if (!await ok('osacompile', ['-l', 'JavaScript', '-o', staged, SCRIPT])) return false;
      if (deps.iconPng) {
        const set = join(staging, `${APP_NAME}.iconset`);
        mkdirSync(set);
        for (const size of ICON_SIZES) {
          for (const scale of [1, 2]) {
            const px = String(size * scale);
            if (!await ok('sips', ['-z', px, px, deps.iconPng, '--out', join(set, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`)])) return false;
          }
        }
        if (!await ok('iconutil', ['-c', 'icns', set, '-o', join(staged, 'Contents', 'Resources', 'applet.icns')])) return false;
      }
      const plist = join(staged, 'Contents', 'Info.plist');
      if (!await ok('plutil', ['-replace', 'CFBundleName', '-string', APP_NAME, plist])) return false;
      if (!await ok('plutil', ['-replace', 'CFBundleIdentifier', '-string', BUNDLE_ID, plist])) return false;
      // The plist changed after osacompile signed the app: sign it again (ad hoc), or macOS refuses it.
      if (!await ok('codesign', ['--force', '--sign', '-', staged])) return false;
      rmSync(app, { recursive: true, force: true });
      renameSync(staged, app);
      rmSync(staging, { recursive: true, force: true });
      // Launch Services learns the app, with its icon, before it first runs; a failure here changes nothing.
      await ok(LSREGISTER, ['-f', app]);
      writeFileSync(hashFile, hash);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The app posts the notice: 'posted'; 'failed' when there is no app or macOS did not open it;
   * 'lost' when the app did not quit in time and had not taken the notice, which is then dropped,
   * not sent through osascript too (the app may still be posting).
   */
  async function viaApp(notice: { title: string; subtitle?: string; body: string }): Promise<'posted' | 'failed' | 'lost'> {
    built ??= build();
    if (!await built) return 'failed';
    const file = join(queue, `${randomUUID()}.json`);
    try {
      mkdirSync(queue, { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify(notice));
    } catch {
      return 'failed';
    }
    // -W: the next notice opens the app after this one quit, so a running app never misses a queued file.
    const opened = opening.then(() => exec('open', ['-W', '-g', app], OPEN_TIMEOUT_MS));
    opening = opened.catch(() => undefined);
    const result = await opened.catch(() => null);
    if (result?.exitCode === 0) return 'posted';
    const taken = !existsSync(file);
    rmSync(file, { force: true });
    if (!result?.timedOut) return 'failed';
    if (!stallLogged) {
      stallLogged = true;
      console.error(`notices: the Orqestria app did not quit within ${OPEN_TIMEOUT_MS / 1000} s; its notice was not sent again`);
    }
    return taken ? 'posted' : 'lost';
  }

  const viaOsascript = (notice: { title: string; subtitle?: string; body: string }) =>
    ok('osascript', ['-l', 'JavaScript', '-e', NOTIFY, notice.title, notice.subtitle ?? '', notice.body]);

  return {
    async post(notice) {
      const app = await viaApp(notice);
      if (app !== 'failed') return app === 'posted' ? 'applet' : null;
      return (await viaOsascript(notice)) ? 'osascript' : null;
    },

    async allow() {
      const notice = { title: m.srv_core_notice_test_title(), body: m.srv_core_notice_test_body() };
      const app = await viaApp(notice);
      if (app !== 'failed') return app === 'posted' ? 'applet' : null;
      const file = join(dir, 'allow.applescript');
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(file, `display notification ${appleString(notice.body)} with title ${appleString(notice.title)}\n`);
      } catch {
        return null;
      }
      return (await ok('open', ['-a', 'Script Editor', file])) ? 'osascript' : null;
    },

    async openSettings() {
      await ok('open', [SETTINGS_URL]);
    },
  };
}

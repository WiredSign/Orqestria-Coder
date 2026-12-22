/**
 * How the signed Mac app replaces itself (Mac app design, "Installing"): the notarized dmg it
 * downloaded is attached out of sight, the app inside must carry the same Developer ID team as the
 * running one and the version that was offered, and is copied next to the running app. Once the app
 * has quit, a small shell script swaps the two bundles, keeps the old one when anything fails, and
 * opens the new one. An unsigned test build has no team, so it keeps downloading the dmg instead.
 */
import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

export type Run = (cmd: string, args: string[], timeout?: number) => Promise<{ stdout: string; stderr: string }>;

export const run: Run = (cmd, args, timeout = 120_000) => promisify(execFile)(cmd, args, { encoding: 'utf8', timeout });

/** The .app around the running executable; null when it is not in one. */
export function appBundle(execPath: string): string | null {
  const match = /^(.*?\.app)\/Contents\/MacOS\/[^/]+$/.exec(execPath);
  return match ? match[1]! : null;
}

/** The Developer ID team the app is signed by; null for an ad hoc signed test build. */
export async function signingTeam(bundle: string, exec: Run = run): Promise<string | null> {
  try {
    const { stderr } = await exec('codesign', ['-dv', '--verbose=2', bundle]);
    const team = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(stderr);
    return team ? team[1]! : null;
  } catch {
    return null;
  }
}

/** Whether the app may replace itself: signed by a team and in a folder it can write. */
export function canReplace(bundle: string | null, team: string | null): bundle is string {
  if (!bundle || !team) return false;
  try {
    accessSync(dirname(bundle), constants.W_OK);
    accessSync(bundle, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

const requirement = (team: string) => `anchor apple generic and certificate leaf[subject.OU] = "${team}"`; // i18n-ignore: a code requirement
// Both copying and deep signature verification traverse the entire app on the target volume.
const bundleTimeoutMs = 10 * 60_000;

/** Copies the app out of the dmg next to `bundle`, checked; returns where it is. */
export async function stageUpdate(o: { dmg: string; bundle: string; version: string; team: string; run?: Run; temp?: string }): Promise<string> {
  const exec = o.run ?? run;
  const mount = mkdtempSync(join(o.temp ?? dirname(o.dmg), '.orqestria-update-'));
  const staged = join(dirname(o.bundle), `.Orqestria-${o.version}.app`);
  const check = (app: string) => exec('codesign', ['--verify', '--deep', '--strict', `-R=${requirement(o.team)}`, app], bundleTimeoutMs);
  try {
    await exec('hdiutil', ['attach', o.dmg, '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount]);
    // Only a copy this call began is removed when something fails: an earlier one stays usable.
    let copying = false;
    try {
      const app = join(mount, 'Orqestria.app');
      await check(app);
      const { stdout } = await exec('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', join(app, 'Contents', 'Info.plist')]); // i18n-ignore: a path
      const found = stdout.trim();
      if (found !== o.version) throw new Error(`the dmg holds ${found}, not ${o.version}`); // i18n-ignore: internal
      copying = true;
      rmSync(staged, { recursive: true, force: true });
      await exec('ditto', [app, staged], bundleTimeoutMs);
      await check(staged);
    } catch (error) {
      if (copying) rmSync(staged, { recursive: true, force: true });
      throw error;
    } finally {
      await exec('hdiutil', ['detach', mount, '-force']).catch(() => undefined);
    }
  } finally {
    rmSync(mount, { recursive: true, force: true });
  }
  return staged;
}

/**
 * Run by /bin/sh with: pid, app, staged, backup, relaunch (1 or 0). Waits up to a minute for the
 * app to exit, then swaps; the old app stays when the new one is missing or cannot be moved.
 */
export const SWAP_SCRIPT = [
  'pid=$1 app=$2 staged=$3 backup=$4 relaunch=$5', // i18n-ignore: shell
  'i=0; while kill -0 "$pid" 2>/dev/null && [ $i -lt 300 ]; do sleep 0.2; i=$((i+1)); done', // i18n-ignore: shell
  'if [ -d "$staged" ] && mv "$app" "$backup"; then', // i18n-ignore: shell
  '  if mv "$staged" "$app"; then rm -rf "$backup"; else mv "$backup" "$app"; fi', // i18n-ignore: shell
  'fi', // i18n-ignore: shell
  'rm -rf "$staged"', // i18n-ignore: shell
  '[ "$relaunch" = 1 ] && open "$app"', // i18n-ignore: shell
  'exit 0', // i18n-ignore: shell
].join('\n');

/** Starts the swap, outliving this process. */
export function swapAfterExit(o: { pid: number; bundle: string; staged: string; relaunch: boolean }): void {
  spawn('/bin/sh', ['-c', SWAP_SCRIPT, 'orqestria-update', String(o.pid), o.bundle, o.staged, `${o.staged}.old`, o.relaunch ? '1' : '0'], { detached: true, stdio: 'ignore' }).unref();
}

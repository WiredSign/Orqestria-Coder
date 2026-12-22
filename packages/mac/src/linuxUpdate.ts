/**
 * How the Linux app replaces itself. It is one AppImage file the person keeps where they like, and
 * the AppImage starter names it in APPIMAGE. Linux has no standard code signature, so a downloaded
 * version is trusted only when its SHA-256 is the one orqestria.com's feed names, checked before
 * anything else happens with it. The checked file is copied beside the running one, made runnable,
 * and renamed over it once the runtime has stopped: a rename in one folder is atomic, and the running
 * copy keeps its own mounted image until it exits. Where the app may not write, the checked file
 * stays in Downloads and the person opens it themselves.
 */
import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, copyFileSync, createReadStream, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const SHA256_RE = /^[0-9a-fA-F]{64}$/;

/** The AppImage this app runs from: the absolute path of an existing file in APPIMAGE, else null. */
export function appImagePath(env: NodeJS.ProcessEnv): string | null {
  const path = env.APPIMAGE;
  if (!path || !isAbsolute(path)) return null;
  try {
    return statSync(path).isFile() ? path : null;
  } catch {
    return null;
  }
}

/** Whether the app may replace its AppImage: it can write both the file and its folder. */
export function canReplaceAppImage(path: string | null): path is string {
  if (!path) return false;
  try {
    accessSync(dirname(path), constants.W_OK);
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolves when `path` has the SHA-256 `expected`; otherwise removes the file and throws. */
export async function verifySha256(path: string, expected: string): Promise<void> {
  let actual = '';
  try {
    const hash = createHash('sha256');
    await pipeline(createReadStream(path), hash);
    actual = hash.digest('hex');
  } catch {
    // Unreadable: it fails the check below.
  }
  if (!SHA256_RE.test(expected) || actual !== expected.toLowerCase()) {
    rmSync(path, { force: true });
    throw new Error(`SHA-256 of ${basename(path)} does not match the release`); // i18n-ignore: internal
  }
}

/** Moves the checked download beside the running AppImage (copied when on another disk), runnable; returns where it is. */
export function stageAppImage(o: { downloaded: string; appImage: string; version: string }): string {
  const staged = join(dirname(o.appImage), `.Orqestria-${o.version}.AppImage.part`);
  try {
    try {
      renameSync(o.downloaded, staged);
    } catch {
      copyFileSync(o.downloaded, staged);
    }
    chmodSync(staged, 0o755);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
  rmSync(o.downloaded, { force: true });
  return staged;
}

/** Puts the staged version in the running one's place in one step. */
export function installAppImage(o: { staged: string; appImage: string }): void {
  renameSync(o.staged, o.appImage);
}

/** Leaves a checked download that the app cannot install itself runnable where it is. */
export function keepRunnable(path: string): void {
  chmodSync(path, 0o755);
}

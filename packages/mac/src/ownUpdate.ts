/**
 * The app's own version, when the Orqestria it shows does not look for updates: a developer's
 * `npm start` runs from source and leaves that to Git, so the app asks orqestria.com itself whether
 * a newer app is out (packages/server/src/updates.ts reads the same file). It sends nothing about
 * the person, and tells about a version once, also across starts.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isAllowedDownload } from './guards.ts';
import { linuxArtifact, releaseNotes, type ReleaseNotes, type UpdateTarget } from './updateState.ts';

export const LATEST_URL = 'https://orqestria.com/updates/latest.json';
export const LATEST_WINDOWS_URL = 'https://orqestria.com/updates/latest-windows.json';
export const LATEST_LINUX_URL = 'https://orqestria.com/updates/latest-linux.json';

const SHA256_RE = /^[0-9a-fA-F]{64}$/;

function parts(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Whether release version `a` is later than `b`; anything that is not a release sorts below every release. */
export function isNewer(a: string, b: string): boolean {
  const x = parts(a);
  if (!x) return false;
  const y = parts(b);
  if (!y) return true;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
}

/** The newer version in orqestria.com's answer, when it has a download for the target platform/arch, with its notes. */
export function parseLatest(
  body: unknown,
  current: string,
  target: UpdateTarget = { platform: 'darwin' },
): { version: string; dmg: string; installer?: string; sha256?: string; notes: ReleaseNotes | null } | null {
  if (typeof body !== 'object' || body === null) return null;
  const { version, mac, windows, linux } = body as {
    version?: unknown;
    mac?: { dmg?: unknown };
    windows?: Record<string, { installer?: unknown; sha256?: unknown }>;
    linux?: unknown;
  };
  if (typeof version !== 'string' || !isNewer(version, current)) return null;
  if (target.platform === 'win32') {
    const arch = target.arch ?? 'x64';
    const winArtifact = windows?.[arch];
    const installer = winArtifact?.installer;
    const sha256 = winArtifact?.sha256;
    if (
      typeof installer !== 'string' ||
      !isAllowedDownload(installer, { platform: 'win32', arch }) ||
      typeof sha256 !== 'string' ||
      !SHA256_RE.test(sha256)
    ) {
      return null;
    }
    return { version, dmg: installer, installer, sha256, notes: releaseNotes(body) };
  }
  if (target.platform === 'linux') {
    const artifact = linuxArtifact(linux, target.arch ?? 'x64');
    return artifact ? { version, dmg: artifact.appImage, sha256: artifact.sha256, notes: releaseNotes(body) } : null;
  }
  if (typeof mac?.dmg !== 'string') return null;
  return { version, dmg: mac.dmg, notes: releaseNotes(body) };
}

export async function checkOwnVersion(o: {
  current: string;
  url?: string;
  target?: UpdateTarget;
  fetch?: typeof globalThis.fetch;
}): Promise<{ failed: boolean; available: { version: string; dmg: string; installer?: string; sha256?: string; notes: ReleaseNotes | null } | null }> {
  const fetch = o.fetch ?? globalThis.fetch;
  const target = o.target ?? { platform: 'darwin' };
  const defaultUrl = target.platform === 'win32' ? LATEST_WINDOWS_URL : target.platform === 'linux' ? LATEST_LINUX_URL : LATEST_URL;
  try {
    const res = await fetch(o.url ?? defaultUrl, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return { failed: true, available: null };
    return { failed: false, available: parseLatest(await res.json(), o.current, target) };
  } catch {
    return { failed: true, available: null };
  }
}

/** True the first time a version is told about; remembered in `file` across starts. */
export function noticeOnce(file: string, version: string): boolean {
  try {
    if ((JSON.parse(readFileSync(file, 'utf8')) as { noticed?: unknown }).noticed === version) return false;
  } catch {
    // Not there yet, or unreadable: tell about it.
  }
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ noticed: version })}\n`);
  } catch {
    // Telling about it again next time is no harm.
  }
  return true;
}

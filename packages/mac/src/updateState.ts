/**
 * What the runtime says about updates (`/api/updates`, packages/server/src/updates.ts), as the
 * menu bar's Check for Updates needs it: whether this runtime looks at all, whether its last look
 * failed, and the newer version with its dmg when there is one. And the About panel, which names
 * the app's own version, its commit and the company.
 */

import { isAllowedDownload } from './guards.ts';

/** A release's notes per language; null when it came out without them (packages/server/src/updates.ts `described`). */
export type ReleaseNotes = { en: string; hu: string; de: string };

export interface UpdateTarget {
  platform: 'darwin' | 'win32' | 'linux';
  arch?: 'x64' | 'arm64';
}

/** The notes of a release in orqestria.com's answer, when it has any. */
export function releaseNotes(latest: unknown): ReleaseNotes | null {
  if (typeof latest !== 'object' || latest === null) return null;
  const { notes, described } = latest as { notes?: { en?: unknown; hu?: unknown; de?: unknown }; described?: unknown };
  if (described === false || typeof notes?.en !== 'string' || typeof notes.hu !== 'string' || typeof notes.de !== 'string') return null;
  return { en: notes.en, hu: notes.hu, de: notes.de };
}

export interface ShellUpdate {
  current: string;
  /** False in a source checkout (a developer's `npm start` the app shows), which does not look. */
  enabled: boolean;
  failed: boolean;
  /**
   * A newer version this app can download, with its notes; null when there is none, or it has no dmg.
   * `renew` is where updates are renewed, when the version came out after the licence's updates ended
   * (perpetual licence design): the menus offer that page instead of the download.
   */
  available: {
    version: string;
    dmg: string;
    installer?: string;
    sha256?: string;
    runtimeSha256?: string;
    rootfsSha256?: string;
    notes: ReleaseNotes | null;
    renew?: string;
  } | null;
}

const RENEW_URL = 'https://orqestria.com/price';
const SHA256_RE = /^[0-9a-fA-F]{64}$/;

const httpsOr = (url: unknown, fallback: string): string => {
  try {
    return typeof url === 'string' && new URL(url).protocol === 'https:' ? url : fallback;
  } catch {
    return fallback;
  }
};

/** The processor's AppImage in a release's `linux` part, when it is an orqestria.com download with its SHA-256. */
export function linuxArtifact(linux: unknown, arch: 'x64' | 'arm64'): { appImage: string; sha256: string } | null {
  if (typeof linux !== 'object' || linux === null) return null;
  const { appImage, sha256 } = ((linux as Record<string, { appImage?: unknown; sha256?: unknown } | undefined>)[arch]) ?? {};
  if (typeof appImage !== 'string' || !isAllowedDownload(appImage, { platform: 'linux', arch })) return null;
  if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) return null;
  return { appImage, sha256 };
}

export function parseUpdateState(
  ok: boolean,
  body: unknown,
  target: UpdateTarget = { platform: 'darwin' },
): ShellUpdate | null {
  if (!ok || typeof body !== 'object' || body === null) return null;
  const { current, enabled, failed, available, latest, covered, renewUrl } = body as {
    current?: unknown;
    enabled?: unknown;
    failed?: unknown;
    available?: unknown;
    latest?: {
      version?: unknown;
      mac?: { dmg?: unknown };
      windows?: Record<string, { installer?: unknown; sha256?: unknown; runtimeSha256?: unknown; rootfsSha256?: unknown }>;
      linux?: Record<string, { appImage?: unknown; sha256?: unknown }>;
    } | null;
    covered?: unknown;
    renewUrl?: unknown;
  };
  if (typeof current !== 'string' || typeof enabled !== 'boolean' || typeof failed !== 'boolean') return null;
  const version = latest?.version;
  if (available !== true || typeof version !== 'string') return { current, enabled, failed, available: null };

  if (target.platform === 'win32') {
    const arch = target.arch ?? 'x64';
    const winArtifact = latest?.windows?.[arch];
    const installer = winArtifact?.installer;
    const sha256 = winArtifact?.sha256;
    if (
      typeof installer !== 'string' ||
      !isAllowedDownload(installer, { platform: 'win32', arch }) ||
      typeof sha256 !== 'string' ||
      !SHA256_RE.test(sha256)
    ) {
      return { current, enabled, failed, available: null };
    }
    const runtimeSha256 = typeof winArtifact?.runtimeSha256 === 'string' && SHA256_RE.test(winArtifact.runtimeSha256)
      ? winArtifact.runtimeSha256
      : undefined;
    const rootfsSha256 = typeof winArtifact?.rootfsSha256 === 'string' && SHA256_RE.test(winArtifact.rootfsSha256)
      ? winArtifact.rootfsSha256
      : undefined;
    return {
      current,
      enabled,
      failed,
      available: {
        version,
        dmg: installer,
        installer,
        sha256,
        ...(runtimeSha256 ? { runtimeSha256 } : {}),
        ...(rootfsSha256 ? { rootfsSha256 } : {}),
        notes: releaseNotes(latest),
        ...(covered === false ? { renew: httpsOr(renewUrl, RENEW_URL) } : {}),
      },
    };
  }

  if (target.platform === 'linux') {
    const artifact = linuxArtifact(latest?.linux, target.arch ?? 'x64');
    if (!artifact) return { current, enabled, failed, available: null };
    return { current, enabled, failed, available: { version, dmg: artifact.appImage, sha256: artifact.sha256, notes: releaseNotes(latest), ...(covered === false ? { renew: httpsOr(renewUrl, RENEW_URL) } : {}) } };
  }

  const dmg = latest?.mac?.dmg;
  if (typeof dmg !== 'string') return { current, enabled, failed, available: null };
  return { current, enabled, failed, available: { version, dmg, notes: releaseNotes(latest), ...(covered === false ? { renew: httpsOr(renewUrl, RENEW_URL) } : {}) } };
}

const COMPANY = 'Wiredsign Zrt.'; // i18n-ignore: the company's name

/** macOS shows it as "Version 0.5.784 (40e9a27)" and the copyright line below. */
export function aboutPanel(o: { version: string; commit: string | null; year: number }): { applicationName: string; applicationVersion: string; version?: string; copyright: string } {
  return {
    applicationName: 'Orqestria',
    applicationVersion: o.version,
    ...(o.commit ? { version: o.commit } : {}),
    copyright: `© ${o.year} ${COMPANY}`, // i18n-ignore: a name and a year
  };
}

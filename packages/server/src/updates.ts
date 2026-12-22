/**
 * Looks for a newer Orqestria on orqestria.com (Mac app design, "Looking for updates"): 10 s after
 * start, every hour, and when the person asks. It reads one small public file and sends nothing
 * about the person or their projects; a failed look is retried at the next one and shown nowhere.
 * Installing is not done here: the page hands that to the Mac app's shell, or links the download.
 */
import { z } from 'zod';
import type { ShellKind } from './shellNotifier.ts';
import { compareVersions, type RuntimeVersion } from './version.ts';

export const DEFAULT_UPDATE_URL = 'https://orqestria.com/updates/latest.json';
export const DEFAULT_WINDOWS_UPDATE_URL = 'https://orqestria.com/updates/latest-windows.json';
export const DEFAULT_LINUX_UPDATE_URL = 'https://orqestria.com/updates/latest-linux.json';
export const UPDATE_INTERVAL_MS = 60 * 60_000;
/** How often the licence status file is read (licence/service.ts): it changes rarely. */
export const LICENCE_INTERVAL_MS = 6 * 60 * 60_000;

export const windowsArchArtifactSchema = z.object({
  installer: z.url().refine((url) => url.startsWith('https://')),
  sha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
  runtimeSha256: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(),
  rootfsSha256: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(),
});
export type WindowsArchArtifact = z.infer<typeof windowsArchArtifactSchema>;

/** A Linux AppImage: not code-signed (Linux has no standard), so its SHA-256 is what the app checks. */
export const linuxArchArtifactSchema = z.object({
  appImage: z.url().refine((url) => url.startsWith('https://')),
  sha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
});
export type LinuxArchArtifact = z.infer<typeof linuxArchArtifactSchema>;

export const latestReleaseSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  commit: z.string(),
  date: z.string(),
  notes: z.object({ en: z.url(), hu: z.url(), de: z.url() }),
  download: z.url(),
  sourceUrl: z.url().refine(url => url.startsWith('https://')).optional(),
  mac: z.object({ dmg: z.url() }).optional(),
  windows: z.object({
    x64: windowsArchArtifactSchema,
    arm64: windowsArchArtifactSchema,
  }).optional(),
  linux: z.object({
    x64: linuxArchArtifactSchema,
    arm64: linuxArchArtifactSchema,
  }).optional(),
  /** False when the release came out without notes: `notes` then links the shared page that says so, for older copies. */
  described: z.boolean().optional(),
});
export type LatestRelease = z.infer<typeof latestReleaseSchema>;

export const DEFAULT_RELEASES_URL = 'https://orqestria.com/updates/releases.json';
export const DEFAULT_WINDOWS_RELEASES_URL = 'https://orqestria.com/updates/releases-windows.json';
export const DEFAULT_LINUX_RELEASES_URL = 'https://orqestria.com/updates/releases-linux.json';

const httpsUrl = z.url().refine((url) => url.startsWith('https://'));

const releaseEntrySchema = z.object({
  sourceUrl: httpsUrl.optional(),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  download: z.url().refine((url) => url.startsWith('https://')),
  windows: z.object({
    x64: z.url().refine((url) => url.startsWith('https://')),
    arm64: z.url().refine((url) => url.startsWith('https://')),
  }).optional(),
  linux: z.object({ x64: httpsUrl, arm64: httpsUrl }).optional(),
});
/** The list as publishing writes it; a parse of the whole list (scripts/publish.ts) refuses any entry that is wrong. */
export const releasesSchema = z.array(releaseEntrySchema);

/** The releases kept on orqestria.com; none when it cannot be read (scripts/publish.ts writes the list). */
export async function fetchReleases(url = DEFAULT_RELEASES_URL, fetch: UpdateFetch = (u, init) => globalThis.fetch(u, init)): Promise<ReleaseEntry[]> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000), cache: 'no-store', credentials: 'omit' });
    if (!res.ok) return [];
    const list = JSON.parse(await res.text()) as unknown;
    // An entry that is wrong (not an https download) is left out; the others are still offered.
    return (Array.isArray(list) ? list : []).flatMap((entry) => {
      const parsed = releaseEntrySchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    });
  } catch {
    return [];
  }
}

/** A release kept on orqestria.com (updates/releases.json): what a licence past its support may still download. */
export interface ReleaseEntry {
  version: string;
  /** The day it was built (YYYY-MM-DD), as its runtime carries it. */
  date: string;
  download: string;
  sourceUrl?: string;
  windows?: {
    x64: string;
    arm64: string;
  } | undefined;
  linux?: {
    x64: string;
    arm64: string;
  } | undefined;
}

export interface UpdateState {
  current: string;
  currentLabel: string;
  /** False in a source checkout, which does not look. */
  enabled: boolean;
  checkedAt: string | null;
  /** The last look did not get a usable answer; `latest` is still the last good one. */
  failed: boolean;
  latest: LatestRelease | null;
  available: boolean;
  /** False when the newer version came out after a perpetual licence's updates ended: it is offered with renewal. */
  covered: boolean;
  /** Where updates are renewed, while a licence has a support date. */
  renewUrl: string | null;
}

/** The one request this makes: no headers, no cookies. */
export type UpdateFetch = (url: string, init: { signal: AbortSignal; cache: 'no-store'; credentials: 'omit' }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/**
 * Where a runtime looks: a release looks on orqestria.com, in the feed of the desktop app it runs in
 * (`shell`, read once at start by shellNotifier.ts `takeShell`), a source checkout only when told where.
 */
export function updateUrlFor(version: RuntimeVersion, env: NodeJS.ProcessEnv, shell: ShellKind | null): string | null {
  if (env.ORQESTRIA_UPDATE_URL) return env.ORQESTRIA_UPDATE_URL;
  if (version.source !== 'release') return null;
  return shell === 'windows' ? DEFAULT_WINDOWS_UPDATE_URL : shell === 'linux' ? DEFAULT_LINUX_UPDATE_URL : DEFAULT_UPDATE_URL;
}

/** Where a runtime looks for kept historical releases: the list of the desktop app it runs in. */
export function releasesUrlFor(env: NodeJS.ProcessEnv, shell: ShellKind | null): string {
  if (env.ORQESTRIA_RELEASES_URL) return env.ORQESTRIA_RELEASES_URL;
  return shell === 'windows' ? DEFAULT_WINDOWS_RELEASES_URL : shell === 'linux' ? DEFAULT_LINUX_RELEASES_URL : DEFAULT_RELEASES_URL;
}

export class UpdateService {
  private readonly current: RuntimeVersion;
  private readonly url: string | null;
  private readonly fetch: UpdateFetch;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly startDelayMs: number;
  private readonly timeoutMs: number;
  private checkedAt: string | null = null;
  private failed = false;
  private latest: LatestRelease | null = null;
  private inFlight: Promise<UpdateState> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private interval: NodeJS.Timeout | null = null;

  private readonly coverage: () => { supportUntil: string | null; renewUrl: string | null };

  constructor(deps: { current: RuntimeVersion; url: string | null; fetch?: UpdateFetch; now?: () => number; intervalMs?: number; startDelayMs?: number; timeoutMs?: number; coverage?: () => { supportUntil: string | null; renewUrl: string | null } }) {
    this.coverage = deps.coverage ?? (() => ({ supportUntil: null, renewUrl: null }));
    this.current = deps.current;
    this.url = deps.url;
    this.fetch = deps.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.now = deps.now ?? Date.now;
    this.intervalMs = deps.intervalMs ?? UPDATE_INTERVAL_MS;
    this.startDelayMs = deps.startDelayMs ?? 10_000;
    this.timeoutMs = deps.timeoutMs ?? 10_000;
  }

  state(): UpdateState {
    const enabled = this.url !== null;
    const { supportUntil, renewUrl } = this.coverage();
    // A release is covered when it was built on or before the day the licence's updates end.
    const covered = !this.latest || !supportUntil || Date.parse(`${this.latest.date}T00:00:00Z`) <= Date.parse(supportUntil);
    return {
      current: this.current.version,
      currentLabel: this.current.label,
      enabled,
      checkedAt: this.checkedAt,
      failed: this.failed,
      latest: this.latest,
      available: enabled && this.latest !== null && compareVersions(this.latest.version, this.current.version) === 1,
      covered,
      renewUrl: supportUntil ? renewUrl : null,
    };
  }

  /** Looks once; overlapping calls share the look. Never throws. */
  check(): Promise<UpdateState> {
    if (this.url === null) return Promise.resolve(this.state());
    this.inFlight ??= this.look(this.url).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  start(): void {
    if (this.timer || this.interval || this.url === null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.check();
      this.interval = setInterval(() => void this.check(), this.intervalMs);
      this.interval.unref();
    }, this.startDelayMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.interval) clearInterval(this.interval);
    this.timer = null;
    this.interval = null;
  }

  private async look(url: string): Promise<UpdateState> {
    let found: LatestRelease | null = null;
    try {
      const res = await this.fetch(url, { signal: AbortSignal.timeout(this.timeoutMs), cache: 'no-store', credentials: 'omit' });
      if (res.ok) {
        const parsed = latestReleaseSchema.safeParse(JSON.parse(await res.text()));
        if (parsed.success) found = parsed.data;
      }
    } catch {
      // Offline, too slow or not JSON: the next look tries again.
    }
    this.checkedAt = new Date(this.now()).toISOString();
    this.failed = found === null;
    if (found) this.latest = found;
    return this.state();
  }
}

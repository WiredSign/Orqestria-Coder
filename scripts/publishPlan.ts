/**
 * What publishing a release does on orqestria.com, worked out without touching anything
 * (scripts/publish.ts carries it out). The order is the point: the release's files first,
 * updates/latest.json only once they are all there, so nobody is offered a version whose files are
 * missing; then the releases beyond the newest `keep` go. Release notes are optional: a language
 * without its own reads another one (English first), and a release without any says so
 * (`described: false`), linking the shared page that says there is none for the copies that came
 * out before notes were optional (deploy/notes-none).
 */
import { sourceFile } from './correspondingSource.ts';
import { latestReleaseSchema, releasesSchema, type LatestRelease, type ReleaseEntry } from '../packages/server/src/updates.ts';
import { compareVersions, parseVersion } from '../packages/server/src/version.ts';

export const DOWNLOAD_BASE = 'https://orqestria.com/download';
/** The shared page, per language, for a release without notes (deploy/notes-none, published with every release). */
export const NO_NOTES = `${DOWNLOAD_BASE}/notes-none`;
const LANGUAGES = ['en', 'hu', 'de'] as const;

/**
 * The kept releases as orqestria.com lists them now. Only a missing list (404, before the first
 * publish that writes one) counts as none: any other failure stops publishing before anything is
 * uploaded, because planning without the list would remove every monthly release.
 */
export async function knownReleases(fetchList: () => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>): Promise<ReleaseEntry[]> {
  let res: Awaited<ReturnType<typeof fetchList>>;
  try {
    res = await fetchList();
  } catch (error) {
    throw new Error(`cannot read updates/releases.json (${(error as Error).message}); nothing was published`);
  }
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`cannot read updates/releases.json (HTTP ${res.status}); nothing was published`);
  const parsed = releasesSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new Error('updates/releases.json is not what publishing writes; nothing was published');
  return parsed.data;
}

export type PublishStep =
  | { kind: 'upload'; files: string[] }
  | { kind: 'latest' }
  | { kind: 'releases' }
  | { kind: 'latest-windows' }
  | { kind: 'releases-windows' }
  | { kind: 'latest-linux' }
  | { kind: 'releases-linux' }
  | { kind: 'remove'; versions: string[] };

export interface WindowsArchBuildInput {
  file: string;
  sha256: string;
  runtimeSha256: string;
  rootfsSha256: string;
}

/** A Linux AppImage as release/<version>/linux-manifest.json names it (packages/mac/scripts/buildLinux.ts). */
export interface LinuxArchBuildInput {
  file: string;
  sha256: string;
}

const SHA256_RE = /^[0-9a-fA-F]{64}$/;

function validateLinuxArtifacts(
  files: string[],
  linux: { x64?: LinuxArchBuildInput; arm64?: LinuxArchBuildInput },
): { x64: LinuxArchBuildInput; arm64: LinuxArchBuildInput } {
  for (const arch of ['x64', 'arm64'] as const) {
    const entry = linux[arch];
    if (!entry) throw new Error(`missing Linux ${arch} artifact metadata`); // i18n-ignore
    if (!entry.file.endsWith(`-${arch}.AppImage`) || !files.includes(entry.file)) throw new Error(`missing Linux ${arch} AppImage in release files`); // i18n-ignore
    if (!SHA256_RE.test(entry.sha256)) throw new Error(`invalid SHA-256 hash for Linux ${arch} AppImage`); // i18n-ignore
  }
  return { x64: linux.x64!, arm64: linux.arm64! };
}

/** The `linux` part of a feed and of a releases entry, for the files of `version`. */
function linuxFeed(url: (file: string) => string, linux: { x64: LinuxArchBuildInput; arm64: LinuxArchBuildInput }) {
  return {
    latest: { x64: { appImage: url(linux.x64.file), sha256: linux.x64.sha256 }, arm64: { appImage: url(linux.arm64.file), sha256: linux.arm64.sha256 } },
    entry: { x64: url(linux.x64.file), arm64: url(linux.arm64.file) },
  };
}

function validateWindowsArtifacts(
  files: string[],
  windows: { x64?: WindowsArchBuildInput; arm64?: WindowsArchBuildInput },
): { x64: WindowsArchBuildInput; arm64: WindowsArchBuildInput } {
  for (const arch of ['x64', 'arm64'] as const) {
    const entry = windows[arch];
    if (!entry) throw new Error(`missing Windows ${arch} artifact metadata`); // i18n-ignore
    if (!entry.file.endsWith(`-${arch}.exe`) || !files.includes(entry.file)) {
      throw new Error(`missing verified Windows ${arch} installer in release files`); // i18n-ignore
    }
    if (!SHA256_RE.test(entry.sha256) || !SHA256_RE.test(entry.runtimeSha256) || !SHA256_RE.test(entry.rootfsSha256)) {
      throw new Error(`invalid SHA-256 hash for Windows ${arch} artifact`); // i18n-ignore
    }
  }
  return { x64: windows.x64!, arm64: windows.arm64! };
}

export function planPublish(o: {
  version: string;
  commit: string;
  date: string;
  files: string[];
  existing: string[];
  keep: number;
  /** What scripts/release.ts built it from: only a fresh clone of origin/main may reach testers. */
  source: 'origin/main' | 'head';
  /** The version updates/latest.json offers now, if any. */
  live: string | null;
  /** updates/releases.json as it is now: the kept releases with their days (perpetual licence design). */
  releases?: ReleaseEntry[];
  /** Shared folders still referenced by another platform's published feeds. */
  protectedVersions?: string[];
  /** Optional verified Windows x64 + arm64 build metadata when publishing a combined release. */
  windows?: {
    x64?: WindowsArchBuildInput;
    arm64?: WindowsArchBuildInput;
  };
  /** Optional Linux x64 + arm64 AppImages with their SHA-256, when publishing a combined release. */
  linux?: { x64?: LinuxArchBuildInput; arm64?: LinuxArchBuildInput };
}): { steps: PublishStep[]; latest: LatestRelease; releases: ReleaseEntry[] } {
  if (o.source !== 'origin/main') throw new Error('only a release built from origin/main can be published');
  // A branch build counts its own commits and could outnumber main; an older version would roll the feed back.
  if (o.live !== null && compareVersions(o.version, o.live) !== 1) throw new Error(`${o.version} is not newer than the published ${o.live}`);
  const url = (file: string) => `${DOWNLOAD_BASE}/${o.version}/${file}`;
  const dmg = o.files.find((file) => file.endsWith('.dmg'));
  const written = LANGUAGES.filter((lang) => o.files.includes(`notes/${lang}.html`));
  if (!dmg && !written.length) throw new Error('nothing to offer: neither a dmg nor release notes');
  const win = o.windows ? validateWindowsArtifacts(o.files, o.windows) : null;
  const lin = o.linux ? linuxFeed(url, validateLinuxArtifacts(o.files, o.linux)) : null;
  const fallback = written.includes('en') ? 'en' : written[0];
  const notes = Object.fromEntries(LANGUAGES.map((lang) => [lang, fallback ? url(`notes/${written.includes(lang) ? lang : fallback}.html`) : `${NO_NOTES}/${lang}.html`]));
  const latest = latestReleaseSchema.parse({
    version: o.version,
    commit: o.commit,
    ...(o.files.includes(sourceFile(o.version)) ? { sourceUrl: url(sourceFile(o.version)) } : {}),
    date: o.date,
    notes,
    ...(fallback ? {} : { described: false }),
    // Until there is a dmg there is no public download: a browser or tarball copy is shown the notes.
    download: url(dmg ?? `notes/${fallback}.html`),
    ...(dmg ? { mac: { dmg: url(dmg) } } : {}),
    ...(win
      ? {
          windows: {
            x64: {
              installer: url(win.x64.file),
              sha256: win.x64.sha256,
              runtimeSha256: win.x64.runtimeSha256,
              rootfsSha256: win.x64.rootfsSha256,
            },
            arm64: {
              installer: url(win.arm64.file),
              sha256: win.arm64.sha256,
              runtimeSha256: win.arm64.runtimeSha256,
              rootfsSha256: win.arm64.rootfsSha256,
            },
          },
        }
      : {}),
    ...(lin ? { linux: lin.latest } : {}),
  });
  const releases = [...new Set([...o.existing.filter((name) => parseVersion(name) !== null), o.version])].sort((a, b) => compareVersions(b, a));
  // The newest `keep`, plus the newest release of every calendar month, so a licence past its support
  // can still download the last version it covers. A folder with no entry has no day: only the newest count for it.
  const dated = new Map<string, ReleaseEntry>((o.releases ?? []).map((entry) => [entry.version, entry]));
  dated.set(o.version, {
    version: o.version,
    date: o.date,
    download: latest.download, ...(latest.sourceUrl ? { sourceUrl: latest.sourceUrl } : {}),
    ...(win ? { windows: { x64: url(win.x64.file), arm64: url(win.arm64.file) } } : {}),
    ...(lin ? { linux: lin.entry } : {}),
  });
  const kept = new Set(releases.slice(0, o.keep));
  const months = new Set<string>();
  for (const version of releases) {
    const month = dated.get(version)?.date.slice(0, 7);
    if (month && !months.has(month)) {
      months.add(month);
      kept.add(version);
    }
  }
  const protectedVersions = new Set(o.protectedVersions ?? []);
  const remove = releases.filter((version) => !kept.has(version) && version !== o.version && !protectedVersions.has(version));
  const list = releases.filter((version) => kept.has(version) && dated.has(version)).map((version) => dated.get(version)!);
  const steps: PublishStep[] = [{ kind: 'upload', files: [...o.files] }, { kind: 'latest' }, { kind: 'releases' }];
  if (remove.length) steps.push({ kind: 'remove', versions: remove });
  return { steps, latest, releases: list };
}

/**
 * Plans publishing `updates/latest-windows.json` and `updates/releases-windows.json`.
 * Requires both x64 and arm64 signed installers and verified runtime/rootfs hashes for the same
 * version before advancing the Windows feed, while keeping the Mac feed (`planPublish`) independent.
 */
export function planWindowsPublish(o: {
  version: string;
  commit: string;
  date: string;
  files: string[];
  existing: string[];
  keep: number;
  source: 'origin/main' | 'head';
  live: string | null;
  releases?: ReleaseEntry[];
  windows: {
    x64?: WindowsArchBuildInput;
    arm64?: WindowsArchBuildInput;
  };
}): { steps: PublishStep[]; latest: LatestRelease; releases: ReleaseEntry[] } {
  if (o.source !== 'origin/main') throw new Error('only a release built from origin/main can be published'); // i18n-ignore
  if (o.live !== null && compareVersions(o.version, o.live) !== 1) throw new Error(`${o.version} is not newer than the published ${o.live}`); // i18n-ignore

  const { x64, arm64 } = validateWindowsArtifacts(o.files, o.windows);
  const url = (file: string) => `${DOWNLOAD_BASE}/${o.version}/${file}`;
  const written = LANGUAGES.filter((lang) => o.files.includes(`notes/${lang}.html`));
  const fallback = written.includes('en') ? 'en' : written[0];
  const notes = Object.fromEntries(LANGUAGES.map((lang) => [lang, fallback ? url(`notes/${written.includes(lang) ? lang : fallback}.html`) : `${NO_NOTES}/${lang}.html`]));

  const latest = latestReleaseSchema.parse({
    version: o.version,
    commit: o.commit,
    ...(o.files.includes(sourceFile(o.version)) ? { sourceUrl: url(sourceFile(o.version)) } : {}),
    date: o.date,
    notes,
    ...(fallback ? {} : { described: false }),
    download: url(x64.file),
    windows: {
      x64: {
        installer: url(x64.file),
        sha256: x64.sha256,
        runtimeSha256: x64.runtimeSha256,
        rootfsSha256: x64.rootfsSha256,
      },
      arm64: {
        installer: url(arm64.file),
        sha256: arm64.sha256,
        runtimeSha256: arm64.runtimeSha256,
        rootfsSha256: arm64.rootfsSha256,
      },
    },
  });

  const releases = [...new Set([...o.existing.filter((name) => parseVersion(name) !== null), o.version])].sort((a, b) => compareVersions(b, a));
  const dated = new Map<string, ReleaseEntry>((o.releases ?? []).map((entry) => [entry.version, entry]));
  dated.set(o.version, {
    version: o.version,
    date: o.date,
    download: latest.download, ...(latest.sourceUrl ? { sourceUrl: latest.sourceUrl } : {}),
    windows: {
      x64: url(x64.file),
      arm64: url(arm64.file),
    },
  });
  const kept = new Set(releases.slice(0, o.keep));
  const months = new Set<string>();
  for (const version of releases) {
    const month = dated.get(version)?.date.slice(0, 7);
    if (month && !months.has(month)) {
      months.add(month);
      kept.add(version);
    }
  }
  const remove = releases.filter((version) => !kept.has(version) && version !== o.version);
  const list = releases.filter((version) => kept.has(version) && dated.has(version)).map((version) => dated.get(version)!);
  const steps: PublishStep[] = [{ kind: 'upload', files: [...o.files] }, { kind: 'latest-windows' }, { kind: 'releases-windows' }];
  if (remove.length) steps.push({ kind: 'remove', versions: remove });
  return { steps, latest, releases: list };
}

/**
 * Completes a release whose Mac side another publish already put out (`publish-release -- <v> --windows-only`):
 * only when the Mac feed offers this very version and commit, so both feeds offer the same code. It plans
 * the two installers and the Windows feeds alone: the published dmg stays as it is, and only a full
 * publish removes old version folders, which the Mac and Windows downloads share.
 */
export function planWindowsOnly(o: Parameters<typeof planWindowsPublish>[0] & { mac: { version?: string; commit?: string } | null }): {
  files: string[];
  latest: LatestRelease;
  releases: ReleaseEntry[];
} {
  if (!o.mac || o.mac.version !== o.version || o.mac.commit !== o.commit) {
    const offered = o.mac ? `${o.mac.version ?? '?'} (${o.mac.commit ?? '?'})` : 'nothing';
    throw new Error(`--windows-only completes a published release, but the Mac feed offers ${offered}, not ${o.version} (${o.commit})`); // i18n-ignore
  }
  const { latest, releases } = planWindowsPublish(o);
  return { files: [o.windows.x64!.file, o.windows.arm64!.file, ...(latest.sourceUrl ? [sourceFile(o.version)] : [])], latest, releases };
}

/**
 * Plans publishing `updates/latest-linux.json` and `updates/releases-linux.json`: both AppImages and
 * their SHA-256 for the same version, or the Linux feed does not move. Version folders are shared,
 * so only the Mac publish (`planPublish`, with every platform's live versions protected) removes any.
 */
export function planLinuxPublish(o: {
  version: string;
  commit: string;
  date: string;
  files: string[];
  existing: string[];
  keep: number;
  source: 'origin/main' | 'head';
  live: string | null;
  releases?: ReleaseEntry[];
  linux: { x64?: LinuxArchBuildInput; arm64?: LinuxArchBuildInput };
}): { steps: PublishStep[]; latest: LatestRelease; releases: ReleaseEntry[] } {
  if (o.source !== 'origin/main') throw new Error('only a release built from origin/main can be published'); // i18n-ignore
  if (o.live !== null && compareVersions(o.version, o.live) !== 1) throw new Error(`${o.version} is not newer than the published ${o.live}`); // i18n-ignore
  const linux = validateLinuxArtifacts(o.files, o.linux);
  const url = (file: string) => `${DOWNLOAD_BASE}/${o.version}/${file}`;
  const feed = linuxFeed(url, linux);
  const written = LANGUAGES.filter((lang) => o.files.includes(`notes/${lang}.html`));
  const fallback = written.includes('en') ? 'en' : written[0];
  const notes = Object.fromEntries(LANGUAGES.map((lang) => [lang, fallback ? url(`notes/${written.includes(lang) ? lang : fallback}.html`) : `${NO_NOTES}/${lang}.html`]));
  const latest = latestReleaseSchema.parse({
    version: o.version,
    commit: o.commit,
    ...(o.files.includes(sourceFile(o.version)) ? { sourceUrl: url(sourceFile(o.version)) } : {}),
    date: o.date,
    notes,
    ...(fallback ? {} : { described: false }),
    download: url(linux.x64.file),
    linux: feed.latest,
  });
  const releases = [...new Set([...o.existing.filter((name) => parseVersion(name) !== null), o.version])].sort((a, b) => compareVersions(b, a));
  const dated = new Map<string, ReleaseEntry>((o.releases ?? []).map((entry) => [entry.version, entry]));
  dated.set(o.version, { version: o.version, date: o.date, download: latest.download, ...(latest.sourceUrl ? { sourceUrl: latest.sourceUrl } : {}), linux: feed.entry });
  const kept = new Set(releases.slice(0, o.keep));
  const months = new Set<string>();
  for (const version of releases) {
    const month = dated.get(version)?.date.slice(0, 7);
    if (month && !months.has(month)) {
      months.add(month);
      kept.add(version);
    }
  }
  const list = releases.filter((version) => kept.has(version) && dated.has(version)).map((version) => dated.get(version)!);
  return { steps: [{ kind: 'upload', files: [...o.files] }, { kind: 'latest-linux' }, { kind: 'releases-linux' }], latest, releases: list };
}

/**
 * Completes a release whose Mac side another publish already put out (`publish-release -- <v> --linux-only`),
 * only when the Mac feed offers this very version and commit: the two AppImages and the Linux feeds, nothing else.
 */
export function planLinuxOnly(o: Parameters<typeof planLinuxPublish>[0] & { mac: { version?: string; commit?: string } | null }): {
  files: string[];
  latest: LatestRelease;
  releases: ReleaseEntry[];
} {
  if (!o.mac || o.mac.version !== o.version || o.mac.commit !== o.commit) {
    const offered = o.mac ? `${o.mac.version ?? '?'} (${o.mac.commit ?? '?'})` : 'nothing';
    throw new Error(`--linux-only completes a published release, but the Mac feed offers ${offered}, not ${o.version} (${o.commit})`); // i18n-ignore
  }
  const { latest, releases } = planLinuxPublish(o);
  return { files: [o.linux.x64!.file, o.linux.arm64!.file, ...(latest.sourceUrl ? [sourceFile(o.version)] : [])], latest, releases };
}

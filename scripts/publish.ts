/**
 * Publishes a release made by scripts/release.ts to orqestria.com (Mac app design, "Where releases
 * live"), as user `publisher` through the `orqestria-publisher` SSH alias (deploy/orqestria-web/README.md):
 *
 *   npm run publish-release -- <version>
 *   npm run publish-release -- <version> --windows-only
 *   npm run publish-release -- <version> --linux-only
 *   npm run publish-release -- <version> --public-source-only
 *
 * `--windows-only` and `--linux-only` complete a release whose Mac side another publish already put
 * out from the same commit (scripts/publishPlan.ts planWindowsOnly, planLinuxOnly): the two Windows
 * installers or Linux AppImages, their corresponding source and that platform's feeds.
 *
 * A publish also puts the release's source into the public repository (scripts/publicSource.ts): prepared
 * before the first upload, pushed once the release is out. `--public-source-only` repeats that push for the
 * release the Mac feed offers.
 *
 * release/<version>/notes/{en,hu,de}.html are optional: an agent drafts them from
 * release/<version>/commits.txt and the person approves them, or the release goes out without them
 * (scripts/publishPlan.ts says what a missing language or none at all links). The tarball is not
 * published; it is not offered publicly. The steps come from scripts/publishPlan.ts, in its order: the files, then
 * updates/latest.json, then the releases beyond the newest three. Last, the local release/ folder
 * keeps its newest five (scripts/localReleases.ts).
 */
import { execFileSync } from 'node:child_process';
import { checkSource, runtimeCommit, sourceFile } from './correspondingSource.ts';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LINUX_RELEASES_URL,
  DEFAULT_LINUX_UPDATE_URL,
  DEFAULT_RELEASES_URL,
  DEFAULT_UPDATE_URL,
  DEFAULT_WINDOWS_RELEASES_URL,
  DEFAULT_WINDOWS_UPDATE_URL,
  latestReleaseSchema,
  type ReleaseEntry,
} from '../packages/server/src/updates.ts';
import { pruneLocalReleases } from './localReleases.ts';
import { preparePublicSource } from './publicSource.ts';
import { readReleaseOrganization, readReleaseToken, registerSentryRelease } from './sentryRelease.ts';
import { knownReleases, planLinuxOnly, planLinuxPublish, planPublish, planWindowsOnly, planWindowsPublish, type LinuxArchBuildInput, type WindowsArchBuildInput } from './publishPlan.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOST = 'orqestria-publisher';
const KEEP = 3;
/** Releases kept in this checkout's release/ folder. */
const KEEP_LOCAL = 5;
const PERMS = '--chmod=Du=rwx,Dgo=rx,Fu=rw,Fgo=r';
/** Files in release/<version>/ that are working material, not part of the release. */
const NOT_PUBLISHED = new Set(['commits.txt', 'source-receipt.json', 'source-review.json', 'source.json', 'windows-manifest.json', 'linux-manifest.json', '.DS_Store']);

const versionArgument = process.argv[2];
if (!versionArgument || !/^\d+\.\d+\.\d+$/.test(versionArgument)) throw new Error('usage: npm run publish-release -- <version>');
const version: string = versionArgument;
const dir = join(ROOT, 'release', version);
const commit = readCommit();
checkSource(dir, version, commit);

const files = walk(dir).map((file) => relative(dir, file)).filter((file) => !NOT_PUBLISHED.has(file.split('/').at(-1)!));
const date = readDate();
const source = readSource();
const windowsOnly = process.argv.slice(3).includes('--windows-only');
const linuxOnly = process.argv.slice(3).includes('--linux-only');
if (windowsOnly && linuxOnly) throw new Error('choose only one platform completion mode'); // i18n-ignore release tooling diagnostic
if (process.argv.slice(3).includes('--public-source-only')) {
  const offered = (await (await fetch(DEFAULT_UPDATE_URL, { cache: 'no-store' })).json()) as { version?: string; commit?: string };
  if (offered.version !== version || offered.commit !== commit) throw new Error(`the Mac feed offers ${offered.version}, not ${version} (${commit})`); // i18n-ignore release tooling diagnostic
  const push = await publicSource();
  push?.();
  console.log(push ? `the public repository has v${version}` : `the public repository already had v${version}`);
  process.exit(0);
}
// A normal release is a single three-platform candidate; incomplete manifests must not silently become a Mac-only release.
const windows = linuxOnly ? null : readPlatformManifest('windows');
const linux = windowsOnly ? null : readPlatformManifest('linux');
if (windowsOnly) {
  await publishWindowsOnly();
  process.exit(0);
}
if (linuxOnly) {
  await publishLinuxOnly();
  process.exit(0);
}
if (!files.includes(`Orqestria-${version}.dmg`) || files.filter(file => file.endsWith('.dmg')).length !== 1) {
  throw new Error(`common release requires exactly one Mac package named Orqestria-${version}.dmg; nothing was published`); // i18n-ignore release tooling diagnostic
}
const live = await fetch(DEFAULT_UPDATE_URL, { cache: 'no-store' })
  .then(async (res) => (res.ok ? ((await res.json()) as { version?: string }).version ?? null : null))
  .catch(() => null);
// The kept releases and their days, which decide what stays (one a month) and what a licence past its support may download.
const known: ReleaseEntry[] = await knownReleases(() => fetch(DEFAULT_RELEASES_URL, { cache: 'no-store' }));
// A branch build, an older version or a release with nothing to offer stops it here, before anything is uploaded.
planPublish({ version, commit, date, files, existing: [], keep: KEEP, source, live, releases: known, ...(windows ? { windows } : {}) });
// Version folders are shared: a Mac-only publish must also retain every Windows download.
// An unreadable Windows feed stops before upload or cleanup; only 404 means it does not exist yet.
const windowsLive = await fetch(DEFAULT_WINDOWS_UPDATE_URL, { cache: 'no-store' }).then(async (res) => {
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`cannot read updates/latest-windows.json (HTTP ${res.status}); nothing was published`); // i18n-ignore
  return latestReleaseSchema.parse(await res.json()).version;
});
const windowsKnown: ReleaseEntry[] = await knownReleases(() => fetch(DEFAULT_WINDOWS_RELEASES_URL, { cache: 'no-store' }));
if (windows) {
  planWindowsPublish({ version, commit, date, files, existing: [], keep: KEEP, source, live: windowsLive, releases: windowsKnown, windows });
}
// The Linux downloads share the version folders too, read the same way.
const linuxLive = await fetch(DEFAULT_LINUX_UPDATE_URL, { cache: 'no-store' }).then(async (res) => {
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`cannot read updates/latest-linux.json (HTTP ${res.status}); nothing was published`); // i18n-ignore
  return latestReleaseSchema.parse(await res.json()).version;
});
const linuxKnown: ReleaseEntry[] = await knownReleases(() => fetch(DEFAULT_LINUX_RELEASES_URL, { cache: 'no-store' }));
if (linux) {
  planLinuxPublish({ version, commit, date, files, existing: [], keep: KEEP, source, live: linuxLive, releases: linuxKnown, linux });
}
// A conflict with a change made in public stops here, before anything is uploaded.
const pushPublicSource = await publicSource();
const existing = execFileSync('rsync', ['--list-only', `${HOST}:./`], { encoding: 'utf8' })
  .split('\n')
  .map((line) => line.trim().split(/\s+/).at(-1) ?? '')
  .filter((name) => name && name !== '.');
const windowsPlan = windows
  ? planWindowsPublish({ version, commit, date, files, existing, keep: KEEP, source, live: windowsLive, releases: windowsKnown, windows })
  : null;
const linuxPlan = linux
  ? planLinuxPublish({ version, commit, date, files, existing, keep: KEEP, source, live: linuxLive, releases: linuxKnown, linux })
  : null;
const protectedWindowsLive = windowsPlan?.latest.version ?? windowsLive;
const protectedLinuxLive = linuxPlan?.latest.version ?? linuxLive;
const protectedVersions = [
  ...(windowsPlan?.releases ?? windowsKnown).map((entry) => entry.version),
  ...(protectedWindowsLive ? [protectedWindowsLive] : []),
  ...(linuxPlan?.releases ?? linuxKnown).map((entry) => entry.version),
  ...(protectedLinuxLive ? [protectedLinuxLive] : []),
];
const { steps, latest, releases } = planPublish({ version, commit, date, files, existing, keep: KEEP, source, live, releases: known, protectedVersions, ...(windows ? { windows } : {}), ...(linux ? { linux } : {}) });

const scratch = mkdtempSync(join(tmpdir(), 'orqestria-publish-'));
try {
  for (const step of steps) {
    if (step.kind === 'upload') {
      execFileSync('rsync', ['-r', PERMS, ...[...NOT_PUBLISHED].flatMap((f) => ['--exclude', f]), `${dir}/`, `${HOST}:${version}/`], { stdio: 'inherit' });
      console.log(`uploaded ${step.files.length} file(s) to /download/${version}/`);
      // The testers' guide (deploy/testers), the same for every test build.
      execFileSync('rsync', ['-r', '--delete', PERMS, `${join(ROOT, 'deploy', 'testers')}/`, `${HOST}:testers/`], { stdio: 'inherit' });
      console.log('updated /download/testers/');
      // The page a release without notes links for copies that came out before notes were optional.
      execFileSync('rsync', ['-r', '--delete', PERMS, `${join(ROOT, 'deploy', 'notes-none')}/`, `${HOST}:notes-none/`], { stdio: 'inherit' });
    } else if (step.kind === 'latest') {
      // A separate rsync once the files are there: rsync writes to a temporary name and renames it into
      // place, so nobody reads a half-written latest.json. This is per-file atomicity, not a
      // transaction across platform feeds; common activation still needs the server-side generation
      // switch described in docs/qa/combined-release-activation-2026-12-07.md.
      mkdirSync(join(scratch, 'updates'), { recursive: true });
      writeFileSync(join(scratch, 'updates', 'latest.json'), `${JSON.stringify(latest, null, 2)}\n`);
      if (windowsPlan) {
        writeFileSync(join(scratch, 'updates', 'latest-windows.json'), `${JSON.stringify(windowsPlan.latest, null, 2)}\n`);
      }
      if (linuxPlan) {
        writeFileSync(join(scratch, 'updates', 'latest-linux.json'), `${JSON.stringify(linuxPlan.latest, null, 2)}\n`);
      }
      execFileSync('rsync', ['-r', PERMS, `${scratch}/updates/`, `${HOST}:updates/`], { stdio: 'inherit' });
      console.log(`latest.json${windowsPlan ? ', latest-windows.json' : ''}${linuxPlan ? ', latest-linux.json' : ''} now offer(s) ${version}`);
    } else if (step.kind === 'releases') {
      mkdirSync(join(scratch, 'releases'), { recursive: true });
      writeFileSync(join(scratch, 'releases', 'releases.json'), `${JSON.stringify(releases, null, 2)}\n`);
      if (windowsPlan) {
        writeFileSync(join(scratch, 'releases', 'releases-windows.json'), `${JSON.stringify(windowsPlan.releases, null, 2)}\n`);
      }
      if (linuxPlan) {
        writeFileSync(join(scratch, 'releases', 'releases-linux.json'), `${JSON.stringify(linuxPlan.releases, null, 2)}\n`);
      }
      execFileSync('rsync', ['-r', PERMS, `${scratch}/releases/`, `${HOST}:updates/`], { stdio: 'inherit' });
      console.log(`releases.json lists ${releases.length} release(s)`);
    } else if (step.kind === 'remove') {
      const empty = join(scratch, 'empty');
      mkdirSync(empty, { recursive: true });
      for (const old of step.versions) {
        execFileSync('rsync', ['-r', '--delete', '--include', `/${old}/***`, '--exclude', '*', `${empty}/`, `${HOST}:./`], { stdio: 'inherit' });
      }
      console.log(`removed ${step.versions.join(', ')}`);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

// Sentry learns the release, so issues resolved "in the next release" name this version (scripts/sentryRelease.ts).
const sentryRelease = await registerSentryRelease({ version, commit, token: readReleaseToken(), organization: readReleaseOrganization() });
console.log(sentryRelease === 'registered' ? `Sentry knows release orqestria@${version}`
  : sentryRelease === 'skipped' ? 'Sentry release skipped: no token or organization (scripts/sentryRelease.ts)'
    : `Sentry release orqestria@${version} not registered; register it by hand so fixes name it`);

// The release is out by now, so a push that fails is reported with the command that repeats it.
try {
  pushPublicSource?.();
  console.log(`the public repository has v${version}`);
} catch (error) {
  process.exitCode = 1;
  console.error(`${version} is published, but the public repository is not updated: ${(error as Error).message}\nRun: npm run publish-release -- ${version} --public-source-only`);
}

// The release is out: a clean-up that fails must not make it look unpublished.
try {
  const removed = pruneLocalReleases(join(ROOT, 'release'), version, KEEP_LOCAL);
  if (removed.length) console.log(`removed local release(s) ${removed.join(', ')}`);
} catch (error) {
  console.warn(`old local releases not removed: ${(error as Error).message}`);
}

/** This release's source for the public repository, compared with the previous release's archive as it was published. */
function publicSource(): ReturnType<typeof preparePublicSource> {
  return preparePublicSource({
    version,
    archive: join(dir, sourceFile(version)),
    previousArchive: async (previous) => {
      const url = `https://orqestria.com/download/${previous}/${sourceFile(previous)}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`cannot read ${url} (HTTP ${res.status}); nothing was sent to the public repository`); // i18n-ignore release tooling diagnostic
      const file = join(mkdtempSync(join(tmpdir(), 'orqestria-previous-source-')), sourceFile(previous));
      writeFileSync(file, Buffer.from(await res.arrayBuffer()));
      return file;
    },
  });
}

/** The Windows installers and feeds of a release the Mac feed already offers from the same commit; nothing else changes. */
async function publishWindowsOnly(): Promise<void> {
  if (!windows) throw new Error(`release ${version} has no windows-manifest.json: build it with --windows`);
  const read = (url: string) => fetch(url, { cache: 'no-store' }).then(async (res) => (res.ok ? (await res.json()) as { version?: string; commit?: string } : null)).catch(() => null);
  const mac = await read(DEFAULT_UPDATE_URL);
  const windowsLive = (await read(DEFAULT_WINDOWS_UPDATE_URL))?.version ?? null;
  const known = await knownReleases(() => fetch(DEFAULT_WINDOWS_RELEASES_URL, { cache: 'no-store' }));
  const existing = execFileSync('rsync', ['--list-only', `${HOST}:./`], { encoding: 'utf8' })
    .split('\n').map((line) => line.trim().split(/\s+/).at(-1) ?? '').filter((name) => name && name !== '.');
  const plan = planWindowsOnly({ version, commit, date, files, existing, keep: KEEP, source, live: windowsLive, releases: known, windows, mac });
  for (const file of plan.files) execFileSync('rsync', [PERMS, join(dir, file), `${HOST}:${version}/`], { stdio: 'inherit' });
  console.log(`uploaded ${plan.files.join(', ')} to /download/${version}/`);
  const scratch = mkdtempSync(join(tmpdir(), 'orqestria-publish-'));
  try {
    // The installers first, then the feed that offers them, then the list, as a full publish does.
    mkdirSync(join(scratch, 'updates'), { recursive: true });
    writeFileSync(join(scratch, 'updates', 'latest-windows.json'), `${JSON.stringify(plan.latest, null, 2)}\n`);
    execFileSync('rsync', ['-r', PERMS, `${scratch}/updates/`, `${HOST}:updates/`], { stdio: 'inherit' });
    console.log(`latest-windows.json now offers ${version}`);
    mkdirSync(join(scratch, 'releases'), { recursive: true });
    writeFileSync(join(scratch, 'releases', 'releases-windows.json'), `${JSON.stringify(plan.releases, null, 2)}\n`);
    execFileSync('rsync', ['-r', PERMS, `${scratch}/releases/`, `${HOST}:updates/`], { stdio: 'inherit' });
    console.log(`releases-windows.json lists ${plan.releases.length} release(s)`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The Linux AppImages and feeds of a release the Mac feed already offers from the same commit; nothing else changes. */
async function publishLinuxOnly(): Promise<void> {
  if (!linux) throw new Error(`release ${version} has no linux-manifest.json: build it with --linux`); // i18n-ignore
  const read = (url: string) => fetch(url, { cache: 'no-store' }).then(async (res) => (res.ok ? (await res.json()) as { version?: string; commit?: string } : null)).catch(() => null);
  const mac = await read(DEFAULT_UPDATE_URL);
  const linuxLive = (await read(DEFAULT_LINUX_UPDATE_URL))?.version ?? null;
  const known = await knownReleases(() => fetch(DEFAULT_LINUX_RELEASES_URL, { cache: 'no-store' }));
  const existing = execFileSync('rsync', ['--list-only', `${HOST}:./`], { encoding: 'utf8' })
    .split('\n').map((line) => line.trim().split(/\s+/).at(-1) ?? '').filter((name) => name && name !== '.');
  const plan = planLinuxOnly({ version, commit, date, files, existing, keep: KEEP, source, live: linuxLive, releases: known, linux, mac });
  for (const file of plan.files) execFileSync('rsync', [PERMS, join(dir, file), `${HOST}:${version}/`], { stdio: 'inherit' });
  console.log(`uploaded ${plan.files.join(', ')} to /download/${version}/`);
  // The testers' guide, which tells how to open the AppImage.
  execFileSync('rsync', ['-r', '--delete', PERMS, `${join(ROOT, 'deploy', 'testers')}/`, `${HOST}:testers/`], { stdio: 'inherit' });
  const scratch = mkdtempSync(join(tmpdir(), 'orqestria-publish-'));
  try {
    // The AppImages first, then the feed that offers them, then the list, as a full publish does.
    mkdirSync(join(scratch, 'updates'), { recursive: true });
    writeFileSync(join(scratch, 'updates', 'latest-linux.json'), `${JSON.stringify(plan.latest, null, 2)}\n`);
    execFileSync('rsync', ['-r', PERMS, `${scratch}/updates/`, `${HOST}:updates/`], { stdio: 'inherit' });
    console.log(`latest-linux.json now offers ${version}`);
    mkdirSync(join(scratch, 'releases'), { recursive: true });
    writeFileSync(join(scratch, 'releases', 'releases-linux.json'), `${JSON.stringify(plan.releases, null, 2)}\n`);
    execFileSync('rsync', ['-r', PERMS, `${scratch}/releases/`, `${HOST}:updates/`], { stdio: 'inherit' });
    console.log(`releases-linux.json lists ${plan.releases.length} release(s)`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** What scripts/release.ts built this release from; a release without the note counts as a branch build. */
function readSource(): 'origin/main' | 'head' {
  try {
    const { source } = JSON.parse(readFileSync(join(dir, 'source.json'), 'utf8')) as { source?: string };
    return source === 'origin/main' ? 'origin/main' : 'head';
  } catch {
    return 'head';
  }
}

/** The day the release was built (scripts/release.ts), which its runtime carries too; today for a folder from before dates. */
function readDate(): string {
  try {
    const { date: built } = JSON.parse(readFileSync(join(dir, 'source.json'), 'utf8')) as { date?: string };
    if (built && /^\d{4}-\d{2}-\d{2}$/.test(built)) return built;
  } catch {
    // No note: today, as before.
  }
  return new Date().toISOString().slice(0, 10);
}

/** The commit the release was built from, as its runtime reports it. */
function readCommit(): string {
  const printed = execFileSync('node', [join(ROOT, 'release', `orqestria-${version}`, 'bin', 'orqestria.mjs'), 'version'], { encoding: 'utf8' });
  return runtimeCommit(printed, version);
}

type PlatformArtifacts<T> = { x64: T; arm64: T };
function readPlatformManifest(platform: 'windows'): PlatformArtifacts<WindowsArchBuildInput>;
function readPlatformManifest(platform: 'linux'): PlatformArtifacts<LinuxArchBuildInput>;
function readPlatformManifest(platform: 'windows' | 'linux'): PlatformArtifacts<WindowsArchBuildInput> | PlatformArtifacts<LinuxArchBuildInput> {
  const name = `${platform}-manifest.json`;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, name), 'utf8'));
  } catch (cause) {
    throw new Error(`missing or unreadable ${name}; nothing was published`, { cause }); // i18n-ignore release tooling diagnostic
  }
  if (!raw || typeof raw !== 'object' || !('version' in raw) || !('commit' in raw) || raw.version !== version || raw.commit !== commit) {
    throw new Error(`${name} does not match release ${version} (${commit}); nothing was published`); // i18n-ignore release tooling diagnostic
  }
  const entries = (raw as Record<string, unknown>)[platform];
  if (!entries || typeof entries !== 'object') throw new Error(`invalid ${name} artifact metadata`); // i18n-ignore release tooling diagnostic
  for (const arch of ['x64', 'arm64'] as const) {
    const entry = (entries as Record<string, unknown>)[arch];
    const expected = platform === 'windows' ? `Orqestria-Setup-${version}-${arch}.exe` : `Orqestria-${version}-${arch}.AppImage`;
    if (!entry || typeof entry !== 'object' || !('file' in entry) || entry.file !== expected || !files.includes(expected)) {
      throw new Error(`${name} is missing the expected ${arch} package ${expected}`); // i18n-ignore release tooling diagnostic
    }
    const values = entry as Record<string, unknown>;
    for (const key of platform === 'windows' ? ['sha256', 'runtimeSha256', 'rootfsSha256'] : ['sha256']) {
      if (typeof values[key] !== 'string' || !/^[0-9a-f]{64}$/i.test(values[key])) {
        throw new Error(`invalid ${name} ${arch} ${key} hash`); // i18n-ignore release tooling diagnostic
      }
    }
    const actual = createHash('sha256').update(readFileSync(join(dir, expected))).digest('hex');
    if (actual !== (values.sha256 as string).toLowerCase()) {
      throw new Error(`${name} ${arch} package hash mismatch; nothing was published`); // i18n-ignore release tooling diagnostic
    }
  }
  return entries as PlatformArtifacts<WindowsArchBuildInput> | PlatformArtifacts<LinuxArchBuildInput>;
}

function walk(root: string): string[] {
  return readdirSync(root).flatMap((entry) => {
    const path = join(root, entry);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

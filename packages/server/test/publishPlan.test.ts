/**
 * What publishing a release does on orqestria.com, in order (Mac app design, "Where releases live"):
 * the files first, latest.json only after them, then the releases beyond the newest three go.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LINUX_RELEASES_URL,
  DEFAULT_LINUX_UPDATE_URL,
  DEFAULT_RELEASES_URL,
  DEFAULT_UPDATE_URL,
  DEFAULT_WINDOWS_RELEASES_URL,
  DEFAULT_WINDOWS_UPDATE_URL,
  latestReleaseSchema,
  releasesUrlFor,
  updateUrlFor,
} from '../src/updates.ts';
import { knownReleases, planLinuxOnly, planLinuxPublish, planPublish, planWindowsOnly, planWindowsPublish, type PublishStep } from '../../../scripts/publishPlan.ts';

const NOTES = ['notes/en.html', 'notes/hu.html', 'notes/de.html'];
const base = { version: '0.5.571', commit: 'def5678', date: '2026-11-02', existing: [] as string[], keep: 3, source: 'origin/main' as const, live: null as string | null };

const uploads = (steps: PublishStep[]) => steps.flatMap((s) => (s.kind === 'upload' ? s.files : []));

describe('publishing a release', () => {
  it('associates the matching source with every offered installer and retained version', () => {
    const file = 'Orqestria-0.5.571-source.tar.gz';
    const sourceUrl = 'https://orqestria.com/download/0.5.571/' + file;
    const files = [...NOTES, 'Orqestria-0.5.571.dmg', file, 'Orqestria-0.5.571-x64.exe', 'Orqestria-0.5.571-arm64.exe',
      'Orqestria-0.5.571-x64.AppImage', 'Orqestria-0.5.571-arm64.AppImage'];
    const artifact = (file: string) => ({ file, sha256: 'a'.repeat(64), runtimeSha256: 'b'.repeat(64), rootfsSha256: 'c'.repeat(64) });
    const input = { ...base, files, windows: { x64: artifact(files[5]!), arm64: artifact(files[6]!) },
      linux: { x64: artifact(files[7]!), arm64: artifact(files[8]!) } };
    for (const plan of [planPublish(input), planWindowsPublish(input), planLinuxPublish(input)]) {
      expect(plan.latest).toMatchObject({ sourceUrl });
      expect(plan.releases[0]).toMatchObject({ sourceUrl });
    }
    const mac = { version: base.version, commit: base.commit };
    expect(planLinuxOnly({ ...input, mac }).files).toContain(file);
    expect(planWindowsOnly({ ...input, mac }).files).toContain(file);
  });

  it('points latest.json only at uploaded files', () => {
    const { steps, latest } = planPublish({ ...base, files: [...NOTES, 'Orqestria-0.5.571-test.dmg'] });
    expect(latestReleaseSchema.parse(latest)).toEqual(latest);
    const urls = [latest.notes.en, latest.notes.hu, latest.notes.de, latest.download, latest.mac!.dmg];
    for (const url of urls) {
      expect(url.startsWith('https://orqestria.com/download/0.5.571/')).toBe(true);
      expect(uploads(steps)).toContain(url.slice('https://orqestria.com/download/0.5.571/'.length));
    }
    expect(latest.download).toBe('https://orqestria.com/download/0.5.571/Orqestria-0.5.571-test.dmg');
  });

  it('points the download at the English notes until there is a dmg', () => {
    const { latest } = planPublish({ ...base, files: NOTES });
    expect(latest.download).toBe('https://orqestria.com/download/0.5.571/notes/en.html');
    expect(latest.mac).toBeUndefined();
  });

  it('writes latest.json after the files and before anything is removed', () => {
    const { steps } = planPublish({ ...base, files: NOTES, existing: ['0.5.500', '0.5.540', '0.5.558'] });
    expect(steps.map((s) => s.kind)).toEqual(['upload', 'latest', 'releases', 'remove']);
  });

  it('keeps the newest three releases', () => {
    const { steps } = planPublish({ ...base, files: NOTES, existing: ['0.5.500', '0.5.540', '0.5.558', 'updates', 'testers'] });
    expect(steps.at(-1)).toEqual({ kind: 'remove', versions: ['0.5.500'] });
    expect(planPublish({ ...base, files: NOTES, existing: ['0.5.558'] }).steps.map((s) => s.kind)).toEqual(['upload', 'latest', 'releases']);
  });

  it('retains folders still offered by Windows when a newer Mac release prunes its own history', () => {
    const entries = ['0.5.1307', '0.5.1311', '0.5.1314'].map(version => ({ version, date: '2026-10-31', download: `https://orqestria.com/download/${version}/Orqestria-${version}.dmg` }));
    const input = { ...base, version: '0.5.1315', date: '2026-10-31', files: ['Orqestria-0.5.1315.dmg'],
      existing: ['0.5.1300', '0.5.1307', '0.5.1311', '0.5.1314'], releases: entries,
      protectedVersions: ['0.5.1307'] };
    const plan = planPublish(input);
    expect(plan.steps.find(step => step.kind === 'remove')).toEqual({ kind: 'remove', versions: ['0.5.1300'] });
    expect(plan.releases.map(entry => entry.version)).toEqual(['0.5.1315', '0.5.1314', '0.5.1311']);
    expect(planPublish({ ...input, protectedVersions: ['0.5.1300', '0.5.1307'] }).steps.some(step => step.kind === 'remove')).toBe(false);
  });

  it('refuses a build of a branch', () => {
    expect(() => planPublish({ ...base, files: NOTES, source: 'head' })).toThrow('only a release built from origin/main can be published');
  });

  it('refuses a version that is not newer than the published one', () => {
    expect(() => planPublish({ ...base, files: NOTES, live: '0.5.571' })).toThrow('0.5.571 is not newer than the published 0.5.571');
    expect(() => planPublish({ ...base, files: NOTES, live: '0.5.600' })).toThrow('0.5.571 is not newer than the published 0.5.600');
    expect(planPublish({ ...base, files: NOTES, live: '0.5.558' }).latest.version).toBe('0.5.571');
  });

  it('lets a language without notes read another one, English first', () => {
    const dmg = 'Orqestria-0.5.571-test.dmg';
    const { latest } = planPublish({ ...base, files: ['notes/en.html', 'notes/de.html', dmg] });
    expect(latest.notes).toEqual({ en: 'https://orqestria.com/download/0.5.571/notes/en.html', hu: 'https://orqestria.com/download/0.5.571/notes/en.html', de: 'https://orqestria.com/download/0.5.571/notes/de.html' });
    expect(latest.described).toBeUndefined();
    expect(planPublish({ ...base, files: ['notes/hu.html', dmg] }).latest.notes.en).toBe('https://orqestria.com/download/0.5.571/notes/hu.html');
  });

  it('publishes a release without notes, saying it has none', () => {
    const { steps, latest } = planPublish({ ...base, files: ['Orqestria-0.5.571-test.dmg'] });
    expect(latest.described).toBe(false);
    // Copies that came out before notes were optional still need a page to link: the shared one that says there is none.
    expect(latest.notes).toEqual({ en: 'https://orqestria.com/download/notes-none/en.html', hu: 'https://orqestria.com/download/notes-none/hu.html', de: 'https://orqestria.com/download/notes-none/de.html' });
    expect(latestReleaseSchema.parse(latest)).toEqual(latest);
    expect(steps.map((s) => s.kind)).toEqual(['upload', 'latest', 'releases']);
  });

  it('refuses a release with nothing to offer: neither a dmg nor notes', () => {
    expect(() => planPublish({ ...base, files: [] })).toThrow('nothing to offer: neither a dmg nor release notes');
  });

  it('keeps the newest three and the last release of each month', () => {
    const entry = (version: string, date: string) => ({ version, date, download: `https://orqestria.com/download/${version}/Orqestria-${version}-test.dmg` });
    const releases = [entry('0.5.560', '2026-10-30'), entry('0.5.555', '2026-10-28'), entry('0.5.550', '2026-10-10'), entry('0.5.540', '2026-09-30'), entry('0.5.530', '2026-09-15'), entry('0.5.520', '2026-08-31')];
    const existing = releases.map((r) => r.version);
    const { steps, releases: kept } = planPublish({ ...base, files: [...NOTES, 'Orqestria-0.5.571-test.dmg'], existing, releases });
    // Newest three: 0.5.571 (Nov), 0.5.560, 0.5.555; months: Oct → 0.5.560, Sep → 0.5.540, Aug → 0.5.520.
    expect(kept.map((r) => r.version)).toEqual(['0.5.571', '0.5.560', '0.5.555', '0.5.540', '0.5.520']);
    expect(kept[0]).toEqual({ version: '0.5.571', date: '2026-11-02', download: 'https://orqestria.com/download/0.5.571/Orqestria-0.5.571-test.dmg' });
    expect(steps.find((s) => s.kind === 'remove')).toEqual({ kind: 'remove', versions: ['0.5.550', '0.5.530'] });
  });

  it('writes releases.json right after latest.json', () => {
    const { steps } = planPublish({ ...base, files: NOTES, existing: ['0.5.500', '0.5.540', '0.5.558'] });
    expect(steps.map((s) => s.kind)).toEqual(['upload', 'latest', 'releases', 'remove']);
  });

  it('removes an undated old folder once it is past the newest three', () => {
    const { steps, releases } = planPublish({ ...base, files: NOTES, existing: ['0.5.400', '0.5.540', '0.5.558'], releases: [{ version: '0.5.558', date: '2026-10-31', download: 'x' }, { version: '0.5.540', date: '2026-10-02', download: 'y' }] });
    expect(steps.find((s) => s.kind === 'remove')).toEqual({ kind: 'remove', versions: ['0.5.400'] });
    expect(releases.map((r) => r.version)).toEqual(['0.5.571', '0.5.558', '0.5.540']);
  });

  it('reads the kept releases before publishing, and stops when they cannot be read', async () => {
    const answer = (status: number, body: unknown) => async () => ({ ok: status < 400, status, json: async () => body });
    const list = [{ version: '0.5.540', date: '2026-09-30', download: 'https://orqestria.com/download/0.5.540/x.dmg' }];
    expect(await knownReleases(answer(200, list))).toEqual(list);
    expect(await knownReleases(answer(404, null))).toEqual([]);
    await expect(knownReleases(answer(503, null))).rejects.toThrow('releases.json');
    await expect(knownReleases(answer(200, [{ version: 'x' }]))).rejects.toThrow('releases.json');
    await expect(knownReleases(async () => { throw new Error('offline'); })).rejects.toThrow('releases.json');
  });

  it('chooses the update and releases feeds of the desktop app the runtime runs in', () => {
    const releaseVer = { version: '0.5.571', commit: 'def5678', date: '2026-11-02', label: '0.5.571 (def5678)', source: 'release' as const };
    const checkoutVer = { ...releaseVer, source: 'git' as const };

    // The shell is read once at start and taken out of the environment (shellNotifier.ts takeShell), so it is passed in.
    expect(updateUrlFor(releaseVer, {}, null)).toBe(DEFAULT_UPDATE_URL);
    expect(updateUrlFor(releaseVer, {}, 'mac')).toBe(DEFAULT_UPDATE_URL);
    expect(updateUrlFor(releaseVer, {}, 'windows')).toBe(DEFAULT_WINDOWS_UPDATE_URL);
    expect(updateUrlFor(releaseVer, {}, 'linux')).toBe(DEFAULT_LINUX_UPDATE_URL);
    expect(DEFAULT_LINUX_UPDATE_URL).toBe('https://orqestria.com/updates/latest-linux.json');
    expect(updateUrlFor(checkoutVer, {}, 'windows')).toBeNull();
    expect(updateUrlFor(checkoutVer, { ORQESTRIA_UPDATE_URL: 'https://example.com/u.json' }, 'linux')).toBe('https://example.com/u.json');

    expect(releasesUrlFor({}, null)).toBe(DEFAULT_RELEASES_URL);
    expect(releasesUrlFor({}, 'windows')).toBe(DEFAULT_WINDOWS_RELEASES_URL);
    expect(releasesUrlFor({}, 'linux')).toBe(DEFAULT_LINUX_RELEASES_URL);
    expect(DEFAULT_LINUX_RELEASES_URL).toBe('https://orqestria.com/updates/releases-linux.json');
  });

  it('publishes latest-linux.json and releases-linux.json only with both AppImages and their SHA-256', () => {
    const x64 = 'Orqestria-0.5.571-x64.AppImage';
    const arm64 = 'Orqestria-0.5.571-arm64.AppImage';
    const linux = { x64: { file: x64, sha256: 'a'.repeat(64) }, arm64: { file: arm64, sha256: 'b'.repeat(64) } };
    expect(() => planLinuxPublish({ ...base, files: [...NOTES, x64], linux })).toThrow(/arm64/);
    expect(() => planLinuxPublish({ ...base, files: [...NOTES, x64, arm64], linux: { ...linux, x64: { file: x64, sha256: 'nope' } } })).toThrow(/SHA-256/);
    const plan = planLinuxPublish({ ...base, files: [...NOTES, x64, arm64], linux });
    expect(plan.steps.map((s) => s.kind)).toEqual(['upload', 'latest-linux', 'releases-linux']);
    expect(latestReleaseSchema.parse(plan.latest)).toEqual(plan.latest);
    expect(plan.latest.linux).toEqual({
      x64: { appImage: `https://orqestria.com/download/0.5.571/${x64}`, sha256: 'a'.repeat(64) },
      arm64: { appImage: `https://orqestria.com/download/0.5.571/${arm64}`, sha256: 'b'.repeat(64) },
    });
    expect(plan.latest.mac).toBeUndefined();
    expect(plan.releases[0]).toEqual({ version: '0.5.571', date: '2026-11-02', download: `https://orqestria.com/download/0.5.571/${x64}`, linux: { x64: `https://orqestria.com/download/0.5.571/${x64}`, arm64: `https://orqestria.com/download/0.5.571/${arm64}` } });

    // A full publish names the AppImages in latest.json too, and keeps the folders the Linux feed still offers.
    const combined = planPublish({ ...base, files: [...NOTES, 'Orqestria-0.5.571.dmg', x64, arm64], linux, existing: ['0.5.400', '0.5.500', '0.5.540', '0.5.558'], protectedVersions: ['0.5.400'] });
    expect(combined.latest.linux).toEqual(plan.latest.linux);
    expect(combined.releases[0]?.linux).toEqual(plan.releases[0]?.linux);
    expect(combined.steps.find((s) => s.kind === 'remove')).toEqual({ kind: 'remove', versions: ['0.5.500'] });
  });

  it('completes a release another publish put out for the Mac with its AppImages only, for the same version and commit', () => {
    const x64 = 'Orqestria-0.5.571-x64.AppImage';
    const arm64 = 'Orqestria-0.5.571-arm64.AppImage';
    const input = {
      ...base,
      files: ['Orqestria-0.5.571.dmg', 'Orqestria-Setup-0.5.571-x64.exe', x64, arm64],
      existing: ['0.5.400', '0.5.500', '0.5.560', '0.5.571'],
      linux: { x64: { file: x64, sha256: 'a'.repeat(64) }, arm64: { file: arm64, sha256: 'b'.repeat(64) } },
    };
    expect(() => planLinuxOnly({ ...input, mac: { version: '0.5.560', commit: 'def5678' } })).toThrow(/0\.5\.560/);
    expect(() => planLinuxOnly({ ...input, mac: { version: '0.5.571', commit: 'abc1234' } })).toThrow(/abc1234/);
    expect(() => planLinuxOnly({ ...input, mac: null })).toThrow(/nothing/);
    const plan = planLinuxOnly({ ...input, mac: { version: '0.5.571', commit: 'def5678' } });
    // Only the AppImages go up; nothing else changes and nothing is removed.
    expect(plan.files).toEqual([x64, arm64]);
    expect(plan.latest).toMatchObject({ version: '0.5.571', commit: 'def5678', linux: { arm64: { appImage: `https://orqestria.com/download/0.5.571/${arm64}` } } });
    expect(plan).not.toHaveProperty('steps');
  });

  it('publishes latest-windows.json and releases-windows.json only when both x64 and arm64 artifacts and hashes are verified, without blocking Mac releases', () => {
    const x64Exe = 'Orqestria-Setup-0.5.571-x64.exe';
    const arm64Exe = 'Orqestria-Setup-0.5.571-arm64.exe';
    const shaA = 'a'.repeat(64);
    const shaB = 'b'.repeat(64);
    const shaC = 'c'.repeat(64);
    const shaD = 'd'.repeat(64);

    // Missing arm64 installer in files must block the Windows feed from advancing
    expect(() =>
      planWindowsPublish({
        ...base,
        files: [...NOTES, x64Exe],
        windows: {
          x64: { file: x64Exe, sha256: shaA, runtimeSha256: shaB, rootfsSha256: shaC },
          arm64: { file: arm64Exe, sha256: shaD, runtimeSha256: shaB, rootfsSha256: shaC },
        },
      }),
    ).toThrow(/arm64/i);

    // Meanwhile Mac planPublish succeeds independently without any Windows artifacts
    expect(planPublish({ ...base, files: [...NOTES, 'Orqestria-0.5.571-test.dmg'] }).latest.version).toBe('0.5.571');

    // When both x64 and arm64 installers and hashes are present, planWindowsPublish advances latest-windows and releases-windows
    const winPlan = planWindowsPublish({
      ...base,
      files: [...NOTES, x64Exe, arm64Exe],
      windows: {
        x64: { file: x64Exe, sha256: shaA, runtimeSha256: shaB, rootfsSha256: shaC },
        arm64: { file: arm64Exe, sha256: shaD, runtimeSha256: shaB, rootfsSha256: shaC },
      },
    });
    expect(winPlan.steps.map((s) => s.kind)).toEqual(['upload', 'latest-windows', 'releases-windows']);
    expect(latestReleaseSchema.parse(winPlan.latest)).toEqual(winPlan.latest);
    expect(winPlan.latest.windows).toEqual({
      x64: {
        installer: `https://orqestria.com/download/0.5.571/${x64Exe}`,
        sha256: shaA,
        runtimeSha256: shaB,
        rootfsSha256: shaC,
      },
      arm64: {
        installer: `https://orqestria.com/download/0.5.571/${arm64Exe}`,
        sha256: shaD,
        runtimeSha256: shaB,
        rootfsSha256: shaC,
      },
    });
    expect(winPlan.releases[0]).toEqual({
      version: '0.5.571',
      date: '2026-11-02',
      download: `https://orqestria.com/download/0.5.571/${x64Exe}`,
      windows: {
        x64: `https://orqestria.com/download/0.5.571/${x64Exe}`,
        arm64: `https://orqestria.com/download/0.5.571/${arm64Exe}`,
      },
    });

    // When planPublish is given both Mac dmg and verified Windows artifacts, latest.json carries both platforms for the website
    const combinedPlan = planPublish({
      ...base,
      files: [...NOTES, 'Orqestria-0.5.571-test.dmg', x64Exe, arm64Exe],
      windows: {
        x64: { file: x64Exe, sha256: shaA, runtimeSha256: shaB, rootfsSha256: shaC },
        arm64: { file: arm64Exe, sha256: shaD, runtimeSha256: shaB, rootfsSha256: shaC },
      },
    });
    expect(combinedPlan.latest.mac).toEqual({
      dmg: 'https://orqestria.com/download/0.5.571/Orqestria-0.5.571-test.dmg',
    });
    expect(combinedPlan.latest.windows).toEqual(winPlan.latest.windows);
    expect(combinedPlan.releases[0]?.windows).toEqual({
      x64: `https://orqestria.com/download/0.5.571/${x64Exe}`,
      arm64: `https://orqestria.com/download/0.5.571/${arm64Exe}`,
    });
  });

  it('completes a release another publish put out for the Mac with its Windows installers only, for the same version and commit', () => {
    const x64Exe = 'Orqestria-Setup-0.5.571-x64.exe';
    const arm64Exe = 'Orqestria-Setup-0.5.571-arm64.exe';
    const sha = (c: string) => c.repeat(64);
    const input = {
      ...base,
      files: ['Orqestria-0.5.571.dmg', x64Exe, arm64Exe],
      existing: ['0.5.400', '0.5.500', '0.5.560', '0.5.571'],
      live: '0.5.500',
      windows: {
        x64: { file: x64Exe, sha256: sha('a'), runtimeSha256: sha('b'), rootfsSha256: sha('c') },
        arm64: { file: arm64Exe, sha256: sha('d'), runtimeSha256: sha('b'), rootfsSha256: sha('c') },
      },
    };
    // Another version, another commit or no Mac feed at all: there is no published release to complete.
    expect(() => planWindowsOnly({ ...input, mac: { version: '0.5.560', commit: 'def5678' } })).toThrow(/0\.5\.560/);
    expect(() => planWindowsOnly({ ...input, mac: { version: '0.5.571', commit: 'abc1234' } })).toThrow(/abc1234/);
    expect(() => planWindowsOnly({ ...input, mac: null })).toThrow(/nothing/);
    const plan = planWindowsOnly({ ...input, mac: { version: '0.5.571', commit: 'def5678' } });
    // Only the installers go up: the Mac publish's dmg stays as it is, and it alone removes old version folders.
    expect(plan.files).toEqual([x64Exe, arm64Exe]);
    expect(plan.latest).toMatchObject({ version: '0.5.571', commit: 'def5678', windows: { x64: { installer: `https://orqestria.com/download/0.5.571/${x64Exe}` } } });
    expect(plan.releases[0]).toMatchObject({ version: '0.5.571', windows: { arm64: `https://orqestria.com/download/0.5.571/${arm64Exe}` } });
    expect(plan).not.toHaveProperty('steps');
  });
});

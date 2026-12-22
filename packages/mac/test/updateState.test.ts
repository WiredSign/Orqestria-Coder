import { describe, expect, it } from 'vitest';
import { aboutPanel, parseUpdateState } from '../src/updateState.ts';

const NOTES = { en: 'https://orqestria.com/n/en.html', hu: 'https://orqestria.com/n/hu.html', de: 'https://orqestria.com/n/de.html' };
const release = (version: string, dmg?: string) => ({
  version, commit: 'abc1234', date: '2026-10-22',
  notes: NOTES,
  download: `https://orqestria.com/download/${version}/x`,
  ...(dmg ? { mac: { dmg } } : {}),
});

describe('what the runtime says about updates', () => {
  it('names the newer version and its dmg', () => {
    const dmg = 'https://orqestria.com/download/0.5.790/Orqestria-0.5.790-test.dmg';
    expect(parseUpdateState(true, { current: '0.5.784', enabled: true, failed: false, available: true, latest: release('0.5.790', dmg) }))
      .toEqual({ current: '0.5.784', enabled: true, failed: false, available: { version: '0.5.790', dmg, notes: NOTES } });
  });

  it('has no notes to offer for a release that came out without them', () => {
    const dmg = 'https://orqestria.com/download/0.5.790/Orqestria-0.5.790-test.dmg';
    expect(parseUpdateState(true, { current: '0.5.784', enabled: true, failed: false, available: true, latest: { ...release('0.5.790', dmg), described: false } })?.available)
      .toEqual({ version: '0.5.790', dmg, notes: null });
  });

  it('has nothing to offer when the newest is this one, or the newer one has no dmg', () => {
    expect(parseUpdateState(true, { current: '0.5.784', enabled: true, failed: false, available: false, latest: release('0.5.784', 'https://orqestria.com/d.dmg') })?.available).toBeNull();
    expect(parseUpdateState(true, { current: '0.5.784', enabled: true, failed: false, available: true, latest: release('0.5.790') })?.available).toBeNull();
  });

  it('knows a runtime that does not look (a source checkout) and one whose last look failed', () => {
    expect(parseUpdateState(true, { current: '0.5.784', enabled: false, failed: false, available: false, latest: null })).toMatchObject({ enabled: false });
    expect(parseUpdateState(true, { current: '0.5.784', enabled: true, failed: true, available: false, latest: null })).toMatchObject({ failed: true });
  });

  it('reads nothing from an error reply or an answer of another shape', () => {
    expect(parseUpdateState(false, { error: { code: 'unauthorized' } })).toBeNull();
    expect(parseUpdateState(true, { current: 5 })).toBeNull();
    expect(parseUpdateState(true, null)).toBeNull();
  });

  it('selects the architecture-matched Windows installer and hashes when target is win32', () => {
    const x64Url = 'https://orqestria.com/download/0.5.790/Orqestria-Setup-0.5.790-x64.exe';
    const arm64Url = 'https://orqestria.com/download/0.5.790/Orqestria-Setup-0.5.790-arm64.exe';
    const shaX64 = 'a'.repeat(64);
    const shaArm64 = 'b'.repeat(64);
    const runtimeSha = 'c'.repeat(64);
    const rootfsSha = 'd'.repeat(64);
    const body = {
      current: '0.5.784',
      enabled: true,
      failed: false,
      available: true,
      latest: {
        ...release('0.5.790'),
        windows: {
          x64: { installer: x64Url, sha256: shaX64, runtimeSha256: runtimeSha, rootfsSha256: rootfsSha },
          arm64: { installer: arm64Url, sha256: shaArm64, runtimeSha256: runtimeSha, rootfsSha256: rootfsSha },
        },
      },
    };

    expect(parseUpdateState(true, body, { platform: 'win32', arch: 'x64' })?.available).toEqual({
      version: '0.5.790',
      dmg: x64Url,
      installer: x64Url,
      sha256: shaX64,
      runtimeSha256: runtimeSha,
      rootfsSha256: rootfsSha,
      notes: NOTES,
    });
    expect(parseUpdateState(true, body, { platform: 'win32', arch: 'arm64' })?.available).toEqual({
      version: '0.5.790',
      dmg: arm64Url,
      installer: arm64Url,
      sha256: shaArm64,
      runtimeSha256: runtimeSha,
      rootfsSha256: rootfsSha,
      notes: NOTES,
    });
  });
});

describe('what the runtime says about updates on Linux', () => {
  it('offers the AppImage for this processor with its checksum, and nothing without one', () => {
    const x64 = 'https://orqestria.com/download/0.5.790/Orqestria-0.5.790-x64.AppImage';
    const arm64 = 'https://orqestria.com/download/0.5.790/Orqestria-0.5.790-arm64.AppImage';
    const body = (linux: unknown) => ({ current: '0.5.784', enabled: true, failed: false, available: true, latest: { ...release('0.5.790'), linux } });
    const both = { x64: { appImage: x64, sha256: 'a'.repeat(64) }, arm64: { appImage: arm64, sha256: 'b'.repeat(64) } };
    expect(parseUpdateState(true, body(both), { platform: 'linux', arch: 'x64' })?.available).toEqual({ version: '0.5.790', dmg: x64, sha256: 'a'.repeat(64), notes: NOTES });
    expect(parseUpdateState(true, body(both), { platform: 'linux', arch: 'arm64' })?.available).toEqual({ version: '0.5.790', dmg: arm64, sha256: 'b'.repeat(64), notes: NOTES });
    expect(parseUpdateState(true, body({ x64: { appImage: x64 } }), { platform: 'linux', arch: 'x64' })?.available).toBeNull();
    expect(parseUpdateState(true, { ...body(undefined), latest: release('0.5.790', 'https://orqestria.com/download/0.5.790/Orqestria-0.5.790.dmg') }, { platform: 'linux', arch: 'x64' })?.available).toBeNull();
  });
});

describe('the About panel', () => {
  it('shows the version with its commit and the company', () => {
    expect(aboutPanel({ version: '0.5.784', commit: '40e9a27', year: 2026 })).toEqual({ applicationName: 'Orqestria', applicationVersion: '0.5.784', version: '40e9a27', copyright: '© 2026 Wiredsign Zrt.' });
    expect(aboutPanel({ version: '0.5.784', commit: null, year: 2026 })).toEqual({ applicationName: 'Orqestria', applicationVersion: '0.5.784', copyright: '© 2026 Wiredsign Zrt.' });
  });

  it('offers renewal instead of the dmg for a version past the licence support', () => {
    const dmg = 'https://orqestria.com/download/0.5.790/Orqestria-0.5.790-test.dmg';
    const body = { current: '0.5.784', enabled: true, failed: false, available: true, covered: false, renewUrl: 'https://orqestria.com/price', latest: release('0.5.790', dmg) };
    expect(parseUpdateState(true, body)?.available).toEqual({ version: '0.5.790', dmg, notes: NOTES, renew: 'https://orqestria.com/price' });
    expect(parseUpdateState(true, { ...body, renewUrl: 'javascript:alert(1)' })?.available?.renew).toBe('https://orqestria.com/price');
    expect(parseUpdateState(true, { ...body, covered: true })?.available).toEqual({ version: '0.5.790', dmg, notes: NOTES });
  });
});

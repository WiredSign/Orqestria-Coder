/**
 * The release app's fuse hardening (AI reverse-engineering & licence protection). A regression guard:
 * if someone turns RunAsNode back on or drops ASAR integrity, these fail. No app is built here.
 */
import { FuseV1Options, type FuseConfig } from '@electron/fuses';
import { describe, expect, it, vi } from 'vitest';
import { assertAppFuses, ELECTRON_FUSES, FUSE_DISABLED, FUSE_ENABLED, fuseViolations } from '../scripts/fuses.ts';

/** A fuse wire with every critical fuse in its hardened state. */
function hardened(overrides: Partial<Record<FuseV1Options, number>> = {}): FuseConfig<number> {
  return {
    version: '1' as FuseConfig<number>['version'],
    [FuseV1Options.RunAsNode]: FUSE_DISABLED,
    [FuseV1Options.EnableCookieEncryption]: FUSE_ENABLED,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: FUSE_DISABLED,
    [FuseV1Options.EnableNodeCliInspectArguments]: FUSE_DISABLED,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: FUSE_ENABLED,
    [FuseV1Options.OnlyLoadAppFromAsar]: FUSE_ENABLED,
    ...overrides,
  } as FuseConfig<number>;
}

describe('the release app fuses', () => {
  it('disable RunAsNode and the Node environment hatches, and turn on ASAR integrity', () => {
    expect(ELECTRON_FUSES.runAsNode).toBe(false);
    expect(ELECTRON_FUSES.enableNodeOptionsEnvironmentVariable).toBe(false);
    expect(ELECTRON_FUSES.enableNodeCliInspectArguments).toBe(false);
    expect(ELECTRON_FUSES.enableEmbeddedAsarIntegrityValidation).toBe(true);
    expect(ELECTRON_FUSES.onlyLoadAppFromAsar).toBe(true);
    expect(ELECTRON_FUSES.enableCookieEncryption).toBe(true);
  });

  it('sees no violation in a fully hardened wire', () => {
    expect(fuseViolations(hardened())).toEqual([]);
  });

  it('names a fuse left in the wrong state', () => {
    expect(fuseViolations(hardened({ [FuseV1Options.RunAsNode]: FUSE_ENABLED }))).toEqual(['RunAsNode']);
    expect(fuseViolations(hardened({ [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: FUSE_DISABLED }))).toEqual(['EnableEmbeddedAsarIntegrityValidation']);
  });

  it('throws on a built app whose fuses are not hardened', async () => {
    await expect(assertAppFuses('/Orqestria.app', async () => hardened({ [FuseV1Options.OnlyLoadAppFromAsar]: FUSE_DISABLED }))).rejects.toThrow('OnlyLoadAppFromAsar');
  });

  it('passes a built app whose fuses are hardened', async () => {
    await expect(assertAppFuses('/Orqestria.app', async () => hardened())).resolves.toBeUndefined();
  });

  it('warns but does not fail when the fuse wire cannot be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(assertAppFuses('/Orqestria.app', async () => { throw new Error('universal binary'); })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

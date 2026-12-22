/**
 * The runtime integrity self-check (AI reverse-engineering & licence protection). A fake codesign
 * stands in for the OS, so nothing here runs the real tool or leaves the machine.
 */
import { describe, expect, it } from 'vitest';
import { appBundlePath, checkIntegrity, EXPECTED_TEAM, type Codesign } from '../src/licence/integrity.ts';
import type { RuntimeVersion } from '../src/version.ts';

const release: RuntimeVersion = { version: '0.5.1203', commit: '10effbe', label: '0.5.1203 (10effbe)', source: 'release', date: '2026-10-30' };
const checkout: RuntimeVersion = { version: '0.5.0-dev', commit: null, label: '0.5.0-dev', source: 'git', date: null };
const APP = '/Applications/Orqestria.app';

function codesign(o: { verify?: number; team?: string | null; throws?: boolean }): Codesign {
  return {
    async verify() { if (o.throws) throw new Error('codesign missing'); return o.verify ?? 0; },
    async team() { if (o.throws) throw new Error('codesign missing'); return o.team ?? EXPECTED_TEAM; },
  };
}

describe('appBundlePath', () => {
  it('finds the .app above the runtime directory', () => {
    expect(appBundlePath('/Applications/Orqestria.app/Contents/Resources/runtime')).toBe('/Applications/Orqestria.app');
  });
  it('is null outside an app bundle', () => {
    expect(appBundlePath('/Users/dev/CodersAI/packages/server/src')).toBeNull();
  });
});

describe('checkIntegrity', () => {
  it('passes a valid signature from the expected team', async () => {
    const r = await checkIntegrity({ version: release, platform: 'darwin', appPath: APP, codesign: codesign({ verify: 0, team: EXPECTED_TEAM }) });
    expect(r).toMatchObject({ checked: true, ok: true, signal: 'signature_valid', confidence: 'high' });
  });

  it('flags a broken signature as a high-confidence tampering signal', async () => {
    const r = await checkIntegrity({ version: release, platform: 'darwin', appPath: APP, codesign: codesign({ verify: 1 }) });
    expect(r).toMatchObject({ checked: true, ok: false, signal: 'signature_invalid', confidence: 'high' });
  });

  it('flags a foreign Developer ID team', async () => {
    const r = await checkIntegrity({ version: release, platform: 'darwin', appPath: APP, codesign: codesign({ verify: 0, team: 'AAAA111111' }) });
    expect(r).toMatchObject({ checked: true, ok: false, signal: 'team_mismatch' });
    expect(r.detail).toContain('AAAA111111');
  });

  it('does not check a source checkout', async () => {
    const r = await checkIntegrity({ version: checkout, platform: 'darwin', appPath: APP, codesign: codesign({ verify: 1 }) });
    expect(r).toMatchObject({ checked: false, ok: true, signal: 'not_applicable' });
  });

  it('does not check on Windows', async () => {
    const r = await checkIntegrity({ version: release, platform: 'win32', appPath: APP, codesign: codesign({ verify: 1 }) });
    expect(r).toMatchObject({ checked: false, ok: true, signal: 'not_applicable' });
  });

  it('treats a codesign that cannot run as no evidence, never as tampering', async () => {
    const r = await checkIntegrity({ version: release, platform: 'darwin', appPath: APP, codesign: codesign({ throws: true }) });
    expect(r).toMatchObject({ checked: false, ok: true, signal: 'check_error' });
  });

  it('is not applicable when the runtime is not inside an app bundle', async () => {
    const r = await checkIntegrity({ version: release, platform: 'darwin', appPath: null });
    expect(r).toMatchObject({ checked: false, ok: true, signal: 'not_applicable' });
  });
});

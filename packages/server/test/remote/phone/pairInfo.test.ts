import { describe, expect, it } from 'vitest';
import { pairInfo, peerInfo } from '../../../src/remote/phone/pairInfo.ts';

describe('pairing details', () => {
  it('only accepts real addresses and short location labels', () => {
    expect(peerInfo({ ip: '::ffff:192.0.2.1', country: 'HU', city: 'Pécs' })).toEqual({ ip: '192.0.2.1', country: 'HU', city: 'Pécs' });
    expect(peerInfo({ ip: '2001:db8::1', country: 'HU', city: '<b>Pécs</b>' })?.city).toBeUndefined();
    expect(peerInfo({ ip: '2001:db8::1', country: 'hungary' })).toEqual({ ip: '2001:db8::1' });
    expect(peerInfo({ ip: 'spoofed' })).toBeUndefined();
    expect(peerInfo({ ip: 'fe80::1%en0' })).toBeUndefined();
    expect(peerInfo(null)).toBeUndefined();
  });

  it('describes the browser from short labels only and defaults to a plain platform', () => {
    const now = new Date('2026-12-03T10:00:00Z');
    const peer = { ip: '192.0.2.1' };
    expect(pairInfo({ device: 'iPhone', os: 'iOS 18', browser: 'Safari', platform: 'ios', standalone: true }, peer, now))
      .toEqual({ claimedAt: now.toISOString(), device: 'iPhone', os: 'iOS 18', browser: 'Safari', platform: 'ios', standalone: true, peer });
    const odd = pairInfo({ device: '<script>', os: 'x'.repeat(65), platform: 'beos', standalone: 'yes' }, undefined, now);
    expect(odd).toMatchObject({ device: undefined, os: undefined, platform: 'other', standalone: false, peer: undefined });
    expect(pairInfo(null, undefined, now).platform).toBe('other');
  });
});

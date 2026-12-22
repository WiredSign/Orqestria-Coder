/**
 * What the computer shows about a phone asking to pair: the browser's own description and the network
 * address the relay saw. Informational only.
 */
import { isIP } from 'node:net';

/** Only from the TCP connection or the identified relay; never from an HTTP header. */
export type PeerInfo = { ip: string; country?: string; city?: string };
export type PairInfo = {
  claimedAt: string; device?: string; os?: string; browser?: string;
  platform: 'ios' | 'android' | 'other'; standalone: boolean; peer?: PeerInfo;
};

function label(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const s = value.trim().replace(/\s+/gu, ' ');
  if (s.length <= 64 && /^[\p{L}\p{M}\p{N} ()+.,_'’/\-]+$/u.test(s)) return s;
}

export function peerInfo(raw: unknown): PeerInfo | undefined {
  const x = raw as Partial<PeerInfo> | null;
  if (typeof x?.ip !== 'string' || x.ip.includes('%') || !isIP(x.ip)) return;
  const ip = x.ip.replace(/^::ffff:(?=\d+\.)/i, '');
  if (typeof x.country !== 'string' || !/^[A-Z]{2}$/.test(x.country)) return { ip };
  return { ip, country: x.country, city: label(x.city) };
}

/** What the browser says about itself is shown to the person only; no permission depends on it. */
export function pairInfo(raw: unknown, peer: PeerInfo | undefined, now: Date): PairInfo {
  const x = raw as Partial<PairInfo> | null;
  return {
    claimedAt: now.toISOString(), device: label(x?.device), os: label(x?.os), browser: label(x?.browser),
    platform: x?.platform === 'ios' || x?.platform === 'android' ? x.platform : 'other',
    standalone: x?.standalone === true, peer,
  };
}

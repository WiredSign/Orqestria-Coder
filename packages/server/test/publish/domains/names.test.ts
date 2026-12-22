/**
 * Reading a domain the way a person types it (Review Focus 2), and finding its zone from DNS
 * (decision M2-6). The SOA resolver is a fake; no test asks real DNS.
 */
import { domainToASCII } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findZone, normalizeDomain, type SoaResolver } from '../../../src/publish/domains/names.ts';

describe('normalizeDomain', () => {
  it('reads an address with a scheme, www, upper case, a path and a query as the apex with www', () => {
    expect(normalizeDomain('https://www.Pelda.HU/path?q')).toEqual({ ok: true, ascii: 'pelda.hu', unicode: 'pelda.hu', www: true });
  });

  it('drops a trailing dot and spaces around the name', () => {
    expect(normalizeDomain('pelda.hu.')).toEqual({ ok: true, ascii: 'pelda.hu', unicode: 'pelda.hu', www: false });
    expect(normalizeDomain('  pelda.hu  ')).toEqual({ ok: true, ascii: 'pelda.hu', unicode: 'pelda.hu', www: false });
  });

  it('stores an international name in punycode and shows it in Unicode', () => {
    const result = normalizeDomain('árvíztűrő.hu');
    expect(result).toEqual({ ok: true, ascii: domainToASCII('árvíztűrő.hu'), unicode: 'árvíztűrő.hu', www: false });
    expect(result.ok && result.ascii).toMatch(/^xn--rvztr-[a-z0-9]+\.hu$/);
    expect(normalizeDomain('WWW.ÁRVÍZTŰRŐ.HU')).toEqual({ ok: true, ascii: domainToASCII('árvíztűrő.hu'), unicode: 'árvíztűrő.hu', www: true });
  });

  it('keeps a subdomain under www whole, and only the www flag says it was typed', () => {
    expect(normalizeDomain('www.shop.pelda.hu')).toEqual({ ok: true, ascii: 'shop.pelda.hu', unicode: 'shop.pelda.hu', www: true });
    expect(normalizeDomain('shop.pelda.hu:8080')).toEqual({ ok: true, ascii: 'shop.pelda.hu', unicode: 'shop.pelda.hu', www: false });
  });

  it('keeps www when it is the name itself, not a prefix of one', () => {
    expect(normalizeDomain('www.hu')).toEqual({ ok: true, ascii: 'www.hu', unicode: 'www.hu', www: false });
  });

  it('refuses an address the host gives its apps', () => {
    expect(normalizeDomain('pelda.vercel.app')).toEqual({ ok: false, code: 'provider_address' });
    expect(normalizeDomain('https://www.pelda.vercel.app/')).toEqual({ ok: false, code: 'provider_address' });
    expect(normalizeDomain('vercel.app')).toEqual({ ok: false, code: 'provider_address' });
  });

  it('refuses a name only a local network knows', () => {
    expect(normalizeDomain('localhost')).toEqual({ ok: false, code: 'local_name' });
    expect(normalizeDomain('http://localhost:3000/')).toEqual({ ok: false, code: 'local_name' });
    expect(normalizeDomain('pelda.local')).toEqual({ ok: false, code: 'local_name' });
    expect(normalizeDomain('nas.home.arpa')).toEqual({ ok: false, code: 'local_name' });
  });

  it('refuses an IP address', () => {
    expect(normalizeDomain('192.168.0.1')).toEqual({ ok: false, code: 'ip_address' });
    expect(normalizeDomain('[::1]')).toEqual({ ok: false, code: 'ip_address' });
    expect(normalizeDomain('http://[2001:db8::1]:8080/')).toEqual({ ok: false, code: 'ip_address' });
    expect(normalizeDomain('::1')).toEqual({ ok: false, code: 'ip_address' });
    expect(normalizeDomain('https://10.0.0.7/')).toEqual({ ok: false, code: 'ip_address' });
  });

  it('refuses a label over 63 characters and a name over 253', () => {
    expect(normalizeDomain(`${'a'.repeat(64)}.hu`)).toEqual({ ok: false, code: 'too_long' });
    expect(normalizeDomain(`${'a'.repeat(63)}.hu`).ok).toBe(true);
    const long = `${Array.from({ length: 5 }, () => 'a'.repeat(50)).join('.')}.hu`; // 257 characters
    expect(normalizeDomain(long)).toEqual({ ok: false, code: 'too_long' });
  });

  it('refuses an empty input', () => {
    expect(normalizeDomain('')).toEqual({ ok: false, code: 'empty' });
    expect(normalizeDomain('   ')).toEqual({ ok: false, code: 'empty' });
    expect(normalizeDomain('https://')).toEqual({ ok: false, code: 'empty' });
  });

  it('refuses what is not a host name', () => {
    for (const input of ['pel da.hu', 'pelda', 'pelda..hu', '-pelda.hu', 'pelda-.hu', 'pel_da.hu', '*.pelda.hu', 'info@pelda.hu', 'pelda.123']) {
      expect(normalizeDomain(input), input).toEqual({ ok: false, code: 'invalid' });
    }
  });
});

function dnsError(code: string, name: string): Error {
  return Object.assign(new Error(`query ${code} ${name}`), { code });
}

/**
 * A resolver that answers the way real DNS does (checked live, Ruling 6): the listed zones answer
 * SOA; a name in `cnames` answers its CNAME, and SOA there follows the CNAME, giving the target's
 * SOA when the target is a zone apex and EBADRESP otherwise; any other name is NXDOMAIN
 * (ENOTFOUND) when it has more than three labels, else NODATA (ENODATA). SOA questions land in
 * `asked`.
 */
function soaResolver(zones: string[], cnames: Record<string, string> = {}, asked: string[] = []): SoaResolver {
  const soa = (name: string) => ({ nsname: `ns1.${name}`, hostmaster: `hostmaster.${name}`, serial: 1, refresh: 1, retry: 1, expire: 1, minttl: 1 });
  const nothing = (name: string) => dnsError(name.split('.').length > 3 ? 'ENOTFOUND' : 'ENODATA', name);
  return {
    async resolveSoa(name: string) {
      asked.push(name);
      const target = cnames[name];
      if (target !== undefined) {
        if (zones.includes(target)) return soa(target);
        throw dnsError('EBADRESP', name);
      }
      if (zones.includes(name)) return soa(name);
      throw nothing(name);
    },
    async resolveCname(name: string) {
      const target = cnames[name];
      if (target !== undefined) return [target];
      throw zones.includes(name) ? dnsError('ENODATA', name) : nothing(name);
    },
  };
}

describe('findZone', () => {
  it('finds the zone of a subdomain from the nearest name that answers SOA, with no suffix list', async () => {
    const asked: string[] = [];
    await expect(findZone('shop.example.co.uk', soaResolver(['example.co.uk'], {}, asked))).resolves.toEqual({ zone: 'example.co.uk', kind: 'subdomain' });
    expect(asked).toEqual(['shop.example.co.uk', 'example.co.uk']);
  });

  it('calls the name itself the apex when it answers SOA', async () => {
    await expect(findZone('example.co.uk', soaResolver(['example.co.uk']))).resolves.toEqual({ zone: 'example.co.uk', kind: 'apex' });
  });

  it('goes up past a name that holds a CNAME to another site, which answers SOA with EBADRESP', async () => {
    const asked: string[] = [];
    const resolver = soaResolver(['pelda.hu'], { 'shop.pelda.hu': 'shops.myshopify.com' }, asked);
    await expect(findZone('shop.pelda.hu', resolver)).resolves.toEqual({ zone: 'pelda.hu', kind: 'subdomain' });
    // A CNAME cannot sit beside an SOA, so the CNAME name is not asked SOA at all.
    expect(asked).toEqual(['pelda.hu']);
  });

  it('never takes a CNAME to the zone apex for an apex, though SOA there follows it', async () => {
    const resolver = soaResolver(['pelda.hu'], { 'www.pelda.hu': 'pelda.hu' });
    await expect(resolver.resolveSoa('www.pelda.hu')).resolves.toMatchObject({ nsname: 'ns1.pelda.hu' });
    await expect(findZone('www.pelda.hu', resolver)).resolves.toEqual({ zone: 'pelda.hu', kind: 'subdomain' });
  });

  it('goes up past EBADRESP to SOA even when no CNAME was seen', async () => {
    const resolver: SoaResolver = {
      async resolveSoa(name) {
        if (name === 'pelda.hu') return {};
        throw dnsError('EBADRESP', name);
      },
      async resolveCname(name) {
        throw dnsError('ENODATA', name);
      },
    };
    await expect(findZone('shop.pelda.hu', resolver)).resolves.toEqual({ zone: 'pelda.hu', kind: 'subdomain' });
  });

  it('is null when no name answers, and never asks a top-level domain', async () => {
    const asked: string[] = [];
    await expect(findZone('a.b.example.co.uk', soaResolver(['uk'], {}, asked))).resolves.toBeNull();
    expect(asked).toEqual(['a.b.example.co.uk', 'b.example.co.uk', 'example.co.uk', 'co.uk']);
  });

  it('throws any other DNS error instead of walking past it, from SOA and from CNAME', async () => {
    const timeout = async (): Promise<never> => {
      throw dnsError('ETIMEOUT', 'shop.example.co.uk');
    };
    const noCname = async (name: string): Promise<never> => {
      throw dnsError('ENODATA', name);
    };
    await expect(findZone('shop.example.co.uk', { resolveSoa: timeout, resolveCname: noCname })).rejects.toMatchObject({ code: 'ETIMEOUT' });
    await expect(findZone('shop.example.co.uk', { resolveSoa: async () => ({}), resolveCname: timeout })).rejects.toMatchObject({ code: 'ETIMEOUT' });
  });
});

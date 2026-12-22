/**
 * DNS and HTTPS checks of a connected domain (decision M2-11, Review Focus 3). Every resolver,
 * `tls.connect` and `fetch` here is a fake: no test reaches a DNS server or the network.
 */
import { EventEmitter } from 'node:events';
import type * as tls from 'node:tls';
import { describe, expect, it } from 'vitest';
import {
  checkDns,
  checkHttps,
  PUBLIC_RESOLVERS,
  recordState,
  type DnsDeps,
  type Resolverish,
  type TlsDeps,
  type WantedRecord,
} from '../../../src/publish/domains/checks.ts';

type RecordType = 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'NS' | 'MX';
/** What one resolver answers: name → type → values. A TXT value is one string per record. */
type View = Record<string, Partial<Record<RecordType, string[]>>>;

const NS_IPS = ['192.0.2.53', '192.0.2.54'];
const SYSTEM: View = {
  'pelda.hu': { NS: ['ns1.dns-host.example', 'ns2.dns-host.example'] },
  'ns1.dns-host.example': { A: [NS_IPS[0]!] },
  'ns2.dns-host.example': { A: [NS_IPS[1]!] },
};

function dnsError(code: string, name: string): Error {
  return Object.assign(new Error(`query ${code} ${name}`), { code });
}

/** A resolver answering from `view`; a name it does not know is ENOTFOUND, a missing type ENODATA. */
function viewResolver(view: View | Error): Resolverish {
  const values = async (name: string, type: RecordType): Promise<string[]> => {
    if (view instanceof Error) throw view;
    const at = view[name];
    if (!at) throw dnsError('ENOTFOUND', name);
    const found = at[type];
    if (!found || found.length === 0) throw dnsError('ENODATA', name);
    return found;
  };
  return {
    resolveSoa: async () => {
      if (view instanceof Error) throw view;
      return { nsname: 'ns1', hostmaster: 'h', serial: 1, refresh: 1, retry: 1, expire: 1, minttl: 1 };
    },
    resolveNs: (name) => values(name, 'NS'),
    resolve4: (name) => values(name, 'A'),
    resolve6: (name) => values(name, 'AAAA'),
    resolveCname: (name) => values(name, 'CNAME'),
    resolveTxt: async (name) => (await values(name, 'TXT')).map((value) => [value]),
    resolveMx: async (name) => (await values(name, 'MX')).map((exchange, priority) => ({ exchange, priority })),
  };
}

/** `resolver`, writing each question it is asked to `queries` as "<servers> <type> <name>". */
function logged(resolver: Resolverish, servers: string, queries: string[]): Resolverish {
  const log = <A extends unknown[], R>(type: string, ask: (name: string, ...rest: A) => R) => (name: string, ...rest: A): R => {
    queries.push(`${servers} ${type} ${name}`);
    return ask(name, ...rest);
  };
  return {
    resolveSoa: log('SOA', resolver.resolveSoa), resolveNs: log('NS', resolver.resolveNs), resolve4: log('A', resolver.resolve4), resolve6: log('AAAA', resolver.resolve6),
    resolveCname: log('CNAME', resolver.resolveCname), resolveTxt: log('TXT', resolver.resolveTxt), resolveMx: log('MX', resolver.resolveMx),
  };
}

/**
 * The system resolver, the zone's own servers (each asked at its address in NS_IPS; the second answers `secondary`
 * when given, a secondary that has not caught up with the zone yet) and the two public resolvers.
 */
function world(views: { authoritative: View | Error; secondary?: View | Error; cloudflare: View; google: View }, asked: Array<string[] | undefined> = [], queries: string[] = []): DnsDeps {
  const pick = (servers?: string[]): Resolverish => {
    if (!servers) return viewResolver(SYSTEM);
    if (servers.join() === NS_IPS[0]) return viewResolver(views.authoritative);
    if (servers.join() === NS_IPS[1]) return viewResolver(views.secondary ?? views.authoritative);
    if (servers.join() === '1.1.1.1') return viewResolver(views.cloudflare);
    if (servers.join() === '8.8.8.8') return viewResolver(views.google);
    throw new Error(`unexpected servers ${servers.join()}`);
  };
  return {
    resolver(servers?: string[]) {
      asked.push(servers);
      return logged(pick(servers), servers?.join() ?? 'system', queries);
    },
  };
}

/** The names asked of 1.1.1.1 and 8.8.8.8. */
function askedInPublic(queries: string[]): string[] {
  return queries.filter((query) => PUBLIC_RESOLVERS.some((server) => query.startsWith(`${server} `)));
}

const APEX_A: WantedRecord = { type: 'A', name: '@', values: ['216.198.79.1'] };
const WWW_CNAME: WantedRecord = { type: 'CNAME', name: 'www', values: ['d1a2b3c4.vercel-dns-017.com.'] };
const RIGHT: View = { 'pelda.hu': { A: ['216.198.79.1'] }, 'www.pelda.hu': { CNAME: ['d1a2b3c4.vercel-dns-017.com'] } };

describe('checkDns', () => {
  it('is ok when the zone\'s own servers and both public resolvers answer the wanted values', async () => {
    const asked: Array<string[] | undefined> = [];
    const check = await checkDns({ zone: 'pelda.hu', wanted: [APEX_A, WWW_CNAME] }, world({ authoritative: RIGHT, cloudflare: RIGHT, google: RIGHT }, asked));
    expect(check).toEqual({
      state: 'ok',
      records: [
        { wanted: APEX_A, authoritative: ['216.198.79.1'], public: [['216.198.79.1'], ['216.198.79.1']], ok: true },
        { wanted: WWW_CNAME, authoritative: ['d1a2b3c4.vercel-dns-017.com'], public: [['d1a2b3c4.vercel-dns-017.com'], ['d1a2b3c4.vercel-dns-017.com']], ok: true },
      ],
    });
    // Each of the zone's NS, resolved to its address, is asked by itself; then 1.1.1.1 and 8.8.8.8 (D17).
    expect(asked).toEqual(expect.arrayContaining([[NS_IPS[0]], [NS_IPS[1]], ['1.1.1.1'], ['8.8.8.8']]));
    expect(PUBLIC_RESOLVERS).toEqual(['1.1.1.1', '8.8.8.8']);
  });

  it('is propagating, never wrong, while the zone is right and a public resolver still has the old record', async () => {
    const old: View = { ...RIGHT, 'pelda.hu': { A: ['1.2.3.4'] } };
    const check = await checkDns({ zone: 'pelda.hu', wanted: [APEX_A, WWW_CNAME] }, world({ authoritative: RIGHT, cloudflare: RIGHT, google: old }));
    expect(check.state).toBe('propagating');
    expect(check.records[0]).toEqual({ wanted: APEX_A, authoritative: ['216.198.79.1'], public: [['216.198.79.1'], ['1.2.3.4']], ok: false });
    expect(check.records[1]!.ok).toBe(true);
  });

  it('is wrong, with the value seen, when the zone\'s own servers answer a different A', async () => {
    const other: View = { ...RIGHT, 'pelda.hu': { A: ['1.2.3.4'] } };
    const check = await checkDns({ zone: 'pelda.hu', wanted: [APEX_A, WWW_CNAME] }, world({ authoritative: other, cloudflare: other, google: other }));
    expect(check.state).toBe('wrong');
    expect(check.records[0]).toMatchObject({ authoritative: ['1.2.3.4'], ok: false });
  });

  it('is wrong when an extra old A sits beside the right one', async () => {
    const both: View = { ...RIGHT, 'pelda.hu': { A: ['216.198.79.1', '1.2.3.4'] } };
    const check = await checkDns({ zone: 'pelda.hu', wanted: [APEX_A] }, world({ authoritative: both, cloudflare: both, google: both }));
    expect(check.state).toBe('wrong');
    expect(check.records[0]!.authoritative).toEqual(['216.198.79.1', '1.2.3.4']);
  });

  it('is wrong, showing the old address, when an A sits where the CNAME belongs', async () => {
    const oldWww: View = { ...RIGHT, 'www.pelda.hu': { A: ['1.2.3.4'] } };
    const check = await checkDns({ zone: 'pelda.hu', wanted: [WWW_CNAME] }, world({ authoritative: oldWww, cloudflare: oldWww, google: oldWww }));
    expect(check.state).toBe('wrong');
    expect(check.records[0]).toMatchObject({ authoritative: ['1.2.3.4'], ok: false });
  });

  it('is missing when nothing is at the name', async () => {
    const empty: View = {};
    const check = await checkDns({ zone: 'pelda.hu', wanted: [APEX_A, WWW_CNAME] }, world({ authoritative: empty, cloudflare: empty, google: empty }));
    expect(check).toEqual({
      state: 'missing',
      records: [
        { wanted: APEX_A, authoritative: [], public: [], ok: false },
        { wanted: WWW_CNAME, authoritative: [], public: [], ok: false },
      ],
    });
  });

  it('asks no public resolver about a record the zone does not hold yet, which it would remember as missing for hours', async () => {
    // A resolver keeps "no such name" for the zone's SOA minimum: 1.1.1.1 kept it 8 hours under orqestria.com (S5).
    const queries: string[] = [];
    const empty: View = {};
    const check = await checkDns({ zone: 'pelda.hu', wanted: [APEX_A, WWW_CNAME] }, world({ authoritative: empty, cloudflare: empty, google: empty }, [], queries));
    expect(check.state).toBe('missing');
    expect(askedInPublic(queries)).toEqual([]);
    // Nor one about a record the zone holds wrong: the public answer is about to change.
    const old: View = { 'www.pelda.hu': { A: ['1.2.3.4'] } };
    queries.length = 0;
    expect((await checkDns({ zone: 'pelda.hu', wanted: [WWW_CNAME] }, world({ authoritative: old, cloudflare: old, google: old }, [], queries))).state).toBe('wrong');
    expect(askedInPublic(queries)).toEqual([]);
  });

  it('a server of the zone that has not caught up yet: set correctly and spreading, never missing; the public resolvers wait for it', async () => {
    // ghost.hu's second nameserver answered "no such name" long after the first had the new CNAME (S5).
    const queries: string[] = [];
    const check = await checkDns({ zone: 'pelda.hu', wanted: [APEX_A, WWW_CNAME] }, world({ authoritative: RIGHT, secondary: {}, cloudflare: RIGHT, google: RIGHT }, [], queries));
    expect(check).toEqual({
      state: 'propagating',
      records: [
        { wanted: APEX_A, authoritative: ['216.198.79.1'], public: [], ok: false },
        { wanted: WWW_CNAME, authoritative: ['d1a2b3c4.vercel-dns-017.com'], public: [], ok: false },
      ],
    });
    expect(askedInPublic(queries)).toEqual([]);
    // Whichever server the zone lists first.
    expect((await checkDns({ zone: 'pelda.hu', wanted: [APEX_A] }, world({ authoritative: {}, secondary: RIGHT, cloudflare: RIGHT, google: RIGHT }))).state).toBe('propagating');
    // One server still with the old value: spreading as well, never wrong.
    const old: View = { ...RIGHT, 'pelda.hu': { A: ['1.2.3.4'] } };
    expect((await checkDns({ zone: 'pelda.hu', wanted: [APEX_A] }, world({ authoritative: RIGHT, secondary: old, cloudflare: old, google: old }))).state).toBe('propagating');
    // A server that cannot be asked does not hold the others' answer back.
    const timeout = dnsError('ETIMEOUT', 'pelda.hu');
    expect((await checkDns({ zone: 'pelda.hu', wanted: [APEX_A] }, world({ authoritative: RIGHT, secondary: timeout, cloudflare: RIGHT, google: RIGHT }))).state).toBe('ok');
  });

  it('asks the public resolvers only about the records the zone already holds right', async () => {
    const apexOnly: View = { 'pelda.hu': { A: ['216.198.79.1'] } };
    const queries: string[] = [];
    const check = await checkDns({ zone: 'pelda.hu', wanted: [APEX_A, WWW_CNAME] }, world({ authoritative: apexOnly, cloudflare: apexOnly, google: apexOnly }, [], queries));
    expect(check).toEqual({
      state: 'missing',
      records: [
        { wanted: APEX_A, authoritative: ['216.198.79.1'], public: [['216.198.79.1'], ['216.198.79.1']], ok: true },
        { wanted: WWW_CNAME, authoritative: [], public: [], ok: false },
      ],
    });
    expect(askedInPublic(queries).some((query) => query.endsWith(' www.pelda.hu'))).toBe(false);
    expect(askedInPublic(queries).some((query) => query.endsWith(' pelda.hu'))).toBe(true);
  });

  it('asks the public resolvers no AAAA at a name while the AAAA wanted there is not in the zone yet', async () => {
    const aaaa: WantedRecord = { type: 'AAAA', name: '@', values: ['2001:db8::76'] };
    const apexA: View = { 'pelda.hu': { A: ['216.198.79.1'] } };
    const queries: string[] = [];
    await checkDns({ zone: 'pelda.hu', wanted: [APEX_A, aaaa] }, world({ authoritative: apexA, cloudflare: apexA, google: apexA }, [], queries));
    expect(askedInPublic(queries)).toContain('1.1.1.1 A pelda.hu');
    expect(askedInPublic(queries).filter((query) => query.includes(' AAAA '))).toEqual([]);
  });

  it('compares a CNAME with or without a trailing dot, and in any case, as equal', async () => {
    const shouting: View = { 'www.pelda.hu': { CNAME: ['D1A2B3C4.Vercel-DNS-017.COM.'] } };
    const dotless: WantedRecord = { type: 'CNAME', name: 'www', values: ['d1a2b3c4.vercel-dns-017.com'] };
    for (const wanted of [WWW_CNAME, dotless]) {
      const check = await checkDns({ zone: 'pelda.hu', wanted: [wanted] }, world({ authoritative: shouting, cloudflare: shouting, google: shouting }));
      expect(check.state).toBe('ok');
    }
  });

  it('finds the ownership TXT among the other values at the name', async () => {
    const txt: WantedRecord = { type: 'TXT', name: '_vercel', values: ['vc-domain-verify=pelda.hu,7f3e'] };
    const zone: View = { '_vercel.pelda.hu': { TXT: ['vc-domain-verify=shop.pelda.hu,11aa', 'vc-domain-verify=pelda.hu,7f3e'] } };
    const check = await checkDns({ zone: 'pelda.hu', wanted: [txt] }, world({ authoritative: zone, cloudflare: zone, google: zone }));
    expect(check.state).toBe('ok');
  });

  it('is missing, not wrong, while the ownership TXT is not among the other values at its name', async () => {
    const txt: WantedRecord = { type: 'TXT', name: '_vercel', values: ['vc-domain-verify=pelda.hu,7f3e'] };
    // Another domain's value already sits there; it must never read as a value to overwrite.
    const zone: View = { ...RIGHT, '_vercel.pelda.hu': { TXT: ['vc-domain-verify=shop.pelda.hu,11aa'] } };
    const check = await checkDns({ zone: 'pelda.hu', wanted: [APEX_A, txt] }, world({ authoritative: zone, cloudflare: zone, google: zone }));
    expect(check.state).toBe('missing');
    expect(check.records[1]).toMatchObject({ authoritative: ['vc-domain-verify=shop.pelda.hu,11aa'], ok: false });
  });

  it('is missing, never ok, when nothing is wanted', async () => {
    const asked: Array<string[] | undefined> = [];
    await expect(checkDns({ zone: 'pelda.hu', wanted: [] }, world({ authoritative: RIGHT, cloudflare: RIGHT, google: RIGHT }, asked))).resolves.toEqual({ state: 'missing', records: [] });
    expect(asked).toEqual([]);
  });

  it('is wrong, showing the old address, when a stale AAAA sits beside the right A', async () => {
    const stale: View = { ...RIGHT, 'pelda.hu': { A: ['216.198.79.1'], AAAA: ['2001:DB8:0::1'] } };
    const check = await checkDns({ zone: 'pelda.hu', wanted: [APEX_A] }, world({ authoritative: stale, cloudflare: stale, google: stale }));
    expect(check.state).toBe('wrong');
    expect(check.records[0]).toMatchObject({ authoritative: ['216.198.79.1', '2001:db8::1'], ok: false });
  });

  it('is propagating while a public resolver still has a stale AAAA the zone no longer holds', async () => {
    const stale: View = { ...RIGHT, 'pelda.hu': { A: ['216.198.79.1'], AAAA: ['2001:db8::1'] } };
    const check = await checkDns({ zone: 'pelda.hu', wanted: [APEX_A] }, world({ authoritative: RIGHT, cloudflare: RIGHT, google: stale }));
    expect(check.state).toBe('propagating');
    expect(check.records[0]!.public).toEqual([['216.198.79.1'], ['216.198.79.1', '2001:db8::1']]);
  });

  it('counts an AAAA beside the A as right when it is wanted too', async () => {
    const both: View = { 'pelda.hu': { A: ['216.198.79.1'], AAAA: ['2001:db8::1'] } };
    const aaaa: WantedRecord = { type: 'AAAA', name: '@', values: ['2001:db8::1'] };
    const check = await checkDns({ zone: 'pelda.hu', wanted: [APEX_A, aaaa] }, world({ authoritative: both, cloudflare: both, google: both }));
    expect(check.state).toBe('ok');
  });

  it('throws when a server cannot be asked, rather than reporting a state', async () => {
    const timeout = dnsError('ETIMEOUT', 'pelda.hu');
    await expect(checkDns({ zone: 'pelda.hu', wanted: [APEX_A] }, world({ authoritative: timeout, cloudflare: RIGHT, google: RIGHT }))).rejects.toMatchObject({ code: 'ETIMEOUT' });
  });

  it('a network that lets DNS out only through its own resolver: asked through it, and said so, never "could not check" for good (m5)', async () => {
    const blocked = dnsError('ETIMEOUT', 'pelda.hu');
    /** The zone's own servers and both public resolvers time out; the system's resolver (the network's) answers. */
    const behindAWall = (system: View, asked: Array<string[] | undefined> = [], queries: string[] = []): DnsDeps => ({
      resolver(servers?: string[]) {
        asked.push(servers);
        return logged(viewResolver(servers ? blocked : system), servers?.join() ?? 'system', queries);
      },
    });
    const asked: Array<string[] | undefined> = [];
    const queries: string[] = [];
    const network: View = { ...SYSTEM, ...RIGHT, 'pelda.hu': { ...SYSTEM['pelda.hu'], ...RIGHT['pelda.hu'] } };
    const check = await checkDns({ zone: 'pelda.hu', wanted: [APEX_A, WWW_CNAME] }, behindAWall(network, asked, queries));
    // Whether they answer at all is asked about the zone itself, which exists: no record name is left cached as missing.
    expect([...new Set(askedInPublic(queries))].sort()).toEqual(['1.1.1.1 SOA pelda.hu', '8.8.8.8 SOA pelda.hu']);
    expect(check).toEqual({
      state: 'ok', through: 'system',
      records: [
        { wanted: APEX_A, authoritative: ['216.198.79.1'], public: [], ok: true },
        { wanted: WWW_CNAME, authoritative: ['d1a2b3c4.vercel-dns-017.com'], public: [], ok: true },
      ],
    });
    expect(asked).toEqual(expect.arrayContaining([[NS_IPS[0]], [NS_IPS[1]], ['1.1.1.1'], ['8.8.8.8'], undefined]));
    // What the network's resolver answers is judged as ever: nothing there is missing.
    expect((await checkDns({ zone: 'pelda.hu', wanted: [APEX_A] }, behindAWall(SYSTEM))).state).toBe('missing');
    // When even the system's resolver cannot be asked, the check could not run.
    const nothing: DnsDeps = { resolver: (servers?: string[]) => (servers ? viewResolver(blocked) : { ...viewResolver(SYSTEM), resolve4: async () => { throw blocked; } }) };
    await expect(checkDns({ zone: 'pelda.hu', wanted: [APEX_A] }, nothing)).rejects.toMatchObject({ code: 'ETIMEOUT' });
  });
});

type Outcome = { secure: true } | { error: Error } | 'silent';

/** A `tls.connect` whose socket reports `outcome` on the next turn; `options` collects what it was called with. */
function fakeConnect(outcome: Outcome, options: tls.ConnectionOptions[] = [], destroyed: number[] = []): typeof tls.connect {
  return ((given: tls.ConnectionOptions) => {
    options.push(given);
    const socket = Object.assign(new EventEmitter(), { destroy: () => destroyed.push(1) });
    setImmediate(() => {
      if (outcome === 'silent') return;
      if ('secure' in outcome) socket.emit('secureConnect');
      else socket.emit('error', outcome.error);
    });
    return socket;
  }) as unknown as typeof tls.connect;
}

function tlsError(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

function fetchAnswering(status: number, urls: string[] = [], inits: RequestInit[] = []): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    urls.push(url);
    inits.push(init);
    return new Response(status === 204 || status === 308 ? null : 'ok', { status });
  }) as unknown as typeof fetch;
}

const noFetch = (async () => {
  throw new Error('fetch must not be called after a failed handshake');
}) as unknown as typeof fetch;

describe('checkHttps', () => {
  it('is ok after a verified handshake and a 200 from the health path', async () => {
    const options: tls.ConnectionOptions[] = [];
    const urls: string[] = [];
    const inits: RequestInit[] = [];
    const deps: TlsDeps = { connect: fakeConnect({ secure: true }, options), fetch: fetchAnswering(200, urls, inits) };
    await expect(checkHttps('pelda.hu', '/health', deps)).resolves.toEqual({ state: 'ok', status: 200 });
    expect(options).toEqual([{ host: 'pelda.hu', port: 443, servername: 'pelda.hu', ALPNProtocols: ['http/1.1'] }]);
    expect(options[0]).not.toHaveProperty('rejectUnauthorized');
    expect(urls).toEqual(['https://pelda.hu/health']);
    // This host's own answer is judged: a redirect is not followed.
    expect(inits[0]).toMatchObject({ method: 'GET', redirect: 'manual' });
  });

  it('is ok when the host answers with a redirect, as www does to the apex', async () => {
    const deps: TlsDeps = { connect: fakeConnect({ secure: true }), fetch: fetchAnswering(308) };
    await expect(checkHttps('www.pelda.hu', '/', deps)).resolves.toEqual({ state: 'ok', status: 308 });
  });

  it('is pending with name_mismatch while DNS is still new, and failed once DNS is right', async () => {
    const mismatch = tlsError('ERR_TLS_CERT_ALTNAME_INVALID', "Hostname/IP does not match certificate's altnames");
    await expect(checkHttps('pelda.hu', '/', { connect: fakeConnect({ error: mismatch }), fetch: noFetch })).resolves.toEqual({ state: 'pending', code: 'name_mismatch' });
    await expect(checkHttps('pelda.hu', '/', { connect: fakeConnect({ error: mismatch }), fetch: noFetch }, { dnsOk: true })).resolves.toEqual({ state: 'failed', code: 'name_mismatch' });
  });

  it('is pending with no_certificate when the handshake fails because no certificate is there yet', async () => {
    for (const error of [
      tlsError('ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE', 'sslv3 alert handshake failure'),
      tlsError('ECONNRESET', 'Client network socket disconnected before secure TLS connection was established'),
      tlsError('DEPTH_ZERO_SELF_SIGNED_CERT', 'self-signed certificate'),
    ]) {
      await expect(checkHttps('pelda.hu', '/', { connect: fakeConnect({ error }), fetch: noFetch }, { dnsOk: true })).resolves.toEqual({ state: 'pending', code: 'no_certificate' });
    }
  });

  it('is failed with expired for an expired certificate', async () => {
    const expired = tlsError('CERT_HAS_EXPIRED', 'certificate has expired');
    await expect(checkHttps('pelda.hu', '/', { connect: fakeConnect({ error: expired }), fetch: noFetch })).resolves.toEqual({ state: 'failed', code: 'expired' });
  });

  it('is failed with bad_status for a 5xx', async () => {
    const deps: TlsDeps = { connect: fakeConnect({ secure: true }), fetch: fetchAnswering(503) };
    await expect(checkHttps('pelda.hu', '/health', deps)).resolves.toEqual({ state: 'failed', code: 'bad_status', status: 503 });
  });

  it('is pending with not_reachable when nothing answers, and closes the socket', async () => {
    const refused = tlsError('ECONNREFUSED', 'connect ECONNREFUSED');
    await expect(checkHttps('pelda.hu', '/', { connect: fakeConnect({ error: refused }), fetch: noFetch })).resolves.toEqual({ state: 'pending', code: 'not_reachable' });
    const destroyed: number[] = [];
    await expect(checkHttps('pelda.hu', '/', { connect: fakeConnect('silent', [], destroyed), fetch: noFetch }, { timeoutMs: 20 })).resolves.toEqual({ state: 'pending', code: 'not_reachable' });
    expect(destroyed.length).toBeGreaterThan(0);
  });

  it('is pending with not_reachable when the request after the handshake fails', async () => {
    const failing = (async () => {
      throw new TypeError('fetch failed', { cause: tlsError('ECONNRESET') });
    }) as unknown as typeof fetch;
    await expect(checkHttps('pelda.hu', '/', { connect: fakeConnect({ secure: true }), fetch: failing })).resolves.toEqual({ state: 'pending', code: 'not_reachable' });
  });
});

describe('the value sets Vercel ranks, and a set that is not complete (m2, m7)', () => {
  /** Vercel's rank 1 for an apex is a pair; its rank 2 the single address of years of Vercel docs. */
  const RANKED_A: WantedRecord = { type: 'A', name: '@', values: ['216.198.79.1', '64.29.17.1'], accepted: [['76.76.21.21']] };
  const RANKED_CNAME: WantedRecord = { type: 'CNAME', name: 'www', values: ['d1a2b3c4.vercel-dns-017.com.'], accepted: [['cname.vercel-dns.com.']] };
  const same = (view: View) => world({ authoritative: view, cloudflare: view, google: view });

  it('any value set Vercel ranks is set correctly: rank 2 is ok, at the apex and at www (m2)', async () => {
    const rank2: View = { 'pelda.hu': { A: ['76.76.21.21'] }, 'www.pelda.hu': { CNAME: ['cname.vercel-dns.com'] } };
    const check = await checkDns({ zone: 'pelda.hu', wanted: [RANKED_A, RANKED_CNAME] }, same(rank2));
    expect(check.state).toBe('ok');
    for (const record of check.records) expect(recordState(record)).toEqual({ state: 'ok', unwanted: [], missing: [] });
  });

  it('two sets mixed are no set Vercel names: wrong, naming the value that is not rank 1', async () => {
    const mixed: View = { 'pelda.hu': { A: ['216.198.79.1', '76.76.21.21'] } };
    const check = await checkDns({ zone: 'pelda.hu', wanted: [RANKED_A] }, same(mixed));
    expect(check.state).toBe('wrong');
    expect(recordState(check.records[0]!)).toMatchObject({ state: 'wrong', unwanted: ['76.76.21.21'] });
  });

  it('one value of the pair is not wrong: it is missing the other, which is named (m7)', async () => {
    const half: View = { 'pelda.hu': { A: ['216.198.79.1'] } };
    const check = await checkDns({ zone: 'pelda.hu', wanted: [RANKED_A] }, same(half));
    expect(check.state).toBe('missing');
    expect(recordState(check.records[0]!)).toEqual({ state: 'missing', unwanted: [], missing: ['64.29.17.1'] });
  });
});

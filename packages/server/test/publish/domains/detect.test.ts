/**
 * Finding out where a domain lives: its zone, its DNS host from the NS, its registrar and expiry
 * from RDAP (decision M2-7), and a snapshot of its web and email records. DNS is a fake resolver
 * and RDAP a fake fetch over the hand-written fixtures in fixtures/publish/rdap; nothing here
 * reaches the network.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Resolverish } from '../../../src/publish/domains/checks.ts';
import { createRdapCache, detectDomain, RDAP_BOOTSTRAP_URL, RDAP_TIMEOUT_MS, type DetectDeps, type RdapCache } from '../../../src/publish/domains/detect.ts';

const RDAP = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/publish/rdap');
const BOOTSTRAP = readFileSync(join(RDAP, 'dns-bootstrap.json'), 'utf8');
const PELDA_SHOP_COM = readFileSync(join(RDAP, 'domain-pelda-shop-com.json'), 'utf8');
const VERISIGN_PELDA_SHOP = 'https://rdap.verisign.com/com/v1/domain/pelda-shop.com';

type RecordType = 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'NS' | 'MX';
/** name → type → values. An MX value is "priority exchange"; a TXT value is one record, `|` splits its chunks. */
type View = Record<string, Partial<Record<RecordType, string[]>>>;

const NS_IP = '192.0.2.53';
const VERCEL_NS = ['ns1.vercel-dns.com', 'ns2.vercel-dns.com'];

afterEach(() => {
  vi.useRealTimers();
});

function dnsError(code: string, name: string): Error {
  return Object.assign(new Error(`query ${code} ${name}`), { code });
}

/**
 * One DNS world: `zone` answers SOA and has `ns` as its NS, every NS host resolves to NS_IP, and
 * `records` holds the rest. Which servers each resolver was made for lands in `asked`.
 */
function world(zone: string, ns: string[], records: View, asked: Array<string[] | undefined> = []): Pick<DetectDeps, 'resolver'> {
  const view: View = { ...records, [zone]: { ...records[zone], NS: ns } };
  for (const host of ns) view[host] = { A: [NS_IP] };
  const values = async (name: string, type: RecordType): Promise<string[]> => {
    const at = view[name];
    if (!at) throw dnsError('ENOTFOUND', name);
    const found = at[type];
    if (!found || found.length === 0) throw dnsError('ENODATA', name);
    return found;
  };
  const resolver: Resolverish = {
    // As real DNS does: SOA at a CNAME name follows it, to the zone's SOA or to EBADRESP.
    resolveSoa: async (name) => {
      const target = view[name]?.CNAME?.[0]?.replace(/\.$/, '');
      if (target !== undefined && target !== zone) throw dnsError('EBADRESP', name);
      if (target === undefined && name !== zone) throw dnsError(view[name] ? 'ENODATA' : 'ENOTFOUND', name);
      return { nsname: ns[0] ?? '', hostmaster: `hostmaster.${zone}`, serial: 1, refresh: 1, retry: 1, expire: 1, minttl: 1 };
    },
    resolveNs: (name) => values(name, 'NS'),
    resolve4: (name) => values(name, 'A'),
    resolve6: (name) => values(name, 'AAAA'),
    resolveCname: (name) => values(name, 'CNAME'),
    resolveTxt: async (name) => (await values(name, 'TXT')).map((value) => value.split('|')),
    resolveMx: async (name) =>
      (await values(name, 'MX')).map((value) => {
        const [priority = '0', exchange = ''] = value.split(' ');
        return { priority: Number(priority), exchange };
      }),
  };
  return {
    resolver(servers?: string[]) {
      asked.push(servers);
      return resolver;
    },
  };
}

type Answer = Response | Error | 'hang';

/** A fetch answering per URL; an unknown URL fails the test. Every requested URL lands in `urls`. */
function rdap(answers: Record<string, () => Answer>, urls: string[] = []): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    urls.push(url);
    const answer = answers[url]?.();
    if (answer === undefined) throw new Error(`unexpected fetch ${url}`);
    if (answer === 'hang') {
      return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    }
    if (answer instanceof Error) throw answer;
    return answer;
  }) as unknown as typeof fetch;
}

const json = (body: string, status = 200) => () => new Response(body, { status, headers: { 'content-type': 'application/rdap+json' } });
const bootstrapOnly = (urls?: string[]) => rdap({ [RDAP_BOOTSTRAP_URL]: json(BOOTSTRAP) }, urls);

/** Each call gets a cache of its own unless one is passed, so no test sees another's bootstrap. */
function deps(
  dns: Pick<DetectDeps, 'resolver'>,
  fetchFn: typeof fetch = bootstrapOnly(),
  now: () => Date = () => new Date('2026-10-22T08:00:00Z'),
  rdapCache: RdapCache = createRdapCache(),
): DetectDeps {
  return { ...dns, fetch: fetchFn, now, rdapCache };
}

/** A resolver none of whose questions can be asked: a network that lets DNS out only through its own resolver. */
function timedOut(): Resolverish {
  const timeout = async (): Promise<never> => {
    throw dnsError('ETIMEOUT', 'pelda.hu');
  };
  return { resolveSoa: timeout, resolveNs: timeout, resolve4: timeout, resolve6: timeout, resolveCname: timeout, resolveTxt: timeout, resolveMx: timeout };
}

/** `dns` for the system's resolver; a resolver made for given servers (the zone's own, 1.1.1.1, 8.8.8.8) answers as `reach` says. */
function behindAWall(dns: Pick<DetectDeps, 'resolver'>, reach: (servers: string[]) => boolean, asked: Array<string[] | undefined> = []): Pick<DetectDeps, 'resolver'> {
  return {
    resolver(servers?: string[]) {
      asked.push(servers);
      return servers && !reach(servers) ? timedOut() : dns.resolver(servers);
    },
  };
}

describe('detectDomain through the network (m5)', () => {
  const RECORDS: View = { 'pelda.hu': { A: ['185.10.10.10'], MX: ['10 mx.dns-host.example.'] }, 'www.pelda.hu': { CNAME: ['pelda.hu.'] } };

  it('when the zone\'s servers and both public resolvers cannot be asked, the records are read through the system resolver, and the facts say so', async () => {
    const asked: Array<string[] | undefined> = [];
    const dns = behindAWall(world('pelda.hu', VERCEL_NS, RECORDS), () => false, asked);

    const facts = await detectDomain('pelda.hu', deps(dns));

    expect(facts).toMatchObject({ zone: 'pelda.hu', through: 'system', web: { a: ['185.10.10.10'], www: { cname: 'pelda.hu' } }, email: { mx: ['mx.dns-host.example'] } });
    expect(asked).toEqual(expect.arrayContaining([[NS_IP], ['1.1.1.1'], ['8.8.8.8'], undefined]));
  });

  it('a detection that reached the zone\'s own servers says nothing of the network', async () => {
    const facts = await detectDomain('pelda.hu', deps(world('pelda.hu', VERCEL_NS, RECORDS)));

    expect(facts).not.toHaveProperty('through');
  });

  it('one server out of reach is not "all of them": a public resolver that answers keeps the detection from guessing, and it throws', async () => {
    const dns = behindAWall(world('pelda.hu', VERCEL_NS, RECORDS), (servers) => servers[0] === '1.1.1.1');

    await expect(detectDomain('pelda.hu', deps(dns))).rejects.toMatchObject({ code: 'ETIMEOUT' });
  });

  it('when even the system resolver cannot answer, the detection could not run: it throws, never an empty record set', async () => {
    const system = world('pelda.hu', VERCEL_NS, RECORDS);
    const dns: Pick<DetectDeps, 'resolver'> = {
      resolver(servers?: string[]) {
        const real = system.resolver(servers);
        return servers ? timedOut() : { ...real, resolve4: async (name: string) => (name === 'pelda.hu' || name === 'www.pelda.hu' ? Promise.reject(dnsError('ETIMEOUT', name)) : real.resolve4(name)) };
      },
    };

    await expect(detectDomain('pelda.hu', deps(dns))).rejects.toMatchObject({ code: 'ETIMEOUT' });
  });
});

describe('detectDomain', () => {
  it('reads the zone, its DNS host, the web records of the apex and www, and the email records', async () => {
    const asked: Array<string[] | undefined> = [];
    const records: View = {
      'pelda.hu': {
        A: ['76.76.21.21'],
        AAAA: ['2001:db8::21'],
        MX: ['10 alt1.aspmx.l.google.com.', '1 aspmx.l.google.com.'],
        TXT: ['google-site-verification=abc123', 'v=spf1 include:_spf.google.com ~all'],
      },
      'www.pelda.hu': { CNAME: ['cname.vercel-dns.com.'], A: ['76.76.21.98'] },
      '_dmarc.pelda.hu': { TXT: ['v=DMARC1; p=quarantine; rua=mailto:dmarc@pelda.hu'] },
    };
    const facts = await detectDomain('pelda.hu', deps(world('pelda.hu', VERCEL_NS, records, asked)));
    expect(facts).toEqual({
      host: 'pelda.hu',
      zone: 'pelda.hu',
      kind: 'apex',
      nameservers: ['ns1.vercel-dns.com', 'ns2.vercel-dns.com'],
      dnsHost: { name: 'Vercel', vercel: true },
      registrar: { name: null, expiresAt: null, source: null },
      // www has a CNAME, so the address it resolves to is not a record of its own.
      web: { a: ['76.76.21.21'], aaaa: ['2001:db8::21'], cname: null, www: { a: [], cname: 'cname.vercel-dns.com' } },
      email: {
        mx: ['aspmx.l.google.com', 'alt1.aspmx.l.google.com'],
        spf: 'v=spf1 include:_spf.google.com ~all',
        dmarc: 'v=DMARC1; p=quarantine; rua=mailto:dmarc@pelda.hu',
        mxToApex: [],
      },
    });
    // The records are read at the zone's own nameservers, not from a cache.
    expect(asked).toContainEqual([NS_IP]);
  });

  it('reads a subdomain alone: its own web records, no www, and the email records of its zone', async () => {
    const records: View = {
      'shop.pelda.hu': { CNAME: ['shops.myshopify.example.'] },
      'pelda.hu': { MX: ['10 mx.dns-host.example.'] },
    };
    const facts = await detectDomain('shop.pelda.hu', deps(world('pelda.hu', VERCEL_NS, records)));
    expect(facts).toMatchObject({ host: 'shop.pelda.hu', zone: 'pelda.hu', kind: 'subdomain', web: { a: [], aaaa: [], cname: 'shops.myshopify.example' } });
    expect(facts.web).not.toHaveProperty('www');
    expect(facts.email).toEqual({ mx: ['mx.dns-host.example'], spf: null, dmarc: null, mxToApex: [] });
  });

  it('names the mail hosts that lead to the apex: an MX that is the apex itself, or a name whose CNAME is the apex (I3)', async () => {
    // A cPanel-style zone: mail is delivered to the apex, and mail.pelda.hu (IMAP, SMTP, webmail) follows it.
    const cpanel: View = {
      'pelda.hu': { A: ['185.10.10.10'], MX: ['0 pelda.hu.'] },
      'mail.pelda.hu': { CNAME: ['pelda.hu.'] },
    };
    expect((await detectDomain('pelda.hu', deps(world('pelda.hu', VERCEL_NS, cpanel)))).email).toMatchObject({ mx: ['pelda.hu'], mxToApex: ['pelda.hu'] });
    // The MX names a host of the zone whose CNAME is the apex.
    const alias: View = {
      'pelda.hu': { A: ['185.10.10.10'], MX: ['10 mail.pelda.hu.'] },
      'mail.pelda.hu': { CNAME: ['pelda.hu.'] },
    };
    expect((await detectDomain('pelda.hu', deps(world('pelda.hu', VERCEL_NS, alias)))).email).toMatchObject({ mx: ['mail.pelda.hu'], mxToApex: ['mail.pelda.hu'] });
    // A mail host with an address of its own, or one outside the zone, does not follow the apex.
    const own: View = {
      'pelda.hu': { A: ['185.10.10.10'], MX: ['10 mail.pelda.hu.', '20 mx.mailhost.example.'] },
      'mail.pelda.hu': { A: ['185.10.10.10'] },
    };
    expect((await detectDomain('pelda.hu', deps(world('pelda.hu', VERCEL_NS, own)))).email).toMatchObject({ mx: ['mail.pelda.hu', 'mx.mailhost.example'], mxToApex: [] });
  });

  it('names the mail hosts that lead to any name the binding sets, not only the apex: www, or the subdomain itself (Ruling 25)', async () => {
    // An MX host that is the www host itself, and one that is a CNAME of www.
    const wwwItself: View = { 'pelda.hu': { A: ['185.10.10.10'], MX: ['10 www.pelda.hu.'] }, 'www.pelda.hu': { A: ['185.10.10.10'] } };
    expect((await detectDomain('pelda.hu', deps(world('pelda.hu', VERCEL_NS, wwwItself)))).email).toMatchObject({ mx: ['www.pelda.hu'], mxToApex: [], mxVia: { www: ['www.pelda.hu'] } });
    const wwwAlias: View = { 'pelda.hu': { A: ['185.10.10.10'], MX: ['10 mail.pelda.hu.'] }, 'mail.pelda.hu': { CNAME: ['www.pelda.hu.'] }, 'www.pelda.hu': { A: ['185.10.10.10'] } };
    expect((await detectDomain('pelda.hu', deps(world('pelda.hu', VERCEL_NS, wwwAlias)))).email).toMatchObject({ mxToApex: [], mxVia: { www: ['mail.pelda.hu'] } });
    // www whose CNAME is the apex, as an MX host: it reaches both names.
    const both: View = { 'pelda.hu': { A: ['185.10.10.10'], MX: ['10 www.pelda.hu.'] }, 'www.pelda.hu': { CNAME: ['pelda.hu.'] } };
    expect((await detectDomain('pelda.hu', deps(world('pelda.hu', VERCEL_NS, both)))).email).toMatchObject({ mxToApex: ['www.pelda.hu'], mxVia: { www: ['www.pelda.hu'] } });
    // A subdomain binding: the name it sets is the MX host.
    const shop: View = { 'pelda.hu': { MX: ['10 shop.pelda.hu.'] }, 'shop.pelda.hu': { A: ['185.10.10.10'] } };
    expect((await detectDomain('shop.pelda.hu', deps(world('pelda.hu', VERCEL_NS, shop)))).email).toMatchObject({ mxToApex: [], mxVia: { shop: ['shop.pelda.hu'] } });
    // Nothing leads to a name the binding sets: the field is not there at all.
    const elsewhere: View = { 'pelda.hu': { MX: ['10 mx.dns-host.example.'] } };
    expect((await detectDomain('pelda.hu', deps(world('pelda.hu', VERCEL_NS, elsewhere)))).email).not.toHaveProperty('mxVia');
  });

  it('names the DNS host from the nameservers', async () => {
    const hosts: Array<[string, string[]]> = [
      ['Cloudflare', ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com']],
      ['DigitalOcean', ['ns1.digitalocean.com', 'ns2.digitalocean.com', 'ns3.digitalocean.com']],
      ['GoDaddy', ['ns51.domaincontrol.com', 'ns52.domaincontrol.com']],
      ['Namecheap', ['dns1.registrar-servers.com', 'dns2.registrar-servers.com']],
      ['Google Cloud DNS', ['ns-cloud-a1.googledomains.com', 'ns-cloud-a2.googledomains.com']],
      ['AWS Route 53', ['ns-1234.awsdns-12.org', 'ns-567.awsdns-34.net', 'ns-89.awsdns-56.com', 'ns-1601.awsdns-08.co.uk']],
      ['Rackhost', ['ns1.rackhost.hu', 'ns2.rackhost.hu']],
      ['Tárhelypark', ['ns1.tarhelypark.hu', 'ns2.tarhelypark.hu']],
      ['DotRoll', ['ns1.dotroll.com', 'ns2.dotroll.com']],
      ['Websupport', ['ns1.websupport.sk', 'ns2.websupport.sk']],
    ];
    for (const [name, ns] of hosts) {
      const facts = await detectDomain('pelda.hu', deps(world('pelda.hu', ns, {})));
      expect(facts.dnsHost, name).toEqual({ name, vercel: false });
      expect(facts.nameservers).toEqual([...ns].sort());
    }
  });

  it('names no DNS host for unknown nameservers, or for nameservers of two hosts, and lists them', async () => {
    const unknown = await detectDomain('pelda.hu', deps(world('pelda.hu', ['NS2.Example-Host.HU.', 'ns1.example-host.hu'], {})));
    expect(unknown.dnsHost).toEqual({ name: null, vercel: false });
    expect(unknown.nameservers).toEqual(['ns1.example-host.hu', 'ns2.example-host.hu']);
    const mixed = await detectDomain('pelda.hu', deps(world('pelda.hu', ['ns1.vercel-dns.com', 'ada.ns.cloudflare.com'], {})));
    expect(mixed.dnsHost).toEqual({ name: null, vercel: false });
  });

  it('reads the registrar and the expiry date from RDAP through the IANA bootstrap', async () => {
    const urls: string[] = [];
    const fetch = rdap({ [RDAP_BOOTSTRAP_URL]: json(BOOTSTRAP), [VERISIGN_PELDA_SHOP]: json(PELDA_SHOP_COM) }, urls);
    const facts = await detectDomain('pelda-shop.com', deps(world('pelda-shop.com', VERCEL_NS, {}), fetch));
    expect(facts.registrar).toEqual({ name: 'Example Registrar, Inc.', expiresAt: '2027-03-14T09:12:44.000Z', source: 'rdap' });
    expect(urls).toEqual([RDAP_BOOTSTRAP_URL, VERISIGN_PELDA_SHOP]);
  });

  it('asks RDAP for the zone apex of a subdomain', async () => {
    const urls: string[] = [];
    const fetch = rdap({ [RDAP_BOOTSTRAP_URL]: json(BOOTSTRAP), [VERISIGN_PELDA_SHOP]: json(PELDA_SHOP_COM) }, urls);
    const facts = await detectDomain('www.shop.pelda-shop.com', deps(world('pelda-shop.com', VERCEL_NS, {}), fetch));
    expect(facts.registrar.name).toBe('Example Registrar, Inc.');
    expect(urls).toEqual([RDAP_BOOTSTRAP_URL, VERISIGN_PELDA_SHOP]);
  });

  it('says Not known, never a guess, when the bootstrap names no RDAP service for the TLD', async () => {
    const urls: string[] = [];
    const facts = await detectDomain('pelda.hu', deps(world('pelda.hu', VERCEL_NS, {}), bootstrapOnly(urls)));
    expect(facts.registrar).toEqual({ name: null, expiresAt: null, source: null });
    expect(urls).toEqual([RDAP_BOOTSTRAP_URL]);
  });

  it('says Not known when RDAP answers 404 or fails', async () => {
    for (const answer of [json('{"errorCode":404,"title":"Not Found"}', 404), () => new TypeError('fetch failed'), json('not json')]) {
      const fetch = rdap({ [RDAP_BOOTSTRAP_URL]: json(BOOTSTRAP), [VERISIGN_PELDA_SHOP]: answer });
      const facts = await detectDomain('pelda-shop.com', deps(world('pelda-shop.com', VERCEL_NS, {}), fetch));
      expect(facts.registrar).toEqual({ name: null, expiresAt: null, source: null });
    }
  });

  it('says Not known when RDAP does not answer in time', async () => {
    vi.useFakeTimers();
    const fetch = rdap({ [RDAP_BOOTSTRAP_URL]: json(BOOTSTRAP), [VERISIGN_PELDA_SHOP]: () => 'hang' });
    const detecting = detectDomain('pelda-shop.com', deps(world('pelda-shop.com', VERCEL_NS, {}), fetch));
    await vi.advanceTimersByTimeAsync(RDAP_TIMEOUT_MS);
    await expect(detecting).resolves.toMatchObject({ registrar: { name: null, expiresAt: null, source: null } });
  });

  it('fetches the bootstrap file once per 24 hours, and again after a failed fetch', async () => {
    const urls: string[] = [];
    let bootstrapStatus = 500;
    const fetch = rdap({ [RDAP_BOOTSTRAP_URL]: () => json(BOOTSTRAP, bootstrapStatus)() }, urls);
    let now = new Date('2026-10-22T08:00:00Z');
    const cache = createRdapCache();
    // A new wrapper around the fetch each time: the cache is the cache object, not the function.
    const detect = () => detectDomain('pelda.hu', deps(world('pelda.hu', VERCEL_NS, {}), (url, init) => fetch(url, init), () => now, cache));
    const bootstraps = () => urls.filter((url) => url === RDAP_BOOTSTRAP_URL).length;

    await detect();
    bootstrapStatus = 200;
    await detect();
    expect(bootstraps()).toBe(2);
    now = new Date('2026-10-23T07:59:59Z');
    await detect();
    expect(bootstraps()).toBe(2);
    now = new Date('2026-10-23T08:00:00Z');
    await detect();
    expect(bootstraps()).toBe(3);
  });

  it('shares one bootstrap fetch between two detections at the same time', async () => {
    const urls: string[] = [];
    let release: () => void = () => {};
    const released = new Promise<void>((done) => (release = done));
    const fetch = rdap({ [RDAP_BOOTSTRAP_URL]: json(BOOTSTRAP), [VERISIGN_PELDA_SHOP]: json(PELDA_SHOP_COM) }, urls);
    const slow = (async (url: string, init?: RequestInit) => {
      if (url === RDAP_BOOTSTRAP_URL) await released;
      return fetch(url, init);
    }) as typeof globalThis.fetch;
    const cache = createRdapCache();
    const detect = () => detectDomain('pelda-shop.com', deps(world('pelda-shop.com', VERCEL_NS, {}), slow, undefined, cache));

    const both = Promise.all([detect(), detect()]);
    await new Promise((done) => setImmediate(done));
    release();
    const [first, second] = await both;
    expect(urls.filter((url) => url === RDAP_BOOTSTRAP_URL)).toHaveLength(1);
    expect(first.registrar.name).toBe('Example Registrar, Inc.');
    expect(second.registrar.name).toBe('Example Registrar, Inc.');
  });

  it('takes the SPF record from among the apex TXT records, joining a record split in chunks', async () => {
    const records: View = { 'pelda.hu': { TXT: ['MS=ms12345', 'v=spf1 include:_spf.google.com |include:spf.protection.outlook.com -all', 'v=spf10 not-spf'] } };
    const facts = await detectDomain('pelda.hu', deps(world('pelda.hu', VERCEL_NS, records)));
    expect(facts.email.spf).toBe('v=spf1 include:_spf.google.com include:spf.protection.outlook.com -all');
  });

  it('refuses a name no zone answers for, naming it in Unicode', async () => {
    const dns = world('pelda.hu', VERCEL_NS, {});
    await expect(detectDomain('xn--rvztr-wqa0gx3bwi.hu', deps(dns))).rejects.toMatchObject({
      name: 'DomainError',
      code: 'validation_error',
      message: m.srv_publish_domain_not_found({ domain: 'árvíztűrő.hu' }),
      details: { reason: 'domain_not_found' },
    });
  });
});

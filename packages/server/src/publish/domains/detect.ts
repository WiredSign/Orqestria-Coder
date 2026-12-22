/**
 * Finding out where a domain lives before anything is changed: its zone (decision M2-6), who
 * runs its DNS (from the zone's NS), who it is registered with and until when (RDAP, decision
 * M2-7), and a snapshot of the records it has today, for the web and for email.
 *
 * - The DNS host is named only when every nameserver matches one entry of `DNS_HOSTS`; otherwise
 *   it is `null` and the nameservers are listed as they are. `vercel` is true only for Vercel's
 *   own nameservers, which is what opens the automatic path (decision M2-4).
 * - The registrar and the expiry come from RDAP: the IANA bootstrap file (fetched live, kept for
 *   24 hours in an `RdapCache`, one fetch shared by detections running at the same time) names
 *   the RDAP service of the zone's TLD, which is asked for the zone apex. A TLD
 *   without a service, an answer that is not there or not in time, all give "Not known"
 *   (`source: null`), never a guess.
 * - The records are read at the zone's own nameservers, so a change made a minute ago shows.
 *   A name with a CNAME reports the CNAME only: the addresses it leads to are not records there.
 *   The email snapshot (MX, the `v=spf1` TXT, the `_dmarc` TXT) is of the zone apex, with the MX hosts that
 *   reach the apex (the apex itself, or a CNAME of it): moving the apex would move their mail (I3).
 *
 * A DNS question that cannot be asked (a timeout) makes detection throw rather than report an
 * empty record set: "no email records" must never be said because a query timed out. Only when the zone's own
 * servers and both public resolvers cannot be asked at all (a network that lets DNS out only through its own
 * resolver) are the records read through the system's resolver, and the facts say so (`through`, m5): that answer
 * may be out of date, as the watch's check says of its own. One of them answering keeps the detection from guessing.
 */
import { domainToUnicode } from 'node:url';
import { m } from '@orqestria/i18n';
import { DomainError } from '../../errors.ts';
import { defaultDnsDeps, nameserverAddresses, normalizeRecordValue, orNothing, PUBLIC_RESOLVERS, type DnsDeps, type Resolverish } from './checks.ts';
import { findZone } from './names.ts';

export interface DomainFacts {
  host: string;
  zone: string;
  kind: 'apex' | 'subdomain';
  /** The zone's NS, lower case, without the trailing dot, sorted. */
  nameservers: string[];
  /** The product that runs the zone's DNS; a product name, not translated. */
  dnsHost: { name: string | null; vercel: boolean };
  /** `expiresAt` is an ISO time. Everything is null, `source` too, when RDAP did not say. */
  registrar: { name: string | null; expiresAt: string | null; source: 'rdap' | null };
  /** The records at the host; `www` is there for an apex, which is bound together with its www. */
  web: { a: string[]; aaaa: string[]; cname: string | null; www?: { a: string[]; cname: string | null } };
  /**
   * At the zone apex: the MX hosts by priority, the SPF TXT and the DMARC TXT, and `mxToApex`, the MX hosts mail
   * reaches through the apex (I3): the apex itself, or a name of the zone whose CNAME is the apex. Mail sent there
   * follows the apex's address. Absent in facts detected before it was read. `mxVia` says the same of the other names a
   * binding sets (Ruling 25): by name relative to the zone (`www`, or the subdomain), the MX hosts that are that name
   * or a CNAME of it; absent when none is.
   */
  email: { mx: string[]; spf: string | null; dmarc: string | null; mxToApex?: string[]; mxVia?: Record<string, string[]> };
  /**
   * Set when neither the zone's own servers nor the public resolvers could be asked, and the records were read through
   * this computer's own resolver (its network's), which may hold an older answer (m5). Absent otherwise.
   */
  through?: 'system';
}

export type DetectDeps = DnsDeps & {
  fetch: typeof fetch;
  now(): Date;
  /** Where the RDAP bootstrap file is kept between detections; without one, the module's own. */
  rdapCache?: RdapCache;
};

/** The RDAP bootstrap file as last read (TLD → base URL), and the read under way, if one is. */
export interface RdapCache {
  bootstrap?: { fetchedAt: number; services: Map<string, string> };
  pending?: Promise<Map<string, string> | null>;
}

export function createRdapCache(): RdapCache {
  return {};
}

const moduleRdapCache = createRdapCache();

/** The IANA bootstrap file for domain names (RFC 9224). */
export const RDAP_BOOTSTRAP_URL = 'https://data.iana.org/rdap/dns.json';
export const RDAP_BOOTSTRAP_TTL_MS = 24 * 60 * 60 * 1000;
/** For each RDAP request, the bootstrap file included. */
export const RDAP_TIMEOUT_MS = 5_000;

/** Real DNS, the global fetch, the clock and the module's RDAP cache. */
export const defaultDetectDeps: DetectDeps = { ...defaultDnsDeps, fetch: (input, init) => fetch(input, init), now: () => new Date(), rdapCache: moduleRdapCache };

/**
 * Who runs a zone's DNS, by its nameservers. One row per product; the names are product names and
 * are not translated. A pattern is a host the product's own documentation names, or the
 * product's own domain, so a match never names the wrong product; a host not listed gives null.
 */
export const DNS_HOSTS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: 'Vercel', pattern: /^ns\d+\.vercel-dns\.com$/ },
  { name: 'Cloudflare', pattern: /^[a-z0-9-]+\.ns\.cloudflare\.com$/ },
  { name: 'DigitalOcean', pattern: /^ns\d+\.digitalocean\.com$/ },
  { name: 'GoDaddy', pattern: /\.domaincontrol\.com$/ },
  { name: 'Namecheap', pattern: /\.registrar-servers\.com$/ },
  { name: 'Google Cloud DNS', pattern: /^ns-cloud-[a-z0-9-]+\.googledomains\.com$/ },
  { name: 'AWS Route 53', pattern: /\.awsdns-\d+\.(?:com|net|org|co\.uk)$/ },
  { name: 'Rackhost', pattern: /\.rackhost\.hu$/ },
  { name: 'Tárhelypark', pattern: /\.tarhelypark\.hu$/ },
  { name: 'DotRoll', pattern: /\.dotroll\.com$/ },
  { name: 'Websupport', pattern: /\.websupport\.(?:sk|hu)$/ },
];

const NOT_KNOWN: DomainFacts['registrar'] = { name: null, expiresAt: null, source: null };

/** Detects `host` (an ASCII name from normalizeDomain); see the module comment. */
export async function detectDomain(host: string, deps: DetectDeps): Promise<DomainFacts> {
  const system = deps.resolver();
  const found = await findZone(host, system);
  if (!found) throw new DomainError('validation_error', m.srv_publish_domain_not_found({ domain: domainToUnicode(host) }), { reason: 'domain_not_found', host });
  const { zone, kind } = found;

  const nameservers = (await orNothing(system.resolveNs(zone))).map(hostName).sort();
  const [{ web, www, email, through }, registrar] = await Promise.all([
    recordsOf(host, zone, kind, nameservers, system, deps),
    registrarOf(zone, deps),
  ]);

  return {
    host,
    zone,
    kind,
    nameservers,
    dnsHost: dnsHostOf(nameservers),
    registrar,
    web: www ? { ...web, www: { a: www.a, cname: www.cname } } : web,
    email,
    ...(through && { through }),
  };
}

interface Records {
  web: Awaited<ReturnType<typeof webAt>>;
  www: Awaited<ReturnType<typeof webAt>> | undefined;
  email: DomainFacts['email'];
  through?: 'system';
}

/**
 * The web and email records, read at the zone's own nameservers. When they cannot be asked, the two public resolvers
 * are tried, to tell a zone that is out of reach from a network that lets DNS out only through its own resolver (m5):
 * one of them answering means the zone itself could not be asked, and that is thrown; only when all three fail are the
 * records read through the system's resolver. Whatever fails then is thrown, the first failure being the zone's own.
 */
async function recordsOf(host: string, zone: string, kind: 'apex' | 'subdomain', nameservers: string[], system: Resolverish, deps: DetectDeps): Promise<Records> {
  const read = async (resolver: Resolverish): Promise<Records> => {
    const [web, www, email] = await Promise.all([
      webAt(resolver, host),
      kind === 'apex' ? webAt(resolver, `www.${zone}`) : undefined,
      emailAt(resolver, zone, kind === 'apex' ? [`www.${zone}`] : [host]),
    ]);
    return { web, www, email };
  };
  try {
    return await read(deps.resolver(await nameserverAddresses(zone, nameservers, system)));
  } catch (zoneError) {
    const publics = await Promise.allSettled(PUBLIC_RESOLVERS.map((server) => read(deps.resolver([server]))));
    if (publics.some((answer) => answer.status === 'fulfilled')) throw zoneError;
    try {
      return { ...(await read(system)), through: 'system' };
    } catch {
      throw zoneError;
    }
  }
}

function dnsHostOf(nameservers: string[]): DomainFacts['dnsHost'] {
  const names = new Set(nameservers.map((ns) => DNS_HOSTS.find((row) => row.pattern.test(ns))?.name ?? null));
  const name = names.size === 1 ? ([...names][0] ?? null) : null;
  return { name, vercel: name === 'Vercel' };
}

async function webAt(resolver: Resolverish, name: string): Promise<{ a: string[]; aaaa: string[]; cname: string | null }> {
  const [cname] = await orNothing(resolver.resolveCname(name));
  if (cname) return { a: [], aaaa: [], cname: normalizeRecordValue('CNAME', cname) };
  const [a, aaaa] = await Promise.all([orNothing(resolver.resolve4(name)), orNothing(resolver.resolve6(name))]);
  return { a, aaaa: aaaa.map((address) => normalizeRecordValue('AAAA', address)), cname: null };
}

async function emailAt(resolver: Resolverish, zone: string, bound: string[]): Promise<DomainFacts['email']> {
  const [mx, apexTxt, dmarcTxt] = await Promise.all([
    orNothing(resolver.resolveMx(zone)),
    orNothing(resolver.resolveTxt(zone)),
    orNothing(resolver.resolveTxt(`_dmarc.${zone}`)),
  ]);
  const joined = (records: string[][]) => records.map((chunks) => chunks.join(''));
  const hosts = [...mx]
    .sort((x, y) => x.priority - y.priority || x.exchange.localeCompare(y.exchange))
    .map((record) => hostName(record.exchange))
    // A "null MX" (RFC 7505, exchange ".") says the domain takes no email; it names no host.
    .filter((exchange) => exchange !== '');
  const reach = await mailReach(resolver, zone, hosts, [zone, ...bound]);
  const via = Object.fromEntries(bound.flatMap((name) => ((reach.get(name)?.length ?? 0) > 0 ? [[name.slice(0, -(zone.length + 1)), reach.get(name)!]] : [])));
  return {
    mx: hosts,
    spf: joined(apexTxt).find((value) => /^v=spf1(?:\s|$)/i.test(value)) ?? null,
    dmarc: joined(dmarcTxt).find((value) => /^v=DMARC1(?:\s|;|$)/i.test(value)) ?? null,
    mxToApex: reach.get(zone) ?? [],
    ...(Object.keys(via).length > 0 && { mxVia: via }),
  };
}

/**
 * For each of `names` (a binding's hosts and the zone apex, absolute), the MX hosts of `zone` mail reaches through it
 * (I3, Ruling 25): the name itself, or a name of the zone whose CNAME is that name (one step). Moving such a name would
 * move that mail.
 */
async function mailReach(resolver: Resolverish, zone: string, hosts: string[], names: string[]): Promise<Map<string, string[]>> {
  const aliases = new Map<string, string>();
  await Promise.all(hosts.filter((host) => host !== zone && host.endsWith(`.${zone}`)).map(async (host) => {
    const [cname] = await orNothing(resolver.resolveCname(host));
    if (cname !== undefined) aliases.set(host, hostName(cname));
  }));
  return new Map(names.map((name) => [name, [...new Set(hosts.filter((host) => host === name || aliases.get(host) === name))]]));
}

async function registrarOf(zone: string, deps: DetectDeps): Promise<DomainFacts['registrar']> {
  const services = await bootstrapServices(deps);
  const service = services?.get(zone.slice(zone.lastIndexOf('.') + 1));
  if (!service) return NOT_KNOWN;
  const answer = await getJson(deps.fetch, `${service}domain/${zone}`);
  if (!isObject(answer)) return NOT_KNOWN;
  const name = registrarName(answer);
  const expiresAt = expirationOf(answer);
  return name === null && expiresAt === null ? NOT_KNOWN : { name, expiresAt, source: 'rdap' };
}

/**
 * The TLD → RDAP base URL map from the bootstrap file, kept for 24 hours; null when it could not
 * be read, which is not kept. A read under way is shared, so detections at the same time fetch
 * the file once.
 */
async function bootstrapServices(deps: DetectDeps): Promise<Map<string, string> | null> {
  const cache = deps.rdapCache ?? moduleRdapCache;
  const now = deps.now().getTime();
  if (cache.bootstrap && now - cache.bootstrap.fetchedAt < RDAP_BOOTSTRAP_TTL_MS) return cache.bootstrap.services;
  cache.pending ??= readBootstrap(deps.fetch)
    .then((services) => {
      if (services) cache.bootstrap = { fetchedAt: now, services };
      return services;
    })
    .finally(() => {
      delete cache.pending;
    });
  return cache.pending;
}

async function readBootstrap(fetchFn: typeof fetch): Promise<Map<string, string> | null> {
  const file = await getJson(fetchFn, RDAP_BOOTSTRAP_URL);
  if (!isObject(file) || !Array.isArray(file['services'])) return null;
  const services = new Map<string, string>();
  // RFC 9224 §4: each service is [[tld, …], [base URL, …]]. Only an https URL is used.
  for (const entry of file['services'] as unknown[]) {
    if (!Array.isArray(entry)) continue;
    const [tlds, urls] = entry as unknown[];
    const url = Array.isArray(urls) ? urls.find((u): u is string => typeof u === 'string' && u.startsWith('https://')) : undefined;
    if (!url || !Array.isArray(tlds)) continue;
    for (const tld of tlds) if (typeof tld === 'string') services.set(tld.toLowerCase(), url.endsWith('/') ? url : `${url}/`);
  }
  return services;
}

/** The `fn` of the domain's own `registrar` entity (RFC 9083 §5.1); a nested entity (the registrar's abuse desk) is not it. */
function registrarName(answer: Record<string, unknown>): string | null {
  const entities = Array.isArray(answer['entities']) ? (answer['entities'] as unknown[]) : [];
  for (const entity of entities) {
    if (!isObject(entity) || !Array.isArray(entity['roles']) || !entity['roles'].includes('registrar')) continue;
    const vcard = entity['vcardArray'];
    const properties = Array.isArray(vcard) && Array.isArray(vcard[1]) ? (vcard[1] as unknown[]) : [];
    for (const property of properties) {
      if (Array.isArray(property) && property[0] === 'fn' && typeof property[3] === 'string' && property[3].trim() !== '') return property[3].trim();
    }
  }
  return null;
}

/** The date of the `expiration` event (RFC 9083 §4.5), as an ISO time. */
function expirationOf(answer: Record<string, unknown>): string | null {
  const events = Array.isArray(answer['events']) ? (answer['events'] as unknown[]) : [];
  for (const event of events) {
    if (!isObject(event) || event['eventAction'] !== 'expiration' || typeof event['eventDate'] !== 'string') continue;
    const at = Date.parse(event['eventDate']);
    if (Number.isFinite(at)) return new Date(at).toISOString();
  }
  return null;
}

/** GETs JSON with a deadline; null for anything but a 2xx answer with a JSON body. Never throws. */
async function getJson(fetchFn: typeof fetch, url: string): Promise<unknown> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), RDAP_TIMEOUT_MS);
  try {
    const response = await fetchFn(url, { headers: { accept: 'application/rdap+json, application/json' }, signal: timeout.signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    return (await response.json()) as unknown;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function hostName(name: string): string {
  return name.trim().toLowerCase().replace(/\.+$/, '');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

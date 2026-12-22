/**
 * Checking a connected domain: are its DNS records set, and does it answer over HTTPS (decision
 * M2-11, design D17)?
 *
 * `checkDns` asks two kinds of server, because they answer different questions:
 *
 * - the zone's own nameservers (its NS, resolved to addresses, each asked by itself) say whether the
 *   records are **set correctly**: they answer from the zone itself, with no cache. A record one of
 *   them holds is set; until all of them do (a secondary may lag the primary for hours, ghost.hu's
 *   did in S5) it is still spreading;
 * - the public resolvers 1.1.1.1 and 8.8.8.8 say whether the change is **visible on the
 *   internet**: they may still hold an old answer for up to its TTL. They are asked about a record
 *   only once the zone's own servers hold it right, because a resolver asked earlier keeps "no such
 *   name" for up to the zone's SOA minimum (eight hours at 1.1.1.1 under orqestria.com, S5).
 *
 * So a zone that is right while a public resolver still returns the old value is `propagating`,
 * never `wrong` (Review Focus 3); `wrong` means the zone's own servers answer something else (a
 * stale AAAA beside the right A included), and the values they answer are reported. An ownership
 * TXT that is not there is `missing` even when its name holds other domains' values, which must
 * never read as values to overwrite. One of the zone's servers that cannot be asked (a timeout, a
 * refusal) is passed over while another answers, as a resolver given them all would; when none of
 * them answers, or a public resolver that holds the record cannot be asked, the check throws instead
 * of reporting a state that was not seen; only when the public resolvers cannot be reached either
 * are the records asked through the system's own resolver, and the check says so (m5).
 *
 * Known limit: a server of the zone that keeps another value for good (one left over in the NS set
 * after a move) looks like a lagging secondary, so the record stays spreading until the watch ends.
 *
 * `checkHttps` connects with TLS the way a browser does (SNI, default certificate verification,
 * never `rejectUnauthorized: false`), then GETs the health path. While DNS still points elsewhere,
 * a certificate for another name is expected and only `pending`.
 *
 * Every resolver, `tls.connect` and `fetch` is injected, so no test touches the network.
 */
import { Resolver } from 'node:dns/promises';
import type { MxRecord, SoaRecord } from 'node:dns';
import * as tls from 'node:tls';
import { isNoAnswer } from './names.ts';

/**
 * A record Vercel wants. `name` is relative to the zone, `@` for the apex. `values` is what Orqestria sets (Vercel's
 * rank 1); `accepted` are the other value sets Vercel ranks (rank 2 and on), which the check takes as set correctly
 * too, and which are never asked for (m2).
 */
export interface WantedRecord {
  type: 'A' | 'AAAA' | 'CNAME' | 'TXT';
  name: string;
  values: string[];
  accepted?: string[][];
}

export interface DnsCheck {
  state: 'ok' | 'propagating' | 'wrong' | 'missing';
  /**
   * `system`: neither the zone's own servers nor the public resolvers could be reached, so the records were asked
   * through this computer's own resolver (its network's), which may hold an older answer for a while (m5). Its
   * answer stands for both: `authoritative` is what it said, `public` is empty, and nothing is `propagating`.
   */
  through?: 'system';
  records: Array<{
    wanted: WantedRecord;
    /** What the zone's own servers answer, normalized, with the unwanted web records at the name (an old A where a CNAME belongs, a stale AAAA beside the A). */
    authoritative: string[];
    /** What each public resolver answers, in the order of PUBLIC_RESOLVERS; none while the zone does not hold the record right (they are not asked). */
    public: string[][];
    /** Right at the zone's servers and at every public resolver. */
    ok: boolean;
  }>;
}

export type HttpsProblem = 'no_certificate' | 'name_mismatch' | 'expired' | 'not_reachable' | 'bad_status';

export interface HttpsCheck {
  state: 'ok' | 'pending' | 'failed';
  code?: HttpsProblem;
  /** The health path's HTTP status, when the request was answered. */
  status?: number;
}

export interface HttpsOptions {
  /** The DNS check is `ok`: what answers is the new host, so a certificate for another name is a real problem. Default false. */
  dnsOk?: boolean;
  /** For the handshake and for the request, each. Default HTTPS_TIMEOUT_MS. */
  timeoutMs?: number;
}

/** The part of `node:dns/promises`' `Resolver` the domain modules use. */
export interface Resolverish {
  resolveSoa(name: string): Promise<SoaRecord>;
  resolveNs(name: string): Promise<string[]>;
  resolve4(name: string): Promise<string[]>;
  resolve6(name: string): Promise<string[]>;
  resolveCname(name: string): Promise<string[]>;
  resolveTxt(name: string): Promise<string[][]>;
  resolveMx(name: string): Promise<MxRecord[]>;
}

export interface DnsDeps {
  /** A resolver asking `servers` (IP addresses), or the system's resolvers when none are given. */
  resolver(servers?: string[]): Resolverish;
}

export interface TlsDeps {
  connect: typeof tls.connect;
  fetch: typeof fetch;
}

/** The public resolvers that say whether a change is visible on the internet (D17). */
export const PUBLIC_RESOLVERS = ['1.1.1.1', '8.8.8.8'] as const;
/** Per DNS query, and how often it is tried. */
export const DNS_TIMEOUT_MS = 5_000;
export const DNS_TRIES = 2;
export const HTTPS_TIMEOUT_MS = 10_000;

/** Real DNS: a `node:dns/promises` Resolver per call, with the timeout and tries above. */
export const defaultDnsDeps: DnsDeps = {
  resolver(servers) {
    const resolver = new Resolver({ timeout: DNS_TIMEOUT_MS, tries: DNS_TRIES });
    if (servers && servers.length > 0) resolver.setServers(servers);
    return resolver;
  },
};

export const defaultTlsDeps: TlsDeps = { connect: tls.connect, fetch: (input, init) => fetch(input, init) };

/**
 * Checks the wanted records of `zone` at its own servers and at the public resolvers; see the module comment. When
 * none of them can be reached (a network that lets DNS out only through its own resolver), they are asked through
 * the system's resolver instead, and the check says so (`through`, m5); a check that cannot ask that either throws.
 */
export async function checkDns(input: { zone: string; wanted: WantedRecord[] }, deps: DnsDeps): Promise<DnsCheck> {
  // Nothing wanted yet (Vercel has not named the records) is never "done".
  if (input.wanted.length === 0) return { state: 'missing', records: [] };
  const system = deps.resolver();
  // Each of the zone's servers by itself: a secondary may lag the primary for hours (ghost.hu's did, S5), and one
  // resolver given both would take whichever it asked first for the whole zone.
  const own = await zoneServers(input.zone, system).then(
    (servers) => Promise.all(servers.map((server) => askAll(input, deps.resolver([server])))),
    (error: unknown) => [error],
  );
  const servers = own.filter(isAnswer);
  if (servers.length === 0) {
    // The zone's own servers or the way to them? Only a network where the public resolvers are out of reach too is asked through its own (m5).
    if ((await Promise.all(PUBLIC_RESOLVERS.map((server) => reaches(deps.resolver([server]), input.zone)))).some(Boolean)) throw own[0];
    const local = await askAll(input, system);
    if (!isAnswer(local)) throw own[0];
    return { ...judged(input.wanted, [local], input.wanted.map(() => [])), through: 'system' };
  }
  // A public resolver is asked only about a record every one of the zone's servers holds right: asked before, it would
  // keep "no such name" (or the old value) for up to the zone's SOA minimum, eight hours at 1.1.1.1 under orqestria.com (S5).
  const settled = input.wanted.filter((wanted, index) => servers.every((answer) => matches(wanted, answer[index] ?? [])));
  const publics = settled.length === 0 ? [] : await Promise.all(PUBLIC_RESOLVERS.map((server) => askAll({ zone: input.zone, wanted: settled }, deps.resolver([server]), input.wanted)));
  const failed = publics.find((answer) => !isAnswer(answer));
  if (failed !== undefined) throw failed;
  const answered = publics as string[][][];
  return judged(input.wanted, servers, input.wanted.map((wanted) => {
    const at = settled.indexOf(wanted);
    return at === -1 ? null : answered.map((answer) => answer[at] ?? []);
  }));
}

/** Whether `resolver` answers at all: about the zone itself, which exists, so nothing new is cached anywhere. */
async function reaches(resolver: Resolverish, zone: string): Promise<boolean> {
  try {
    await resolver.resolveSoa(zone);
    return true;
  } catch (error) {
    return isNoAnswer(error);
  }
}

/**
 * What one resolver answers for every wanted record (recordsAt), or what kept it from answering. `all` is every record
 * wanted, of which `input.wanted` may be a part: an AAAA wanted at a name is never asked beside its A, even when only the
 * A is asked about here.
 */
async function askAll(input: { zone: string; wanted: WantedRecord[] }, resolver: Resolverish, all: WantedRecord[] = input.wanted): Promise<string[][] | unknown> {
  const ipv6Wanted = new Set(all.filter((w) => w.type === 'AAAA').map((w) => absoluteName(w.name, input.zone)));
  try {
    return await Promise.all(input.wanted.map((wanted) => {
      const name = absoluteName(wanted.name, input.zone);
      return recordsAt(resolver, wanted.type, name, wanted.type === 'A' && !ipv6Wanted.has(name));
    }));
  } catch (error) {
    return error;
  }
}

function isAnswer(value: unknown): value is string[][] {
  return Array.isArray(value);
}

/**
 * The check of the wanted records from what each of the zone's own servers (`servers`, per server then per record) and
 * each public resolver (`publics`, per record; null when they were not asked) answered. A record is set correctly
 * when one of the zone's servers holds it (the others catch up), and ok only once all of them and the public resolvers do.
 */
function judged(wanted: WantedRecord[], servers: string[][][], publics: Array<string[][] | null>): DnsCheck {
  const seen = wanted.map((record, index) => {
    const answers = servers.map((answer) => answer[index] ?? []);
    const right = answers.filter((answer) => matches(record, answer));
    const own = right[0] ?? answers.find((answer) => answer.length > 0) ?? [];
    const public_ = publics[index] ?? null;
    const setRight = right.length > 0;
    const ok = setRight && right.length === answers.length && public_ !== null && public_.every((answer) => matches(record, answer));
    return { wanted: record, authoritative: own, public: public_ ?? [], setRight, ok };
  });

  let state: DnsCheck['state'];
  if (seen.every((record) => record.ok)) state = 'ok';
  else if (seen.every((record) => record.setRight)) state = 'propagating';
  // A TXT name holds many values, so other values there do not make the wanted one wrong, only absent. Wanted values
  // with one still to add (one of a pair) are not wrong either, only not complete (m7).
  else if (seen.some((record) => !record.setRight && recordState(record).state === 'wrong')) state = 'wrong';
  else state = 'missing';

  return { state, records: seen.map(({ wanted: record, authoritative: own, public: public_, ok }) => ({ wanted: record, authoritative: own, public: public_, ok })) };
}

/** Connects to `host` with TLS, then GETs `path` there; see the module comment. */
export async function checkHttps(host: string, path: string, deps: TlsDeps, options: HttpsOptions = {}): Promise<HttpsCheck> {
  const timeoutMs = options.timeoutMs ?? HTTPS_TIMEOUT_MS;
  const problem = await handshake(host, deps.connect, timeoutMs);
  if (problem) return judge(problem, options.dnsOk === true);

  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  try {
    const url = `https://${host}${path.startsWith('/') ? path : `/${path}`}`;
    // `manual`: this host's own answer is judged, so www's redirect to the apex counts as an answer.
    const response = await deps.fetch(url, { method: 'GET', redirect: 'manual', signal: timeout.signal });
    await response.body?.cancel().catch(() => {});
    if (response.status >= 200 && response.status < 400) return { state: 'ok', status: response.status };
    return { state: 'failed', code: 'bad_status', status: response.status };
  } catch {
    // The handshake just worked, so a failed request is the connection, not the certificate.
    return judge('not_reachable', options.dnsOk === true);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The same value written two ways compares equal: a CNAME in any case and with or without its
 * trailing dot, an IPv6 address in any notation. TXT values are compared exactly.
 */
export function normalizeRecordValue(type: string, value: string): string {
  switch (type.toUpperCase()) {
    case 'CNAME':
    case 'ALIAS':
    case 'ANAME':
      return value.trim().toLowerCase().replace(/\.+$/, '');
    case 'AAAA':
      return canonicalIpv6(value.trim());
    case 'TXT':
      return value;
    default:
      return value.trim().toLowerCase();
  }
}

/** The addresses of the zone's own nameservers, asked through the system's resolvers. */
async function zoneServers(zone: string, system: Resolverish): Promise<string[]> {
  return nameserverAddresses(zone, await orNothing(system.resolveNs(zone)), system);
}

/**
 * The IPv4 addresses of a zone's nameservers `hosts`, to make a resolver that asks the zone
 * itself. Throws when there is none: the zone cannot be asked, and no answer may be made up.
 */
export async function nameserverAddresses(zone: string, hosts: string[], system: Resolverish): Promise<string[]> {
  const addresses = (await Promise.all(hosts.map((host) => orNothing(system.resolve4(host))))).flat();
  if (addresses.length === 0) throw new Error(`No address for the nameservers of ${zone}`); // i18n-ignore: a check that could not run
  return [...new Set(addresses)];
}

/**
 * The values of `type` at `name`, normalized, together with the web records there that would
 * send visitors elsewhere:
 *
 * - with no record of the wanted kind, the other kind: an old A or AAAA where a CNAME belongs, a
 *   CNAME where an A belongs, so each shows as what it is;
 * - beside a wanted A, the AAAA records when `withAaaa` (no AAAA is wanted there): a stale AAAA
 *   would still take IPv6 visitors to the old host.
 */
async function recordsAt(resolver: Resolverish, type: WantedRecord['type'], name: string, withAaaa: boolean): Promise<string[]> {
  const values = await valuesOf(resolver, type, name);
  if (type === 'TXT') return values;
  const others: Array<WantedRecord['type']> = [];
  if (values.length === 0) others.push(...(type === 'CNAME' ? (['A', 'AAAA'] as const) : (['CNAME'] as const)));
  if (withAaaa) others.push('AAAA');
  const found = await Promise.all(others.map((other) => valuesOf(resolver, other, name)));
  return [...values, ...found.flat()];
}

async function valuesOf(resolver: Resolverish, type: WantedRecord['type'], name: string): Promise<string[]> {
  let values: string[];
  switch (type) {
    case 'A':
      values = await orNothing(resolver.resolve4(name));
      break;
    case 'AAAA':
      values = await orNothing(resolver.resolve6(name));
      break;
    case 'CNAME':
      values = await orNothing(resolver.resolveCname(name));
      break;
    case 'TXT':
      // A TXT record comes in chunks of at most 255 characters; its value is them joined.
      values = (await orNothing(resolver.resolveTxt(name))).map((chunks) => chunks.join(''));
      break;
  }
  return values.map((value) => normalizeRecordValue(type, value));
}

/** One record as a check judged it: right everywhere, right at the zone's own servers, another value there, or nothing there. */
export type RecordState = 'ok' | 'propagating' | 'wrong' | 'missing';

/**
 * What the check says of one record, as the page shows it (the page never judges a record itself):
 * - `ok` when it is right at the zone's own servers and at every public resolver;
 * - `propagating` when it is right at the zone's own servers;
 * - `wrong` for an A, AAAA or CNAME whose name holds values that are not wanted (an old A beside the new one),
 *   with `unwanted` those values;
 * - `missing` otherwise, with `missing` the wanted values not there yet when some are (one of a pair, m7), so the
 *   page names what to add and never a wanted value as "another value". A TXT is never wrong: other values at its
 *   name are other domains' ownership values.
 *
 * Right is any value set Vercel ranks (m2); `unwanted` and `missing` are said against rank 1, which the guide asks.
 */
export function recordState(record: { wanted: WantedRecord; authoritative: string[]; ok: boolean }): { state: RecordState; unwanted: string[]; missing: string[] } {
  const { wanted, authoritative } = record;
  if (record.ok) return { state: 'ok', unwanted: [], missing: [] };
  if (matches(wanted, authoritative)) return { state: 'propagating', unwanted: [], missing: [] };
  if (wanted.type === 'TXT' || authoritative.length === 0) return { state: 'missing', unwanted: [], missing: [] };
  const want = normalizedSet(wanted.type, wanted.values);
  const unwanted = authoritative.filter((value) => !want.has(value));
  const missing = [...want].filter((value) => !authoritative.includes(value));
  return unwanted.length > 0 ? { state: 'wrong', unwanted, missing } : { state: 'missing', unwanted: [], missing };
}

/**
 * A, AAAA and CNAME are right when the name holds exactly one value set Vercel ranks (rank 1, or another it lists:
 * m2): one extra old address would still send some visitors elsewhere. TXT is right when the wanted values are
 * among the name's values: `_vercel` may hold the ownership values of other domains too.
 */
export function matches(wanted: WantedRecord, seen: string[]): boolean {
  const have = new Set(seen);
  const want = normalizedSet(wanted.type, wanted.values);
  if (want.size === 0) return false;
  if (wanted.type === 'TXT') return [...want].every((value) => have.has(value));
  return [wanted.values, ...(wanted.accepted ?? [])].some((values) => {
    const set = normalizedSet(wanted.type, values);
    return set.size > 0 && set.size === have.size && [...set].every((value) => have.has(value));
  });
}

function normalizedSet(type: string, values: readonly string[]): Set<string> {
  return new Set(values.map((value) => normalizeRecordValue(type, value)));
}

function absoluteName(name: string, zone: string): string {
  return name === '@' ? zone : `${name.toLowerCase()}.${zone}`;
}

/** A DNS answer, or an empty list for "nothing here" (ENODATA, ENOTFOUND); any other error is thrown. */
export async function orNothing<T>(answer: Promise<T[]>): Promise<T[]> {
  try {
    return await answer;
  } catch (error) {
    if (isNoAnswer(error)) return [];
    throw error;
  }
}

function canonicalIpv6(address: string): string {
  try {
    return new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return address.toLowerCase();
  }
}

/** Opens a TLS connection and closes it again: null when the handshake verified, else what went wrong. */
function handshake(host: string, connect: typeof tls.connect, timeoutMs: number): Promise<HttpsProblem | null> {
  return new Promise((resolve) => {
    let done = false;
    let socket: tls.TLSSocket | undefined;
    const finish = (problem: HttpsProblem | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve(problem);
    };
    const timer = setTimeout(() => finish('not_reachable'), timeoutMs);
    try {
      socket = connect({ host, port: 443, servername: host, ALPNProtocols: ['http/1.1'] });
    } catch (error) {
      finish(tlsProblem(error));
      return;
    }
    socket.once('secureConnect', () => finish(null));
    // `on`, not `once`: an error after the first must not go unhandled.
    socket.on('error', (error) => finish(tlsProblem(error)));
  });
}

/** Certificate checks that fail because no certificate the client trusts is served for the name yet. */
const UNTRUSTED_CERTIFICATE = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_NOT_YET_VALID',
  'CERT_UNTRUSTED',
]);

function tlsProblem(error: unknown): HttpsProblem {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return 'name_mismatch';
  if (code === 'CERT_HAS_EXPIRED') return 'expired';
  // A host with no certificate for the name refuses the handshake with an alert, or drops it.
  if (typeof code === 'string' && (code.startsWith('ERR_SSL_') || code === 'ECONNRESET' || UNTRUSTED_CERTIFICATE.has(code))) return 'no_certificate';
  return 'not_reachable';
}

/**
 * A missing certificate and an unreachable host are what the minutes after a DNS change look
 * like, so they stay `pending`; a certificate for another name is `pending` only while DNS is not
 * `ok` yet (the old host may still answer). An expired certificate is a real failure.
 */
function judge(problem: HttpsProblem, dnsOk: boolean): HttpsCheck {
  if (problem === 'name_mismatch' && dnsOk) return { state: 'failed', code: problem };
  if (problem === 'expired' || problem === 'bad_status') return { state: 'failed', code: problem };
  return { state: 'pending', code: problem };
}

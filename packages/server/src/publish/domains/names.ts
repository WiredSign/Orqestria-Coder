/**
 * Domain names the way a person types them (Review Focus 2), and the DNS zone a name lives in
 * (decision M2-6).
 *
 * `normalizeDomain` takes whatever was typed, an address with a scheme, a path and upper case
 * included, and gives the host name in the two forms Orqestria keeps: `ascii` (punycode, lower
 * case, no trailing dot) to store and compare, `unicode` (`domainToUnicode`) to show. A leading
 * `www.` becomes the flag `www`, so `www.pelda.hu` and `pelda.hu` are the same domain; the
 * service decides from the zone what the flag means. Anything that cannot be a domain the person
 * owns is refused with its own code, never "fixed" into something else.
 *
 * `findZone` finds the zone from DNS itself: the nearest name, from the full name upwards, that
 * answers an SOA query and holds no CNAME. That handles `example.co.uk` with no public-suffix list.
 */
import { isIP } from 'node:net';
import { domainToASCII, domainToUnicode } from 'node:url';

export type NameRefusal = 'empty' | 'invalid' | 'ip_address' | 'local_name' | 'provider_address' | 'too_long';

export type NormalizedDomain =
  | { ok: true; ascii: string; unicode: string; www: boolean }
  | { ok: false; code: NameRefusal };

/** What `findZone` asks: `node:dns/promises`' `Resolver` has both. */
export interface SoaResolver {
  resolveSoa(name: string): Promise<unknown>;
  resolveCname(name: string): Promise<string[]>;
}

export interface ZoneOf {
  zone: string;
  /** `apex` when the name is the zone itself (`pelda.hu`), else `subdomain` (`shop.pelda.hu`). */
  kind: 'apex' | 'subdomain';
}

/** The DNS limits, counted on the ASCII form (RFC 1035 §2.3.4). */
const MAX_NAME = 253;
const MAX_LABEL = 63;
/** Letters, digits and inner hyphens: a host name label (punycode `xn--` labels included). */
const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * Names that never reach the public internet: special-use names (RFC 6761, RFC 6762 `local`,
 * RFC 8375 `home.arpa`) and ICANN's private-use `internal`.
 */
const LOCAL_SUFFIXES = ['localhost', 'local', 'home.arpa', 'internal', 'test', 'invalid', 'example'];

/** Addresses a host gives the apps it runs: they belong to the host, not to the person. */
const PROVIDER_ADDRESSES = ['vercel.app', 'now.sh'];

/** Reads a typed domain or address; see the module comment. */
export function normalizeDomain(input: string): NormalizedDomain {
  let host = hostPart(input);
  if (host === '') return refuse('empty');
  if (isIP(host) !== 0) return refuse('ip_address');

  const bracketed = /^\[([^\]]*)\](?::\d*)?$/.exec(host);
  if (bracketed) return refuse(isIP(bracketed[1] ?? '') === 6 ? 'ip_address' : 'invalid');

  host = host.replace(/:\d*$/, '');
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (host === '') return refuse('empty');
  if (isIP(host) !== 0) return refuse('ip_address');

  // Lower case and IDNA (UTS #46) to punycode; an empty answer means it is not a host name at all.
  const ascii = domainToASCII(host);
  if (ascii === '') return refuse('invalid');
  if (isIP(ascii) !== 0) return refuse('ip_address');

  const labels = ascii.split('.');
  if (ascii.length > MAX_NAME || labels.some((label) => label.length > MAX_LABEL)) return refuse('too_long');
  if (!labels.every((label) => LABEL.test(label))) return refuse('invalid');
  if (LOCAL_SUFFIXES.some((suffix) => isAtOrUnder(ascii, suffix))) return refuse('local_name');
  if (labels.length < 2) return refuse('invalid');
  if (PROVIDER_ADDRESSES.some((suffix) => isAtOrUnder(ascii, suffix))) return refuse('provider_address');

  // `www.hu` is a name of its own; only a `www.` in front of a name with a dot in it is dropped.
  const www = labels[0] === 'www' && labels.length > 2;
  const name = www ? labels.slice(1).join('.') : ascii;
  return { ok: true, ascii: name, unicode: domainToUnicode(name), www };
}

/**
 * The zone of `host` (an ASCII name from `normalizeDomain`): the first name, from `host` upwards,
 * that answers SOA. A top-level domain is never asked, so a name that is not registered gives
 * null rather than the zone of `hu`.
 *
 * A name that holds a CNAME is never a zone apex (a CNAME cannot sit beside an SOA, RFC 1034
 * §3.6.2), so CNAME is asked first and such a name is passed. That matters because SOA at a
 * CNAME name follows the CNAME: it gives the target's SOA when the target is a zone apex
 * (`www.pelda.hu CNAME pelda.hu`), and EBADRESP otherwise (`shop.pelda.hu CNAME
 * shops.myshopify.com`), both seen on real DNS.
 *
 * "Go up" are no answer (ENODATA), no such name (ENOTFOUND) and, from SOA, EBADRESP. Any other
 * error, a timeout first of all, is thrown, because walking past it could name the wrong zone.
 */
export async function findZone(host: string, resolver: SoaResolver): Promise<ZoneOf | null> {
  const labels = host.split('.');
  for (let start = 0; start < labels.length - 1; start++) {
    const name = labels.slice(start).join('.');
    if (await holdsCname(resolver, name)) continue;
    try {
      await resolver.resolveSoa(name);
      return { zone: name, kind: start === 0 ? 'apex' : 'subdomain' };
    } catch (error) {
      if (!isNoAnswer(error) && codeOf(error) !== 'EBADRESP') throw error;
    }
  }
  return null;
}

/** True for the DNS errors that mean "nothing here" (ENODATA, ENOTFOUND), not "could not ask". */
export function isNoAnswer(error: unknown): boolean {
  const code = codeOf(error);
  return code === 'ENODATA' || code === 'ENOTFOUND';
}

async function holdsCname(resolver: SoaResolver, name: string): Promise<boolean> {
  try {
    return (await resolver.resolveCname(name)).length > 0;
  } catch (error) {
    if (isNoAnswer(error)) return false;
    throw error;
  }
}

function codeOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
}

/** What the person typed, without scheme, path, query and fragment: a host, perhaps with a port. */
function hostPart(input: string): string {
  const rest = input.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^\/\//, '');
  return rest.split(/[/?#]/, 1)[0] ?? '';
}

function isAtOrUnder(name: string, suffix: string): boolean {
  return name === suffix || name.endsWith(`.${suffix}`);
}

function refuse(code: NameRefusal): NormalizedDomain {
  return { ok: false, code };
}

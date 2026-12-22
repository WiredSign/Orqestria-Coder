/**
 * The record planner (decision M2-8, Review Focus 1, acceptance 9): from the records Vercel wants
 * and the records the zone has, the DNS changes a connect needs, one visible line each.
 *
 * - Only web records are planned: A, AAAA and CNAME at exactly the bound names (an apex and its
 *   www, or a subdomain alone; decision M2-5), and TXT at Vercel's ownership name `_vercel`. A
 *   wanted record anywhere else is refused, not dropped.
 * - At a bound name the web records are the site's: when they are not exactly the wanted ones,
 *   the first wanted value there is a `replace` line naming every web record it replaces
 *   (`current`): an old A at the apex, an extra A, an old AAAA or ALIAS. A record the DNS host made
 *   itself (Vercel DNS's ALIAS at the apex and at `*`) is not one of them: the person's record at
 *   the name answers instead of it (S5). The other wanted values
 *   at that name are `add` lines with the same TTL, so no record is listed for removal twice. A
 *   record of another type at that name (the apex MX, the SPF TXT) is no conflict and is never
 *   touched; a CNAME, which would hide it, is refused there.
 * - A TXT is only ever added beside the values already at its name, never replaced: `_vercel`
 *   holds the ownership values of other domains too.
 * - There is no delete: nothing is removed that a `replace` line does not name.
 *
 * `assertWebOnly` is the last guard, run on every plan: it throws for anything that touches
 * email (an MX, an SPF, DKIM or DMARC value, a name under `_domainkey` or `_dmarc`) and for a
 * CNAME at the apex, which would hide the apex's MX and TXT records. The planner refuses a CNAME
 * the same way at any bound name where the listed zone holds records other than web records.
 *
 * Mail that is delivered to the apex itself (I3, acceptance 9: a cPanel-style `pelda.hu MX 0 pelda.hu`, or an MX
 * host that is a CNAME of the apex) follows the apex's A record: replacing it would send the domain's mail to
 * Vercel. Such a plan is refused (`mail_on_apex`), the email records untouched as always; with www as the address
 * the apex is kept as it is (`apexKept`) and only www is planned. Any other name the binding sets is guarded the same
 * way (Ruling 25): www, or the subdomain, that is an MX host or the target of an MX host's CNAME keeps its records, and
 * a plan that would change them is refused.
 */
import { domainToUnicode } from 'node:url';
import { m } from '@orqestria/i18n';
import { DomainError } from '../../errors.ts';
import { matches, normalizeRecordValue, type WantedRecord } from './checks.ts';
import type { DomainFacts } from './detect.ts';

/** A record as the DNS host lists it; `name` is relative to the zone, `@` for the apex. */
export interface ZoneRecord {
  id?: string;
  type: string;
  name: string;
  value: string;
  ttl?: number;
  /** Made by the DNS host itself, not by the person: Vercel DNS puts CAA records and an ALIAS at the apex and at `*` into every zone (S5). */
  system?: boolean;
}

/**
 * An ALIAS the DNS host made itself: a record of the person's at its name answers instead (measured, S5), so it is
 * neither the site's record nor one to replace. Only the ALIAS was measured; any other record the host made counts.
 */
export function hostAlias(record: { type: string; system?: boolean }): boolean {
  return record.system === true && record.type.toUpperCase() === 'ALIAS';
}

export interface DnsChange {
  action: 'add' | 'replace' | 'keep';
  type: WantedRecord['type'];
  name: string;
  value: string;
  ttl: number;
  /** The values this line is about: those a `replace` replaces (listed on one line per name only), or the one a `keep` keeps. */
  current: string[];
}

export interface PlanInput {
  facts: DomainFacts;
  wanted: WantedRecord[];
  /** The full zone when the DNS host lists it (Vercel DNS), else null: then the detected records are used. */
  existing: ZoneRecord[] | null;
}

/** The TTL of a new record, in seconds. */
export const DEFAULT_TTL = 3600;
/** Vercel's ownership TXT name. */
export const OWNERSHIP_NAME = '_vercel';

/** Record types that answer a browser at a name: the ones a bound name's site owns. */
const WEB_TYPES = new Set(['A', 'AAAA', 'CNAME', 'ALIAS', 'ANAME']);
const WRITABLE_TYPES = new Set(['A', 'AAAA', 'CNAME', 'TXT']);
/** TXT values email relies on: SPF, DKIM, DMARC. A leading quote is how some hosts list a TXT value. */
const EMAIL_TXT = /^"?v=(?:spf1|dkim1|dmarc1)(?:[\s;"]|$)/i;

interface Seen {
  type: string;
  value: string;
  ttl?: number;
  system?: boolean;
}

/** Plans the changes; see the module comment. Pure, and checked by assertWebOnly before it returns. */
export function planRecords(input: PlanInput): DnsChange[] {
  const bound = boundNames(input.facts);
  const changes: DnsChange[] = [];
  /** Names whose current web records a `replace` line already lists. */
  const replacing = new Set<string>();

  for (const wanted of input.wanted) {
    const name = relativeName(wanted.name);
    if (wanted.type === 'TXT') {
      if (name.split('.')[0] !== OWNERSHIP_NAME) throw protectedRecord(wanted.type, wanted.name);
      const present = recordsAt(input, name).filter((record) => record.type === 'TXT');
      for (const value of wanted.values) {
        const same = present.find((record) => record.value === value);
        changes.push(same
          ? { action: 'keep', type: 'TXT', name, value, ttl: same.ttl ?? DEFAULT_TTL, current: [same.value] }
          : { action: 'add', type: 'TXT', name, value, ttl: DEFAULT_TTL, current: [] });
      }
      continue;
    }

    if (!bound.includes(name)) throw protectedRecord(wanted.type, wanted.name);
    const atName = recordsAt(input, name);
    // A CNAME cannot sit beside other data (RFC 1034 §3.6.2): it would hide a TXT or MX there.
    if (wanted.type === 'CNAME' && atName.some((record) => !WEB_TYPES.has(record.type))) throw protectedRecord(wanted.type, wanted.name);
    const current = atName.filter((record) => WEB_TYPES.has(record.type) && !hostAlias(record));
    // Every web record wanted at this name, whatever its type, against every web record there.
    const want = new Set(input.wanted.filter((w) => w.type !== 'TXT' && relativeName(w.name) === name).flatMap((w) => w.values.map((value) => key(w.type, value))));
    const have = new Set(current.map((record) => key(record.type, record.value)));
    const exact = want.size === have.size && [...want].every((k) => have.has(k));

    for (const value of wanted.values) {
      if (current.length === 0) {
        changes.push({ action: 'add', type: wanted.type, name, value, ttl: DEFAULT_TTL, current: [] });
      } else if (exact) {
        const same = current.find((record) => key(record.type, record.value) === key(wanted.type, value));
        changes.push({ action: 'keep', type: wanted.type, name, value, ttl: same?.ttl ?? DEFAULT_TTL, current: same ? [same.value] : [] });
      } else {
        const ttl = current.find((record) => record.ttl !== undefined)?.ttl ?? DEFAULT_TTL;
        if (replacing.has(name)) {
          changes.push({ action: 'add', type: wanted.type, name, value, ttl, current: [] });
        } else {
          replacing.add(name);
          changes.push({ action: 'replace', type: wanted.type, name, value, ttl, current: current.map((record) => record.value) });
        }
      }
    }
  }

  const carriers = mailThrough(input.facts, input.existing);
  for (const move of movedNames(changes)) {
    const hosts = carriers.get(move.name);
    if (hosts) throw mailOnApex(input.facts.zone, move, hosts);
  }
  assertWebOnly(changes);
  return changes;
}

/**
 * The mail hosts of the zone that mail reaches through its apex (I3): from detection (`email.mxToApex`; in facts read
 * before it existed, an MX that is the apex itself), and from the listed zone when there is one (an MX at the apex
 * to the apex, or to a name whose CNAME is the apex). Empty when the domain's mail goes elsewhere.
 */
export function mailViaApex(facts: DomainFacts, existing: readonly ZoneRecord[] | null): string[] {
  return mailThrough(facts, existing).get('@') ?? [];
}

/**
 * The names a binding sets (relative: `@`, `www`, or the subdomain) that the domain's mail is delivered through, each with
 * the MX hosts that reach it: the name itself in the MX, or an MX host whose CNAME is the name (I3, Ruling 25). Moving the
 * address of such a name would move that mail. From detection, and from the listed zone when there is one.
 */
export function mailThrough(facts: DomainFacts, existing: readonly ZoneRecord[] | null): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const add = (name: string, hosts: readonly string[]): void => {
    if (hosts.length > 0) found.set(name, [...new Set([...(found.get(name) ?? []), ...hosts])]);
  };
  const names = boundNames(facts);
  const { mx, mxToApex, mxVia } = facts.email;
  for (const name of names) {
    // Facts read before the fields existed: an MX that is the name itself still counts.
    add(name, name === '@' ? (mxToApex ?? mx.filter((host) => host === facts.zone)) : (mxVia?.[name] ?? mx.filter((host) => host === qualified(name, facts.zone))));
  }
  if (existing) for (const [name, hosts] of mailThroughIn(facts.zone, existing, names)) add(name, hosts);
  return found;
}

/** The same from a listed zone alone, for `names` (relative): an MX at the apex to the name, or to a name of the zone whose CNAME is it. */
export function mailThroughIn(zone: string, records: readonly ZoneRecord[], names: readonly string[]): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const record of records) {
    if (record.type.toUpperCase() !== 'MX' || relativeName(record.name) !== '@') continue;
    // A listed MX value is its host, perhaps after its priority.
    const target = absolute(record.value.trim().split(/\s+/).at(-1) ?? '', zone);
    const reaches = new Set([target]);
    if (target.endsWith(`.${zone}`)) {
      const label = target.slice(0, -(zone.length + 1));
      const alias = records.find((other) => other.type.toUpperCase() === 'CNAME' && relativeName(other.name) === label);
      if (alias) reaches.add(absolute(alias.value, zone));
    }
    for (const name of names) if (reaches.has(qualified(name, zone))) found.set(name, [...new Set([...(found.get(name) ?? []), target])]);
  }
  return found;
}

/** A web record `changes` add or replace at a name (relative): what moves that name's address. Its first such change, per name. */
export function movedNames(changes: readonly DnsChange[]): Array<{ name: string; type: string }> {
  const moved = new Map<string, string>();
  for (const change of changes) {
    if (change.action === 'keep' || !(change.type === 'A' || change.type === 'AAAA' || change.type === 'CNAME')) continue;
    const name = relativeName(change.name);
    if (!moved.has(name)) moved.set(name, change.type);
  }
  return [...moved].map(([name, type]) => ({ name, type }));
}

/** Whether the binding leaves its apex as it is (I3): mail reaches the apex, and www is the address. Only www is set then. */
export function apexKept(facts: DomainFacts | null, wwwMode: string): boolean {
  return facts !== null && facts.kind === 'apex' && wwwMode === 'to_www' && mailViaApex(facts, null).length > 0;
}

/**
 * Whether the apex already answers with the records Vercel wants (any value set it ranks, nothing else beside them),
 * as detection saw it: then mail delivered to the apex already goes to Vercel. False while Vercel has named none.
 */
export function apexAtWanted(facts: DomainFacts, wanted: readonly WantedRecord[]): boolean {
  const apex = wanted.filter((record) => record.type !== 'TXT' && relativeName(record.name) === '@');
  if (apex.length === 0) return false;
  const seen: Record<string, string[]> = { A: facts.web.a, AAAA: facts.web.aaaa, CNAME: facts.web.cname ? [facts.web.cname] : [] };
  return apex.every((record) => matches(record, seen[record.type] ?? [])) && Object.entries(seen).every(([type, values]) => values.length === 0 || apex.some((record) => record.type === type));
}

/** The wanted records without the apex's A and AAAA: what a binding that keeps its apex sets and checks. */
export function withoutApex(wanted: readonly WantedRecord[]): WantedRecord[] {
  return wanted.filter((record) => !(relativeName(record.name) === '@' && (record.type === 'A' || record.type === 'AAAA')));
}

/** Throws a DomainError for a change that touches email, or that no plan of web records can hold; see the module comment. */
export function assertWebOnly(changes: DnsChange[]): void {
  for (const change of changes) {
    const type = String(change.type).toUpperCase();
    const labels = relativeName(change.name).split('.');
    const refused =
      !WRITABLE_TYPES.has(type) ||
      labels.includes('_domainkey') ||
      labels.includes('_dmarc') ||
      (type === 'TXT' && (EMAIL_TXT.test(change.value.trim()) || change.action === 'replace')) ||
      (type === 'CNAME' && labels[0] === '@');
    if (refused) throw protectedRecord(type, change.name);
  }
}

/** A name relative to the zone (`@`, `www`, `shop`) as a host, absolute and lower case. */
function qualified(name: string, zone: string): string {
  return name === '@' ? zone : `${name}.${zone}`;
}

/** The names a connect binds, relative to the zone: an apex with its www, or a subdomain alone (M2-5). */
function boundNames(facts: DomainFacts): string[] {
  if (facts.kind === 'apex') return ['@', 'www'];
  return [facts.host.slice(0, -(facts.zone.length + 1))];
}

/** The records at `name`: from the listed zone, or, when it cannot be listed, from detection. */
function recordsAt(input: PlanInput, name: string): Seen[] {
  if (input.existing) {
    return input.existing
      .filter((record) => relativeName(record.name) === name)
      .map((record) => ({ type: record.type.toUpperCase(), value: record.value, ...(record.ttl !== undefined ? { ttl: record.ttl } : {}), ...(record.system ? { system: true } : {}) }));
  }
  const { facts } = input;
  let web: { a: string[]; aaaa?: string[]; cname: string | null } | undefined;
  if (name === boundNames(facts)[0]) web = facts.web;
  else if (name === 'www' && facts.kind === 'apex') web = facts.web.www;
  if (!web) return [];
  return [
    ...web.a.map((value) => ({ type: 'A', value })),
    ...(web.aaaa ?? []).map((value) => ({ type: 'AAAA', value })),
    ...(web.cname ? [{ type: 'CNAME', value: web.cname }] : []),
  ];
}

function key(type: string, value: string): string {
  return `${type.toUpperCase()} ${normalizeRecordValue(type, value)}`;
}

function relativeName(name: string): string {
  return name.trim().toLowerCase() || '@';
}

/**
 * A host name as a listed record names it, absolute and lower case, without the trailing dot. DNS hosts list a
 * target with or without its dot (`aspmx.l.google.com`): only `@` and a single label (`mail`) are taken in `zone`.
 */
function absolute(name: string, zone: string): string {
  const host = name.trim().toLowerCase().replace(/\.+$/, '');
  if (host === '@' || host === '') return zone;
  return host.includes('.') ? host : `${host}.${zone}`;
}

/**
 * The refusal to move a name while mail goes through it. Unless it is the apex itself, the refusal names the host and
 * the type of record that would have moved (`name`, `host`, `type`). When the name itself is no MX target and the mail
 * reaches it only through aliases (a CNAME of it), the host is asked to give that alias an address of its own; `alias`
 * names it.
 */
function mailOnApex(zone: string, move: { name: string; type: string }, hosts: readonly string[]): DomainError {
  const domain = domainToUnicode(zone);
  const target = qualified(move.name, zone);
  const alias = hosts.includes(target) ? undefined : hosts[0];
  const apex = move.name === '@';
  const message = alias !== undefined
    ? m.srv_publish_dns_mail_on_alias({ domain, host: domainToUnicode(alias), target: domainToUnicode(target) })
    : apex ? m.srv_publish_dns_mail_on_apex({ domain }) : m.srv_publish_dns_mail_on_host({ domain, host: domainToUnicode(target) });
  return new DomainError('validation_error', message, {
    reason: 'mail_on_apex', domain: zone, ...(!apex && { name: move.name, host: target, type: move.type }), ...(alias !== undefined && { alias }),
  });
}

function protectedRecord(type: string, name: string): DomainError {
  return new DomainError('validation_error', m.srv_publish_dns_protected_record({ type, name }), { reason: 'protected_record', type, name });
}

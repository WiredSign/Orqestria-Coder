/**
 * What the Vercel adapter reads and decides about a domain (M2), as pure functions over the shapes the CLI
 * prints. vercel.ts makes the calls; nothing here runs anything.
 *
 * The shapes (spikes §9; where S1 recorded nothing, the hand-written fixtures say so in manifest.json):
 *
 * - `domains verify <host> --project <name> --json`: `recommended.ipv4[]` and `recommended.cname[]` by `rank`,
 *   `recommended.records[]`, and `project.verification[]`, where Vercel puts the TXT that proves a domain
 *   another account has is the person's.
 * - `vercel api /v9/projects/<id>/domains`: `{ domains: [{ name, redirect, redirectStatusCode, verified, verification }], pagination }`.
 * - `dns ls <zone> --json` (the CLI source, 65.0.0, has `--json` there): `{ records: [{ domainName, records: [{ id, name,
 *   type, value, ttl, creator }] }], pagination }`, the apex as the name `""`, `creator: "system"` for a record
 *   Vercel made itself.
 *
 * Record names are relative to the zone, `@` for the apex, with no trailing dot (domains/plan.ts). Wanted values
 * are always Vercel's own (rank 1), never written here; a value that could not be a record of its type, or that
 * would read as a flag on the command line, is not taken.
 *
 * The change set of a records plan (`changeSetOf`) is where the email safety of the apply step lives
 * (decision M2-8, Review Focus 1): only the web records (A, AAAA, CNAME, ALIAS) at a name the plan changes are
 * ever removed, and only the ones a `replace` line names; a TXT is only added; the ALIAS Vercel makes itself in every
 * Vercel DNS zone (at its apex and at `*`) is never removed and is no conflict, since a record of the person's at the
 * name answers instead of it (measured, S5), while any other record Vercel made at such a name stops the plan; any
 * other web record at such a name, which the plan did not see, stops everything, and so does any record at all
 * beside a planned CNAME, which would hide it.
 */
import { normalizeRecordValue, type WantedRecord } from '../domains/checks.ts';
import { assertWebOnly, hostAlias, type DnsChange, type ZoneRecord } from '../domains/plan.ts';

export type Ownership = { type: 'TXT'; name: string; value: string };
/** A domain of the Vercel project, by its ASCII name. */
export interface ProjectDomain { name: string; redirect: string | null; redirectStatusCode: number | null; ownership: Ownership | null }
/** A record of the zone as Vercel DNS lists it. */
export interface ZoneEntry extends ZoneRecord { id: string; system: boolean }
/** What the apply does at one name: the records to add and to remove, and in which order. */
export interface NameChange {
  name: string;
  add: Array<{ type: WantedRecord['type']; value: string }>;
  remove: ZoneEntry[];
  /** Remove before adding: a CNAME (or an ALIAS) cannot sit beside other records at its name. */
  removeFirst: boolean;
}
export type ChangeSet = { changes: NameChange[] } | { problem: 'zone_changed' | 'system_record'; name: string };
export type AppliedRecord = { id: string; type: string; name: string; value: string };

/** The record types that answer a browser at a name (as the planner counts them). */
const WEB_TYPES: ReadonlySet<string> = new Set(['A', 'AAAA', 'CNAME', 'ALIAS', 'ANAME']);
/** The types that may not share their name with another record. */
const ALONE_TYPES: ReadonlySet<string> = new Set(['CNAME', 'ALIAS', 'ANAME']);
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const HOSTNAME = /^(?=.{1,254}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\.?$/i;
/** A TXT value as one argv word: printable, never starting like a flag. */
const TXT_VALUE = /^[\x21-\x2c\x2e-\x7e][\x21-\x7e]{0,254}$/;

/** `name` (absolute, perhaps with a trailing dot) relative to `zone`: `@` for the zone itself, null outside it. */
export function relativeTo(zone: string, name: string): string | null {
  const host = name.trim().toLowerCase().replace(/\.+$/, '');
  if (host === zone) return '@';
  return host.endsWith(`.${zone}`) ? host.slice(0, -(zone.length + 1)) : null;
}

/** The TXT Vercel asks for in a `verification` list (verify's `project.verification`, or a project domain's), or null. */
export function ownershipOf(verification: unknown, zone: string): Ownership | null {
  if (!Array.isArray(verification)) return null;
  for (const entry of verification) {
    if (!isObject(entry) || entry['type'] !== 'TXT' || typeof entry['domain'] !== 'string' || typeof entry['value'] !== 'string') continue;
    const name = relativeTo(zone, entry['domain']);
    if (name !== null && name !== '@' && TXT_VALUE.test(entry['value'])) return { type: 'TXT', name, value: entry['value'] };
  }
  return null;
}

/**
 * What `domains verify <host> --json` says to set (decision M2-3): for the zone apex the A values of
 * `recommended.ipv4` rank 1 (else the A lines of `recommended.records`), for any other name the CNAME of
 * `recommended.cname` rank 1, kept as Vercel gives it, with the value sets of its other ranks as `accepted`
 * (m2: set correctly too, never asked for). Plus the ownership TXT it asks for. An answer about another domain
 * gives nothing.
 */
export function recordsOf(data: unknown, host: string, zone: string): { wanted: WantedRecord | null; ownership: Ownership | null } {
  if (!isObject(data) || (typeof data['domain'] === 'string' && data['domain'].toLowerCase() !== host)) return { wanted: null, ownership: null };
  const ownership = ownershipOf(isObject(data['project']) ? data['project']['verification'] : null, zone);
  const recommended = isObject(data['recommended']) ? data['recommended'] : null;
  const name = relativeTo(zone, host);
  if (recommended === null || name === null) return { wanted: null, ownership };
  if (name === '@') {
    const ranked = rankOne(recommended['ipv4']);
    const listed = Array.isArray(recommended['records'])
      ? recommended['records'].filter((record) => isObject(record) && record['type'] === 'A' && record['name'] === '@').map((record) => (record as Record<string, unknown>)['value'])
      : [];
    const ipv4 = (list: unknown): string[] => (Array.isArray(list) ? list : []).filter((value): value is string => typeof value === 'string' && IPV4.test(value));
    const values = ipv4(Array.isArray(ranked) ? ranked : listed);
    const accepted = otherRanks(recommended['ipv4']).map(ipv4).filter((set) => set.length > 0);
    return { wanted: values.length > 0 ? { type: 'A', name, values, ...(accepted.length > 0 && { accepted }) } : null, ownership };
  }
  const cname = rankOne(recommended['cname']);
  const accepted = otherRanks(recommended['cname']).filter((value): value is string => typeof value === 'string' && HOSTNAME.test(value)).map((value) => [value]);
  return { wanted: typeof cname === 'string' && HOSTNAME.test(cname) ? { type: 'CNAME', name, values: [cname], ...(accepted.length > 0 && { accepted }) } : null, ownership };
}

/** The project's domains by name, and whether the list is all of them (no further page), or null when it is not a list. */
export function projectDomainsOf(data: unknown, zone: string): { domains: Map<string, ProjectDomain>; complete: boolean } | null {
  if (!isObject(data) || !Array.isArray(data['domains'])) return null;
  const domains = new Map<string, ProjectDomain>();
  for (const entry of data['domains']) {
    if (!isObject(entry) || typeof entry['name'] !== 'string') continue;
    const name = entry['name'].toLowerCase();
    domains.set(name, {
      name,
      redirect: typeof entry['redirect'] === 'string' && entry['redirect'] !== '' ? entry['redirect'].toLowerCase() : null,
      redirectStatusCode: typeof entry['redirectStatusCode'] === 'number' ? entry['redirectStatusCode'] : null,
      ownership: entry['verified'] === false ? ownershipOf(entry['verification'], zone) : null,
    });
  }
  return { domains, complete: !isObject(data['pagination']) || data['pagination']['next'] === null || data['pagination']['next'] === undefined };
}

/** One page of `dns ls <zone> --json`: the zone's records, and the cursor of the next page; null when it is not that zone's list. */
export function zonePageOf(data: unknown, zone: string): { records: ZoneEntry[]; next: number | null } | null {
  if (!isObject(data) || !Array.isArray(data['records'])) return null;
  const block = data['records'].find((entry) => isObject(entry) && typeof entry['domainName'] === 'string' && entry['domainName'].toLowerCase() === zone);
  if (!isObject(block) || !Array.isArray(block['records'])) return null;
  const records = block['records'].flatMap((entry): ZoneEntry[] => {
    if (!isObject(entry) || typeof entry['type'] !== 'string' || typeof entry['name'] !== 'string' || typeof entry['value'] !== 'string') return [];
    const name = entry['name'].trim().toLowerCase().replace(/\.+$/, '') || '@';
    return [{
      id: typeof entry['id'] === 'string' ? entry['id'] : '', type: entry['type'].toUpperCase(), name, value: entry['value'],
      ...(typeof entry['ttl'] === 'number' ? { ttl: entry['ttl'] } : {}), system: entry['creator'] === 'system',
    }];
  });
  const next = isObject(data['pagination']) ? data['pagination']['next'] : null;
  return { records, next: typeof next === 'number' && Number.isFinite(next) ? next : null };
}

/**
 * What the apply step does to `zone` for the planned `changes` (see the module comment), name by name in
 * the plan's order. A planned value already there is not added again, and a record already gone is not
 * removed, so an attempt that follows a broken one does only the rest. Throws (assertWebOnly) for a change
 * that touches email, whatever the plan says.
 */
export function changeSetOf(changes: readonly DnsChange[], zone: readonly ZoneEntry[]): ChangeSet {
  assertWebOnly([...changes]);
  const result: NameChange[] = [];
  for (const name of [...new Set(changes.map((change) => change.name))]) {
    const lines = changes.filter((change) => change.name === name);
    const here = zone.filter((record) => record.name === name);
    const present = (type: string, value: string): boolean => here.some((record) => keyOf(record.type, record.value) === keyOf(type, value));
    // A record the plan keeps is gone: the zone is no longer the one the plan was made from.
    if (lines.some((line) => line.action === 'keep' && !present(line.type, line.value))) return { problem: 'zone_changed', name };
    // A CNAME hides every other record at its name: one that came after the plan (a TXT, an MX) stops it, as the planner would have.
    if (lines.some((line) => line.type === 'CNAME') && here.some((record) => !WEB_TYPES.has(record.type))) return { problem: 'zone_changed', name };
    const wanted = new Set(lines.map((line) => keyOf(line.type, line.value)));
    const replaced = lines.filter((line) => line.action === 'replace').flatMap((line) => line.current);
    const remove: ZoneEntry[] = [];
    if (lines.some((line) => line.type !== 'TXT')) {
      // Vercel's own ALIAS (at the apex) steps back for the person's records: never removed, never in the way (S5).
      for (const record of here.filter((candidate) => WEB_TYPES.has(candidate.type) && !hostAlias(candidate))) {
        if (wanted.has(keyOf(record.type, record.value))) continue;
        if (!replaced.some((value) => keyOf(record.type, value) === keyOf(record.type, record.value))) return { problem: 'zone_changed', name };
        if (record.system || record.id === '') return { problem: 'system_record', name };
        remove.push(record);
      }
    }
    const add = lines.filter((line) => line.action !== 'keep' && !present(line.type, line.value)).map((line) => ({ type: line.type, value: line.value }));
    if (add.length === 0 && remove.length === 0) continue;
    const removeFirst = [...add.map((entry) => entry.type), ...remove.map((record) => record.type)].some((type) => ALONE_TYPES.has(type));
    result.push({ name, add, remove, removeFirst });
  }
  return { changes: result };
}

/** The zone's records that the plan's `add` and `replace` lines asked for, or null while one of them is not there. */
export function appliedOf(changes: readonly DnsChange[], zone: readonly ZoneEntry[]): AppliedRecord[] | null {
  const applied: AppliedRecord[] = [];
  for (const line of changes.filter((change) => change.action !== 'keep')) {
    const record = zone.find((candidate) => candidate.name === line.name && keyOf(candidate.type, candidate.value) === keyOf(line.type, line.value));
    if (!record) return null;
    applied.push({ id: record.id, type: record.type, name: record.name, value: record.value });
  }
  return applied;
}

/** Whether the zone is as the plan wants it: nothing left to add or remove, nothing changed beside it. */
export function zoneSettled(changes: readonly DnsChange[], zone: readonly ZoneEntry[]): boolean {
  const left = changeSetOf(changes, zone);
  return 'changes' in left && left.changes.length === 0 && appliedOf(changes, zone) !== null;
}

/**
 * The planned changes in a step's input, or null when it holds anything else. Each value must be a record of
 * its type that is safe as one argv word.
 */
export function changesOf(json: unknown): DnsChange[] | null {
  if (!Array.isArray(json)) return null;
  const changes: DnsChange[] = [];
  for (const entry of json) {
    if (!isObject(entry)) return null;
    const { action, type, name, value, ttl, current } = entry;
    if (action !== 'add' && action !== 'replace' && action !== 'keep') return null;
    if (type !== 'A' && type !== 'AAAA' && type !== 'CNAME' && type !== 'TXT') return null;
    if (typeof name !== 'string' || !/^(?:@|[a-z0-9_](?:[a-z0-9_.-]{0,251}[a-z0-9])?)$/.test(name)) return null;
    if (typeof value !== 'string' || !valueFits(type, value) || typeof ttl !== 'number') return null;
    if (!Array.isArray(current) || !current.every((item): item is string => typeof item === 'string')) return null;
    changes.push({ action, type, name, value, ttl, current });
  }
  return changes;
}

function valueFits(type: WantedRecord['type'], value: string): boolean {
  if (type === 'A') return IPV4.test(value);
  if (type === 'AAAA') return /^[0-9a-f:.]{2,45}$/i.test(value);
  if (type === 'CNAME') return HOSTNAME.test(value);
  return TXT_VALUE.test(value);
}

function rankOne(list: unknown): unknown {
  if (!Array.isArray(list)) return undefined;
  const first = list.find((entry) => isObject(entry) && entry['rank'] === 1);
  return isObject(first) ? first['value'] : undefined;
}

/** The values of every rank after the first, in rank order. */
function otherRanks(list: unknown): unknown[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((entry): entry is Record<string, unknown> => isObject(entry) && typeof entry['rank'] === 'number' && entry['rank'] > 1)
    .sort((x, y) => (x['rank'] as number) - (y['rank'] as number))
    .map((entry) => entry['value']);
}

function keyOf(type: string, value: string): string {
  return `${type.toUpperCase()} ${normalizeRecordValue(type, value)}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

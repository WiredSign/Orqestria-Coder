/**
 * A domain's whole DNS plan as one table (spec §4.2, design §9.5): every record to add or replace with
 * the value it has now, the records already as they should be, and the email records the domain has
 * (MX, SPF, DMARC) as lines that stay as they are (Review Focus 1). It is a table of lines only: nothing
 * in it can change a record. Record types, names and values are data and are shown as they are.
 */
import { m } from '@orqestria/i18n';
import { h } from '../../src/dom';
import type { DnsChange, DomainFacts, Json } from './types';

const ACTIONS: Record<DnsChange['action'], () => string> = {
  add: m.publish_domain_change_add,
  replace: m.publish_domain_change_replace,
  keep: m.publish_domain_change_keep,
};

/** The email records of the zone apex, as the lines that stay: the MX hosts, the SPF TXT, the DMARC TXT. */
export function emailLines(facts: DomainFacts | null): Array<{ type: string; name: string; value: string }> {
  if (!facts) return [];
  const lines = facts.email.mx.map((host) => ({ type: 'MX', name: '@', value: host })); // i18n-ignore: a DNS record type
  if (facts.email.spf) lines.push({ type: 'TXT', name: '@', value: facts.email.spf }); // i18n-ignore: a DNS record type
  if (facts.email.dmarc) lines.push({ type: 'TXT', name: '_dmarc', value: facts.email.dmarc }); // i18n-ignore: a DNS record type and name
  return lines;
}

/**
 * Whether the domain's mail reaches a name the binding sets, as detection found it (I3, `email.mxToApex` for the apex,
 * `email.mxVia` for the others; in older facts an MX that is the apex): then "your email records stay as they are" would
 * read as "your email keeps working", and is not said.
 */
export function mailReachesBinding(facts: DomainFacts | null): boolean {
  if (!facts) return false;
  // The zone apex is a name of the binding only when the binding is an apex; a subdomain leaves the apex's mail alone.
  const apex = facts.kind === 'apex' ? (facts.email.mxToApex ?? facts.email.mx.filter((host) => host === facts.zone)) : [];
  return apex.length > 0 || Object.values(facts.email.mxVia ?? {}).some((hosts) => hosts.length > 0);
}

/**
 * The mail host to give an address of its own, when the domain's mail reaches the apex only through aliases of it (a CNAME of
 * the apex), else null: with the apex itself in the MX, the host is asked to point the MX elsewhere (Ruling 25).
 */
export function mailAliasOfApex(facts: DomainFacts | null): string | null {
  if (!facts) return null;
  const hosts = facts.email.mxToApex ?? facts.email.mx.filter((host) => host === facts.zone);
  return hosts.length > 0 && !hosts.includes(facts.zone) ? (hosts[0] ?? null) : null;
}

/** A plan's `dnsDiff` (Json on the wire) as DNS changes; anything that is not one is left out. */
export function changesOf(diff: readonly Json[]): DnsChange[] {
  return diff.flatMap((item): DnsChange[] => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return [];
    const { action, type, name, value, ttl, current } = item;
    if ((action !== 'add' && action !== 'replace' && action !== 'keep') || typeof type !== 'string' || typeof name !== 'string' || typeof value !== 'string') return [];
    return [{
      action, type: type as DnsChange['type'], name, value, ttl: typeof ttl === 'number' ? ttl : 0,
      current: Array.isArray(current) ? current.filter((entry): entry is string => typeof entry === 'string') : [],
    }];
  });
}

export function renderDnsTable(changes: readonly DnsChange[], facts: DomainFacts | null): HTMLElement {
  const cell = (text: string, cls = '') => h('td', cls ? { class: cls } : {}, text);
  const rows = [
    ...changes.map((change) => h('tr', { 'data-action': change.action },
      cell(ACTIONS[change.action]?.() ?? m.publish_domain_change_add(), 'pub-dns-table__action'),
      cell(change.type), cell(change.name), cell(change.value, 'pub-dns-table__value'),
      cell(change.action === 'replace' || change.action === 'keep' ? change.current.join(', ') : '', 'pub-dns-table__value'))),
    ...emailLines(facts).map((line) => h('tr', { 'data-action': 'stays' },
      cell(m.publish_domain_stays(), 'pub-dns-table__action'), cell(line.type), cell(line.name), cell(line.value, 'pub-dns-table__value'), cell(line.value, 'pub-dns-table__value'))),
  ];
  return h('div', { class: 'pub-dns-table__wrap' },
    h('table', { class: 'pub-dns-table', 'aria-label': m.publish_domain_table_label() },
      h('thead', {}, h('tr', {},
        h('th', { scope: 'col' }, m.publish_domain_table_change()), h('th', { scope: 'col' }, m.publish_domain_guide_type()),
        h('th', { scope: 'col' }, m.publish_domain_guide_name()), h('th', { scope: 'col' }, m.publish_domain_guide_value()),
        h('th', { scope: 'col' }, m.publish_domain_table_now()))),
      h('tbody', {}, ...rows)),
    emailLines(facts).length && !mailReachesBinding(facts) ? h('p', { class: 'pub-muted pub-dns-table__note' }, m.publish_domain_email_stay()) : null);
}

/**
 * The record planner (decision M2-8, Review Focus 1, acceptance 9): only the web records at the
 * bound names and the ownership TXT are ever planned; email records are refused, and nothing is
 * removed that is not replaced.
 */
import { m } from '@orqestria/i18n';
import { describe, expect, it } from 'vitest';
import type { WantedRecord } from '../../../src/publish/domains/checks.ts';
import type { DomainFacts } from '../../../src/publish/domains/detect.ts';
import { assertWebOnly, mailViaApex, planRecords, type DnsChange, type ZoneRecord } from '../../../src/publish/domains/plan.ts';

const APEX: DomainFacts = {
  host: 'pelda.hu',
  zone: 'pelda.hu',
  kind: 'apex',
  nameservers: ['ns1.vercel-dns.com', 'ns2.vercel-dns.com'],
  dnsHost: { name: 'Vercel', vercel: true },
  registrar: { name: null, expiresAt: null, source: null },
  web: { a: [], aaaa: [], cname: null, www: { a: [], cname: null } },
  email: { mx: ['aspmx.l.google.com'], spf: 'v=spf1 include:_spf.google.com ~all', dmarc: 'v=DMARC1; p=none' },
};
const SHOP: DomainFacts = { ...APEX, host: 'shop.pelda.hu', kind: 'subdomain', web: { a: [], aaaa: [], cname: null } };

const APEX_A: WantedRecord = { type: 'A', name: '@', values: ['216.198.79.1'] };
const WWW_CNAME: WantedRecord = { type: 'CNAME', name: 'www', values: ['d1a2b3c4.vercel-dns-017.com.'] };

/** A zone full of email records and an unrelated CNAME (Review Focus 1). */
const EMAIL_ZONE: ZoneRecord[] = [
  { id: 'rec_mx1', type: 'MX', name: '@', value: '1 aspmx.l.google.com.', ttl: 3600 },
  { id: 'rec_mx2', type: 'MX', name: '@', value: '5 alt1.aspmx.l.google.com.', ttl: 3600 },
  { id: 'rec_spf', type: 'TXT', name: '@', value: 'v=spf1 include:_spf.google.com ~all', ttl: 3600 },
  { id: 'rec_dkim', type: 'TXT', name: 'google._domainkey', value: 'v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA', ttl: 3600 },
  { id: 'rec_dmarc', type: 'TXT', name: '_dmarc', value: 'v=DMARC1; p=none; rua=mailto:dmarc@pelda.hu', ttl: 3600 },
  { id: 'rec_blog', type: 'CNAME', name: 'blog', value: 'blog.hosting.example.', ttl: 1800 },
];

function refusal(type: string, name: string) {
  return { name: 'DomainError', code: 'validation_error', message: m.srv_publish_dns_protected_record({ type, name }), details: { reason: 'protected_record', type, name } };
}

function change(overrides: Partial<DnsChange>): DnsChange {
  return { action: 'add', type: 'A', name: '@', value: '216.198.79.1', ttl: 3600, current: [], ...overrides };
}

describe('planRecords', () => {
  it('plans only the apex A and the www CNAME in a zone full of email records, and nothing at the other names', () => {
    const changes = planRecords({ facts: APEX, wanted: [APEX_A, WWW_CNAME], existing: EMAIL_ZONE });
    expect(changes).toEqual([
      { action: 'add', type: 'A', name: '@', value: '216.198.79.1', ttl: 3600, current: [] },
      { action: 'add', type: 'CNAME', name: 'www', value: 'd1a2b3c4.vercel-dns-017.com.', ttl: 3600, current: [] },
    ]);
    const touched = new Set(changes.map((c) => c.name));
    expect(touched).toEqual(new Set(['@', 'www']));
    // The MX and the SPF TXT at the apex are no conflict for its A, so they appear nowhere.
    expect(changes.flatMap((c) => c.current)).toEqual([]);
  });

  it('replaces an old A at the apex as its own visible line, with the TTL it had', () => {
    const existing: ZoneRecord[] = [...EMAIL_ZONE, { id: 'rec_old', type: 'A', name: '@', value: '1.2.3.4', ttl: 600 }];
    const [apex] = planRecords({ facts: APEX, wanted: [APEX_A], existing });
    expect(apex).toEqual({ action: 'replace', type: 'A', name: '@', value: '216.198.79.1', ttl: 600, current: ['1.2.3.4'] });
  });

  it('keeps a record that is already right, a CNAME in another case or without its dot included', () => {
    const existing: ZoneRecord[] = [
      ...EMAIL_ZONE,
      { type: 'A', name: '@', value: '216.198.79.1', ttl: 60 },
      { type: 'CNAME', name: 'WWW', value: 'D1A2B3C4.vercel-dns-017.com' },
    ];
    expect(planRecords({ facts: APEX, wanted: [APEX_A, WWW_CNAME], existing })).toEqual([
      { action: 'keep', type: 'A', name: '@', value: '216.198.79.1', ttl: 60, current: ['216.198.79.1'] },
      { action: 'keep', type: 'CNAME', name: 'www', value: 'd1a2b3c4.vercel-dns-017.com.', ttl: 3600, current: ['D1A2B3C4.vercel-dns-017.com'] },
    ]);
  });

  it('replaces every web record at a bound name that is not wanted there: an old A at www, an extra A, an old AAAA, an ALIAS', () => {
    const www = planRecords({ facts: APEX, wanted: [WWW_CNAME], existing: [{ type: 'A', name: 'www', value: '1.2.3.4', ttl: 300 }] });
    expect(www).toEqual([{ action: 'replace', type: 'CNAME', name: 'www', value: 'd1a2b3c4.vercel-dns-017.com.', ttl: 300, current: ['1.2.3.4'] }]);

    const extra = planRecords({ facts: APEX, wanted: [APEX_A], existing: [{ type: 'A', name: '@', value: '216.198.79.1' }, { type: 'A', name: '@', value: '1.2.3.4' }] });
    expect(extra).toEqual([{ action: 'replace', type: 'A', name: '@', value: '216.198.79.1', ttl: 3600, current: ['216.198.79.1', '1.2.3.4'] }]);

    const ipv6 = planRecords({ facts: APEX, wanted: [APEX_A], existing: [{ type: 'AAAA', name: '@', value: '2001:db8::1' }] });
    expect(ipv6).toMatchObject([{ action: 'replace', current: ['2001:db8::1'] }]);

    const alias = planRecords({ facts: APEX, wanted: [APEX_A], existing: [{ type: 'ALIAS', name: '@', value: 'cname.vercel-dns.com.' }] });
    expect(alias).toMatchObject([{ action: 'replace', current: ['cname.vercel-dns.com.'] }]);
  });

  it('passes over the records Vercel DNS makes itself: a record of the person at the name answers instead of them (S5)', () => {
    // Every Vercel DNS zone holds these (creator "system"); with an A of the person's at the apex, ns1.vercel-dns.com
    // answers that A and no longer the ALIAS (measured, S5).
    const system: ZoneRecord[] = [
      { id: 'rec_alias', type: 'ALIAS', name: '@', value: 'd1a2b3c4.vercel-dns-017.com', ttl: 60, system: true },
      { id: 'rec_wild', type: 'ALIAS', name: '*', value: 'cname.vercel-dns-017.com.', ttl: 60, system: true },
      { id: 'rec_caa', type: 'CAA', name: '@', value: '0 issue "letsencrypt.org"', ttl: 60, system: true },
    ];
    expect(planRecords({ facts: APEX, wanted: [APEX_A, WWW_CNAME], existing: [...EMAIL_ZONE, ...system] })).toEqual([
      { action: 'add', type: 'A', name: '@', value: '216.198.79.1', ttl: 3600, current: [] },
      { action: 'add', type: 'CNAME', name: 'www', value: 'd1a2b3c4.vercel-dns-017.com.', ttl: 3600, current: [] },
    ]);
    // An old A of the person's beside them is replaced, and only it.
    const old: ZoneRecord = { id: 'rec_old', type: 'A', name: '@', value: '192.0.2.10', ttl: 60 };
    expect(planRecords({ facts: APEX, wanted: [APEX_A], existing: [...system, old] })).toEqual([
      { action: 'replace', type: 'A', name: '@', value: '216.198.79.1', ttl: 60, current: ['192.0.2.10'] },
    ]);
    // Only the ALIAS was measured to step back: any other record Vercel made at a bound name is a web record there.
    const systemA: ZoneRecord = { id: 'rec_sysA', type: 'A', name: '@', value: '76.76.21.21', ttl: 60, system: true };
    expect(planRecords({ facts: APEX, wanted: [APEX_A], existing: [...system, systemA] })).toEqual([
      { action: 'replace', type: 'A', name: '@', value: '216.198.79.1', ttl: 60, current: ['76.76.21.21'] },
    ]);
  });

  it('lists the records to replace at a name once: the first line replaces, the rest add with the same TTL', () => {
    const two: WantedRecord = { type: 'A', name: '@', values: ['216.198.79.1', '216.198.79.2'] };
    const existing: ZoneRecord[] = [{ type: 'A', name: '@', value: '1.2.3.4', ttl: 600 }, { type: 'AAAA', name: '@', value: '2001:db8::1', ttl: 600 }];
    expect(planRecords({ facts: APEX, wanted: [two], existing })).toEqual([
      { action: 'replace', type: 'A', name: '@', value: '216.198.79.1', ttl: 600, current: ['1.2.3.4', '2001:db8::1'] },
      { action: 'add', type: 'A', name: '@', value: '216.198.79.2', ttl: 600, current: [] },
    ]);
    const aaaa: WantedRecord = { type: 'AAAA', name: '@', values: ['2001:db8::76'] };
    expect(planRecords({ facts: APEX, wanted: [APEX_A, aaaa], existing })).toEqual([
      { action: 'replace', type: 'A', name: '@', value: '216.198.79.1', ttl: 600, current: ['1.2.3.4', '2001:db8::1'] },
      { action: 'add', type: 'AAAA', name: '@', value: '2001:db8::76', ttl: 600, current: [] },
    ]);
  });

  it('refuses a CNAME at a bound name that holds other records, which the CNAME would hide', () => {
    const verification: ZoneRecord = { type: 'TXT', name: 'www', value: 'google-site-verification=abc123' };
    expect(() => planRecords({ facts: APEX, wanted: [WWW_CNAME], existing: [...EMAIL_ZONE, verification] })).toThrow(expect.objectContaining(refusal('CNAME', 'www')));
    const shopMail: ZoneRecord = { type: 'MX', name: 'shop', value: '10 mx.pelda.hu.' };
    const shopCname: WantedRecord = { type: 'CNAME', name: 'shop', values: ['d1a2b3c4.vercel-dns-017.com.'] };
    expect(() => planRecords({ facts: SHOP, wanted: [shopCname], existing: [shopMail] })).toThrow(expect.objectContaining(refusal('CNAME', 'shop')));
    // An old A there is replaced as usual: it is a web record.
    expect(planRecords({ facts: SHOP, wanted: [shopCname], existing: [{ type: 'A', name: 'shop', value: '1.2.3.4' }] })).toMatchObject([{ action: 'replace', current: ['1.2.3.4'] }]);
  });

  it('plans from the detected records when the zone cannot be listed', () => {
    const facts: DomainFacts = { ...APEX, dnsHost: { name: 'Rackhost', vercel: false }, web: { a: ['1.2.3.4'], aaaa: [], cname: null, www: { a: [], cname: 'old.hosting.example' } } };
    expect(planRecords({ facts, wanted: [APEX_A, WWW_CNAME], existing: null })).toEqual([
      { action: 'replace', type: 'A', name: '@', value: '216.198.79.1', ttl: 3600, current: ['1.2.3.4'] },
      { action: 'replace', type: 'CNAME', name: 'www', value: 'd1a2b3c4.vercel-dns-017.com.', ttl: 3600, current: ['old.hosting.example'] },
    ]);
    const shop: DomainFacts = { ...SHOP, web: { a: [], aaaa: [], cname: 'd1a2b3c4.vercel-dns-017.com' } };
    expect(planRecords({ facts: shop, wanted: [{ type: 'CNAME', name: 'shop', values: ['d1a2b3c4.vercel-dns-017.com.'] }], existing: null })).toMatchObject([{ action: 'keep', name: 'shop' }]);
  });

  it('adds the ownership TXT beside the other values at its name, and never replaces a TXT', () => {
    const txt: WantedRecord = { type: 'TXT', name: '_vercel', values: ['vc-domain-verify=pelda.hu,7f3e'] };
    const other: ZoneRecord = { type: 'TXT', name: '_vercel', value: 'vc-domain-verify=shop.pelda.hu,11aa', ttl: 60 };
    expect(planRecords({ facts: APEX, wanted: [txt], existing: [...EMAIL_ZONE, other] })).toEqual([
      { action: 'add', type: 'TXT', name: '_vercel', value: 'vc-domain-verify=pelda.hu,7f3e', ttl: 3600, current: [] },
    ]);
    const present: ZoneRecord = { type: 'TXT', name: '_vercel', value: 'vc-domain-verify=pelda.hu,7f3e', ttl: 60 };
    expect(planRecords({ facts: APEX, wanted: [txt], existing: [other, present] })).toEqual([
      { action: 'keep', type: 'TXT', name: '_vercel', value: 'vc-domain-verify=pelda.hu,7f3e', ttl: 60, current: ['vc-domain-verify=pelda.hu,7f3e'] },
    ]);
  });

  it('refuses a wanted record that touches email or a name that is not bound', () => {
    expect(() => planRecords({ facts: APEX, wanted: [{ type: 'TXT', name: '_dmarc', values: ['v=DMARC1; p=reject'] }], existing: EMAIL_ZONE })).toThrow(expect.objectContaining(refusal('TXT', '_dmarc')));
    expect(() => planRecords({ facts: APEX, wanted: [{ type: 'TXT', name: '@', values: ['v=spf1 -all'] }], existing: null })).toThrow(expect.objectContaining(refusal('TXT', '@')));
    expect(() => planRecords({ facts: APEX, wanted: [{ type: 'CNAME', name: 'blog', values: ['x.vercel-dns-017.com.'] }], existing: EMAIL_ZONE })).toThrow(expect.objectContaining(refusal('CNAME', 'blog')));
    // A subdomain is bound alone: no www.
    expect(() => planRecords({ facts: SHOP, wanted: [WWW_CNAME], existing: null })).toThrow(expect.objectContaining(refusal('CNAME', 'www')));
  });
});

describe('assertWebOnly', () => {
  it('lets the web records and the ownership TXT through', () => {
    expect(() =>
      assertWebOnly([
        change({}),
        change({ action: 'replace', current: ['1.2.3.4'] }),
        change({ type: 'AAAA', value: '2001:db8::1' }),
        change({ type: 'CNAME', name: 'www', value: 'd1a2b3c4.vercel-dns-017.com.' }),
        change({ type: 'TXT', name: '_vercel', value: 'vc-domain-verify=pelda.hu,7f3e' }),
      ]),
    ).not.toThrow();
  });

  it('refuses an MX', () => {
    expect(() => assertWebOnly([change({ type: 'MX' as DnsChange['type'], value: '10 mx.pelda.hu' })])).toThrow(expect.objectContaining(refusal('MX', '@')));
  });

  it('refuses a TXT whose value starts with v=spf1, and the other email TXT values', () => {
    expect(() => assertWebOnly([change({ type: 'TXT', value: 'v=spf1 include:_spf.google.com ~all' })])).toThrow(expect.objectContaining(refusal('TXT', '@')));
    expect(() => assertWebOnly([change({ type: 'TXT', name: 'mail', value: '"V=SPF1 -all"' })])).toThrow(expect.objectContaining(refusal('TXT', 'mail')));
    expect(() => assertWebOnly([change({ type: 'TXT', name: 'x', value: 'v=DKIM1; p=MIIB' })])).toThrow(expect.objectContaining(refusal('TXT', 'x')));
  });

  it('refuses any record at a name ending in _domainkey or starting with _dmarc', () => {
    expect(() => assertWebOnly([change({ type: 'TXT', name: 'google._domainkey', value: 'k=rsa' })])).toThrow(expect.objectContaining(refusal('TXT', 'google._domainkey')));
    expect(() => assertWebOnly([change({ type: 'CNAME', name: 's1._domainkey', value: 's1.domainkey.u123.wl.sendgrid.net' })])).toThrow(expect.objectContaining(refusal('CNAME', 's1._domainkey')));
    expect(() => assertWebOnly([change({ type: 'TXT', name: '_dmarc', value: 'p=none' })])).toThrow(expect.objectContaining(refusal('TXT', '_dmarc')));
    expect(() => assertWebOnly([change({ type: 'TXT', name: '_dmarc.shop', value: 'p=none' })])).toThrow(expect.objectContaining(refusal('TXT', '_dmarc.shop')));
  });

  it('refuses a CNAME at the apex, which would hide its MX and TXT records', () => {
    expect(() => assertWebOnly([change({ type: 'CNAME', name: '@', value: 'cname.vercel-dns.com.' })])).toThrow(expect.objectContaining(refusal('CNAME', '@')));
  });

  it('refuses replacing a TXT, which would remove a value it does not own', () => {
    expect(() => assertWebOnly([change({ action: 'replace', type: 'TXT', name: '_vercel', value: 'vc-domain-verify=pelda.hu,7f3e', current: ['vc-domain-verify=shop.pelda.hu,11aa'] })])).toThrow(
      expect.objectContaining(refusal('TXT', '_vercel')),
    );
  });
});

describe('mail delivered to the apex (I3, Ruling 20b, acceptance 9)', () => {
  /** A cPanel-style zone: `pelda.hu MX 0 pelda.hu` and `mail CNAME pelda.hu`; mail follows the apex's A record. */
  const CPANEL: DomainFacts = { ...APEX, dnsHost: { name: 'Rackhost', vercel: false }, web: { a: ['185.10.10.10'], aaaa: [], cname: null, www: { a: [], cname: null } }, email: { mx: ['pelda.hu'], spf: 'v=spf1 +a +mx ~all', dmarc: null, mxToApex: ['pelda.hu'] } };
  const mailOnApex = { name: 'DomainError', code: 'validation_error', message: m.srv_publish_dns_mail_on_apex({ domain: 'pelda.hu' }), details: { reason: 'mail_on_apex', domain: 'pelda.hu' } };

  /** The MX names `mail.pelda.hu`, a CNAME of the apex: the host is asked to give that name an address of its own (Ruling 25). */
  const mailOnAlias = {
    name: 'DomainError', code: 'validation_error', message: m.srv_publish_dns_mail_on_alias({ domain: 'pelda.hu', host: 'mail.pelda.hu', target: 'pelda.hu' }),
    details: { reason: 'mail_on_apex', domain: 'pelda.hu', alias: 'mail.pelda.hu' },
  };

  it('refuses to add or replace the apex A when the domain’s mail goes through the apex: from detection, on the guide’s path', () => {
    expect(() => planRecords({ facts: CPANEL, wanted: [APEX_A, WWW_CNAME], existing: null })).toThrow(expect.objectContaining(mailOnApex));
    // An MX host of the zone whose CNAME is the apex leads there too.
    const alias: DomainFacts = { ...CPANEL, email: { ...CPANEL.email, mx: ['mail.pelda.hu'], mxToApex: ['mail.pelda.hu'] } };
    expect(() => planRecords({ facts: alias, wanted: [APEX_A], existing: null })).toThrow(expect.objectContaining(mailOnAlias));
    // Facts detected before the field existed: an MX that is the apex itself still counts.
    const older = { ...CPANEL, email: { mx: ['pelda.hu'], spf: null, dmarc: null } } as DomainFacts;
    expect(() => planRecords({ facts: older, wanted: [APEX_A], existing: null })).toThrow(expect.objectContaining(mailOnApex));
  });

  it('refuses it from the listed zone too, on the Vercel DNS path: an MX at the apex to the apex, or to a name that is a CNAME of it', () => {
    const facts: DomainFacts = { ...APEX, email: { ...APEX.email, mxToApex: [] } };
    const toApex: ZoneRecord[] = [{ type: 'MX', name: '@', value: '0 pelda.hu.' }, { type: 'A', name: '@', value: '185.10.10.10' }];
    expect(() => planRecords({ facts, wanted: [APEX_A, WWW_CNAME], existing: toApex })).toThrow(expect.objectContaining(mailOnApex));
    const viaAlias: ZoneRecord[] = [{ type: 'MX', name: '@', value: '10 mail.pelda.hu' }, { type: 'CNAME', name: 'mail', value: 'pelda.hu.' }];
    expect(mailViaApex(facts, viaAlias)).toEqual(['mail.pelda.hu']);
    expect(() => planRecords({ facts, wanted: [APEX_A], existing: viaAlias })).toThrow(expect.objectContaining(mailOnAlias));
  });

  it('asks for the alias an address of its own only when the alias is all the mail reaches; the apex itself in the MX asks for a new MX target', () => {
    expect(m.srv_publish_dns_mail_on_alias({ domain: 'pelda.hu', host: 'mail.pelda.hu', target: 'pelda.hu' })).toBe(
      'Your email for pelda.hu is delivered to mail.pelda.hu, which is an alias of pelda.hu. Moving pelda.hu to Vercel would stop your email. Ask your host to give mail.pelda.hu an address of its own (an A record with the address pelda.hu has now) first, then check again.',
    );
    const both: DomainFacts = { ...CPANEL, email: { ...CPANEL.email, mx: ['pelda.hu', 'mail.pelda.hu'], mxToApex: ['pelda.hu', 'mail.pelda.hu'] } };
    expect(() => planRecords({ facts: both, wanted: [APEX_A], existing: null })).toThrow(expect.objectContaining(mailOnApex));
  });

  describe('any name the binding sets keeps its records while mail goes through it (Ruling 25)', () => {
    const emailOf = (over: Partial<DomainFacts['email']>): DomainFacts => ({ ...APEX, web: { a: ['185.10.10.10'], aaaa: [], cname: null, www: { a: ['185.10.10.10'], cname: null } }, email: { mx: [], spf: null, dmarc: null, mxToApex: [], ...over } });
    const onWww = { name: 'DomainError', code: 'validation_error', message: m.srv_publish_dns_mail_on_host({ domain: 'pelda.hu', host: 'www.pelda.hu' }), details: { reason: 'mail_on_apex', domain: 'pelda.hu', name: 'www', host: 'www.pelda.hu', type: 'CNAME' } };

    it('an MX that is the www host itself refuses www, and a plan that keeps the apex cannot slip it through', () => {
      const facts = emailOf({ mx: ['www.pelda.hu'], mxVia: { www: ['www.pelda.hu'] } });
      expect(() => planRecords({ facts, wanted: [APEX_A, WWW_CNAME], existing: null })).toThrow(expect.objectContaining(onWww));
      // The apex left out because www is the address (apex kept): www is still the one that carries the mail.
      expect(() => planRecords({ facts, wanted: [WWW_CNAME], existing: null })).toThrow(expect.objectContaining(onWww));
      // Facts detected before the field existed: an MX that is the www host counts all the same.
      const older = emailOf({ mx: ['www.pelda.hu'] });
      expect(() => planRecords({ facts: older, wanted: [WWW_CNAME], existing: null })).toThrow(expect.objectContaining(onWww));
    });

    it('an MX host whose CNAME is www, or a www that is itself a CNAME of the apex and an MX host, refuses www too', () => {
      const alias = emailOf({ mx: ['mail.pelda.hu'], mxVia: { www: ['mail.pelda.hu'] } });
      expect(() => planRecords({ facts: alias, wanted: [WWW_CNAME], existing: null })).toThrow(expect.objectContaining({
        message: m.srv_publish_dns_mail_on_alias({ domain: 'pelda.hu', host: 'mail.pelda.hu', target: 'www.pelda.hu' }),
        details: { reason: 'mail_on_apex', domain: 'pelda.hu', name: 'www', host: 'www.pelda.hu', type: 'CNAME', alias: 'mail.pelda.hu' },
      }));
      const chain = emailOf({ mx: ['www.pelda.hu'], mxToApex: ['www.pelda.hu'], mxVia: { www: ['www.pelda.hu'] } });
      expect(() => planRecords({ facts: chain, wanted: [WWW_CNAME], existing: null })).toThrow(expect.objectContaining(onWww));
    });

    it('from the listed zone too: an MX at the apex to the www host, or to a name that is a CNAME of it', () => {
      const facts = emailOf({});
      const toWww: ZoneRecord[] = [{ type: 'MX', name: '@', value: '10 www.pelda.hu.' }, { type: 'A', name: 'www', value: '185.10.10.10' }];
      expect(() => planRecords({ facts, wanted: [WWW_CNAME], existing: toWww })).toThrow(expect.objectContaining(onWww));
      const viaAlias: ZoneRecord[] = [{ type: 'MX', name: '@', value: '10 mail.pelda.hu' }, { type: 'CNAME', name: 'mail', value: 'www.pelda.hu.' }, { type: 'A', name: 'www', value: '185.10.10.10' }];
      expect(() => planRecords({ facts, wanted: [WWW_CNAME], existing: viaAlias })).toThrow(expect.objectContaining({ details: expect.objectContaining({ name: 'www', alias: 'mail.pelda.hu' }) }));
    });

    it('a subdomain that is an MX host is refused; the zone’s other mail is no concern of it', () => {
      const shop: DomainFacts = { ...SHOP, email: { mx: ['shop.pelda.hu'], spf: null, dmarc: null, mxToApex: [], mxVia: { shop: ['shop.pelda.hu'] } } };
      const wanted: WantedRecord = { type: 'CNAME', name: 'shop', values: ['d1a2b3c4.vercel-dns-017.com.'] };
      expect(() => planRecords({ facts: shop, wanted: [wanted], existing: null })).toThrow(expect.objectContaining({
        message: m.srv_publish_dns_mail_on_host({ domain: 'pelda.hu', host: 'shop.pelda.hu' }),
        details: { reason: 'mail_on_apex', domain: 'pelda.hu', name: 'shop', host: 'shop.pelda.hu', type: 'CNAME' },
      }));
      const other: DomainFacts = { ...SHOP, email: { mx: ['pelda.hu'], spf: null, dmarc: null, mxToApex: ['pelda.hu'] } };
      expect(planRecords({ facts: other, wanted: [wanted], existing: null })).toMatchObject([{ action: 'add', name: 'shop' }]);
    });

    it('a name already as Vercel wants it changes nothing, so nothing is refused; the apex is still told apart from www', () => {
      const set = emailOf({ mx: ['www.pelda.hu'], mxVia: { www: ['www.pelda.hu'] } });
      const atVercel: DomainFacts = { ...set, web: { ...set.web, www: { a: [], cname: 'd1a2b3c4.vercel-dns-017.com' } } };
      expect(planRecords({ facts: atVercel, wanted: [WWW_CNAME], existing: null })).toMatchObject([{ action: 'keep', name: 'www' }]);
      // The apex carrying mail does not stop www from being set.
      const apexMail = emailOf({ mx: ['pelda.hu'], mxToApex: ['pelda.hu'] });
      expect(planRecords({ facts: apexMail, wanted: [WWW_CNAME], existing: null })).toMatchObject([{ action: 'replace', name: 'www' }]);
    });
  });

  it('a normal MX (to a mail host) changes nothing; the apex kept as it is (www the address) plans www alone', () => {
    expect(mailViaApex(APEX, EMAIL_ZONE)).toEqual([]);
    expect(planRecords({ facts: APEX, wanted: [APEX_A, WWW_CNAME], existing: EMAIL_ZONE })).toHaveLength(2);
    expect(planRecords({ facts: CPANEL, wanted: [WWW_CNAME], existing: null })).toEqual([
      { action: 'add', type: 'CNAME', name: 'www', value: 'd1a2b3c4.vercel-dns-017.com.', ttl: 3600, current: [] },
    ]);
    // An apex already as Vercel wants it changes nothing, so nothing is refused.
    const set: DomainFacts = { ...CPANEL, web: { ...CPANEL.web, a: ['216.198.79.1'] } };
    expect(planRecords({ facts: set, wanted: [APEX_A], existing: null })).toMatchObject([{ action: 'keep' }]);
  });
});

/**
 * The domain flow (Task 9, design §9.5, spec §4.2): one decision per screen, in the wizard's manner
 * (Back on the left, the primary on the right, the focus on the title, Return for the primary). The
 * name, what Orqestria found (the email records only as lines that stay), the connect plan, the
 * records (Vercel DNS: a plan; else the guide, one record per screen, checked one by one), and the
 * waiting screen with its three live lines. Also the run view of a domain run, which is never a publish.
 */
import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderDnsTable } from '../app/publish/dnsTable';
import { DomainFlow } from '../app/publish/domainFlow';
import { publishRoute } from '../app/publish/page';
import { RunView } from '../app/publish/runView';
import type { DomainBindingView, PlanNotice, PublishOverview, RunView as Run } from '../app/publish/types';
import { ApiError } from '../src/client/api';
import {
  aBinding, aConnectedBinding, aDnsPlan, aPlan, aRun, aRunView, aStep, aTarget, HASH, LOCALES, setLocale, settle, someFacts, stubClient,
} from './publishFixtures';

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mount(over: Record<string, unknown> = {}) {
  const client = stubClient({
    publishOverview: vi.fn(async (): Promise<PublishOverview> => ({ projectId: 'p1', targets: [aTarget()], domains: [] })),
    ...over,
  });
  const go = vi.fn();
  const flow = new DomainFlow({ client, go });
  document.body.append(flow.el);
  const el = flow.el;
  const title = () => el.querySelector<HTMLElement>('#pub-domain-title');
  const next = () => el.querySelector<HTMLButtonElement>('#pub-domain-next');
  const back = () => el.querySelector<HTMLButtonElement>('#pub-domain-back');
  const button = (label: string) => [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label);
  const input = () => el.querySelector<HTMLInputElement>('#pub-domain-name');
  return { client, go, flow, el, title, next, back, button, input };
}

const changed = (binding: DomainBindingView) => ({
  projectId: 'p1', type: 'domain.binding_changed', createdAt: '',
  payload: { bindingId: binding.id, targetId: binding.targetId, attachState: binding.attachState, dnsState: binding.dnsState, tlsState: binding.tlsState, couldNotCheck: false, https: [] },
});

describe('the domain flow: the name', () => {
  it('asks which domain should show the app, with the focus on the title and the primary on the right', async () => {
    const f = mount();
    await f.flow.showNew('p1', 'target-live', null);

    expect(f.title()!.textContent).toBe(m.publish_domain_name_title());
    expect(f.title()!.textContent).toBe('Which domain should show your app?');
    expect(document.activeElement).toBe(f.title());
    expect(f.el.querySelector(`label[for="pub-domain-name"]`)?.textContent).toBe(m.publish_domain_name_label());
    // One decision: one field, one primary. Back on the left, the primary on the right.
    expect(f.el.querySelectorAll('input')).toHaveLength(1);
    expect(f.el.querySelectorAll('[data-primary]')).toHaveLength(1);
    const order = [...f.el.querySelectorAll('.pub-wizard__foot button')].filter((b) => !(b as HTMLElement).hidden).map((b) => b.id);
    expect(order[0]).toBe('pub-domain-back');
    expect(order.at(-1)).toBe('pub-domain-next');
  });

  it('takes a pasted address as it is, and Return sends it; the next screen comes from the server’s answer', async () => {
    const f = mount({ createDomainBinding: vi.fn(async () => aBinding({ detection: 'pending', facts: null })) });
    await f.flow.showNew('p1', 'target-live', null);

    f.input()!.value = 'https://www.Pelda.HU/kosar';
    f.input()!.dispatchEvent(new Event('input', { bubbles: true }));
    f.input()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();

    expect(f.client.createDomainBinding).toHaveBeenCalledWith('target-live', 'https://www.Pelda.HU/kosar');
    // The route moves to the binding, so a reload does not add it again.
    expect(f.go).toHaveBeenCalledWith('#/publish/domains/bind-1/setup');
    expect(f.title()!.textContent).toBe(m.publish_domain_looking_title({ domain: 'pelda.hu' }));
    expect(document.activeElement).toBe(f.title());
  });

  it('a refused name shows the server’s own text under the field and keeps what was typed', async () => {
    const refusal = new ApiError(400, 'validation_error', 'This name only works on your own computer or network, not on the internet. Type a domain you have registered.', { reason: 'domain_refused', refusal: 'local_name' });
    const f = mount({ createDomainBinding: vi.fn(async () => { throw refusal; }) });
    await f.flow.showNew('p1', 'target-live', null);

    f.input()!.value = 'localhost';
    f.input()!.dispatchEvent(new Event('input', { bubbles: true }));
    f.next()!.click();
    await settle();

    const error = f.el.querySelector<HTMLElement>('#pub-domain-name-error')!;
    expect(error.textContent).toBe(refusal.message);
    expect(f.input()!.getAttribute('aria-describedby')).toContain('pub-domain-name-error');
    expect(f.input()!.getAttribute('aria-invalid')).toBe('true');
    expect(f.input()!.value).toBe('localhost');
    expect(f.go).not.toHaveBeenCalled();
  });

  it('a name nobody answers for shows the not-found text under the field (Ruling 4); one that could not be checked offers Check Again', async () => {
    const notFound = new ApiError(400, 'validation_error', "We couldn't find nincsilyen.hu on the internet.", { reason: 'domain_not_found' });
    const couldNot = new ApiError(409, 'conflict', 'Orqestria could not ask the nameservers of www.pelda.hu just now. Choose Check Again in a moment.', { reason: 'domain_could_not_check' });
    const create = vi.fn<(targetId: string, domain: string) => Promise<DomainBindingView>>()
      .mockRejectedValueOnce(notFound).mockRejectedValueOnce(couldNot).mockResolvedValueOnce(aBinding());
    const f = mount({ createDomainBinding: create });
    await f.flow.showNew('p1', 'target-live', null);

    f.input()!.value = 'nincsilyen.hu';
    f.input()!.dispatchEvent(new Event('input', { bubbles: true }));
    f.next()!.click();
    await settle();
    expect(f.el.querySelector('#pub-domain-name-error')!.textContent).toBe(notFound.message);
    expect(f.input()!.value).toBe('nincsilyen.hu');
    expect(f.button(m.publish_action_check_again())).toBeUndefined();

    f.input()!.value = 'www.pelda.hu';
    f.input()!.dispatchEvent(new Event('input', { bubbles: true }));
    f.next()!.click();
    await settle();
    expect(f.el.querySelector('#pub-domain-name-error')!.textContent).toBe(couldNot.message);
    f.button(m.publish_action_check_again())!.click();
    await settle();
    expect(create).toHaveBeenLastCalledWith('target-live', 'www.pelda.hu');
    expect(f.go).toHaveBeenCalledWith('#/publish/domains/bind-1/setup');
  });

  it('opened with a name (Connect pelda.hu after the first publish) it posts it at once and goes on to what was found', async () => {
    const f = mount({ createDomainBinding: vi.fn(async () => aBinding()) });
    await f.flow.showNew('p1', 'target-live', 'pelda.hu');
    await settle();

    expect(f.client.createDomainBinding).toHaveBeenCalledWith('target-live', 'pelda.hu');
    expect(f.title()!.textContent).toBe(m.publish_domain_found_title());
  });
});

describe('the domain flow: what Orqestria found', () => {
  it('names the registrar (or Not known), the DNS host and the web records it has now, from the server’s answer', async () => {
    const f = mount({ domainBinding: vi.fn(async () => aBinding()) });
    await f.flow.showBinding('p1', 'bind-1');

    expect(f.title()!.textContent).toBe(m.publish_domain_found_title());
    expect(document.activeElement).toBe(f.title());
    const facts = f.el.querySelector<HTMLElement>('.pub-domain__facts')!;
    expect(facts.querySelector('.pub-domain__registrar')?.textContent).toContain(m.publish_domain_not_known());
    expect(facts.querySelector('.pub-domain__dns-host')?.textContent).toContain('Rackhost');
    const web = facts.querySelector<HTMLElement>('.pub-domain__web')!;
    expect(web.textContent).toContain('185.10.10.10');
    expect(web.textContent).toContain('pelda.hu.');
    // A registrar RDAP names, and a DNS host it does not: the nameservers as they are.
    const named = mount({ domainBinding: vi.fn(async () => aBinding({ facts: someFacts({ registrar: { name: 'Gandi', expiresAt: '2027-03-01T00:00:00Z', source: 'rdap' }, dnsHost: { name: null, vercel: false } }) })) });
    await named.flow.showBinding('p1', 'bind-1');
    expect(named.el.querySelector('.pub-domain__registrar')?.textContent).toContain('Gandi');
    expect(named.el.querySelector('.pub-domain__dns-host')?.textContent).toContain('ns1.rackhost.hu');
  });

  it('says the email records stay as they are, lists the MX, SPF and DMARC found, and offers nothing that could change them (Review Focus 1)', async () => {
    const f = mount({ domainBinding: vi.fn(async () => aBinding()) });
    await f.flow.showBinding('p1', 'bind-1');

    const email = f.el.querySelector<HTMLElement>('.pub-domain__email')!;
    expect(email.textContent).toContain(m.publish_domain_email_stay());
    expect(email.textContent).toContain('Your email records stay as they are');
    for (const value of ['mx1.pelda.hu', 'mx2.pelda.hu', 'v=spf1 include:_spf.google.com ~all', 'v=DMARC1; p=none']) expect(email.textContent).toContain(value);
    expect(email.querySelectorAll('li')).toHaveLength(4);
    for (const line of email.querySelectorAll('li')) expect(line.textContent).toContain(m.publish_domain_stays());
    // Lines, never a control.
    expect(email.querySelectorAll('input, button, select, textarea, a')).toHaveLength(0);
  });

  it('a domain whose detection is still running says so, and the facts come with domain.binding_changed', async () => {
    vi.useFakeTimers();
    const binding = vi.fn<() => Promise<DomainBindingView>>().mockResolvedValueOnce(aBinding({ detection: 'pending', facts: null })).mockResolvedValue(aBinding());
    const f = mount({ domainBinding: binding });
    await f.flow.showBinding('p1', 'bind-1');
    expect(f.title()!.textContent).toBe(m.publish_domain_looking_title({ domain: 'pelda.hu' }));
    expect(f.el.querySelector('[role="status"]')?.textContent).toContain(m.publish_domain_looking_status({ domain: 'pelda.hu' }));
    expect(f.next()).toBeNull();

    f.flow.onEvent(changed(aBinding()));
    await vi.advanceTimersByTimeAsync(500);
    expect(f.title()!.textContent).toBe(m.publish_domain_found_title());
  });

  it('a domain whose nameservers could not be asked offers Check Again on that screen (Ruling 4)', async () => {
    const f = mount({
      domainBinding: vi.fn(async () => aBinding({ detection: 'could_not_check', facts: null })),
      checkDomainBinding: vi.fn(async () => aBinding({ detection: 'pending', facts: null })),
    });
    await f.flow.showBinding('p1', 'bind-1');
    expect(f.title()!.textContent).toBe(m.publish_domain_could_not_check_title({ domain: 'pelda.hu' }));
    expect(f.next()!.textContent).toBe(m.publish_action_check_again());
    f.next()!.click();
    await settle();
    expect(f.client.checkDomainBinding).toHaveBeenCalledWith('bind-1');
    expect(f.title()!.textContent).toBe(m.publish_domain_looking_title({ domain: 'pelda.hu' }));
  });

  it('for an apex, asks which address visitors see: the apex with www redirecting to it, by default', async () => {
    const f = mount({ domainBinding: vi.fn(async () => aBinding()), createDomainPlan: vi.fn(async () => aDnsPlan('connect')) });
    await f.flow.showBinding('p1', 'bind-1');

    const radios = [...f.el.querySelectorAll<HTMLInputElement>('input[type=radio]')];
    expect(radios).toHaveLength(2);
    const labels = radios.map((radio) => f.el.querySelector(`label[for="${radio.id}"]`)?.textContent);
    expect(labels).toEqual([
      m.publish_domain_www_apex({ apex: 'pelda.hu', www: 'www.pelda.hu' }),
      m.publish_domain_www_www({ apex: 'pelda.hu', www: 'www.pelda.hu' }),
    ]);
    expect(labels[0]).toBe('Use pelda.hu, with www.pelda.hu redirecting to it');
    expect(radios[0]!.checked).toBe(true);

    f.next()!.click();
    await settle();
    // The address goes with the connect plan (Ruling 16).
    expect(f.client.createDomainPlan).toHaveBeenCalledWith('bind-1', 'connect', 'to_apex');
  });

  it('the www choice goes with the connect plan; connecting a second domain never takes the primary (Ruling 16)', async () => {
    const f = mount({
      domainBinding: vi.fn(async () => aBinding({ primary: false })),
      createDomainPlan: vi.fn(async () => aDnsPlan('connect')),
    });
    await f.flow.showBinding('p1', 'bind-1');

    const www = [...f.el.querySelectorAll<HTMLInputElement>('input[type=radio]')][1]!;
    www.click();
    www.dispatchEvent(new Event('change', { bubbles: true }));
    f.next()!.click();
    await settle();

    expect(f.client.makeDomainPrimary).not.toHaveBeenCalled();
    expect(f.client.createDomainPlan).toHaveBeenCalledWith('bind-1', 'connect', 'to_www');
    expect(f.title()!.textContent).toBe(m.publish_domain_connect_title({ domain: 'pelda.hu' }));
    // A plan made again on this screen (Try Again) keeps the choice.
    expect(f.client.createDomainPlan).toHaveBeenCalledTimes(1);
  });

  it('a subdomain is connected alone: no www choice, and no mode with its plan', async () => {
    const f = mount({
      domainBinding: vi.fn(async () => aBinding({ host: 'shop.pelda.hu', name: 'shop.pelda.hu', kind: 'subdomain', hosts: ['shop.pelda.hu'], address: 'shop.pelda.hu', wwwMode: 'none', facts: someFacts({ host: 'shop.pelda.hu', kind: 'subdomain', web: { a: [], aaaa: [], cname: null } }) })),
      createDomainPlan: vi.fn(async () => aDnsPlan('connect')),
    });
    await f.flow.showBinding('p1', 'bind-1');
    expect(f.el.querySelectorAll('input[type=radio]')).toHaveLength(0);
    f.next()!.click();
    await settle();
    expect(f.client.createDomainPlan).toHaveBeenCalledWith('bind-1', 'connect');
    expect(vi.mocked(f.client.createDomainPlan).mock.calls[0]).toHaveLength(2);
  });
});

describe('the domain flow: the connect plan and the records', () => {
  it('shows the connect plan, and its approval approves exactly that plan and opens the run view', async () => {
    const f = mount({
      domainBinding: vi.fn(async () => aBinding()),
      createDomainPlan: vi.fn(async () => aDnsPlan('connect')),
      approvePublishPlan: vi.fn(async () => ({})),
      startPublishRun: vi.fn(async () => aRun({ id: 'run-9', planId: 'plan-connect', state: 'running' })),
    });
    await f.flow.showBinding('p1', 'bind-1');
    f.next()!.click();
    await settle();

    expect(f.title()!.textContent).toBe(m.publish_domain_connect_title({ domain: 'pelda.hu' }));
    expect(document.activeElement).toBe(f.title());
    const plan = f.el.querySelector<HTMLElement>('.pub-plan')!;
    expect(plan.textContent).toContain(m.publish_resource_vercel_domain_create({ name: 'www.pelda.hu' }));
    // A domain plan is no publish: no version, no database, no "Before you can publish".
    expect(plan.textContent).not.toContain(m.publish_card_version());
    expect(plan.textContent).not.toContain(m.publish_plan_database());
    // Return never approves a plan (Ruling 90): there is no footer primary on this screen.
    expect(f.next()).toBeNull();
    const approve = plan.querySelector<HTMLButtonElement>('.pub-plan__approve')!;
    expect(approve.textContent).toBe(m.publish_domain_connect_approve({ domain: 'pelda.hu' }));
    approve.click();
    await settle();

    expect(f.client.approvePublishPlan).toHaveBeenCalledWith('plan-connect', HASH);
    expect(f.client.startPublishRun).toHaveBeenCalledWith('plan-connect', HASH);
    expect(f.go).toHaveBeenCalledWith('#/publish/runs/run-9');
  });

  it('on Vercel DNS the records are a plan with its DNS table, approved and run', async () => {
    const changes = aConnectedBinding().changes;
    const f = mount({
      domainBinding: vi.fn(async () => aConnectedBinding({ automatic: true, facts: someFacts({ dnsHost: { name: 'Vercel', vercel: true }, nameservers: ['ns1.vercel-dns.com', 'ns2.vercel-dns.com'] }) })),
      createDomainPlan: vi.fn(async () => aDnsPlan('records', { dnsDiff: changes as unknown as [] })),
      approvePublishPlan: vi.fn(async () => ({})),
      startPublishRun: vi.fn(async () => aRun({ id: 'run-10', state: 'running' })),
    });
    await f.flow.showBinding('p1', 'bind-1');
    await settle();

    expect(f.client.createDomainPlan).toHaveBeenCalledWith('bind-1', 'records');
    expect(f.title()!.textContent).toBe(m.publish_domain_records_title({ domain: 'pelda.hu' }));
    const table = f.el.querySelector<HTMLTableElement>('table.pub-dns-table')!;
    expect(table.textContent).toContain('76.76.21.21');
    expect(table.textContent).toContain('185.10.10.10');
    // The email records are lines that stay.
    expect(table.textContent).toContain('mx1.pelda.hu');
    f.el.querySelector<HTMLButtonElement>('.pub-plan__approve')!.click();
    await settle();
    expect(f.client.startPublishRun).toHaveBeenCalledWith('plan-records', HASH);
    expect(f.go).toHaveBeenCalledWith('#/publish/runs/run-10');
  });

  it('elsewhere the guide walks through every record, the ownership TXT first, and checks each one with verify', async () => {
    let current = aConnectedBinding();
    const checkedOk = (index: number, checkedAt: string): DomainBindingView => ({
      ...current,
      check: {
        ...current.check, checkedAt,
        records: current.records.map((wanted, at) => ({ wanted, authoritative: at <= index ? wanted.values : [], public: [at <= index ? wanted.values : [], at <= index ? wanted.values : []], ok: at <= index, state: at <= index ? 'ok' as const : 'missing' as const, unwanted: [] })),
      },
    });
    const f = mount({
      domainBinding: vi.fn(async () => current),
      checkDomainBinding: vi.fn(async () => current),
    });
    await f.flow.showBinding('p1', 'bind-1');

    // The ownership TXT comes first, at the DNS host it names.
    expect(f.title()!.textContent).toBe(m.publish_domain_guide_title_ownership({ domain: 'pelda.hu' }));
    const field = (label: string) => [...f.el.querySelectorAll('.pub-copy')].find((copy) => copy.querySelector('label')?.textContent === label)?.querySelector('input')?.value;
    expect(field(m.publish_domain_guide_type())).toBe('TXT');
    expect(field(m.publish_domain_guide_name())).toBe('_vercel');
    expect(field(m.publish_domain_guide_value())).toBe('vc-domain-verify=pelda.hu,abc123');
    expect(field(m.publish_domain_guide_ttl())).toBe('3600');
    expect(f.el.textContent).toContain('Rackhost');
    expect(f.el.textContent).toContain(m.publish_domain_guide_count({ n: 1, count: 3 }));

    for (const [index, at] of [[0, '2026-10-22T09:12:00.000Z'], [1, '2026-10-22T09:13:00.000Z'], [2, '2026-10-22T09:14:00.000Z']] as const) {
      expect(f.next()!.textContent).toBe(m.publish_domain_guide_check());
      f.next()!.click();
      await settle();
      expect(f.client.checkDomainBinding).toHaveBeenCalledTimes(index + 1);
      // The check runs on the server; its answer comes with the event.
      current = checkedOk(index, at);
      f.flow.onEvent(changed(current));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await settle();
      expect(f.el.querySelector('.pub-guide__result')?.textContent).toBe(m.publish_domain_record_ok());
      expect(f.next()!.textContent).toBe(index < 2 ? m.publish_domain_guide_next() : m.publish_wizard_continue());
      f.next()!.click();
      await settle();
      if (index === 0) expect(f.title()!.textContent).toBe(m.publish_domain_guide_title_replace({ host: 'Rackhost' }));
    }
    // After the last record: the waiting screen.
    expect(f.title()!.textContent).toBe(m.publish_domain_waiting_title({ domain: 'pelda.hu' }));
  });

  it('a replace record says which value it replaces', async () => {
    const binding = aConnectedBinding({ ownership: null, records: aConnectedBinding().records.slice(1), changes: aConnectedBinding().changes.slice(1) });
    const f = mount({ domainBinding: vi.fn(async () => binding) });
    await f.flow.showBinding('p1', 'bind-1');

    expect(f.el.querySelector('.pub-guide__replaces')?.textContent).toBe(m.publish_domain_guide_replaces({ values: '185.10.10.10' }));
    expect(f.el.querySelector('.pub-guide__replaces')?.textContent).toContain('185.10.10.10');
  });

  it('a record checked at its own nameservers with another value says what they answer', async () => {
    const start = aConnectedBinding({ ownership: null, records: aConnectedBinding().records.slice(1, 2), changes: aConnectedBinding().changes.slice(1, 2) });
    let current = start;
    const f = mount({ domainBinding: vi.fn(async () => current), checkDomainBinding: vi.fn(async () => current) });
    await f.flow.showBinding('p1', 'bind-1');
    f.next()!.click();
    await settle();
    current = { ...start, dnsState: 'wrong', check: { ...start.check, checkedAt: '2026-10-22T09:12:00.000Z', records: [{ wanted: start.records[0]!, authoritative: ['185.10.10.10'], public: [['185.10.10.10'], ['185.10.10.10']], ok: false, state: 'wrong', unwanted: ['185.10.10.10'] }] } };
    f.flow.onEvent(changed(current));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await settle();
    expect(f.el.querySelector('.pub-guide__result')?.textContent).toBe(m.publish_domain_record_wrong({ values: '185.10.10.10' }));
    // The person can still go on.
    expect(f.button(m.publish_wizard_continue())).toBeDefined();
  });

  it('the whole DNS plan opens before the first record: every change, and MX and SPF as lines that stay as they are (spec §4.2)', async () => {
    const f = mount({ domainBinding: vi.fn(async () => aConnectedBinding()) });
    await f.flow.showBinding('p1', 'bind-1');

    f.button(m.publish_domain_guide_whole_plan())!.click();
    await settle();
    expect(f.title()!.textContent).toBe(m.publish_domain_table_title({ domain: 'pelda.hu' }));
    expect(document.activeElement).toBe(f.title());
    const table = f.el.querySelector<HTMLTableElement>('table.pub-dns-table')!;
    const rows = [...table.querySelectorAll('tbody tr')].map((row) => row.textContent ?? '');
    expect(rows.some((row) => row.includes(m.publish_domain_change_add()) && row.includes('vc-domain-verify=pelda.hu,abc123'))).toBe(true);
    expect(rows.some((row) => row.includes(m.publish_domain_change_replace()) && row.includes('76.76.21.21') && row.includes('185.10.10.10'))).toBe(true);
    const stays = rows.filter((row) => row.includes(m.publish_domain_stays()));
    expect(stays.some((row) => row.includes('MX') && row.includes('mx1.pelda.hu'))).toBe(true);
    expect(stays.some((row) => row.includes('v=spf1 include:_spf.google.com ~all'))).toBe(true);
    expect(stays.some((row) => row.includes('v=DMARC1; p=none'))).toBe(true);
    expect(table.querySelectorAll('input, button, select')).toHaveLength(0);
    // Back returns to the first record.
    f.back()!.click();
    await settle();
    expect(f.title()!.textContent).toBe(m.publish_domain_guide_title_ownership({ domain: 'pelda.hu' }));
  });

  it('a protected record in the way stops the guide with its words', async () => {
    const f = mount({ domainBinding: vi.fn(async () => aConnectedBinding({ changes: [], refused: { type: 'CNAME', name: 'www' } })) });
    await f.flow.showBinding('p1', 'bind-1');
    expect(f.el.textContent).toContain(m.publish_notice_dns_protected_record({ type: 'CNAME', name: 'www' }));
    expect(f.button(m.publish_domain_guide_check())).toBeUndefined();
  });
});

describe('the domain flow: waiting', () => {
  const waiting = (over: Partial<DomainBindingView> = {}) => aConnectedBinding({ dnsState: 'propagating', ...over });

  it('shows three live lines, each with its own state, and Check Again; it can be closed and the watch goes on', async () => {
    const f = mount({ domainBinding: vi.fn(async () => waiting()), checkDomainBinding: vi.fn(async () => waiting()) });
    await f.flow.showBinding('p1', 'bind-1');

    expect(f.title()!.textContent).toBe(m.publish_domain_waiting_title({ domain: 'pelda.hu' }));
    expect(f.el.textContent).toContain(m.publish_domain_waiting_body());
    const lines = [...f.el.querySelectorAll<HTMLElement>('.pub-domain-lines > li')];
    expect(lines).toHaveLength(3);
    expect(lines.map((line) => line.querySelector('.pub-domain-lines__label')?.textContent)).toEqual([
      m.publish_domain_line_dns(), m.publish_domain_line_public(), m.publish_domain_line_https(),
    ]);
    expect(lines.map((line) => line.dataset.state)).toEqual(['ok', 'pending', 'waiting']);
    expect(f.el.querySelector('.pub-domain-lines')?.closest('[aria-live="polite"]')).not.toBeNull();
    f.next()!.click();
    await settle();
    expect(f.next()!.textContent).toBe(m.publish_action_check_again());
    expect(f.client.checkDomainBinding).toHaveBeenCalledWith('bind-1');
    f.button(m.common_close())!.click();
    expect(f.go).toHaveBeenCalledWith('#/publish');
  });

  it('updates its lines in place on a domain.binding_changed event', async () => {
    vi.useFakeTimers();
    const read = vi.fn<() => Promise<DomainBindingView>>().mockResolvedValueOnce(waiting())
      .mockResolvedValue(waiting({ dnsState: 'ok', tlsState: 'pending', check: { ...waiting().check, https: [{ host: 'pelda.hu', state: 'pending', code: 'no_certificate' }] } }));
    const f = mount({ domainBinding: read });
    await f.flow.showBinding('p1', 'bind-1');
    const title = f.title();

    // Another binding's event changes nothing.
    f.flow.onEvent({ ...changed(waiting()), payload: { ...changed(waiting()).payload, bindingId: 'bind-other' } });
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(1);

    f.flow.onEvent(changed(waiting({ dnsState: 'ok' })));
    await vi.advanceTimersByTimeAsync(500);
    const lines = [...f.el.querySelectorAll<HTMLElement>('.pub-domain-lines > li')];
    expect(lines.map((line) => line.dataset.state)).toEqual(['ok', 'ok', 'pending']);
    expect(lines[2]!.textContent).toContain(m.publish_domain_tls_pending());
    // In place: the same screen, the focus where it was.
    expect(f.title()).toBe(title);
  });

  it('says when the domain works, with its address', async () => {
    const f = mount({ domainBinding: vi.fn(async () => waiting({ dnsState: 'ok', tlsState: 'ok' })) });
    await f.flow.showBinding('p1', 'bind-1');
    expect(f.title()!.textContent).toBe(m.publish_domain_ready_title({ domain: 'pelda.hu' }));
    expect([...f.el.querySelectorAll<HTMLElement>('.pub-domain-lines > li')].map((line) => line.dataset.state)).toEqual(['ok', 'ok', 'ok']);
  });

  it('a domain whose change still runs points to its run', async () => {
    const f = mount({ domainBinding: vi.fn(async () => aBinding({ activeRunId: 'run-9' })) });
    await f.flow.showBinding('p1', 'bind-1');
    expect(f.title()!.textContent).toBe(m.publish_domain_busy_title({ domain: 'pelda.hu' }));
    f.next()!.click();
    expect(f.go).toHaveBeenCalledWith('#/publish/runs/run-9');
  });
});

describe('the domain flow in every language', () => {
  it('no text contains the word Deploy, on any screen', async () => {
    for (const locale of LOCALES) {
      setLocale(locale);
      for (const binding of [
        aBinding(), aBinding({ detection: 'pending', facts: null }), aBinding({ detection: 'could_not_check', facts: null }),
        aConnectedBinding(), aConnectedBinding({ dnsState: 'propagating' }), aConnectedBinding({ dnsState: 'ok', tlsState: 'failed', check: { ...aConnectedBinding().check, https: [{ host: 'pelda.hu', state: 'failed', code: 'name_mismatch' }] } }),
        aBinding({ activeRunId: 'run-9' }),
      ]) {
        const f = mount({ domainBinding: vi.fn(async () => binding), createDomainPlan: vi.fn(async () => aDnsPlan('connect')) });
        await f.flow.showBinding('p1', 'bind-1');
        await settle();
        expect(f.el.textContent, `${locale} ${binding.detection} ${binding.dnsState}`).not.toMatch(/deploy/i);
        expect(f.title()?.textContent?.trim(), locale).not.toBe('');
        f.el.remove();
      }
      const named = mount();
      await named.flow.showNew('p1', 'target-live', null);
      expect(named.el.textContent, locale).not.toMatch(/deploy/i);
      named.el.remove();
    }
  });
});

describe('the domain routes', () => {
  it('reads the domain hashes', () => {
    expect(publishRoute('domains/new/target-live')).toEqual({ kind: 'domain-new', targetId: 'target-live', name: null });
    expect(publishRoute('domains/new/target-live/p%C3%A9lda.hu')).toEqual({ kind: 'domain-new', targetId: 'target-live', name: 'példa.hu' });
    expect(publishRoute('domains/bind-1/setup')).toEqual({ kind: 'domain-setup', bindingId: 'bind-1' });
    expect(publishRoute('domains/bind-1')).toEqual({ kind: 'domain', bindingId: 'bind-1' });
    expect(publishRoute('domains/target/target-live')).toEqual({ kind: 'domains', targetId: 'target-live' });
  });
});

// ------------------------------------------------------------------ the run view of a domain run (Ruling for Task 9)

describe('a domain run in the run view', () => {
  const dnsRun = (over: Partial<Run> = {}): Run => aRunView({
    id: 'run-9', planId: 'plan-connect', kind: 'dns', subject: { bindingId: 'bind-1', action: 'connect' }, releaseId: null,
    steps: [
      aStep({ runId: 'run-9', key: 'vercel.domain_add', kind: 'domain_dns', effect: 'remote', position: 0 }),
      aStep({ runId: 'run-9', key: 'vercel.domain_redirect', kind: 'domain_dns', effect: 'remote', position: 1 }),
      aStep({ runId: 'run-9', key: 'vercel.domain_records', kind: 'domain_dns', position: 2 }),
    ],
    ...over,
  });

  function mountRun(run: Run, over: Record<string, unknown> = {}, overview?: PublishOverview) {
    const client = stubClient({
      publishRun: vi.fn(async () => run),
      publishPlan: vi.fn(async () => aDnsPlan(run.subject?.action ?? 'connect')),
      publishOverview: vi.fn(async () => overview ?? { projectId: 'p1', targets: [aTarget()], domains: [aConnectedBinding()] }),
      domainBinding: vi.fn(async () => aConnectedBinding()),
      ...over,
    });
    const go = vi.fn();
    const view = new RunView({ client, go, projectId: () => 'p1' });
    document.body.append(view.el);
    return { client, go, view, el: view.el };
  }

  it('is titled by what it does and the domain, never as a publish', async () => {
    const titles: Array<[Run['subject'], string]> = [
      [{ bindingId: 'bind-1', action: 'connect' }, m.publish_run_heading_connect({ domain: 'pelda.hu' })],
      [{ bindingId: 'bind-1', action: 'records' }, m.publish_run_heading_records({ domain: 'pelda.hu' })],
      [{ bindingId: 'bind-1', action: 'redirect' }, m.publish_run_heading_redirect({ domain: 'pelda.hu' })],
      [{ bindingId: 'bind-1', action: 'disconnect' }, m.publish_run_heading_disconnect({ domain: 'pelda.hu' })],
    ];
    expect(titles[0]![1]).toBe('Connecting pelda.hu');
    for (const [subject, title] of titles) {
      const r = mountRun(dnsRun({ subject }));
      await r.view.show('run-9');
      await settle();
      expect(r.el.querySelector('#pub-run-title')?.textContent).toBe(title);
      expect(r.el.querySelector('.pub-state')?.textContent).not.toBe(m.publish_run_state_succeeded());
      expect(r.el.textContent).not.toContain(m.publish_run_heading_publish({ environment: m.publish_env_live() }));
      r.el.remove();
    }
  });

  it('its result shows the domain’s states and the way on, not the App and Version lines', async () => {
    const r = mountRun(dnsRun());
    await r.view.show('run-9');
    await settle();

    const summary = r.el.querySelector<HTMLElement>('.pub-run__summary')!;
    expect(summary.querySelector('.pub-run__app')).toBeNull();
    expect(summary.textContent).not.toContain(m.publish_card_version());
    expect(summary.querySelectorAll('.pub-domain-states > li')).toHaveLength(3);
    [...summary.querySelectorAll('button')].find((b) => b.textContent === m.publish_wizard_continue())!.click();
    expect(r.go).toHaveBeenCalledWith('#/publish/domains/bind-1/setup');
  });

  it('Try Again makes the same domain plan for the same binding, never a publish plan', async () => {
    const failed = dnsRun({ state: 'failed', steps: [aStep({ runId: 'run-9', key: 'vercel.domain_add', kind: 'domain_dns', state: 'failed', error: { reason: 'network' } })] });
    const r = mountRun(failed, { createDomainPlan: vi.fn(async () => aDnsPlan('connect', { id: 'plan-again' })) });
    await r.view.show('run-9');
    await settle();

    [...r.el.querySelectorAll('button')].find((b) => b.textContent === m.publish_action_try_again())!.click();
    await settle();
    expect(r.client.createDomainPlan).toHaveBeenCalledWith('bind-1', 'connect');
    expect(r.client.createPublishPlan).not.toHaveBeenCalled();
    expect(r.el.querySelector('.pub-panel h2')?.textContent).toBe(m.publish_run_heading_connect({ domain: 'pelda.hu' }));
  });

  it('after the first Live publish went through, it offers to connect the domain the wizard was given', async () => {
    const published = aRunView({ kind: 'publish', subject: null });
    const overview: PublishOverview = { projectId: 'p1', targets: [aTarget({ domainName: 'pelda.hu' })], domains: [] };
    const r = mountRun(published, { publishPlan: vi.fn(async () => aPlan()) }, overview);
    await r.view.show('run-1');
    await settle();

    const connect = [...r.el.querySelectorAll('button')].find((b) => b.textContent === m.publish_domain_connect_button({ domain: 'pelda.hu' }))!;
    expect(connect).toBeDefined();
    connect.click();
    expect(r.go).toHaveBeenCalledWith('#/publish/domains/new/target-live/pelda.hu');

    // Once it is connected (a binding of the target), the offer goes.
    const done = mountRun(published, { publishPlan: vi.fn(async () => aPlan()) }, { ...overview, domains: [aBinding()] });
    await done.view.show('run-1');
    await settle();
    expect([...done.el.querySelectorAll('button')].some((b) => b.textContent === m.publish_domain_connect_button({ domain: 'pelda.hu' }))).toBe(false);
  });
});

describe('the guide holds its records while the domain is checked (review)', () => {
  it('a record that turns "already set" after a check stays on screen with its result: the guide does not skip under the person', async () => {
    const start = aConnectedBinding();
    let current = start;
    const f = mount({ domainBinding: vi.fn(async () => current), checkDomainBinding: vi.fn(async () => current) });
    await f.flow.showBinding('p1', 'bind-1');
    // On to the A record (the second).
    f.next()!.click();
    await settle();
    current = { ...start, check: { ...start.check, checkedAt: '2026-10-22T09:12:00.000Z', records: start.records.map((wanted, at) => ({ wanted, authoritative: at === 0 ? wanted.values : [], public: [[], []], ok: false, state: at === 0 ? 'propagating' as const : 'missing' as const, unwanted: [] })) } };
    f.flow.onEvent(changed(current));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await settle();
    f.button(m.publish_domain_guide_next())!.click();
    await settle();
    expect(f.title()!.textContent).toBe(m.publish_domain_guide_title_replace({ host: 'Rackhost' }));

    f.next()!.click();
    await settle();
    // The check looked the domain up again: the A is set now, so the server lists it as kept.
    current = {
      ...start,
      changes: start.changes.map((change, at) => (at === 1 ? { ...change, action: 'keep' as const, current: ['76.76.21.21'] } : change)),
      check: { ...start.check, checkedAt: '2026-10-22T09:13:00.000Z', records: start.records.map((wanted, at) => ({ wanted, authoritative: at <= 1 ? wanted.values : [], public: [at <= 1 ? wanted.values : [], at <= 1 ? wanted.values : []], ok: at <= 1, state: at <= 1 ? 'ok' as const : 'missing' as const, unwanted: [] })) },
    };
    f.flow.onEvent(changed(current));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await settle();

    const field = (label: string) => [...f.el.querySelectorAll('.pub-copy')].find((copy) => copy.querySelector('label')?.textContent === label)?.querySelector('input')?.value;
    expect(field(m.publish_domain_guide_value())).toBe('76.76.21.21');
    expect(f.el.querySelector('.pub-guide__result')?.textContent).toBe(m.publish_domain_record_ok());
    expect(f.el.textContent).toContain(m.publish_domain_guide_count({ n: 2, count: 3 }));
  });

  it('a domain another account has: the guide shows the ownership TXT, and once it is seen the domain is connected again', async () => {
    vi.useFakeTimers();
    const txtOnly = aConnectedBinding({
      attachState: 'not_attached', records: aConnectedBinding().records.slice(0, 1), changes: aConnectedBinding().changes.slice(0, 1),
      lastChange: { action: 'connect', outcome: 'succeeded', reason: null },
    });
    const read = vi.fn<() => Promise<DomainBindingView>>().mockResolvedValueOnce(txtOnly).mockResolvedValue({ ...txtOnly, dnsState: 'ok' });
    const f = mount({ domainBinding: read, createDomainPlan: vi.fn(async () => aDnsPlan('connect')) });
    await f.flow.showBinding('p1', 'bind-1');
    expect(f.title()!.textContent).toBe(m.publish_domain_guide_title_ownership({ domain: 'pelda.hu' }));
    // Vercel DNS or not, the TXT of another account's domain is set by hand.
    const automatic = mount({ domainBinding: vi.fn(async () => ({ ...txtOnly, automatic: true })) });
    await automatic.flow.showBinding('p1', 'bind-1');
    expect(automatic.title()!.textContent).toBe(m.publish_domain_guide_title_ownership({ domain: 'pelda.hu' }));
    automatic.el.remove();

    f.flow.onEvent(changed({ ...txtOnly, dnsState: 'ok' }));
    await vi.advanceTimersByTimeAsync(500);
    // The TXT is seen: on to connecting it again.
    expect(f.title()!.textContent).toBe(m.publish_domain_found_title());
  });
});

describe('a check that takes longer than the guide waits (review, Minor 1)', () => {
  it('says it is still checking, lets the person check again, and shows the result when it comes', async () => {
    vi.useFakeTimers();
    let binding = aConnectedBinding();
    const f = mount({ domainBinding: vi.fn(async () => binding), checkDomainBinding: vi.fn(async () => binding) });
    await f.flow.showBinding('p1', 'bind-1');
    f.next()!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.next()!.disabled).toBe(true);
    expect(f.el.querySelector('.pub-guide__checking')).not.toBeNull();

    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.next()!.disabled).toBe(false);
    expect(f.next()!.textContent).toBe(m.publish_domain_guide_check());
    expect(f.el.querySelector('.pub-guide__live')?.textContent).toContain(m.publish_domain_guide_still_checking());
    expect(f.el.textContent).not.toContain(m.publish_domain_record_could_not_check());

    // The check ends later: its result is shown.
    binding = { ...binding, check: { ...binding.check, checkedAt: '2026-10-22T09:20:00.000Z', records: binding.records.map((wanted, at) => ({ wanted, authoritative: at === 0 ? wanted.values : [], public: [[], []], ok: false, state: at === 0 ? 'propagating' as const : 'missing' as const, unwanted: [] })) } };
    f.flow.onEvent(changed(binding));
    await vi.advanceTimersByTimeAsync(500);
    expect(f.el.querySelector('.pub-guide__result')?.textContent).toBe(m.publish_domain_record_propagating());
  });
});

describe('fix round 1 of Tasks 9 and 10: the flow', () => {
  const withChecked = (binding: DomainBindingView, records: DomainBindingView['check']['records'], checkedAt = '2026-10-22T09:12:00.000Z'): DomainBindingView =>
    ({ ...binding, check: { ...binding.check, checkedAt, records } });

  it('an old A left beside the new one is wrong, naming the old value, as the server judged it (Important 3)', async () => {
    const start = aConnectedBinding({ ownership: null, records: aConnectedBinding().records.slice(1, 2), changes: aConnectedBinding().changes.slice(1, 2) });
    let current = start;
    const f = mount({ domainBinding: vi.fn(async () => current), checkDomainBinding: vi.fn(async () => current) });
    await f.flow.showBinding('p1', 'bind-1');
    f.next()!.click();
    await settle();
    current = withChecked({ ...start, dnsState: 'wrong' }, [{ wanted: start.records[0]!, authoritative: ['185.10.10.10', '76.76.21.21'], public: [['185.10.10.10'], ['185.10.10.10']], ok: false, state: 'wrong', unwanted: ['185.10.10.10'] }]);
    f.flow.onEvent(changed(current));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await settle();

    expect(f.el.querySelector('.pub-guide__result')?.textContent).toBe(m.publish_domain_record_unwanted({ values: '185.10.10.10' }));
    expect(f.el.querySelector('.pub-guide__result')?.textContent).toContain('185.10.10.10');
    // Not "set correctly": the person is not sent on as if it were done.
    expect(f.next()!.textContent).toBe(m.publish_domain_guide_check());
  });

  it('a TXT that is not there is missing, whatever else sits at its name (Important 3)', async () => {
    const start = aConnectedBinding();
    let current = start;
    const f = mount({ domainBinding: vi.fn(async () => current), checkDomainBinding: vi.fn(async () => current) });
    await f.flow.showBinding('p1', 'bind-1');
    f.next()!.click();
    await settle();
    current = withChecked(start, start.records.map((wanted) => ({ wanted, authoritative: wanted.type === 'TXT' ? ['vc-domain-verify=other.hu,9z'] : [], public: [[], []], ok: false, state: 'missing' as const, unwanted: [] })));
    f.flow.onEvent(changed(current));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await settle();
    expect(f.el.querySelector('.pub-guide__result')?.textContent).toBe(m.publish_domain_record_missing());
  });

  it('a name the detection could not find later goes back to the name with what the person typed (Minor 6)', async () => {
    vi.useFakeTimers();
    const pending = aBinding({ detection: 'pending', facts: null });
    const read = vi.fn<() => Promise<DomainBindingView>>().mockResolvedValue({ ...pending, detection: 'not_found', detachedAt: '2026-10-22T09:01:00.000Z' });
    const f = mount({ createDomainBinding: vi.fn(async () => pending), domainBinding: read });
    await f.flow.showNew('p1', 'target-live', null);
    f.input()!.value = 'https://Pelda.HU/';
    f.input()!.dispatchEvent(new Event('input', { bubbles: true }));
    f.next()!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.title()!.textContent).toBe(m.publish_domain_looking_title({ domain: 'pelda.hu' }));

    f.flow.onEvent(changed(pending));
    await vi.advanceTimersByTimeAsync(500);
    expect(f.title()!.textContent).toBe(m.publish_domain_name_title());
    expect(f.input()!.value).toBe('https://Pelda.HU/');
    expect(f.el.querySelector('#pub-domain-name-error')?.textContent).toBe(m.publish_domain_not_found({ domain: 'pelda.hu' }));
  });

  it('opened again with a name the environment already has, it opens that domain instead of adding it again (Minor 7)', async () => {
    const f = mount({
      publishOverview: vi.fn(async (): Promise<PublishOverview> => ({ projectId: 'p1', targets: [aTarget()], domains: [aBinding()] })),
      domainBinding: vi.fn(async () => aBinding()),
    });
    const replace = vi.spyOn(history, 'replaceState');
    await f.flow.showNew('p1', 'target-live', 'https://www.Pelda.HU/');
    await settle();
    expect(f.client.createDomainBinding).not.toHaveBeenCalled();
    // A redirect replaces the route (m9): browser Back from the setup leaves it.
    expect(replace).toHaveBeenCalledWith(null, '', '#/publish/domains/bind-1/setup');
    expect(f.go).not.toHaveBeenCalled();
    expect(f.title()!.textContent).toBe(m.publish_domain_found_title());
  });

  it('Check Again on the could-not-look-it-up screen says it is checking (Minor 9)', async () => {
    vi.useFakeTimers();
    const couldNot = aBinding({ detection: 'could_not_check', facts: null });
    const f = mount({ domainBinding: vi.fn(async () => couldNot), checkDomainBinding: vi.fn(async () => couldNot) });
    await f.flow.showBinding('p1', 'bind-1');
    f.next()!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.client.checkDomainBinding).toHaveBeenCalledWith('bind-1');
    expect(f.el.querySelector('.pub-pane [role="status"]')?.textContent).toContain(m.publish_domain_checking_again());
    expect(f.next()!.disabled).toBe(true);
    // Still no answer after a while: the person can ask again.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.next()!.disabled).toBe(false);
  });
});

describe('fix round 1 of Tasks 9 and 10: the run view of a domain run', () => {
  const dnsRunView = (over: Partial<Run> = {}): Run => aRunView({
    id: 'run-9', planId: 'plan-redirect', kind: 'dns', subject: { bindingId: 'bind-1', action: 'redirect', wwwMode: 'to_apex' }, releaseId: null, state: 'failed',
    steps: [aStep({ runId: 'run-9', key: 'vercel.domain_redirect', kind: 'domain_dns', effect: 'remote', state: 'failed', error: { reason: 'network' } })],
    ...over,
  });
  function mountRun(run: Run, over: Record<string, unknown> = {}) {
    const client = stubClient({
      publishRun: vi.fn(async () => run),
      publishPlan: vi.fn(async () => aDnsPlan('redirect')),
      publishOverview: vi.fn(async (): Promise<PublishOverview> => ({ projectId: 'p1', targets: [aTarget()], domains: [aConnectedBinding()] })),
      domainBinding: vi.fn(async () => aConnectedBinding()),
      ...over,
    });
    const go = vi.fn();
    const setSubtitle = vi.fn();
    const view = new RunView({ client, go, projectId: () => 'p1', setSubtitle });
    document.body.append(view.el);
    return { client, go, view, el: view.el, setSubtitle };
  }

  it('says its state changes and its subtitle in a domain run’s words, never as a publish (Important 4)', async () => {
    const r = mountRun(dnsRunView({ state: 'running', steps: [aStep({ runId: 'run-9', key: 'vercel.domain_redirect', kind: 'domain_dns', state: 'running' })] }));
    await r.view.show('run-9');
    await settle();
    expect(r.setSubtitle).toHaveBeenLastCalledWith(m.publish_run_title_domain());
    r.view.onEvent({ projectId: 'p1', type: 'publish.run_state_changed', createdAt: '', payload: { runId: 'run-9', state: 'verifying' } });
    const said = r.el.querySelector('.pub-run__polite')?.textContent ?? '';
    expect(said).toBe(m.publish_domain_run_state_change({ domain: 'pelda.hu', state: m.publish_run_state_verifying() }));
    for (const locale of LOCALES) {
      setLocale(locale);
      expect(m.publish_domain_run_state_change({ domain: 'pelda.hu', state: 'x' }), locale).not.toBe(m.publish_run_state_change({ state: 'x' }));
      expect(m.publish_run_title_domain(), locale).not.toBe(m.publish_run_title());
    }
    setLocale('en');
    expect(said).not.toMatch(/publish/i);
    // A publish run keeps its own subtitle.
    const p = mountRun(aRunView({ kind: 'publish', subject: null }), { publishPlan: vi.fn(async () => aPlan()) });
    await p.view.show('run-1');
    await settle();
    expect(p.setSubtitle).toHaveBeenLastCalledWith(m.publish_run_title());
  });

  it('Try Again of a failed redirect asks the mode the failed plan asked for, not the binding’s turned round (Minor 3)', async () => {
    const r = mountRun(dnsRunView(), { createDomainPlan: vi.fn(async () => aDnsPlan('redirect', { id: 'plan-again' })) });
    await r.view.show('run-9');
    await settle();
    [...r.el.querySelectorAll('button')].find((b) => b.textContent === m.publish_action_try_again())!.click();
    await settle();
    // The binding is to_apex too: turning it round would have asked to_www.
    expect(r.client.createDomainPlan).toHaveBeenCalledWith('bind-1', 'redirect', 'to_apex');
  });

  it('Try Again of a failed connect asks the address its plan asked for', async () => {
    const r = mountRun(dnsRunView({ subject: { bindingId: 'bind-1', action: 'connect', wwwMode: 'to_www' } }), { createDomainPlan: vi.fn(async () => aDnsPlan('connect', { id: 'plan-again' })) });
    await r.view.show('run-9');
    await settle();
    [...r.el.querySelectorAll('button')].find((b) => b.textContent === m.publish_action_try_again())!.click();
    await settle();
    expect(r.client.createDomainPlan).toHaveBeenCalledWith('bind-1', 'connect', 'to_www');
  });
});

describe('the final review: the flow', () => {
  const VERCEL = { dnsHost: { name: 'Vercel', vercel: true }, nameservers: ['ns1.vercel-dns.com', 'ns2.vercel-dns.com'] };

  it('a records plan blocked because Orqestria cannot change the Vercel DNS zone offers the guide for this domain, never the wizard (I2)', async () => {
    const blockers: PlanNotice[] = [{ code: 'vercel_dns_zone_unlisted', params: { zone: 'pelda.hu' } }, { code: 'vercel_dns_system_record', params: { name: '@' } }];
    for (const blocker of blockers) {
      const onVercel = aConnectedBinding({ ownership: null, records: aConnectedBinding().records.slice(1), changes: aConnectedBinding().changes.slice(1), automatic: true, facts: someFacts(VERCEL) });
      // The server turned it to the guide when it made the blocked plan.
      const read = vi.fn<() => Promise<DomainBindingView>>().mockResolvedValueOnce(onVercel).mockResolvedValue({ ...onVercel, automatic: false });
      const f = mount({ domainBinding: read, createDomainPlan: vi.fn(async () => aDnsPlan('records', { blockers: [blocker] })) });
      await f.flow.showBinding('p1', 'bind-1');
      await settle();
      expect(f.title()!.textContent).toBe(m.publish_domain_records_title({ domain: 'pelda.hu' }));

      f.button(m.publish_action_show_records())!.click();
      await settle();

      expect(f.go).not.toHaveBeenCalledWith('#/publish/setup/live');
      // The record-by-record guide, at Vercel, where the zone is managed.
      expect(f.title()!.textContent).toBe(m.publish_domain_guide_title_replace({ host: 'Vercel' }));
      f.el.remove();
    }
  });

  it('a project that does not match is fixed in the Publish setup, where its Edit leads; every other dns blocker’s Edit stays on the domain’s own setup (Ruling 25)', async () => {
    const mismatch = mount({ domainBinding: vi.fn(async () => aBinding()), createDomainPlan: vi.fn(async () => aDnsPlan('connect', { blockers: [{ code: 'vercel_project_mismatch', params: { name: 'shop' } }] })) });
    await mismatch.flow.showBinding('p1', 'bind-1');
    mismatch.next()!.click();
    await settle();
    mismatch.el.querySelector<HTMLButtonElement>('.pub-plan__fix')!.click();
    await settle();
    expect(mismatch.go).toHaveBeenCalledWith('#/publish/setup/live');
    // The flow stays where it was: leaving is the router's, and no new plan is made for nothing.
    expect(mismatch.client.createDomainPlan).toHaveBeenCalledTimes(1);
  });

  it('no other dns blocker’s Edit opens the wizard: it leads to the domain’s own setup (I2)', async () => {
    const blockers: PlanNotice[] = [{ code: 'domain_not_on_vercel_dns' }, { code: 'vercel_dns_zone_unlisted', params: { zone: 'pelda.hu' } }];
    for (const blocker of blockers) {
      const f = mount({ domainBinding: vi.fn(async () => aBinding()), createDomainPlan: vi.fn(async () => aDnsPlan('connect', { blockers: [blocker] })) });
      await f.flow.showBinding('p1', 'bind-1');
      f.next()!.click();
      await settle();
      const fix = f.el.querySelector<HTMLButtonElement>('.pub-plan__fix')!;
      expect(fix, blocker.code).not.toBeNull();
      fix.click();
      await settle();
      expect(f.go, blocker.code).not.toHaveBeenCalledWith('#/publish/setup/live');
      expect(f.title()!.textContent, blocker.code).toBe(m.publish_domain_found_title());
      f.el.remove();
    }
  });
});

describe('the final review: mail delivered to the apex (I3, Ruling 20b, acceptance 9)', () => {
  /** A cPanel-style zone: `pelda.hu MX 0 pelda.hu`. */
  const CPANEL = someFacts({ web: { a: ['185.10.10.10'], aaaa: [], cname: null, www: { a: [], cname: null } }, email: { mx: ['pelda.hu'], spf: 'v=spf1 +a +mx ~all', dmarc: null, mxToApex: ['pelda.hu'] } });

  it('what was found says the email would stop, never that the email records stay, and offers Use www Instead', async () => {
    const f = mount({ domainBinding: vi.fn(async () => aBinding({ facts: CPANEL, mailOnApex: true })), createDomainPlan: vi.fn(async () => aDnsPlan('connect')) });
    await f.flow.showBinding('p1', 'bind-1');

    expect(f.el.textContent).toContain(m.publish_domain_mail_on_apex({ domain: 'pelda.hu' }));
    expect(m.publish_domain_mail_on_apex({ domain: 'pelda.hu' })).toBe('Your email for pelda.hu is delivered to pelda.hu itself. Moving pelda.hu to Vercel would stop your email. Ask your host to point the MX record to a mail server name (for example mail.pelda.hu) first, then check again.');
    expect(f.el.textContent).not.toContain(m.publish_domain_email_stay());
    // The MX is still listed, as a line.
    expect(f.el.querySelector('.pub-domain__email')?.textContent).toContain('pelda.hu');
    // The way on is www, the apex left as it is: no choice to make the apex the address.
    expect(f.el.querySelectorAll('input[type=radio]')).toHaveLength(0);
    expect(f.next()!.textContent).toBe(m.publish_domain_use_www({ domain: 'pelda.hu' }));
    expect(f.next()!.textContent).toBe('Use www.pelda.hu Instead');
    expect(f.button(m.publish_action_check_again())).toBeDefined();

    f.next()!.click();
    await settle();
    expect(f.client.createDomainPlan).toHaveBeenCalledWith('bind-1', 'connect', 'to_www');
  });

  it('mail delivered to a CNAME of the apex asks the host to give that name an address of its own, on what was found and on the mail screen (Ruling 25)', async () => {
    const ALIAS = someFacts({ ...CPANEL, email: { mx: ['mail.pelda.hu'], spf: null, dmarc: null, mxToApex: ['mail.pelda.hu'] } });
    const text = m.publish_domain_mail_on_alias({ domain: 'pelda.hu', host: 'mail.pelda.hu', target: 'pelda.hu' });
    const found = mount({ domainBinding: vi.fn(async () => aBinding({ facts: ALIAS, mailOnApex: true })) });
    await found.flow.showBinding('p1', 'bind-1');
    expect(found.el.textContent).toContain(text);
    expect(found.el.textContent).not.toContain(m.publish_domain_mail_on_apex({ domain: 'pelda.hu' }));

    const screen = mount({ domainBinding: vi.fn(async () => aConnectedBinding({ facts: ALIAS, mailOnApex: true, changes: [], refused: { type: 'A', name: '@', reason: 'mail_on_apex' } })) });
    await screen.flow.showBinding('p1', 'bind-1');
    expect(screen.title()!.textContent).toBe(m.publish_domain_mail_title({ domain: 'pelda.hu' }));
    expect(screen.el.textContent).toContain(text);
    expect(screen.el.textContent).not.toContain(m.publish_domain_mail_on_apex({ domain: 'pelda.hu' }));
  });

  it('mail delivered to the www host stops the guide on that host: its own words, no Use www Instead, and Check Again as the way on (Ruling 25)', async () => {
    const refused = { type: 'CNAME', name: 'www', reason: 'mail_on_apex' as const, host: 'www.pelda.hu' };
    const f = mount({ domainBinding: vi.fn(async () => aConnectedBinding({ changes: [], refused, check: { ...aConnectedBinding().check } })), checkDomainBinding: vi.fn(async () => aConnectedBinding({ changes: [], refused })) });
    await f.flow.showBinding('p1', 'bind-1');

    expect(f.title()!.textContent).toBe(m.publish_domain_mail_title({ domain: 'pelda.hu' }));
    expect(f.el.querySelector('.pub-q-sub')?.textContent).toBe(m.publish_domain_mail_on_host({ domain: 'pelda.hu', host: 'www.pelda.hu' }));
    expect(f.el.textContent).not.toContain(m.publish_domain_apex_kept_line({ apex: 'pelda.hu', www: 'www.pelda.hu' }));
    expect(f.button(m.publish_domain_use_www({ domain: 'pelda.hu' }))).toBeUndefined();
    expect(f.next()!.textContent).toBe(m.publish_action_check_again());
    expect(f.el.querySelectorAll('.pub-copy')).toHaveLength(0);
  });

  it('the mail screen of a subdomain speaks of the zone’s email, not of the subdomain as the email domain', async () => {
    const shop = aConnectedBinding({
      host: 'shop.pelda.hu', name: 'shop.pelda.hu', kind: 'subdomain', hosts: ['shop.pelda.hu'], address: 'shop.pelda.hu', wwwMode: 'none', changes: [],
      refused: { type: 'CNAME', name: 'shop', reason: 'mail_on_apex', host: 'shop.pelda.hu' },
    });
    const f = mount({ domainBinding: vi.fn(async () => shop) });
    await f.flow.showBinding('p1', 'bind-1');

    expect(f.el.querySelector('.pub-q-sub')?.textContent).toBe(m.publish_domain_mail_on_host({ domain: 'pelda.hu', host: 'shop.pelda.hu' }));
  });

  it('the records of an apex that already answers with Vercel’s value say the email already goes to Vercel, never that it goes on working (Ruling 25)', async () => {
    const binding = aConnectedBinding({
      facts: someFacts({ ...CPANEL, dnsHost: { name: 'Vercel', vercel: true } }), automatic: true, mailOnApex: true, apexMail: 'at_vercel', wwwMode: 'to_www', address: 'www.pelda.hu',
      changes: [{ action: 'add', type: 'CNAME', name: 'www', value: 'cname.vercel-dns-017.com.', ttl: 3600, current: [] }],
    });
    const f = mount({ domainBinding: vi.fn(async () => binding), createDomainPlan: vi.fn(async () => aDnsPlan('records')) });
    await f.flow.showBinding('p1', 'bind-1');
    await settle();

    const sentence = f.el.querySelector('.pub-q-sub')?.textContent;
    expect(sentence).toBe(m.publish_domain_records_body_apex_vercel({ domain: 'pelda.hu' }));
    expect(sentence).toContain('already goes to Vercel');
    expect(sentence).not.toContain('goes on working');
  });

  it('what was found says what Use www Instead leaves: the apex stays with the host, and visitors who type it see that host (R24)', async () => {
    const f = mount({ domainBinding: vi.fn(async () => aBinding({ facts: CPANEL, mailOnApex: true })) });
    await f.flow.showBinding('p1', 'bind-1');

    const kept = m.publish_domain_apex_kept_line({ apex: 'pelda.hu', www: 'www.pelda.hu' });
    expect(f.el.querySelector('.pub-domain__email')?.textContent).toContain(kept);
    expect(kept).toBe('If you use www.pelda.hu instead, pelda.hu stays with your current host, because your email is delivered to it. Visitors who type pelda.hu see what that host shows: ask your host to redirect pelda.hu to www.pelda.hu.');
  });

  it('the connect plan of Use www Instead lists the apex redirect as waiting for the apex to point here, never as taking effect (R24)', async () => {
    const waiting = aDnsPlan('connect', { resourceDiff: [
      { action: 'create', item: 'vercel_domain', name: 'pelda.hu', paid: false },
      { action: 'create', item: 'vercel_domain', name: 'www.pelda.hu', paid: false },
      { action: 'change', item: 'vercel_domain_redirect_waiting', name: 'pelda.hu', paid: false },
    ] });
    const f = mount({ domainBinding: vi.fn(async () => aBinding({ facts: CPANEL, mailOnApex: true })), createDomainPlan: vi.fn(async () => waiting) });
    await f.flow.showBinding('p1', 'bind-1');
    f.next()!.click();
    await settle();

    const plan = f.el.querySelector('.pub-plan')!.textContent!;
    expect(plan).toContain(m.publish_resource_vercel_domain_redirect_waiting_change({ name: 'pelda.hu' }));
    expect(plan).not.toContain(m.publish_resource_vercel_domain_redirect_change({ name: 'pelda.hu' }));
  });

  it('the records of a kept apex say the same in one line, and the email only goes on working because the apex stays where it is (R24)', async () => {
    const binding = aConnectedBinding({
      facts: someFacts({ ...CPANEL, dnsHost: { name: 'Vercel', vercel: true } }), automatic: true, mailOnApex: true, apexMail: 'kept', wwwMode: 'to_www', address: 'www.pelda.hu',
      changes: [{ action: 'add', type: 'CNAME', name: 'www', value: 'cname.vercel-dns-017.com.', ttl: 3600, current: [] }],
    });
    const f = mount({ domainBinding: vi.fn(async () => binding), createDomainPlan: vi.fn(async () => aDnsPlan('records')) });
    await f.flow.showBinding('p1', 'bind-1');
    await settle();

    const sentence = f.el.querySelector('.pub-q-sub')?.textContent;
    expect(sentence).toBe(m.publish_domain_records_body_apex_kept({ domain: 'pelda.hu' }));
    expect(sentence).toBe('Vercel runs the DNS of this domain, so Orqestria can set its records once you approve them. pelda.hu itself stays with your current host, so your email goes on working. Visitors who type pelda.hu see what that host shows: ask your host to redirect it to www.pelda.hu.');
  });

  it('the mail screen of a connected apex says what Use www Instead leaves, in the same line', async () => {
    const binding = aConnectedBinding({ facts: CPANEL, mailOnApex: true, changes: [], refused: { type: 'A', name: '@', reason: 'mail_on_apex' } });
    const f = mount({ domainBinding: vi.fn(async () => binding) });
    await f.flow.showBinding('p1', 'bind-1');

    expect(f.el.textContent).toContain(m.publish_domain_apex_kept_line({ apex: 'pelda.hu', www: 'www.pelda.hu' }));
  });

  it('checked again once the host moved the mail off the apex, what was found offers the apex again', async () => {
    vi.useFakeTimers();
    const moved = aBinding();
    const f = mount({
      domainBinding: vi.fn<() => Promise<DomainBindingView>>().mockResolvedValueOnce(aBinding({ facts: CPANEL, mailOnApex: true })).mockResolvedValue(moved),
      checkDomainBinding: vi.fn(async () => aBinding({ facts: CPANEL, mailOnApex: true })),
    });
    await f.flow.showBinding('p1', 'bind-1');
    f.button(m.publish_action_check_again())!.click();
    await vi.advanceTimersByTimeAsync(10);
    f.flow.onEvent(changed(moved));
    await vi.advanceTimersByTimeAsync(500);

    expect(f.el.textContent).toContain(m.publish_domain_email_stay());
    expect(f.el.querySelectorAll('input[type=radio]')).toHaveLength(2);
  });

  it('connected with the apex as the address, the guide shows no apex step: it says why and turns www into the address with a plan', async () => {
    const binding = aConnectedBinding({ facts: CPANEL, mailOnApex: true, changes: [], refused: { type: 'A', name: '@', reason: 'mail_on_apex' } });
    const f = mount({
      domainBinding: vi.fn(async () => binding),
      createDomainPlan: vi.fn(async () => aDnsPlan('redirect')),
      approvePublishPlan: vi.fn(async () => ({})),
      startPublishRun: vi.fn(async () => aRun({ id: 'run-r', planId: 'plan-redirect', state: 'running' })),
    });
    await f.flow.showBinding('p1', 'bind-1');

    expect(f.title()!.textContent).toBe(m.publish_domain_mail_title({ domain: 'pelda.hu' }));
    expect(f.el.textContent).toContain(m.publish_domain_mail_on_apex({ domain: 'pelda.hu' }));
    expect(f.el.textContent).not.toContain(m.publish_domain_email_stay());
    expect(f.el.querySelectorAll('.pub-copy')).toHaveLength(0);

    f.next()!.click();
    await settle();
    expect(f.client.createDomainPlan).toHaveBeenCalledWith('bind-1', 'redirect', 'to_www');
    expect(f.title()!.textContent).toBe(m.publish_domain_redirect_title({ host: 'www.pelda.hu' }));
    f.el.querySelector<HTMLButtonElement>('.pub-plan__approve')!.click();
    await settle();
    expect(f.client.approvePublishPlan).toHaveBeenCalledWith('plan-redirect', HASH);
    expect(f.go).toHaveBeenCalledWith('#/publish/runs/run-r');
  });

  it('on Vercel DNS no records plan is made while it would move the apex: the same words and way on', async () => {
    const binding = aConnectedBinding({ facts: someFacts({ ...CPANEL, dnsHost: { name: 'Vercel', vercel: true } }), automatic: true, mailOnApex: true, changes: [], refused: { type: 'A', name: '@', reason: 'mail_on_apex' } });
    const f = mount({ domainBinding: vi.fn(async () => binding) });
    await f.flow.showBinding('p1', 'bind-1');
    await settle();

    expect(f.client.createDomainPlan).not.toHaveBeenCalled();
    expect(f.title()!.textContent).toBe(m.publish_domain_mail_title({ domain: 'pelda.hu' }));
    expect(f.next()!.textContent).toBe(m.publish_domain_use_www({ domain: 'pelda.hu' }));
  });

  it('the DNS table never says the email records stay while the mail goes through the apex; a normal MX still does', () => {
    expect(renderDnsTable([], CPANEL).textContent).not.toContain(m.publish_domain_email_stay());
    expect(renderDnsTable([], someFacts()).textContent).toContain(m.publish_domain_email_stay());
  });

  it('nor while the mail goes through www or the subdomain (Ruling 25); a subdomain leaves the apex’s mail alone and says so', () => {
    const www = someFacts({ email: { mx: ['www.pelda.hu'], spf: null, dmarc: null, mxToApex: [], mxVia: { www: ['www.pelda.hu'] } } });
    expect(renderDnsTable([], www).textContent).not.toContain(m.publish_domain_email_stay());
    const shop = someFacts({ host: 'shop.pelda.hu', kind: 'subdomain', email: { mx: ['pelda.hu'], spf: null, dmarc: null, mxToApex: ['pelda.hu'] } });
    expect(renderDnsTable([], shop).textContent).toContain(m.publish_domain_email_stay());
  });
});

describe('the final review: the ownership path in the flow (I4)', () => {
  const OWNERSHIP = { type: 'TXT' as const, name: '_vercel', value: 'vc-domain-verify=pelda.hu,abc123' };

  it('the TXT in place: what was found says why the next step is to connect again', async () => {
    const f = mount({ domainBinding: vi.fn(async () => aBinding({ ownership: OWNERSHIP, dnsState: 'ok', ownershipInPlace: true })) });
    await f.flow.showBinding('p1', 'bind-1');
    expect(f.title()!.textContent).toBe(m.publish_domain_found_title());
    expect(f.el.querySelector('.pub-q-sub')?.textContent).toBe(m.publish_domain_found_ownership_set({ domain: 'pelda.hu' }));
  });

  it('waiting moves on to the guide when the records to set arrive, the TXT guide forgotten', async () => {
    vi.useFakeTimers();
    const txt = aConnectedBinding({ attachState: 'not_attached', records: aConnectedBinding().records.slice(0, 1), changes: aConnectedBinding().changes.slice(0, 1) });
    const connected = aConnectedBinding({ ownership: null, records: aConnectedBinding().records.slice(1), changes: aConnectedBinding().changes.slice(1), dnsState: 'unknown' });
    let current = txt;
    const f = mount({ domainBinding: vi.fn(async () => current), checkDomainBinding: vi.fn(async () => current) });
    await f.flow.showBinding('p1', 'bind-1');
    // The person went through the TXT's guide (its check slow, so on without a result): waiting.
    f.button(m.publish_domain_guide_check())!.click();
    await vi.advanceTimersByTimeAsync(15_000);
    f.button(m.publish_wizard_continue())!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.title()!.textContent).toBe(m.publish_domain_waiting_title({ domain: 'pelda.hu' }));

    // Connected again: Vercel names the A and the CNAME.
    current = connected;
    f.flow.onEvent(changed(connected));
    await vi.advanceTimersByTimeAsync(500);

    expect(f.title()!.textContent).toBe(m.publish_domain_guide_title_replace({ host: 'Rackhost' }));
    expect(f.el.textContent).toContain(m.publish_domain_guide_count({ n: 1, count: 2 }));
  });

  it('a waiting screen opened on a TXT check that still reads "set" moves to the guide once the new records are in', async () => {
    vi.useFakeTimers();
    const stale = aConnectedBinding({ ownership: null, records: aConnectedBinding().records.slice(0, 1), changes: aConnectedBinding().changes.slice(0, 1), dnsState: 'ok' });
    const fresh = aConnectedBinding({ ownership: null, records: aConnectedBinding().records.slice(1), changes: aConnectedBinding().changes.slice(1), dnsState: 'missing' });
    let current = stale;
    const f = mount({ domainBinding: vi.fn(async () => current) });
    await f.flow.showBinding('p1', 'bind-1');
    expect(f.title()!.textContent).toBe(m.publish_domain_waiting_title({ domain: 'pelda.hu' }));

    current = fresh;
    f.flow.onEvent(changed(fresh));
    await vi.advanceTimersByTimeAsync(500);

    expect(f.title()!.textContent).toBe(m.publish_domain_guide_title_replace({ host: 'Rackhost' }));
  });

  it('the waiting screen says the watch stopped only once two days have passed', async () => {
    const quiet = mount({ domainBinding: vi.fn(async () => aConnectedBinding({ dnsState: 'propagating', check: { ...aConnectedBinding().check, nextAt: null, watchOver: false } })) });
    await quiet.flow.showBinding('p1', 'bind-1');
    expect(quiet.el.textContent).not.toContain(m.publish_domain_watch_over());
    quiet.el.remove();
    const over = mount({ domainBinding: vi.fn(async () => aConnectedBinding({ dnsState: 'propagating', check: { ...aConnectedBinding().check, nextAt: null, watchOver: true } })) });
    await over.flow.showBinding('p1', 'bind-1');
    expect(over.el.textContent).toContain(m.publish_domain_watch_over());
  });
});

describe('the final review: the address and the route (m1, m9)', () => {
  it('a binding made for a typed www has www as its address: what was found chooses it (m1)', async () => {
    const f = mount({ domainBinding: vi.fn(async () => aBinding({ wwwMode: 'to_www', address: 'www.pelda.hu' })), createDomainPlan: vi.fn(async () => aDnsPlan('connect')) });
    await f.flow.showBinding('p1', 'bind-1');
    const [apex, www] = [...f.el.querySelectorAll<HTMLInputElement>('input[type=radio]')];
    expect([apex!.checked, www!.checked]).toEqual([false, true]);
    f.next()!.click();
    await settle();
    expect(f.client.createDomainPlan).toHaveBeenCalledWith('bind-1', 'connect', 'to_www');
  });

  it('Back from the connect plan keeps the address chosen (m9)', async () => {
    const f = mount({ domainBinding: vi.fn(async () => aBinding()), createDomainPlan: vi.fn(async () => aDnsPlan('connect')) });
    await f.flow.showBinding('p1', 'bind-1');
    const www = [...f.el.querySelectorAll<HTMLInputElement>('input[type=radio]')][1]!;
    www.click();
    www.dispatchEvent(new Event('change', { bubbles: true }));
    f.next()!.click();
    await settle();
    f.back()!.click();
    await settle();

    expect([...f.el.querySelectorAll<HTMLInputElement>('input[type=radio]')].map((radio) => radio.checked)).toEqual([false, true]);
    f.next()!.click();
    await settle();
    expect(f.client.createDomainPlan).toHaveBeenLastCalledWith('bind-1', 'connect', 'to_www');
  });

  it('a connect that failed says its reason with its details (m9): signed in to another account, not "your sign-in expired"', async () => {
    const f = mount({ domainBinding: vi.fn(async () => aBinding({ lastRunId: 'run-1', lastChange: { action: 'connect', outcome: 'failed', reason: 'login_expired', params: { cause: 'other_account' } } })) });
    await f.flow.showBinding('p1', 'bind-1');
    expect(f.el.textContent).toContain(m.publish_reason_login_other_account());
    expect(f.el.textContent).not.toContain(m.publish_reason_login_expired());
  });

  it('opened with a name, the domain it adds replaces the route too (m9)', async () => {
    const replace = vi.spyOn(history, 'replaceState');
    const f = mount({ createDomainBinding: vi.fn(async () => aBinding()) });
    await f.flow.showNew('p1', 'target-live', 'pelda.hu');
    await settle();
    expect(replace).toHaveBeenCalledWith(null, '', '#/publish/domains/bind-1/setup');
    expect(f.go).not.toHaveBeenCalledWith('#/publish/domains/bind-1/setup');
  });
});

describe('the final review: a record not complete yet (m7)', () => {
  it('one of the two apex addresses set: the guide names the one still missing, never a wanted value as another value', async () => {
    const pair = { type: 'A' as const, name: '@', values: ['216.198.79.1', '64.29.17.1'] };
    const start = aConnectedBinding({
      ownership: null, records: [pair],
      changes: [
        { action: 'replace', type: 'A', name: '@', value: '216.198.79.1', ttl: 3600, current: ['185.10.10.10'] },
        { action: 'add', type: 'A', name: '@', value: '64.29.17.1', ttl: 3600, current: [] },
      ],
    });
    let current = start;
    const f = mount({ domainBinding: vi.fn(async () => current), checkDomainBinding: vi.fn(async () => current) });
    await f.flow.showBinding('p1', 'bind-1');
    f.next()!.click();
    await settle();
    current = { ...start, dnsState: 'missing', check: { ...start.check, checkedAt: '2026-10-22T09:12:00.000Z', records: [{ wanted: pair, authoritative: ['216.198.79.1'], public: [['216.198.79.1'], []], ok: false, state: 'missing', unwanted: [], missing: ['64.29.17.1'] }] } };
    f.flow.onEvent(changed(current));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await settle();

    const result = f.el.querySelector('.pub-guide__result')?.textContent;
    expect(result).toBe(m.publish_domain_record_partial({ values: '64.29.17.1' }));
    expect(result).not.toContain('216.198.79.1');
  });
});

describe('the final review: a check through the network’s own resolver (m5)', () => {
  it('says the answer may be out of date, not that it is a few minutes old; what was found carries the note when its records came that way', async () => {
    expect(m.publish_domain_checked_through_network()).toBe("Checked through your network: Orqestria could not reach the domain's own DNS servers or the public resolvers, so this answer may be out of date.");
    const through = mount({ domainBinding: vi.fn(async () => aBinding({ check: { ...aBinding().check, throughNetwork: true } })) });
    await through.flow.showBinding('p1', 'bind-1');
    expect(through.title()!.textContent).toBe(m.publish_domain_found_title());
    expect(through.el.textContent).toContain(m.publish_domain_checked_through_network());

    const plain = mount({ domainBinding: vi.fn(async () => aBinding()) });
    await plain.flow.showBinding('p1', 'bind-1');
    expect(plain.el.textContent).not.toContain(m.publish_domain_checked_through_network());
  });

  it('the waiting screen and the guide say it was checked through the network', async () => {
    const through = aConnectedBinding({ dnsState: 'propagating', check: { ...aConnectedBinding().check, throughNetwork: true } });
    const f = mount({ domainBinding: vi.fn(async () => through) });
    await f.flow.showBinding('p1', 'bind-1');
    expect(f.el.textContent).toContain(m.publish_domain_checked_through_network());

    const start = aConnectedBinding({ ownership: null, records: aConnectedBinding().records.slice(1, 2), changes: aConnectedBinding().changes.slice(1, 2) });
    let current = start;
    const g = mount({ domainBinding: vi.fn(async () => current), checkDomainBinding: vi.fn(async () => current) });
    await g.flow.showBinding('p1', 'bind-1');
    g.next()!.click();
    await settle();
    current = { ...start, check: { ...start.check, checkedAt: '2026-10-22T09:12:00.000Z', throughNetwork: true, records: [{ wanted: start.records[0]!, authoritative: [], public: [], ok: false, state: 'missing', unwanted: [], missing: [] }] } };
    g.flow.onEvent(changed(current));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await settle();
    expect(g.el.querySelector('.pub-guide__result')?.textContent).toBe(m.publish_domain_record_missing());
    expect(g.el.querySelector('.pub-guide__live')?.textContent).toContain(m.publish_domain_checked_through_network());
  });
});

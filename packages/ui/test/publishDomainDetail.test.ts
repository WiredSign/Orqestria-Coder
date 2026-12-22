/**
 * A domain's detail view and the Live card (Task 10, spec §4.3, design §9.5): the domain, its primary
 * address and www handling, the registrar and DNS host, the environment, the ownership, DNS and HTTPS
 * states on lines of their own (acceptance 10), the last check, the expiry from RDAP or Not known, and
 * auto-renew Not known (M2-7). Check Again, View DNS Plan, Make Primary and Disconnect…, whose confirm
 * says it does not cancel the registration (Review Focus 5). The card's Domain line names the primary
 * domain and its state, and its address follows HTTPS (M2-12).
 */
import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DomainDetail, renderDomainList } from '../app/publish/domainDetail';
import { renderPublishPage } from '../app/publish/page';
import { renderPlanSummary } from '../app/publish/planSummary';
import type { DomainBindingView, PlanNotice, PublishOverview } from '../app/publish/types';
import { ApiError } from '../src/client/api';
import {
  aBinding, aConnectedBinding, aDnsPlan, aPlan, aRun, aTarget, aTestTarget, HASH, LOCALES, setLocale, settle, someFacts, stubClient,
} from './publishFixtures';

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const working = (over: Partial<DomainBindingView> = {}): DomainBindingView => aConnectedBinding({
  dnsState: 'ok', tlsState: 'ok',
  check: { checkedAt: '2026-10-22T10:00:00.000Z', nextAt: null, watchingSince: '2026-10-22T09:10:00.000Z', couldNotCheck: false, records: [], https: [{ host: 'pelda.hu', state: 'ok' }, { host: 'www.pelda.hu', state: 'ok' }] },
  ...over,
});

function mount(binding: DomainBindingView, over: Record<string, unknown> = {}) {
  const client = stubClient({
    domainBinding: vi.fn(async () => binding),
    publishOverview: vi.fn(async (): Promise<PublishOverview> => ({ projectId: 'p1', targets: [aTarget()], domains: [binding] })),
    ...over,
  });
  const go = vi.fn();
  const detail = new DomainDetail({ client, go });
  document.body.append(detail.el);
  const el = detail.el;
  const button = (label: string) => [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label);
  const fact = (cls: string) => el.querySelector<HTMLElement>(`.${cls}`);
  return { client, go, detail, el, button, fact, show: () => detail.show('p1', binding.id) };
}

describe('the domain detail view', () => {
  it('shows the domain, its primary address, the www handling, the registrar, the DNS host and the environment', async () => {
    const d = mount(working({ facts: someFacts({ registrar: { name: 'Gandi', expiresAt: '2027-03-01T00:00:00.000Z', source: 'rdap' } }) }));
    await d.show();

    const title = d.el.querySelector<HTMLElement>('#pub-domain-detail-title')!;
    expect(title.textContent).toBe('pelda.hu');
    expect(document.activeElement).toBe(title);
    // HTTPS works: the address is a link.
    expect(d.fact('pub-detail__address')?.querySelector('a')?.getAttribute('href')).toBe('https://pelda.hu');
    expect(d.fact('pub-detail__www')?.textContent).toContain(m.publish_domain_www_to_apex({ apex: 'pelda.hu', www: 'www.pelda.hu' }));
    expect(d.fact('pub-detail__registrar')?.textContent).toContain('Gandi');
    expect(d.fact('pub-detail__dns-host')?.textContent).toContain('Rackhost');
    expect(d.fact('pub-detail__environment')?.textContent).toContain(m.publish_env_live());
    const expires = d.fact('pub-detail__expires')!.textContent!;
    expect(expires).toContain(m.publish_domain_detail_expires_value({ date: new Date('2027-03-01T00:00:00.000Z').toLocaleDateString('en', { dateStyle: 'medium' }) }));
    expect(expires).toContain('RDAP');
    // Auto-renew of a domain registered elsewhere is never known (M2-7).
    expect(d.fact('pub-detail__auto-renew')?.textContent).toContain(m.publish_domain_not_known());
    expect(d.fact('pub-detail__last-check')?.textContent).toContain(new Date('2026-10-22T10:00:00.000Z').toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' }));
  });

  it('an apex kept with the current host for its mail never says it redirects: it says what visitors see and what to ask the host (R24)', async () => {
    for (const locale of LOCALES) {
      setLocale(locale);
      const d = mount(working({ wwwMode: 'to_www', address: 'www.pelda.hu', mailOnApex: true, apexMail: 'kept' }));
      await d.show();
      const line = d.fact('pub-detail__www')?.querySelector('dd')?.textContent;
      expect(line, locale).toBe(m.publish_domain_www_apex_kept({ apex: 'pelda.hu', www: 'www.pelda.hu' }));
      expect(line, locale).not.toBe(m.publish_domain_www_to_www({ apex: 'pelda.hu', www: 'www.pelda.hu' }));
      d.el.remove();
    }
    setLocale('en');
    expect(m.publish_domain_www_apex_kept({ apex: 'pelda.hu', www: 'www.pelda.hu' })).toBe('pelda.hu stays with your current host, because your email is delivered to it. Visitors who type pelda.hu see what that host shows. Ask your host to redirect pelda.hu to www.pelda.hu.');
    // Mail elsewhere: www as the address still means the apex redirects to it.
    const plain = mount(working({ wwwMode: 'to_www', address: 'www.pelda.hu', mailOnApex: false, apexMail: null }));
    await plain.show();
    expect(plain.fact('pub-detail__www')?.textContent).toContain(m.publish_domain_www_to_www({ apex: 'pelda.hu', www: 'www.pelda.hu' }));
  });

  it('an apex that already answers with Vercel’s value while the mail goes through it says the email already goes to Vercel, and the host must fix the MX first (Ruling 25)', async () => {
    for (const locale of LOCALES) {
      setLocale(locale);
      const d = mount(working({ wwwMode: 'to_www', address: 'www.pelda.hu', mailOnApex: true, apexMail: 'at_vercel' }));
      await d.show();
      expect(d.el.textContent, locale).toContain(m.publish_domain_mail_at_vercel({ domain: 'pelda.hu' }));
      // It is not "with the current host": the www line is the redirect Vercel does.
      expect(d.fact('pub-detail__www')?.textContent, locale).toContain(m.publish_domain_www_to_www({ apex: 'pelda.hu', www: 'www.pelda.hu' }));
      d.el.remove();
    }
    setLocale('en');
    expect(m.publish_domain_mail_at_vercel({ domain: 'pelda.hu' })).toBe('Your email for pelda.hu already goes to Vercel, because pelda.hu points there, so it does not reach your mail server. Ask your host to point the MX record to a mail server name that has an address of its own (for example mail.pelda.hu) first.');
    const kept = mount(working({ wwwMode: 'to_www', address: 'www.pelda.hu', mailOnApex: true, apexMail: 'kept' }));
    await kept.show();
    expect(kept.el.textContent).not.toContain(m.publish_domain_mail_at_vercel({ domain: 'pelda.hu' }));
  });

  it('the ownership, DNS and HTTPS states are three separate lines (acceptance 10)', async () => {
    const d = mount(aConnectedBinding({ dnsState: 'propagating', tlsState: 'pending' }));
    await d.show();

    const lines = [...d.el.querySelectorAll<HTMLElement>('.pub-domain-states > li')];
    expect(lines).toHaveLength(3);
    expect(lines.map((line) => line.querySelector('.pub-domain-states__label')?.textContent)).toEqual([m.publish_domain_ownership(), m.publish_domain_dns(), m.publish_card_https()]);
    expect(lines[0]!.textContent).toContain(m.publish_domain_attach_attached());
    expect(lines[1]!.textContent).toContain(m.publish_domain_dns_propagating());
    expect(lines[2]!.textContent).toContain(m.publish_domain_tls_pending());
    expect(new Set(lines.map((line) => line.dataset.tone))).toEqual(new Set(['ok', 'pending']));
  });

  it('an expiry RDAP did not give reads Not known, and so does auto-renew', async () => {
    for (const locale of LOCALES) {
      setLocale(locale);
      const d = mount(working());
      await d.show();
      expect(d.fact('pub-detail__expires')?.querySelector('dd')?.textContent, locale).toBe(m.publish_domain_not_known());
      expect(d.fact('pub-detail__auto-renew')?.querySelector('dd')?.textContent, locale).toBe(m.publish_domain_not_known());
      expect(d.fact('pub-detail__registrar')?.querySelector('dd')?.textContent, locale).toBe(m.publish_domain_not_known());
      d.el.remove();
    }
  });

  it('Check Again asks the server to check again and shows the domain as it answers', async () => {
    const d = mount(working(), { checkDomainBinding: vi.fn(async () => working({ dnsState: 'propagating' })) });
    await d.show();
    d.button(m.publish_action_check_again())!.click();
    await settle();
    expect(d.client.checkDomainBinding).toHaveBeenCalledWith('bind-1');
    expect(d.el.querySelector('.pub-domain-states__dns')?.textContent).toContain(m.publish_domain_dns_propagating());
  });

  it('View DNS Plan opens the whole table, with the email records as lines that stay', async () => {
    const d = mount(aConnectedBinding());
    await d.show();
    const view = d.button(m.publish_domain_view_plan())!;
    expect(view.getAttribute('aria-expanded')).toBe('false');
    view.click();
    await settle();
    const table = d.el.querySelector<HTMLTableElement>('table.pub-dns-table')!;
    expect(table.textContent).toContain('76.76.21.21');
    expect([...table.querySelectorAll('tbody tr')].some((row) => row.textContent?.includes(m.publish_domain_stays()) && row.textContent.includes('mx1.pelda.hu'))).toBe(true);
    expect(d.button(m.publish_domain_hide_plan())?.getAttribute('aria-expanded')).toBe('true');
  });

  it('Make Primary on another domain of the environment moves the primary, with no plan', async () => {
    const shop = aBinding({ id: 'bind-2', host: 'shop.pelda.hu', name: 'shop.pelda.hu', kind: 'subdomain', hosts: ['shop.pelda.hu'], address: 'shop.pelda.hu', wwwMode: 'none', primary: false, attachState: 'attached', dnsState: 'ok', tlsState: 'ok' });
    const d = mount(shop, { makeDomainPrimary: vi.fn(async () => ({ binding: { ...shop, primary: true }, plan: null })) });
    await d.show();
    expect(d.el.textContent).toContain(m.publish_domain_detail_not_primary());
    d.button(m.publish_domain_make_primary())!.click();
    await settle();
    expect(d.client.makeDomainPrimary).toHaveBeenCalledWith('bind-2');
    expect(d.client.startPublishRun).not.toHaveBeenCalled();
    expect(d.el.textContent).not.toContain(m.publish_domain_detail_not_primary());
  });

  it('Make Primary on the primary apex turns its www: it sends the other way round and approves the redirect plan it answers', async () => {
    const d = mount(working(), {
      makeDomainPrimary: vi.fn(async () => ({ binding: working(), plan: aDnsPlan('redirect') })),
      approvePublishPlan: vi.fn(async () => ({})),
      startPublishRun: vi.fn(async () => aRun({ id: 'run-r', planId: 'plan-redirect', state: 'running' })),
    });
    await d.show();
    d.button(m.publish_domain_make_host_primary({ host: 'www.pelda.hu' }))!.click();
    await settle();

    expect(d.client.makeDomainPrimary).toHaveBeenCalledWith('bind-1', 'www');
    expect(d.el.querySelector('.pub-panel h2')?.textContent).toBe(m.publish_domain_redirect_title({ host: 'www.pelda.hu' }));
    const plan = d.el.querySelector<HTMLElement>('.pub-plan')!;
    expect(plan.textContent).toContain(m.publish_resource_vercel_domain_redirect_change({ name: 'pelda.hu' }));
    const approve = plan.querySelector<HTMLButtonElement>('.pub-plan__approve')!;
    expect(approve.textContent).toBe(m.publish_domain_redirect_approve());
    approve.click();
    await settle();
    expect(d.client.approvePublishPlan).toHaveBeenCalledWith('plan-redirect', HASH);
    expect(d.client.startPublishRun).toHaveBeenCalledWith('plan-redirect', HASH);
    expect(d.go).toHaveBeenCalledWith('#/publish/runs/run-r');
  });

  it('a primary subdomain has nothing to turn: no Make Primary', async () => {
    const d = mount(aBinding({ host: 'shop.pelda.hu', name: 'shop.pelda.hu', kind: 'subdomain', hosts: ['shop.pelda.hu'], address: 'shop.pelda.hu', wwwMode: 'none' }));
    await d.show();
    expect(d.el.querySelector('.pub-detail__www')?.textContent).toContain(m.publish_domain_www_none());
    expect([...d.el.querySelectorAll('button')].some((b) => b.textContent?.startsWith(m.publish_domain_make_primary()))).toBe(false);
  });

  it('Disconnect… makes its plan and shows it in the confirm, both hosts of an apex and what happens to the address, next to the sentence that the registration stays (Ruling 17)', async () => {
    const d = mount(working(), {
      createDomainPlan: vi.fn(async () => aDnsPlan('disconnect')),
      approvePublishPlan: vi.fn(async () => ({})),
      startPublishRun: vi.fn(async () => aRun({ id: 'run-d', planId: 'plan-disconnect', state: 'running' })),
    });
    await d.show();
    d.button(m.publish_domain_disconnect())!.click();
    await settle();

    expect(d.client.createDomainPlan).toHaveBeenCalledWith('bind-1', 'disconnect');
    const dialog = document.querySelector<HTMLElement>('dialog[role="alertdialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector('.dc-body')!.textContent).toBe(m.publish_domain_disconnect_body({ domain: 'pelda.hu' }));
    expect(m.publish_domain_disconnect_body({ domain: 'pelda.hu' })).toBe('This only removes pelda.hu from this Vercel project. It does not cancel the registration, and it does not change the domain\'s DNS records.');
    for (const locale of LOCALES) {
      setLocale(locale);
      expect(m.publish_domain_disconnect_body({ domain: 'pelda.hu' }), locale).toContain('Vercel');
    }
    setLocale('en');
    const plan = dialog.querySelector<HTMLElement>('.pub-plan')!;
    expect(plan.textContent).toContain(m.publish_resource_vercel_domain_remove({ name: 'www.pelda.hu' }));
    expect(plan.textContent).toContain(m.publish_resource_vercel_domain_remove({ name: 'pelda.hu' }));
    // The plan's own buttons are not there: the dialog's confirm is the approval.
    expect(plan.querySelector('.pub-plan__approve')).toBeNull();
    // The primary domain: the address goes back to the host's.
    expect(dialog.textContent).toContain(m.publish_domain_disconnect_primary_note({ address: 'shop.vercel.app' }));
    expect(d.client.approvePublishPlan).not.toHaveBeenCalled();

    [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === m.publish_domain_disconnect_confirm())!.click();
    await settle();
    expect(d.client.approvePublishPlan).toHaveBeenCalledWith('plan-disconnect', HASH);
    expect(d.client.startPublishRun).toHaveBeenCalledWith('plan-disconnect', HASH);
    expect(d.go).toHaveBeenCalledWith('#/publish/runs/run-d');
  });

  it('a plan that changed before the confirm is made again and shown in the dialog, never approved by itself', async () => {
    const OTHER_HASH = 'b'.repeat(64);
    const make = vi.fn<() => Promise<ReturnType<typeof aDnsPlan>>>()
      .mockResolvedValueOnce(aDnsPlan('disconnect'))
      .mockResolvedValueOnce(aDnsPlan('disconnect', { id: 'plan-disconnect-2', planHash: OTHER_HASH, resourceDiff: [{ action: 'remove', item: 'vercel_domain', name: 'pelda.hu', paid: false }] }));
    const approve = vi.fn<(id: string, hash: string) => Promise<unknown>>()
      .mockRejectedValueOnce(new ApiError(409, 'conflict', 'The plan changed.', { reason: 'plan_changed' }))
      .mockResolvedValue({});
    const d = mount(working(), { createDomainPlan: make, approvePublishPlan: approve, startPublishRun: vi.fn(async () => aRun({ id: 'run-d2', state: 'running' })) });
    await d.show();
    d.button(m.publish_domain_disconnect())!.click();
    await settle();
    const dialog = document.querySelector<HTMLElement>('dialog[role="alertdialog"]')!;
    const confirm = () => [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === m.publish_domain_disconnect_confirm())!;
    confirm().click();
    await settle();

    expect(make).toHaveBeenCalledTimes(2);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(d.client.startPublishRun).not.toHaveBeenCalled();
    expect(dialog.isConnected).toBe(true);
    expect(dialog.textContent).toContain(m.publish_domain_plan_changed());
    expect(dialog.querySelector('.pub-plan')?.textContent).not.toContain(m.publish_resource_vercel_domain_remove({ name: 'www.pelda.hu' }));

    confirm().click();
    await settle();
    expect(approve).toHaveBeenLastCalledWith('plan-disconnect-2', OTHER_HASH);
    expect(d.client.startPublishRun).toHaveBeenCalledWith('plan-disconnect-2', OTHER_HASH);
    expect(d.go).toHaveBeenCalledWith('#/publish/runs/run-d2');
  });

  it('a disconnect plan that is blocked shows its blockers in the dialog, the confirm is off, and nothing is approved', async () => {
    const d = mount(working(), { createDomainPlan: vi.fn(async () => aDnsPlan('disconnect', { blockers: [{ code: 'vercel_signed_out' }] })) });
    await d.show();
    d.button(m.publish_domain_disconnect())!.click();
    await settle();
    const dialog = document.querySelector<HTMLElement>('dialog[role="alertdialog"]')!;
    expect(dialog.textContent).toContain(m.publish_notice_signed_out());
    const confirm = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === m.publish_domain_disconnect_confirm())!;
    expect(confirm.disabled).toBe(true);
    confirm.click();
    await settle();
    expect(d.client.approvePublishPlan).not.toHaveBeenCalled();
    // Its one action leads to the fix: the dialog goes, the sign-in opens.
    [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === m.publish_action_sign_in_again())!.click();
    expect(d.go).toHaveBeenCalledWith('#/publish/setup/live');
  });

  it('a blocked disconnect or redirect plan whose project does not match leads its Edit to the Publish setup, not to the domain’s own setup (Ruling 25)', async () => {
    const mismatch: PlanNotice[] = [{ code: 'vercel_project_mismatch', params: { name: 'shop' } }];
    const d = mount(working(), { createDomainPlan: vi.fn(async () => aDnsPlan('disconnect', { blockers: mismatch })) });
    await d.show();
    d.button(m.publish_domain_disconnect())!.click();
    await settle();
    const dialog = document.querySelector<HTMLElement>('dialog[role="alertdialog"]')!;
    [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === m.publish_action_edit_setup())!.click();
    expect(d.go).toHaveBeenCalledWith('#/publish/setup/live');
    expect(d.go).not.toHaveBeenCalledWith('#/publish/domains/bind-1/setup');
    d.el.remove();
    document.body.replaceChildren();

    const r = mount(working(), {
      makeDomainPrimary: vi.fn(async () => ({ binding: working(), plan: aDnsPlan('redirect', { blockers: mismatch }) })),
    });
    await r.show();
    r.button(m.publish_domain_make_host_primary({ host: 'www.pelda.hu' }))!.click();
    await settle();
    r.el.querySelector<HTMLButtonElement>('.pub-plan__fix')!.click();
    expect(r.go).toHaveBeenCalledWith('#/publish/setup/live');
    expect(r.go).not.toHaveBeenCalledWith('#/publish/domains/bind-1/setup');
  });

  it('a change that runs is said with a link to its run; one that failed is said with its reason', async () => {
    const running = mount(working({ activeRunId: 'run-9' }));
    await running.show();
    expect(running.el.querySelector('a[href="#/publish/runs/run-9"]')).not.toBeNull();
    running.el.remove();

    const failed = mount(working({ lastRunId: 'run-8', lastChange: { action: 'redirect', outcome: 'failed', reason: 'network' } }));
    await failed.show();
    expect(failed.el.textContent).toContain(m.publish_reason_network());
    expect(failed.el.querySelector('a[href="#/publish/runs/run-8"]')).not.toBeNull();
  });

  it('updates in place on domain.binding_changed', async () => {
    vi.useFakeTimers();
    const read = vi.fn<() => Promise<DomainBindingView>>().mockResolvedValueOnce(aConnectedBinding()).mockResolvedValue(aConnectedBinding({ dnsState: 'ok', tlsState: 'pending' }));
    const d = mount(aConnectedBinding(), { domainBinding: read });
    await d.show();
    d.detail.onEvent({ projectId: 'p1', type: 'domain.binding_changed', createdAt: '', payload: { bindingId: 'bind-1', targetId: 'target-live', attachState: 'attached', dnsState: 'ok', tlsState: 'pending', couldNotCheck: false, https: [] } });
    await vi.advanceTimersByTimeAsync(500);
    expect(d.el.querySelector('.pub-domain-states__dns')?.textContent).toContain(m.publish_domain_dns_ok());
  });

  it('no text contains the word Deploy', async () => {
    for (const locale of LOCALES) {
      setLocale(locale);
      for (const binding of [working(), aConnectedBinding(), aBinding({ attachState: 'failed', lastChange: { action: 'connect', outcome: 'failed', reason: 'domain_in_other_account' }, lastRunId: 'run-1' })]) {
        const d = mount(binding);
        await d.show();
        d.button(m.publish_domain_view_plan())?.click();
        expect(d.el.textContent, locale).not.toMatch(/deploy/i);
        d.el.remove();
      }
    }
  });
});

describe('the domains of an environment', () => {
  it('lists the domains with their state, and offers Connect a Domain…', () => {
    const go = vi.fn();
    const overview: PublishOverview = { projectId: 'p1', targets: [aTarget()], domains: [working(), aBinding({ id: 'bind-2', host: 'shop.pelda.hu', name: 'shop.pelda.hu', primary: false })] };
    const list = renderDomainList(overview, 'target-live', go);
    document.body.append(list);

    const rows = [...list.querySelectorAll<HTMLElement>('.pub-domains__item')];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelector('a')?.getAttribute('href')).toBe('#/publish/domains/bind-1');
    expect(rows[0]!.textContent).toContain(m.publish_domains_primary());
    expect(rows[0]!.textContent).toContain(m.publish_domain_state_working());
    expect(rows[1]!.textContent).not.toContain(m.publish_domains_primary());
    [...list.querySelectorAll('button')].find((b) => b.textContent === m.publish_domains_connect())!.click();
    expect(go).toHaveBeenCalledWith('#/publish/domains/new/target-live');
    expect(m.publish_domains_connect()).toBe('Connect a Domain…');
  });

  it('with none, says the app answers at its test address; Test offers no domain of its own (M2-1)', () => {
    const none = renderDomainList({ projectId: 'p1', targets: [aTarget()], domains: [] }, 'target-live', vi.fn());
    expect(none.textContent).toContain(m.publish_domains_none());
    const test = renderDomainList({ projectId: 'p1', targets: [aTarget(), aTestTarget()], domains: [] }, 'target-test', vi.fn());
    expect(test.textContent).toContain(m.publish_domain_live_only_note());
    expect([...test.querySelectorAll('button')].some((b) => b.textContent === m.publish_domains_connect())).toBe(false);
  });

  it('#/publish/domains/target/<id> and #/publish/domains/<id> show them in the page', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const client = stubClient({
      publishOverview: vi.fn(async (): Promise<PublishOverview> => ({ projectId: 'p1', targets: [aTarget()], domains: [working()] })),
      domainBinding: vi.fn(async () => working()),
    });
    await renderPublishPage(root, { client, projectId: 'p1', sub: 'domains/target/target-live', go: vi.fn() });
    await settle();
    expect(root.querySelector('#pub-domains-title')?.textContent).toBe(m.publish_domains_title({ environment: m.publish_env_live() }));
    await renderPublishPage(root, { client, projectId: 'p1', sub: 'domains/bind-1', go: vi.fn() });
    await settle();
    expect(root.querySelector('#pub-domain-detail-title')?.textContent).toBe('pelda.hu');
  });
});

describe('the Live card and its domain (M2-12)', () => {
  function mountPage(overview: PublishOverview) {
    const root = document.createElement('div');
    document.body.append(root);
    const client = stubClient({ publishOverview: vi.fn(async () => overview) });
    const go = vi.fn();
    return { root, go, render: () => renderPublishPage(root, { client, projectId: 'p1', sub: null, go }) };
  }
  const live = (root: HTMLElement) => root.querySelector<HTMLElement>('.pub-card[data-env="live"]')!;

  it('the address is the primary domain only once its HTTPS is ok', async () => {
    for (const tlsState of ['unknown', 'pending', 'failed'] as const) {
      const p = mountPage({ projectId: 'p1', targets: [aTarget()], domains: [aConnectedBinding({ dnsState: 'ok', tlsState })] });
      await p.render();
      expect(live(p.root).querySelector('.pub-card__address a')?.getAttribute('href'), tlsState).toBe('https://shop.vercel.app');
      p.root.remove();
    }
    const ok = mountPage({ projectId: 'p1', targets: [aTarget()], domains: [working()] });
    await ok.render();
    expect(live(ok.root).querySelector('.pub-card__address a')?.getAttribute('href')).toBe('https://pelda.hu');
    // To www once www is the address.
    const www = mountPage({ projectId: 'p1', targets: [aTarget()], domains: [working({ wwwMode: 'to_www', address: 'www.pelda.hu' })] });
    await www.render();
    expect(live(www.root).querySelector('.pub-card__address a')?.getAttribute('href')).toBe('https://www.pelda.hu');
  });

  it('the Domain line names the primary domain and its state; HTTPS says the domain’s', async () => {
    const p = mountPage({ projectId: 'p1', targets: [aTarget()], domains: [aBinding({ id: 'bind-2', host: 'shop.pelda.hu', name: 'shop.pelda.hu', primary: false }), aConnectedBinding({ dnsState: 'propagating' })] });
    await p.render();
    const domain = live(p.root).querySelector('.pub-card__domain')!;
    expect(domain.textContent).toContain('pelda.hu');
    expect(domain.textContent).not.toContain('shop.pelda.hu');
    expect(domain.textContent).toContain(m.publish_domain_state_waiting_dns());
    expect(live(p.root).querySelector('.pub-card__https')?.textContent).toContain(m.publish_domain_tls_unknown());
  });

  it('a domain change that runs is a quiet line on the Domain fact, never a publish', async () => {
    const domainRun = { ...aRun({ id: 'run-d', state: 'running', finishedAt: null }), bindingId: 'bind-1', action: 'connect' as const };
    const p = mountPage({ projectId: 'p1', targets: [aTarget({ domainRun })], domains: [aBinding({ activeRunId: 'run-d' })] });
    await p.render();
    const card = live(p.root);
    expect(card.querySelector('.pub-card__domain')?.textContent).toContain(m.publish_domain_changing());
    expect(card.querySelector('.pub-card__domain a')?.getAttribute('href')).toBe('#/publish/runs/run-d');
    expect(card.querySelector<HTMLElement>('.pub-state')!.dataset.state).toBe('live');
    expect(card.querySelector('.pub-card__run')).toBeNull();
  });

  it('a domain change that failed is said through the domain’s last change, not as a failed publish', async () => {
    const domainRun = { ...aRun({ id: 'run-d', state: 'failed' }), bindingId: 'bind-1', action: 'connect' as const };
    const p = mountPage({ projectId: 'p1', targets: [aTarget({ domainRun })], domains: [aBinding({ lastRunId: 'run-d', lastChange: { action: 'connect', outcome: 'failed', reason: 'domain_in_other_account' } })] });
    await p.render();
    const card = live(p.root);
    expect(card.querySelector('.pub-card__domain')?.textContent).toContain(m.publish_domain_change_failed());
    expect(card.textContent).not.toContain(m.publish_card_last_failed());
    expect(card.querySelector<HTMLElement>('.pub-state')!.dataset.state).toBe('live');
  });

  it('Manage Domain opens the domains of Live; the note that an own domain comes later is gone', async () => {
    const p = mountPage({ projectId: 'p1', targets: [aTarget(), aTestTarget({ liveRelease: aTarget().liveRelease, lastRun: aRun({ id: 'run-t' }) })], domains: [] });
    await p.render();
    [...live(p.root).querySelectorAll('button')].find((b) => b.textContent === m.publish_action_manage_domain())!.click();
    expect(p.go).toHaveBeenCalledWith('#/publish/domains/target/target-live');
    // Test keeps its test address, and says so.
    const test = p.root.querySelector<HTMLElement>('.pub-card[data-env="test"]')!;
    [...test.querySelectorAll('button')].find((b) => b.textContent === m.publish_action_manage_domain())!.click();
    expect(test.querySelector('.pub-card__domain-note')?.textContent).toContain(m.publish_domain_live_only_note());
    expect(p.root.textContent).not.toContain('comes in a later version');
  });
});

describe('fix round 1 of Tasks 9 and 10: the detail and the card', () => {
  it('a domain run that needs a decision says so, with its run, on the detail and the card (Minor 2)', async () => {
    const domainRun = { ...aRun({ id: 'run-9', state: 'needs_decision', finishedAt: null }), bindingId: 'bind-1', action: 'connect' as const };
    const binding = working({ activeRunId: 'run-9' });
    const d = mount(binding, { publishOverview: vi.fn(async (): Promise<PublishOverview> => ({ projectId: 'p1', targets: [aTarget({ domainRun })], domains: [binding] })) });
    await d.show();
    expect(d.el.textContent).toContain(m.publish_domain_needs_decision());
    expect(d.el.querySelector('a[href="#/publish/runs/run-9"]')).not.toBeNull();
    d.el.remove();

    const root = document.createElement('div');
    document.body.append(root);
    const client = stubClient({ publishOverview: vi.fn(async (): Promise<PublishOverview> => ({ projectId: 'p1', targets: [aTarget({ domainRun })], domains: [binding] })) });
    await renderPublishPage(root, { client, projectId: 'p1', sub: null, go: vi.fn() });
    const card = root.querySelector<HTMLElement>('.pub-card[data-env="live"]')!;
    expect(card.querySelector('.pub-card__domain')?.textContent).toContain(m.publish_domain_needs_decision());
    expect(card.querySelector('.pub-card__domain')?.textContent).not.toContain(m.publish_domain_changing());
  });

  it('a failed change is said with its reason\u2019s details (Minor 4)', async () => {
    const d = mount(working({ lastRunId: 'run-8', lastChange: { action: 'records', outcome: 'failed', reason: 'plan_changed', params: { cause: 'zone_changed', name: 'www' } } }));
    await d.show();
    expect(d.el.textContent).toContain(m.publish_reason_plan_changed_zone_changed({ name: 'www' }));
  });

  it('the redirect plan of Make Primary names the account (Minor 5)', async () => {
    const d = mount(working(), { makeDomainPrimary: vi.fn(async () => ({ binding: working(), plan: aDnsPlan('redirect') })) });
    await d.show();
    d.button(m.publish_domain_make_host_primary({ host: 'www.pelda.hu' }))!.click();
    await settle();
    const plan = d.el.querySelector<HTMLElement>('.pub-plan')!;
    expect(plan.textContent).toContain('Acme');
    expect(plan.textContent).not.toContain(m.publish_plan_account_unknown());
  });
});

describe('the final review: the detail', () => {
  it('a domain plan has no Downtime line: the Disconnect confirm says only what really happens to the address (I1)', async () => {
    const d = mount(working(), { createDomainPlan: vi.fn(async () => aDnsPlan('disconnect')) });
    await d.show();
    d.button(m.publish_domain_disconnect())!.click();
    await settle();
    const dialog = document.querySelector<HTMLElement>('dialog[role="alertdialog"]')!;
    const plan = dialog.querySelector<HTMLElement>('.pub-plan')!;
    const labels = [...plan.querySelectorAll('.pub-plan__fact dt')].map((dt) => dt.textContent);
    expect(labels).not.toContain(m.publish_plan_downtime());
    expect(plan.textContent).not.toContain(m.publish_downtime_none());
    // What happens to the address is the primary note's: Live goes back to its Vercel address.
    expect(dialog.textContent).toContain(m.publish_domain_disconnect_primary_note({ address: 'shop.vercel.app' }));
    // A publish plan keeps its Downtime line.
    const publish = renderPlanSummary(aPlan(), { primaryLabel: 'Approve', onApprove: async () => undefined, onCancel: () => undefined });
    expect(publish.textContent).toContain(m.publish_downtime_none());
  });
});

describe('the final review: the ownership path and the watch (I4)', () => {
  const owned = (over: Partial<DomainBindingView> = {}): DomainBindingView => aBinding({
    ownership: { type: 'TXT', name: '_vercel', value: 'vc-domain-verify=pelda.hu,abc123' }, dnsState: 'ok', ownershipInPlace: true,
    records: [{ type: 'TXT', name: '_vercel', values: ['vc-domain-verify=pelda.hu,abc123'] }],
    check: { checkedAt: '2026-10-22T10:00:00.000Z', nextAt: '2026-10-22T10:01:00.000Z', watchingSince: '2026-10-22T09:58:00.000Z', watchOver: false, couldNotCheck: false, records: [], https: [] },
    ...over,
  });

  it('the TXT in place says so on the detail, and its next step is to connect the domain again', async () => {
    const d = mount(owned());
    await d.show();
    expect(d.el.querySelector('.pub-domain-badge')?.textContent).toBe(m.publish_domain_state_ownership_set());
    expect(d.el.querySelector('.pub-domain-states__ownership')?.textContent).toContain(m.publish_domain_attach_ownership_set());
    expect(d.el.textContent).not.toContain(m.publish_domain_attach_ownership());
    d.button(m.publish_domain_connect_again({ domain: 'pelda.hu' }))!.click();
    expect(d.go).toHaveBeenCalledWith('#/publish/domains/bind-1/setup');
  });

  it('the card says it too', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const binding = owned();
    const client = stubClient({ publishOverview: vi.fn(async (): Promise<PublishOverview> => ({ projectId: 'p1', targets: [aTarget()], domains: [binding] })) });
    await renderPublishPage(root, { client, projectId: 'p1', sub: null, go: vi.fn() });
    expect(root.querySelector('.pub-card[data-env="live"] .pub-card__domain')?.textContent).toContain(m.publish_domain_state_ownership_set());
  });

  it('"stopped checking after two days" only once two days have passed, not when there is just nothing due', async () => {
    const quiet = mount(working({ dnsState: 'missing', tlsState: 'unknown', check: { ...working().check, nextAt: null, watchOver: false } }));
    await quiet.show();
    expect(quiet.el.textContent).not.toContain(m.publish_domain_watch_over());
    quiet.el.remove();

    const over = mount(working({ dnsState: 'missing', tlsState: 'unknown', check: { ...working().check, nextAt: null, watchOver: true } }));
    await over.show();
    expect(over.el.textContent).toContain(m.publish_domain_watch_over());
  });
});

describe('the final review: a check through the network’s own resolver (m5)', () => {
  it('the detail says so, instead of "could not check"', async () => {
    const d = mount(working({ dnsState: 'propagating', tlsState: 'unknown', check: { ...working().check, nextAt: '2026-10-22T10:01:00.000Z', throughNetwork: true } }));
    await d.show();
    expect(d.el.textContent).toContain(m.publish_domain_checked_through_network());
    expect(d.el.textContent).not.toContain(m.publish_domain_could_not_check_line());
  });
});

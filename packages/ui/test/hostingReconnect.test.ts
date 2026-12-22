/**
 * The Orqestria server panel on the Publish page (plan step A1): connect this computer once, see the
 * licence's server places and the project's server, and reconnect a project to one of its servers.
 */
import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostingPanel } from '../app/publish/hostingReconnect';
import { renderPublishPage } from '../app/publish/page';
import { ApiError, type HostingProjectView, type HostingTargetView, type OrqestriaClient } from '../src/client/api';
import { aTarget, settle, stubClient } from './publishFixtures';

afterEach(() => document.body.replaceChildren());

function target(over: Partial<HostingTargetView>): HostingTargetView {
  return {
    targetId: 'tgt_1', projectId: null, hostname: 'lumen-crm.hosting.example', state: 'live', paymentLock: false, adminLock: false,
    dueAt: null, graceEndsAt: null, stoppedAt: null, archiveEligibleAt: null, ...over,
  };
}

function view(over: Partial<HostingProjectView> = {}): HostingProjectView {
  return {
    device: { state: 'registered', licenceId: 'K7Q2M9XD', fingerprint: '85ef 86be ad9a', challenge: null },
    licenceId: 'K7Q2M9XD',
    overview: { licenceId: 'K7Q2M9XD', quota: { entitled: 2, available: 1, reserved: 0, used: 1 }, paymentLock: false, adminLock: false, targets: [] },
    project: { projectId: null, copyOf: null, targets: [] },
    problem: null,
    ...over,
  };
}

async function mount(client: Partial<OrqestriaClient>): Promise<HTMLElement> {
  const panel = new HostingPanel({ client: client as OrqestriaClient });
  document.body.append(panel.el);
  await panel.show('p1');
  await settle();
  return panel.el;
}

const button = (root: HTMLElement, text: string): HTMLButtonElement =>
  [...root.querySelectorAll('button')].find((b) => b.textContent === text) ?? (() => { throw new Error(`no button ${text}`); })();

describe('Orqestria server panel', () => {
  it('connects this computer once, showing the key to compare and taking the code', async () => {
    const hostingView = vi.fn<OrqestriaClient['hostingView']>()
      .mockResolvedValueOnce(view({ device: { state: 'unregistered', licenceId: null, fingerprint: null, challenge: null }, overview: null }))
      .mockResolvedValueOnce(view());
    const hostingConnect = vi.fn(async () => ({ challengeId: 'chl_1', expiresAt: '2026-11-06T10:15:02Z', accountUrl: 'https://orqestria.com/account/licences/42', fingerprint: '85ef 86be ad9a' }));
    const hostingConfirm = vi.fn(async () => ({ confirmed: true as const }));
    const root = await mount({ hostingView, hostingConnect, hostingConfirm });

    expect(root.textContent).toContain(m.publish_hosting_connect_body());
    button(root, m.publish_hosting_connect()).click();
    await settle();

    expect(hostingConnect).toHaveBeenCalledOnce();
    // Confirming is a sequence, so it reads as three numbered steps with the key to compare on its own.
    const steps = [...root.querySelectorAll('.pub-hosting__steps > li')].map((li) => li.textContent ?? '');
    expect(steps).toHaveLength(3);
    expect(steps[0]).toContain(m.publish_hosting_step_open());
    expect(steps[1]).toContain(m.publish_hosting_step_key());
    expect(steps[2]).toContain(m.publish_hosting_step_code());
    expect(root.querySelector('.pub-hosting__key')?.textContent).toBe('85ef 86be ad9a');
    expect(root.querySelector<HTMLAnchorElement>('a[href="https://orqestria.com/account/licences/42"]')?.target).toBe('_blank');
    const code = root.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!;
    code.value = '4821 3907';
    button(root, m.publish_hosting_confirm()).click();
    await settle();

    expect(hostingConfirm).toHaveBeenCalledWith('4821 3907');
    expect(root.textContent).toContain(m.publish_hosting_places({ available: '1', entitled: '2' }));
  });

  it('shows the free places and the project server with its address', async () => {
    const live = target({ projectId: 'prj_1', hostname: 'lumen-crm.hosting.example' });
    const root = await mount({ hostingView: vi.fn(async () => view({ project: { projectId: 'prj_1', copyOf: null, targets: [live] } })) });

    // The places sit beside the title; each server is a row whose state is a word with a dot.
    expect(root.querySelector('.pub-hosting__head .pub-hosting__places')?.textContent).toBe(m.publish_hosting_places({ available: '1', entitled: '2' }));
    expect(root.querySelector<HTMLAnchorElement>('.pub-hosting__server a[href="https://lumen-crm.hosting.example"]')?.textContent).toBe('lumen-crm.hosting.example');
    expect(root.querySelector('.pub-hosting__server .pub-state[data-state="live"]')?.textContent).toBe(m.publish_hosting_state_live());
    expect(root.textContent).not.toContain(m.publish_hosting_choose());
  });

  it('offers the licence servers when the project has none, and asks before taking one over', async () => {
    const held = target({ targetId: 'tgt_held', projectId: 'prj_other', hostname: 'harbor-books.hosting.example' });
    const hostingReconnect = vi.fn<OrqestriaClient['hostingReconnect']>()
      .mockRejectedValueOnce(new ApiError(409, 'conflict', 'taken', { reason: 'confirmation_required' }))
      .mockResolvedValueOnce({ ...held, projectId: 'prj_new' });
    const hostingView = vi.fn(async () => view({ overview: { ...view().overview!, targets: [held] } }));
    const root = await mount({ hostingView, hostingReconnect });

    expect(root.textContent).toContain(m.publish_hosting_choose());
    // The question's frame stays out of sight until there is a question in it.
    expect(root.querySelector<HTMLElement>('.pub-hosting__question')!.hidden).toBe(true);
    root.querySelector<HTMLButtonElement>(`button[aria-label="${m.publish_hosting_reconnect_label({ name: 'harbor-books.hosting.example' })}"]`)!.click();
    await settle();
    expect(hostingReconnect).toHaveBeenLastCalledWith('p1', 'tgt_held', false);
    expect(root.textContent).toContain(m.publish_hosting_takeover({ name: 'harbor-books.hosting.example' }));
    expect(root.querySelector<HTMLElement>('.pub-hosting__question')!.hidden).toBe(false);

    button(root, m.publish_hosting_takeover_confirm()).click();
    await settle();
    expect(hostingReconnect).toHaveBeenLastCalledWith('p1', 'tgt_held', true);
    expect(hostingView).toHaveBeenCalledTimes(2);
  });

  it('offers to get a server when no place is free, through a link bound to the licence', async () => {
    const hostingCheckout = vi.fn(async () => ({ checkoutUrl: 'https://orqestria.com/account/hosting/checkout/Xq3vT9bWm2LpR7cZ0dKf8hJ4nYs6Ua1EoGi5Ct-_wB0', expiresAt: '2026-11-07T10:30:00Z' }));
    const root = await mount({ hostingView: vi.fn(async () => view({ overview: { ...view().overview!, quota: { entitled: 0, available: 0, reserved: 0, used: 0 } } })), hostingCheckout });

    expect(root.textContent).toContain(m.publish_hosting_no_places());
    // Without a place there is one thing to say and one thing to do.
    expect(root.textContent).not.toContain(m.publish_hosting_project_none());
    const buy = button(root, m.publish_hosting_buy());
    expect(buy.classList.contains('cai-button--dark')).toBe(true);
    buy.click();
    await settle();
    expect(hostingCheckout).toHaveBeenCalledOnce();
    // The link is the licence's own, and opens on orqestria.com.
    const go = [...root.querySelectorAll('a')].find((a) => a.textContent === m.publish_hosting_buy_continue());
    expect([go?.href, go?.target]).toEqual(['https://orqestria.com/account/hosting/checkout/Xq3vT9bWm2LpR7cZ0dKf8hJ4nYs6Ua1EoGi5Ct-_wB0', '_blank']);
    // With no server to choose there is no question to ask, so no empty frame or alert waits for one.
    expect(root.querySelector('.pub-hosting__question')).toBeNull();
    expect([...root.querySelectorAll('[role="alert"]')].filter((el) => el.textContent === '')).toHaveLength(0);
  });

  it('reports a copied folder and gives it its own link', async () => {
    const hostingSeparate = vi.fn(async () => ({ separated: true as const }));
    const hostingView = vi.fn<OrqestriaClient['hostingView']>()
      .mockResolvedValueOnce(view({ project: { projectId: 'prj_same', copyOf: 'Lumen CRM', targets: [] } }))
      .mockResolvedValueOnce(view());
    const root = await mount({ hostingView, hostingSeparate });

    expect(root.textContent).toContain(m.publish_hosting_copy({ name: 'Lumen CRM' }));
    button(root, m.publish_hosting_separate()).click();
    await settle();
    expect(hostingSeparate).toHaveBeenCalledWith('p1');
    expect(root.textContent).not.toContain(m.publish_hosting_copy({ name: 'Lumen CRM' }));
  });

  it('shows a waiting confirmation after a restart', async () => {
    const root = await mount({ hostingView: vi.fn(async () => view({ overview: null, device: { state: 'pending', licenceId: 'K7Q2M9XD', fingerprint: '85ef 86be ad9a', challenge: { challengeId: 'chl_1', expiresAt: '2026-11-06T10:15:02Z', accountUrl: 'https://orqestria.com/account/licences/42' } } })) });

    expect(root.querySelector('.pub-hosting__key')?.textContent).toBe('85ef 86be ad9a');
    expect(root.querySelector('input[autocomplete="one-time-code"]')).not.toBeNull();
  });

  it('offers a retry, never a new connection, when a connected computer cannot read its servers', async () => {
    const hostingView = vi.fn<OrqestriaClient['hostingView']>()
      .mockResolvedValueOnce(view({ overview: null, problem: { reason: 'unreachable', message: 'orqestria.com is not reachable.' } }))
      .mockResolvedValueOnce(view());
    const root = await mount({ hostingView });

    expect(root.querySelector('[role="alert"]')?.textContent).toBe('orqestria.com is not reachable.');
    expect([...root.querySelectorAll('button')].map((b) => b.textContent)).not.toContain(m.publish_hosting_connect());
    button(root, m.common_retry()).click();
    await settle();
    expect(root.textContent).toContain(m.publish_hosting_places({ available: '1', entitled: '2' }));
  });

  it('says when there is no licence and offers to buy or enter a licence code, or reports a locked key store', async () => {
    const openLicence = vi.fn();
    const panel = new HostingPanel({
      client: { hostingView: vi.fn(async () => view({ licenceId: null, overview: null, device: { state: 'unregistered', licenceId: null, fingerprint: null, challenge: null } })) } as unknown as OrqestriaClient,
      openLicence,
    });
    document.body.append(panel.el);
    await panel.show('p1');
    await settle();

    expect(panel.el.textContent).toContain(m.publish_hosting_no_licence());
    expect(panel.el.textContent).toContain(m.publish_hosting_specs());
    const buy = panel.el.querySelector<HTMLAnchorElement>('a[href="https://orqestria.com/price"]');
    expect(buy?.textContent).toBe(m.publish_hosting_buy_licence());
    button(panel.el, m.publish_hosting_enter_licence()).click();
    expect(openLicence).toHaveBeenCalledOnce();

    const locked = await mount({ hostingView: vi.fn(async () => view({ overview: null, device: { state: 'store_unavailable', licenceId: null, fingerprint: null, challenge: null } })) });
    expect(locked.querySelector('[role="alert"]')?.textContent).toBe(m.publish_hosting_store_unavailable());
  });

  it('shows free places and specs from the licence before pairing, and pairs on demand when publishing', async () => {
    const unpaired = view({ device: { state: 'unregistered', licenceId: null, fingerprint: null, challenge: null } });
    const hostingView = vi.fn<OrqestriaClient['hostingView']>()
      .mockResolvedValueOnce(unpaired)
      .mockResolvedValue(view());
    const hostingConnect = vi.fn(async () => ({ challengeId: 'chl_1', expiresAt: '2026-11-06T10:15:02Z', accountUrl: 'https://orqestria.com/account/licences/42', fingerprint: '85ef 86be ad9a' }));
    const hostingConfirm = vi.fn(async () => ({ confirmed: true as const }));
    const hostingPrepareRelease = vi.fn(async () => ({
      state: 'ready' as const,
      draft: {
        draftId: `rel_${'0'.repeat(32)}`, licenceId: 'K7Q2M9XD', projectId: 'prj_1', targetId: null, kind: 'create' as const, deployAfterCreate: true,
        revision: { sha: '1234567890abcdef1234567890abcdef12345678' }, settings: { port: 3000, healthPath: '/health' },
        releaseDigest: `sha256:${'b'.repeat(64)}`, approvalDigest: `sha256:${'c'.repeat(64)}`, size: 2048, blockers: [], warnings: [],
      },
    }));
    const root = await mount({ hostingView, hostingConnect, hostingConfirm, hostingPrepareRelease });

    expect(root.querySelector('.pub-hosting__head .pub-hosting__places')?.textContent).toBe(m.publish_hosting_places({ available: '1', entitled: '2' }));
    expect(root.textContent).toContain(m.publish_hosting_specs());
    button(root, m.publish_hosting_release_new()).click();
    await settle();

    expect(hostingConnect).toHaveBeenCalledOnce();
    const code = root.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!;
    code.value = '4821 3907';
    button(root, m.publish_hosting_confirm()).click();
    await settle(12);

    expect(hostingConfirm).toHaveBeenCalledWith('4821 3907');
    expect(hostingPrepareRelease).toHaveBeenCalledWith('p1', null);
  });

  it('sits on the Publish page under the environments', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const client = stubClient({
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget()], drafts: [] }) as never),
      goLiveStatus: vi.fn(async () => null as never),
      hostingView: vi.fn(async () => view()),
    });
    renderPublishPage(root, { client, projectId: 'p1', sub: null, go: () => {} });
    await settle();

    expect(client.hostingView).toHaveBeenCalledWith('p1');
    expect(root.querySelector('.pub-hosting h2')?.textContent).toBe(m.publish_hosting_title());
  });
});

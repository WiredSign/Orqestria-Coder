/**
 * Plan step A3: publishing to an Orqestria server from the Publish menu. The first release of a
 * supported project takes two clicks, every further release its own approval, a full or locked
 * licence says so, a failed step shows what was done and what can go on, buying is followed by a
 * fresh look at the servers, and reconnecting a project starts no release.
 */
import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostingPanel } from '../app/publish/hostingReconnect';
import { publishRoute, renderPublishPage } from '../app/publish/page';
import { PublishWizard } from '../app/publish/wizard';
import {
  ApiError, type HostingOperationView, type HostingProjectView, type HostingReleaseDraftView, type HostingTargetView, type OrqestriaClient,
} from '../src/client/api';
import { aDraft, aQuestion, settle, stubClient } from './publishFixtures';

afterEach(() => document.body.replaceChildren());

const SHA = '1234567890abcdef1234567890abcdef12345678';
const DIGEST = `sha256:${'b'.repeat(64)}`;
const APPROVAL = `sha256:${'c'.repeat(64)}`;

function target(over: Partial<HostingTargetView> = {}): HostingTargetView {
  return {
    targetId: 'tgt_1', projectId: 'prj_1', hostname: 'k3m9x2qa.apps.orqestria.com', state: 'live', paymentLock: false, adminLock: false,
    dueAt: null, graceEndsAt: null, stoppedAt: null, archiveEligibleAt: null, ...over,
  };
}

function view(over: Partial<HostingProjectView> = {}, quota = { entitled: 1, available: 1, reserved: 0, used: 0 }): HostingProjectView {
  return {
    device: { state: 'registered', licenceId: 'K7Q2M9XD', fingerprint: '85ef 86be ad9a', challenge: null },
    licenceId: 'K7Q2M9XD',
    overview: { licenceId: 'K7Q2M9XD', quota, paymentLock: false, adminLock: false, targets: [] },
    project: { projectId: null, copyOf: null, targets: [] },
    problem: null,
    ...over,
  };
}

function draft(over: Partial<HostingReleaseDraftView> = {}): HostingReleaseDraftView {
  return {
    draftId: `rel_${'0'.repeat(32)}`, licenceId: 'K7Q2M9XD', projectId: 'prj_1', targetId: null, kind: 'create', deployAfterCreate: true,
    revision: { sha: SHA }, settings: { port: 3000, healthPath: '/health' }, releaseDigest: DIGEST, approvalDigest: APPROVAL, size: 2048,
    blockers: [], warnings: [], ...over,
  };
}

function operation(over: Partial<HostingOperationView> = {}): HostingOperationView {
  return { operationId: 'op_1', targetId: 'tgt_1', kind: 'create', status: 'accepted', step: null, updatedAt: '2026-11-07T09:00:00Z', errorCode: null, retryAt: null, ...over };
}

async function mount(client: Partial<OrqestriaClient>, options: { release?: boolean } = {}, wait: (ms: number) => Promise<void> = async () => {}): Promise<HTMLElement> {
  const panel = new HostingPanel({ client: client as OrqestriaClient, wait });
  document.body.append(panel.el);
  await panel.show('p1', options);
  await settle(12);
  (mount as { panel?: HostingPanel }).panel = panel;
  return panel.el;
}
const lastPanel = (): HostingPanel => (mount as { panel?: HostingPanel }).panel!;
/** A wait that lets a test's settle() run between two looks. */
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const buttons = (root: HTMLElement): HTMLButtonElement[] => [...root.querySelectorAll('button')];
const button = (root: HTMLElement, text: string): HTMLButtonElement =>
  buttons(root).find((b) => b.textContent === text) ?? (() => { throw new Error(`no button ${text}; have ${buttons(root).map((b) => b.textContent).join(', ')}`); })();

describe('publishing to an Orqestria server', () => {
  it('takes a supported project to a new server in two clicks: publish, then approve', async () => {
    const hostingPrepareRelease = vi.fn<OrqestriaClient['hostingPrepareRelease']>()
      .mockResolvedValueOnce({ state: 'analysing' })
      .mockResolvedValueOnce({ state: 'ready', draft: draft() });
    const hostingSubmitRelease = vi.fn(async () => operation({ status: 'accepted' }));
    const hostingOperation = vi.fn<OrqestriaClient['hostingOperation']>()
      .mockResolvedValueOnce(operation({ status: 'running', step: 'verify_dns' }))
      .mockResolvedValueOnce(operation({ status: 'succeeded', step: 'release_live' }));
    const hostingView = vi.fn<OrqestriaClient['hostingView']>()
      .mockResolvedValueOnce(view())
      .mockResolvedValue(view({ project: { projectId: 'prj_1', copyOf: null, targets: [target()] } }, { entitled: 1, available: 0, reserved: 0, used: 1 }));
    const root = await mount({ hostingView, hostingPrepareRelease, hostingSubmitRelease, hostingOperation });

    button(root, m.publish_hosting_release_new()).click();
    await settle(12);
    expect(hostingPrepareRelease).toHaveBeenCalledTimes(2);
    expect(hostingPrepareRelease).toHaveBeenLastCalledWith('p1', null);
    // What is approved, said plainly: where, which version, and what will happen.
    const summary = root.querySelector('.pub-hosting__summary')!;
    expect(summary.textContent).toContain(m.publish_hosting_summary_new_server());
    expect(summary.textContent).toContain(SHA.slice(0, 7));
    expect(summary.textContent).toContain(m.publish_hosting_summary_create_body());
    expect(hostingSubmitRelease).not.toHaveBeenCalled();

    button(root, m.publish_hosting_approve()).click();
    await settle(16);
    expect(hostingSubmitRelease).toHaveBeenCalledWith(draft().draftId, APPROVAL);
    expect(hostingOperation).toHaveBeenCalledWith('p1', 'op_1');
    // Live: the panel shows the server again, now the project's, with its address as a link.
    expect(root.querySelector<HTMLAnchorElement>('a[href="https://k3m9x2qa.apps.orqestria.com"]')).not.toBeNull();
  });

  it('a further release to the project\'s server needs its own approval', async () => {
    const live = target();
    const hostingPrepareRelease = vi.fn(async () => ({ state: 'ready' as const, draft: draft({ targetId: 'tgt_1', kind: 'deploy', deployAfterCreate: false }) }));
    const hostingSubmitRelease = vi.fn(async () => operation({ kind: 'deploy', status: 'succeeded', step: 'release_live' }));
    const root = await mount({
      hostingView: vi.fn(async () => view({ project: { projectId: 'prj_1', copyOf: null, targets: [live] } }, { entitled: 1, available: 0, reserved: 0, used: 1 })),
      hostingPrepareRelease, hostingSubmitRelease, hostingOperation: vi.fn(),
    });

    button(root, m.publish_hosting_release_here()).click();
    await settle(12);
    expect(hostingPrepareRelease).toHaveBeenCalledWith('p1', 'tgt_1');
    expect(root.querySelector('.pub-hosting__summary')!.textContent).toContain(live.hostname!);
    expect(root.querySelector('.pub-hosting__summary')!.textContent).toContain(m.publish_hosting_summary_deploy_body());
    expect(hostingSubmitRelease).not.toHaveBeenCalled();

    button(root, m.publish_hosting_approve()).click();
    await settle(12);
    expect(hostingSubmitRelease).toHaveBeenCalledOnce();
  });

  it('names what blocks a release and offers no approval', async () => {
    const root = await mount({
      hostingView: vi.fn(async () => view()),
      hostingPrepareRelease: vi.fn(async () => ({ state: 'ready' as const, draft: draft({
        releaseDigest: null, approvalDigest: null, settings: null,
        blockers: [{ code: 'ssh_dockerfile_missing' }, { code: 'incompatible', params: { reason: 'needs_persistent_disk' } }],
      }) })),
      hostingSubmitRelease: vi.fn(),
    });
    button(root, m.publish_hosting_release_new()).click();
    await settle(12);

    expect(root.textContent).toContain(m.publish_hosting_blocked_title());
    expect(root.querySelectorAll('.pub-hosting__blockers li')).toHaveLength(2);
    expect(buttons(root).some((b) => b.textContent === m.publish_hosting_approve())).toBe(false);
  });

  it('says when the licence has no free place or is locked, and offers no release then', async () => {
    const full = await mount({ hostingView: vi.fn(async () => view({}, { entitled: 1, available: 0, reserved: 1, used: 0 })) });
    expect(buttons(full).some((b) => b.textContent === m.publish_hosting_release_new())).toBe(false);
    expect(button(full, m.publish_hosting_buy())).toBeTruthy();
    document.body.replaceChildren();

    const paused = target({ paymentLock: true });
    const locked = await mount({ hostingView: vi.fn(async () => view({ project: { projectId: 'prj_1', copyOf: null, targets: [paused] } })) });
    const release = button(locked, m.publish_hosting_release_here());
    expect(release.disabled).toBe(true);
    expect(locked.textContent).toContain(m.publish_hosting_payment_paused());
  });

  it('a step that failed shows what was done, the reason, and a way on', async () => {
    const root = await mount({
      hostingView: vi.fn(async () => view()),
      hostingPrepareRelease: vi.fn(async () => ({ state: 'ready' as const, draft: draft() })),
      hostingSubmitRelease: vi.fn(async () => operation()),
      hostingOperation: vi.fn(async () => operation({ status: 'failed', step: 'verify_dns', errorCode: 'dns_mismatch' })),
    });
    button(root, m.publish_hosting_release_new()).click();
    await settle(12);
    button(root, m.publish_hosting_approve()).click();
    await settle(16);

    const steps = [...root.querySelectorAll('.pub-hosting__progress li')];
    const state = (label: string) => steps.find((li) => li.textContent?.includes(label))?.getAttribute('data-state');
    expect(state(m.publish_hosting_progress_create_machine())).toBe('done');
    expect(state(m.publish_hosting_progress_verify_dns())).toBe('failed');
    expect(state(m.publish_hosting_progress_deploy_release())).toBe('todo');
    expect(root.textContent).toContain(m.publish_hosting_error_dns_mismatch());
    expect(root.querySelector('.pub-hosting__flow-title')?.textContent).toBe(m.publish_hosting_progress_stopped());
    expect(button(root, m.publish_hosting_again())).toBeTruthy();
  });

  it('an upload cut short offers to send the same approved version again', async () => {
    const hostingSubmitRelease = vi.fn<OrqestriaClient['hostingSubmitRelease']>()
      .mockRejectedValueOnce(new ApiError(400, 'validation_error', m.srv_publish_hosting_upload_interrupted(), { reason: 'upload_interrupted', operationId: 'op_1' }))
      .mockResolvedValueOnce(operation({ status: 'succeeded', step: 'release_live' }));
    const root = await mount({
      hostingView: vi.fn(async () => view()),
      hostingPrepareRelease: vi.fn(async () => ({ state: 'ready' as const, draft: draft() })),
      hostingSubmitRelease, hostingOperation: vi.fn(),
    });
    button(root, m.publish_hosting_release_new()).click();
    await settle(12);
    button(root, m.publish_hosting_approve()).click();
    await settle(12);

    expect(root.textContent).toContain(m.srv_publish_hosting_upload_interrupted());
    button(root, m.publish_hosting_resend()).click();
    await settle(12);
    expect(hostingSubmitRelease).toHaveBeenCalledTimes(2);
    expect(hostingSubmitRelease).toHaveBeenLastCalledWith(draft().draftId, APPROVAL);
  });

  it('looks at the servers again when the person comes back from buying', async () => {
    const hostingView = vi.fn<OrqestriaClient['hostingView']>()
      .mockResolvedValueOnce(view({}, { entitled: 0, available: 0, reserved: 0, used: 0 }))
      .mockResolvedValue(view());
    const root = await mount({ hostingView, hostingCheckout: vi.fn(async () => ({ checkoutUrl: 'https://orqestria.com/account/hosting/checkout/Xq3vT9bWm2LpR7cZ0dKf8hJ4nYs6Ua1EoGi5Ct-_wB0', expiresAt: '2026-11-07T10:30:00Z' })) });
    button(root, m.publish_hosting_buy()).click();
    await settle(6);
    const buy = root.querySelector<HTMLAnchorElement>('a[href="https://orqestria.com/account/hosting/checkout/Xq3vT9bWm2LpR7cZ0dKf8hJ4nYs6Ua1EoGi5Ct-_wB0"]')!;

    // Coming back to the window is no reason to ask orqestria.com again by itself.
    window.dispatchEvent(new Event('focus'));
    await settle(12);
    expect(hostingView).toHaveBeenCalledTimes(1);

    buy.addEventListener('click', (event) => event.preventDefault());
    buy.click();
    window.dispatchEvent(new Event('focus'));
    await settle(12);
    expect(hostingView).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new Event('focus'));
    await settle(12);
    expect(hostingView, 'once after each visit to the shop').toHaveBeenCalledTimes(2);
    expect(button(root, m.publish_hosting_release_new())).toBeTruthy();
  });

  it('reconnecting a project to a server starts no release', async () => {
    const other = target({ projectId: null });
    const hostingReconnect = vi.fn(async () => other);
    const hostingPrepareRelease = vi.fn();
    const hostingSubmitRelease = vi.fn();
    const root = await mount({ hostingView: vi.fn(async () => view({ overview: { ...view().overview!, targets: [other] } })), hostingReconnect, hostingPrepareRelease, hostingSubmitRelease });
    button(root, m.publish_hosting_reconnect()).click();
    await settle(12);
    expect(hostingReconnect).toHaveBeenCalledOnce();
    expect(hostingPrepareRelease).not.toHaveBeenCalled();
    expect(hostingSubmitRelease).not.toHaveBeenCalled();
  });

  it('an answer that may not have arrived sends the same approved version again, never a new one', async () => {
    const hostingSubmitRelease = vi.fn<OrqestriaClient['hostingSubmitRelease']>()
      .mockRejectedValueOnce(new ApiError(400, 'validation_error', m.srv_publish_hosting_unreachable(), { reason: 'unreachable' }))
      .mockResolvedValueOnce(operation({ status: 'succeeded', step: 'release_live' }));
    const hostingPrepareRelease = vi.fn(async () => ({ state: 'ready' as const, draft: draft() }));
    const root = await mount({ hostingView: vi.fn(async () => view()), hostingPrepareRelease, hostingSubmitRelease, hostingOperation: vi.fn() });
    button(root, m.publish_hosting_release_new()).click();
    await settle(12);
    button(root, m.publish_hosting_approve()).click();
    await settle(12);

    expect(buttons(root).some((b) => b.textContent === m.publish_hosting_again())).toBe(false);
    button(root, m.publish_hosting_resend()).click();
    await settle(12);
    expect(hostingPrepareRelease).toHaveBeenCalledOnce();
    expect(hostingSubmitRelease).toHaveBeenLastCalledWith(draft().draftId, APPROVAL);
  });

  it('a release that was switched back says so: where it failed, and that the previous version serves', async () => {
    const live = target();
    const rolledBack = await mount({
      hostingView: vi.fn(async () => view({ project: { projectId: 'prj_1', copyOf: null, targets: [live] } }, { entitled: 1, available: 0, reserved: 0, used: 1 })),
      hostingPrepareRelease: vi.fn(async () => ({ state: 'ready' as const, draft: draft({ targetId: 'tgt_1', kind: 'deploy', deployAfterCreate: false }) })),
      hostingSubmitRelease: vi.fn(async () => operation({ kind: 'deploy' })),
      hostingOperation: vi.fn(async () => operation({ kind: 'deploy', status: 'failed', step: 'verify_restore', errorCode: 'deploy_failed' })),
    });
    button(rolledBack, m.publish_hosting_release_here()).click();
    await settle(12);
    button(rolledBack, m.publish_hosting_approve()).click();
    await settle(16);
    const state = (root: HTMLElement, label: string) => [...root.querySelectorAll('.pub-hosting__progress li')].find((li) => li.textContent === label)?.getAttribute('data-state');
    expect([...rolledBack.querySelectorAll('.pub-hosting__progress li')].map((li) => li.textContent)).toEqual([
      m.publish_hosting_progress_deploy_release(), m.publish_hosting_progress_verify_release(), m.publish_hosting_progress_restore_release(),
    ]);
    expect(state(rolledBack, m.publish_hosting_progress_deploy_release())).toBe('failed');
    expect(state(rolledBack, m.publish_hosting_progress_verify_release())).toBe('todo');
    expect(state(rolledBack, m.publish_hosting_progress_restore_release())).toBe('done');
    expect(rolledBack.querySelector('.pub-hosting__flow-title')?.textContent).toBe(m.publish_hosting_progress_rolled_back());
    document.body.replaceChildren();

    const switching = await mount({
      hostingView: vi.fn(async () => view({ project: { projectId: 'prj_1', copyOf: null, targets: [live] } }, { entitled: 1, available: 0, reserved: 0, used: 1 })),
      hostingPrepareRelease: vi.fn(async () => ({ state: 'ready' as const, draft: draft({ targetId: 'tgt_1', kind: 'deploy', deployAfterCreate: false }) })),
      hostingSubmitRelease: vi.fn(async () => operation({ kind: 'deploy', status: 'running', step: 'restore_release', errorCode: 'release_unhealthy' })),
      hostingOperation: vi.fn(),
    }, {}, () => new Promise(() => {}));
    button(switching, m.publish_hosting_release_here()).click();
    await settle(12);
    button(switching, m.publish_hosting_approve()).click();
    await settle(12);
    expect(state(switching, m.publish_hosting_progress_deploy_release())).toBe('done');
    expect(state(switching, m.publish_hosting_progress_verify_release())).toBe('failed');
    expect(state(switching, m.publish_hosting_progress_restore_release())).toBe('now');
  });

  it('stops looking once the panel is gone, and picks the release up again when it comes back', async () => {
    const hostingOperation = vi.fn(async () => operation({ status: 'running', step: 'create_machine' }));
    const root = await mount({
      hostingView: vi.fn(async () => view()),
      hostingPrepareRelease: vi.fn(async () => ({ state: 'ready' as const, draft: draft() })),
      hostingSubmitRelease: vi.fn(async () => operation({ status: 'accepted' })),
      hostingOperation,
    }, {}, tick);
    button(root, m.publish_hosting_release_new()).click();
    await settle(12);
    button(root, m.publish_hosting_approve()).click();
    await settle(12);
    expect(hostingOperation.mock.calls.length).toBeGreaterThan(0);

    root.remove();
    await settle(12);
    const after = hostingOperation.mock.calls.length;
    await settle(24);
    expect(hostingOperation.mock.calls.length, 'no looks while the panel is not on the page').toBe(after);

    // Back on the page: the operation is followed again, not a new release prepared.
    document.body.append(root);
    await lastPanel().show('p1', { release: true });
    await settle(12);
    expect(hostingOperation.mock.calls.length).toBeGreaterThan(after);
    expect(root.querySelector('.pub-hosting__progress')).not.toBeNull();
    root.remove();
    await settle(6);
  });

  it('gives up looking after many failed reads, and looks again on request', async () => {
    const hostingOperation = vi.fn<OrqestriaClient['hostingOperation']>().mockRejectedValue(new ApiError(400, 'validation_error', m.srv_publish_hosting_unreachable(), { reason: 'unreachable' }));
    const root = await mount({
      hostingView: vi.fn(async () => view()),
      hostingPrepareRelease: vi.fn(async () => ({ state: 'ready' as const, draft: draft() })),
      hostingSubmitRelease: vi.fn(async () => operation({ status: 'accepted' })),
      hostingOperation,
    });
    button(root, m.publish_hosting_release_new()).click();
    await settle(12);
    button(root, m.publish_hosting_approve()).click();
    await settle(80);
    expect(hostingOperation).toHaveBeenCalledTimes(10);
    hostingOperation.mockResolvedValue(operation({ status: 'succeeded', step: 'release_live' }));
    button(root, m.publish_hosting_check_again()).click();
    await settle(12);
    expect(hostingOperation).toHaveBeenCalledTimes(11);
  });

  it('opened from the host picker twice, it keeps the release it started', async () => {
    const hostingPrepareRelease = vi.fn(async () => ({ state: 'ready' as const, draft: draft() }));
    const root = await mount({ hostingView: vi.fn(async () => view()), hostingPrepareRelease }, { release: true });
    await lastPanel().show('p1', { release: true });
    await settle(12);
    expect(hostingPrepareRelease).toHaveBeenCalledOnce();
    expect(root.querySelector('.pub-hosting__summary')).not.toBeNull();
  });

  it('the picker\'s address opens the release once and is then the plain Publish address', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const hostingPrepareRelease = vi.fn(async () => ({ state: 'ready' as const, draft: draft() }));
    const client = stubClient({
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [], drafts: [] }) as never),
      goLiveStatus: vi.fn(async () => null as never), hostingView: vi.fn(async () => view()), hostingPrepareRelease,
    });
    location.hash = '#/publish/orqestria';
    await renderPublishPage(root, { client, projectId: 'p1', sub: 'orqestria', go: () => {} });
    await settle(12);
    expect(hostingPrepareRelease).toHaveBeenCalledOnce();
    expect(location.hash).toBe('#/publish');
    location.hash = '';
  });

  it('opened from the host picker, it starts the release at once', async () => {
    const hostingPrepareRelease = vi.fn(async () => ({ state: 'ready' as const, draft: draft() }));
    const root = await mount({ hostingView: vi.fn(async () => view()), hostingPrepareRelease }, { release: true });
    expect(hostingPrepareRelease).toHaveBeenCalledWith('p1', null);
    expect(root.querySelector('.pub-hosting__summary')).not.toBeNull();
  });
});

describe('the Orqestria route', () => {
  it('#/publish/orqestria is the overview with the Orqestria server release open', () => {
    expect(publishRoute('orqestria')).toEqual({ kind: 'orqestria' });
    expect(publishRoute('orqestria/x')).toEqual({ kind: 'overview' });
  });
});

describe('the host picker', () => {
  const RECOMMEND = aQuestion({ id: 'hosting.recommend', kind: 'choice', options: [{ value: 'vercel', recommended: { code: 'static_site' } }, { value: 'do_app' }] });

  function wizard(hostingView: OrqestriaClient['hostingView']) {
    const client = stubClient({ publishDraft: vi.fn(async () => aDraft(RECOMMEND)), answerPublishQuestion: vi.fn(), hostingView });
    const go = vi.fn();
    const w = new PublishWizard({ client, go });
    document.body.append(w.el);
    return { client, go, el: w.el, show: () => w.show('p1', 'live') };
  }

  it('offers an Orqestria server, recommended while the licence has a free place, and opens its release', async () => {
    const w = wizard(vi.fn(async () => view({}, { entitled: 2, available: 1, reserved: 0, used: 1 })));
    await w.show();
    await settle(12);

    const option = w.el.querySelector<HTMLInputElement>('input[type=radio][value="orqestria"]')!;
    expect(option).not.toBeNull();
    const row = option.closest('.pub-option')!;
    expect(row.textContent).toContain(m.publish_hosting_option());
    expect(row.querySelector('.pub-option__badge')?.textContent).toBe(m.publish_option_recommended());
    expect(row.textContent).toContain(m.publish_hosting_option_free({ available: '1', entitled: '2' }));
    // One recommendation at a time: the host the analysis picked is no longer marked.
    expect(w.el.querySelectorAll('.pub-option__badge')).toHaveLength(1);
    expect(option.checked).toBe(true);

    w.el.querySelector<HTMLButtonElement>('#publish-next')!.click();
    await settle(6);
    expect(w.go).toHaveBeenCalledWith('#/publish/orqestria');
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
  });

  it('is offered only for the Live release of the whole project', async () => {
    for (const draftOver of [{ environment: 'test' as const }, { component: 'web' }]) {
      const client = stubClient({ publishDraft: vi.fn(async () => aDraft(RECOMMEND, draftOver)), answerPublishQuestion: vi.fn(), hostingView: vi.fn(async () => view()) });
      const w = new PublishWizard({ client, go: vi.fn() });
      document.body.append(w.el);
      await w.show('p1', draftOver.environment ?? 'live', draftOver.component);
      await settle(12);
      expect(w.el.querySelector('input[type=radio][value="orqestria"]')).toBeNull();
      document.body.replaceChildren();
    }
  });

  it('without a free place it still shows the way to one, not recommended, and also offers buying when there is no licence yet', async () => {
    const w = wizard(vi.fn(async () => view({}, { entitled: 0, available: 0, reserved: 0, used: 0 })));
    await w.show();
    await settle(12);
    const row = w.el.querySelector<HTMLInputElement>('input[type=radio][value="orqestria"]')!.closest('.pub-option')!;
    expect(row.textContent).toContain(m.publish_hosting_option_buy());
    expect(row.querySelector('.pub-option__badge')).toBeNull();
    expect(w.el.querySelector<HTMLInputElement>('input[type=radio][value="vercel"]')!.checked).toBe(true);
    document.body.replaceChildren();

    const noLic = wizard(vi.fn(async () => view({ licenceId: null, overview: null, device: { state: 'unregistered', licenceId: null, fingerprint: null, challenge: null } })));
    await noLic.show();
    await settle(12);
    const noLicRow = noLic.el.querySelector<HTMLInputElement>('input[type=radio][value="orqestria"]')!.closest('.pub-option')!;
    expect(noLicRow.textContent).toContain(m.publish_hosting_option_no_licence());
    expect(noLicRow.querySelector('.pub-option__badge')).toBeNull();
  });
});

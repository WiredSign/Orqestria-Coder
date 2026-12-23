/**
 * The Publish page (design §9.1–§9.2): the project's environments on cards, the empty state, and
 * the word for the feature in every language.
 */
import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublishPage, publishRoute, renderPublishPage } from '../app/publish/page';
import type { PublishOverview } from '../app/publish/types';
import type { GoLiveStatus } from '../src/client/api';
import { aDraft, aPlan, aQuestion, aRelease, aRun, aTarget, aTestTarget, LOCALES, setLocale, settle, stubClient } from './publishFixtures';

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

function mount(overview: PublishOverview | null, projectId: string | null = 'p1') {
  const root = document.createElement('div');
  document.body.append(root);
  const client = stubClient({ publishOverview: vi.fn(async () => overview!) });
  const go = vi.fn();
  return { root, client, go, render: () => renderPublishPage(root, { client, projectId, sub: null, go }) };
}

const card = (root: HTMLElement, env: string) => root.querySelector<HTMLElement>(`.pub-card[data-env="${env}"]`)!;
const buttons = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('button, a.cai-button')].map((b) => b.textContent?.trim());

describe('an exact agent-proposed plan', () => {
  function setup(over: Parameters<typeof aPlan>[0] = {}) {
    const plan = aPlan({ kind: 'settings', expiresAt: new Date(Date.now() + 60_000).toISOString(), resourceDiff: [{ action: 'change', item: 'ssh_operation', name: 'db.read', paid: false }], sshOperation: { operation: 'db.read', payload: { table: 'customers', columns: ['id'], limit: 10 } }, ...over });
    const root = document.createElement('div'); document.body.append(root);
    const client = stubClient({ publishPlan: vi.fn(async () => plan), publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget()] })), approvePublishPlan: vi.fn(async () => ({ ...plan, state: 'approved' as const })), startPublishRun: vi.fn(async () => aRun()) });
    const go = vi.fn(); const page = new PublishPage(root, { client, go });
    return { plan, root, client, go, page, show: () => page.show('p1', 'plans/plan-1') };
  }
  it('decodes plan routes and opening a link never approves or starts it', async () => {
    expect(publishRoute('plans/plan%20one')).toEqual({ kind: 'plan', planId: 'plan one' });
    const f = setup(); await f.show();
    expect(f.root.querySelector('h2')?.textContent).toBe(m.publish_ssh_run_operation_title());
    expect(f.client.approvePublishPlan).not.toHaveBeenCalled(); expect(f.client.startPublishRun).not.toHaveBeenCalled();
    f.root.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await settle();
    expect(f.client.startPublishRun).not.toHaveBeenCalled();
    f.root.querySelector<HTMLButtonElement>('.pub-plan__approve')!.click(); await settle();
    expect(f.client.approvePublishPlan).toHaveBeenCalledWith(f.plan.id, f.plan.planHash);
    expect(f.client.startPublishRun).toHaveBeenCalledWith(f.plan.id, f.plan.planHash);
    expect(f.go).toHaveBeenCalledWith('#/publish/runs/run-1');
  });
  it('does not start an already approved plan until the owner clicks', async () => {
    const f = setup({ state: 'approved' }); await f.show();
    expect(f.client.startPublishRun).not.toHaveBeenCalled();
    f.root.querySelector<HTMLButtonElement>('.pub-plan__approve')!.click(); await settle();
    expect(f.client.approvePublishPlan).not.toHaveBeenCalled(); expect(f.client.startPublishRun).toHaveBeenCalledOnce();
  });
  it.each([{ expiresAt: '2020-01-01T00:00:00Z' }, { targetId: 'another-project-target' }, { state: 'used' as const }])('refuses expired, foreign or consumed plans: %j', async (over) => {
    const f = setup(over); await f.show();
    expect(f.root.querySelector('[role="alert"]')?.textContent).toBe(m.publish_ssh_plan_unavailable());
    expect(f.root.querySelector('.pub-plan__approve')).toBeNull(); expect(f.client.startPublishRun).not.toHaveBeenCalled();
  });
  it('does not start after the owner leaves while approval is pending', async () => {
    const f = setup(); let finish!: () => void;
    vi.mocked(f.client.approvePublishPlan).mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ ...f.plan, state: 'approved' }); }));
    await f.show(); f.root.querySelector<HTMLButtonElement>('.pub-plan__approve')!.click();
    f.page.hide(); finish(); await settle();
    expect(f.client.startPublishRun).not.toHaveBeenCalled(); expect(f.go).not.toHaveBeenCalled();
  });
});

describe('the Publish page', () => {
  it('with no project it shows the empty state of the app', async () => {
    const { root, client, render } = mount(null, null);
    await render();

    expect(root.querySelector('.cai-empty-state h2')?.textContent).toBe(m.publish_no_project_title());
    expect(client.publishOverview).not.toHaveBeenCalled();
  });

  it('with nothing set up it shows the title and Set Up Publishing', async () => {
    const { root, go, render } = mount({ projectId: 'p1', targets: [] });
    await render();

    expect(root.querySelector('h2')?.textContent).toBe('Make Your App Available');
    expect(root.querySelector('h2')?.textContent).toBe(m.publish_empty_title());
    expect(root.textContent).toContain(m.publish_empty_body());
    const setUp = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Set Up Publishing')!;
    setUp.click();
    expect(go).toHaveBeenCalledWith('#/publish/setup/live');
  });

  it('a set-up environment shows URL, state as text, version and separate domain and HTTPS lines', async () => {
    const { root, render } = mount({ projectId: 'p1', targets: [aTarget(), aTestTarget()] });
    await render();

    const live = card(root, 'live');
    expect(live.querySelector('a[href="https://shop.vercel.app"]')?.textContent).toContain('https://shop.vercel.app');
    // The state is a word as well as a colour.
    const state = live.querySelector<HTMLElement>('.pub-state')!;
    expect(state.dataset.state).toBe('live');
    expect(state.textContent).toBe('Online');
    expect(live.querySelector('.pub-card__version')?.textContent).toBe('1234567 Fix the header');
    const domain = live.querySelector('.pub-card__domain');
    const https = live.querySelector('.pub-card__https');
    expect(domain).not.toBeNull();
    expect(https).not.toBeNull();
    expect(domain).not.toBe(https);
    expect(domain?.textContent).toContain(m.publish_domain_test_address());
    expect(https?.textContent).toContain('Vercel');
    expect(live.querySelector('.pub-card__last')?.textContent).toContain(m.publish_card_last_by_you({ time: new Date('2026-10-21T10:30:00.000Z').toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' }) }));
    expect(buttons(live)).toEqual(expect.arrayContaining(['Publish New Version', 'Open', 'Logs', 'Manage Domain', 'Settings']));

    // Set up (Live brought it) and never published: Ready, not "Not set up" (Ruling 91f).
    const test = card(root, 'test');
    expect(test.querySelector<HTMLElement>('.pub-state')!.dataset.state).toBe('ready');
    expect(test.querySelector('.pub-state')!.textContent).toBe('Ready');
    expect(test.querySelector('.pub-card__last')?.textContent).toContain(m.publish_card_never());
    expect(buttons(test)).toContain('Publish New Version');
  });

  it('an address is a link only when it is an https: address (Ruling 91g)', async () => {
    for (const url of ['javascript:alert(1)', 'http://shop.example', 'data:text/html,hi']) {
      const { root, render } = mount({ projectId: 'p1', targets: [aTarget({ liveRelease: { ...aTarget().liveRelease!, url } })] });
      await render();

      const live = card(root, 'live');
      expect([...live.querySelectorAll('a')].map((a) => a.getAttribute('href')).filter((href) => !href?.startsWith('#/')), url).toEqual([]);
      expect(buttons(live), url).not.toContain('Open');
      expect(live.querySelector('.pub-card__address')?.textContent, url).toContain(url);
      root.remove();
    }
  });

  it('Roll Back… appears only when rollback is available', async () => {
    const { root, render } = mount({ projectId: 'p1', targets: [aTarget({ rollback: 'code' }), aTestTarget({ rollback: 'none', liveRelease: aTarget().liveRelease, lastRun: aRun({ id: 'run-t' }) })] });
    await render();

    expect(buttons(card(root, 'live'))).toContain('Roll Back…');
    expect(buttons(card(root, 'test'))).not.toContain('Roll Back…');
  });

  it('Roll Back… waits for a version to go back from', async () => {
    const { root, render } = mount({ projectId: 'p1', targets: [aTarget({ rollback: 'code', liveRelease: null, lastPublish: null, lastRun: aRun({ state: 'running' }) })] });
    await render();

    expect(buttons(card(root, 'live'))).not.toContain('Roll Back…');
  });

  it('an active run is shown first with a link to the run view', async () => {
    const { root, render } = mount({ projectId: 'p1', targets: [aTarget({ activeRun: aRun({ id: 'run-2', state: 'running', finishedAt: null }) })] });
    await render();

    const live = card(root, 'live');
    const first = live.firstElementChild as HTMLElement;
    expect(first.classList.contains('pub-card__run')).toBe(true);
    expect(first.textContent).toContain('Publishing');
    expect(first.querySelector('a')?.getAttribute('href')).toBe('#/publish/runs/run-2');
    expect(live.querySelector<HTMLElement>('.pub-state')!.dataset.state).toBe('updating');
  });

  it('a run that waits for a decision makes the card need attention', async () => {
    const { root, render } = mount({ projectId: 'p1', targets: [aTarget({ activeRun: aRun({ id: 'run-3', state: 'needs_decision', finishedAt: null }) })] });
    await render();

    const live = card(root, 'live');
    expect(live.querySelector<HTMLElement>('.pub-state')!.dataset.state).toBe('needs_attention');
    expect(live.firstElementChild?.querySelector('a')?.getAttribute('href')).toBe('#/publish/runs/run-3');
  });

  it('a setup that was started and not finished is continued from its card', async () => {
    const { root, go, render } = mount({ projectId: 'p1', targets: [aTarget({ state: 'needs_input', liveRelease: null, lastRun: null, lastPublish: null })] });
    await render();

    const live = card(root, 'live');
    expect(live.querySelector<HTMLElement>('.pub-state')!.dataset.state).toBe('not_set_up');
    [...live.querySelectorAll('button')].find((b) => b.textContent === m.publish_card_continue_setup())!.click();
    expect(go).toHaveBeenCalledWith('#/publish/setup/live');
    [...card(root, 'test').querySelectorAll('button')].find((b) => b.textContent === m.publish_card_set_up())!.click();
    expect(go).toHaveBeenCalledWith('#/publish/setup/test');
  });

  it('Manage Domain opens the domains of Live; on Test it shows the test address and that a domain belongs to Live (M2-1)', async () => {
    const { root, go, render } = mount({ projectId: 'p1', targets: [aTarget(), aTestTarget({ liveRelease: aRelease({ targetId: 'target-test', url: 'https://shop-test.vercel.app' }), lastRun: aRun({ id: 'run-t' }) })] });
    await render();

    [...card(root, 'live').querySelectorAll('button')].find((b) => b.textContent === 'Manage Domain')!.click();
    expect(go).toHaveBeenCalledWith('#/publish/domains/target/target-live');
    const test = card(root, 'test');
    [...test.querySelectorAll('button')].find((b) => b.textContent === 'Manage Domain')!.click();
    const note = test.querySelector('.pub-card__domain-note');
    expect(note?.textContent).toContain('shop-test.vercel.app');
    expect(note?.textContent).toContain(m.publish_domain_live_only_note());
    expect(go).toHaveBeenCalledTimes(1);
  });

  it('Logs opens the last run', async () => {
    const { root, go, render } = mount({ projectId: 'p1', targets: [aTarget()] });
    await render();

    [...card(root, 'live').querySelectorAll('button')].find((b) => b.textContent === 'Logs')!.click();
    expect(go).toHaveBeenCalledWith('#/publish/runs/run-1');
  });

  it('loads the overview again when a publish event of the project arrives', async () => {
    vi.useFakeTimers();
    try {
      const { client, render, root } = mount({ projectId: 'p1', targets: [] });
      await render();
      const { PublishPage } = await import('../app/publish/page');
      const page = PublishPage.of(root)!;
      page.onEvent({ projectId: 'p1', type: 'publish.run_state_changed', payload: { runId: 'run-1', state: 'running' }, createdAt: '' });
      page.onEvent({ projectId: 'p1', type: 'publish.step_state_changed', payload: { runId: 'run-1' }, createdAt: '' });
      page.onEvent({ projectId: 'p1', type: 'work_item.created', payload: {}, createdAt: '' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(client.publishOverview).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('#/publish/setup/<env> shows the wizard of that environment', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const client = stubClient({ publishDraft: vi.fn(async () => aDraft(aQuestion({ id: 'hosting.has', kind: 'choice', options: [{ value: 'yes' }, { value: 'no' }] }), { environment: 'test' })) });
    await renderPublishPage(root, { client, projectId: 'p1', sub: 'setup/test', go: vi.fn() });

    expect(client.publishDraft).toHaveBeenCalledWith('p1', 'test', 'app');
    expect(root.querySelector('#publish-q-title')?.textContent).toBe(m.publish_q_hosting_has_title());
    expect(client.publishOverview).not.toHaveBeenCalled();
  });
  it('resumes the exact component from an agent setup link', async () => {
    const root = document.createElement('div'); document.body.append(root);
    const client = stubClient({ publishDraft: vi.fn(async () => aDraft(aQuestion({ id: 'hosting.has', kind: 'choice', options: [{ value: 'yes' }, { value: 'no' }] }), { environment: 'test' })) });
    await renderPublishPage(root, { client, projectId: 'p1', sub: 'setup/test/web', go: vi.fn() });
    expect(client.publishDraft).toHaveBeenCalledWith('p1', 'test', 'web');
    expect(publishRoute('setup/test/web/extra')).toEqual({ kind: 'overview' });
    expect(publishRoute('setup/test/../../secrets')).toEqual({ kind: 'overview' });
  });

  it('no text contains the word Deploy', async () => {
    for (const locale of LOCALES) {
      setLocale(locale);
      for (const overview of [
        { projectId: 'p1', targets: [] },
        { projectId: 'p1', targets: [aTarget({ activeRun: aRun({ id: 'run-2', state: 'running' }) }), aTestTarget({ state: 'needs_input' })] },
        { projectId: 'p1', targets: [aTarget({ lastRun: aRun({ state: 'failed' }) })] },
      ]) {
        const { root, render } = mount(overview);
        await render();
        [...root.querySelectorAll('button')].find((b) => b.textContent === m.publish_action_manage_domain())?.click();
        await settle();
        expect(root.textContent, locale).not.toMatch(/deploy/i);
        expect(root.textContent!.trim(), locale).not.toBe('');
        root.remove();
      }
    }
  });
});

describe('a rollback names the version it puts back (Ruling 93)', () => {
  it('a live version whose commit Orqestria does not know is "an earlier version" on the card', async () => {
    const restored = aTarget({ lastPublish: { runId: 'run-2', at: '2026-10-21T11:00:00.000Z', sha: '', subject: null, approval: 'plan' } });
    for (const locale of LOCALES) {
      setLocale(locale);
      const { root, render } = mount({ projectId: 'p1', targets: [restored] });
      await render();

      expect(card(root, 'live').querySelector('.pub-card__version')?.textContent, locale).toBe(m.publish_version_earlier());
      root.remove();
    }
  });
});

describe('standing rules take effect (Ruling 95)', () => {
  it('the card says a version was published under the standing rule', async () => {
    const ruled = aTarget({ lastPublish: { ...aTarget().lastPublish!, approval: 'rule' } });
    const { root, render } = mount({ projectId: 'p1', targets: [ruled] });
    await render();

    const time = new Date('2026-10-21T10:30:00.000Z').toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' });
    expect(card(root, 'live').querySelector('.pub-card__last')?.textContent).toContain(m.publish_card_last_by_rule({ time }));
    expect(m.publish_card_last_by_rule({ time })).toContain('published under your standing rule');
  });
});

describe('a card\'s state never reads like an environment (Ruling 114)', () => {
  it('a Test card with a release says the site is up, not the Live environment\'s name, in every language', async () => {
    const words = { en: 'Online', hu: 'Elérhető', de: 'Online' } as const;
    for (const locale of LOCALES) {
      setLocale(locale);
      const published = aTestTarget({ liveRelease: aRelease({ targetId: 'target-test' }), lastRun: aRun({ targetId: 'target-test' }), lastPublish: aTarget().lastPublish });
      const { root, render } = mount({ projectId: 'p1', targets: [aTarget(), published] });
      await render();

      const test = card(root, 'test');
      const pill = test.querySelector<HTMLElement>('.pub-state')!;
      expect(pill.dataset.state, locale).toBe('live');
      expect(pill.textContent, locale).toBe(words[locale]);
      expect(pill.textContent, locale).not.toBe(m.publish_env_live());
      expect(test.querySelector('h3')?.textContent, locale).toBe(m.publish_env_test());
      root.remove();
    }
  });
});

describe('a Live publish whose check failed (Ruling 99, M2)', () => {
  it('needs attention on the card, except a Test that could only be checked through the host', async () => {
    const partial = aRun({ state: 'partially_succeeded', verification: { ok: false, verifiedBy: 'app', checks: [{ code: 'status_ok', ok: false, params: { status: 500 } }] } });
    const throughHost = aRun({ id: 'run-t', targetId: 'target-test', state: 'partially_succeeded', verification: { ok: true, verifiedBy: 'provider', checks: [{ code: 'checked_through_provider', ok: true }] } });
    const { root, render } = mount({ projectId: 'p1', targets: [aTarget({ lastRun: partial }), aTestTarget({ lastRun: throughHost, liveRelease: aRelease({ targetId: 'target-test', runId: 'run-t' }), lastPublish: aTarget().lastPublish })] });
    await render();

    expect(card(root, 'live').querySelector<HTMLElement>('.pub-state')!.dataset.state).toBe('needs_attention');
    expect(card(root, 'test').querySelector<HTMLElement>('.pub-state')!.dataset.state).toBe('live');
  });
});

describe('automatic go-live on the Publish page', () => {
  const status = (over: Partial<GoLiveStatus> = {}): GoLiveStatus => ({ state: 'unanswered', documentId: null, testAccessKey: false, ...over });
  function mountGoLive(first: GoLiveStatus, after: GoLiveStatus = first) {
    const root = document.createElement('div');
    document.body.append(root);
    const goLiveStatus = vi.fn(async () => first);
    const client = stubClient({
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget(), aTestTarget()] })),
      goLiveStatus,
      setGoLive: vi.fn(async () => {
        goLiveStatus.mockImplementation(async () => after);
        return after;
      }),
    });
    const go = vi.fn();
    return { root, client, go, render: () => renderPublishPage(root, { client, projectId: 'p1', sub: null, go }) };
  }
  const question = (root: HTMLElement) => root.querySelector<HTMLElement>('.pub-golive');

  it('asks once after the first Live publish', async () => {
    const { root, render } = mountGoLive(status({ testAccessKey: true }));
    await render();
    await settle();
    const card = question(root)!;
    expect(card.textContent).toContain(m.publish_golive_question());
    expect(card.textContent).toContain(m.publish_golive_hint());
    expect(card.textContent).toContain(m.publish_golive_test_access_key());
    expect(buttons(card)).toEqual([m.publish_golive_yes(), m.publish_golive_not_now()]);
    expect(card.querySelector('button')!.className).toContain('cai-button--dark');
  });

  it('says nothing of the access key when Test needs none', async () => {
    const { root, render } = mountGoLive(status());
    await render();
    await settle();
    expect(question(root)!.textContent).not.toContain(m.publish_golive_test_access_key());
  });

  it('yes turns it on and the question goes', async () => {
    const { root, client, render } = mountGoLive(status(), status({ state: 'on', documentId: 'doc-1' }));
    await render();
    await settle();
    [...question(root)!.querySelectorAll('button')].find((b) => b.textContent === m.publish_golive_yes())!.click();
    await settle();
    expect(client.setGoLive).toHaveBeenCalledWith('p1', true);
    expect(question(root)).toBeNull();
  });

  it('not now turns it off', async () => {
    const { root, client, render } = mountGoLive(status(), status({ state: 'off' }));
    await render();
    await settle();
    [...question(root)!.querySelectorAll('button')].find((b) => b.textContent === m.publish_golive_not_now())!.click();
    await settle();
    expect(client.setGoLive).toHaveBeenCalledWith('p1', false);
    expect(question(root)).toBeNull();
  });

  it('no question when unavailable, on or off', async () => {
    for (const state of ['unavailable', 'on', 'off'] as const) {
      const { root, render } = mountGoLive(status({ state }));
      await render();
      await settle();
      expect(question(root), state).toBeNull();
      root.remove();
    }
  });

  it('the Rules button opens the rules document', async () => {
    const { root, go, render } = mountGoLive(status({ state: 'on', documentId: 'doc-1' }));
    await render();
    await settle();
    const live = card(root, 'live');
    expect(buttons(card(root, 'test'))).not.toContain(m.publish_golive_rules());
    [...live.querySelectorAll('button')].find((b) => b.textContent?.trim() === m.publish_golive_rules())!.click();
    expect(go).toHaveBeenCalledWith('#/knowledge/doc/doc-1');
  });

  it('a status that cannot be read leaves the page as it was', async () => {
    const { root, render } = mount({ projectId: 'p1', targets: [aTarget(), aTestTarget()] });
    await render();
    await settle();
    expect(card(root, 'live')).not.toBeNull();
    expect(question(root)).toBeNull();
  });
});

describe('taking a site offline', () => {
  const overview = (target = aTarget()): PublishOverview => ({ projectId: 'p1', targets: [target] });
  const takeOffline = (root: HTMLElement) => [...card(root, 'live').querySelectorAll('button')].find((b) => b.textContent?.trim() === m.publish_action_take_down());
  const offline = (reason: 'taken_down' | 'gone') => aTarget({ liveRelease: null, lastPublish: null, offline: { reason, at: '2026-10-22T09:00:00.000Z' } });
  const plan = aPlan({ kind: 'take_down', resourceDiff: [{ action: 'remove', item: 'vercel_project', name: 'shop', paid: false }], warnings: [{ code: 'take_down_permanent' }], dnsDiff: [] });

  it('shows what is deleted for good and runs only after the approval', async () => {
    const { root, client, go, render } = mount(overview());
    Object.assign(client, { createPublishPlan: vi.fn(async () => ({ ...plan, coveredByRule: true })), approvePublishPlan: vi.fn(async () => plan), startPublishRun: vi.fn(async () => aRun({ id: 'run-7' })) });
    await render();
    takeOffline(root)!.click();
    await settle();

    expect(client.createPublishPlan).toHaveBeenCalledWith('target-live', 'take_down');
    expect(client.startPublishRun).not.toHaveBeenCalled();
    expect(root.querySelector('h2')?.textContent).toBe(m.publish_plan_panel_take_down({ environment: m.publish_env_live() }));
    expect(root.textContent).toContain(m.publish_resource_vercel_project_remove({ name: 'shop' }));
    expect(root.textContent).toContain(m.publish_notice_take_down_permanent());
    expect(root.textContent).not.toContain(m.publish_plan_downtime());
    const approve = root.querySelector<HTMLButtonElement>('.pub-plan__approve')!;
    expect(approve.textContent).toBe(m.publish_approve_take_down());
    approve.click();
    await settle();
    expect(client.approvePublishPlan).toHaveBeenCalledWith(plan.id, plan.planHash);
    expect(go).toHaveBeenCalledWith('#/publish/runs/run-7');
  });

  it('a host that cannot do it says so, without making a plan', async () => {
    const { root, client, render } = mount(overview(aTarget({ provider: 'sftp', takeDownRefusal: 'take_down_unsupported' })));
    await render();
    takeOffline(root)!.click();
    await settle();
    expect(card(root, 'live').textContent).toContain(m.publish_notice_take_down_unsupported());
    expect(client.createPublishPlan).not.toHaveBeenCalled();
  });

  it.each(['taken_down', 'gone'] as const)('a site that is down (%s) is never called online, and can be published again', async (reason) => {
    const { root, render } = mount(overview(offline(reason)));
    await render();
    const live = card(root, 'live');
    expect(live.querySelector<HTMLElement>('.pub-state')!.dataset.state).toBe('offline');
    expect(live.querySelector('.pub-state')!.textContent).toBe(m.publish_state_offline());
    const time = new Date('2026-10-22T09:00:00.000Z').toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' });
    expect(live.querySelector('.pub-card__offline')?.textContent).toBe(reason === 'gone' ? m.publish_offline_gone({ time }) : m.publish_offline_taken_down({ time }));
    expect(live.querySelector('.pub-card__address')).toBeNull();
    expect(live.textContent).not.toContain(m.publish_card_never());
    expect(buttons(live)).toContain('Publish New Version');
    expect(takeOffline(root)).toBeUndefined();
  });

  it('a publish that failed after the take-down needs attention; one before it is history', async () => {
    const failed = (startedAt: string) => ({ ...offline('taken_down'), lastRun: aRun({ state: 'failed', releaseId: null, startedAt }) });
    const after = mount(overview(failed('2026-10-23T09:00:00.000Z')));
    await after.render();
    expect(card(after.root, 'live').querySelector<HTMLElement>('.pub-state')!.dataset.state).toBe('needs_attention');
    const before = mount(overview(failed('2026-10-21T09:00:00.000Z')));
    await before.render();
    expect(card(before.root, 'live').querySelector<HTMLElement>('.pub-state')!.dataset.state).toBe('offline');
    expect(before.root.textContent).not.toContain(m.publish_card_last_failed());
  });

  it('asks in the background whether the live site is still there, once, and shows what it learned', async () => {
    const { root, client, render } = mount(null);
    let target = aTarget();
    Object.assign(client, {
      publishOverview: vi.fn(async () => overview(target)),
      request: vi.fn(async () => { target = offline('gone'); return { offline: target.offline! }; }),
    });
    await render();
    await settle();
    expect(client.request).toHaveBeenCalledExactlyOnceWith('POST', '/api/publish/targets/target-live/presence', {});
    expect(card(root, 'live').querySelector<HTMLElement>('.pub-state')!.dataset.state).toBe('offline');
  });
});

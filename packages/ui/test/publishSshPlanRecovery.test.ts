import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublishPage } from '../app/publish/page';
import { publishedUrl, renderOverview } from '../app/publish/overview';
import { renderPlanSummary } from '../app/publish/planSummary';
import { RunView } from '../app/publish/runView';
import { noticeText, reasonText } from '../app/publish/texts';
import { aDraft, aPlan, aQuestion, aRelease, aRunView, aTarget, HASH, LOCALES, setLocale, settle, stubClient } from './publishFixtures';

function mount(code: string, options: { team?: boolean; overrides?: Record<string, unknown> } = {}) {
  const question = (id: string) => aQuestion({ id: 'review.plan', phase: 'review', kind: 'review', params: { planId: id, planHash: HASH } });
  const client = stubClient({
    publishDraft: vi.fn(async () => aDraft(question('plan-1'))),
    publishPlan: vi.fn(async (id: string) => aPlan({ id, blockers: id === 'plan-1' ? [{ code }] : [] })),
    publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget({ provider: 'ssh_docker', account: null })] })),
    renewPublishPlan: vi.fn(async () => aDraft(question('plan-2'), { version: 2 })),
    startPublishAnalysis: vi.fn(async () => ({})), publishSshAction: vi.fn(async () => ({})),
    ...options.overrides,
  });
  const el = document.createElement('div'); document.body.append(el);
  const onFixWithTeam = vi.fn();
  const page = new PublishPage(el, { client, go: vi.fn(), ...(options.team === false ? {} : { onFixWithTeam }) });
  const button = (label: string) => [...el.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === label);
  return { el, client, page, onFixWithTeam, button, show: async () => { await page.show('p1', 'setup/live'); await settle(); } };
}

afterEach(() => { document.body.replaceChildren(); localStorage.clear(); vi.restoreAllMocks(); });

describe('SSH publish plan recovery', () => {
  it.each(['ssh_dockerfile_missing', 'ssh_port_required'])('opens the real team request for %s only after an explicit click', async (code) => {
    const w = mount(code); await w.show();
    expect(w.onFixWithTeam).not.toHaveBeenCalled();
    expect(w.button(m.publish_approve_live())?.disabled).toBe(true);
    w.button(m.publish_action_fix_with_team())!.click();
    expect(w.onFixWithTeam).toHaveBeenCalledExactlyOnceWith(m.publish_ssh_plan_fix_prompt({ problem: noticeText(code), returnPath: '#/publish/setup/live' }));
    expect(w.client.startPublishAnalysis).not.toHaveBeenCalled();
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
    expect(w.client.startPublishRun).not.toHaveBeenCalled();
    w.page.hide();
  });

  it('does not advertise a team action when no team callback exists', async () => {
    const w = mount('ssh_dockerfile_missing', { team: false }); await w.show();
    expect(w.button(m.publish_action_fix_with_team())).toBeUndefined();
    expect(w.button(m.publish_ssh_recheck_project())).toBeDefined();
    w.page.hide();
  });

  it('reanalyses the project and shows a fresh plan without publishing or losing server settings', async () => {
    const w = mount('ssh_dockerfile_missing'); await w.show();
    const check = w.button(m.publish_ssh_recheck_project())!;
    check.click(); check.click(); await settle();
    expect(w.client.startPublishAnalysis).toHaveBeenCalledExactlyOnceWith('p1');
    expect(w.client.renewPublishPlan).toHaveBeenCalledExactlyOnceWith('p1', 'live', 'app');
    expect(vi.mocked(w.client.startPublishAnalysis).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(w.client.renewPublishPlan).mock.invocationCallOrder[0]!);
    expect(w.client.publishPlan).toHaveBeenLastCalledWith('plan-2');
    expect(w.el.querySelector('.pub-plan__blockers')).toBeNull();
    expect(w.button(m.publish_approve_live())?.disabled).toBe(false);
    expect(w.client.publishSshAction).not.toHaveBeenCalled();
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
    w.page.hide();
  });

  it('keeps a failed reanalysis actionable without renewing or approving the old plan', async () => {
    const w = mount('ssh_dockerfile_missing', { overrides: { startPublishAnalysis: vi.fn(async () => { throw new Error('Analysis interrupted'); }) } }); await w.show();
    w.button(m.publish_ssh_recheck_project())!.click(); await settle();
    expect(w.el.textContent).toContain('Analysis interrupted');
    expect(w.button(m.publish_ssh_recheck_project())?.disabled).toBe(false);
    expect(w.client.renewPublishPlan).not.toHaveBeenCalled();
    expect(w.button(m.publish_approve_live())?.disabled).toBe(true);
    w.page.hide();
  });

  it('validates and saves only the application port, then checks a fresh plan', async () => {
    const w = mount('ssh_port_required'); await w.show();
    const fill = (value: string) => {
      const field = w.el.querySelector<HTMLInputElement>('#publish-ssh-app-port')!;
      field.value = value; field.dispatchEvent(new Event('input'));
    };
    expect(w.el.textContent).toContain(m.publish_ssh_app_port_hint());
    fill('65536'); w.button(m.publish_ssh_app_port_save())!.click(); await settle();
    expect(w.el.textContent).toContain(m.publish_ssh_app_port_invalid());
    expect(w.client.publishSshAction).not.toHaveBeenCalled();
    fill('8080'); w.button(m.publish_ssh_app_port_save())!.click(); await settle();
    expect(w.client.publishSshAction).toHaveBeenCalledExactlyOnceWith('target-live', { action: 'save_app_port', port: 8080 });
    expect(w.client.renewPublishPlan).toHaveBeenCalledExactlyOnceWith('p1', 'live', 'app');
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
    expect(w.el.querySelector('.pub-plan__blockers')).toBeNull();
    w.page.hide();
  });

  it('supports returning the app port to automatic detection', async () => {
    const w = mount('ssh_port_required'); await w.show();
    w.button(m.publish_ssh_app_port_save())!.click(); await settle();
    expect(w.client.publishSshAction).toHaveBeenCalledWith('target-live', { action: 'save_app_port', port: null });
    w.page.hide();
  });

  it('omits irrelevant cloud account details on SSH plans while preserving them for cloud hosting', async () => {
    const w = mount('ssh_dockerfile_missing'); await w.show();
    expect(w.el.querySelector('.pub-plan__facts')?.textContent).not.toContain(m.publish_plan_account());
    const cloud = renderPlanSummary(aPlan(), { provider: 'vercel', primaryLabel: m.publish_approve_live(), onApprove: async () => {}, onCancel: () => {} });
    expect(cloud.querySelector('.pub-plan__facts')?.textContent).toContain(m.publish_plan_account_unknown());
    w.page.hide();
  });
});

describe('own-server domain wording', () => {
  it.each(LOCALES)('describes the HTTP server address and Live domain option accurately in %s', async (locale) => {
    setLocale(locale);
    const question = aQuestion({ id: 'domain.choice', phase: 'domain', kind: 'choice', params: { provider: 'ssh_docker' }, options: [
      { value: 'test_address' }, { value: 'have_domain', disabled: { code: 'not_yet_available' } },
    ] });
    const w = mount('', { overrides: { publishDraft: vi.fn(async () => aDraft(question, { environment: 'test' })) } }); await w.show();
    expect(w.el.textContent).toContain(m.publish_ssh_domain_server_address());
    expect(w.el.textContent).toContain(m.publish_ssh_domain_server_address_about());
    expect(w.el.textContent).toContain(m.publish_ssh_domain_test_body());
    expect(w.el.textContent).toContain(m.publish_ssh_domain_live_later());
    expect(w.el.textContent).not.toContain('Vercel');
    expect(w.el.textContent).not.toContain('vercel.app');
    w.page.hide();
    const live = mount('', { overrides: { publishDraft: vi.fn(async () => aDraft({ ...question, options: [{ value: 'have_domain' }] })) } }); await live.show();
    expect(live.el.textContent).toContain(m.publish_ssh_domain_live_body());
    expect(live.el.textContent).not.toContain(m.publish_q_domain_body());
    live.page.hide();
  });

  it('keeps the Vercel test address for Vercel hosting', async () => {
    const question = aQuestion({ id: 'domain.choice', phase: 'domain', kind: 'choice', params: { provider: 'vercel' }, options: [{ value: 'test_address' }] });
    const w = mount('', { overrides: { publishDraft: vi.fn(async () => aDraft(question)) } }); await w.show();
    expect(w.el.textContent).toContain(m.publish_q_domain_test_address());
    expect(w.el.textContent).toContain(m.publish_q_domain_test_address_about());
    w.page.hide();
  });
});

describe('own-server published addresses', () => {
  it.each(LOCALES)('calls Test public HTTP and opens only the verified address in %s', async (locale) => {
    setLocale(locale);
    const url = 'http://server.example';
    const run = aRunView({ verification: { ok: true, checks: [] } });
    const target = aTarget({ provider: 'ssh_docker', environment: 'test', liveRelease: aRelease({ url }), lastRun: run });
    const overview = renderOverview({ projectId: 'p1', targets: [target] }, { go: vi.fn() });
    const card = overview.querySelector('.pub-card[data-env="test"]')!;
    expect(card.textContent).toContain(m.publish_ssh_test_public_hint());
    expect(card.textContent).not.toContain(m.publish_env_test_hint());
    expect(card.querySelector('.pub-card__https')?.textContent).toContain(m.publish_ssh_test_http());
    expect(card.querySelector('.pub-card__address a')?.getAttribute('href')).toBe(url);
    const client = stubClient({ publishRun: vi.fn(async () => run), publishPlan: vi.fn(async () => aPlan()),
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [target] })), publishRunLog: vi.fn(async () => ({ lines: [], next: 0 })) });
    const view = new RunView({ client, go: vi.fn(), projectId: () => 'p1' });
    document.body.append(view.el); await view.show(run.id);
    const summary = view.el.querySelector('.pub-run__summary')!;
    expect(summary.querySelector('a')?.getAttribute('href')).toBe(url);
    expect(summary.querySelector('.pub-run__https')?.textContent).toContain(m.publish_ssh_test_http());
    expect(summary.querySelector('.pub-run__https')?.getAttribute('data-tone')).toBe('warn');
    view.hide();
  });

  it('does not promise HTTPS before an own-server Live release has been verified', () => {
    const target = aTarget({ provider: 'ssh_docker', liveRelease: null, lastRun: null, lastPublish: null });
    const overview = renderOverview({ projectId: 'p1', targets: [target] }, { go: vi.fn() });
    expect(overview.querySelector('.pub-card__https')?.textContent).toContain(m.publish_ssh_https_unverified());
  });

  it('keeps unverified HTTP, Live HTTP and unsafe URL schemes non-clickable', () => {
    const sshTest = aTarget({ provider: 'ssh_docker', environment: 'test' });
    expect(publishedUrl('http://server.example', sshTest, false)).toBeNull();
    expect(publishedUrl('http://server.example', { ...sshTest, environment: 'live' }, true)).toBeNull();
    expect(publishedUrl('http://server.example', { ...sshTest, provider: 'vercel' }, true)).toBeNull();
    for (const url of ['javascript:alert(1)', 'file:///tmp/test', 'data:text/html,test']) expect(publishedUrl(url, sshTest, true)).toBeNull();
    expect(publishedUrl('https://server.example', sshTest, true)).toBe('https://server.example');
  });

  it.each(LOCALES)('describes SSH build and startup failures without promising unavailable logs in %s', (locale) => {
    setLocale(locale);
    expect(reasonText('build_failed', { cause: 'build_failed' }).text).toBe(m.publish_ssh_reason_build_failed());
    expect(reasonText('build_failed', { cause: 'container_start_failed' }).text).toBe(m.publish_ssh_reason_container_start_failed());
    expect(reasonText('build_failed', { cause: 'container_start_failed' }).action.kind).toBe('fix_with_team');
    expect(reasonText('build_failed').text).toBe(m.publish_reason_build_failed());
  });
});

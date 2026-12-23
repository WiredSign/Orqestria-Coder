/**
 * A publish run step by step (design §9.4): every step's state as a word and a glyph, a failure in
 * one sentence with one action and the output only under Details, Stop Safely, the decisions for a
 * step nobody can tell about, polling while the stream reconnects, the summary with App, Domain and
 * HTTPS on lines of their own, and the overview's Publish New Version that runs only after Approve.
 */
import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublishPage, renderPublishPage } from '../app/publish/page';
import { RunView } from '../app/publish/runView';
import { checkText, noticeText, reasonText, stepStateText, stepTitle } from '../app/publish/texts';
import type { Json, RunView as Run } from '../app/publish/types';
import { ApiError } from '../src/client/api';
import { aPlan, aRelease, aRun, aRunView, aStep, aTarget, aTestTarget, LOCALES, setLocale, settle, stubClient } from './publishFixtures';

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mount(run: Run, over: Record<string, unknown> = {}) {
  const client = stubClient({
    publishRun: vi.fn(async () => run),
    publishPlan: vi.fn(async () => aPlan()),
    publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget({ liveRelease: aRelease({ runId: run.id }) })] })),
    publishRunLog: vi.fn(async () => ({ lines: ['> vercel build', 'npm ERR! missing script: build'], next: 2 })),
    ...over,
  });
  const go = vi.fn();
  const onFixWithTeam = vi.fn();
  const view = new RunView({ client, go, projectId: () => 'p1', onFixWithTeam });
  document.body.append(view.el);
  const el = view.el;
  const row = (key: string) => el.querySelector<HTMLElement>(`.pub-step[data-key="${key}"]`)!;
  const button = (label: string, within: ParentNode = el) => [...within.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label);
  return { client, go, onFixWithTeam, view, el, row, button, show: () => view.show(run.id) };
}

const running = (): Run => aRunView({
  state: 'running', currentStep: 'vercel.release', finishedAt: null, releaseId: null,
  steps: [
    aStep(),
    aStep({ key: 'vercel.release', kind: 'release', effect: 'remote', retry: 'reconcile', abortable: false, position: 1, state: 'running', finishedAt: null }),
    aStep({ key: 'vercel.verify', kind: 'verify_app', position: 2, state: 'pending', attempt: 0, startedAt: null, finishedAt: null }),
  ],
});

describe('the run view', () => {
  it('a successful server bootstrap is setup completed, never an app publication', async () => {
    const w = mount(aRunView({ kind: 'bootstrap', state: 'succeeded', releaseId: null }), { publishPlan: vi.fn(async () => aPlan({ kind: 'bootstrap' })) });
    await w.show();
    expect(w.el.querySelector('#pub-run-title')?.textContent).toBe(m.publish_ssh_run_title());
    expect(w.el.textContent).toContain(m.publish_ssh_run_done());
    expect(w.el.querySelector('.pub-run__version')).toBeNull();
    expect(w.el.querySelector('.pub-run__stop-live')).toBeNull();
    w.button(m.publish_ssh_return_setup())!.click();
    expect(w.go).toHaveBeenCalledWith('#/publish/setup/live');
    w.view.hide();
  });

  it('each step row has a status word as well as a glyph', async () => {
    const w = mount(running());
    await w.show();

    for (const [key, state] of [['vercel.preflight', 'succeeded'], ['vercel.release', 'running'], ['vercel.verify', 'pending']] as const) {
      const row = w.row(key);
      expect(row.dataset.status).toBe(state);
      expect(row.querySelector('.pub-step__glyph')?.getAttribute('aria-hidden')).toBe('true');
      expect(row.querySelector('.pub-step__word')?.textContent).toBe(stepStateText(state));
      expect(row.querySelector('.pub-step__title')?.textContent).toBe(stepTitle(key === 'vercel.verify' ? 'verify_app' : key === 'vercel.release' ? 'release' : 'preflight', key));
    }
    // A finished step shows when it started and how long it took.
    const time = w.row('vercel.preflight').querySelector('.pub-step__time')?.textContent ?? '';
    expect(time).toContain(new Date('2026-10-21T10:28:00.000Z').toLocaleTimeString('en', { timeStyle: 'short' }));
    expect(time).toMatch(/4/);
    expect(w.el.querySelector('#pub-run-title')?.getAttribute('tabindex')).toBe('-1');
  });

  it('a failure shows one sentence and one action, with the output only under Details', async () => {
    const run = aRunView({
      state: 'failed', releaseId: null,
      steps: [aStep(), aStep({ key: 'vercel.release', kind: 'release', position: 1, state: 'failed', error: { reason: 'build_failed', logTail: 'npm ERR! missing script: build' } })],
    });
    const w = mount(run, { publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget()] })) });
    await w.show();

    const failed = w.row('vercel.release');
    const said = reasonText('build_failed');
    expect(failed.querySelector('.pub-step__result')?.textContent).toBe(said.text);
    expect([...failed.querySelectorAll('button')].map((b) => b.textContent)).toEqual([said.action.label]);
    expect(failed.textContent).not.toContain('npm ERR!');
    expect(w.el.querySelector('.pub-log')).toBeNull();

    w.button('Details')!.click();
    await settle();

    expect(w.client.publishRunLog).toHaveBeenCalledWith(run.id, 0);
    expect(w.el.querySelector('.pub-log')?.textContent).toContain('npm ERR! missing script: build');
    expect(w.button('Details')!.getAttribute('aria-expanded')).toBe('true');
  });

  it('Details catches up from the last line number', async () => {
    const w = mount(running(), {
      publishRunLog: vi.fn(async (_id: string, after: number) => (after === 0 ? { lines: ['one', 'two'], next: 2 } : { lines: ['three', 'four'], next: 4 })),
    });
    await w.show();
    w.button('Details')!.click();
    await settle();

    // A line in order is added as it comes; a gap is filled from the server.
    w.view.onEvent({ projectId: 'p1', type: 'publish.log', payload: { runId: 'run-1', line: 'three', n: 3 }, createdAt: '' });
    expect(w.el.querySelector('.pub-log')?.textContent).toBe('one\ntwo\nthree');
    w.view.onEvent({ projectId: 'p1', type: 'publish.log', payload: { runId: 'run-1', line: 'five', n: 5 }, createdAt: '' });
    await settle();
    expect(w.client.publishRunLog).toHaveBeenLastCalledWith('run-1', 3);
  });

  it('a line that arrives while Details catches up is not added twice', async () => {
    const pages: Array<(page: { lines: string[]; next: number }) => void> = [];
    const publishRunLog = vi.fn(() => new Promise<{ lines: string[]; next: number }>((resolve) => { pages.push(resolve); }));
    const w = mount(running(), { publishRunLog });
    await w.show();

    w.button('Details')!.click();
    await settle();
    expect(publishRunLog).toHaveBeenLastCalledWith('run-1', 0);
    // Two lines come while the first page is out: line 1 is in it, line 2 is not yet.
    w.view.onEvent({ projectId: 'p1', type: 'publish.log', payload: { runId: 'run-1', line: 'one', n: 1 }, createdAt: '' });
    w.view.onEvent({ projectId: 'p1', type: 'publish.log', payload: { runId: 'run-1', line: 'two', n: 2 }, createdAt: '' });
    pages.shift()!({ lines: ['one'], next: 1 });
    await settle();
    // The view asks again from line 1, and adds line 2 once.
    expect(publishRunLog).toHaveBeenLastCalledWith('run-1', 1);
    pages.shift()!({ lines: ['two'], next: 2 });
    await settle();

    expect(w.el.querySelector('.pub-log')?.textContent).toBe('one\ntwo');
    w.view.onEvent({ projectId: 'p1', type: 'publish.log', payload: { runId: 'run-1', line: 'three', n: 3 }, createdAt: '' });
    w.view.onEvent({ projectId: 'p1', type: 'publish.log', payload: { runId: 'run-1', line: 'two', n: 2 }, createdAt: '' });
    expect(w.el.querySelector('.pub-log')?.textContent).toBe('one\ntwo\nthree');
    expect(publishRunLog).toHaveBeenCalledTimes(2);
  });

  it('Stop Safely says it stops after the current step', async () => {
    const w = mount(running(), { cancelPublishRun: vi.fn(async () => aRun({ state: 'cancel_requested' })) });
    await w.show();

    const stop = w.button('Stop Safely')!;
    const hint = document.getElementById(stop.getAttribute('aria-describedby')!.split(' ')[0]!);
    expect(hint?.textContent).toBe('Stops after the current step');
    stop.click();
    await settle();
    expect(w.client.cancelPublishRun).toHaveBeenCalledWith('run-1');
  });

  it('a needs_decision run shows the three decisions, and Treat as Done refused says why and changes nothing (Ruling 84)', async () => {
    const run = aRunView({
      state: 'needs_decision', finishedAt: null,
      steps: [aStep(), aStep({ key: 'vercel.release', kind: 'release', position: 1, state: 'outcome_unknown', finishedAt: null })],
    });
    const refusal = new ApiError(409, 'conflict', 'Vercel cannot confirm that this step finished, so it cannot be treated as done.', { reason: 'not_verifiable' });
    const w = mount(run, { decidePublishStep: vi.fn(async (_r: string, _k: string, action: string) => { if (action === 'treat_done') throw refusal; return aRun({ state: 'running' }); }) });
    await w.show();

    const row = w.row('vercel.release');
    expect([...row.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Check Again', 'Treat as Failed', 'Treat as Done']);

    w.button('Treat as Done', row)!.click();
    await settle();
    expect(w.client.decidePublishStep).toHaveBeenCalledWith('run-1', 'vercel.release', 'treat_done');
    expect(w.el.querySelector('.pub-run__assertive')?.textContent).toContain('cannot be treated as done');
    expect(w.row('vercel.release').dataset.status).toBe('outcome_unknown');

    w.button('Check Again', w.row('vercel.release'))!.click();
    await settle();
    expect(w.client.decidePublishStep).toHaveBeenLastCalledWith('run-1', 'vercel.release', 'check_again');
  });

  it('a step that waits for the person offers Continue', async () => {
    const run = aRunView({ state: 'running', finishedAt: null, steps: [aStep({ state: 'waiting_user', finishedAt: null })] });
    const w = mount(run, { decidePublishStep: vi.fn(async () => aRun({ state: 'running' })) });
    await w.show();

    w.button('Continue', w.row('vercel.preflight'))!.click();
    await settle();
    expect(w.client.decidePublishStep).toHaveBeenCalledWith('run-1', 'vercel.preflight', 'continue');
  });

  it('it polls every 10 s while the stream reconnects and stops when it is open', async () => {
    vi.useFakeTimers();
    const w = mount(running());
    await w.show();
    expect(w.client.publishRun).toHaveBeenCalledTimes(1);

    w.view.setStreamStatus('reconnecting');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(w.client.publishRun).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(w.client.publishRun).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(w.client.publishRun).toHaveBeenCalledTimes(3);

    w.view.setStreamStatus('open');
    const after = (w.client.publishRun as ReturnType<typeof vi.fn>).mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.client.publishRun).toHaveBeenCalledTimes(after);
  });

  it('the summary shows App, Domain and HTTPS as separate lines', async () => {
    const checks = [{ code: 'status_ok', ok: true, params: { status: 200 } }, { code: 'version_unchecked', ok: true }];
    const w = mount(aRunView({ verification: { ok: true, verifiedBy: 'app', checks } as Json }));
    await w.show();

    const summary = w.el.querySelector<HTMLElement>('.pub-run__summary')!;
    const app = summary.querySelector('.pub-run__app');
    const domain = summary.querySelector('.pub-run__domain');
    const https = summary.querySelector('.pub-run__https');
    expect(new Set([app, domain, https]).size).toBe(3);
    expect(app?.textContent).toContain(m.publish_summary_app_works());
    expect(domain?.textContent).toContain(m.publish_domain_test_address());
    expect(https?.textContent).toContain('Vercel');
    expect(summary.querySelector('a[href="https://shop.vercel.app"]')).not.toBeNull();
    expect(summary.textContent).toContain('1234567');
    expect(summary.textContent).toContain('Live');
    expect([...summary.querySelectorAll('.pub-check')].map((item) => item.textContent)).toEqual(checks.map((check) => checkText(check)));
    // A version the page does not say is a warning line, not a pass.
    expect(summary.querySelector('.pub-check[data-tone="warn"]')?.textContent).toBe(checkText({ code: 'version_unchecked', ok: true }));
  });

  it('a run that failed before a version went up has no summary: its failed step says it', async () => {
    const w = mount(aRunView({ state: 'failed', releaseId: null, steps: [aStep({ state: 'failed', error: { reason: 'network' } })] }));
    await w.show();

    expect(w.el.querySelector('.pub-run__summary')).toBeNull();
    expect(w.row('vercel.preflight').querySelector('.pub-step__result')?.textContent).toBe(reasonText('network').text);
  });

  it('the address in the summary is a link only when it is an https: address (Ruling 91g)', async () => {
    const run = aRunView();
    const w = mount(run, { publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget({ liveRelease: aRelease({ runId: run.id, url: 'javascript:alert(1)' }) })] })) });
    await w.show();

    const summary = w.el.querySelector<HTMLElement>('.pub-run__summary')!;
    expect(summary.querySelector('a')).toBeNull();
    expect(summary.textContent).toContain('javascript:alert(1)');
  });

  it('a run checked only through Vercel says why it is not fully checked', async () => {
    const w = mount(aRunView({ state: 'partially_succeeded', verification: { ok: true, verifiedBy: 'provider', checks: [{ code: 'checked_through_provider', ok: true }] } }));
    await w.show();

    const summary = w.el.querySelector<HTMLElement>('.pub-run__summary')!;
    expect(summary.querySelector('.pub-run__why')?.textContent).toBe(noticeText('checked_through_provider'));
    expect(summary.querySelector('.pub-run__app')?.textContent).not.toContain(m.publish_summary_app_works());
  });

  it('a step change is said politely and a failure assertively', async () => {
    const w = mount(running());
    await w.show();
    const failed = aRunView({ ...running(), state: 'failed', steps: [aStep(), aStep({ key: 'vercel.release', kind: 'release', position: 1, state: 'failed', error: { reason: 'network' } })] });
    (w.client.publishRun as ReturnType<typeof vi.fn>).mockResolvedValue(failed);

    w.view.onEvent({ projectId: 'p1', type: 'publish.step_state_changed', payload: { runId: 'run-1', key: 'vercel.release', state: 'failed', reason: 'network' }, createdAt: '' });
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(w.el.querySelector('.pub-run__assertive')?.textContent).toContain(stepTitle('release', 'vercel.release'));
    expect(w.row('vercel.release').dataset.status).toBe('failed');

    w.view.onEvent({ projectId: 'p1', type: 'publish.step_state_changed', payload: { runId: 'run-1', key: 'vercel.preflight', state: 'succeeded' }, createdAt: '' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(w.el.querySelector('.pub-run__polite')?.textContent).toContain(stepTitle('preflight', 'vercel.preflight'));
    // Another run's events are not this view's.
    const calls = (w.client.publishRun as ReturnType<typeof vi.fn>).mock.calls.length;
    w.view.onEvent({ projectId: 'p1', type: 'publish.step_state_changed', payload: { runId: 'run-other', key: 'x', state: 'failed' }, createdAt: '' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(w.client.publishRun).toHaveBeenCalledTimes(calls);
  });

  it('the polite line follows the run: no step stays "in progress" once it failed, the run ended or a new plan is shown (Ruling 115)', async () => {
    const w = mount(running(), { createPublishPlan: vi.fn(() => new Promise(() => {})) });
    await w.show();
    const polite = () => w.el.querySelector('.pub-run__polite')?.textContent ?? '';
    const releasing = m.publish_run_step_change({ step: stepTitle('release', 'vercel.release'), state: stepStateText('running') });
    w.view.onEvent({ projectId: 'p1', type: 'publish.step_state_changed', payload: { runId: 'run-1', key: 'vercel.release', state: 'running' }, createdAt: '' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(polite()).toBe(releasing);

    // The run fails, and only its own state change comes: the step's event was missed (the stream reconnected).
    const failed = aRunView({ ...running(), state: 'failed', finishedAt: '2026-10-21T10:31:00.000Z', steps: [aStep(), aStep({ key: 'vercel.release', kind: 'release', position: 1, state: 'failed', error: { reason: 'network' } })] });
    (w.client.publishRun as ReturnType<typeof vi.fn>).mockResolvedValue(failed);
    w.view.onEvent({ projectId: 'p1', type: 'publish.run_state_changed', payload: { runId: 'run-1', state: 'failed' }, createdAt: '' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(w.row('vercel.release').dataset.status).toBe('failed');
    expect(polite()).not.toContain(stepStateText('running'));

    // A failure said assertively leaves nothing about the step's earlier state in the polite line.
    w.view.onEvent({ projectId: 'p1', type: 'publish.step_state_changed', payload: { runId: 'run-1', key: 'vercel.preflight', state: 'running' }, createdAt: '' });
    w.view.onEvent({ projectId: 'p1', type: 'publish.step_state_changed', payload: { runId: 'run-1', key: 'vercel.release', state: 'failed', reason: 'network' }, createdAt: '' });
    expect(polite()).toBe('');

    // Try Again puts a new plan in place of the run: nothing about the run that ended is said under it.
    w.view.onEvent({ projectId: 'p1', type: 'publish.step_state_changed', payload: { runId: 'run-1', key: 'vercel.preflight', state: 'succeeded' }, createdAt: '' });
    expect(polite()).not.toBe('');
    w.button(reasonText('network').action.label, w.row('vercel.release'))!.click();
    await settle();
    expect(w.el.querySelector('.pub-panel')).not.toBeNull();
    expect(polite()).toBe('');
  });

  it('What Went Wrong? shows the agent\'s reading and Fix It with the Team hands it to the team', async () => {
    const run = aRunView({ state: 'failed', steps: [aStep({ state: 'failed', error: { reason: 'unknown', logTail: 'boom' } })] });
    const w = mount(run, { explainPublishFailure: vi.fn(async () => ({ text: 'The build script is missing from package.json.' })) });
    await w.show();

    w.button(m.publish_run_explain(), w.row('vercel.preflight'))!.click();
    await settle();

    expect(w.client.explainPublishFailure).toHaveBeenCalledWith('run-1', 'vercel.preflight');
    const reading = w.el.querySelector<HTMLElement>('.pub-explain')!;
    expect(reading.querySelector('h4')?.textContent).toBe(m.publish_run_agent_reading());
    expect(reading.textContent).toContain('The build script is missing from package.json.');
    w.button('Fix It with the Team', reading)!.click();
    await settle();
    expect(w.onFixWithTeam).toHaveBeenCalledTimes(1);
    expect(w.onFixWithTeam.mock.calls[0]![0]).toContain('The build script is missing from package.json.');
  });

  it('Sign In Again and Edit Setup… lead to the wizard of the environment', async () => {
    const run = aRunView({ state: 'failed', steps: [aStep({ state: 'failed', error: { reason: 'login_expired' } })] });
    const w = mount(run);
    await w.show();

    w.button('Sign In Again', w.row('vercel.preflight'))!.click();
    expect(w.go).toHaveBeenCalledWith('#/publish/setup/live');
  });

  it('no text contains the word Deploy', async () => {
    const runs = [
      running(),
      aRunView({ state: 'needs_decision', steps: [aStep({ state: 'outcome_unknown' })] }),
      aRunView({ state: 'failed', steps: [aStep({ state: 'failed', error: { reason: 'unknown' } })] }),
      aRunView({ verification: { ok: true, verifiedBy: 'provider', checks: [{ code: 'checked_through_provider', ok: true }] }, state: 'partially_succeeded' }),
    ];
    for (const locale of LOCALES) {
      setLocale(locale);
      for (const run of runs) {
        const w = mount(run);
        await w.show();
        expect(w.el.textContent, `${locale} ${run.state}`).not.toMatch(/deploy/i);
        w.el.remove();
      }
    }
  });
});

describe('the overview\'s actions', () => {
  function overview(over: Record<string, unknown> = {}) {
    const root = document.createElement('div');
    document.body.append(root);
    const client = stubClient({
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget()] })),
      createPublishPlan: vi.fn(async () => aPlan()),
      approvePublishPlan: vi.fn(async () => ({ id: 'appr-1', planId: 'plan-1', planHash: aPlan().planHash, actor: 'user', scope: 'plan', ruleId: null, approvedAt: '', expiresAt: '' })),
      startPublishRun: vi.fn(async () => aRun({ id: 'run-2', state: 'running' })),
      createPublishRollbackPlan: vi.fn(async () => aPlan({ kind: 'rollback' })),
      ...over,
    });
    const go = vi.fn();
    const button = (label: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label);
    return { root, client, go, button, render: () => renderPublishPage(root, { client, projectId: 'p1', sub: null, go }) };
  }

  it('Publish New Version shows the plan and starts the run only after Approve', async () => {
    const o = overview();
    await o.render();

    o.button('Publish New Version')!.click();
    await settle();

    expect(o.client.createPublishPlan).toHaveBeenCalledWith('target-live', 'publish');
    expect(o.root.querySelector('.pub-plan')).not.toBeNull();
    expect(o.client.startPublishRun).not.toHaveBeenCalled();
    expect(o.client.approvePublishPlan).not.toHaveBeenCalled();

    const approve = o.root.querySelector<HTMLButtonElement>('.pub-plan__approve')!;
    expect(approve.textContent).toBe('Approve and Publish');
    approve.click();
    approve.click();
    await settle();

    expect(o.client.approvePublishPlan).toHaveBeenCalledTimes(1);
    expect(o.client.approvePublishPlan).toHaveBeenCalledWith('plan-1', aPlan().planHash);
    expect(o.client.startPublishRun).toHaveBeenCalledTimes(1);
    expect(o.client.startPublishRun).toHaveBeenCalledWith('plan-1', aPlan().planHash);
    expect(o.go).toHaveBeenCalledWith('#/publish/runs/run-2');
  });

  it('a start whose answer was lost is tried again without a second approval (Ruling 91c)', async () => {
    const startPublishRun = vi.fn()
      .mockRejectedValueOnce(new ApiError(0, 'runtime_unreachable', 'The runtime is not reachable.', null))
      .mockResolvedValue(aRun({ id: 'run-2', state: 'running' }));
    const o = overview({ startPublishRun });
    await o.render();
    o.button('Publish New Version')!.click();
    await settle();

    const approve = o.root.querySelector<HTMLButtonElement>('.pub-plan__approve')!;
    approve.click();
    await settle();
    expect(o.root.querySelector('.pub-plan__error')?.textContent).toBe('The runtime is not reachable.');
    expect(o.go).not.toHaveBeenCalled();

    approve.click();
    await settle();
    expect(o.client.approvePublishPlan).toHaveBeenCalledTimes(1);
    expect(startPublishRun).toHaveBeenCalledTimes(2);
    expect(startPublishRun).toHaveBeenLastCalledWith('plan-1', aPlan().planHash);
    expect(o.go).toHaveBeenCalledWith('#/publish/runs/run-2');
  });

  it('a blocker in the plan disables Approve', async () => {
    const o = overview({ createPublishPlan: vi.fn(async () => aPlan({ blockers: [{ code: 'missing_secret', params: { name: 'STRIPE_KEY' } }] })) });
    await o.render();

    o.button('Publish New Version')!.click();
    await settle();

    const approve = o.root.querySelector<HTMLButtonElement>('.pub-plan__approve')!;
    expect(approve.disabled).toBe(true);
    approve.click();
    await settle();
    expect(o.client.approvePublishPlan).not.toHaveBeenCalled();
    expect(o.client.startPublishRun).not.toHaveBeenCalled();
  });

  it('Cancel leaves the plan and shows the cards again', async () => {
    const o = overview();
    await o.render();
    o.button('Publish New Version')!.click();
    await settle();

    o.button('Cancel')!.click();
    await settle();

    expect(o.root.querySelector('.pub-plan')).toBeNull();
    expect(o.root.querySelector('.pub-card')).not.toBeNull();
    expect(o.client.startPublishRun).not.toHaveBeenCalled();
  });

  it('Roll Back… plans the rollback from the live version\'s run', async () => {
    const o = overview();
    await o.render();

    o.button('Roll Back…')!.click();
    await settle();

    expect(o.client.createPublishRollbackPlan).toHaveBeenCalledWith('run-1');
    expect(o.root.querySelector('.pub-plan__approve')?.textContent).toBe(m.publish_approve_rollback());
  });

  it('a plan that changed before the approval is made again and shown with a notice', async () => {
    const refusal = new ApiError(409, 'conflict', 'The plan changed.', { reason: 'plan_changed' });
    const o = overview({
      approvePublishPlan: vi.fn(async () => { throw refusal; }),
      createPublishPlan: vi.fn(async () => aPlan()),
    });
    await o.render();
    o.button('Publish New Version')!.click();
    await settle();

    o.root.querySelector<HTMLButtonElement>('.pub-plan__approve')!.click();
    await settle(10);

    expect(o.client.createPublishPlan).toHaveBeenCalledTimes(2);
    expect(o.client.startPublishRun).not.toHaveBeenCalled();
    expect(o.root.querySelector('.pub-plan__notice')?.textContent).toBe(m.publish_wizard_plan_changed());
  });

  it('a publish.log event through the page reaches the open run view', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const client = stubClient({
      publishRun: vi.fn(async () => running()),
      publishPlan: vi.fn(async () => aPlan()),
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget()] })),
      publishRunLog: vi.fn(async () => ({ lines: ['one', 'two'], next: 2 })),
    });
    await renderPublishPage(root, { client, projectId: 'p1', sub: 'runs/run-1', go: vi.fn() });
    [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Details')!.click();
    await settle();

    PublishPage.of(root)!.onEvent({ projectId: 'p1', type: 'publish.log', payload: { runId: 'run-1', line: 'three', n: 3 }, createdAt: '' });

    expect(root.querySelector('.pub-log')?.textContent).toBe('one\ntwo\nthree');
  });

  it('#/publish/runs/<id> shows the run', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const client = stubClient({
      publishRun: vi.fn(async () => running()),
      publishPlan: vi.fn(async () => aPlan()),
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget()] })),
    });
    await renderPublishPage(root, { client, projectId: 'p1', sub: 'runs/run-1', go: vi.fn() });

    expect(client.publishRun).toHaveBeenCalledWith('run-1');
    expect(root.querySelectorAll('.pub-step')).toHaveLength(3);
  });
});

describe('a rollback names the version it puts back (Ruling 93)', () => {
  const unknown = { sha: '', subject: '', date: '' };

  it('a rollback plan to a version of unknown commit says "an earlier version", never a commit', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const client = stubClient({
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget()] })),
      createPublishRollbackPlan: vi.fn(async () => aPlan({ kind: 'rollback', sourceRevision: unknown })),
    });
    await renderPublishPage(root, { client, projectId: 'p1', sub: null, go: vi.fn() });
    [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Roll Back…')!.click();
    await settle();

    const version = [...root.querySelectorAll<HTMLElement>('.pub-plan__fact')].find((fact) => fact.querySelector('dt')?.textContent === m.publish_card_version())!;
    expect(version.querySelector('dd')?.textContent).toBe(m.publish_version_earlier());
    expect(version.querySelector('code')).toBeNull();
  });

  it('the run of such a rollback says it in its heading and summary, with the address of the release it put back', async () => {
    const run = aRunView({ id: 'run-9', planId: 'plan-9', releaseId: 'rel-1' });
    const w = mount(run, {
      publishPlan: vi.fn(async () => aPlan({ id: 'plan-9', kind: 'rollback', sourceRevision: unknown })),
      // The release was made by an earlier run (run-1); the rollback put it back.
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget({ liveRelease: aRelease({ id: 'rel-1', runId: 'run-1' }) })] })),
    });
    await w.show();

    expect(w.el.querySelector('.pub-run__version')?.textContent).toBe(m.publish_version_earlier());
    const summary = w.el.querySelector<HTMLElement>('.pub-run__summary')!;
    expect(summary.querySelector('a[href="https://shop.vercel.app"]')).not.toBeNull();
    expect(summary.textContent).toContain(m.publish_version_earlier());
    expect(summary.querySelector('code')).toBeNull();
  });
});

describe('every blocker leads to its fix (Ruling 94)', () => {
  function panel(blockers: Array<{ code: string; params?: Record<string, string> }>, env: 'live' | 'test' = 'live') {
    const root = document.createElement('div');
    document.body.append(root);
    const target = env === 'live' ? aTarget() : aTestTarget();
    const client = stubClient({
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [target] })),
      createPublishPlan: vi.fn(async () => aPlan({ targetId: target.id, blockers })),
    });
    const go = vi.fn();
    return {
      root, client, go,
      open: async () => {
        await renderPublishPage(root, { client, projectId: 'p1', sub: null, go });
        [...root.querySelectorAll<HTMLButtonElement>(`.pub-card[data-env="${env}"] button`)].find((b) => b.textContent?.trim() === 'Publish New Version')!.click();
        await settle();
      },
      items: () => [...root.querySelectorAll<HTMLElement>('.pub-plan__blockers li')],
    };
  }

  it('a missing value offers Add Value, which opens the setup of the environment', async () => {
    const p = panel([{ code: 'missing_secret', params: { name: 'STRIPE_KEY' } }], 'test');
    await p.open();

    const [item] = p.items();
    expect(item!.textContent).toContain(noticeText('missing_secret', { name: 'STRIPE_KEY' }));
    const buttons = item!.querySelectorAll('button');
    expect([...buttons].map((b) => b.textContent)).toEqual(['Add Value']);
    buttons[0]!.click();
    expect(p.go).toHaveBeenCalledWith('#/publish/setup/test');
  });

  it('a signed-out or other account offers Sign In Again, into the setup', async () => {
    const p = panel([{ code: 'vercel_signed_out' }, { code: 'vercel_other_account', params: { name: 'someone' } }]);
    await p.open();

    for (const item of p.items()) {
      const buttons = [...item.querySelectorAll('button')];
      expect(buttons.map((b) => b.textContent)).toEqual(['Sign In Again']);
      buttons[0]!.click();
    }
    expect(p.go.mock.calls).toEqual([['#/publish/setup/live'], ['#/publish/setup/live']]);
  });

  it('each blocker renders one action at most, and a blocker of a host that could not be asked makes the plan again', async () => {
    const codes: Array<{ code: string; params?: Record<string, string> }> = [
      { code: 'missing_secret', params: { name: 'A' } }, { code: 'vercel_signed_out' }, { code: 'vercel_other_account', params: { name: 'b' } },
      { code: 'vercel_project_name_missing' }, { code: 'vercel_account_missing' }, { code: 'vercel_project_mismatch', params: { name: 'shop' } },
      { code: 'incompatible', params: { reason: 'needs_cron' } }, { code: 'vercel_needs_live_first' }, { code: 'vercel_invalid_env_name', params: { name: '1X' } },
      { code: 'provider_check_failed', params: { provider: 'vercel', reason: 'network' } },
    ];
    const p = panel(codes);
    await p.open();

    const counts = p.items().map((item) => item.querySelectorAll('button').length);
    expect(counts).toEqual([1, 1, 1, 1, 1, 1, 0, 0, 0, 1]);
    p.items().at(-1)!.querySelector('button')!.click();
    await settle();
    expect(p.client.createPublishPlan).toHaveBeenCalledTimes(2);
  });
});

describe('standing rules take effect (Ruling 95)', () => {
  function page(over: Record<string, unknown> = {}) {
    const root = document.createElement('div');
    document.body.append(root);
    const client = stubClient({
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget()] })),
      createPublishPlan: vi.fn(async () => aPlan({ coveredByRule: 'rule-1' })),
      startPublishRun: vi.fn(async () => aRun({ id: 'run-2', state: 'running' })),
      ...over,
    });
    const go = vi.fn();
    const publishButton = () => [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Publish New Version')!;
    return { root, client, go, publishButton, render: () => renderPublishPage(root, { client, projectId: 'p1', sub: null, go }) };
  }

  it('probe C: a plan a rule covers starts at once, with no approval and no plan to look at first', async () => {
    const p = page();
    await p.render();

    p.publishButton().click();
    await settle();

    expect(p.client.approvePublishPlan).not.toHaveBeenCalled();
    expect(p.client.startPublishRun).toHaveBeenCalledWith('plan-1', aPlan().planHash);
    expect(p.root.querySelector('.pub-plan')).toBeNull();
    expect(p.go).toHaveBeenCalledWith('#/publish/runs/run-2');
  });

  it('a double click makes one plan and starts it once', async () => {
    const p = page();
    await p.render();

    const button = p.publishButton();
    button.click();
    button.click();
    await settle();

    expect(p.client.createPublishPlan).toHaveBeenCalledTimes(1);
    expect(p.client.startPublishRun).toHaveBeenCalledTimes(1);
  });

  it('a plan no rule covers is shown for approval as before', async () => {
    const p = page({ createPublishPlan: vi.fn(async () => aPlan({ coveredByRule: null })) });
    await p.render();

    p.publishButton().click();
    await settle();

    expect(p.root.querySelector('.pub-plan__approve')).not.toBeNull();
    expect(p.client.startPublishRun).not.toHaveBeenCalled();
  });

  it('a plan that warns of an existing Vercel project is shown with the warning and needs the click, rule or not (Ruling 104)', async () => {
    const warned = aPlan({ coveredByRule: null, warnings: [{ code: 'vercel_project_exists', params: { name: 'shop' } }] });
    const p = page({ createPublishPlan: vi.fn(async () => warned) });
    await p.render();

    p.publishButton().click();
    await settle();

    expect(p.root.querySelector('.pub-plan__warnings')?.textContent).toContain(noticeText('vercel_project_exists', { name: 'shop' }));
    expect(p.client.startPublishRun).not.toHaveBeenCalled();
    expect(p.client.approvePublishPlan).not.toHaveBeenCalled();
    p.root.querySelector<HTMLButtonElement>('.pub-plan__approve')!.click();
    await settle();

    expect(p.client.approvePublishPlan).toHaveBeenCalledWith('plan-1', warned.planHash);
  });

  it('a start the rule no longer covers shows the plan for approval, saying why', async () => {
    const refusal = new ApiError(409, 'conflict', 'This plan needs your approval first.', { reason: 'not_approved' });
    const p = page({ startPublishRun: vi.fn(async () => { throw refusal; }) });
    await p.render();

    p.publishButton().click();
    await settle();

    expect(p.root.querySelector('.pub-plan__approve')).not.toBeNull();
    expect(p.root.querySelector('.pub-plan__notice')?.textContent).toBe('This plan needs your approval first.');
    expect(p.go).not.toHaveBeenCalled();
  });

  it('the run view says a run was published under the standing rule, and only then', async () => {
    for (const locale of LOCALES) {
      setLocale(locale);
      const ruled = mount(aRunView({ approval: 'rule' }));
      await ruled.show();
      expect(ruled.el.querySelector('.pub-run__rule')?.textContent, locale).toBe(m.publish_by_rule());
      ruled.el.remove();
    }
    const clicked = mount(aRunView({ approval: 'plan' }));
    await clicked.show();
    expect(clicked.el.querySelector('.pub-run__rule')).toBeNull();
  });
});

describe('Stop Safely and a Live upload (Ruling 98)', () => {
  const hints = (el: HTMLElement): string[] => {
    const stop = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === m.publish_run_stop())!;
    return stop.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)?.textContent ?? '');
  };

  it('on Live, next to Stop Safely, it says an uploaded version still goes live and Roll Back is the way back', async () => {
    for (const locale of LOCALES) {
      setLocale(locale);
      const w = mount(running());
      await w.show();
      expect(hints(w.el), locale).toEqual([m.publish_run_stop_hint(), m.publish_run_stop_live_hint()]);
      w.el.remove();
    }
  });

  it('a Test publish and a rollback say only that it stops after the current step', async () => {
    const test = mount(running(), { publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTestTarget({ id: 'target-live' })] })) });
    await test.show();
    expect(hints(test.el)).toEqual([m.publish_run_stop_hint()]);
    test.el.remove();

    const rollback = mount(running(), { publishPlan: vi.fn(async () => aPlan({ kind: 'rollback' })) });
    await rollback.show();
    expect(hints(rollback.el)).toEqual([m.publish_run_stop_hint()]);
  });

  it('a run whose stop came too late says so', async () => {
    const w = mount(aRunView({ notices: [{ code: 'stop_too_late' }] }));
    await w.show();

    expect(w.el.querySelector('.pub-run__notice')?.textContent).toBe(noticeText('stop_too_late'));
    expect(noticeText('stop_too_late')).toContain('Roll Back');
  });

  it('a Test publish whose stop came too late says the Test address shows the new version, and a rollback that the earlier version was put back, neither with Roll Back (Ruling 102)', async () => {
    for (const locale of LOCALES) {
      setLocale(locale);
      const test = mount(aRunView({ notices: [{ code: 'stop_too_late_test' }] }));
      await test.show();
      expect(test.el.querySelector('.pub-run__notice')?.textContent, locale).toBe(m.publish_notice_stop_too_late_test());
      test.el.remove();
      const rollback = mount(aRunView({ notices: [{ code: 'stop_too_late_rollback' }] }));
      await rollback.show();
      expect(rollback.el.querySelector('.pub-run__notice')?.textContent, locale).toBe(m.publish_notice_stop_too_late_rollback());
      rollback.el.remove();
    }
    setLocale('en');
    expect(noticeText('stop_too_late_test')).toContain('Test address');
    expect(noticeText('stop_too_late_test')).not.toContain('Roll Back');
    expect(noticeText('stop_too_late_rollback')).toContain('earlier version was put back');
    expect(noticeText('stop_too_late_rollback')).not.toContain('Roll Back');
  });
});

describe('a take-down run', () => {
  const run = (over: Partial<Run> = {}) => aRunView({ kind: 'take_down', releaseId: null, steps: [aStep(), aStep({ key: 'vercel.take_down', kind: 'settings', effect: 'destructive', position: 1 })], ...over });

  it('is never worded as a publish', async () => {
    const w = mount(run(), { publishPlan: vi.fn(async () => aPlan({ kind: 'take_down' })) });
    await w.show();
    expect(w.el.querySelector('#pub-run-title')?.textContent).toBe(m.publish_plan_panel_take_down({ environment: m.publish_env_live() }));
    expect(w.el.querySelector('.pub-state')?.textContent).toBe(m.publish_domain_run_state_succeeded());
    expect(w.el.querySelector('.pub-run__version')).toBeNull();
    expect(w.el.textContent).toContain(m.publish_take_down_done());
    w.view.hide();
  });

  it('Try Again plans the take-down again', async () => {
    const failed = aStep({ key: 'vercel.take_down', kind: 'settings', effect: 'destructive', state: 'failed', error: { reason: 'network' } });
    const w = mount(run({ state: 'failed', steps: [failed] }), { publishPlan: vi.fn(async () => aPlan({ kind: 'take_down' })), createPublishPlan: vi.fn(async () => aPlan({ kind: 'take_down' })) });
    await w.show();
    w.button(reasonText('network').action.label)!.click();
    await settle();
    expect(w.client.createPublishPlan).toHaveBeenCalledWith('target-live', 'take_down');
    w.view.hide();
  });
});

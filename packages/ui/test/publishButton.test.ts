/**
 * Publish in the topbar, next to Open: shown once an environment of the project is set up, it opens a
 * dialog that picks the environment, makes the plan, starts the run after Approve, and follows it there
 * step by step with the run's log under a toggle.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PublishButton } from '../app/publishButton';
import type { ServerEvent } from '../src/client/api';
import { aPlan, aRun, aRunView, aStep, aTarget, aTestTarget, settle, stubClient } from './publishFixtures';

beforeEach(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
});

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

const running = aRunView({
  id: 'run-2', planId: 'plan-1', state: 'running', currentStep: 'vercel.release', releaseId: null, finishedAt: null,
  steps: [aStep({ runId: 'run-2' }), aStep({ runId: 'run-2', key: 'vercel.release', kind: 'release', position: 1, state: 'running', finishedAt: null })],
});

function setup(targets = [aTestTarget(), aTarget()], over: Record<string, unknown> = {}) {
  const state = { project: 'p1' as string | null };
  const client = stubClient({
    publishOverview: vi.fn(async () => ({ projectId: 'p1', targets })),
    createPublishPlan: vi.fn(async (targetId: string) => aPlan({ targetId })),
    approvePublishPlan: vi.fn(async () => ({})),
    startPublishRun: vi.fn(async () => aRun({ id: 'run-2', state: 'running' })),
    publishRun: vi.fn(async () => running),
    publishRunLog: vi.fn(async () => ({ lines: ['Building…', 'Uploading…'], next: 2 })),
    ...over,
  });
  const go = vi.fn();
  const button = new PublishButton({ client, projectId: () => state.project, go });
  document.body.appendChild(button.el);
  const dialog = () => document.querySelector<HTMLDialogElement>('dialog.pub-quick');
  const buttonIn = (label: string) => [...(dialog()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => b.textContent?.trim() === label);
  return { state, client, go, button, dialog, buttonIn };
}

const event = (type: string, payload: Record<string, unknown>): ServerEvent => ({ type, projectId: 'p1', payload } as unknown as ServerEvent);

describe('the Publish button', () => {
  it('shows only when an environment of the project is set up', async () => {
    const none = setup([]);
    await none.button.refresh();
    expect(none.button.el.hidden).toBe(true);

    document.body.replaceChildren();
    const notReady = setup([aTestTarget({ state: 'draft' as never })]);
    await notReady.button.refresh();
    expect(notReady.button.el.hidden).toBe(true);

    document.body.replaceChildren();
    const ready = setup();
    await ready.button.refresh();
    expect(ready.button.el.hidden).toBe(false);
    expect(ready.button.el.textContent).toBe('Publish');
  });

  it('hides when no project is chosen', async () => {
    const t = setup();
    t.state.project = null;
    await t.button.refresh();
    expect(t.button.el.hidden).toBe(true);
    expect(t.client.publishOverview).not.toHaveBeenCalled();
  });

  it('picks the environment, approves the plan and follows the run with its log under a toggle', async () => {
    const t = setup();
    await t.button.refresh();
    t.button.el.click();
    await settle();

    const radios = [...t.dialog()!.querySelectorAll<HTMLInputElement>('input[type=radio]')];
    expect(radios.map((r) => r.value)).toEqual(['target-test', 'target-live']);
    expect(radios[0]!.checked).toBe(true);
    radios[1]!.checked = true;
    radios[1]!.dispatchEvent(new Event('change'));

    t.buttonIn('Publish New Version')!.click();
    await settle();
    expect(t.client.createPublishPlan).toHaveBeenCalledWith('target-live', 'publish');

    t.dialog()!.querySelector<HTMLButtonElement>('.pub-plan__approve')!.click();
    await settle();
    expect(t.client.approvePublishPlan).toHaveBeenCalledWith('plan-1', aPlan().planHash);
    expect(t.client.startPublishRun).toHaveBeenCalledOnce();
    expect(t.go).not.toHaveBeenCalled();

    const quick = t.dialog()!;
    expect(quick.querySelector('.pub-quick__state')!.textContent).toBe('Publishing');
    const steps = [...quick.querySelectorAll<HTMLElement>('.pub-quick__step')];
    expect(steps.map((s) => s.getAttribute('data-status'))).toEqual(['succeeded', 'running']);

    const log = quick.querySelector<HTMLDetailsElement>('details.pub-quick__log')!;
    expect(log.open).toBe(false);
    log.open = true;
    log.dispatchEvent(new Event('toggle'));
    await settle();
    expect(t.client.publishRunLog).toHaveBeenCalledWith('run-2', 0);
    expect(log.querySelector('pre')!.textContent).toBe('Building…\nUploading…');

    // A new line of the stream is added; the end of the run reads it again.
    t.button.onEvent(event('publish.log', { runId: 'run-2', line: 'Checking…', n: 3 }));
    expect(log.querySelector('pre')!.textContent).toBe('Building…\nUploading…\nChecking…');

    t.client.publishRun.mockResolvedValue(aRunView({ id: 'run-2', state: 'succeeded' }));
    t.button.onEvent(event('publish.run_state_changed', { runId: 'run-2', state: 'succeeded' }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    await settle();
    expect(quick.querySelector('.pub-quick__state')!.textContent).toBe('Published');

    t.buttonIn('Open the run')!.click();
    expect(t.go).toHaveBeenCalledWith('#/publish/runs/run-2');
  });

  it('starts at once when a standing rule covers the plan', async () => {
    const t = setup([aTarget()], { createPublishPlan: vi.fn(async () => aPlan({ coveredByRule: 'rule-1' })) });
    await t.button.refresh();
    t.button.el.click();
    await settle();
    t.buttonIn('Publish New Version')!.click();
    await settle();

    expect(t.client.approvePublishPlan).not.toHaveBeenCalled();
    expect(t.client.startPublishRun).toHaveBeenCalledOnce();
    expect(t.dialog()!.querySelector('.pub-quick__state')!.textContent).toBe('Publishing');
  });

  it('follows a run that already goes instead of offering a new one', async () => {
    const t = setup([aTarget({ activeRun: aRun({ id: 'run-2', state: 'running' }) })]);
    await t.button.refresh();
    t.button.el.click();
    await settle();

    expect(t.buttonIn('Publish New Version')).toBeUndefined();
    expect(t.client.publishRun).toHaveBeenCalledWith('run-2');
    expect(t.dialog()!.querySelector('.pub-quick__state')!.textContent).toBe('Publishing');
  });

  it('closes the dialog when another project is chosen', async () => {
    const t = setup();
    await t.button.refresh();
    t.button.el.click();
    await settle();
    expect(t.dialog()).not.toBeNull();

    t.state.project = 'p2';
    await t.button.refresh();
    expect(t.dialog()).toBeNull();
  });
});

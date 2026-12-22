import { afterEach, describe, expect, it, vi } from 'vitest';
import { m } from '@orqestria/i18n';
import { ProblemWatch, unexpectedFailure } from '../app/problemReport';
import { ApiError, type ProviderHealth } from '../src/client/api';

afterEach(() => { document.body.replaceChildren(); vi.useRealTimers(); });

function setup(now = () => 0) {
  const bridge = { recordProblem: vi.fn(), reportProblem: vi.fn() };
  const watch = new ProblemWatch({ bridge, target: window, now });
  document.body.append(watch.el);
  return { bridge, watch };
}
const reportButton = () => [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === m.shell_problem_report());

describe('which failures are problems to report', () => {
  it('counts the runtime failing, not an answer to what the person typed', () => {
    expect(unexpectedFailure(new ApiError(500, 'internal_error', 'x', null))).toBe(true);
    expect(unexpectedFailure(new ApiError(500, 'git_error', 'x', null))).toBe(true);
    expect(unexpectedFailure(new ApiError(0, 'runtime_unreachable', 'x', null))).toBe(true);
    expect(unexpectedFailure(new ApiError(400, 'validation_error', 'x', null))).toBe(false);
    expect(unexpectedFailure(new ApiError(404, 'not_found', 'x', null))).toBe(false);
    expect(unexpectedFailure(new ApiError(409, 'version_conflict', 'x', null))).toBe(false);
  });
});

describe('noticing a problem', () => {
  it('tells the shell about a failed request, by its route without ids, and offers the report', () => {
    const { bridge, watch } = setup();
    watch.apiFailure(new ApiError(500, 'internal_error', 'Something broke', null), 'POST', '/api/projects/3f1c2a9e-77aa-4b8c-9d01-2a3b4c5d6e7f/work-items/WI-42/run');
    expect(bridge.recordProblem).toHaveBeenCalledWith({ code: 'internal_error', message: 'POST /api/projects/:id/work-items/:id/run 500: Something broke' });
    expect(watch.el.hidden).toBe(false);
    reportButton()!.click();
    expect(bridge.reportProblem).toHaveBeenCalledOnce();
    expect(watch.el.hidden).toBe(true);
  });

  it('offers no report while the problems already go to the developers on their own, and still tells the shell', async () => {
    const bridge = { recordProblem: vi.fn(), reportProblem: vi.fn() };
    const watch = new ProblemWatch({ bridge, target: window, autoReported: async () => true });
    document.body.append(watch.el);
    watch.apiFailure(new ApiError(500, 'internal_error', 'Something broke', null), 'GET', '/api/projects');
    await Promise.resolve();
    await Promise.resolve();
    expect(bridge.recordProblem).toHaveBeenCalledOnce();
    expect(watch.el.hidden).toBe(true);
  });

  it('offers the report when automatic reports are off, or the runtime cannot say', async () => {
    for (const autoReported of [async () => false, async () => { throw new Error('down'); }]) {
      const bridge = { recordProblem: vi.fn(), reportProblem: vi.fn() };
      const watch = new ProblemWatch({ bridge, target: window, autoReported });
      document.body.append(watch.el);
      watch.apiFailure(new ApiError(500, 'internal_error', 'Something broke', null), 'GET', '/api/projects');
      await Promise.resolve();
      await Promise.resolve();
      expect(watch.el.hidden).toBe(false);
      document.body.replaceChildren();
    }
  });

  it('notices an answer that names why a CLI could not reply, with the CLI and its words', () => {
    const { bridge, watch } = setup();
    watch.apiFailure(new ApiError(409, 'conflict', 'no reply', { cli: 'Codex CLI', failure: { kind: 'unknown', exitCode: 1, detail: 'Permission denied' } }), 'POST', '/api/project-intakes/3f1c2a9e-77aa-4b8c-9d01-2a3b4c5d6e7f/messages');
    expect(bridge.recordProblem).toHaveBeenCalledWith({ code: 'reply_failed:codex_cli:unknown', message: 'POST /api/project-intakes/:id/messages · Codex CLI · unknown · exit 1\nThe CLI said: Permission denied' });
  });

  it('leaves a quota or a sign-in the person acts on unreported', () => {
    const { bridge, watch } = setup();
    watch.apiFailure(new ApiError(409, 'conflict', 'no reply', { cli: 'Codex CLI', failure: { kind: 'auth' } }), 'POST', '/api/project-intakes/1/messages');
    expect(bridge.recordProblem).not.toHaveBeenCalled();
  });

  it('ignores an expected answer', () => {
    const { bridge, watch } = setup();
    watch.apiFailure(new ApiError(400, 'validation_error', 'name missing', null), 'POST', '/api/agents');
    expect(bridge.recordProblem).not.toHaveBeenCalled();
    expect(watch.el.hidden).toBe(true);
  });

  it('ignores the browser saying a resize observer will deliver on the next frame', () => {
    const { bridge, watch } = setup();
    for (const message of ['ResizeObserver loop completed with undelivered notifications.', 'ResizeObserver loop limit exceeded']) {
      window.dispatchEvent(new ErrorEvent('error', { message }));
    }
    expect(bridge.recordProblem).not.toHaveBeenCalled();
    expect(watch.el.hidden).toBe(true);
    window.dispatchEvent(new ErrorEvent('error', { message: 'ResizeObserver loop broke', error: new TypeError('real failure') }));
    expect(bridge.recordProblem).toHaveBeenCalledOnce();
  });

  it('notices an engine whose sign-in check failed, once while it stays failed', () => {
    const { bridge, watch } = setup();
    const health = [
      { provider: 'codex', installed: true, auth: { state: 'error' }, error: 'codex login status: timed out after 30 s' },
      { provider: 'claude-code', installed: true, auth: { state: 'logged_in' } },
      { provider: 'antigravity', installed: false, auth: { state: 'unknown' } },
    ] as ProviderHealth[];
    watch.providerHealth(health);
    watch.providerHealth(health);
    expect(bridge.recordProblem).toHaveBeenCalledOnce();
    expect(bridge.recordProblem).toHaveBeenCalledWith({ code: 'engine_check_failed:codex', message: 'codex login status: timed out after 30 s' });
    expect(watch.el.hidden).toBe(false);
  });

  it('takes the notice back once the failed sign-in check passes, unless another problem still shows', () => {
    const { watch } = setup();
    const failing = [{ provider: 'claude-code', installed: true, auth: { state: 'error' }, error: 'claude auth status --json: exit 1' }] as ProviderHealth[];
    const passing = [{ provider: 'claude-code', installed: true, auth: { state: 'logged_in' } }] as ProviderHealth[];
    watch.providerHealth(failing);
    expect(watch.el.hidden).toBe(false);
    watch.providerHealth(passing);
    expect(watch.el.hidden).toBe(true);
    watch.providerHealth(failing);
    watch.apiFailure(new ApiError(500, 'internal_error', 'Something broke', null), 'GET', '/api/settings');
    watch.providerHealth(passing);
    expect(watch.el.hidden).toBe(false);
  });

  it('sends what a failed sign-in check printed under the reason', () => {
    const { bridge, watch } = setup();
    watch.providerHealth([
      { provider: 'antigravity', installed: true, auth: { state: 'error' }, error: 'agy models: exit 1, unreadable status', errorDetail: 'listen tcp: permission denied' },
    ] as ProviderHealth[]);
    expect(bridge.recordProblem).toHaveBeenCalledWith({
      code: 'engine_check_failed:antigravity',
      message: 'agy models: exit 1, unreadable status\nThe CLI said: listen tcp: permission denied',
    });
  });

  it('notices an error the page did not catch', () => {
    const { bridge } = setup();
    const error = new TypeError('cannot read x');
    window.dispatchEvent(Object.assign(new Event('error'), { error, message: error.message }));
    expect(bridge.recordProblem).toHaveBeenCalledWith(expect.objectContaining({ code: 'TypeError', message: expect.stringContaining('cannot read x') }));
  });

  it('does not offer the same problem again for ten minutes once dismissed', () => {
    let now = 0;
    const { bridge, watch } = setup(() => now);
    const fail = () => watch.apiFailure(new ApiError(500, 'internal_error', 'x', null), 'GET', '/api/power');
    fail();
    watch.el.querySelector<HTMLButtonElement>('.problem-notice__dismiss')!.click();
    expect(watch.el.hidden).toBe(true);
    now = 60_000;
    fail();
    expect(watch.el.hidden).toBe(true);
    expect(bridge.recordProblem).toHaveBeenCalledOnce();
    now = 11 * 60_000;
    fail();
    expect(watch.el.hidden).toBe(false);
  });

  it('stays out of the way in a browser, where nothing can send a report', () => {
    const watch = new ProblemWatch({ bridge: undefined, target: window });
    document.body.append(watch.el);
    watch.apiFailure(new ApiError(500, 'internal_error', 'x', null), 'GET', '/api/power');
    expect(watch.el.hidden).toBe(true);
  });
});

describe('a reply that failed', () => {
  const failed = (over: Record<string, unknown> = {}) => ({
    id: 'm1', status: 'failed', provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', completedAt: new Date(1_000).toISOString(),
    failure: { kind: 'unknown', exitCode: 1, detail: 'thread/start failed: workspace is not trusted' }, ...over,
  }) as never;

  it('is told once, with the CLI, its words and the environment it ran in', async () => {
    const bridge = { recordProblem: vi.fn(), reportProblem: vi.fn() };
    const watch = new ProblemWatch({ bridge, target: window, now: () => 2_000, environment: async () => 'Runtime 0.5.2415 · Linux 6.6.87-microsoft-standard-WSL2 · codex 0.130.0' });
    await watch.replies([failed()]);
    await watch.replies([failed()]);
    expect(bridge.recordProblem).toHaveBeenCalledOnce();
    expect(bridge.recordProblem).toHaveBeenCalledWith({
      code: 'reply_failed:codex:unknown',
      message: 'codex · gpt-6.2-sol · high · unknown · exit 1\nThe CLI said: thread/start failed: workspace is not trusted\nRuntime 0.5.2415 · Linux 6.6.87-microsoft-standard-WSL2 · codex 0.130.0',
    });
  });

  it('leaves out old failures, finished replies and what the person can fix (sign-in, quota)', async () => {
    const bridge = { recordProblem: vi.fn(), reportProblem: vi.fn() };
    const watch = new ProblemWatch({ bridge, target: window, now: () => 60 * 60_000 });
    await watch.replies([failed(), failed({ id: 'm2', status: 'done', completedAt: new Date(60 * 60_000).toISOString() }),
      failed({ id: 'm3', completedAt: new Date(60 * 60_000).toISOString(), failure: { kind: 'auth' } })]);
    expect(bridge.recordProblem).not.toHaveBeenCalled();
  });
});

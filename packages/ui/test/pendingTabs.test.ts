import { afterEach, describe, expect, it, vi } from 'vitest';
import { PendingTabs } from '../app/pendingTabs';
import type { EnvironmentView, LaunchOverview, ServerEvent } from '../src/client/api';

const environment = (over: Partial<EnvironmentView> = {}): EnvironmentView => ({
  id: 'env-1', projectId: 'p1', workItemId: 'w1', mode: 'task', state: 'preparing', url: null, ports: { app: 4412 },
  steps: [], services: [], failedStep: null, error: null, sendBack: null, skippable: false, handedTo: null, database: null, startedAt: '2026-10-19T10:00:00.000Z', ...over,
});
const overviewOf = (environments: EnvironmentView[]): LaunchOverview => ({ targets: [], environments, recipe: { source: 'repo' }, setup: null });
const event = (type: string, payload: Record<string, unknown>): ServerEvent => ({ projectId: 'p1', type, payload, createdAt: '2026-10-19T10:00:00.000Z' });
const progress = (env: EnvironmentView) => event('launch.progress', { environment: env });
const newTab = () => ({ navigate: vi.fn(), close: vi.fn() });

function setup(answers: Record<string, () => LaunchOverview | Promise<LaunchOverview>> = {}) {
  const launchOverview = vi.fn(async (projectId: string) => (answers[projectId] ?? (() => overviewOf([environment()])))());
  const tabs = new PendingTabs({ client: { launchOverview } });
  return { tabs, launchOverview, answers };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('PendingTabs', () => {
  it('sends a tab to the app when its environment runs, and forgets it', () => {
    const { tabs } = setup();
    const tab = newTab();
    tabs.add('p1', 'env-1', tab);
    tabs.onEvent(progress(environment({ id: 'env-other', state: 'running', url: 'http://localhost:9999' })));
    tabs.onEvent(progress(environment({ state: 'preparing' })));
    expect(tab.navigate).not.toHaveBeenCalled();
    tabs.onEvent(progress(environment({ state: 'running', url: 'http://localhost:4412' })));
    expect(tab.navigate).toHaveBeenCalledExactlyOnceWith('http://localhost:4412');
    expect(tabs.size).toBe(0);
    tabs.onEvent(progress(environment({ state: 'failed' })));
    expect(tab.close).not.toHaveBeenCalled();
  });

  it('closes a tab when its environment fails or stops, or runs without an address', () => {
    const { tabs } = setup();
    const failed = newTab();
    const stopped = newTab();
    const noUrl = newTab();
    tabs.add('p1', 'env-1', failed);
    tabs.add('p1', 'env-2', stopped);
    tabs.add('p1', 'env-3', noUrl);
    tabs.onEvent(progress(environment({ state: 'failed' })));
    tabs.onEvent(event('launch.state_changed', { environmentId: 'env-2', state: 'stopped' }));
    tabs.onEvent(progress(environment({ id: 'env-3', state: 'running', url: null })));
    for (const tab of [failed, stopped, noUrl]) {
      expect(tab.close).toHaveBeenCalledTimes(1);
      expect(tab.navigate).not.toHaveBeenCalled();
    }
    expect(tabs.size).toBe(0);
  });

  it('asks the overview for the address when the state changes to running', async () => {
    const { tabs, launchOverview } = setup({ p1: () => overviewOf([environment({ state: 'running', url: 'http://localhost:4412' })]) });
    const tab = newTab();
    tabs.add('p1', 'env-1', tab);
    tabs.onEvent(event('launch.state_changed', { environmentId: 'env-1', state: 'running' }));
    await vi.waitFor(() => expect(tab.navigate).toHaveBeenCalledWith('http://localhost:4412'));
    expect(launchOverview).toHaveBeenCalledExactlyOnceWith('p1');
  });

  it('asks each waiting tab’s project every 3 s, and stops asking when no tab waits', async () => {
    vi.useFakeTimers();
    const { tabs, launchOverview, answers } = setup();
    const tab = newTab();
    const other = newTab();
    tabs.add('p1', 'env-1', tab);
    tabs.add('p2', 'env-2', other);
    answers.p2 = () => overviewOf([environment({ id: 'env-2', projectId: 'p2', state: 'preparing' })]);
    expect(launchOverview).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(launchOverview.mock.calls.map(([p]) => p)).toEqual(['p1', 'p2']);
    await vi.advanceTimersByTimeAsync(3000);
    expect(launchOverview).toHaveBeenCalledTimes(4);

    answers.p1 = () => overviewOf([environment({ state: 'running', url: 'http://localhost:4412' })]);
    answers.p2 = () => overviewOf([environment({ id: 'env-2', projectId: 'p2', state: 'failed' })]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(tab.navigate).toHaveBeenCalledWith('http://localhost:4412');
    expect(other.close).toHaveBeenCalledTimes(1);
    expect(tabs.size).toBe(0);

    const asked = launchOverview.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(launchOverview).toHaveBeenCalledTimes(asked);
  });

  it('keeps asking after a failed overview, and closes a tab whose environment is gone', async () => {
    vi.useFakeTimers();
    let fail = true;
    const { tabs, answers } = setup();
    answers.p1 = () => (fail ? Promise.reject(new Error('offline')) : overviewOf([]));
    const tab = newTab();
    tabs.add('p1', 'env-1', tab);
    await vi.advanceTimersByTimeAsync(3000);
    expect(tab.close).not.toHaveBeenCalled();
    fail = false;
    await vi.advanceTimersByTimeAsync(3000);
    expect(tab.close).toHaveBeenCalledTimes(1);
  });

  it('closes a tab that waited 15 minutes', async () => {
    vi.useFakeTimers();
    const { tabs } = setup();
    const tab = newTab();
    tabs.add('p1', 'env-1', tab);
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 3000);
    expect(tab.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(tab.close).toHaveBeenCalledTimes(1);
    expect(tabs.size).toBe(0);
  });

  it('does not settle a tab with an overview asked for before the tab was added', async () => {
    vi.useFakeTimers();
    let answer: (overview: LaunchOverview) => void = () => undefined;
    const { tabs, answers } = setup();
    answers.p1 = () => new Promise<LaunchOverview>((resolve) => { answer = resolve; });
    const first = newTab();
    tabs.add('p1', 'env-1', first);
    await vi.advanceTimersByTimeAsync(3000); // a poll is on its way
    await vi.advanceTimersByTimeAsync(10);
    const second = newTab();
    tabs.add('p1', 'env-2', second);
    // That overview was read before env-2 started: it still says stopped.
    answer(overviewOf([environment({ state: 'preparing' }), environment({ id: 'env-2', state: 'stopped' })]));
    await vi.advanceTimersByTimeAsync(0);
    expect(second.close).not.toHaveBeenCalled();
    expect(tabs.size).toBe(2);
  });

  it('closes the tab it kept for an environment that is started again', () => {
    const { tabs } = setup();
    const older = newTab();
    const newer = newTab();
    tabs.add('p1', 'env-1', older);
    tabs.add('p1', 'env-1', newer);
    expect(older.close).toHaveBeenCalledTimes(1);
    tabs.onEvent(progress(environment({ state: 'running', url: 'http://localhost:4412' })));
    expect(newer.navigate).toHaveBeenCalledWith('http://localhost:4412');
  });
});

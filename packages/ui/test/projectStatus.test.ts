import { afterEach, describe, expect, it, vi } from 'vitest';
import { seriesFor, sourceState, targetSummary } from '../app/projectStatus/model';
import { metricChart, renderStatusTarget } from '../app/projectStatus/view';
import { ProjectStatusPage } from '../app/projectStatus/page';
import type { MetricReading, ProjectStatus, StatusSource, StatusTarget } from '../app/projectStatus/types';
import type { OrqestriaClient } from '../src/client/api';

const NOW = Date.parse('2026-10-29T10:15:00Z');
const reading = (value: number, scope: MetricReading['scope'] = 'container'): MetricReading => ({ key: 'cpu.percent', scope, value, unit: 'percent' });
const source = (over: Partial<StatusSource> = {}): StatusSource => ({ kind: 'ssh', state: 'ready', reason: null, lastAttemptAt: new Date(NOW).toISOString(), lastSuccessAt: new Date(NOW).toISOString(), samples: [{ at: new Date(NOW).toISOString(), readings: [reading(42)] }], ...over });
const target = (sources: StatusSource[] = [source()]): StatusTarget => ({ id: 'target-1', configured: true, monitoring: true, component: 'web', provider: 'ssh_docker', environment: 'live', application: { configured: false, endpoint: null }, sources });
const snapshot = (): ProjectStatus => ({ projectId: 'p1', collectedAt: new Date(NOW).toISOString(), intervalMs: 60_000, retentionMs: 900_000, targets: [target()] });
const actions = { save: vi.fn(), disconnect: vi.fn(), addTask: vi.fn() };
afterEach(() => { vi.useRealTimers(); document.body.replaceChildren(); vi.restoreAllMocks(); });

describe('remote status data honesty', () => {
  it('separates scopes and breaks lines at missing metrics and gaps over 90 seconds', () => {
    const s = source({ samples: [
      { at: new Date(NOW - 240_000).toISOString(), readings: [reading(10), reading(90, 'host')] },
      { at: new Date(NOW - 180_000).toISOString(), readings: [reading(20)] },
      { at: new Date(NOW - 120_000).toISOString(), readings: [] },
      { at: new Date(NOW).toISOString(), readings: [reading(30)] },
    ] });
    const segments = seriesFor(s, 'cpu.percent', 'container');
    expect(segments.map((part) => part.map((point) => point.value))).toEqual([[10, 20], [30]]);
    expect(seriesFor(s, 'cpu.percent', 'host').flat().map((point) => point.value)).toEqual([90]);
  });
  it('never treats an old successful sample as live, or an unavailable source as healthy', () => {
    expect(sourceState(source({ lastSuccessAt: new Date(NOW - 120_000).toISOString() }), NOW)).toBe('stale');
    expect(targetSummary(target([source({ state: 'error' })]), NOW)).toBe('attention');
    expect(targetSummary(target([source({ state: 'unsupported', samples: [], lastSuccessAt: null })]), NOW)).toBe('unavailable');
  });
  it('renders only available metrics and keeps a failed reading visible with its source and scope', () => {
    const el = renderStatusTarget(target([source({ state: 'stale', reason: 'connection' })]), actions, NOW);
    expect(el.querySelectorAll('.ps-metric')).toHaveLength(1);
    expect(el.textContent).toContain('42');
    expect(el.textContent).toContain('Container');
    expect(el.textContent).toContain('Last successful measurement');
    expect(el.textContent).toContain('Out of date');
    expect(el.querySelector('[data-metric="http.requests"]')).toBeNull();
  });
  it('supports keyboard inspection and does not fabricate a line for one sample', () => {
    const el = metricChart(source(), 'cpu.percent', 'container');
    document.body.append(el);
    expect(el.querySelector('path.ps-chart__line')?.getAttribute('d') ?? '').not.toContain('L');
    const chart = el.querySelector<HTMLElement>('[tabindex="0"]')!;
    chart.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    expect(el.querySelector('.ps-chart__selection')?.textContent).toContain('42');
  });
});

describe('status polling lifecycle', () => {
  it('reads once on opening, never overlaps reads, never activates sampling and stops after leaving', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    let finish!: (value: ProjectStatus) => void;
    const client = { projectStatus: vi.fn(() => new Promise<ProjectStatus>((resolve) => { finish = resolve; })), refreshProjectStatus: vi.fn(async () => snapshot()) } as unknown as OrqestriaClient;
    const root = document.createElement('div'); document.body.append(root);
    const page = new ProjectStatusPage(root, client);
    const showing = page.show('p1');
    await vi.advanceTimersByTimeAsync(0);
    expect(client.projectStatus).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(client.projectStatus).toHaveBeenCalledOnce();
    page.hide(); finish(snapshot()); await showing;
    expect(client.refreshProjectStatus).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(client.projectStatus).toHaveBeenCalledOnce();
  });
  it('does not poll while hidden and resumes snapshot reads on visibility', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const client = { projectStatus: vi.fn(async () => snapshot()), refreshProjectStatus: vi.fn(async () => snapshot()) } as unknown as OrqestriaClient;
    const root = document.createElement('div'); document.body.append(root);
    const page = new ProjectStatusPage(root, client);
    await page.show('p1');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(client.refreshProjectStatus).not.toHaveBeenCalled();
    visibility.mockReturnValue('visible'); document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(client.projectStatus).toHaveBeenCalledTimes(2);
    expect(client.refreshProjectStatus).not.toHaveBeenCalled();
    page.hide();
  });
});

describe('status connections and honest paused data', () => {
  it('labels paused targets without treating preserved samples as active monitoring', () => {
    expect(targetSummary({ ...target(), monitoring: false }, NOW)).toBe('paused');
  });
  it('keeps a missing metric dated to its own last reading when other source readings succeed', () => {
    const older = new Date(NOW - 60_000).toISOString();
    const s = source({ samples: [{ at: older, readings: [reading(77)] }, { at: new Date(NOW).toISOString(), readings: [{ key: 'disk.available', value: 4096, scope: 'filesystem', unit: 'bytes' }] }] });
    const el = renderStatusTarget(target([s]), actions, NOW);
    const cpu = el.querySelector<HTMLElement>('[data-metric="cpu.percent"]')!;
    expect(cpu.dataset.outdated).toBe('true');
    expect(cpu.textContent).toContain('77');
    expect(cpu.textContent).toContain('Last successful measurement');
  });
  it('only creates a setup task on an explicit click and never exposes the token in rendered output', async () => {
    const save = vi.fn(async () => undefined);
    const addTask = vi.fn(async () => ({ id: 'task-1' }));
    const el = renderStatusTarget(target(), { save, addTask, disconnect: vi.fn(async () => undefined) }, NOW);
    document.body.append(el);
    expect(addTask).not.toHaveBeenCalled();
    const endpoint = el.querySelector<HTMLInputElement>('input[name="endpoint"]')!;
    const token = el.querySelector<HTMLInputElement>('input[name="token"]')!;
    endpoint.value = 'https://example.com/metrics'; token.value = 'test-only-secret';
    el.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await Promise.resolve();
    expect(save).toHaveBeenCalledWith('target-1', { endpoint: 'https://example.com/metrics', token: 'test-only-secret' });
    expect(token.type).toBe('password'); expect(token.value).toBe('');
    expect(el.textContent).not.toContain('test-only-secret');
  });
  it('preserves unsaved application fields while polling a snapshot', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    const client = { projectStatus: vi.fn(async () => snapshot()), refreshProjectStatus: vi.fn() } as unknown as OrqestriaClient;
    const root = document.createElement('div'); document.body.append(root);
    const page = new ProjectStatusPage(root, client); await page.show('p1');
    const setup = root.querySelector<HTMLDetailsElement>('.ps-setup')!; setup.open = true;
    const endpoint = setup.querySelector<HTMLInputElement>('input[name="endpoint"]')!; endpoint.value = 'https://example.com/pending';
    await vi.advanceTimersByTimeAsync(15_000);
    expect(client.projectStatus).toHaveBeenCalledTimes(2);
    expect(root.querySelector('input[name="endpoint"]')).toBe(endpoint);
    expect(endpoint.value).toBe('https://example.com/pending');
    page.hide();
  });
});

describe('status polling and edits in flight', () => {
  it('does not overwrite a successful mutation with an older GET response or poll during a mutation', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    let finishRead!: (value: ProjectStatus) => void;
    let finishMutation!: (value: ProjectStatus) => void;
    const old = snapshot();
    const updated = { ...snapshot(), targets: [{ ...target(), monitoring: false }] };
    const get = vi.fn().mockResolvedValueOnce(old).mockImplementation(() => new Promise<ProjectStatus>((resolve) => { finishRead = resolve; }));
    const client = { projectStatus: get, setProjectStatusMonitoring: vi.fn(() => new Promise<ProjectStatus>((resolve) => { finishMutation = resolve; })) } as unknown as OrqestriaClient;
    const root = document.createElement('div'); document.body.append(root);
    const page = new ProjectStatusPage(root, client); await page.show('p1');
    await vi.advanceTimersByTimeAsync(15_000);
    root.querySelector<HTMLButtonElement>('[data-action="monitoring"]')!.click();
    finishRead(old); await vi.advanceTimersByTimeAsync(0);
    expect(root.querySelector<HTMLButtonElement>('[data-action="monitoring"]')!.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(get).toHaveBeenCalledTimes(2);
    finishMutation(updated); await vi.advanceTimersByTimeAsync(0);
    expect(root.querySelector('[data-action="monitoring"]')?.textContent).toContain('Start monitoring');
    page.hide();
  });
  it('retains the focused setup field and its caret across snapshot redraws', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    const client = { projectStatus: vi.fn(async () => snapshot()) } as unknown as OrqestriaClient;
    const root = document.createElement('div'); document.body.append(root);
    const page = new ProjectStatusPage(root, client); await page.show('p1');
    root.querySelector<HTMLDetailsElement>('.ps-setup')!.open = true;
    const token = root.querySelector<HTMLInputElement>('input[name="token"]')!;
    token.value = 'test-only-unsaved-value'; token.focus(); token.setSelectionRange(3, 8);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(document.activeElement).toBe(token);
    expect(token.selectionStart).toBe(3); expect(token.selectionEnd).toBe(8);
    page.hide();
  });
});

it('gives host and container charts distinct accessible names', () => {
  const s = source({ samples: [{ at: new Date(NOW).toISOString(), readings: [reading(20, 'host'), reading(50, 'container')] }] });
  const el = renderStatusTarget(target([s]), actions, NOW);
  expect(el.querySelector('[data-scope="host"] [role="group"]')?.getAttribute('aria-label')).toContain('Host');
  expect(el.querySelector('[data-scope="container"] [role="group"]')?.getAttribute('aria-label')).toContain('Container');
});

it('distinguishes total host RAM capacity from an enforced container memory limit', () => {
  const s = source({ samples: [{ at: new Date(NOW).toISOString(), readings: [
    { key: 'memory.limit', value: 8 * 1024 ** 3, scope: 'host', unit: 'bytes' },
    { key: 'memory.limit', value: 1024 ** 3, scope: 'container', unit: 'bytes' },
  ] }] });
  const el = renderStatusTarget(target([s]), actions, NOW);
  expect(el.querySelector('[data-scope="host"] h4')?.textContent).toBe('Total host memory');
  expect(el.querySelector('[data-scope="container"] h4')?.textContent).toBe('Memory limit');
  expect(el.querySelector('[data-scope="host"] [role="group"]')?.getAttribute('aria-label')).toContain('Total host memory');
});

describe('configured monitoring environments', () => {
  const configuredTarget = (id: string, environment: 'live' | 'test', configured = true): StatusTarget & { configured: boolean } => ({ ...target(), id, environment, configured, component: id });
  async function mount(targets: Array<StatusTarget & { configured: boolean }>, targetId: string | null = null) {
    const client = { projectStatus: vi.fn(async () => ({ ...snapshot(), targets })) } as unknown as OrqestriaClient;
    const root = document.createElement('div'); document.body.append(root);
    const page = new ProjectStatusPage(root, client); await page.show('p1', targetId);
    page.hide();
    return root;
  }
  it.each(['live', 'test'] as const)('renders a single configured %s environment directly without a selector or intro', async (environment) => {
    const root = await mount([configuredTarget('one', environment)]);
    expect(root.querySelector('.ps-targets')).toBeNull();
    expect(root.querySelector('.ps-target')).not.toBeNull();
    expect(root.textContent).not.toContain('Measurements from your deployed applications');
    expect(root.querySelector('.ps-window')?.textContent).toContain('Last 15 minutes');
    expect(root.querySelector('.ps-window')?.textContent).toContain('About one measurement per minute');
    expect(root.querySelector('.ps-window__separator')).not.toBeNull();
  });
  it('shows live/test choices only when both are configured and renders every component of the chosen environment', async () => {
    const targets = [configuredTarget('web', 'live'), configuredTarget('api', 'live'), configuredTarget('staging', 'test'), configuredTarget('unfinished', 'test', false)];
    const root = await mount(targets);
    expect(root.querySelectorAll('.ps-target-tab')).toHaveLength(2);
    expect([...root.querySelectorAll<HTMLElement>('.ps-target')].map((el) => el.dataset.targetId)).toEqual(['web', 'api']);
    const testRoot = await mount(targets, 'staging');
    expect([...testRoot.querySelectorAll<HTMLElement>('.ps-target')].map((el) => el.dataset.targetId)).toEqual(['staging']);
    expect(testRoot.textContent).not.toContain('unfinished');
  });
  it('ignores draft targets and does not offer an environment switch for an unfinished other environment', async () => {
    const root = await mount([configuredTarget('live-app', 'live'), configuredTarget('draft-test', 'test', false)]);
    expect(root.querySelector('.ps-targets')).toBeNull();
    expect(root.textContent).not.toContain('draft-test');
  });
  it.each([{ targets: [] }, { targets: [configuredTarget('draft', 'live', false)] }])('offers real connection setup when neither environment is configured', async ({ targets }) => {
    const root = await mount(targets);
    expect(root.querySelector('.ps-empty h2')?.textContent).toBe('Monitor your live system');
    expect(root.querySelector('.ps-empty a')?.textContent).toBe('Connect');
    expect(root.querySelector('.ps-empty a')?.getAttribute('href')).toBe('#/publish/setup/live');
    expect(root.querySelector('.ps-target')).toBeNull();
    expect(root.querySelector('.ps-toolbar')).toBeNull();
  });
  it('keeps all components visible when only one environment is configured', async () => {
    const root = await mount([configuredTarget('web', 'live'), configuredTarget('api', 'live')]);
    expect(root.querySelector('.ps-targets')).toBeNull();
    expect(root.querySelectorAll('.ps-target')).toHaveLength(2);
  });
});

it('preserves every open component connection and focuses the same field after polling', async () => {
  vi.useFakeTimers(); vi.setSystemTime(NOW);
  const targets = [{ ...target(), id: 'web', component: 'web' }, { ...target(), id: 'api', component: 'api' }];
  const client = { projectStatus: vi.fn(async () => ({ ...snapshot(), targets })) } as unknown as OrqestriaClient;
  const root = document.createElement('div'); document.body.append(root);
  const page = new ProjectStatusPage(root, client); await page.show('p1');
  const setups = [...root.querySelectorAll<HTMLDetailsElement>('.ps-setup')];
  expect(setups).toHaveLength(2);
  for (const [index, setup] of setups.entries()) {
    setup.open = true;
    setup.querySelector<HTMLInputElement>('input[name="endpoint"]')!.value = `https://example.org/${index}`;
  }
  const token = setups[1]!.querySelector<HTMLInputElement>('input[name="token"]')!;
  token.value = 'test-only-unsaved-value'; token.focus(); token.setSelectionRange(2, 5);
  await vi.advanceTimersByTimeAsync(15_000);
  expect([...root.querySelectorAll('.ps-setup')]).toEqual(setups);
  expect(setups[0]!.querySelector<HTMLInputElement>('input[name="endpoint"]')!.value).toBe('https://example.org/0');
  expect(document.activeElement).toBe(token);
  expect(token.selectionStart).toBe(2); expect(token.selectionEnd).toBe(5);
  page.hide();
});

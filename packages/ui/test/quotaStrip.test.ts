import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from './publishFixtures';
import { CliSignIns } from '../app/cliSignIn';
import { QuotaStrip, formatUntil, summarizeProviders } from '../app/quotaStrip';
import type { DashboardData, OrqestriaClient, ProviderStatus } from '../src/client/api';

const NOW = Date.parse('2026-10-17T12:00:00.000Z');
const inMinutes = (m: number) => new Date(NOW + m * 60_000).toISOString();

type Agent = DashboardData['agents'][number];
const agent = (name: string, provider: string, preferredModel: string | null, active = true): Agent => ({
  id: name.toLowerCase(), name, avatarUrl: null, provider, role: 'Developer', active, preferredModel, working: null,
});
const status = (provider: string, over: Partial<ProviderStatus> = {}): ProviderStatus => ({
  provider, held: null, degraded: null, softLimited: false, running: 0, waiting: 0, limit: 2, ...over,
});
const data = (over: Partial<DashboardData>): DashboardData => ({
  projects: [], approvals: [], recent: [], agents: [], quota: [], providers: [], ...over,
});

describe('summarizeProviders', () => {
  it('lists only CLIs with an active agent, with their distinct models and agent names', () => {
    const summaries = summarizeProviders(data({
      agents: [
        agent('Leo', 'claude-code', 'sonnet'),
        agent('Orion', 'claude-code', 'sonnet'),
        agent('Iris', 'claude-code', 'opus'),
        agent('Maya', 'codex', 'gpt-5.6-luna'),
        agent('Nova', 'antigravity', 'gemini-3.8-flash-low', false),
      ],
    }), NOW);
    expect(summaries.map((s) => s.provider)).toEqual(['claude-code', 'codex']);
    expect(summaries[0]).toMatchObject({ label: 'Claude Code', models: ['sonnet', 'opus'], defaultModel: false, agents: ['Leo', 'Orion', 'Iris'] });
  });

  it('notes a CLI whose agents run partly on its default model', () => {
    const [claude] = summarizeProviders(data({ agents: [agent('Leo', 'claude-code', 'sonnet'), agent('Aria', 'claude-code', null)] }), NOW);
    expect(claude).toMatchObject({ models: ['sonnet'], defaultModel: true, agents: ['Leo', 'Aria'] });
  });

  it('sums a CLI up by its tightest window that has not reset yet', () => {
    const [claude] = summarizeProviders(data({
      agents: [agent('Leo', 'claude-code', 'sonnet')],
      quota: [
        { provider: 'claude-code', window: 'seven_day', usedPercent: 41, resetsAt: inMinutes(3 * 24 * 60), source: 's', observedAt: inMinutes(-4) },
        { provider: 'claude-code', window: 'five_hour', usedPercent: 83, resetsAt: inMinutes(80), source: 's', observedAt: inMinutes(-4) },
        { provider: 'claude-code', window: 'opus_weekly', usedPercent: 99, resetsAt: inMinutes(-10), source: 's', observedAt: inMinutes(-600) },
      ],
    }), NOW);
    expect(claude!.peak).toMatchObject({ window: 'five_hour', usedPercent: 83 });
    expect(claude!.windows.find((w) => w.window === 'opus_weekly')!.expired).toBe(true);
  });

  it('takes the colour from the scheduler: held, then degraded, then near the limit', () => {
    const agents = ['claude-code', 'codex', 'antigravity'].map((p) => agent(p, p, null));
    const quota = [{ provider: 'antigravity', window: 'daily', usedPercent: 12, source: 's', observedAt: inMinutes(-1) }];
    const levels = (providers: ProviderStatus[]) => summarizeProviders(data({ agents, quota, providers }), NOW).map((s) => s.level);
    expect(levels([
      status('claude-code', { held: { until: inMinutes(30), reason: 'rate limited (reported by the CLI)' }, softLimited: true }),
      status('codex', { degraded: { until: inMinutes(15), failures: 3, lastError: 'invalid_output' } }),
      status('antigravity'),
    ])).toEqual(['held', 'degraded', 'ok']);
    expect(levels([status('claude-code', { softLimited: true }), status('codex'), status('antigravity')])).toEqual(['soft', 'unknown', 'ok']);
  });
});

describe('formatUntil', () => {
  it('counts down to a reset in the largest sensible units', () => {
    expect(formatUntil(inMinutes(12), NOW)).toBe('in 12 min');
    expect(formatUntil(inMinutes(80), NOW)).toBe('in 1 h 20 min');
    expect(formatUntil(inMinutes(3 * 24 * 60 + 90), NOW)).toBe('in 3 d 1 h');
    expect(formatUntil(inMinutes(-5), NOW)).toBe('reset');
  });
});

describe('QuotaStrip', () => {
  const sample = data({
    agents: [agent('Leo', 'claude-code', 'sonnet'), agent('Maya', 'codex', 'gpt-5.6-luna'), agent('Cleo', 'codex', 'gpt-5.6-luna')],
    quota: [
      { provider: 'codex', window: 'primary (300 min)', usedPercent: 83, resetsAt: inMinutes(80), source: 'codex exec --json rate_limits', observedAt: inMinutes(-4) },
      { provider: 'codex', window: 'secondary (10080 min)', usedPercent: 41, resetsAt: inMinutes(3 * 24 * 60), source: 'codex exec --json rate_limits', observedAt: inMinutes(-4) },
    ],
    providers: [status('claude-code'), status('codex', { softLimited: true, running: 1 })],
  });

  it('limits portraits to ten and expands the remaining agents', () => {
    const strip = new QuotaStrip({ now: () => NOW });
    strip.update(data({ agents: Array.from({ length: 13 }, (_, i) => ({ ...agent(`Agent ${i}`, 'claude-code', null), avatarUrl: `/portrait-${i}.png` })) }));
    strip.el.querySelector<HTMLButtonElement>('.quota-chip')!.click();
    const faces = () => strip.el.querySelectorAll('.quota-panel__agents > .avatar');
    expect(faces()).toHaveLength(10);
    const more = strip.el.querySelector<HTMLButtonElement>('.quota-panel__agents-more')!;
    expect(more.textContent).toBe('+3');
    expect(more.getAttribute('aria-expanded')).toBe('false');
    more.click();
    expect(faces()).toHaveLength(13);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    more.click();
    expect(faces()).toHaveLength(10);
    strip.close();
  });

  it('localizes the quota source and windows in Hungarian', () => {
    setLocale('hu');
    try {
      const strip = new QuotaStrip({ now: () => NOW });
      strip.update(data({ agents: [agent('Leo', 'claude-code', null)], quota: [
        { provider: 'claude-code', window: 'seven_day', usedPercent: 97, source: 'claude stream-json rate_limit_event', observedAt: inMinutes(-120) },
        { provider: 'claude-code', window: 'five_hour', usedPercent: 0, source: 'claude stream-json rate_limit_event', observedAt: inMinutes(-120) },
      ] }));
      strip.el.querySelector<HTMLButtonElement>('.quota-chip')!.click();
      expect(strip.el.textContent).toContain('Heti limit');
      expect(strip.el.textContent).toContain('5 órás limit');
      expect(strip.el.textContent).toContain('Claude Code kvótajelentése');
      expect(strip.el.textContent).not.toContain('rate_limit_event');
      strip.close();
    } finally { setLocale('en'); }
  });

  it('shows one chip per CLI with the tightest percentage, or a question mark when nothing was reported', () => {
    const strip = new QuotaStrip({ now: () => NOW });
    strip.update(sample);
    const chips = [...strip.el.querySelectorAll<HTMLButtonElement>('.quota-chip')];
    expect(chips.map((c) => c.textContent)).toEqual(['Claude?', 'Codex83%']);
    expect(chips[0]!.dataset.level).toBe('unknown');
    expect(chips[1]!.dataset.level).toBe('soft');
    expect(chips[1]!.getAttribute('aria-label')).toBe('Codex CLI: 83% of the 5-hour limit window used, near its limit');
  });

  it('opens the details of a CLI on click and closes them with Escape', () => {
    const strip = new QuotaStrip({ now: () => NOW });
    document.body.appendChild(strip.el);
    strip.update(sample);
    const codex = strip.el.querySelectorAll<HTMLButtonElement>('.quota-chip')[1]!;
    codex.click();
    const panel = strip.el.querySelector<HTMLElement>('.quota-panel')!;
    expect(panel.hidden).toBe(false);
    expect(codex.getAttribute('aria-expanded')).toBe('true');
    const text = panel.textContent ?? '';
    expect(text).toContain('gpt-5.6-luna');
    expect([...panel.querySelectorAll('.quota-panel__agents .avatar')].map(a => a.getAttribute('title'))).toEqual(['Maya', 'Cleo']);
    expect(text).toContain('1 of 2 running');
    expect(text).toContain('83%');
    expect(text).toContain('in 1 h 20 min');
    expect(text).toContain('Weekly limit');
    panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(panel.hidden).toBe(true);
    strip.el.remove();
  });

  it('closes the details with Escape even when the focus is outside the strip', () => {
    const strip = new QuotaStrip({ now: () => NOW });
    strip.update(sample);
    strip.el.querySelectorAll<HTMLButtonElement>('.quota-chip')[1]!.click();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(strip.el.querySelector<HTMLElement>('.quota-panel')!.hidden).toBe(true);
  });

  it('keeps the open details open, with fresh figures, when new data arrives', () => {
    const strip = new QuotaStrip({ now: () => NOW });
    strip.update(sample);
    strip.el.querySelectorAll<HTMLButtonElement>('.quota-chip')[1]!.click();
    strip.update({ ...sample, quota: sample.quota.map((q) => ({ ...q, usedPercent: 90 })) });
    const panel = strip.el.querySelector<HTMLElement>('.quota-panel')!;
    expect(panel.hidden).toBe(false);
    expect(panel.textContent).toContain('90%');
  });

  it('leaves out a CLI the person has no subscription for, here only', () => {
    const input = data({
      agents: [agent('Leo', 'claude-code', 'sonnet'), agent('Maya', 'codex', null)],
      providers: [status('claude-code'), status('codex', { subscribed: false })],
    });
    const strip = new QuotaStrip({ now: () => NOW });
    strip.update(input);
    expect([...strip.el.querySelectorAll<HTMLElement>('.quota-chip')].map((c) => c.dataset.provider)).toEqual(['claude-code']);
    expect(summarizeProviders(input, NOW, { all: true }).map((s) => s.provider)).toEqual(['claude-code', 'codex', 'antigravity']);
  });

  it('hides itself when no CLI has an active agent', () => {
    const strip = new QuotaStrip({ now: () => NOW });
    strip.update(data({}));
    expect(strip.el.hidden).toBe(true);
  });

  it('offers a discreet refresh link in the panel footer when onRefresh is given', async () => {
    let resolveRefresh!: () => void;
    const refreshed: string[] = [];
    const strip = new QuotaStrip({
      now: () => NOW,
      onRefresh: (provider) => {
        refreshed.push(provider);
        return new Promise<void>((r) => { resolveRefresh = r; });
      },
    });
    strip.update(sample);
    strip.el.querySelectorAll<HTMLButtonElement>('.quota-chip')[1]!.click();
    const panel = strip.el.querySelector<HTMLElement>('.quota-panel')!;
    const btn = panel.querySelector<HTMLButtonElement>('.quota-panel__refresh')!;
    expect(btn.textContent).toBe('refresh');
    btn.click();
    expect(refreshed).toEqual(['codex']);
    const busyBtn = panel.querySelector<HTMLButtonElement>('.quota-panel__refresh')!;
    expect(busyBtn.disabled).toBe(true);
    expect(busyBtn.textContent).toBe('refreshing…');
    resolveRefresh();
    await new Promise((r) => setTimeout(r, 0));
    expect(panel.querySelector<HTMLButtonElement>('.quota-panel__refresh')!.disabled).toBe(false);
  });

  it('pauses a CLI that can run by hand, shows it held, and resumes it with play', async () => {
    const calls: Array<[string, boolean]> = [];
    const strip = new QuotaStrip({ now: () => NOW, onPause: async (provider, paused) => { calls.push([provider, paused]); } });
    strip.update(sample);
    strip.el.querySelectorAll<HTMLButtonElement>('.quota-chip')[1]!.click();
    const pause = strip.el.querySelector<HTMLButtonElement>('.quota-panel__pause')!;
    expect(pause.getAttribute('aria-label')).toBe('Pause Codex CLI');
    pause.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([['codex', true]]);

    strip.update({ ...sample, providers: [status('claude-code'), status('codex', { paused: true, softLimited: true })] });
    const chip = strip.el.querySelectorAll<HTMLButtonElement>('.quota-chip')[1]!;
    expect(chip.dataset.level).toBe('held');
    expect(chip.getAttribute('aria-label')).toContain('paused by hand');
    expect(strip.el.querySelector('.quota-panel__level')!.textContent).toBe('paused by hand');
    const play = strip.el.querySelector<HTMLButtonElement>('.quota-panel__pause')!;
    expect(play.getAttribute('aria-label')).toBe('Resume Codex CLI');
    play.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([['codex', true], ['codex', false]]);
    strip.close();
  });

  it('offers no pause for a CLI that cannot run', () => {
    const strip = new QuotaStrip({ now: () => NOW, onPause: () => undefined });
    strip.update({ ...sample, providers: [status('claude-code', { cli: 'not_signed_in' }), status('codex')] });
    strip.el.querySelector<HTMLButtonElement>('.quota-chip')!.click();
    expect(strip.el.querySelector('.quota-panel__pause')).toBeNull();
    strip.close();
  });
});

describe('a CLI that is not signed in', () => {
  const button = (root: ParentNode, text: string) => [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;

  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it('is off, before what the scheduler does with it', () => {
    const agents = ['claude-code', 'codex', 'antigravity'].map((p) => agent(p, p, null));
    const levels = summarizeProviders(data({ agents, providers: [
      status('claude-code', { cli: 'not_signed_in', held: { until: inMinutes(30), reason: 'rate limited (reported by the CLI)' } }),
      status('codex', { cli: 'not_installed' }),
      status('antigravity', { cli: 'ok' }),
    ] }), NOW).map((s) => s.level);
    expect(levels).toEqual(['off', 'off', 'unknown']);
  });

  it('says so on its chip and signs in from its panel, then reads the figures again', async () => {
    let signedIn = false;
    const fake = {
      setupSignIn: vi.fn(async () => ({ opened: true, command: 'claude auth login', host: 'claude.ai' })),
      setupProbe: vi.fn(async () => ({ id: 'claude-code', signedIn })),
    };
    const onSignedIn = vi.fn();
    const strip = new QuotaStrip({ now: () => NOW, signIns: new CliSignIns(fake as unknown as OrqestriaClient), onSignedIn });
    document.body.appendChild(strip.el);
    strip.update(data({ agents: [agent('Leo', 'claude-code', 'sonnet')], providers: [status('claude-code', { cli: 'not_signed_in' })] }));
    const chip = strip.el.querySelector<HTMLButtonElement>('.quota-chip')!;
    expect(chip.dataset.level).toBe('off');
    expect(chip.getAttribute('aria-label')).toBe('Claude Code: not signed in');
    chip.click();
    const panel = strip.el.querySelector<HTMLElement>('.quota-panel')!;
    expect(panel.querySelector('.quota-panel__level')?.textContent).toBe('not signed in');
    expect(panel.textContent).toContain('The agents on this CLI wait until you sign in.');

    vi.useFakeTimers();
    button(panel, 'Sign In…')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.setupSignIn).toHaveBeenCalledWith('claude-code');
    expect(panel.querySelector('.cli-signin__text')?.textContent).toContain('Terminal is running claude auth login');
    signedIn = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(panel.querySelector('.cli-signin__done')?.textContent).toBe('Signed in');
    expect(onSignedIn).toHaveBeenCalledTimes(1);
  });

  it('offers to install a CLI that is not installed, not to sign it in', () => {
    const client = { setupInstallJob: async () => null } as unknown as OrqestriaClient;
    const strip = new QuotaStrip({ now: () => NOW, signIns: new CliSignIns(client) });
    document.body.appendChild(strip.el);
    strip.update(data({ agents: [agent('Maya', 'codex', null)], providers: [status('codex', { cli: 'not_installed' })] }));
    strip.el.querySelector<HTMLButtonElement>('.quota-chip')!.click();
    const panel = strip.el.querySelector<HTMLElement>('.quota-panel')!;
    expect(panel.querySelector('.quota-panel__level')?.textContent).toBe('not installed');
    expect(panel.textContent).toContain('Orqestria installs the official tool for you here.');
    expect(panel.querySelector('[data-cli-install="codex"] button')?.textContent).toBe('Install');
    expect(panel.querySelector('[data-cli-signin]')).toBeNull();
  });

  it('installs the CLI from its button and reads the state again once the installer finished', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    let installed = false;
    const client = {
      setupInstallJob: async () => (installed ? { state: 'succeeded' } : null),
      setupInstall: async (id: string) => { calls.push(`install:${id}`); installed = true; return { state: 'running' }; },
      setupProbe: async (id: string) => { calls.push(`probe:${id}`); return null; },
    } as unknown as OrqestriaClient;
    let refreshed = 0;
    const strip = new QuotaStrip({ now: () => NOW, signIns: new CliSignIns(client), onSignedIn: () => { refreshed++; } });
    document.body.appendChild(strip.el);
    strip.update(data({ agents: [agent('Maya', 'codex', null)], providers: [status('codex', { cli: 'not_installed' })] }));
    strip.el.querySelector<HTMLButtonElement>('.quota-chip')!.click();
    await vi.advanceTimersByTimeAsync(0);
    strip.el.querySelector<HTMLButtonElement>('[data-cli-install="codex"] button')!.click();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toEqual(['install:codex', 'probe:codex']);
    expect(refreshed).toBe(1);
    vi.useRealTimers();
  });
});

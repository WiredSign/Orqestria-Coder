import { describe, expect, it, vi } from 'vitest';
import { CliSignIns } from '../app/cliSignIn';
import { providerStates, timeAgo } from '../app/dashboard';
import { renderSystemPage } from '../app/system';
import type { OrqestriaClient, ProviderStatus, SystemInfo, SystemLoad } from '../src/client/api';
import { EventMapper } from '../src/client/mapping';

const status = (over: Partial<ProviderStatus>): ProviderStatus => ({ provider: 'claude-code', held: null, degraded: null, softLimited: false, running: 0, waiting: 0, limit: 3, ...over });

describe('Scheduling on the System page', () => {
  it('shows held, degraded, near-limit and available CLIs with the reason', () => {
    const el = providerStates([
      status({ provider: 'claude-code', held: { until: '2026-10-16T20:00:00.000Z', reason: 'five_hour window at 97% (hold at 95%)' } }),
      status({ provider: 'codex', degraded: { until: '2026-10-16T13:00:00.000Z', failures: 3, lastError: 'invalid_output' } }),
      status({ provider: 'antigravity', softLimited: true, running: 2, waiting: 1 }),
    ]);
    const rows = [...el.querySelectorAll('li')].map((li) => li.textContent ?? '');
    expect(rows[0]).toContain('Held until');
    expect(rows[0]).toContain('97%');
    expect(rows[1]).toContain('Degraded until');
    expect(rows[1]).toContain('3 times in a row');
    expect(rows[2]).toContain('Near its limit');
  });

  it('says which CLI saves its strong model, and why', () => {
    const el = providerStates([
      status({ provider: 'claude-code', frugal: { reason: 'small_plan', plan: 'pro' } }),
      status({ provider: 'codex', frugal: { reason: 'fast_burn', plan: 'pro' } }),
      status({ provider: 'antigravity', frugal: null }),
    ]);
    const rows = [...el.querySelectorAll('li')].map((li) => li.textContent ?? '');
    expect(rows[0]).toContain('Frugal mode (Pro plan)');
    expect(rows[1]).toContain('Frugal mode (quota running out fast)');
    expect(rows[2]).not.toContain('Frugal');
  });

  it('says which CLI is not signed in or not installed, and signs one in from its row', async () => {
    const setupSignIn = vi.fn(async () => ({ opened: false, command: 'codex login', host: 'chatgpt.com' }));
    const signIns = new CliSignIns({ setupSignIn, setupProbe: vi.fn(async () => ({ signedIn: false })), setupInstallJob: vi.fn(async () => null) } as unknown as OrqestriaClient);
    const el = providerStates([
      status({ provider: 'claude-code', cli: 'ok' }),
      status({ provider: 'codex', cli: 'not_signed_in' }),
      status({ provider: 'antigravity', cli: 'not_installed' }),
    ], { signIns, onSignedIn: () => undefined });
    document.body.appendChild(el);
    const row = (provider: string) => el.querySelector(`li[data-provider="${provider}"]`) as HTMLElement | null;
    expect(el.querySelectorAll('li')[0]!.textContent).toContain('Available');
    expect(row('codex')!.querySelector('.kb-pill')!.textContent).toBe('Not signed in');
    expect(row('antigravity')!.querySelector('.kb-pill')!.textContent).toBe('Not installed');
    // A CLI that is not installed offers its install, not a sign-in.
    expect(row('antigravity')!.querySelector('[data-cli-install="antigravity"] button')?.textContent).toBe('Install');
    expect(row('antigravity')!.querySelector('[data-cli-signin]')).toBeNull();
    row('codex')!.querySelector<HTMLButtonElement>('.cli-signin__button')!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(setupSignIn).toHaveBeenCalledWith('codex');
    expect(row('codex')!.querySelector('.cli-signin__text')?.textContent).toBe('Run codex login in a terminal. Your browser will show the sign-in page at chatgpt.com. Sign in with the account that has your plan, then come back. This updates by itself.');
    signIns.cancel('codex');
    el.remove();
  });

  it('renders relative times as machine-readable time elements', () => {
    const el = timeAgo('2026-10-16T10:00:00.000Z');
    expect(el.tagName).toBe('TIME');
    expect(el.getAttribute('datetime')).toBe('2026-10-16T10:00:00.000Z');
    expect(el.hasAttribute('data-time')).toBe(true);
  });
});

describe('System page', () => {
  const info: SystemInfo = {
    version: '0.5.0', versionLabel: '0.5.0', commit: null, node: 'v24.11.1', platform: 'darwin-arm64', uptimeSeconds: 7200, home: '/Users/me/.orqestria', dbBytes: 2_000_000,
    integrity: { checkedAt: new Date().toISOString(), result: 'ok' },
    backups: [{ file: 'orqestria-20261016T100000Z.db', bytes: 1_500_000, createdAt: new Date().toISOString() }],
    backend: 'cli', providers: [status({})],
    settings: { 'quota.holdPercent': 95, 'quota.softPercent': 80, 'providers.maxConcurrent': 3, 'backups.intervalHours': 24, 'backups.keep': 7, 'load.cpuPercent': 85, 'load.ramPercent': 90, 'load.maxAgentsWhenBusy': 1 },
  };
  const load: SystemLoad = {
    current: { cpuPercent: 40, ramPercent: 50, ramUsedBytes: 8 * 1024 ** 3, ramTotalBytes: 16 * 1024 ** 3, at: new Date().toISOString() },
    average: { cpuPercent: 40, ramPercent: 50 }, busy: [], thresholds: { cpuPercent: 85, ramPercent: 90, maxAgentsWhenBusy: 1 },
    cores: 8, intervalSeconds: 2, windowSeconds: 20, history: [], agents: { running: 0, waiting: 0, maxWhenBusy: 1, limited: false },
  };
  // The model levels have their own tests (system.test.ts); here the runtime has none, so the card stays out.
  const noLevels = async () => { throw new Error('not found'); };
  const noUpdates = async () => { throw new Error('not found'); };

  it('shows integrity and backups, and sends only changed settings', async () => {
    const update = vi.fn(async () => info.settings);
    const client = { system: async () => info, systemLoad: async () => load, updateSettings: update, backupNow: vi.fn(), checkIntegrity: vi.fn(), modelLevels: noLevels, updates: noUpdates } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderSystemPage(root, client);
    expect(root.querySelector('.load-card')?.textContent).toContain('8 of 16 GB');
    expect(root.textContent).toContain('Orqestria 0.5.0');
    expect(root.textContent).toContain('OK');
    expect(root.textContent).toContain('orqestria-20261016T100000Z.db');
    const inputs = [...root.querySelectorAll('input[type="number"]')] as HTMLInputElement[];
    expect(inputs.map((i) => i.value)).toEqual(['95', '80', '3', '24', '7']);
    inputs[2]!.value = '2';
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(update).toHaveBeenCalledWith({ 'providers.maxConcurrent': 2 });
  });

  it('switches the screenshots of UI changes off and on, on by default', async () => {
    const update = vi.fn(async () => info.settings);
    const client = { system: async () => info, systemLoad: async () => load, updateSettings: update, modelLevels: noLevels, updates: noUpdates } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderSystemPage(root, client);
    const card = root.querySelector('.sys-shots')!;
    expect(card.querySelector('h2')!.textContent).toBe('Screenshots of UI changes');
    const toggle = card.querySelector('input[role="switch"]') as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(card.querySelector('.kb-pill')!.textContent).toBe('Enabled');
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 0));
    expect(update).toHaveBeenCalledWith({ 'previews.enabled': false });
    expect(card.querySelector('.kb-pill')!.textContent).toBe('Off');

    await renderSystemPage(root, { ...client, system: async () => ({ ...info, settings: { ...info.settings, 'previews.enabled': false } }) } as unknown as OrqestriaClient);
    expect((root.querySelector('.sys-shots input[role="switch"]') as HTMLInputElement).checked).toBe(false);
  });
});

describe('Agent names in the detail panel', () => {
  it('resolves any agent from the snapshot, not only those on a card', () => {
    const mapper = new EventMapper([], [{ id: 'a1', name: 'Leo', avatarUrl: null, provider: 'claude-code' }]);
    expect(mapper.agentName('a1')).toBe('Leo');
    expect(mapper.agentName('zz')).toBeNull();
  });
});

import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { environmentView, pollEnvironment } from '../app/environmentCard';
import { renderSystemPage } from '../app/system';
import { ApiError, type EnvironmentJob, type EnvironmentStatus, type OrqestriaClient, type SystemInfo } from '../src/client/api';

const status = (over: Partial<EnvironmentStatus> = {}): EnvironmentStatus => ({ provider: 'nix', phase: 'missing', reason: null, version: null, approval: true, ...over });
const job = (over: Partial<EnvironmentJob> = {}): EnvironmentJob => ({ action: 'install', state: 'running', lines: [], error: null, startedAt: 'now', finishedAt: null, ...over });

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('environmentView', () => {
  it('says what each state means and offers only the action it needs', () => {
    expect(environmentView(status({ phase: 'ready', version: '2.35.4' }), null)).toEqual({ detail: m.setup_environment_ready(), note: null, action: null, tone: 'green', pill: m.setup_environment_pill_ready(), busy: false });
    expect(environmentView(status(), null)).toMatchObject({ detail: m.setup_environment_missing(), action: 'install', tone: 'gray', pill: m.setup_environment_pill_missing() });
    expect(environmentView(status({ phase: 'needs_repair', reason: 'volume_unmounted' }), null)).toMatchObject({ detail: m.setup_environment_volume_unmounted(), action: 'repair', tone: 'yellow', pill: m.setup_environment_pill_repair() });
    expect(environmentView(status({ phase: 'needs_repair', reason: 'daemon_unreachable' }), null)).toMatchObject({ detail: m.setup_environment_daemon_unreachable(), action: 'repair' });
    for (const [reason, text] of [['locked_volume', m.setup_environment_locked_volume()], ['previous_install', m.setup_environment_previous_install()], ['incomplete', m.setup_environment_incomplete()]] as const) {
      expect(environmentView(status({ phase: 'leftover', reason }), null)).toMatchObject({ detail: text, action: null, tone: 'yellow', pill: m.setup_environment_pill_attention() });
    }
    expect(environmentView(status({ phase: 'unsupported', reason: 'too_old', version: '2.10' }), null)).toMatchObject({ detail: m.setup_environment_too_old({ version: '2.10' }), action: null });
  });

  it('promises an approval prompt only where the install asks for one', () => {
    const quiet = environmentView(status({ provider: 'nix-linux', approval: false }), null);
    expect(quiet).toMatchObject({ detail: m.setup_environment_missing_no_approval(), action: 'install', tone: 'gray' });
    expect(quiet.detail).not.toBe(m.setup_environment_missing());
    // An unfinished install a repair continues reads the same on every machine.
    expect(environmentView(status({ provider: 'nix-linux', approval: false, phase: 'needs_repair', reason: 'incomplete' }), null)).toMatchObject({ detail: m.setup_environment_incomplete(), action: 'repair' });
  });

  it('shows an install or repair that still runs after a restart as busy', () => {
    expect(environmentView(status({ phase: 'busy' }), null)).toMatchObject({ detail: m.setup_environment_busy(), action: null, busy: true, pill: m.setup_environment_pill_working() });
  });

  it('shows the running job instead of a button', () => {
    expect(environmentView(status(), job())).toMatchObject({ detail: m.setup_environment_installing(), action: null, busy: true, pill: m.setup_environment_pill_working() });
    expect(environmentView(status({ phase: 'needs_repair', reason: 'daemon_unreachable' }), job({ action: 'repair' }))).toMatchObject({ detail: m.setup_environment_repairing(), action: null, busy: true });
  });

  it('adds what came of the last job', () => {
    expect(environmentView(status(), job({ state: 'declined' }))).toMatchObject({ note: m.setup_environment_declined(), action: 'install', busy: false });
    expect(environmentView(status(), job({ state: 'failed', error: 'The download failed.' }))).toMatchObject({ note: 'The download failed.', tone: 'red', pill: m.setup_environment_pill_failed(), action: 'install' });
    expect(environmentView(status({ phase: 'ready' }), job({ state: 'done' }))).toMatchObject({ note: null, tone: 'green' });
  });
});

describe('pollEnvironment', () => {
  it('asks until the job is over, then stops', async () => {
    vi.useFakeTimers();
    const answers = [job(), job({ state: 'done' })];
    const client = { setupEnvironment: vi.fn(async () => ({ status: status(), job: answers.shift() ?? null })) } as unknown as OrqestriaClient;
    const seen: Array<EnvironmentJob | null> = [];
    pollEnvironment(client, (state) => seen.push(state.job), 2000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(seen.map((j) => j?.state)).toEqual(['running', 'done']);
  });

  it('keeps asking after a failed request, and stops once the job is over', async () => {
    vi.useFakeTimers();
    const answers: Array<() => Promise<{ status: EnvironmentStatus; job: EnvironmentJob | null }>> = [
      async () => { throw new Error('runtime restarting'); },
      async () => ({ status: status(), job: job() }),
      async () => ({ status: status({ phase: 'ready' }), job: job({ state: 'done' }) }),
    ];
    const client = { setupEnvironment: vi.fn(() => (answers.shift() ?? (async () => ({ status: status(), job: null })))()) } as unknown as OrqestriaClient;
    const seen: string[] = [];
    pollEnvironment(client, (state) => seen.push(state.job?.state ?? 'none'), 2000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen).toEqual(['running', 'done']);
    expect(client.setupEnvironment).toHaveBeenCalledTimes(3);
  });

  it('follows a busy environment until it is not busy', async () => {
    vi.useFakeTimers();
    const answers = [{ status: status({ phase: 'busy' }), job: null }, { status: status({ phase: 'ready' }), job: null }];
    const client = { setupEnvironment: vi.fn(async () => answers.shift() ?? { status: status(), job: null }) } as unknown as OrqestriaClient;
    pollEnvironment(client, () => undefined, 2000);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(client.setupEnvironment).toHaveBeenCalledTimes(2);
  });

  it('stops when the card is gone', async () => {
    vi.useFakeTimers();
    let shown = true;
    const client = { setupEnvironment: vi.fn(async () => ({ status: status(), job: job() })) } as unknown as OrqestriaClient;
    pollEnvironment(client, () => undefined, 2000, () => shown);
    await vi.advanceTimersByTimeAsync(2100);
    shown = false;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(client.setupEnvironment).toHaveBeenCalledTimes(1);
  });

  it('stops when the runtime remembers no job (it restarted)', async () => {
    vi.useFakeTimers();
    const client = { setupEnvironment: vi.fn(async () => ({ status: status(), job: null })) } as unknown as OrqestriaClient;
    pollEnvironment(client, () => undefined, 2000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.setupEnvironment).toHaveBeenCalledTimes(1);
  });
});

describe('the System page card', () => {
  const info: SystemInfo = {
    version: '0.5.0', versionLabel: '0.5.0', commit: null, node: 'v24.11.1', platform: 'darwin-arm64', uptimeSeconds: 7200, home: '/Users/me/.orqestria', dbBytes: 2_000_000,
    integrity: { checkedAt: new Date().toISOString(), result: 'ok' }, backups: [], backend: 'cli', providers: [],
    settings: { 'quota.holdPercent': 95, 'quota.softPercent': 80, 'providers.maxConcurrent': 3, 'backups.intervalHours': 24, 'backups.keep': 7, 'load.cpuPercent': 85, 'load.ramPercent': 90, 'load.maxAgentsWhenBusy': 1 },
  };
  const render = async (environment: EnvironmentStatus | null, extra: Partial<OrqestriaClient> = {}) => {
    const root = document.createElement('div');
    await renderSystemPage(root, {
      system: async () => info, systemLoad: async () => { throw new Error('none'); }, modelLevels: async () => { throw new Error('none'); }, updates: async () => { throw new Error('none'); },
      ...(environment ? { setupEnvironment: async () => ({ status: environment, job: null }) } : {}),
      ...extra,
    } as unknown as OrqestriaClient);
    return root.querySelector<HTMLElement>('.sys-environment');
  };

  it('says it is ready on a Mac that has it', async () => {
    const card = await render(status({ phase: 'ready', version: '2.35.4' }));
    expect(card?.querySelector('.kb-pill--green')?.textContent).toBe(m.setup_environment_pill_ready());
    expect(card?.textContent).toContain(m.setup_environment_ready());
    expect(card?.querySelector('button')).toBeNull();
  });

  it('offers a repair when it needs one', async () => {
    const setupEnvironmentRepair = vi.fn(async () => job({ action: 'repair' }));
    const card = await render(status({ phase: 'needs_repair', reason: 'daemon_unreachable' }), { setupEnvironmentRepair } as Partial<OrqestriaClient>);
    const button = [...card!.querySelectorAll('button')].find((b) => b.textContent?.trim() === m.setup_environment_repair());
    expect(button).toBeDefined();
    button!.click();
    await Promise.resolve();
    expect(setupEnvironmentRepair).toHaveBeenCalledTimes(1);
  });

  it('says why a click did not start anything', async () => {
    const setupEnvironmentInstall = vi.fn(async () => { throw new ApiError(409, 'conflict', 'The development environment does not need this now.', undefined); });
    const card = await render(status(), { setupEnvironmentInstall } as Partial<OrqestriaClient>);
    [...card!.querySelectorAll('button')].find((b) => b.textContent?.trim() === m.setup_environment_install())!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(card!.querySelector('.cai-error')?.textContent).toBe('The development environment does not need this now.');
    expect([...card!.querySelectorAll('button')].some((b) => b.textContent?.trim() === m.setup_environment_install())).toBe(true);
  });

  it('is absent where there is no provider or no answer', async () => {
    expect(await render(status({ provider: null, phase: 'unsupported', reason: 'platform' }))).toBeNull();
    expect(await render(null)).toBeNull();
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { m } from '@orqestria/i18n';
import { renderSystemPage } from '../app/system';
import { ApiError, OrqestriaClient, type ModelLevels, type ProviderModels, type SystemInfo } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));

const info: SystemInfo = {
  version: '0.5.558', versionLabel: '0.5.558 (6f87d25)', commit: '6f87d25', node: 'v24.11.1', platform: 'darwin-arm64', uptimeSeconds: 7200, home: '/Users/me/.orqestria', dbBytes: 2_000_000,
  integrity: { checkedAt: new Date().toISOString(), result: 'ok' },
  backups: [],
  backend: 'cli', providers: [],
  settings: { 'quota.holdPercent': 95, 'quota.softPercent': 80, 'providers.maxConcurrent': 3, 'backups.intervalHours': 24, 'backups.keep': 7, 'load.cpuPercent': 85, 'load.ramPercent': 90, 'load.maxAgentsWhenBusy': 1 },
};

const levels: ModelLevels = {
  'claude-code': { light: 'haiku', balanced: 'sonnet', strong: 'opus' },
  codex: { light: 'gpt-5.6-luna', balanced: 'gpt-5.6-terra', strong: 'gpt-6-sol' },
  antigravity: { light: 'gemini-3.8-flash-low', balanced: 'gemini-3.8-flash-high', strong: 'gemini-4-argon-high' },
};

const models = (provider: ProviderModels['provider'], list: string[]): ProviderModels => ({ provider, models: list, source: 'live', command: 'test', checkedAt: '' });

function client(over: Record<string, unknown> = {}): OrqestriaClient {
  return {
    system: async () => info,
    updates: async () => ({ current: '0.5.558', currentLabel: '0.5.558 (6f87d25)', enabled: true, checkedAt: null, failed: false, latest: null, available: false }),
    systemLoad: async () => { throw new Error('older runtime'); },
    modelLevels: async () => structuredClone(levels),
    saveModelLevels: vi.fn(async () => structuredClone(levels)),
    providerModels: async (provider: ProviderModels['provider']) => models(provider, provider === 'claude-code' ? ['haiku', 'sonnet', 'opus', 'fable'] : []),
    ...over,
  } as unknown as OrqestriaClient;
}

const card = (root: HTMLElement) => root.querySelector('.sys-levels') as HTMLElement;
const cell = (root: HTMLElement, label: string) => card(root).querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement;
const pick = (select: HTMLSelectElement, value: string) => {
  select.value = value;
  select.dispatchEvent(new Event('change'));
};
const save = async (root: HTMLElement) => {
  card(root).querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  await tick();
};

describe('Model levels on the System page', () => {
  it('shows and saves the model levels', async () => {
    const saveModelLevels = vi.fn(async () => ({ ...levels, 'claude-code': { ...levels['claude-code'], strong: 'sonnet' } }));
    const root = document.createElement('div');
    await renderSystemPage(root, client({ saveModelLevels }));
    await tick();

    expect(card(root).querySelector('h2')!.textContent).toBe('Model levels');
    expect(card(root).textContent).toContain(m.system_levels_lead());
    expect([...card(root).querySelectorAll('thead th')].map((th) => th.textContent)).toEqual(['CLI', 'Light', 'Balanced', 'Strong']);
    const rows = [...card(root).querySelectorAll('tbody tr')];
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.querySelector('th')!.textContent)).toEqual(['Claude Code', 'Codex CLI', 'Antigravity']);
    expect(rows.map((row) => [...row.querySelectorAll('select')].map((s) => s.value))).toEqual([
      ['haiku', 'sonnet', 'opus'],
      ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-6-sol'],
      ['gemini-3.8-flash-low', 'gemini-3.8-flash-high', 'gemini-4-argon-high'],
    ]);
    // Claude Code's own list arrived; the others keep the built-in one.
    expect([...cell(root, 'Claude Code: Strong').options].map((o) => o.value)).toEqual(['fable', 'opus', 'sonnet', 'haiku', '__custom']);

    pick(cell(root, 'Claude Code: Strong'), 'sonnet');
    await save(root);
    expect(saveModelLevels).toHaveBeenCalledWith({ 'claude-code': { strong: 'sonnet' } });
    expect(card(root).textContent).toContain('Saved.');

    // What was saved is the new starting point: saving again changes nothing.
    await save(root);
    expect(saveModelLevels).toHaveBeenCalledTimes(1);
    expect(card(root).textContent).toContain('Nothing changed.');
  });

  it('says of a stored model the CLI no longer lists that it is not offered, a family by its name', async () => {
    const root = document.createElement('div');
    await renderSystemPage(root, client({
      modelLevels: async () => ({ ...levels, codex: { light: 'terra', balanced: 'gpt-5.6-terra', strong: 'astra' } }),
      providerModels: async (provider: ProviderModels['provider']) => provider === 'codex'
        ? { ...models(provider, ['gpt-6-astra']), families: ['astra'] } : models(provider, []),
    }));
    await tick();

    expect(cell(root, 'Codex CLI: Light').value).toBe('terra');
    expect(cell(root, 'Codex CLI: Light').selectedOptions[0]!.textContent).toBe(m.system_levels_gone_option({ model: 'GPT Terra' }));
    expect(cell(root, 'Codex CLI: Balanced').selectedOptions[0]!.textContent).toBe(m.system_levels_gone_option({ model: 'gpt-5.6-terra' }));
    expect(cell(root, 'Codex CLI: Strong').selectedOptions[0]!.textContent).toBe(m.team_model_latest({ name: 'GPT Astra' }));
  });

  it('offers families, which run the newest version, before exact models', async () => {
    const root = document.createElement('div');
    await renderSystemPage(root, client({ modelLevels: async () => ({ ...levels, codex: { light: 'luna', balanced: 'terra', strong: 'sol' } }) }));
    await tick();

    const light = cell(root, 'Codex CLI: Light');
    expect(light.value).toBe('luna');
    expect(light.selectedOptions[0]!.textContent).toBe(m.team_model_latest({ name: 'GPT Luna' }));
    const values = [...light.options].map((o) => o.value);
    expect(values.slice(0, 4)).toEqual(['astra', 'sol', 'luna', 'terra']);
    expect(values).toContain('gpt-5.6-luna');
    expect(values.filter((v) => v === 'luna')).toHaveLength(1);

    const strong = cell(root, 'Antigravity: Strong');
    await renderSystemPage(root, client({ modelLevels: async () => ({ ...levels, antigravity: { light: 'flash-low', balanced: 'flash-high', strong: 'argon-high' } }) }));
    await tick();
    expect(strong.isConnected).toBe(false);
    const agy = cell(root, 'Antigravity: Strong');
    expect(agy.value).toBe('argon-high');
    expect(agy.selectedOptions[0]!.textContent).toBe(`${m.team_model_latest({ name: 'Gemini Argon' })} · ${m.hub_effort_high()}`);
    expect([...agy.options].map((o) => o.value).slice(0, 6)).toEqual(['argon-low', 'argon-medium', 'argon-high', 'flash-low', 'flash-medium', 'flash-high']);
  });

  it('says which levels name a model the CLI no longer lists, until a listed one is chosen', async () => {
    // Names no CLI has had: what the card says comes from the CLI's own list, not from known names.
    const renamed = (provider: ProviderModels['provider'], source: ProviderModels['source']): ProviderModels => (provider === 'antigravity'
      ? { ...models(provider, ['gemini-5-quartz-high', 'gemini-5-quartz-low', 'gemini-5-basalt-low']), families: ['quartz', 'basalt'], source }
      : models(provider, []));
    const stored = async () => ({ ...levels, antigravity: { light: 'flash-low', balanced: 'flash-high', strong: 'quartz-high' } });
    const root = document.createElement('div');
    await renderSystemPage(root, client({ modelLevels: stored, providerModels: async (provider: ProviderModels['provider']) => renamed(provider, 'live') }));
    await tick();

    const note = () => card(root).querySelector('.sys-levels__unlisted') as HTMLElement;
    expect(note().hidden).toBe(false);
    expect(note().textContent).toBe(m.system_levels_unlisted({ cli: 'Antigravity', models: 'flash-low, flash-high' }));
    // The stored model never changes by itself.
    expect(cell(root, 'Antigravity: Light').value).toBe('flash-low');
    pick(cell(root, 'Antigravity: Light'), 'quartz-low');
    expect(note().textContent).toBe(m.system_levels_unlisted({ cli: 'Antigravity', models: 'flash-high' }));
    pick(cell(root, 'Antigravity: Balanced'), 'basalt-low');
    expect(note().hidden).toBe(true);

    // A list the CLI did not give says nothing about what it offers.
    await renderSystemPage(root, client({ modelLevels: stored, providerModels: async (provider: ProviderModels['provider']) => renamed(provider, 'fallback') }));
    await tick();
    expect(note().hidden).toBe(true);
  });

  it('keeps a stored model the list does not know, and takes a typed one', async () => {
    const saveModelLevels = vi.fn(async () => structuredClone(levels));
    const root = document.createElement('div');
    await renderSystemPage(root, client({ saveModelLevels, modelLevels: async () => ({ ...levels, codex: { ...levels.codex, strong: 'gpt-7-nova' } }) }));
    await tick();

    expect(cell(root, 'Codex CLI: Strong').value).toBe('gpt-7-nova');
    const name = card(root).querySelector('input[aria-label="Codex CLI: Light, model name"]') as HTMLInputElement;
    expect(name.hidden).toBe(true);
    pick(cell(root, 'Codex CLI: Light'), '__custom');
    expect(name.hidden).toBe(false);
    expect(name.disabled).toBe(false);
    name.value = '  gpt-6-astra-mini ';
    await save(root);
    expect(saveModelLevels).toHaveBeenCalledWith({ codex: { light: 'gpt-6-astra-mini' } });
  });

  it('says why a save was refused', async () => {
    const saveModelLevels = vi.fn(async () => { throw new ApiError(400, 'validation_error', 'Name a model for the strong level of claude-code.', null); });
    const root = document.createElement('div');
    await renderSystemPage(root, client({ saveModelLevels }));
    pick(cell(root, 'Antigravity: Balanced'), 'gemini-3.8-flash-low');
    await save(root);
    expect(card(root).querySelector('[role="alert"]')!.textContent).toBe('Name a model for the strong level of claude-code.');
  });

  it('leaves the card out when the runtime has no model levels', async () => {
    const root = document.createElement('div');
    await renderSystemPage(root, client({ modelLevels: async () => { throw new ApiError(404, 'not_found', 'Not found', null); } }));
    expect(root.querySelector('.sys-facts')).not.toBeNull();
    expect(card(root)).toBeNull();
  });
});

describe('Desktop notifications on the System page', () => {
  afterEach(() => vi.unstubAllGlobals());

  const notices = (root: HTMLElement) => root.querySelector('.sys-notices') as HTMLElement | null;
  const button = (root: HTMLElement, text: string) => [...notices(root)!.querySelectorAll('button')].find((b) => b.textContent === text)!;

  /** The real client over a fetch that records each request and answers what `answers` says for its path. */
  function recording(answers: Record<string, unknown> = {}) {
    const requests: Array<{ method: string; path: string; body: unknown }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      const path = String(url);
      requests.push({ method: init.method ?? 'GET', path, body: init.body ? JSON.parse(String(init.body)) as unknown : undefined });
      return new Response(JSON.stringify(answers[path] ?? {}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const real = new OrqestriaClient({ token: 'tok' });
    Object.assign(real, { system: async () => info, systemLoad: async () => { throw new Error('older runtime'); }, modelLevels: async () => structuredClone(levels), providerModels: async () => models('codex', []) });
    return { client: real, requests };
  }

  it('shows the Mac controls and keeps standalone Linux unsupported', async () => {
    const mac = document.createElement('div');
    await renderSystemPage(mac, client());
    expect(notices(mac)!.querySelector('h2')!.textContent).toBe('Notifications');
    expect(notices(mac)!.textContent).toContain('Choose whether Orqestria sends system notifications about work waiting for you, quota waits and resumptions, publishing, design results, critical vulnerabilities and new tasks from error logs. In-app notices stay visible when this is off.');
    expect(notices(mac)!.textContent).toContain('If nothing appears: click Allow notifications');
    expect([...notices(mac)!.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Send a test notification', 'Allow notifications', 'Open notification settings']);
    // On by default, also for a runtime that does not list the setting yet.
    expect((notices(mac)!.querySelector('input[role="switch"]') as HTMLInputElement).checked).toBe(true);

    const linux = document.createElement('div');
    await renderSystemPage(linux, client({ system: async () => ({ ...info, platform: 'linux-x64' }) }));
    expect(linux.querySelector('.sys-facts')).not.toBeNull();
    expect(notices(linux)).toBeNull();
  });

  it('shows Windows controls even when the desktop runtime runs in Linux, preserving the switch', async () => {
    vi.stubGlobal('orqestriaShell', { desktopPlatform: 'win32', canInstallUpdates: () => false });
    const { client: real, requests } = recording({ '/api/notices/test': { route: 'shell' }, '/api/settings': info.settings });
    Object.assign(real, { system: async () => ({ ...info, platform: 'linux-x64', settings: { ...info.settings, 'notices.mac': false } }) });
    const root = document.createElement('div');
    await renderSystemPage(root, real);
    expect(notices(root)).not.toBeNull();
    expect(notices(root)!.querySelector('h2')!.textContent).toBe('Notifications');
    expect(notices(root)!.textContent).toContain('Windows');
    expect([...notices(root)!.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Send a test notification', 'Open notification settings']);
    const toggle = notices(root)!.querySelector('input[role="switch"]') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    await tick();
    button(root, 'Send a test notification').click();
    await tick();
    await tick();
    expect(notices(root)!.textContent).not.toContain('top right');
    button(root, 'Open notification settings').click();
    await tick();
    expect(requests.filter((r) => r.method !== 'GET').map((r) => [r.method, r.path, r.body])).toEqual([
      ['PATCH', '/api/settings', { 'notices.mac': true }],
      ['POST', '/api/notices/test', {}],
      ['POST', '/api/notices/open-settings', {}],
    ]);
  });

  it('sends a test notification through the runtime and says where it went', async () => {
    const { client: real, requests } = recording({ '/api/notices/test': { route: 'applet' } });
    const root = document.createElement('div');
    await renderSystemPage(root, real);

    button(root, 'Send a test notification').click();
    await tick();
    await tick();
    expect(requests.filter((r) => r.path.startsWith('/api/notices'))).toEqual([{ method: 'POST', path: '/api/notices/test', body: {} }]);
    expect(notices(root)!.textContent).toContain('Notification sent to the system. If it does not appear, check your notification settings.');
  });

  it('says the notice went out through the Mac app', async () => {
    const { client: real } = recording({ '/api/notices/test': { route: 'shell' }, '/api/notices/allow': { route: 'shell' } });
    const root = document.createElement('div');
    await renderSystemPage(root, real);
    button(root, 'Send a test notification').click();
    await tick();
    await tick();
    expect(notices(root)!.textContent).toContain('Notification sent to the system. If it does not appear, check your notification settings.');
    button(root, 'Allow notifications').click();
    await tick();
    await tick();
    expect(notices(root)!.textContent).toContain('Sent. Click Allow on the notice at the top right.');
  });

  it('asks macOS for the permission, opens the settings and turns the notices off', async () => {
    const { client: real, requests } = recording({ '/api/notices/allow': { route: 'osascript' }, '/api/settings': info.settings });
    const root = document.createElement('div');
    await renderSystemPage(root, real);

    button(root, 'Allow notifications').click();
    await tick();
    await tick();
    expect(notices(root)!.textContent).toContain('Script Editor opened: click ▶ in its window, then Allow on the notice at the top right.');
    button(root, 'Open notification settings').click();
    await tick();
    const toggle = notices(root)!.querySelector('input[role="switch"]') as HTMLInputElement;
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change'));
    await tick();
    await tick();
    expect(requests.filter((r) => r.method !== 'GET').map((r) => [r.method, r.path, r.body])).toEqual([
      ['POST', '/api/notices/allow', {}],
      ['POST', '/api/notices/open-settings', {}],
      ['PATCH', '/api/settings', { 'notices.mac': false }],
    ]);
  });

  it('says why no test notification went out', async () => {
    const root = document.createElement('div');
    await renderSystemPage(root, client({ testNotices: async () => ({ route: 'off' }) }));
    button(root, 'Send a test notification').click();
    await tick();
    expect(notices(root)!.textContent).toContain('System notifications are off. Turn them on above to send one.');
  });
});

describe('Background hub ideas on the System page', () => {
  const ideasCard = (root: HTMLElement) => [...root.querySelectorAll('section.int-card')].find((c) => c.querySelector('h2')?.textContent === 'Ideas in the Agent Hub') as HTMLElement;
  const flip = async (toggle: HTMLInputElement, checked: boolean) => {
    toggle.checked = checked;
    toggle.dispatchEvent(new Event('change'));
    await tick();
  };

  it('switches background ideas off and on', async () => {
    const updateSettings = vi.fn(async () => info.settings);
    const root = document.createElement('div');
    await renderSystemPage(root, client({ updateSettings }));
    const card = ideasCard(root);
    expect(card).toBeTruthy();
    expect(card.textContent).toContain('Prepare each agent\'s ideas for next steps in the background');
    const toggle = card.querySelector('input[role="switch"]') as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(card.querySelector('.kb-pill')!.textContent).toBe('Enabled');

    await flip(toggle, false);
    expect(updateSettings).toHaveBeenLastCalledWith({ 'hub.suggestions': false });
    expect(card.querySelector('.kb-pill')!.textContent).toBe('Off');
    expect(toggle.title).toBe('Off');

    await flip(toggle, true);
    expect(updateSettings).toHaveBeenLastCalledWith({ 'hub.suggestions': true });
    expect(card.querySelector('.kb-pill')!.textContent).toBe('Enabled');
  });

  it('starts off when the setting says so', async () => {
    const root = document.createElement('div');
    await renderSystemPage(root, client({ system: async () => ({ ...info, settings: { ...info.settings, 'hub.suggestions': false } }) }));
    const card = ideasCard(root);
    expect((card.querySelector('input[role="switch"]') as HTMLInputElement).checked).toBe(false);
    expect(card.querySelector('.kb-pill')!.textContent).toBe('Off');
  });

  it('puts the switch back and shows the error when saving fails', async () => {
    const updateSettings = vi.fn(async () => { throw new ApiError(500, 'internal_error', 'Could not save the setting.', null); });
    const root = document.createElement('div');
    await renderSystemPage(root, client({ updateSettings }));
    const card = ideasCard(root);
    const toggle = card.querySelector('input[role="switch"]') as HTMLInputElement;

    await flip(toggle, false);
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    expect(card.querySelector('.kb-pill')!.textContent).toBe('Enabled');
    expect(card.querySelector('[role="alert"]')!.textContent).toBe('Could not save the setting.');
  });
});

describe('Sharing run numbers on the System page', () => {
  const learningCard = (root: HTMLElement) => [...root.querySelectorAll('section.int-card')].find((c) => c.querySelector('h2')?.textContent === 'Share run numbers with orqestria.com') as HTMLElement;
  const flip = async (toggle: HTMLInputElement, checked: boolean) => {
    toggle.checked = checked;
    toggle.dispatchEvent(new Event('change'));
    await tick();
  };

  it('starts off, says what is shared and what never is, and switches on and off', async () => {
    const updateSettings = vi.fn(async () => info.settings);
    const root = document.createElement('div');
    await renderSystemPage(root, client({ updateSettings }));
    const card = learningCard(root);
    expect(card).toBeTruthy();
    expect(card.textContent).toContain('never code, prompts, names or any text');
    const toggle = card.querySelector('input[role="switch"]') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(card.querySelector('.kb-pill')!.textContent).toBe('Off');

    await flip(toggle, true);
    expect(updateSettings).toHaveBeenLastCalledWith({ 'learning.share': true });
    expect(card.querySelector('.kb-pill')!.textContent).toBe('Enabled');

    await flip(toggle, false);
    expect(updateSettings).toHaveBeenLastCalledWith({ 'learning.share': false });
    expect(card.querySelector('.kb-pill')!.textContent).toBe('Off');
  });

  it('starts on when the setting says so', async () => {
    const root = document.createElement('div');
    await renderSystemPage(root, client({ system: async () => ({ ...info, settings: { ...info.settings, 'learning.share': true } }) }));
    expect((learningCard(root).querySelector('input[role="switch"]') as HTMLInputElement).checked).toBe(true);
  });
});

describe('The author link on the System page', () => {
  it('starts on, says where it shows, and switches off', async () => {
    const updateSettings = vi.fn(async () => info.settings);
    const root = document.createElement('div');
    await renderSystemPage(root, client({ updateSettings }));
    const card = root.querySelector('.sys-author-link') as HTMLElement;
    expect(card.textContent).toContain('public repositories');
    const toggle = card.querySelector('input[role="switch"]') as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change'));
    await tick();
    expect(updateSettings).toHaveBeenLastCalledWith({ 'commits.linkAuthor': false });
  });
});

describe('Reporting errors on the System page', () => {
  const reportsCard = (root: HTMLElement) => root.querySelector('section.sys-error-reports') as HTMLElement;

  it('starts off, says nothing of the work leaves, and switches on and off', async () => {
    const updateSettings = vi.fn(async () => info.settings);
    const root = document.createElement('div');
    await renderSystemPage(root, client({ updateSettings }));
    const card = reportsCard(root);
    expect(card.querySelector('h2')!.textContent).toBe(m.system_error_reports_title());
    expect(card.textContent).toContain(m.system_error_reports_intro());
    const toggle = card.querySelector('input[role="switch"]') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    await tick();
    expect(updateSettings).toHaveBeenLastCalledWith({ 'errors.report': true });
  });

  it('starts on when the setting says so', async () => {
    const root = document.createElement('div');
    await renderSystemPage(root, client({ system: async () => ({ ...info, settings: { ...info.settings, 'errors.report': true } }) }));
    expect((reportsCard(root).querySelector('input[role="switch"]') as HTMLInputElement).checked).toBe(true);
  });
});

describe('Updates on the System page', () => {
  it('puts the Updates card first', async () => {
    const root = document.createElement('div');
    await renderSystemPage(root, client());
    await tick();
    const first = root.querySelector('section')!;
    expect(first.classList.contains('sys-updates')).toBe(true);
    expect(first.textContent).toContain('This is Orqestria 0.5.558 (6f87d25).');
  });

  it('shows the card as failed when the runtime cannot say', async () => {
    const root = document.createElement('div');
    await renderSystemPage(root, client({ updates: async () => { throw new ApiError(404, 'not_found', 'Not found', null); } }));
    await tick();
    expect(root.querySelector('.sys-updates')!.textContent).toContain('orqestria.com could not be reached.');
  });
});

describe('Version on the System page', () => {
  it('shows the version with its commit', async () => {
    const root = document.createElement('div');
    await renderSystemPage(root, client());
    await tick();
    expect(root.textContent).toContain('Orqestria 0.5.558 (6f87d25) · Node v24.11.1');
  });
});

describe('the Browser card on the System page', () => {
  afterEach(() => vi.unstubAllGlobals());

  const browser = (root: HTMLElement) => root.querySelector('.sys-browser') as HTMLElement | null;
  const buttonOf = (root: HTMLElement, text: string) => [...browser(root)!.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!;

  function recording(answers: Record<string, unknown>) {
    const requests: Array<{ method: string; path: string; body: unknown }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      const path = String(url);
      requests.push({ method: init.method ?? 'GET', path, body: init.body ? JSON.parse(String(init.body)) as unknown : undefined });
      return new Response(JSON.stringify(answers[path] ?? {}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const real = new OrqestriaClient({ token: 'tok' });
    Object.assign(real, { system: async () => info, systemLoad: async () => { throw new Error('older runtime'); }, modelLevels: async () => structuredClone(levels), providerModels: async () => models('codex', []) });
    return { client: real, requests };
  }

  it('shows whether Chrome was found and where the profile is', async () => {
    const { client: real } = recording({ '/api/browser/status': { chrome: true, profileDir: '/h/browser/profile' }, '/api/browser/passwords': { names: [] } });
    const root = document.createElement('div');
    await renderSystemPage(root, real);
    expect(browser(root)!.querySelector('h2')!.textContent).toBe(m.system_browser_title());
    expect(browser(root)!.querySelector('.kb-pill--green')!.textContent).toBe(m.system_browser_found());
    expect(browser(root)!.querySelector('code')!.textContent).toBe('/h/browser/profile');
    expect(browser(root)!.querySelector('a[href="https://www.google.com/chrome/"]')).toBeNull();
  });

  it('opens the Orqestria browser through the runtime', async () => {
    const { client: real, requests } = recording({ '/api/browser/status': { chrome: true, profileDir: '/p' }, '/api/browser/passwords': { names: [] } });
    const root = document.createElement('div');
    await renderSystemPage(root, real);
    buttonOf(root, m.system_browser_open()).click();
    await tick();
    expect(requests.filter((r) => r.method === 'POST' && r.path.startsWith('/api/browser'))).toEqual([{ method: 'POST', path: '/api/browser/open', body: {} }]);
  });

  it('without Chrome it links the download', async () => {
    const { client: real } = recording({ '/api/browser/status': { chrome: false, profileDir: '/p' }, '/api/browser/passwords': { names: [] } });
    const root = document.createElement('div');
    await renderSystemPage(root, real);
    expect(browser(root)!.querySelector('.kb-pill--gray')!.textContent).toBe(m.system_browser_missing());
    expect(browser(root)!.querySelector('a[href="https://www.google.com/chrome/"]')!.textContent).toBe(m.system_browser_get_chrome());
    expect(buttonOf(root, m.system_browser_open()).disabled).toBe(true);
  });

  it('a saved sign-in is sent once and only its name, site and user name are shown', async () => {
    const answers: Record<string, unknown> = { '/api/browser/status': { chrome: true, profileDir: '/p' }, '/api/browser/passwords': { names: [], logins: [] } };
    const { client: real, requests } = recording(answers);
    const root = document.body.appendChild(document.createElement('div')); // a form submits only when connected
    await renderSystemPage(root, real);
    const card = browser(root)!;
    const field = (name: string) => card.querySelector(`input[name="password-${name}"]`) as HTMLInputElement;
    field('name').value = 'do';
    field('site').value = 'cloud.digitalocean.com';
    field('username').value = 'ops@example.com';
    field('value').value = 'pw-very-secret';
    field('totp').value = 'KEY-VERY-SECRET';
    expect(field('value').type).toBe('password');
    expect(field('totp').type).toBe('password');
    answers['/api/browser/passwords'] = { names: ['do'], logins: [{ name: 'do', site: 'cloud.digitalocean.com', username: 'ops@example.com', totp: true }] };
    buttonOf(root, m.system_browser_password_add()).click();
    await tick();
    await tick();
    expect(requests.filter((r) => r.method === 'PUT')).toEqual([{ method: 'PUT', path: '/api/browser/passwords/do',
      body: { site: 'cloud.digitalocean.com', username: 'ops@example.com', value: 'pw-very-secret', totp: 'KEY-VERY-SECRET' } }]);
    expect(card.textContent).not.toContain('pw-very-secret');
    expect(card.textContent).not.toContain('KEY-VERY-SECRET');
    expect(field('value').value).toBe('');
    expect(field('totp').value).toBe('');
    const row = card.querySelector('.sys-browser__login')!;
    expect(row.querySelector('.sys-browser__password-name')!.textContent).toBe('do');
    expect(row.textContent).toContain('cloud.digitalocean.com');
    expect(row.textContent).toContain('ops@example.com');
    expect(row.textContent).toContain(m.system_browser_password_totp_badge());
    (card.querySelector('button[aria-label="' + m.system_browser_password_remove({ name: 'do' }) + '"]') as HTMLButtonElement).click();
    await tick();
    expect(requests.filter((r) => r.method === 'DELETE')).toEqual([{ method: 'DELETE', path: '/api/browser/passwords/do', body: undefined }]);
  });

  it('the fields carry visible labels and Enter stores', async () => {
    const answers: Record<string, unknown> = { '/api/browser/status': { chrome: true, profileDir: '/p' }, '/api/browser/passwords': { names: [], logins: [] } };
    const { client: real, requests } = recording(answers);
    const root = document.body.appendChild(document.createElement('div'));
    await renderSystemPage(root, real);
    const card = browser(root)!;
    const field = (name: string) => card.querySelector(`input[name="password-${name}"]`) as HTMLInputElement;
    expect(field('name').closest('label')!.textContent).toContain(m.system_browser_password_name());
    expect(field('site').closest('label')!.textContent).toContain(m.system_browser_password_site());
    expect(field('username').closest('label')!.textContent).toContain(m.system_browser_password_username());
    expect(field('value').closest('label')!.textContent).toContain(m.system_browser_password_value());
    expect(field('totp').closest('label')!.textContent).toContain(m.system_browser_password_totp());
    field('name').value = 'stripe';
    field('site').value = 'stripe.com';
    field('value').value = 'pw';
    field('name').form!.requestSubmit();
    await tick();
    expect(requests.filter((r) => r.method === 'PUT')).toEqual([{ method: 'PUT', path: '/api/browser/passwords/stripe', body: { site: 'stripe.com', username: null, value: 'pw' } }]);
  });

  it('an older password without a site is marked and can be given one without retyping it', async () => {
    const answers: Record<string, unknown> = { '/api/browser/status': { chrome: true, profileDir: '/p' }, '/api/browser/passwords': { names: ['legacy'], logins: [{ name: 'legacy', site: null, username: null, totp: false }] } };
    const { client: real, requests } = recording(answers);
    const root = document.body.appendChild(document.createElement('div'));
    await renderSystemPage(root, real);
    await tick();
    const card = browser(root)!;
    expect(card.querySelector('.sys-browser__login')!.textContent).toContain(m.system_browser_password_no_site());
    (card.querySelector('button[aria-label="' + m.system_browser_password_edit({ name: 'legacy' }) + '"]') as HTMLButtonElement).click();
    const field = (name: string) => card.querySelector(`input[name="password-${name}"]`) as HTMLInputElement;
    expect(field('name').value).toBe('legacy');
    expect(field('name').readOnly).toBe(true);
    expect(field('value').required).toBe(false);
    expect(field('value').placeholder).toBe(m.system_browser_password_keep());
    field('site').value = 'example.org';
    buttonOf(root, m.system_browser_password_update()).click();
    await tick();
    expect(requests.filter((r) => r.method === 'PUT')).toEqual([{ method: 'PUT', path: '/api/browser/passwords/legacy', body: { site: 'example.org', username: null } }]);
  });

  it('an older runtime shows no Browser card', async () => {
    const root = document.createElement('div');
    await renderSystemPage(root, client());
    expect(browser(root)).toBeNull();
  });

  it('renders the minimalist encrypted chat sign-in box and saves directly to BrowserSecrets without leaking to chat', async () => {
    const { renderChatLoginBox } = await import('../app/browserWait');
    const { client: real, requests } = recording({});
    const saved: string[] = [];
    const box = renderChatLoginBox({
      id: 'bl_1', projectId: 'p1', owner: { type: 'chat_reply', conversationId: 'c1', messageId: 'm1' }, agentId: 'a1', agentName: 'Mira',
      name: 'do', site: 'cloud.digitalocean.com', reason: 'Sign in to DigitalOcean', saved: false, createdAt: '2026-11-08T00:00:00.000Z',
    }, real, (name) => saved.push(name));
    document.body.appendChild(box);
    expect(box.textContent).toContain(m.task_browser_login_title({ agent: 'Mira', site: 'cloud.digitalocean.com' }));
    expect(box.textContent).toContain(m.task_browser_login_hint());
    expect(box.getAttribute('aria-label')).toBe(m.task_browser_login_badge());
    const field = (n: string) => box.querySelector(`input[name="login-${n}"]`) as HTMLInputElement;
    expect(field('name').value).toBe('do');
    expect(field('site').value).toBe('cloud.digitalocean.com');
    expect(field('value').type).toBe('password');
    expect(field('totp').type).toBe('password');
    field('username').value = 'ops@example.com';
    field('value').value = 'super-secret-pw';
    field('totp').value = 'JBSWY3DPEHPK3PXP';
    (box.querySelector('button[type="submit"]') as HTMLButtonElement).click();
    await tick();
    expect(requests.filter((r) => r.method === 'PUT')).toEqual([{
      method: 'PUT', path: '/api/browser/passwords/do',
      body: { site: 'cloud.digitalocean.com', username: 'ops@example.com', value: 'super-secret-pw', totp: 'JBSWY3DPEHPK3PXP' },
    }]);
    expect(box.classList.contains('browser-login-box--saved')).toBe(true);
    expect(box.textContent).toContain(m.task_browser_login_saved({ name: 'do', site: 'cloud.digitalocean.com' }));
    expect(box.textContent).not.toContain('super-secret-pw');
    expect(box.textContent).not.toContain('JBSWY3DPEHPK3PXP');
    expect(saved).toEqual(['do']);
  });
});

describe('Subscriptions on the System page', () => {
  const subsCard = (root: HTMLElement) => root.querySelector('.sys-subscriptions') as HTMLElement;
  const toggleOf = (root: HTMLElement, name: string) => subsCard(root).querySelector(`input[aria-label="${name}"]`) as HTMLInputElement;
  const flip = async (toggle: HTMLInputElement, checked: boolean) => {
    toggle.checked = checked;
    toggle.dispatchEvent(new Event('change'));
    await tick();
  };

  it('shows every CLI as marked by default, and marks one off and on again', async () => {
    const updateSettings = vi.fn(async () => info.settings);
    const saved = vi.fn();
    const root = document.createElement('div');
    await renderSystemPage(root, client({ updateSettings }), undefined, undefined, undefined, saved);
    expect(subsCard(root)).toBeTruthy();
    for (const name of ['Claude Code', 'Codex CLI', 'Antigravity']) expect(toggleOf(root, name).checked).toBe(true);
    await flip(toggleOf(root, 'Codex CLI'), false);
    expect(updateSettings).toHaveBeenLastCalledWith({ 'subscription.codex': false });
    expect(saved).toHaveBeenCalledOnce();
    await flip(toggleOf(root, 'Codex CLI'), true);
    expect(updateSettings).toHaveBeenLastCalledWith({ 'subscription.codex': true });
  });

  it('starts with the marks the settings hold, and puts a switch back when saving fails', async () => {
    const updateSettings = vi.fn(async () => { throw new ApiError(500, 'internal_error', 'Could not save the setting.', null); });
    const root = document.createElement('div');
    await renderSystemPage(root, client({ updateSettings, system: async () => ({ ...info, settings: { ...info.settings, 'subscription.antigravity': false } }) }));
    expect(toggleOf(root, 'Antigravity').checked).toBe(false);
    await flip(toggleOf(root, 'Antigravity'), true);
    expect(toggleOf(root, 'Antigravity').checked).toBe(false);
    expect(subsCard(root).querySelector('[role="alert"]')!.textContent).toBe('Could not save the setting.');
  });
});

describe('Agent programs on the System page', () => {
  const programsCard = (root: HTMLElement) => root.querySelector('.sys-clis') as HTMLElement;
  const flip = async (toggle: HTMLInputElement, checked: boolean) => {
    toggle.checked = checked;
    toggle.dispatchEvent(new Event('change'));
    await tick();
  };
  const UPDATED_AT = '2026-12-10T09:30:00.000Z';
  const state = (over: Record<string, unknown> = {}) => ({
    enabled: true, mayUpdate: true,
    clis: [
      { provider: 'claude-code', version: '2.4.1', outcome: 'updated', at: UPDATED_AT, detail: [] },
      { provider: 'codex', version: '0.140.0', outcome: 'current', at: UPDATED_AT, detail: [] },
      // Machine detail never becomes the line a person reads.
      { provider: 'antigravity', version: '1.20.3', outcome: 'not_managed', at: UPDATED_AT, detail: ['the runtime was turned off during the check'] },
    ],
    ...over,
  });

  it('lists each program with its version and one line, the date for an update', async () => {
    const root = document.createElement('div');
    await renderSystemPage(root, client({ cliUpdates: async () => state() }));
    const card = programsCard(root);
    expect(card).toBeTruthy();
    expect(card.querySelector('h2')!.textContent).toBe('Agent programs');
    expect(card.textContent).toContain('They are shared with your terminal and other apps.');
    const rows = [...card.querySelectorAll('li')];
    expect(rows.map((row) => row.querySelector('strong')!.textContent)).toEqual(['Claude Code', 'Codex CLI', 'Antigravity']);
    expect(rows.map((row) => row.querySelector('.sys-clis__version')!.textContent)).toEqual(['2.4.1', '0.140.0', '1.20.3']);
    const date = new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(new Date(UPDATED_AT));
    expect(rows.map((row) => row.querySelector('.sys-clis__line')!.textContent)).toEqual([
      m.system_clis_updated({ date }), m.system_clis_current(), m.system_clis_not_managed(),
    ]);
    expect(card.textContent).not.toContain('turned off during the check');
    expect(card.textContent).not.toContain(m.system_clis_checks_only());
  });

  it('names every outcome in words, and a program not checked yet', async () => {
    const outcomes = ['current', 'updated', 'rolled_back', 'bad_version', 'postponed', 'not_managed', 'not_updated', 'went_forward', 'broken_elsewhere', null];
    const root = document.createElement('div');
    await renderSystemPage(root, client({ cliUpdates: async () => state({ clis: outcomes.map((outcome) => ({ provider: 'codex', version: null, outcome, at: null, detail: [] })) }) }));
    const lines = [...programsCard(root).querySelectorAll('.sys-clis__line')].map((l) => l.textContent ?? '');
    expect(lines.every((line) => line.length > 0)).toBe(true);
    expect(new Set(lines).size).toBe(outcomes.length);
    expect(lines.at(-1)).toBe(m.system_clis_unchecked());
    // A program with no version read shows no version.
    expect(programsCard(root).querySelector('.sys-clis__version')).toBeNull();
  });

  it('says that a copy which is not the installed app only checks them', async () => {
    const root = document.createElement('div');
    await renderSystemPage(root, client({ cliUpdates: async () => state({ mayUpdate: false }) }));
    expect(programsCard(root).textContent).toContain(m.system_clis_checks_only());
  });

  it('keeps them up to date by default, and saves the switch', async () => {
    const updateSettings = vi.fn(async () => info.settings);
    const root = document.createElement('div');
    await renderSystemPage(root, client({ updateSettings, cliUpdates: async () => state() }));
    const toggle = programsCard(root).querySelector('input[role="switch"]') as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(toggle.getAttribute('aria-label')).toBe('Keep the agent programs up to date');
    await flip(toggle, false);
    expect(updateSettings).toHaveBeenLastCalledWith({ 'cli.autoUpdate': false });
    expect(programsCard(root).querySelector('.kb-pill')!.textContent).toBe(m.common_off());
  });

  it('starts off when the runtime says so, and puts the switch back when saving fails', async () => {
    const updateSettings = vi.fn(async () => { throw new ApiError(500, 'internal_error', 'Could not save the setting.', null); });
    const root = document.createElement('div');
    await renderSystemPage(root, client({ updateSettings, cliUpdates: async () => state({ enabled: false }) }));
    const toggle = programsCard(root).querySelector('input[role="switch"]') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    await flip(toggle, true);
    expect(toggle.checked).toBe(false);
    expect(programsCard(root).querySelector('[role="alert"]')!.textContent).toBe('Could not save the setting.');
  });

  it('an older runtime shows no Agent programs card', async () => {
    const root = document.createElement('div');
    await renderSystemPage(root, client({ cliUpdates: async () => { throw new ApiError(404, 'not_found', 'Not found', null); } }));
    expect(programsCard(root)).toBeNull();
  });
});

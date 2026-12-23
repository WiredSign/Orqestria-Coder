import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initialSelection, openSetup, type SetupFinish } from '../app/setup';
import { openProjectStart } from '../app/projectStart';
import { renderSystemPage } from '../app/system';
import { ApiError, type OrqestriaClient, type SetupCompletion, type SetupInstallJob, type SetupProjectInput, type SetupProviderState, type RuntimeSettings, type SetupState, type SystemInfo } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));

function provider(id: SetupProviderState['id'], over: Partial<SetupProviderState> = {}): SetupProviderState {
  const base = {
    'claude-code': { subscription: 'Claude', tool: 'Claude Code', binary: 'claude', installCommand: 'curl -fsSL https://claude.ai/install.sh | bash', signInArgs: ['auth', 'login'], signInCommand: 'claude auth login', signInHost: 'claude.ai' },
    codex: { subscription: 'ChatGPT', tool: 'Codex', binary: 'codex', installCommand: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh', signInArgs: ['login'], signInCommand: 'codex login', signInHost: 'chatgpt.com' },
    antigravity: { subscription: 'Google AI', tool: 'Antigravity', binary: 'agy', installCommand: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', signInArgs: [], signInCommand: 'agy', signInHost: 'accounts.google.com' },
  } as const;
  return { id, ...base[id], signInArgs: [...base[id].signInArgs], installed: true, version: '1.0.0', signedIn: true, plan: null, ...over };
}

export function setupState(over: Partial<SetupState> = {}): SetupState {
  return {
    completedAt: null,
    hasProjects: false,
    dataDir: '~/.orqestria',
    platform: 'darwin',
    canOpenTerminal: true,
    shell: null,
    node: '24.3.0',
    git: { found: true, version: '2.45.1', ok: true },
    projectsDir: '/Users/me/Projects',
    templates: [{ id: 'laravel', name: 'Laravel' }, { id: 'website', name: 'Website' }],
    providers: [provider('claude-code'), provider('codex'), provider('antigravity')],
    ...over,
  };
}

export function open(state: SetupState, client: Partial<OrqestriaClient> = {}) {
  const finished: SetupFinish[] = [];
  const later = vi.fn();
  const handle = openSetup({ client: client as OrqestriaClient, state, onFinish: (r) => finished.push(r), onLater: later });
  const el = handle.element;
  const heading = () => el.querySelector('h1, h2')?.textContent ?? '';
  const next = () => el.querySelector<HTMLButtonElement>('#setup-next')!;
  const button = (text: string) => [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text);
  return { handle, el, finished, later, heading, next, button };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('initialSelection', () => {
  it('starts with the signed-in subscriptions', () => {
    const p = [provider('claude-code'), provider('codex', { signedIn: false }), provider('antigravity', { installed: false, signedIn: false })];
    expect([...initialSelection(p)]).toEqual(['claude-code']);
  });

  it('starts with every subscription when nothing is installed', () => {
    const p = (['claude-code', 'codex', 'antigravity'] as const).map((id) => provider(id, { installed: false, signedIn: false }));
    expect([...initialSelection(p)]).toEqual(['claude-code', 'codex', 'antigravity']);
  });

  it('starts with the installed ones when none is signed in', () => {
    const p = [provider('claude-code', { signedIn: false }), provider('codex', { installed: false, signedIn: false }), provider('antigravity', { signedIn: false })];
    expect([...initialSelection(p)]).toEqual(['claude-code', 'antigravity']);
  });
});

describe('welcome', () => {
  it('allows leaving while provider discovery is pending without reopening on a late reply', async () => {
    let finish!: (state: SetupState) => void;
    const setup = vi.fn(() => new Promise<SetupState>(resolve => { finish = resolve; }));
    const later = vi.fn();
    const { element } = openSetup({
      client: { setupState: setup } as unknown as OrqestriaClient,
      state: { completedAt: null, hasProjects: false, platform: 'darwin' }, onFinish: vi.fn(), onLater: later,
    });
    const start = element.querySelector<HTMLButtonElement>('#setup-next')!;
    expect(setup).not.toHaveBeenCalled();
    start.click();
    expect(start.disabled).toBe(true);
    element.querySelector<HTMLButtonElement>('.setup-welcome__later button')!.click();
    finish(setupState());
    await tick();
    expect(later).toHaveBeenCalledOnce();
    expect(element.isConnected).toBe(false);
    expect(element.querySelector('.setup-row')).toBeNull();
  });

  it('retries the full checks and keeps the actual signed-in selection', async () => {
    const setup = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(setupState({
      providers: [provider('codex'), provider('antigravity', { installed: false, signedIn: false })],
    }));
    const { element, close } = openSetup({
      client: { setupState: setup } as unknown as OrqestriaClient,
      state: { completedAt: null, hasProjects: false, platform: 'linux' }, onFinish: vi.fn(), onLater: vi.fn(),
    });
    const start = element.querySelector<HTMLButtonElement>('#setup-next')!;
    start.click();
    await tick();
    expect(element.querySelector('.setup-error')).toBeTruthy();
    expect(start.disabled).toBe(false);
    start.click();
    await tick();
    expect([...element.querySelectorAll('.setup-row')].map(row => row.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    close();
  });

  it('loads the first setup team before selecting the existing Orion as project lead', async () => {
    const orion = { id: 'first-orion', name: 'Orion', role: 'architect', provider: 'codex', persona: {}, active: true, preferredModel: null, preferredEffort: null, fallbackModels: [], avatarUrl: null } as const;
    const client = { team: async () => [], setupPrepareTeam: async () => [orion] } as unknown as Partial<OrqestriaClient>;
    const { el, next } = open(setupState(), client);
    next().click();
    next().click();
    next().click();
    await tick();
    expect(el.querySelector<HTMLInputElement>('[data-lead-agent] input[type="radio"]:checked')?.value).toBe('first-orion');
  });

  it('shows the logo and Get Started', () => {
    const { el, heading, button } = open(setupState());
    expect(el.getAttribute('role')).toBe('dialog');
    expect(el.querySelector<HTMLImageElement>('img.setup-logo')?.getAttribute('src')).toBe('/brand/icon-512.png');
    expect(heading()).toBe('Welcome to Orqestria');
    expect(button('Get Started')).toBeTruthy();
  });

  it('Return takes the default button even before anything has focus', () => {
    const { heading } = open(setupState());
    expect(document.activeElement?.textContent).toBe('Get Started');
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(heading()).toBe('Choose your subscriptions');
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(heading()).toBe('Sign in to your subscriptions');
  });

  it('hides the app underneath while open, so a phone lays it out at its own width', () => {
    const { button } = open(setupState());
    expect(document.documentElement.classList.contains('setup-open')).toBe(true);
    button('Set Up Later')!.click();
    expect(document.documentElement.classList.contains('setup-open')).toBe(false);
    const css = readFileSync(join(__dirname, '../src/setup.css'), 'utf8');
    expect(css).toMatch(/html\.setup-open \.cai-app \{[^}]*display: none/);
  });

  it('Set Up Later closes the assistant', () => {
    const { el, later, button } = open(setupState());
    button('Set Up Later')!.click();
    expect(later).toHaveBeenCalledOnce();
    expect(el.isConnected).toBe(false);
  });
});

describe('subscriptions', () => {
  it('Continue needs a selection and skips install when nothing is missing', async () => {
    const { heading, next, button, el } = open(setupState());
    button('Get Started')!.click();
    expect(heading()).toBe('Choose your subscriptions');
    expect(el.textContent).toContain('Plus, Pro or Business, through Codex');
    for (const row of el.querySelectorAll<HTMLButtonElement>('.setup-row[role="checkbox"]')) row.click();
    expect(next().disabled).toBe(true);
    el.querySelector<HTMLButtonElement>('.setup-row[role="checkbox"]')!.click();
    expect(next().disabled).toBe(false);
    next().click();
    await tick();
    expect(heading()).toBe('Sign in to your subscriptions');
  });

  it('goes to install when a chosen CLI is missing', async () => {
    const state = setupState({ providers: [provider('claude-code'), provider('codex', { installed: false, signedIn: false }), provider('antigravity', { installed: false, signedIn: false })] });
    const { heading, next, button } = open(state, { setupInstallJob: async () => { throw new Error('none'); } });
    button('Get Started')!.click();
    // Only Claude is selected at first; adding ChatGPT makes an install necessary.
    [...document.querySelectorAll<HTMLButtonElement>('.setup-row[role="checkbox"]')][1]!.click();
    next().click();
    await tick();
    expect(heading()).toBe('Install the tools');
  });

  it('names only Git inside the Mac app, which brings its own Node', async () => {
    const missing = [provider('claude-code'), provider('codex', { installed: false, signedIn: false }), provider('antigravity', { installed: false, signedIn: false })];
    for (const [shell, expected] of [['mac', m.setup_machine_app_git({ git: '2.45.1' })], [null, m.setup_machine_mac_git({ node: '24.3.0', git: '2.45.1' })]] as const) {
      const { el, next, button } = open(setupState({ shell, providers: missing }), { setupInstallJob: async () => { throw new Error('none'); } });
      button('Get Started')!.click();
      [...document.querySelectorAll<HTMLButtonElement>('.setup-row[role="checkbox"]')][1]!.click();
      next().click();
      await tick();
      const note = el.querySelector('.setup-note')!.textContent!;
      expect(note).toBe(expected);
      if (shell) expect(note).not.toContain('24.3.0');
      el.remove();
    }
    const { el, next, button } = open(setupState({ shell: 'mac', git: { found: false, version: null, ok: false }, providers: missing }), { setupInstallJob: async () => { throw new Error('none'); } });
    button('Get Started')!.click();
    [...document.querySelectorAll<HTMLButtonElement>('.setup-row[role="checkbox"]')][1]!.click();
    next().click();
    await tick();
    expect(el.querySelector('.setup-note')!.textContent).toBe(m.setup_machine_app_nogit());
  });

  it('Back returns to the welcome screen', () => {
    const { heading, button } = open(setupState());
    button('Get Started')!.click();
    button('Back')!.click();
    expect(heading()).toBe('Welcome to Orqestria');
  });
});

// ---------------------------------------------------------------- Task 7: the working screens


const missing = (id: SetupProviderState['id']) => provider(id, { installed: false, signedIn: false, version: null });
const job = (id: SetupProviderState['id'], over: Partial<SetupInstallJob> = {}): SetupInstallJob => ({
  provider: id, state: 'running', lines: [`installing ${id}`], exitCode: null, error: null, startedAt: '2026-10-19T00:00:00Z', finishedAt: null, ...over,
});
const notFound = () => new ApiError(404, 'not_found', 'No install has run for this CLI', undefined);

/** A fake server for the install screen: jobs the test can finish. */
function installServer(initial: Record<string, SetupInstallJob> = {}) {
  const jobs: Record<string, SetupInstallJob> = { ...initial };
  const started: string[] = [];
  const client: Partial<OrqestriaClient> = {
    setupInstall: async (id) => { started.push(id); jobs[id] = job(id); return jobs[id]!; },
    setupInstallJob: async (id) => { if (!jobs[id]) throw notFound(); return jobs[id]!; },
    setupProbe: async (id) => provider(id, { installed: true, signedIn: false, version: '9.9.9' }),
  };
  return { jobs, started, client };
}

async function toInstall(state: SetupState, client: Partial<OrqestriaClient>) {
  vi.useFakeTimers();
  const t = open(state, client);
  t.button('Get Started')!.click();
  t.next().click();
  await vi.advanceTimersByTimeAsync(0);
  return t;
}

describe('install', () => {
  it('installs one after another and shows the log', async () => {
    const server = installServer();
    const t = await toInstall(setupState({ providers: [provider('claude-code'), missing('codex'), missing('antigravity')] }), server.client);
    // Signed-in Claude alone is selected; pick the two missing ones too.
    t.button('Back')!.click();
    const rows = [...t.el.querySelectorAll<HTMLButtonElement>('.setup-row[role="checkbox"]')];
    rows[1]!.click();
    rows[2]!.click();
    t.next().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.heading()).toBe('Install the tools');
    expect(t.el.textContent).toContain('curl -fsSL https://chatgpt.com/codex/install.sh | sh');
    expect(t.next().textContent).toBe('Install');
    t.next().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.started).toEqual(['codex']);
    expect(t.next().disabled).toBe(true);
    server.jobs.codex = job('codex', { state: 'succeeded', exitCode: 0, lines: ['installing codex', 'done'] });
    await vi.advanceTimersByTimeAsync(600);
    expect(server.started).toEqual(['codex', 'antigravity']);
    expect(t.el.textContent).toContain('Installed, version 9.9.9');
    server.jobs.antigravity = job('antigravity', { state: 'succeeded', exitCode: 0 });
    await vi.advanceTimersByTimeAsync(600);
    t.button('Show Details')!.click();
    expect(t.el.querySelector('.setup-log')?.textContent).toContain('installing codex');
    expect(t.el.querySelector('.setup-log')?.textContent).toContain('$ curl -fsSL https://chatgpt.com/codex/install.sh | sh');
    expect(t.next().textContent).toBe('Continue');
    expect(t.next().disabled).toBe(false);
  });

  it('resumes a running install', async () => {
    const server = installServer({ codex: job('codex') });
    const t = await toInstall(setupState({ providers: [missing('claude-code'), missing('codex'), missing('antigravity')] }), server.client);
    expect(t.heading()).toBe('Install the tools');
    expect(t.next().disabled).toBe(true);
    server.jobs.codex = job('codex', { state: 'succeeded', exitCode: 0 });
    await vi.advanceTimersByTimeAsync(600);
    expect(server.started).toEqual([]);
    expect(t.el.textContent).toContain('Installed, version 9.9.9');
  });

  it('a failed install offers Try Again and Copy Command', async () => {
    const server = installServer();
    const t = await toInstall(setupState({ providers: [provider('claude-code', { signedIn: false }), missing('codex'), provider('antigravity', { signedIn: false })] }), server.client);
    // Nothing signed in, so the installed ones are selected; add Codex.
    t.button('Back')!.click();
    [...t.el.querySelectorAll<HTMLButtonElement>('.setup-row[role="checkbox"]')][1]!.click();
    t.next().click();
    await vi.advanceTimersByTimeAsync(0);
    t.next().click();
    await vi.advanceTimersByTimeAsync(0);
    server.jobs.codex = job('codex', { state: 'failed', exitCode: 6, error: 'curl: (6) Could not resolve host' });
    await vi.advanceTimersByTimeAsync(600);
    expect(t.el.textContent).toContain('curl: (6) Could not resolve host');
    expect(t.button('Copy Command')).toBeTruthy();
    expect(t.next().textContent).toBe('Continue');
    t.button('Try Again')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.started).toEqual(['codex', 'codex']);
  });

  it('Git missing on macOS', async () => {
    const server = installServer();
    let gitOk = false;
    let gitInstalls = 0;
    const client = {
      ...server.client,
      setupInstallGit: async () => { gitInstalls++; return { started: true }; },
      setupState: async () => setupState({ git: gitOk ? { found: true, version: '2.39.5', ok: true } : { found: false, version: null, ok: false } }),
    };
    const t = await toInstall(setupState({ git: { found: false, version: null, ok: false } }), client);
    expect(t.heading()).toBe('Install the tools');
    expect(t.el.querySelector('.setup-row__title')?.textContent).toBe('Git');
    expect(t.el.textContent).toContain("Git comes with Apple's Command Line Tools.");
    expect(t.next().disabled).toBe(true);
    t.button('Install…')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(gitInstalls).toBe(1);
    gitOk = true;
    await vi.advanceTimersByTimeAsync(5100);
    expect(t.next().textContent).toBe('Continue');
    expect(t.next().disabled).toBe(false);
  });
});

async function toSignIn(state: SetupState, client: Partial<OrqestriaClient>) {
  vi.useFakeTimers();
  const t = open(state, client);
  t.button('Get Started')!.click();
  t.next().click();
  await vi.advanceTimersByTimeAsync(0);
  return t;
}

describe('sign in', () => {
  it('rechecks a failed authentication probe without starting another login', async () => {
    const setupSignIn = vi.fn();
    const setupProbe = vi.fn(async (id: SetupProviderState['id']) => provider(id, { signedIn: true, authState: 'logged_in' }));
    const t = await toSignIn(setupState({ providers: [provider('codex', { signedIn: false, authState: 'error' })] }), { setupProbe, setupSignIn });
    expect(t.el.textContent).toContain('Could not determine whether you are signed in. Try the check again.');
    expect(t.button('Sign In…')).toBeDefined();
    t.button('Check Again')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.el.textContent).toContain('Signed in');
    expect(t.next().disabled).toBe(false);
    expect(setupSignIn).not.toHaveBeenCalled();
  });

  it('opens the sign-in from a failed check, so a broken check cannot trap the person', async () => {
    const setupSignIn = vi.fn(async () => ({ opened: true, command: 'agy', host: 'accounts.google.com' }));
    const t = await toSignIn(setupState({ providers: [provider('antigravity', { signedIn: false, authState: 'error' })] }), {
      setupSignIn, setupProbe: async () => provider('antigravity', { signedIn: false, authState: 'error' }),
    });
    t.button('Sign In…')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(setupSignIn).toHaveBeenCalledWith('antigravity');
    expect(t.button('Cancel')).toBeDefined();
  });

  it('keeps focus on the pending login controls when a poll has no new state', async () => {
    const t = await toSignIn(setupState({ providers: [provider('codex', { signedIn: false, authState: 'logged_out' })] }), {
      setupSignIn: async () => ({ opened: true, command: 'codex login', host: 'chatgpt.com' }),
      setupProbe: async () => provider('codex', { signedIn: false, authState: 'logged_out' }),
    });
    t.button('Sign In…')!.click();
    await vi.advanceTimersByTimeAsync(0);
    const copy = t.button('Copy Command')!;
    copy.focus();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(document.activeElement).toBe(copy);
  });

  it('waits and turns green', async () => {
    let signedIn = false;
    const asked: string[] = [];
    const t = await toSignIn(setupState({ providers: [provider('claude-code', { plan: 'max' }), provider('codex', { signedIn: false }), missing('antigravity')] }), {
      setupSignIn: async (id) => { asked.push(id); return { opened: true, command: 'codex login', host: 'chatgpt.com' }; },
      setupProbe: async (id) => provider(id, { signedIn, plan: signedIn ? 'pro' : null }),
    });
    t.button('Back')!.click();
    [...t.el.querySelectorAll<HTMLButtonElement>('.setup-row[role="checkbox"]')][1]!.click();
    t.next().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.heading()).toBe('Sign in to your subscriptions');
    expect(t.el.textContent).toContain('Signed in with Claude Max');
    t.button('Sign In…')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toEqual(['codex']);
    expect(t.el.textContent).toContain('Waiting for you at chatgpt.com');
    expect(t.el.textContent).toContain('Terminal is running codex login');
    await vi.advanceTimersByTimeAsync(2100);
    expect(t.el.textContent).toContain('Waiting for you at chatgpt.com');
    signedIn = true;
    await vi.advanceTimersByTimeAsync(2100);
    expect(t.el.textContent).toContain('Signed in with ChatGPT Pro');
    expect(t.el.textContent).not.toContain('Waiting for you');
  });

  it('shows the command where no Terminal opens', async () => {
    const t = await toSignIn(setupState({ platform: 'linux', canOpenTerminal: false, providers: [provider('claude-code', { signedIn: false }), missing('codex'), missing('antigravity')] }), {
      setupSignIn: async () => ({ opened: false, command: 'claude auth login', host: 'claude.ai' }),
      setupProbe: async (id) => provider(id, { signedIn: false }),
      setupInstallJob: async () => { throw notFound(); },
    });
    // Claude is installed but signed out: it is the only selection, so install is skipped.
    expect(t.heading()).toBe('Sign in to your subscriptions');
    expect(t.next().disabled).toBe(true);
    t.button('Sign In…')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.el.textContent).toContain('Run claude auth login in a terminal');
    expect(t.button('Copy Command')).toBeTruthy();
    expect(t.button('Open Terminal Again')).toBeUndefined();
  });

  it('privacy sheet shows the real data folder', async () => {
    const t = await toSignIn(setupState(), {});
    t.button('How Orqestria handles your data…')!.click();
    const sheet = t.el.querySelector('.setup-sheet')!;
    expect(sheet.textContent).toContain('~/.orqestria');
    expect(sheet.textContent).toContain('There is no Orqestria server and no Orqestria account.');
    expect(sheet.textContent).toContain('each tool keeps its own login, in its own folder or the system keychain');
    expect(sheet.textContent).not.toContain('~/.claude');
    sheet.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(t.el.querySelector('.setup-sheet')).toBeNull();
  });
});

async function toProject(state: SetupState, client: Partial<OrqestriaClient>) {
  const t = await toSignIn(state, client);
  t.next().click();
  await vi.advanceTimersByTimeAsync(0);
  return t;
}

const type = (el: Element | null, value: string) => {
  const input = el as HTMLInputElement | HTMLTextAreaElement;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
};

const completion: SetupCompletion = {
  completedAt: '2026-10-19T00:00:00Z',
  cortex: 'claude-code',
  team: [
    { id: 'a1', name: 'Leo', role: 'Lead developer', provider: 'claude-code', avatarUrl: '/agents/leo.webp' },
    { id: 'a2', name: 'Nova', role: 'QA reviewer and researcher', provider: 'claude-code', avatarUrl: null },
  ],
};

describe('project', () => {
  it('new project posts the form', async () => {
    const posted: unknown[] = [];
    const t = await toProject(setupState(), {
      setupCreateProject: async (input) => { posted.push(input); return { project: { id: 'p1', name: 'Bakery Shop' } as never, briefId: 'd1', templateIds: ['laravel'] }; },
      setupComplete: async () => completion,
      updateSettings: async () => ({} as RuntimeSettings),
    });
    expect(t.heading()).toBe('Create your first project');
    expect(t.next().disabled).toBe(true);
    type(t.el.querySelector('#setup-name'), 'Bakery Shop');
    (t.el.querySelector('#setup-kind') as HTMLSelectElement).value = 'laravel';
    t.el.querySelector('#setup-kind')!.dispatchEvent(new Event('change', { bubbles: true }));
    type(t.el.querySelector('#setup-description'), 'A web shop for our bakery.');
    expect(t.el.textContent).toContain('Orqestria will create ~/Projects/bakery-shop, set up Git and save your description as the project brief.');
    t.next().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(posted).toEqual([{ mode: 'new', name: 'Bakery Shop', location: '~/Projects', description: 'A web shop for our bakery.', templateId: 'laravel' }]);
    expect(t.heading()).toBe("You're all set");
  });

  it('shows a server refusal and stays', async () => {
    const t = await toProject(setupState(), {
      setupCreateProject: async () => { throw new ApiError(409, 'conflict', 'A folder named bakery-shop already exists there and is not empty', undefined); },
    });
    type(t.el.querySelector('#setup-name'), 'Bakery Shop');
    t.next().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.heading()).toBe('Create your first project');
    expect(t.el.querySelector('.setup-error')?.textContent).toBe('A folder named bakery-shop already exists there and is not empty');
  });

  it("Choose… opens the Mac's own folder dialog, and an empty folder becomes the project folder", async () => {
    const posted: unknown[] = [];
    const starts: Array<string | undefined> = [];
    const t = await toProject(setupState(), {
      setupChooseFolder: async (start) => { starts.push(start); return { opened: true, path: '/Users/me/Code/MyApp', empty: true }; },
      setupCreateProject: async (input) => { posted.push(input); return { project: { id: 'p1', name: 'MyApp' } as never, briefId: null, templateIds: [] }; },
      setupComplete: async () => completion,
      updateSettings: async () => ({} as RuntimeSettings),
    });
    t.button('Choose…')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(starts).toEqual(['~/Projects']);
    expect((t.el.querySelector('#setup-name') as HTMLInputElement).value).toBe('MyApp');
    expect((t.el.querySelector('#setup-location') as HTMLInputElement).value).toBe('/Users/me/Code/MyApp');
    expect(t.el.textContent).toContain('Orqestria will set up Git in /Users/me/Code/MyApp.');
    t.next().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(posted).toEqual([{ mode: 'new', name: 'MyApp', location: '/Users/me/Code/MyApp', inPlace: true }]);
  });

  it('a chosen folder with things in it is where the project folder is made, and a typed name stays', async () => {
    const posted: unknown[] = [];
    const t = await toProject(setupState(), {
      setupChooseFolder: async () => ({ opened: true, path: '/Users/me/Code', empty: false }),
      setupCreateProject: async (input) => { posted.push(input); return { project: { id: 'p1', name: 'Bakery Shop' } as never, briefId: null, templateIds: [] }; },
      setupComplete: async () => completion,
      updateSettings: async () => ({} as RuntimeSettings),
    });
    type(t.el.querySelector('#setup-name'), 'Bakery Shop');
    t.button('Choose…')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect((t.el.querySelector('#setup-name') as HTMLInputElement).value).toBe('Bakery Shop');
    expect(t.el.textContent).toContain('Orqestria will create /Users/me/Code/bakery-shop and set up Git.');
    t.next().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(posted).toEqual([{ mode: 'new', name: 'Bakery Shop', location: '/Users/me/Code' }]);
  });

  it("cancelling the Mac's dialog changes nothing", async () => {
    const t = await toProject(setupState(), { setupChooseFolder: async () => ({ opened: true, path: null, empty: false }) });
    t.button('Choose…')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect((t.el.querySelector('#setup-location') as HTMLInputElement).value).toBe('~/Projects');
    expect(document.querySelector('dialog.folder-picker')).toBeNull();
  });

  it("uses Orqestria's own folder browser where the Mac's dialog cannot open", async () => {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
    const chooseFolder = vi.fn();
    const listing = { path: '/home/me', parent: '/home', drives: [], home: '/home/me', repository: false, registered: false, blocked: null, empty: false, entries: [], truncated: false };
    const t = await toProject(setupState({ platform: 'linux', canOpenTerminal: false }), { setupChooseFolder: chooseFolder, folders: async () => listing });
    t.button('Choose…')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(chooseFolder).not.toHaveBeenCalled();
    const dialog = document.querySelector('dialog.folder-picker')!;
    expect(dialog.querySelector('h2')!.textContent).toBe('Choose where the new project goes');
    expect(dialog.textContent).not.toContain('registration will be refused');
    dialog.remove();
  });

  it('existing non-Git folder needs the box', async () => {
    const t = await toProject(setupState(), {
      setupFolder: async (path) => ({ path, exists: true, empty: false, isGit: false, branch: null, commits: null, registeredProjectId: null, insideRepository: null, blocked: null, templates: [], firstCommitFiles: 128, tooLarge: false }),
    });
    t.button('Existing Folder')!.click();
    type(t.el.querySelector('#setup-folder'), '/Users/me/notes');
    t.el.querySelector('#setup-folder')!.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.el.textContent).toContain("This folder doesn't use Git yet.");
    expect(t.el.textContent).toContain('The first commit will have 128 files.');
    expect(t.next().textContent).toBe('Add Project');
    expect(t.next().disabled).toBe(false);
    (t.el.querySelector('#setup-init-git') as HTMLInputElement).click();
    expect(t.next().disabled).toBe(true);
  });

  it('describes a Git repository and its template', async () => {
    const t = await toProject(setupState(), {
      setupFolder: async (path) => ({ path, exists: true, empty: false, isGit: true, branch: 'main', commits: 1284, registeredProjectId: null, insideRepository: null, blocked: null, templates: [{ id: 'laravel', name: 'Laravel' }], firstCommitFiles: null, tooLarge: false }),
    });
    t.button('Existing Folder')!.click();
    type(t.el.querySelector('#setup-folder'), '/Users/me/crm');
    t.el.querySelector('#setup-folder')!.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.el.textContent).toContain('Git repository on branch main, 1,284 commits. It looks like a Laravel project, so its skills will be turned on.');
    expect((t.el.querySelector('#setup-existing-name') as HTMLInputElement).value).toBe('crm');
  });

  it('offers Skip when projects exist', async () => {
    const t = await toProject(setupState({ hasProjects: true }), { setupComplete: async () => completion, updateSettings: async () => ({} as RuntimeSettings) });
    expect(t.heading()).toBe('Add a project');
    t.button('Skip')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.heading()).toBe("You're all set");
    expect(t.el.textContent).toContain('Your team is ready.');
  });

  it('has auto-team checked by default on the first project and supports manual group or agent selection', async () => {
    const posted: SetupProjectInput[] = [];
    const t = await toProject(setupState(), {
      setupCreateProject: async (input) => { posted.push(input); return { project: { id: 'p1', name: 'Sales CRM' } as never, briefId: 'd1', templateIds: [] }; },
      setupComplete: async () => completion,
      updateSettings: async () => ({} as RuntimeSettings),
    });
    const autoBox = t.el.querySelector<HTMLInputElement>('#pt-auto-team')!;
    expect(autoBox.checked).toBe(true);
    type(t.el.querySelector('#setup-name'), 'Sales CRM');
    type(t.el.querySelector('#setup-description'), 'Customer pipeline and sales CRM.');
    // The brief's words choose no team; the project kind does.
    expect(t.el.querySelector('.pt-auto__recommended')?.textContent).toBe('Recommended team: Web app developers');
    (t.el.querySelector('#setup-kind') as HTMLSelectElement).value = 'website';
    t.el.querySelector('#setup-kind')!.dispatchEvent(new Event('change', { bubbles: true }));
    expect(t.el.querySelector('.pt-auto__recommended')?.textContent).toBe('Recommended team: Website builders');

    // Uncheck auto-select and pick Mobile app developers in Simple mode as well.
    autoBox.checked = false;
    autoBox.dispatchEvent(new Event('change'));
    expect(t.el.querySelector('[data-preset-id="website"]')?.getAttribute('aria-checked')).toBe('true');
    t.el.querySelector<HTMLButtonElement>('[data-preset-id="mobile"]')!.click();
    expect(t.el.querySelector('[data-preset-id="mobile"]')?.getAttribute('aria-checked')).toBe('true');

    t.next().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(posted).toHaveLength(1);
    expect(posted[0]?.agentIds).toEqual(expect.arrayContaining(['clara', 'lexa', 'finn', 'mira', 'orion', 'leo']));
  });
});

describe('ready', () => {
  it('shows the team and finishes', async () => {
    let completes = 0;
    const t = await toProject(setupState(), {
      setupCreateProject: async () => ({ project: { id: 'p1', name: 'Bakery Shop' } as never, briefId: 'd1', templateIds: [] }),
      setupComplete: async () => { completes++; return completion; },
      updateSettings: async () => ({} as RuntimeSettings),
    });
    type(t.el.querySelector('#setup-name'), 'Bakery Shop');
    type(t.el.querySelector('#setup-description'), 'A web shop.');
    t.next().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(completes).toBe(1);
    expect(t.el.textContent).toContain('Bakery Shop is ready. Your team is waiting in the Agent Hub.');
    expect(t.el.textContent).toContain('Cortex');
    // Each member shows its role and its CLI; nothing says it was moved.
    const rows = [...t.el.querySelectorAll('.setup-row')].map((row) => [row.querySelector('.setup-row__title')?.textContent, row.querySelector('.setup-row__sub')?.textContent]);
    expect(rows).toContainEqual(['Leo', 'Lead developer']);
    expect(rows).toContainEqual(['Nova', 'QA reviewer and researcher']);
    const avatars = [...t.el.querySelectorAll('.setup-ava')];
    expect(avatars[0]?.querySelector('img')?.getAttribute('src')).toBe('/agents/leo.webp');
    expect(avatars[1]?.textContent).toBe('N');
    expect(t.el.textContent).not.toContain("isn't connected");
    expect(t.button('Back')?.hidden ?? true).toBe(true);
    t.button('Open Agent Hub')!.click();
    expect(t.finished).toEqual([{ projectId: 'p1', draft: "This is the original project request:\n\nA web shop.\n\nAssess the foundation first, then continue with the next authorized step. Preserve the scope and implementation mandate above; if only a plan was requested, prepare the plan and ask before implementation." }]);
    expect(t.el.isConnected).toBe(false);
  });
});

describe('stacking', () => {
  it('sits above the app chrome: sidebar, topbar, menus and panels', () => {
    const dir = join(__dirname, '../src');
    const zOf = (css: string, selector: string) => Number(new RegExp(`${selector.replace('.', '\\.')} \\{[^}]*?z-index: (\\d+)`).exec(css)?.[1]);
    const setupZ = zOf(readFileSync(join(dir, 'setup.css'), 'utf8'), '.setup');
    // Drag ghosts, drop zones and the agent cursor layer (9999 and above) only appear while dragging or while agents work.
    const chrome = readdirSync(dir).filter((f) => f.endsWith('.css') && f !== 'setup.css')
      .flatMap((f) => [...readFileSync(join(dir, f), 'utf8').matchAll(/z-index: ?(\d+)/g)].map((m) => Number(m[1])))
      .filter((z) => z < 9999);
    expect(setupZ).toBeGreaterThan(Math.max(...chrome));
  });
});

// ---------------------------------------------------------------- review fixes

const folder = (path: string, over: Partial<import('../src/client/api').SetupFolderInfo> = {}) => ({
  path, exists: true, empty: false, isGit: true, branch: 'main', commits: 3, registeredProjectId: null, insideRepository: null, blocked: null, templates: [], firstCommitFiles: null, tooLarge: false, ...over,
});

describe('review fixes: install', () => {
  it('picks the running install up again after Back', async () => {
    const server = installServer();
    const t = await toInstall(setupState({ providers: [missing('claude-code'), missing('codex'), missing('antigravity')] }), server.client);
    t.next().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.started).toEqual(['claude-code']);
    t.button('Back')!.click();
    t.next().click();
    await vi.advanceTimersByTimeAsync(0);
    server.jobs['claude-code'] = job('claude-code', { state: 'succeeded', exitCode: 0 });
    await vi.advanceTimersByTimeAsync(600);
    expect(t.el.textContent).toContain('Installed, version 9.9.9');
    expect(t.next().textContent).toBe('Install');
    expect(t.next().disabled).toBe(false);
  });

  it('a double click on Install starts one installer at a time', async () => {
    const server = installServer();
    const t = await toInstall(setupState({ providers: [missing('claude-code'), missing('codex'), missing('antigravity')] }), server.client);
    const install = t.next();
    install.click();
    install.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.started).toEqual(['claude-code']);
    expect(t.next().textContent).toBe('Installing…');
    expect(t.next().disabled).toBe(true);
  });

  it('keeps the progress bar and the log in place while an install runs', async () => {
    const server = installServer();
    const t = await toInstall(setupState({ providers: [missing('claude-code'), missing('codex'), missing('antigravity')] }), server.client);
    t.next().click();
    await vi.advanceTimersByTimeAsync(0);
    t.button('Show Details')!.click();
    const bar = t.el.querySelector('.setup-bar');
    const log = t.el.querySelector('.setup-log');
    server.jobs['claude-code'] = job('claude-code', { lines: ['installing claude-code', 'downloading'] });
    await vi.advanceTimersByTimeAsync(600);
    expect(t.el.querySelector('.setup-bar')).toBe(bar);
    expect(t.el.querySelector('.setup-log')).toBe(log);
    expect(log?.textContent).toContain('downloading');
  });
});

describe('review fixes: existing folder', () => {
  it('editing the folder after a check waits for the new folder', async () => {
    const t = await toProject(setupState(), { setupFolder: async (path) => folder(path) });
    t.button('Existing Folder')!.click();
    type(t.el.querySelector('#setup-folder'), '/Users/me/a');
    t.el.querySelector('#setup-folder')!.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.next().disabled).toBe(false);
    type(t.el.querySelector('#setup-folder'), '/Users/me/b');
    expect(t.next().disabled).toBe(true);
    expect(t.el.textContent).not.toContain('Git repository on branch');
  });

  it('offers the enclosing repository for a subfolder', async () => {
    const t = await toProject(setupState(), {
      setupFolder: async (path) => (path === '/Users/me/mono'
        ? folder(path, { commits: 10 })
        : folder(path, { isGit: false, branch: null, commits: null, insideRepository: '/Users/me/mono' })),
    });
    t.button('Existing Folder')!.click();
    type(t.el.querySelector('#setup-folder'), '/Users/me/mono/apps/web');
    t.el.querySelector('#setup-folder')!.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.el.textContent).toContain('This folder is inside the Git repository at /Users/me/mono.');
    expect(t.next().disabled).toBe(true);
    t.button('Use the Repository')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.el.textContent).toContain('Git repository on branch main, 10 commits.');
    expect((t.el.querySelector('#setup-folder') as HTMLInputElement).value).toBe('/Users/me/mono');
  });

  it('says why a folder cannot be a project', async () => {
    const blocked = "This folder contains Orqestria's own data folder. Choose a project folder inside it instead.";
    const t = await toProject(setupState(), { setupFolder: async (path) => folder(path, { isGit: false, blocked }) });
    t.button('Existing Folder')!.click();
    type(t.el.querySelector('#setup-folder'), '/Users/me');
    t.el.querySelector('#setup-folder')!.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.el.textContent).toContain(blocked);
    expect(t.next().disabled).toBe(true);
  });
});

describe('review fixes: focus', () => {
  it('text fields show a focus ring around their row', () => {
    const css = readFileSync(join(__dirname, '../src/setup.css'), 'utf8');
    expect(css).toMatch(/\.setup-form \.setup-row:focus-within \{[^}]*box-shadow: inset 0 0 0 2px/);
  });
});

describe('first-project handoff', () => {
  it('keeps deselected installed providers paused before starting the first project without resuming selected ones', async () => {
    const pauseProvider = vi.fn(async () => ({ paused: true }));
    const setupComplete = vi.fn(async () => ({ completedAt: '2026-12-06', cortex: 'codex', team: [] }));
    const choose = vi.fn();
    const handle = openSetup({ client: { pauseProvider, setupComplete, updateSettings: async () => ({} as RuntimeSettings) } as unknown as OrqestriaClient, state: setupState(), onLater: () => {}, onFinish: () => {}, onProjectStart: choose });
    const next = () => handle.element.querySelector<HTMLButtonElement>('#setup-next')!;
    next().click();
    handle.element.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[0]!.click();
    handle.element.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[2]!.click();
    next().click(); await tick(); next().click(); await tick();
    expect(pauseProvider.mock.calls).toEqual([['claude-code', true], ['antigravity', true]]);
    expect(setupComplete).toHaveBeenCalledOnce(); expect(choose).toHaveBeenCalledOnce();
    handle.close();
  });
  it('stores which subscriptions the person has, so the header shows only those', async () => {
    const pauseProvider = vi.fn(async () => ({ paused: true }));
    const updateSettings = vi.fn(async () => ({} as RuntimeSettings));
    const setupComplete = vi.fn(async () => ({ completedAt: '2026-12-06', cortex: 'codex', team: [] }));
    const handle = openSetup({ client: { pauseProvider, updateSettings, setupComplete } as unknown as OrqestriaClient, state: setupState(), onLater: () => {}, onFinish: () => {}, onProjectStart: vi.fn() });
    const next = () => handle.element.querySelector<HTMLButtonElement>('#setup-next')!;
    next().click();
    handle.element.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[0]!.click();
    next().click(); await tick(); next().click(); await tick();
    expect(updateSettings).toHaveBeenCalledWith({ 'subscription.claude-code': false, 'subscription.codex': true, 'subscription.antigravity': true });
    handle.close();
  });
  it('finishes provider setup before opening the shared project chooser, once', async () => {
    const choose = vi.fn(() => openProjectStart({} as OrqestriaClient, () => {})), finish = vi.fn();
    let complete!: (value: SetupCompletion) => void;
    const setupComplete = vi.fn(() => new Promise<SetupCompletion>(resolve => { complete = resolve; }));
    const handle = openSetup({ client: { setupComplete, updateSettings: async () => ({} as RuntimeSettings) } as unknown as OrqestriaClient, state: setupState(), onLater: () => {}, onFinish: finish, onProjectStart: choose });
    const next = () => handle.element.querySelector<HTMLButtonElement>('#setup-next')!;
    next().click(); next().click(); await tick();
    next().click(); next().click();
    expect(setupComplete).toHaveBeenCalledTimes(1); expect(choose).not.toHaveBeenCalled();
    complete({ completedAt: '2026-11-01', cortex: 'codex', team: [] }); await tick();
    expect(choose).toHaveBeenCalledTimes(1); expect(finish).not.toHaveBeenCalled();
    expect(document.body.contains(handle.element)).toBe(false);
    expect(document.querySelectorAll('#project-start .project-start__choice')).toHaveLength(4);
    expect(document.querySelector('#project-dialog')).toBeNull(); handle.close();
  });
  it('keeps setup open on completion failure and allows retry without showing the old project form', async () => {
    const choose = vi.fn();
    const setupComplete = vi.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValue({ completedAt: '2026-11-01', cortex: 'codex', team: [] });
    const handle = openSetup({ client: { setupComplete, updateSettings: async () => ({} as RuntimeSettings) } as unknown as OrqestriaClient, state: setupState(), onLater: () => {}, onFinish: () => {}, onProjectStart: choose });
    const next = () => handle.element.querySelector<HTMLButtonElement>('#setup-next')!;
    next().click(); next().click(); await tick(); next().click(); await tick();
    expect(choose).not.toHaveBeenCalled(); expect(handle.element.textContent).toContain('Offline');
    expect(handle.element.querySelector('#setup-name')).toBeNull();
    next().click(); await tick(); expect(choose).toHaveBeenCalledTimes(1); handle.close();
  });
});

// ---------------------------------------------------------------- Windows

const POWERSHELL: Record<SetupProviderState['id'], string> = {
  'claude-code': 'irm https://claude.ai/install.ps1 | iex',
  codex: 'irm https://chatgpt.com/codex/install.ps1 | iex',
  antigravity: 'irm https://antigravity.google/cli/install.ps1 | iex',
};
const winProvider = (id: SetupProviderState['id'], over: Partial<SetupProviderState> = {}) => provider(id, { installCommand: POWERSHELL[id], ...over });
const winState = (over: Partial<SetupState> = {}) => setupState({
  platform: 'win32',
  canOpenTerminal: true,
  dataDir: '~\\.orqestria',
  projectsDir: 'C:\\Users\\me\\Projects',
  providers: [winProvider('claude-code'), winProvider('codex'), winProvider('antigravity')],
  ...over,
});
const noGit = { found: false, version: null, ok: false };

describe('on Windows', () => {
  it('Windows texts say PC and explain the confinement', async () => {
    // Welcome.
    const t = open(winState());
    expect(t.el.textContent).toContain('right here on your PC.');
    expect(t.el.textContent).not.toMatch(/Mac|this computer/);
    t.button('Get Started')!.click();
    t.next().click();
    await tick();
    expect(t.heading()).toBe('Sign in to your subscriptions');
    // The short privacy line under the sign-in list.
    const short = t.el.querySelector('.setup-privacy')!.textContent!;
    expect(short).toContain('Orqestria runs only on your PC.');
    expect(short).toContain('the way you would in a terminal');
    expect(short).not.toMatch(/Mac|Terminal/);
    // The privacy sheet: where it runs, where the code stays, and what protects the project.
    t.button('How Orqestria handles your data…')!.click();
    const sheet = t.el.querySelector('.setup-sheet')!;
    expect(sheet.textContent).toContain('Everything runs on your PC.');
    expect(sheet.textContent).toContain('~\\.orqestria on this PC');
    expect(sheet.textContent).not.toMatch(/Mac|this computer|Terminal/);
    expect(sheet.textContent).toContain('the way you would in a terminal');
    expect(sheet.textContent).toContain('Your project is checked, not locked.');
    expect(sheet.textContent).toContain('Codex runs in its own Windows sandbox.');
    expect(sheet.textContent).toContain('Claude Code has no sandbox on Windows');
    expect(sheet.textContent).toContain("can't confirm that Antigravity's sandbox works there");
    // The copy is not offered as the remedy for the missing sandbox: the check is.
    expect(sheet.textContent).toContain('Every agent works in its own copy of your project, but without a sandbox it can change files anywhere you can, your own project folder included. So before and after each run that may change files, Orqestria compares your own project folder');
    expect(sheet.textContent).toContain('even something you edited yourself, the task stops and waits for your approval');
    expect(sheet.textContent).toContain('never undoes or blocks a change');
    expect(sheet.textContent).toContain("doesn't watch files that Git ignores");
    expect(sheet.textContent).toContain('the rest of your disk');
    expect(sheet.textContent).toContain("A run isn't checked afterwards if Orqestria is closed during it.");
    // The folder is shown as code, as on the Mac.
    expect([...sheet.querySelectorAll('code')].map((c) => c.textContent)).toContain('~\\.orqestria');
  });

  it('keeps the Mac and Linux privacy sheet without the confinement paragraph', async () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const t = await toSignIn(setupState({ platform }), {});
      t.button('How Orqestria handles your data…')!.click();
      const text = t.el.querySelector('.setup-sheet')!.textContent!;
      expect(text).not.toContain('sandbox');
      expect(text).not.toContain('checked, not locked');
      t.handle.close();
    }
  });

  it('says This PC on the install screen', async () => {
    const server = installServer();
    const missingWin = (id: SetupProviderState['id']) => winProvider(id, { installed: false, signedIn: false, version: null });
    const t = await toInstall(winState({ providers: [missingWin('claude-code'), missingWin('codex'), missingWin('antigravity')] }), server.client);
    expect(t.heading()).toBe('Install the tools');
    expect(t.el.querySelector('.setup-note')?.textContent).toBe('This PC has Node 24.3.0 and Git 2.45.1.');
    expect(t.el.textContent).toContain('irm https://claude.ai/install.ps1 | iex');
    t.handle.close();
    const t2 = await toInstall(winState({ git: noGit, providers: [missingWin('claude-code'), missingWin('codex'), missingWin('antigravity')] }), {
      ...server.client, setupState: async () => winState({ git: noGit }),
    });
    expect(t2.el.querySelector('.setup-note')?.textContent).toBe('This PC has Node 24.3.0. Git was not found.');
  });

  it('the Git row offers Install… and Download Page on Windows', async () => {
    let gitInstalls = 0;
    let gitOk = false;
    let states = 0;
    const server = installServer();
    const client = {
      ...server.client,
      setupInstallGit: async () => { gitInstalls++; return { started: true }; },
      setupState: async () => { states++; return winState({ git: gitOk ? { found: true, version: '2.47.1', ok: true } : noGit }); },
    };
    const t = await toInstall(winState({ git: noGit }), client);
    expect(t.heading()).toBe('Install the tools');
    const row = t.el.querySelector('.setup-row')!;
    expect(row.querySelector('.setup-row__title')?.textContent).toBe('Git');
    expect(row.textContent).toContain('Git installs through winget, which comes with Windows.');
    expect(row.textContent).not.toContain('Apple');
    expect(row.textContent).not.toContain('apt');
    expect(t.next().disabled).toBe(true);
    // Download Page opens the vendor's page in a new tab.
    const download = [...row.querySelectorAll('a')].find((a) => a.textContent === 'Download Page')!;
    expect(download.getAttribute('href')).toBe('https://git-scm.com/download/win');
    expect(download.getAttribute('target')).toBe('_blank');
    expect(download.getAttribute('rel')).toBe('noopener noreferrer');
    // Check Again asks the server and carries on once Git is there.
    t.button('Check Again')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toBe(1);
    expect(t.next().disabled).toBe(true);
    // Install… runs winget (one request), then waits and polls like the Mac does.
    t.button('Install…')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(gitInstalls).toBe(1);
    expect(t.el.textContent).toContain('Finish the installation in the window that opened, then come back.');
    expect(t.button('Install…')).toBeUndefined();
    expect(t.button('Check Again')).toBeTruthy();
    expect([...t.el.querySelectorAll('a')].some((a) => a.textContent === 'Download Page')).toBe(true);
    gitOk = true;
    await vi.advanceTimersByTimeAsync(5100);
    expect(t.el.querySelector('.setup-row__title')?.textContent).not.toBe('Git');
    expect(t.next().textContent).toBe('Continue');
    expect(t.next().disabled).toBe(false);
  });

  it('Check Again gives Install… back when Git is still missing, and stops waiting by itself', async () => {
    let gitInstalls = 0;
    let states = 0;
    const server = installServer();
    const client = {
      ...server.client,
      setupInstallGit: async () => { gitInstalls++; return { started: true }; },
      setupState: async () => { states++; return winState({ git: noGit }); },
    };
    const t = await toInstall(winState({ git: noGit }), client);
    t.button('Install…')!.click();
    await vi.advanceTimersByTimeAsync(0);
    // The window was closed, Windows' permission question declined, or winget is not there: only waiting is left.
    expect(t.button('Install…')).toBeUndefined();
    expect(t.el.textContent).toContain('Finish the installation in the window that opened');
    t.button('Check Again')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toBe(1);
    expect(t.button('Install…')).toBeTruthy();
    expect(t.el.textContent).not.toContain('Finish the installation');
    expect(t.el.textContent).toContain('Git installs through winget');
    // The old waiting no longer polls; nothing asks until Install… is used again.
    await vi.advanceTimersByTimeAsync(11_000);
    expect(states).toBe(1);
    t.button('Install…')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(gitInstalls).toBe(2);
    await vi.advanceTimersByTimeAsync(5100);
    expect(states).toBe(2);
    await vi.advanceTimersByTimeAsync(5100);
    expect(states).toBe(3);
  });

  it('does not start the Git polling on another screen when Install… answers after the person left', async () => {
    let states = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const server = installServer();
    const client = {
      ...server.client,
      setupInstallGit: async () => { await gate; return { started: true }; },
      setupState: async () => { states++; return winState({ git: noGit }); },
    };
    const t = await toInstall(winState({ git: noGit }), client);
    t.button('Install…')!.click();
    await vi.advanceTimersByTimeAsync(0);
    t.button('Back')!.click();
    release();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(states).toBe(0);
    // The wait for winget is still known, and the install screen picks it up again.
    t.next().click();
    await vi.advanceTimersByTimeAsync(5100);
    expect(states).toBe(1);
  });

  it('stops polling for Git when the person leaves the screen while a check is in flight', async () => {
    let states = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const server = installServer();
    const client = {
      ...server.client,
      setupInstallGit: async () => ({ started: true }),
      setupState: async () => { states++; if (states === 1) await gate; return winState({ git: noGit }); },
    };
    const t = await toInstall(winState({ git: noGit }), client);
    t.button('Install…')!.click();
    await vi.advanceTimersByTimeAsync(5100);
    expect(states).toBe(1);
    t.button('Back')!.click();
    release();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(states).toBe(1);
    // Coming back to the screen picks the wait for winget up again.
    t.next().click();
    await vi.advanceTimersByTimeAsync(5100);
    expect(states).toBe(2);
  });

  it('keeps the Git row offering the download when winget could not be started', async () => {
    const server = installServer();
    const t = await toInstall(winState({ git: noGit }), { ...server.client, setupInstallGit: async () => ({ started: false }), setupState: async () => winState({ git: noGit }) });
    t.button('Install…')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.el.querySelector('.setup-row__sub--error')?.textContent).toBe('The install failed.');
    expect(t.el.textContent).not.toContain('Finish the installation');
    expect([...t.el.querySelectorAll('a')].some((a) => a.textContent === 'Download Page')).toBe(true);
    expect(t.button('Install…')).toBeTruthy();
  });

  it('says a new window runs the sign-in, and offers to open it again', async () => {
    const asked: string[] = [];
    const t = await toSignIn(winState({ providers: [winProvider('claude-code', { signedIn: false }), missing('codex'), missing('antigravity')] }), {
      setupSignIn: async (id) => { asked.push(id); return { opened: true, command: 'claude auth login', host: 'claude.ai' }; },
      setupProbe: async (id) => winProvider(id, { signedIn: false }),
    });
    t.button('Sign In…')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.el.textContent).toContain('A new window is running claude auth login. Sign in at claude.ai');
    expect(t.el.textContent).toContain('If the browser gives you a code, paste it into the terminal when prompted.');
    expect(t.el.textContent).not.toContain('Terminal');
    expect(t.el.querySelector('.setup-more code')?.textContent).toBe('claude auth login');
    t.button('Open Window Again')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toEqual(['claude-code', 'claude-code']);
  });

  it('does not offer to open the window again when the sign-in could not be opened at all', async () => {
    const t = await toSignIn(winState({ providers: [winProvider('claude-code', { signedIn: false }), missing('codex'), missing('antigravity')] }), {
      setupSignIn: async () => ({ opened: false, command: 'claude auth login', host: 'claude.ai' }),
      setupProbe: async (id) => winProvider(id, { signedIn: false }),
    });
    t.button('Sign In…')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.el.textContent).toContain('Run claude auth login in a terminal');
    expect(t.button('Copy Command')).toBeTruthy();
    expect(t.button('Open Window Again')).toBeUndefined();
    expect(t.button('Open Terminal Again')).toBeUndefined();
  });

  it('names an existing folder after its last part, whichever separator the path uses', async () => {
    const t = await toProject(winState(), {
      setupFolder: async (path) => folder(path),
    });
    t.button('Existing Folder')!.click();
    type(t.el.querySelector('#setup-folder'), 'C:\\Users\\me\\Code\\crm');
    t.el.querySelector('#setup-folder')!.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect((t.el.querySelector('#setup-existing-name') as HTMLInputElement).value).toBe('crm');
  });
});

describe('project paths on Windows', () => {
  const changeFolder = async (t: Awaited<ReturnType<typeof toProject>>, path: string) => {
    type(t.el.querySelector('#setup-folder'), path);
    t.el.querySelector('#setup-folder')!.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    return (t.el.querySelector('#setup-existing-name') as HTMLInputElement).value;
  };

  it('names a project from a Windows folder path', async () => {
    const t = await toProject(winState(), { setupFolder: async (path) => folder(path) });
    t.button('Existing Folder')!.click();
    expect(await changeFolder(t, 'C:\\Users\\me\\Code\\crm')).toBe('crm');
    // The other slash, a trailing one, and a network share name it the same way.
    expect(await changeFolder(t, 'C:/Users/me/Code/shop/')).toBe('shop');
    expect(await changeFolder(t, '\\\\fileserver\\share\\Code\\webshop\\')).toBe('webshop');
    // A name the person typed is theirs: the next folder does not replace it.
    type(t.el.querySelector('#setup-existing-name'), 'My Shop');
    expect(await changeFolder(t, 'D:\\Work\\bakery')).toBe('My Shop');
  });

  it('names a project from a POSIX folder after its last part, a backslash in the name included', async () => {
    const t = await toProject(setupState(), { setupFolder: async (path) => folder(path) });
    t.button('Existing Folder')!.click();
    expect(await changeFolder(t, '/Users/me/Code/crm/')).toBe('crm');
    expect(await changeFolder(t, '/Users/me/Code/a\\b')).toBe('a\\b');
  });

  it('starts the new project in the home folder with the Windows separator, and shows the folder the same way', async () => {
    const posted: unknown[] = [];
    const t = await toProject(winState(), {
      setupCreateProject: async (input) => { posted.push(input); return { project: { id: 'p1', name: 'Bakery Shop' } as never, briefId: null, templateIds: [] }; },
      setupComplete: async () => completion,
      updateSettings: async () => ({} as RuntimeSettings),
    });
    expect((t.el.querySelector('#setup-location') as HTMLInputElement).value).toBe('~\\Projects');
    type(t.el.querySelector('#setup-name'), 'Bakery Shop');
    expect(t.el.textContent).toContain('Orqestria will create ~\\Projects\\bakery-shop and set up Git.');
    // Either slash may be typed, and a trailing one is not doubled; the preview shows the Windows way.
    type(t.el.querySelector('#setup-location'), 'C:/Users/me/Work/');
    expect(t.el.textContent).toContain('Orqestria will create C:\\Users\\me\\Work\\bakery-shop and set up Git.');
    type(t.el.querySelector('#setup-location'), '\\\\fileserver\\share\\');
    expect(t.el.textContent).toContain('Orqestria will create \\\\fileserver\\share\\bakery-shop and set up Git.');
    type(t.el.querySelector('#setup-location'), '~/Code');
    expect(t.el.textContent).toContain('Orqestria will create ~\\Code\\bakery-shop and set up Git.');
    t.next().click();
    await vi.advanceTimersByTimeAsync(0);
    // The runtime reads either slash and expands `~\` on Windows: the location goes as it was typed.
    expect(posted).toEqual([{ mode: 'new', name: 'Bakery Shop', location: '~/Code' }]);
  });

  it('keeps the macOS and Linux folder with forward slashes', async () => {
    const t = await toProject(setupState(), {});
    expect((t.el.querySelector('#setup-location') as HTMLInputElement).value).toBe('~/Projects');
    type(t.el.querySelector('#setup-name'), 'Bakery Shop');
    type(t.el.querySelector('#setup-location'), '/Users/me/Work/');
    expect(t.el.textContent).toContain('Orqestria will create /Users/me/Work/bakery-shop and set up Git.');
    // A Windows-looking location is not rewritten where it makes no sense to.
    type(t.el.querySelector('#setup-location'), 'C:\\Work');
    expect(t.el.textContent).toContain('Orqestria will create C:\\Work/bakery-shop and set up Git.');
  });

  it('opens the folder picker at an absolute Windows location, and at home for a relative one', async () => {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
    const asked: Array<string | undefined> = [];
    const folders = async (path?: string) => {
      asked.push(path);
      return { path: path ?? 'C:\\Users\\me', parent: 'C:\\Users', drives: [], home: 'C:\\Users\\me', repository: false, registered: false, blocked: null, empty: false, entries: [], truncated: false };
    };
    const t = await toProject(winState(), { folders: folders as never });
    const choose = () => t.button('Choose…')!;
    const closePicker = async () => {
      [...document.querySelectorAll('dialog.folder-picker button')].find((b) => b.textContent === 'Cancel')!.dispatchEvent(new Event('click'));
      await vi.advanceTimersByTimeAsync(0);
    };
    choose().click();
    await vi.advanceTimersByTimeAsync(0);
    await closePicker();
    type(t.el.querySelector('#setup-location'), 'D:\\Work');
    choose().click();
    await vi.advanceTimersByTimeAsync(0);
    await closePicker();
    type(t.el.querySelector('#setup-location'), '\\\\fileserver\\share');
    choose().click();
    await vi.advanceTimersByTimeAsync(0);
    await closePicker();
    type(t.el.querySelector('#setup-location'), 'C:/Work');
    choose().click();
    await vi.advanceTimersByTimeAsync(0);
    await closePicker();
    expect(asked).toEqual([undefined, 'D:\\Work', '\\\\fileserver\\share', 'C:/Work']);
    document.querySelectorAll('dialog').forEach((d) => d.remove());
  });

  it('suggests an example folder with the Windows separator', async () => {
    const win = await toProject(winState(), {});
    win.button('Existing Folder')!.click();
    expect((win.el.querySelector('#setup-folder') as HTMLInputElement).placeholder).toBe('~\\Code\\my-app');
    document.body.replaceChildren();
    const mac = await toProject(setupState(), {});
    mac.button('Existing Folder')!.click();
    expect((mac.el.querySelector('#setup-folder') as HTMLInputElement).placeholder).toBe('~/Code/my-app');
  });
});

describe('the System page on Windows', () => {
  const info = (platform: string): SystemInfo => ({
    version: '0.5.0', versionLabel: '0.5.0', commit: null, node: 'v24.11.1', platform, uptimeSeconds: 7200, home: 'C:\\Users\\me\\.orqestria', dbBytes: 2_000_000,
    integrity: { checkedAt: new Date().toISOString(), result: 'ok' }, backups: [], backend: 'cli', providers: [],
    settings: { 'quota.holdPercent': 95, 'quota.softPercent': 80, 'providers.maxConcurrent': 3, 'backups.intervalHours': 24, 'backups.keep': 7, 'load.cpuPercent': 85, 'load.ramPercent': 90, 'load.maxAgentsWhenBusy': 1 },
  });
  const render = async (platform: string) => {
    const root = document.createElement('div');
    await renderSystemPage(root, { system: async () => info(platform), systemLoad: async () => { throw new Error('none'); }, modelLevels: async () => { throw new Error('none'); }, updates: async () => { throw new Error('none'); } } as unknown as OrqestriaClient);
    return root;
  };

  it('shows what protects the project on win32', async () => {
    const note = (await render('win32-x64')).querySelector('.sys-windows-note')!;
    expect(note.textContent).toBe("On Windows, Codex runs in its own sandbox, Claude Code has none, and whether Antigravity's sandbox works there can't be confirmed. Orqestria compares your project folder before and after each run that may change files, and stops the task for your approval if anything changed. It doesn't undo or block changes, and it doesn't watch files Git ignores or the rest of your disk. A run isn't checked afterwards if Orqestria is closed during it.");
  });

  it('shows nothing about it on macOS and Linux', async () => {
    expect((await render('darwin-arm64')).querySelector('.sys-windows-note')).toBeNull();
    expect((await render('linux-x64')).querySelector('.sys-windows-note')).toBeNull();
  });
});

describe('the development environment in setup', () => {
  it('is never offered or installed by the setup assistant', async () => {
    vi.useFakeTimers();
    const client = { setupEnvironment: vi.fn(), setupEnvironmentInstall: vi.fn() };
    // Git is missing, so the install screen opens: the environment still has no row there.
    const t = open(setupState({ git: { found: false, version: null, ok: false } }), client);
    t.button('Get Started')!.click();
    t.next().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.heading()).toBe('Install the tools');
    expect(t.el.textContent).not.toContain(m.setup_environment_title());
    expect(client.setupEnvironment).not.toHaveBeenCalled();
    expect(client.setupEnvironmentInstall).not.toHaveBeenCalled();
  });
});

describe('the welcome says which edition this is', () => {
  const welcome = (community?: boolean) => openSetup({
    client: {} as OrqestriaClient, state: { completedAt: null, hasProjects: false, platform: 'darwin' },
    onFinish: vi.fn(), onLater: vi.fn(), ...(community === undefined ? {} : { community }),
  });

  it('calls it free on the community edition, and stays quiet for a paid plan', () => {
    expect(welcome(true).element.textContent).toContain('Free community edition');
    expect(welcome(false).element.textContent).not.toContain('Free community edition');
    expect(welcome().element.textContent).not.toContain('Free community edition');
  });
});

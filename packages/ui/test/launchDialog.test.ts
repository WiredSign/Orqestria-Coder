import { m, overwriteGetLocale } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderLaunchRecipeProposal } from '../app/hubLaunchProposal';
import { openLaunchDialog } from '../app/launchDialog';
import { LogBuffer } from '../app/launchTerminal';
import { PendingTabs } from '../app/pendingTabs';
import {
  ApiError,
  type ChatMessage,
  type EnvironmentView,
  type LaunchOverview,
  type LaunchPlan,
  type LaunchTargetRef,
  type LaunchTargetView,
  type OrqestriaClient,
  type PlanService,
  type PlanStep,
  type ServerEvent,
} from '../src/client/api';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  for (let i = 0; i < 5; i++) await tick();
};

const TASK = 'a1b2c3d4-0000-4000-8000-000000000001';
const OLD_TASK = 'e5f6a7b8-0000-4000-8000-000000000002';
const TASK_REF: LaunchTargetRef = { kind: 'task', workItemId: TASK };
const MAIN_REF: LaunchTargetRef = { kind: 'main' };

const taskTarget: LaunchTargetView = { kind: 'task', workItemId: TASK, title: 'Add CSV export to campaign report', state: 'waiting_approval', finishedAt: '2026-10-19T09:30:00.000Z', environmentId: null };
const oldTarget: LaunchTargetView = { kind: 'task', workItemId: OLD_TASK, title: 'Fix the login redirect', state: 'done', finishedAt: '2026-10-18T16:00:00.000Z', environmentId: null };
const mainTarget: LaunchTargetView = { kind: 'main', branch: 'main', environmentId: null };

type Plan = LaunchPlan & { digest: string };

const step = (id: string, label: string, over: Partial<PlanStep> = {}): PlanStep => ({
  id, label, reason: '', on: true, toggle: true, changedByTask: false, action: { type: 'run', argv: [id] }, ...over,
});
const service = (id: string, over: Partial<PlanService> = {}): PlanService => ({
  id, label: id, argv: [id], kind: 'other', on: true, toggle: false, reason: null, changedByTask: false, ready: undefined, ...over,
});

const taskPlan = (): Plan => ({
  target: TASK_REF,
  title: 'Add CSV export to campaign report',
  cwd: '/home/me/.orqestria/worktrees/ct/t-482',
  branch: 'orq/t-482-csv-export',
  aheadOfMain: 3,
  ports: { app: 4412, vite: 5212 },
  url: 'http://localhost:4412',
  recipeSource: 'repo',
  database: { mode: 'copy', migrations: ['2026_10_18_create_export_jobs_table.php'], copyName: 'contenttrail_ta1b2c3d4', recreate: false },
  checks: [
    { id: 'clean', label: 'Working tree clean', ok: true },
    { id: 'ports', label: 'Ports 4412, 5212 free', ok: true },
  ],
  steps: [
    step('env', '.env from the main repo', { toggle: false, reason: 'APP_URL → :4412', action: { type: 'write-env', overrides: { APP_URL: 'http://localhost:4412' } } }),
    step('composer', 'composer install', { reason: 'composer.lock changed' }),
    step('npm', 'npm ci', { on: false, reason: 'package-lock.json unchanged' }),
    step('db-copy', 'Own database copy', { reason: '1 new migration: own database copy', action: { type: 'copy-db', recreate: false } }),
    step('migrate', 'php artisan migrate', { changedByTask: true, reason: 'The branch adds migrations' }),
  ],
  services: [
    service('serve', { kind: 'web' }),
    service('vite'),
    service('queue', { kind: 'queue' }),
    service('scheduler', { kind: 'scheduler', on: false, toggle: true, changedByTask: true, reason: 'Off in task mode' }),
  ],
  lines: [
    '# runs in /home/me/.orqestria/worktrees/ct/t-482',
    '1  write .env',
    '▶ php artisan serve --port=4412',
    '→ open http://localhost:4412 in a new tab',
  ],
  warnings: ['This environment uses the main .env’s live third-party keys.'],
  blockers: [],
  alreadyServing: false,
  missingPrograms: [],
  digest: 'unused',
});

const mainPlan = (): Plan => ({
  ...taskPlan(),
  target: MAIN_REF,
  title: 'ContentTrail',
  cwd: '/home/me/ct',
  branch: 'feature/x',
  aheadOfMain: null,
  ports: { app: 8000 },
  url: 'http://localhost:8000',
  database: { mode: 'shared', migrations: [], copyName: null, recreate: false },
  checks: [],
  steps: [
    step('checkout', 'Switch to main', { on: false, reason: 'Your checkout is on feature/x, not on main', action: { type: 'git-checkout', branch: 'main' } }),
    step('commit', 'Commit my changes', { on: false, reason: '2 changed files on feature/x', action: { type: 'git-commit' } }),
    step('stash', 'Stash my changes', { on: false, action: { type: 'git-stash' } }),
  ],
  services: [service('serve', { kind: 'web' })],
  lines: ['# runs in /home/me/ct', '# runs feature/x, not main'],
  warnings: ['Runs feature/x, not main.'],
});

/** What the server does with the choices: only switchable items change, and the digest follows them. */
function withChoices(plan: Plan, choices: Record<string, boolean>): Plan {
  const pick = <T extends { id: string; on: boolean; toggle: boolean }>(item: T): T => (item.toggle && typeof choices[item.id] === 'boolean' ? { ...item, on: choices[item.id]! } : item);
  return { ...plan, steps: plan.steps.map(pick), services: plan.services.map(pick), digest: `digest:${JSON.stringify(choices)}` };
}

const environment = (over: Partial<EnvironmentView> = {}): EnvironmentView => ({
  id: 'env-1',
  projectId: 'p1',
  workItemId: TASK,
  mode: 'task',
  state: 'preparing',
  url: null,
  ports: { app: 4412, vite: 5212 },
  steps: [
    { id: 'env', label: '.env from the main repo', status: 'done', durationMs: 120 },
    { id: 'composer', label: 'composer install', status: 'done', durationMs: 9000 },
    { id: 'npm', label: 'npm ci', status: 'skipped', durationMs: null },
    { id: 'db-copy', label: 'Own database copy', status: 'done', durationMs: 2100 },
    { id: 'migrate', label: 'php artisan migrate', status: 'running', durationMs: null },
  ],
  services: [
    { id: 'serve', label: 'serve', status: 'pending', pid: null, url: null },
    { id: 'vite', label: 'vite', status: 'pending', pid: null, url: null },
    { id: 'queue', label: 'queue', status: 'pending', pid: null, url: null },
  ],
  failedStep: null,
  error: null,
  sendBack: null,
  skippable: false,
  handedTo: null,
  database: { name: 'contenttrail_ta1b2c3d4' },
  startedAt: '2026-10-19T10:00:00.000Z',
  ...over,
});

const runningEnv = (over: Partial<EnvironmentView> = {}): EnvironmentView => environment({
  state: 'running',
  url: 'http://localhost:4412',
  steps: [
    { id: 'env', label: '.env from the main repo', status: 'done', durationMs: 120 },
    { id: 'composer', label: 'composer install', status: 'done', durationMs: 9000 },
    { id: 'npm', label: 'npm ci', status: 'skipped', durationMs: null },
    { id: 'db-copy', label: 'Own database copy', status: 'done', durationMs: 2100 },
    { id: 'migrate', label: 'php artisan migrate', status: 'done', durationMs: 800 },
  ],
  services: [
    { id: 'serve', label: 'serve', status: 'ready', pid: 81234, url: 'http://localhost:4412' },
    { id: 'vite', label: 'vite', status: 'ready', pid: 81240, url: null },
    { id: 'queue', label: 'queue', status: 'ready', pid: 81251, url: null },
  ],
  ...over,
});

const failedEnv = (over: Partial<EnvironmentView> = {}): EnvironmentView => environment({
  state: 'failed',
  failedStep: 'migrate',
  error: 'The step "migrate" failed with exit code 1',
  sendBack: 'request_changes',
  skippable: true,
  steps: [
    { id: 'env', label: '.env from the main repo', status: 'done', durationMs: 120 },
    { id: 'composer', label: 'composer install', status: 'done', durationMs: 9000 },
    { id: 'npm', label: 'npm ci', status: 'skipped', durationMs: null },
    { id: 'db-copy', label: 'Own database copy', status: 'done', durationMs: 2100 },
    { id: 'migrate', label: 'php artisan migrate', status: 'failed', durationMs: 800 },
  ],
  ...over,
});

const overviewOf = (over: Partial<LaunchOverview> = {}): LaunchOverview => ({
  targets: [taskTarget, oldTarget, mainTarget, { kind: 'remote', name: 'Staging', url: 'https://staging.example.com' }],
  environments: [],
  recipe: { source: 'repo' },
  setup: null,
  ...over,
});

const event = (type: string, payload: Record<string, unknown>): ServerEvent => ({ projectId: 'p1', type, payload, createdAt: '2026-10-19T10:00:00.000Z' });
const progress = (env: EnvironmentView) => event('launch.progress', { environment: env });
const logLines = (tab: string, lines: string[], environmentId = 'env-1') => event('launch.log', { environmentId, tab, lines });

interface SetupOptions {
  overview?: LaunchOverview;
  plan?: () => Plan;
  target?: LaunchTargetRef;
  client?: Record<string, unknown>;
  pendingTab?: boolean;
  onFixWithAgent?: (prompt: string) => void;
  onShowConversation?: (conversationId: string) => void;
}

function setup(o: SetupOptions = {}) {
  const overview = o.overview ?? overviewOf();
  const planOf = o.plan ?? taskPlan;
  const tab = { navigate: vi.fn(), close: vi.fn() };
  const pendingTab = vi.fn(() => (o.pendingTab === false ? null : tab));
  const client = {
    launchPlan: vi.fn(async (_projectId: string, _target: LaunchTargetRef, choices?: Record<string, boolean>) => withChoices(planOf(), choices ?? {})),
    launchStart: vi.fn(async () => environment()),
    launchRetry: vi.fn(async () => environment()),
    launchSkip: vi.fn(async () => environment()),
    launchStop: vi.fn(async () => environment({ state: 'stopped', startedAt: null, steps: [], services: [] })),
    launchRestart: vi.fn(async () => environment()),
    launchLog: vi.fn(async () => ({ text: '' })),
    launchSendBack: vi.fn(async () => ({ sentBack: true, message: 'Sent back to the task with this log: the agents pick it up now.' })),
    launchOverview: vi.fn(async () => overview),
    launchToolsInstall: vi.fn(async () => { throw new Error('no install in this test'); }),
    launchToolsJob: vi.fn(async () => { throw new Error('no install in this test'); }),
    request: vi.fn(async (_method: string, _url: string, _body?: unknown): Promise<unknown> => { throw new Error('no request in this test'); }),
    ...o.client,
  };
  const onEditRecipe = vi.fn();
  // The registry the Open project button owns; its own polling is covered in pendingTabs.test.ts.
  const pendingTabs = new PendingTabs({ client: client as unknown as OrqestriaClient, pollMs: 3_600_000 });
  const dialog = openLaunchDialog({ client: client as unknown as OrqestriaClient, projectId: 'p1', target: o.target ?? TASK_REF, overview, onEditRecipe, onFixWithAgent: o.onFixWithAgent, ...(o.onShowConversation ? { onShowConversation: o.onShowConversation } : {}), pendingTab, pendingTabs });
  const el = dialog.el;
  const all = <T extends Element = HTMLElement>(selector: string) => [...el.querySelectorAll<T & Element>(selector)] as T[];
  return {
    dialog,
    el,
    client,
    pendingTabs,
    /** An event of the stream, passed on as the Open project button does: the waiting tabs, then the dialog. */
    emit: (e: ServerEvent) => {
      pendingTabs.onEvent(e);
      dialog.onEvent(e);
    },
    tab,
    pendingTab,
    onEditRecipe,
    all,
    row: (id: string) => el.querySelector<HTMLElement>(`.launch__step[data-id="${id}"]`),
    switchOf: (id: string) => el.querySelector<HTMLInputElement>(`.launch__step[data-id="${id}"] input[role="switch"]`),
    footer: () => all<HTMLElement>('.launch__foot .launch__btn').map((b) => b.textContent!.trim()),
    action: (name: string) => el.querySelector<HTMLButtonElement & HTMLAnchorElement>(`.launch__foot [data-action="${name}"]`),
    tabs: () => all<HTMLElement>('[role="tab"]'),
    tabNames: () => all<HTMLElement>('[role="tab"]').map((t) => t.querySelector('.launch__tab-name')!.textContent),
    selectedTab: () => el.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'),
    panel: () => el.querySelector<HTMLElement>('[role="tabpanel"]')!,
    notes: () => el.querySelector<HTMLElement>('.launch__notes')!,
    chip: () => el.querySelector<HTMLElement>('.launch__title .launch__chip'),
  };
}

afterEach(() => {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  overwriteGetLocale(() => 'en');
  vi.useRealTimers();
});

describe('launch dialog: plan state', () => {
  it('plan state lists checks, toggles, badges and the Plan lines', async () => {
    const s = setup();
    await settle();
    expect(s.client.launchPlan).toHaveBeenCalledWith('p1', TASK_REF);
    expect(s.el.isConnected).toBe(true);
    expect(s.el.open).toBe(true);
    expect(s.el.classList.contains('cai-dialog')).toBe(true);
    expect(s.el.classList.contains('cai-dialog--wide')).toBe(true);
    expect(s.el.querySelector('.launch__title h2')!.textContent).toBe('Open project');

    // Header: the target and the mono meta line.
    const picker = s.el.querySelector<HTMLButtonElement>('.launch__picker-button')!;
    expect(picker.getAttribute('aria-haspopup')).toBe('menu');
    expect(picker.textContent).toContain('Add CSV export to campaign report');
    expect(picker.textContent).toContain('Waiting for approval');
    expect(s.el.querySelector('.launch__meta')!.textContent).toBe('orq/t-482-csv-export · 3 commits ahead of main · port 4412');

    // Checks: no switch, an "auto" mark.
    for (const id of ['clean', 'ports']) {
      expect(s.row(id)!.querySelector('input')).toBeNull();
      expect(s.row(id)!.textContent).toContain('auto');
    }
    expect(s.row('clean')!.textContent).toContain('Working tree clean');

    // Steps and services: a switch each, disabled where the plan says it cannot change.
    expect(s.switchOf('env')!.disabled).toBe(true);
    expect(s.switchOf('env')!.checked).toBe(true);
    expect(s.switchOf('composer')!.disabled).toBe(false);
    expect(s.switchOf('npm')!.checked).toBe(false);
    expect(s.switchOf('scheduler')!.checked).toBe(false);
    expect(s.switchOf('scheduler')!.disabled).toBe(false);
    expect(s.switchOf('serve')!.disabled).toBe(true);
    expect(s.switchOf('composer')!.type).toBe('checkbox');
    expect(s.row('composer')!.textContent).toContain('composer.lock changed');
    // The switch is named by its row.
    const labelId = s.switchOf('composer')!.getAttribute('aria-labelledby')!;
    expect(s.el.querySelector(`#${labelId}`)!.textContent).toBe('composer install');

    // "changed by this task" only on the items the branch changed.
    const badged = s.all<HTMLElement>('.launch__badge').map((b) => b.closest<HTMLElement>('.launch__step')!.dataset.id);
    expect(badged).toEqual(['migrate', 'scheduler']);
    expect(s.row('migrate')!.querySelector('.launch__badge')!.textContent).toBe('changed by this task');

    // The terminal: only the Plan tab, with the plan's lines.
    expect(s.el.querySelector('[role="tablist"]')).not.toBeNull();
    expect(s.tabNames()).toEqual(['Plan']);
    expect(s.selectedTab()!.getAttribute('aria-selected')).toBe('true');
    expect(s.panel().getAttribute('aria-labelledby')).toBe(s.selectedTab()!.id);
    expect(s.panel().textContent).toBe(taskPlan().lines.join('\n'));

    // Warnings above the footer, then Edit recipe, Cancel and Start & open.
    expect(s.notes().querySelector('.launch__warnings')!.textContent).toContain('live third-party keys');
    expect(s.footer()).toEqual(['Edit recipe', 'Cancel', 'Start & open']);
    expect(s.action('start')!.disabled).toBe(false);
    s.action('edit-recipe')!.click();
    expect(s.onEditRecipe).toHaveBeenCalledTimes(1);
    s.action('cancel')!.click();
    expect(s.el.isConnected).toBe(false);
  });

  it('disables Start while blockers exist and lists them', async () => {
    const s = setup({ plan: () => ({ ...taskPlan(), blockers: ['.env is not in .gitignore: writing it would change the branch', 'Port 4412 is in use'] }) });
    await settle();
    expect(s.action('start')!.disabled).toBe(true);
    const listed = [...s.notes().querySelectorAll('.launch__blockers li')].map((li) => li.textContent);
    expect(listed).toEqual(['.env is not in .gitignore: writing it would change the branch', 'Port 4412 is in use']);
    s.action('start')!.click();
    expect(s.pendingTab).not.toHaveBeenCalled();
    expect(s.client.launchStart).not.toHaveBeenCalled();
  });

  it('offers to install the missing programs it knows, then checks the plan again', async () => {
    const missing = (): Plan => ({ ...taskPlan(), missingPrograms: [{ binary: 'composer', tool: 'php' }, { binary: 'python3', tool: null }], blockers: ['Install the missing programs first: composer.'] });
    let polls = 0;
    const job = (state: string) => ({ programs: ['composer'], tools: ['php'], state, lines: ['done'], error: null, startedAt: '', finishedAt: null });
    const s = setup({ plan: missing, client: {
      launchToolsInstall: vi.fn(async () => job('running')),
      launchToolsJob: vi.fn(async () => job(++polls > 1 ? 'succeeded' : 'running')),
    } });
    await settle();
    expect(s.action('start')!.disabled).toBe(true);
    const install = s.notes().querySelector<HTMLButtonElement>('[data-focus="install-tools"]')!;
    expect(install.textContent).toContain('Install missing programs');
    vi.useFakeTimers();
    install.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.client.launchToolsInstall).toHaveBeenCalledWith(['composer']);
    expect(s.notes().querySelector<HTMLButtonElement>('[data-focus="install-tools"]')!.disabled).toBe(true);
    expect(s.notes().textContent).toContain('Installing PHP + Composer');
    const before = s.client.launchPlan.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2_500);
    expect(s.client.launchToolsJob).toHaveBeenCalled();
    expect(s.client.launchPlan.mock.calls.length).toBe(before + 1);
    expect(s.notes().textContent).toContain('Installed. Checking again');
  });

  it('shows no install button when nothing Orqestria knows is missing', async () => {
    const s = setup({ plan: () => ({ ...taskPlan(), missingPrograms: [{ binary: 'python3', tool: null }] }) });
    await settle();
    expect(s.notes().querySelector('[data-focus="install-tools"]')).toBeNull();
  });

  it('lets the person show where a program installed as an app is, or pick one of its copies, then checks again', async () => {
    const copies = ['/Users/Shared/Studio/Engine_5.3/StudioEditor.app/Contents/MacOS/StudioEditor', '/Users/Shared/Studio/Engine_5.4/StudioEditor.app/Contents/MacOS/StudioEditor'];
    const s = setup({ plan: () => ({ ...taskPlan(), missingPrograms: [{ binary: 'StudioEditor', tool: null, choices: copies }] }), client: {
      request: vi.fn(async (_method: string, _url: string, body?: unknown): Promise<unknown> => ({ path: (body as { path?: string }).path ?? null })),
    } });
    await settle();
    const row = s.notes().querySelector('[data-program="StudioEditor"]')!;
    expect(row.textContent).toContain('more than once');
    const picks = [...row.querySelectorAll<HTMLButtonElement>('button')];
    expect(picks.map((b) => b.textContent)).toEqual([...copies, 'Locate StudioEditor…']);
    const before = s.client.launchPlan.mock.calls.length;
    picks[1]!.click();
    await settle();
    expect(s.client.request).toHaveBeenCalledWith('POST', '/api/launch/programs/show', { name: 'StudioEditor', path: copies[1] });
    expect(s.client.launchPlan.mock.calls.length).toBe(before + 1);
    expect(s.notes().textContent).toContain(`Found StudioEditor: ${copies[1]}`);
    s.notes().querySelector<HTMLButtonElement>('[data-focus="locate:StudioEditor"]')!.click();
    await settle();
    expect(s.client.request).toHaveBeenLastCalledWith('POST', '/api/launch/programs/show', { name: 'StudioEditor' });
  });

  it('with alreadyServing the footer offers the recipe, Cancel and Open ↗, on the plan’s address', async () => {
    const s = setup({ target: MAIN_REF, plan: () => ({ ...mainPlan(), steps: [], alreadyServing: true }) });
    await settle();
    expect(s.footer()).toEqual(['Edit recipe', 'Cancel', 'Open']);
    const open = s.action('open')!;
    expect(open.tagName).toBe('A');
    expect(open.getAttribute('href')).toBe('http://localhost:8000');
    expect(open.getAttribute('target')).toBe('_blank');
    expect(open.getAttribute('rel')).toContain('noopener');
  });

  it('main mode shows the port as a field: a new port is kept for the project and planned again, empty goes back to the recipe', async () => {
    let port = mainPlan().ports.app!;
    const setLaunchPort = vi.fn(async (_projectId: string, next: number | null) => { port = next ?? 8000; return { port: next }; });
    const s = setup({ target: MAIN_REF, plan: () => ({ ...mainPlan(), ports: { app: port } }), client: { setLaunchPort } });
    await settle();
    const field = () => s.el.querySelector<HTMLInputElement>('.launch__port-input')!;
    expect(field().value).toBe(String(port));
    expect(s.el.querySelector('.launch__meta')!.textContent).not.toMatch(/port \d/);
    const plans = s.client.launchPlan.mock.calls.length;
    field().value = '8123';
    field().dispatchEvent(new Event('change'));
    await settle();
    expect(setLaunchPort).toHaveBeenCalledWith('p1', 8123);
    expect(s.client.launchPlan.mock.calls.length).toBe(plans + 1);
    expect(field().value).toBe('8123');
    field().value = '';
    field().dispatchEvent(new Event('change'));
    await settle();
    expect(setLaunchPort).toHaveBeenLastCalledWith('p1', null);
    expect(field().value).toBe('8000');
  });

  it('a task keeps its port as text: it gets a free one of its own', async () => {
    const s = setup();
    await settle();
    expect(s.el.querySelector('.launch__port-input')).toBeNull();
  });

  it('switching db-copy asks for the plan again with the choices and shows the new rows (Ruling 14)', async () => {
    const shared = (): Plan => ({
      ...taskPlan(),
      database: { mode: 'shared', migrations: ['2026_10_18_create_export_jobs_table.php'], copyName: null, recreate: false },
      steps: [
        step('env', '.env from the main repo', { toggle: false }),
        step('db-copy', 'Own database copy', { on: false, reason: 'Switched off: the task uses the shared database' }),
        step('migrate', 'php artisan migrate', { on: false, toggle: false, reason: 'Switch the database copy back on to run this task’s migrations' }),
      ],
      services: [service('serve', { kind: 'web' })],
      warnings: ['With the database copy off, this task’s migrations do not run: the shared database keeps its schema.'],
    });
    const launchPlan = vi.fn(async (_p: string, _t: LaunchTargetRef, choices?: Record<string, boolean>) => withChoices(choices?.['db-copy'] === false ? shared() : taskPlan(), choices ?? {}));
    const s = setup({ client: { launchPlan } });
    await settle();
    s.switchOf('db-copy')!.click();
    await settle();
    expect(launchPlan).toHaveBeenLastCalledWith('p1', TASK_REF, { 'db-copy': false });
    expect(s.switchOf('migrate')!.checked).toBe(false);
    expect(s.switchOf('migrate')!.disabled).toBe(true);
    expect(s.row('migrate')!.textContent).toContain('Switch the database copy back on');
    expect(s.row('queue')).toBeNull();
    expect(s.notes().textContent).toContain('keeps its schema');
    // Back on: the default again, so no choice is left.
    s.switchOf('db-copy')!.click();
    await settle();
    expect(launchPlan).toHaveBeenLastCalledWith('p1', TASK_REF);
    expect(s.row('queue')).not.toBeNull();
  });

  it('Edit recipe hands the editor a callback, and a save plans again from the defaults', async () => {
    let saved = false;
    const edited = (): Plan => ({ ...taskPlan(), steps: [step('env', '.env from the main repo', { toggle: false }), step('pnpm', 'pnpm install')] });
    const launchPlan = vi.fn(async (_p: string, _t: LaunchTargetRef, choices?: Record<string, boolean>) => withChoices(saved ? edited() : taskPlan(), choices ?? {}));
    const s = setup({ client: { launchPlan } });
    await settle();
    s.switchOf('npm')!.click();
    await settle();
    expect(launchPlan).toHaveBeenLastCalledWith('p1', TASK_REF, { npm: true });
    launchPlan.mockClear();

    s.action('edit-recipe')!.click();
    expect(s.onEditRecipe).toHaveBeenCalledTimes(1);
    const onSaved = s.onEditRecipe.mock.calls[0]![0] as () => void;
    // Nothing is planned again until the recipe is saved.
    await settle();
    expect(launchPlan).not.toHaveBeenCalled();
    saved = true;
    onSaved();
    // The old plan is gone at once: Planning…, and no Start until the new one is there.
    expect(s.el.querySelector('.launch__steps')!.textContent).toContain('Planning…');
    expect(s.action('start')!.disabled).toBe(true);
    await settle();
    expect(launchPlan).toHaveBeenCalledTimes(1);
    expect(launchPlan).toHaveBeenCalledWith('p1', TASK_REF);
    expect(s.row('pnpm')).not.toBeNull();
    expect(s.row('npm')).toBeNull();
    expect(s.action('start')!.disabled).toBe(false);
  });

  it('a saved recipe does not touch an environment that is on its way', async () => {
    const s = setup({ overview: overviewOf({ environments: [environment()] }) });
    await settle();
    s.action('edit-recipe')!.click();
    const onSaved = s.onEditRecipe.mock.calls[0]![0] as () => void;
    onSaved();
    await settle();
    expect(s.client.launchPlan).not.toHaveBeenCalled();
    expect(s.chip()!.textContent).toBe('starting…');
  });

  it('a recipe saved after the dialog closed does nothing', async () => {
    const s = setup();
    await settle();
    s.action('edit-recipe')!.click();
    const onSaved = s.onEditRecipe.mock.calls[0]![0] as () => void;
    s.dialog.close();
    s.client.launchPlan.mockClear();
    onSaved();
    await settle();
    expect(s.client.launchPlan).not.toHaveBeenCalled();
  });

  it('the target picker switches the target and plans it', async () => {
    const s = setup();
    await settle();
    const picker = s.el.querySelector<HTMLButtonElement>('.launch__picker-button')!;
    picker.click();
    expect(picker.getAttribute('aria-expanded')).toBe('true');
    const items = s.all<HTMLButtonElement>('.launch__menu [role="menuitemradio"]');
    // Tasks and main; a remote address is not started here.
    expect(items.map((i) => i.textContent)).toEqual([
      expect.stringContaining('Add CSV export to campaign report'),
      expect.stringContaining('Fix the login redirect'),
      expect.stringContaining('main'),
    ]);
    expect(items[0]!.getAttribute('aria-checked')).toBe('true');
    items[2]!.click();
    await settle();
    expect(s.client.launchPlan).toHaveBeenLastCalledWith('p1', MAIN_REF);
    expect(s.el.querySelector('.launch__picker-button')!.textContent).toContain('main');
  });

  it('the target menu keeps its focused item when an event redraws the dialog, and Escape closes only the menu', async () => {
    const s = setup();
    await settle();
    const picker = s.el.querySelector<HTMLButtonElement>('.launch__picker-button')!;
    picker.click();
    const second = s.all<HTMLButtonElement>('.launch__menu [role="menuitemradio"]')[1]!;
    second.focus();
    // This target's environment, still stopped: the dialog draws itself again.
    const before = s.el.querySelector('.launch__menu [role="menuitemradio"]');
    s.emit(progress(environment({ state: 'stopped', startedAt: null, steps: [], services: [] })));
    expect(s.el.querySelector('.launch__menu [role="menuitemradio"]')).not.toBe(before);
    expect((document.activeElement as HTMLElement).textContent).toContain('Fix the login redirect');
    (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(s.el.querySelector<HTMLElement>('.launch__menu')!.hidden).toBe(true);
    expect(document.activeElement).toBe(picker);
    expect(s.el.isConnected).toBe(true);
  });
});

describe('launch dialog: start and progress', () => {
  it('start sends only changed toggles and navigates the pending tab when running', async () => {
    const s = setup();
    await settle();
    s.switchOf('scheduler')!.click();
    await settle();
    s.switchOf('npm')!.click();
    await settle();
    s.switchOf('npm')!.click(); // back to the plan's default: not a choice
    await settle();
    expect(s.switchOf('scheduler')!.checked).toBe(true);

    s.action('start')!.click();
    // The tab is opened inside the click, before anything is awaited.
    expect(s.pendingTab).toHaveBeenCalledTimes(1);
    await settle();
    expect(s.client.launchStart).toHaveBeenCalledWith('p1', TASK_REF, { scheduler: true }, undefined, 'digest:{"scheduler":true}');
    // The tab now waits in the button's registry, not in this dialog.
    expect(s.pendingTabs.size).toBe(1);

    // Progress: the steps on the left, the Setup tab on the right.
    expect(s.tabNames()).toEqual(['Plan', 'Setup', 'serve', 'vite', 'queue']);
    expect(s.selectedTab()!.querySelector('.launch__tab-name')!.textContent).toBe('Setup');
    expect(s.row('composer')!.textContent).toContain('9 sec');
    expect(s.row('npm')!.textContent).toContain('skipped');
    expect(s.chip()!.textContent).toBe('starting…');

    s.emit(progress(runningEnv()));
    expect(s.tab.navigate).toHaveBeenCalledWith('http://localhost:4412');
    expect(s.tab.close).not.toHaveBeenCalled();
    expect(s.pendingTabs.size).toBe(0);

    // Running: the setup collapses, the services show pid and link, the copy is listed.
    expect(s.el.querySelector('.launch__steps')!.textContent).toContain('4 steps done');
    expect(s.row('serve')!.textContent).toContain('pid 81234');
    const link = s.row('serve')!.querySelector<HTMLAnchorElement>('a')!;
    expect(link.getAttribute('href')).toBe('http://localhost:4412');
    expect(link.textContent).toContain('localhost:4412');
    expect(s.row('vite')!.textContent).toContain(':5212');
    const database = s.el.querySelector<HTMLElement>('.launch__step[data-kind="database"]')!;
    expect(database.textContent).toContain('contenttrail_ta1b2c3d4');
    expect(database.textContent).toContain('dropped when the task is merged or closed');
    expect(s.footer()).toEqual(['Restart', 'Stop all', 'Open']);
    expect(s.action('open')!.getAttribute('href')).toBe('http://localhost:4412');
    expect(s.chip()!.textContent).toMatch(/^running · /);

    // A later event does not navigate again.
    s.emit(progress(runningEnv()));
    expect(s.tab.navigate).toHaveBeenCalledTimes(1);
  });

  it('says so when the browser blocked the new tab, starts anyway, and points at Open once the app runs', async () => {
    const s = setup({ pendingTab: false });
    await settle();
    s.action('start')!.click();
    expect(s.pendingTab).toHaveBeenCalledTimes(1);
    await settle();
    expect(s.client.launchStart).toHaveBeenCalledTimes(1);
    expect(s.pendingTabs.size).toBe(0);
    const notice = () => s.notes().querySelector<HTMLElement>('[data-notice="tab-blocked"]');
    expect(notice()!.textContent).toBe('Your browser did not allow a new tab. The start goes on; open the app with Open once it runs.');
    expect(notice()!.getAttribute('role')).toBe('status');

    s.emit(progress(runningEnv()));
    expect(notice()!.textContent).toBe('The app is running. Your browser did not allow a new tab, so open it with Open.');
    expect(s.action('open')!.classList.contains('launch__btn--attention')).toBe(true);
    expect(s.action('open')!.getAttribute('aria-describedby')).toBe(notice()!.id);

    // Stopped, and planned again: nothing is left of it.
    s.emit(progress(environment({ state: 'stopped', startedAt: null, steps: [], services: [] })));
    await settle();
    expect(notice()).toBeNull();
  });

  it('says nothing about a blocked tab when the tab opened', async () => {
    const s = setup();
    await settle();
    s.action('start')!.click();
    await settle();
    s.emit(progress(runningEnv()));
    expect(s.notes().querySelector('[data-notice="tab-blocked"]')).toBeNull();
    expect(s.action('open')!.classList.contains('launch__btn--attention')).toBe(false);
  });

  it('speaks of the blocked tab in the page language', async () => {
    overwriteGetLocale(() => 'hu');
    const s = setup({ pendingTab: false });
    await settle();
    s.action('start')!.click();
    await settle();
    s.emit(progress(runningEnv()));
    expect(s.notes().querySelector('[data-notice="tab-blocked"]')!.textContent).toBe('Az app fut. A böngésződ nem engedett új lapot nyitni, ezért nyisd meg ezzel a gombbal: Megnyitás.');
  });

  it('closes the pending tab and shows the failure footer when the environment fails', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const s = setup({
      client: { launchLog: vi.fn(async (_id: string, tab: string) => ({ text: tab === 'setup' ? '$ php artisan migrate\nSQLSTATE[42S21]: Column already exists' : '' })) },
    });
    await settle();
    s.action('start')!.click();
    await settle();
    s.emit(progress(failedEnv()));
    await settle();
    expect(s.tab.close).toHaveBeenCalledTimes(1);
    expect(s.tab.navigate).not.toHaveBeenCalled();

    expect(s.chip()!.textContent).toBe('failed at step 5');
    expect(s.row('migrate')!.querySelector('.launch__ico')!.getAttribute('data-tone')).toBe('bad');
    expect(s.el.querySelector('.launch__error')!.textContent).toBe('The step "migrate" failed with exit code 1');
    expect(s.row('serve')!.textContent).toContain('not started');
    expect(s.footer()).toEqual(['Copy log', 'Stop all', 'Retry step', 'Skip & continue', 'Send back to the task with this log']);

    // The Setup tab is shown, marked failed, with its output.
    expect(s.selectedTab()!.querySelector('.launch__tab-name')!.textContent).toBe('Setup');
    expect(s.selectedTab()!.querySelector('.launch__tab-dot')!.getAttribute('data-status')).toBe('failed');
    expect(s.panel().textContent).toContain('SQLSTATE[42S21]');

    s.action('copy-log')!.click();
    await settle();
    expect(writeText).toHaveBeenCalledWith('$ php artisan migrate\nSQLSTATE[42S21]: Column already exists');
    expect(s.notes().textContent).toContain('Log copied.');

    s.action('retry')!.click();
    await settle();
    expect(s.client.launchRetry).toHaveBeenCalledWith('env-1');
    s.emit(progress(failedEnv()));
    s.action('skip')!.click();
    await settle();
    expect(s.client.launchSkip).toHaveBeenCalledWith('env-1');
  });

  it('a service that exits right away fails the environment and closes the pending tab', async () => {
    const s = setup();
    await settle();
    s.action('start')!.click();
    await settle();
    s.emit(progress(runningEnv({
      state: 'failed', url: null, failedStep: 'serve', error: 'serve stopped (exit code 1) before it was ready', sendBack: null,
      services: [
        { id: 'serve', label: 'serve', status: 'failed', pid: null, url: null },
        { id: 'vite', label: 'vite', status: 'stopped', pid: null, url: null },
        { id: 'queue', label: 'queue', status: 'stopped', pid: null, url: null },
      ],
    })));
    await settle();
    expect(s.tab.close).toHaveBeenCalledTimes(1);
    expect(s.chip()!.textContent).toBe('serve failed');
    expect(s.selectedTab()!.querySelector('.launch__tab-name')!.textContent).toBe('serve');
    expect(s.client.launchLog).toHaveBeenCalledWith('env-1', 'serve');
    // The environment is at fault: no send-back. serve is the app: it cannot be skipped.
    expect(s.footer()).toEqual(['Copy log', 'Stop all', 'Retry step']);
  });

  it('Fix with agent closes the dialog and opens an agent chat with the failure and log', async () => {
    overwriteGetLocale(() => 'hu');
    const onFixWithAgent = vi.fn();
    const mainFailed = runningEnv({
      workItemId: null,
      mode: 'main',
      state: 'failed',
      url: null,
      failedStep: 'serve',
      error: 'serve stopped (exit 1) while it was running',
      sendBack: null,
      services: [{ id: 'serve', label: 'orqestria-runtime', status: 'failed', pid: null, url: null }],
    });
    const s = setup({
      target: MAIN_REF,
      overview: overviewOf({
        targets: [{ ...mainTarget, environmentId: 'env-1' }],
        environments: [mainFailed],
      }),
      client: { launchLog: vi.fn(async () => ({ text: 'Error: listen EADDRINUSE: address already in use 127.0.0.1:4317' })) },
      onFixWithAgent,
    });
    await settle();
    expect(s.action('fix-with-agent')!.textContent).toBe('Javítás ügynökkel');
    s.action('fix-with-agent')!.click();
    await settle();
    expect(s.el.isConnected).toBe(false);
    expect(onFixWithAgent).toHaveBeenCalledWith(
      'A Projekt megnyitása nem tudta elindítani ezt: main (orqestria-runtime). Derítsd ki a hiba okát, és javítsd ki.\n'
      + 'serve stopped (exit 1) while it was running\n\n'
      + 'Error: listen EADDRINUSE: address already in use 127.0.0.1:4317',
    );
  });

  it('says when the failure already went to an agent, and Follow the fix opens that conversation', async () => {
    const onFixWithAgent = vi.fn();
    const onShowConversation = vi.fn();
    const mainFailed = runningEnv({
      workItemId: null, mode: 'main', state: 'failed', url: null, failedStep: 'serve',
      error: 'serve stopped (exit 1) while it was running', sendBack: null,
      handedTo: { taskId: 't1', conversationId: 'c1' },
      services: [{ id: 'serve', label: 'Web server', status: 'failed', pid: null, url: null }],
    });
    const s = setup({
      target: MAIN_REF,
      overview: overviewOf({ targets: [{ ...mainTarget, environmentId: 'env-1' }], environments: [mainFailed] }),
      onFixWithAgent,
      onShowConversation,
    });
    await settle();
    expect(s.notes().textContent).toContain('An agent got this failure and is fixing it.');
    // One agent works on it: no second chat is offered.
    expect(s.action('fix-with-agent')).toBeNull();
    expect(s.action('follow-agent')!.textContent).toBe('Follow the fix');
    s.action('follow-agent')!.click();
    await settle();
    expect(onShowConversation).toHaveBeenCalledWith('c1');
    expect(s.el.isConnected).toBe(false);
    expect(onFixWithAgent).not.toHaveBeenCalled();
  });

  it('shows Add this log to the task for a done task and the server message after sending', async () => {
    const message = 'Added this log to the task as a comment. The task has no open run, so its next run reads it.';
    const s = setup({
      overview: overviewOf({ environments: [failedEnv({ sendBack: 'note' })] }),
      client: { launchSendBack: vi.fn(async () => ({ sentBack: false, message })) },
    });
    await settle();
    // A failed environment opens on the failure, without planning.
    expect(s.client.launchPlan).not.toHaveBeenCalled();
    expect(s.footer()).toEqual(['Copy log', 'Stop all', 'Retry step', 'Skip & continue', 'Add this log to the task']);
    s.action('send-back')!.click();
    await settle();
    expect(s.client.launchSendBack).toHaveBeenCalledWith('env-1');
    expect(s.notes().querySelector('.launch__notice')!.textContent).toBe(message);
    expect(s.action('send-back')!.disabled).toBe(true);
  });

  it('fills a service tab from launchLog and appends launch.log lines', async () => {
    const launchLog = vi.fn(async (_id: string, tab: string) => ({ text: tab === 'serve' ? 'INFO  Server running on [http://127.0.0.1:4412].\nGET / 200' : 'VITE ready' }));
    const s = setup({ overview: overviewOf({ environments: [runningEnv()] }), client: { launchLog } });
    await settle();
    // A running environment opens on its first service.
    expect(s.selectedTab()!.querySelector('.launch__tab-name')!.textContent).toBe('serve');
    expect(launchLog).toHaveBeenCalledWith('env-1', 'serve');
    expect(s.panel().textContent).toBe('INFO  Server running on [http://127.0.0.1:4412].\nGET / 200');

    s.emit(logLines('serve', ['GET /campaigns/18/report 200']));
    expect(s.panel().textContent).toBe('INFO  Server running on [http://127.0.0.1:4412].\nGET / 200\nGET /campaigns/18/report 200');
    // Lines of another tab, or of another environment, stay out of this one.
    s.emit(logLines('vite', ['hmr update']));
    s.emit(logLines('serve', ['not ours'], 'env-other'));
    expect(s.panel().textContent).not.toContain('hmr update');
    expect(s.panel().textContent).not.toContain('not ours');

    // Another tab fills from the server once, then keeps what arrives.
    const vite = s.tabs().find((t) => t.textContent!.includes('vite'))!;
    vite.click();
    await settle();
    expect(launchLog).toHaveBeenCalledWith('env-1', 'vite');
    expect(s.panel().textContent).toBe('VITE ready');
    expect(s.selectedTab()!.querySelector('.launch__tab-name')!.textContent).toBe('vite');
    s.tabs().find((t) => t.textContent!.includes('serve'))!.click();
    await settle();
    expect(launchLog.mock.calls.filter(([, tab]) => tab === 'serve')).toHaveLength(1);
    expect(s.panel().textContent).toContain('GET /campaigns/18/report 200');
  });

  it('lines that arrive while a tab is filled are not shown twice', async () => {
    let answer: (value: { text: string }) => void = () => undefined;
    const launchLog = vi.fn(() => new Promise<{ text: string }>((resolve) => { answer = resolve; }));
    const s = setup({ overview: overviewOf({ environments: [runningEnv()] }), client: { launchLog } });
    await settle();
    s.emit(logLines('serve', ['b', 'c']));
    answer({ text: 'a\nb' });
    await settle();
    expect(s.panel().textContent).toBe('a\nb\nc');
  });

  it('the terminal tabs follow the ARIA tab pattern', async () => {
    const s = setup({ overview: overviewOf({ environments: [runningEnv()] }) });
    await settle();
    const tabs = s.tabs();
    expect(tabs.map((t) => t.getAttribute('tabindex'))).toEqual(['-1', '-1', '0', '-1', '-1']);
    tabs[2]!.focus();
    tabs[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    await settle();
    expect(s.selectedTab()!.textContent).toContain('vite');
    expect(document.activeElement).toBe(s.selectedTab());
    s.selectedTab()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    expect(s.selectedTab()!.textContent).toContain('Plan');
    // Opened on a running environment, the plan was not asked for (the server refuses it).
    expect(s.panel().textContent).toBe('The plan is shown before a start.');
    // A live service shows a dot.
    expect(s.tabs()[2]!.querySelector('.launch__tab-dot')!.getAttribute('data-status')).toBe('alive');
  });

  it('main mode: choosing commit asks for a message and sends it', async () => {
    const s = setup({ target: MAIN_REF, plan: mainPlan, overview: overviewOf() });
    await settle();
    expect(s.el.querySelector('.launch__commit')).toBeNull();
    s.switchOf('commit')!.click();
    await settle();
    const input = s.el.querySelector<HTMLInputElement>('.launch__commit input')!;
    expect(input).not.toBeNull();
    expect(s.el.querySelector(`label[for="${input.id}"]`)!.textContent).toBe('Commit message');
    expect(s.action('start')!.disabled).toBe(true);
    input.value = '  WIP: export settings  ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(s.action('start')!.disabled).toBe(false);
    s.action('start')!.click();
    await settle();
    expect(s.client.launchStart).toHaveBeenCalledWith('p1', MAIN_REF, { commit: true }, 'WIP: export settings', 'digest:{"commit":true}');
  });

  it('main mode: Commit and Stash are one choice, ticking one unticks the other (M10)', async () => {
    const s = setup({ target: MAIN_REF, plan: mainPlan, overview: overviewOf() });
    await settle();
    s.switchOf('commit')!.click();
    await settle();
    expect(s.client.launchPlan).toHaveBeenLastCalledWith('p1', MAIN_REF, { commit: true });
    s.switchOf('stash')!.click();
    expect(s.switchOf('commit')!.checked).toBe(false);
    await settle();
    expect(s.client.launchPlan).toHaveBeenLastCalledWith('p1', MAIN_REF, { stash: true });
    expect(s.switchOf('commit')!.checked).toBe(false);
    expect(s.switchOf('stash')!.checked).toBe(true);
    expect(s.el.querySelector('.launch__commit')).toBeNull();
    s.switchOf('commit')!.click();
    await settle();
    expect(s.client.launchPlan).toHaveBeenLastCalledWith('p1', MAIN_REF, { commit: true });
    expect(s.switchOf('stash')!.checked).toBe(false);
    // Unticking one leaves the other as it is.
    s.switchOf('commit')!.click();
    await settle();
    expect(s.client.launchPlan).toHaveBeenLastCalledWith('p1', MAIN_REF);
    expect(s.switchOf('stash')!.checked).toBe(false);
    // What starts is what the plan was made with, with its digest.
    s.switchOf('stash')!.click();
    await settle();
    s.action('start')!.click();
    await settle();
    expect(s.client.launchStart).toHaveBeenCalledWith('p1', MAIN_REF, { stash: true }, undefined, 'digest:{"stash":true}');
  });

  it('a changed plan is shown again with a notice, and nothing starts (Ruling 20)', async () => {
    // Known by the reason the server gives, not by its words, which are in the request's language.
    const launchStart = vi.fn(async () => {
      throw new ApiError(409, 'conflict', 'Der Plan hat sich geändert; prüf ihn noch einmal', { reason: 'plan_changed' });
    });
    const s = setup({ client: { launchStart } });
    await settle();
    expect(s.client.launchPlan).toHaveBeenCalledTimes(1);
    s.action('start')!.click();
    await settle();
    expect(s.tab.close).toHaveBeenCalledTimes(1);
    expect(s.client.launchPlan).toHaveBeenCalledTimes(2);
    expect(s.notes().querySelector('.launch__notice')!.textContent).toBe('The plan changed since you opened it. Check it again, then start.');
    expect(s.footer()).toEqual(['Edit recipe', 'Cancel', 'Start & open']);
  });

  it('a conflict without the plan_changed reason is shown as it is, and the plan is not asked for again', async () => {
    const launchStart = vi.fn(async () => {
      throw new ApiError(409, 'conflict', m.srv_launch_plan_changed(), undefined);
    });
    const s = setup({ client: { launchStart } });
    await settle();
    s.action('start')!.click();
    await settle();
    expect(s.client.launchPlan).toHaveBeenCalledTimes(1);
    expect(s.notes().querySelector('.launch__notice')!.textContent).toBe(m.srv_launch_plan_changed());
  });

  it('keeps Start off while the plan for a switch could not be had, and on again once it is', async () => {
    let fail = false;
    const launchPlan = vi.fn(async (_p: string, _t: LaunchTargetRef, choices?: Record<string, boolean>) => {
      if (fail) throw new ApiError(500, 'internal', 'The server could not be reached', undefined);
      return withChoices(taskPlan(), choices ?? {});
    });
    const s = setup({ client: { launchPlan } });
    await settle();
    expect(s.action('start')!.disabled).toBe(false);
    fail = true;
    s.switchOf('composer')!.click();
    await settle();
    expect(s.notes().textContent).toContain('The server could not be reached');
    expect(s.action('start')!.disabled).toBe(true);
    s.action('start')!.click();
    expect(s.pendingTab).not.toHaveBeenCalled();
    expect(s.client.launchStart).not.toHaveBeenCalled();
    fail = false;
    s.switchOf('composer')!.click();
    await settle();
    expect(s.action('start')!.disabled).toBe(false);
  });

  it('at the limit of environments it offers to stop the oldest and start this one', async () => {
    const launchStart = vi.fn()
      .mockRejectedValueOnce(new ApiError(409, 'conflict', '3 task environments are already running. Stop “Fix the login redirect” to start this one.', {
        limit: 3, oldest: { environmentId: 'env-old', projectId: 'p1', workItemId: OLD_TASK, title: 'Fix the login redirect', startedAt: '2026-10-19T08:00:00.000Z' },
      }))
      .mockResolvedValueOnce(environment());
    const s = setup({ client: { launchStart } });
    await settle();
    s.action('start')!.click();
    await settle();
    expect(s.tab.close).toHaveBeenCalledTimes(1);
    expect(s.notes().textContent).toContain('3 task environments are already running.');
    const offer = s.notes().querySelector<HTMLButtonElement>('.launch__offer')!;
    expect(offer.textContent).toBe('Stop Fix the login redirect and start this one');
    offer.click();
    expect(s.pendingTab).toHaveBeenCalledTimes(2);
    await settle();
    expect(s.client.launchStop).toHaveBeenCalledWith('env-old');
    expect(launchStart).toHaveBeenCalledTimes(2);
    expect(s.tabNames()).toContain('Setup');
  });

  it('a missed progress event is caught up from the overview after launch.state_changed', async () => {
    vi.useFakeTimers();
    const launchOverview = vi.fn(async () => overviewOf({ environments: [runningEnv()] }));
    const s = setup({ client: { launchOverview } });
    await vi.advanceTimersByTimeAsync(10);
    s.action('start')!.click();
    await vi.advanceTimersByTimeAsync(10);
    s.emit(event('launch.state_changed', { environmentId: 'env-1', workItemId: TASK, state: 'running' }));
    // The waiting tab needs the address, which this event does not carry: the overview is asked at once.
    await vi.advanceTimersByTimeAsync(0);
    expect(launchOverview).toHaveBeenCalledExactlyOnceWith('p1');
    expect(s.tab.navigate).toHaveBeenCalledWith('http://localhost:4412');
    // The dialog gives the progress event a moment, then catches up as well.
    expect(s.footer()).toEqual(['Edit recipe', 'Stop all']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(launchOverview).toHaveBeenCalledTimes(2);
    expect(s.footer()).toEqual(['Restart', 'Stop all', 'Open']);
  });

  it('the pending tab still opens the app after the dialog was closed', async () => {
    const s = setup();
    await settle();
    s.action('start')!.click();
    await settle();
    s.dialog.close();
    expect(s.el.isConnected).toBe(false);
    s.emit(progress(runningEnv()));
    expect(s.tab.navigate).toHaveBeenCalledWith('http://localhost:4412');
  });

  it('running footer: Stop all and Restart call the server and the dialog follows', async () => {
    const s = setup({ overview: overviewOf({ environments: [runningEnv()] }) });
    await settle();
    s.action('restart')!.click();
    await settle();
    expect(s.client.launchRestart).toHaveBeenCalledWith('env-1');
    expect(s.chip()!.textContent).toBe('starting…');
    s.emit(progress(runningEnv()));
    s.action('stop')!.click();
    await settle();
    expect(s.client.launchStop).toHaveBeenCalledWith('env-1');
    // Stopped: back to the plan.
    expect(s.client.launchPlan).toHaveBeenCalledWith('p1', TASK_REF);
    expect(s.footer()).toEqual(['Edit recipe', 'Cancel', 'Start & open']);
  });

  it('failure footer: Stop all cleans up a failed environment and goes back to the plan (I2)', async () => {
    const s = setup({ overview: overviewOf({ environments: [failedEnv()] }) });
    await settle();
    expect(s.action('stop')!.disabled).toBe(false);
    s.action('stop')!.click();
    await settle();
    expect(s.client.launchStop).toHaveBeenCalledWith('env-1');
    expect(s.client.launchPlan).toHaveBeenCalledWith('p1', TASK_REF);
    expect(s.footer()).toEqual(['Edit recipe', 'Cancel', 'Start & open']);
  });

  it('shows a refused action’s message', async () => {
    const s = setup({
      overview: overviewOf({ environments: [failedEnv()] }),
      client: { launchRetry: vi.fn(async () => { throw new ApiError(409, 'conflict', 'Only a failed environment can be retried', undefined); }) },
    });
    await settle();
    s.action('retry')!.click();
    await settle();
    const notice = s.notes().querySelector('.launch__notice')!;
    expect(notice.textContent).toBe('Only a failed environment can be retried');
    expect(notice.getAttribute('role')).toBe('alert');
  });
});

describe('launch dialog: closing and language', () => {
  it('Escape closes the dialog and removes it', async () => {
    const s = setup();
    await settle();
    s.el.dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(s.el.isConnected).toBe(false);
    expect(document.querySelector('dialog')).toBeNull();
  });

  it('the close button closes it too', async () => {
    const s = setup();
    await settle();
    const close = s.el.querySelector<HTMLButtonElement>('.launch__close')!;
    expect(close.getAttribute('aria-label')).toBe('Close');
    close.click();
    expect(s.el.isConnected).toBe(false);
  });

  it('speaks Hungarian when the page does', async () => {
    overwriteGetLocale(() => 'hu');
    const s = setup();
    await settle();
    expect(s.footer()).toEqual(['Recept szerkesztése', 'Mégse', 'Indítás és megnyitás']);
    expect(s.tabNames()).toEqual(['Terv']);
    expect(s.row('migrate')!.querySelector('.launch__badge')!.textContent).toBe('ez a feladat módosította');
  });
});

describe('LogBuffer', () => {
  it('keeps the last 64 KiB, like the server', () => {
    const buffer = new LogBuffer();
    const line = 'x'.repeat(1023);
    for (let i = 0; i < 100; i++) buffer.push(`${String(i).padStart(3, '0')}${line.slice(3)}`);
    const text = buffer.text();
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(64 * 1024);
    expect(text.endsWith(`099${line.slice(3)}`)).toBe(true);
    expect(text.startsWith('036')).toBe(true);
  });

  it('keeps the end of one line that is longer than the limit', () => {
    const buffer = new LogBuffer(8);
    buffer.push('abcdefghijkl');
    expect(buffer.text()).toBe('efghijkl');
  });
});

describe('renderLaunchRecipeProposal', () => {
  const sampleMessage = (over: Partial<NonNullable<ChatMessage['launchRecipeProposal']>> = {}): ChatMessage => ({
    id: 'msg-1',
    conversationId: 'conv-1',
    role: 'assistant',
    author: 'Cortex',
    agentId: null,
    content: 'Use port 5173.',
    status: 'done',
    error: null,
    provider: 'claude-code',
    model: null,
    skillId: null,
    proposals: [],
    launchRecipeProposal: {
      kind: 'launch_recipe',
      recipe: {
        url: 'http://127.0.0.1:{port}',
        mainPort: 5173,
        env: {},
        steps: [{ id: 'install', label: 'Install packages', run: ['npm', 'install'] }],
        services: [{ id: 'web', label: 'Vite dev server', run: ['npm', 'run', 'dev', '--', '--port', '{port}'], kind: 'web' }],
        targets: [],
      },
      applied: false,
      source: null,
      dismissed: false,
      ...over,
    },
    invitedBy: null,
    effort: null,
    createdAt: '2026-10-19T10:00:00.000Z',
    completedAt: '2026-10-19T10:00:01.000Z',
  });

  it('Save & open applies the recipe and requests opening the launch modal', async () => {
    const appliedMessage = sampleMessage({ applied: true, source: 'settings' });
    const applyLaunchRecipeProposal = vi.fn(async () => ({ message: appliedMessage, recipe: appliedMessage.launchRecipeProposal!.recipe, source: 'settings' as const }));
    const onChange = vi.fn();
    const openLaunchModal = vi.fn();
    const card = renderLaunchRecipeProposal(sampleMessage(), {
      client: { applyLaunchRecipeProposal, dismissLaunchRecipeProposal: vi.fn() } as unknown as OrqestriaClient,
      onChange,
      openLaunchModal,
      toast: vi.fn(),
    });
    expect(card.textContent).toContain('Install packages: npm install');
    expect(card.textContent).toContain('Vite dev server: npm run dev -- --port {port}');
    card.querySelector<HTMLButtonElement>('.hub-launch-recipe__save-open')!.click();
    await settle();
    expect(applyLaunchRecipeProposal).toHaveBeenCalledWith('msg-1');
    expect(onChange).toHaveBeenCalledWith(appliedMessage, true);

    const savedCard = renderLaunchRecipeProposal(appliedMessage, {
      client: {} as unknown as OrqestriaClient,
      onChange,
      openLaunchModal,
      toast: vi.fn(),
    });
    savedCard.querySelector<HTMLButtonElement>('.hub-launch-recipe__open')!.click();
    expect(openLaunchModal).toHaveBeenCalledTimes(1);
  });

  /** The card's text a person sees without opening the technical details. */
  const visibleText = (card: HTMLElement) => {
    const copy = card.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('details').forEach((details) => details.remove());
    return copy.textContent ?? '';
  };
  const renderProposal = (message: ChatMessage) => renderLaunchRecipeProposal(message, {
    client: {} as unknown as OrqestriaClient,
    onChange: vi.fn(),
    openLaunchModal: vi.fn(),
    toast: vi.fn(),
  });

  it('says in plain words who suggests the start-up and which page opens, with the commands folded away', () => {
    const message = sampleMessage({
      recipe: {
        url: 'http://localhost:{port}/admin/login',
        mainPort: 8000,
        env: { DJANGO_PORT: '{port}' },
        steps: [{ id: 'migrate', label: 'Apply migrations', run: ['python', 'manage.py', 'migrate'] }],
        services: [{ id: 'web', label: 'Django', run: ['python', 'manage.py', 'runserver', '{port}'], kind: 'web' }],
        targets: [],
      },
    });
    const card = renderProposal({ ...message, author: 'Orion' });

    const visible = visibleText(card);
    expect(visible).toContain(m.launch_recipe_proposal_lead({ author: 'Orion' }));
    expect(visible).toContain(m.launch_recipe_proposal_opens({ page: 'admin/login' }));
    expect(visible).not.toContain('{port}');
    expect(visible).not.toContain('manage.py');

    const details = card.querySelector('details')!;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain('Django: python manage.py runserver {port}');
    expect(details.textContent).toContain('DJANGO_PORT={port}');
  });

  it('names no page when the project opens on its home page', () => {
    const card = renderProposal(sampleMessage());
    expect(visibleText(card)).not.toContain(m.launch_recipe_proposal_opens({ page: '' }).trim());
    expect(card.querySelector('.hub-launch-recipe__page')).toBeNull();
  });

  it('offers one way to accept: Save & open, next to Dismiss', () => {
    const card = renderProposal(sampleMessage());
    const actions = [...card.querySelectorAll<HTMLButtonElement>('.hub-agent__actions button')].map((button) => button.textContent);
    expect(actions).toEqual([m.hub_agent_dismiss(), m.launch_recipe_save_and_open()]);
  });
});


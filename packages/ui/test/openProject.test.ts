import { overwriteGetLocale } from '@orqestria/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openLaunchDialog } from '../app/launchDialog';
import { OpenProjectButton } from '../app/openProject';
import type { EnvironmentView, LaunchOverview, LaunchPlan, LaunchTargetView, OrqestriaClient, ServerEvent } from '../src/client/api';

const TASK_NEW = 'a1b2c3d4-0000-4000-8000-000000000001';
const TASK_OLD = 'e5f6a7b8-0000-4000-8000-000000000002';
const STAGING = 'https://staging.example.com';

const newest: LaunchTargetView = { kind: 'task', workItemId: TASK_NEW, title: 'Add CSV export to campaign report', state: 'waiting_approval', finishedAt: '2026-10-19T09:30:00.000Z', environmentId: null };
const older: LaunchTargetView = { kind: 'task', workItemId: TASK_OLD, title: 'Fix the login redirect', state: 'done', finishedAt: '2026-10-18T16:00:00.000Z', environmentId: null };
const main: LaunchTargetView = { kind: 'main', branch: 'main', environmentId: null };
const staging: LaunchTargetView = { kind: 'remote', name: 'Staging', url: STAGING };

const environment = (over: Partial<EnvironmentView> = {}): EnvironmentView => ({
  id: 'env-1',
  projectId: 'p1',
  workItemId: TASK_NEW,
  mode: 'task',
  state: 'running',
  url: 'http://localhost:4412',
  ports: { app: 4412 },
  steps: [],
  services: [],
  failedStep: null,
  error: null,
  sendBack: null,
  skippable: false,
  handedTo: null,
  database: null,
  startedAt: '2026-10-19T10:05:00.000Z',
  ...over,
});

const overviewOf = (over: Partial<LaunchOverview> = {}): LaunchOverview => ({
  targets: [newest, older, main, staging],
  environments: [],
  recipe: { source: 'repo' },
  setup: null,
  ...over,
});

function setup(first: LaunchOverview = overviewOf(), project: string | null = 'p1', canSetUp = false) {
  const state = { project, overview: first };
  const launchOverview = vi.fn(async () => state.overview);
  const openDialog = vi.fn();
  const open = vi.fn();
  const onSetUp = vi.fn<(conversationId: string) => void>();
  const onEditRecipe = vi.fn();
  const launchSetup = vi.fn(async () => ({ taskId: 't1', conversationId: 'c1', existing: false }));
  const button = new OpenProjectButton({ client: { launchOverview, launchSetup }, projectId: () => state.project, openDialog, open, ...(canSetUp ? { onSetUp, onEditRecipe } : {}) });
  document.body.appendChild(button.el);
  const part = <T extends HTMLElement>(selector: string) => button.el.querySelector<T>(selector)!;
  return {
    state,
    button,
    launchOverview,
    launchSetup,
    openDialog,
    open,
    onSetUp,
    onEditRecipe,
    main: () => part<HTMLButtonElement>('.open-project__main'),
    more: () => part<HTMLButtonElement>('.open-project__more'),
    menu: () => part<HTMLElement>('[role="menu"]'),
    items: () => [...button.el.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')],
    /** Opens the menu and clicks the item that names `text`. */
    choose(text: string) {
      this.more().click();
      const item = this.items().find((i) => i.textContent!.includes(text));
      if (!item) throw new Error(`no menu item with "${text}": ${this.items().map((i) => i.textContent).join(' | ')}`);
      item.click();
    },
  };
}

/** Off, the way the button is off: still focusable, so its reason can be read (aria-disabled, not disabled). */
const off = (button: HTMLButtonElement): boolean => button.getAttribute('aria-disabled') === 'true';
/** The text the button's aria-describedby points at, or null when it points nowhere. */
const describedBy = (button: HTMLButtonElement): string | null => {
  const id = button.getAttribute('aria-describedby');
  return id ? document.getElementById(id)?.textContent ?? null : null;
};

const keydown = (target: Element, key: string) => target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
const event = (type: string): ServerEvent => ({ projectId: 'p1', type, payload: {}, createdAt: '2026-10-19T10:00:00.000Z' });

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  document.body.replaceChildren();
  overwriteGetLocale(() => 'en');
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Open project button', () => {
  it('opens the delivered main target even while another finished task is selected', async () => {
    const t = setup(overviewOf());
    await t.button.refresh();
    expect(t.button.target).toEqual(newest);
    await t.button.openModal({ kind: 'main' });
    expect(t.openDialog).toHaveBeenCalledWith({ kind: 'main' }, t.state.overview, t.button.pendingTabs);
    expect(t.button.target).toEqual(newest);
  });

  it('defaults to the newest finished task and opens the dialog for it', async () => {
    const t = setup(overviewOf({ targets: [older, newest, main, staging] }));
    await t.button.refresh();

    expect(off(t.main())).toBe(false);
    expect(t.main().textContent).toBe('Open');
    expect(t.button.el.querySelector('.open-project__dot')!.getAttribute('data-running')).toBe('false');
    expect(t.button.target).toEqual(newest);

    t.main().click();

    expect(t.open).not.toHaveBeenCalled();
    expect(t.openDialog).toHaveBeenCalledOnce();
    expect(t.openDialog).toHaveBeenCalledWith({ kind: 'task', workItemId: TASK_NEW }, t.state.overview, t.button.pendingTabs);
  });

  it('falls back to main when no task is finished', async () => {
    const t = setup(overviewOf({ targets: [main, staging] }));
    await t.button.refresh();
    expect(t.button.target).toEqual(main);

    t.main().click();

    expect(t.openDialog).toHaveBeenCalledWith({ kind: 'main' }, t.state.overview, t.button.pendingTabs);
  });

  it("opens the running target's url directly", async () => {
    const running = environment();
    const t = setup(overviewOf({ targets: [{ ...newest, environmentId: running.id }, older, main], environments: [running] }));
    await t.button.refresh();

    expect(t.main().textContent).toBe('Open: a1b2c3d4');
    expect(t.main().title).toBe('Target: Add CSV export to campaign report · :4412');
    expect(t.button.el.querySelector('.open-project__dot')!.getAttribute('data-running')).toBe('true');

    t.main().click();

    expect(t.open).toHaveBeenCalledExactlyOnceWith('http://localhost:4412');
    expect(t.openDialog).not.toHaveBeenCalled();
  });

  it('opens the dialog, not the url, while the environment is only preparing or has failed', async () => {
    for (const state of ['preparing', 'failed'] as const) {
      const env = environment({ state, url: null });
      const t = setup(overviewOf({ targets: [{ ...newest, environmentId: env.id }, main], environments: [env] }));
      await t.button.refresh();
      expect(t.main().textContent).toBe('Open');

      t.main().click();

      expect(t.open).not.toHaveBeenCalled();
      expect(t.openDialog).toHaveBeenCalledOnce();
    }
  });

  it('names main by its branch while it runs', async () => {
    const running = environment({ id: 'env-main', workItemId: null, mode: 'main', url: 'http://localhost:8000', ports: { app: 8000 } });
    const t = setup(overviewOf({ targets: [{ ...main, environmentId: running.id }], environments: [running] }));
    await t.button.refresh();

    expect(t.main().textContent).toBe('Open: main');
    expect(t.main().title).toBe('Target: main · :8000');
  });

  it('cuts a long branch name to ten characters on the button and keeps it whole in the tooltip', async () => {
    const running = environment({ id: 'env-main', workItemId: null, mode: 'main', url: 'http://localhost:5050', ports: { app: 5050 } });
    const t = setup(overviewOf({ targets: [{ ...main, branch: 'release/winter-catalogue', environmentId: running.id }], environments: [running] }));
    await t.button.refresh();

    expect(t.main().textContent).toBe('Open: release/w…');
    expect(t.main().title).toBe('Target: release/winter-catalogue · :5050');
  });

  it('takes the port from the address when the environment names none, and still opens a running app that has no port', async () => {
    const task = (env: EnvironmentView) => overviewOf({ targets: [{ ...newest, environmentId: env.id }, main], environments: [env] });
    const withUrlPort = setup(task(environment({ ports: {}, url: 'http://localhost:4499/' })));
    await withUrlPort.button.refresh();
    expect(withUrlPort.main().textContent).toBe('Open: a1b2c3d4');
    expect(withUrlPort.main().title).toBe('Target: Add CSV export to campaign report · :4499');

    const portless = setup(task(environment({ ports: {}, url: 'https://review.example.com/' })));
    await portless.button.refresh();
    expect(portless.main().textContent).toBe('Open');
    expect(portless.button.el.querySelector('.open-project__dot')!.getAttribute('data-running')).toBe('true');
    portless.main().click();
    expect(portless.open).toHaveBeenCalledExactlyOnceWith('https://review.example.com/');
  });

  it('opens a remote target without the dialog', async () => {
    const t = setup();
    await t.button.refresh();
    t.choose('Staging');

    expect(t.button.target).toEqual(staging);
    expect(t.main().textContent).toBe('Open');

    t.main().click();

    expect(t.open).toHaveBeenCalledExactlyOnceWith(STAGING);
    expect(t.openDialog).not.toHaveBeenCalled();
  });

  it('opens only web addresses', async () => {
    const t = setup(overviewOf({ targets: [{ kind: 'remote', name: 'Odd', url: 'javascript:alert(1)' }] }));
    await t.button.refresh();

    t.main().click();

    expect(t.open).not.toHaveBeenCalled();
    expect(t.openDialog).not.toHaveBeenCalled();
  });

  it('remembers the chosen target per project', async () => {
    const first = setup();
    await first.button.refresh();
    first.choose('Fix the login redirect');

    expect(first.button.target).toEqual(older);
    expect(localStorage.getItem('orqestria.launchTarget.p1')).not.toBeNull();
    expect(localStorage.getItem('orqestria.launchTarget.p2')).toBeNull();
    first.main().click();
    expect(first.openDialog).toHaveBeenCalledWith({ kind: 'task', workItemId: TASK_OLD }, first.state.overview, first.button.pendingTabs);

    // A new page load: the same project gets its target back, another project does not.
    const reload = setup();
    await reload.button.refresh();
    expect(reload.button.target).toEqual(older);

    const other = setup(overviewOf(), 'p2');
    await other.button.refresh();
    expect(other.button.target).toEqual(newest);
  });

  it('forgets a remembered target that is gone', async () => {
    const t = setup();
    await t.button.refresh();
    t.choose('Fix the login redirect');

    t.state.overview = overviewOf({ targets: [newest, main] });
    await t.button.refresh();

    expect(t.button.target).toEqual(newest);
  });

  it('still works when localStorage throws', async () => {
    const blocked = () => {
      throw new Error('private mode');
    };
    vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked });
    expect(() => localStorage.setItem('probe', '1')).toThrow('private mode');
    const t = setup();
    await t.button.refresh();
    expect(t.button.target).toEqual(newest);

    // What was picked holds for this page, as the button asks the blocked storage again and again.
    t.choose('Fix the login redirect');
    expect(t.button.target).toEqual(older);
    await t.button.refresh();
    expect(t.button.target).toEqual(older);
  });

  describe('disabled states', () => {
    it('is disabled with a reason when there is no recipe', async () => {
      const t = setup(overviewOf({ recipe: null }));
      await t.button.refresh();

      expect(off(t.main())).toBe(true);
      expect(off(t.more())).toBe(true);
      expect(t.main().title).toBe('This project has no launch recipe, and none could be detected.');
      expect(t.button.target).toBeNull();
      // The reason is read with the button, which stays focusable so a keyboard reaches it.
      expect(t.main().hasAttribute('disabled')).toBe(false);
      expect(describedBy(t.main())).toBe('This project has no launch recipe, and none could be detected.');
      expect(describedBy(t.more())).toBe('This project has no launch recipe, and none could be detected.');

      t.main().click();
      expect(t.openDialog).not.toHaveBeenCalled();
      t.more().click();
      keydown(t.more(), 'ArrowDown');
      expect(t.menu().hidden).toBe(true);
      expect(t.more().getAttribute('aria-expanded')).toBe('false');
    });

    it('offers to set the launch up when there is no recipe and a host can ask for it', async () => {
      const t = setup(overviewOf({ targets: [main], recipe: null }), 'p1', true);
      await t.button.refresh();

      expect(off(t.main())).toBe(false);
      expect(off(t.more())).toBe(false);
      expect(t.main().textContent).toBe('Set up launch');
      expect(t.main().title).toBe('An agent makes this project openable: it prepares what the project needs, starts it and checks that it answers.');

      // One click gives the work to an agent task and shows it in the Agent Hub: no prompt, no card to save.
      t.main().click();
      await vi.waitFor(() => expect(t.onSetUp).toHaveBeenCalledWith('c1'));
      expect(t.launchSetup).toHaveBeenCalledWith('p1');
      expect(t.openDialog).not.toHaveBeenCalled();

      t.choose('Write the recipe yourself');
      expect(t.onEditRecipe).toHaveBeenCalledTimes(1);
      t.choose('Let an agent make it openable');
      await vi.waitFor(() => expect(t.onSetUp).toHaveBeenCalledTimes(2));
    });

    it('says an agent is making it openable while that task is open, and opens it there', async () => {
      const t = setup(overviewOf({ targets: [main], recipe: null, setup: { taskId: 't9', conversationId: 'c9', status: 'running' } }), 'p1', true);
      await t.button.refresh();
      expect(t.main().textContent).toBe('Making it openable…');
      expect(t.main().title).toBe('An agent is making this project openable: it prepares what the project needs, starts it and checks that it answers. Click to follow it in the Agent Hub.');
      t.main().click();
      await vi.waitFor(() => expect(t.onSetUp).toHaveBeenCalledWith('c9'));
      expect(t.launchSetup).not.toHaveBeenCalled();
      t.choose('Follow it in the Agent Hub');
      await vi.waitFor(() => expect(t.onSetUp).toHaveBeenCalledTimes(2));

      // Waiting for the person to say how to carry it through: the button says so.
      t.state.overview = overviewOf({ targets: [main], recipe: null, setup: { taskId: 't9', conversationId: 'c9', status: 'choosing' } });
      await t.button.refresh();
      expect(t.main().title).toBe('An agent is ready to make this project openable and waits for you: say in the Agent Hub how to carry it through.');
    });

    it('hands the server\'s words to the agent when the recipe could not be read', async () => {
      const t = setup(overviewOf({ targets: [main], recipe: null, recipeError: 'The recipe in .orqestria/launch.json is not valid.' }), 'p1', true);
      await t.button.refresh();

      expect(t.main().textContent).toBe('Set up launch');
      expect(t.main().title).toBe('The recipe in .orqestria/launch.json is not valid.');
      // The server gives the agent its own words about the recipe.
      t.main().click();
      await vi.waitFor(() => expect(t.onSetUp).toHaveBeenCalledWith('c1'));
      expect(t.launchSetup).toHaveBeenCalledWith('p1');
    });

    it('describes nothing once it can be used, and names its menu', async () => {
      const t = setup();
      await t.button.refresh();
      expect(off(t.main())).toBe(false);
      expect(t.main().hasAttribute('aria-describedby')).toBe(false);
      expect(t.more().hasAttribute('aria-describedby')).toBe(false);
      expect(t.menu().getAttribute('aria-label')).toBe('Choose what to open');
    });

    it("shows the server's own words when the recipe could not be read", async () => {
      const t = setup(overviewOf({ recipe: null, recipeError: 'The recipe in .orqestria/launch.json is not valid.' }));
      await t.button.refresh();

      expect(off(t.main())).toBe(true);
      expect(t.main().title).toBe('The recipe in .orqestria/launch.json is not valid.');
    });

    it('is disabled with a reason when no project is selected', async () => {
      const t = setup(overviewOf(), null);
      await t.button.refresh();

      expect(t.launchOverview).not.toHaveBeenCalled();
      expect(off(t.main())).toBe(true);
      expect(t.main().title).toBe('Select a project first.');
    });

    it('is disabled with a reason when the overview cannot be loaded', async () => {
      const t = setup();
      t.launchOverview.mockRejectedValueOnce(new Error('offline'));
      await t.button.refresh();

      expect(off(t.main())).toBe(true);
      expect(t.main().title).toBe('Open project is not available right now.');

      await t.button.refresh();
      expect(off(t.main())).toBe(false);
    });

    it('keeps what it knew when a later load fails', async () => {
      const t = setup();
      await t.button.refresh();
      t.launchOverview.mockRejectedValueOnce(new Error('offline'));
      await t.button.refresh();

      expect(off(t.main())).toBe(false);
      expect(t.button.target).toEqual(newest);
    });

    it('goes back to disabled when the project is deselected', async () => {
      const t = setup();
      await t.button.refresh();
      t.state.project = null;
      await t.button.refresh();

      expect(off(t.main())).toBe(true);
      expect(t.button.target).toBeNull();
    });

    it("does not show the previous project's target or menu while the new project's answer is pending", async () => {
      const running = environment();
      const t = setup(overviewOf({ targets: [{ ...newest, environmentId: running.id }, main], environments: [running] }));
      await t.button.refresh();
      expect(t.main().textContent).toBe('Open: a1b2c3d4');
      t.more().click();
      expect(t.menu().hidden).toBe(false);

      let answer!: (overview: LaunchOverview) => void;
      t.launchOverview.mockImplementationOnce(() => new Promise<LaunchOverview>((resolve) => { answer = resolve; }));
      t.state.project = 'p2';
      const pending = t.button.refresh();

      // Nothing of project p1 is left while p2 loads: disabled, plain label, grey dot, closed and empty menu.
      expect(off(t.main())).toBe(true);
      expect(off(t.more())).toBe(true);
      expect(t.main().textContent).toBe('Open');
      expect(t.button.el.querySelector('.open-project__dot')!.getAttribute('data-running')).toBe('false');
      expect(t.button.target).toBeNull();
      expect(t.menu().hidden).toBe(true);
      expect(t.items()).toHaveLength(0);
      t.main().click();
      expect(t.open).not.toHaveBeenCalled();
      expect(t.openDialog).not.toHaveBeenCalled();

      answer(overviewOf({ targets: [older, main] }));
      await pending;

      expect(off(t.main())).toBe(false);
      expect(t.button.target).toEqual(older);
      expect(t.items().map((i) => i.getAttribute('data-key'))).toEqual([`task:${TASK_OLD}`, 'main']);
    });

    it('ignores an answer for a project that is no longer selected', async () => {
      const t = setup();
      let answer!: (overview: LaunchOverview) => void;
      t.launchOverview.mockImplementationOnce(() => new Promise<LaunchOverview>((resolve) => { answer = resolve; }));
      const slow = t.button.refresh();
      t.state.project = 'p2';
      t.state.overview = overviewOf({ targets: [main] });
      await t.button.refresh();

      answer(overviewOf({ targets: [newest] }));
      await slow;

      expect(t.button.target).toEqual(main);
    });
  });

  describe('menu', () => {
    it('lists the finished tasks newest first, then main, the remote targets and Manage running', async () => {
      const running = environment();
      const t = setup(overviewOf({ targets: [older, { ...newest, environmentId: running.id }, main, staging], environments: [running] }));
      await t.button.refresh();

      const labels = t.items().map((i) => i.querySelector('.open-project__item-label')?.textContent ?? i.textContent);
      expect(labels).toEqual(['Add CSV export to campaign report', 'Fix the login redirect', 'main', 'Staging', 'Manage running…']);
      const [first, second] = t.items();
      expect(first!.textContent).toContain('Waiting for approval');
      expect(first!.textContent).toContain('Running');
      expect(second!.textContent).toContain('Done');
      expect(second!.textContent).not.toContain('Running');
      // The chosen target is the one checked.
      expect(t.items().map((i) => i.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false', 'false', null]);
    });

    it('shows a task title as text, never as markup', async () => {
      const t = setup(overviewOf({ targets: [{ ...newest, title: '<img src=x onerror=alert(1)>' }, main] }));
      await t.button.refresh();

      expect(t.items()[0]!.querySelector('img')).toBeNull();
      expect(t.items()[0]!.textContent).toContain('<img src=x onerror=alert(1)>');
    });

    it('hides Manage running until an environment is preparing, running or failed', async () => {
      const t = setup(overviewOf({ environments: [environment({ state: 'stopped', url: null })] }));
      await t.button.refresh();

      expect(t.items().some((i) => i.textContent!.includes('Manage running'))).toBe(false);
    });

    it('opens Manage running on the most recently started environment that is not stopped', async () => {
      const t = setup(overviewOf({
        environments: [
          environment({ id: 'env-a', workItemId: TASK_OLD, state: 'failed', url: null, startedAt: '2026-10-19T08:00:00.000Z' }),
          environment({ id: 'env-b', workItemId: TASK_NEW, state: 'running', startedAt: '2026-10-19T10:05:00.000Z' }),
          environment({ id: 'env-c', workItemId: null, mode: 'main', state: 'stopped', url: null, startedAt: '2026-10-19T11:00:00.000Z' }),
        ],
      }));
      await t.button.refresh();

      t.choose('Manage running');

      expect(t.openDialog).toHaveBeenCalledExactlyOnceWith({ kind: 'task', workItemId: TASK_NEW }, t.state.overview, t.button.pendingTabs);
      // It does not change the chosen target.
      expect(t.button.target).toEqual(newest);
      expect(localStorage.getItem('orqestria.launchTarget.p1')).toBeNull();
    });

    it('opens Manage running on main when main is the one that is running', async () => {
      const t = setup(overviewOf({ environments: [environment({ id: 'env-m', workItemId: null, mode: 'main', url: 'http://localhost:8000', ports: { app: 8000 } })] }));
      await t.button.refresh();

      t.choose('Manage running');

      expect(t.openDialog).toHaveBeenCalledWith({ kind: 'main' }, t.state.overview, t.button.pendingTabs);
    });

    it('menu keyboard: ArrowDown moves, Escape closes and returns focus', async () => {
      const t = setup();
      await t.button.refresh();

      expect(t.menu().hidden).toBe(true);
      expect(t.more().getAttribute('aria-expanded')).toBe('false');
      expect(t.more().getAttribute('aria-haspopup')).toBe('menu');

      t.more().click();
      const items = t.items();
      expect(t.menu().hidden).toBe(false);
      expect(t.more().getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(items[0]);

      keydown(items[0]!, 'ArrowDown');
      expect(document.activeElement).toBe(items[1]);
      keydown(items[1]!, 'ArrowDown');
      expect(document.activeElement).toBe(items[2]);
      keydown(items[2]!, 'ArrowUp');
      expect(document.activeElement).toBe(items[1]);
      // It wraps around at both ends.
      keydown(items[1]!, 'ArrowUp');
      keydown(items[0]!, 'ArrowUp');
      expect(document.activeElement).toBe(items.at(-1));
      keydown(items.at(-1)!, 'ArrowDown');
      expect(document.activeElement).toBe(items[0]);
      keydown(items[0]!, 'End');
      expect(document.activeElement).toBe(items.at(-1));
      keydown(items.at(-1)!, 'Home');
      expect(document.activeElement).toBe(items[0]);

      keydown(items[0]!, 'Escape');
      expect(t.menu().hidden).toBe(true);
      expect(t.more().getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(t.more());
      expect(t.openDialog).not.toHaveBeenCalled();
    });

    it('ArrowDown on the closed trigger opens the menu on its first item', async () => {
      const t = setup();
      await t.button.refresh();
      t.more().focus();

      keydown(t.more(), 'ArrowDown');

      expect(t.menu().hidden).toBe(false);
      expect(document.activeElement).toBe(t.items()[0]);
    });

    it('closes when a click lands outside, and after picking an item', async () => {
      const t = setup();
      await t.button.refresh();

      t.more().click();
      document.body.click();
      expect(t.menu().hidden).toBe(true);

      t.more().click();
      t.items()[1]!.click();
      expect(t.menu().hidden).toBe(true);
      expect(document.activeElement).toBe(t.more());
    });

    it('keeps the focused item when a refresh rebuilds the open menu', async () => {
      const t = setup();
      await t.button.refresh();
      t.more().click();
      const second = t.items()[1]!;
      second.focus();

      await t.button.refresh();

      expect(t.menu().hidden).toBe(false);
      expect(document.activeElement).toBe(t.items()[1]);
      expect(document.activeElement).not.toBe(second);
    });
  });

  describe('events', () => {
    it('refreshes once for a burst of events', async () => {
      vi.useFakeTimers();
      const t = setup();
      await t.button.refresh();
      expect(t.launchOverview).toHaveBeenCalledTimes(1);

      const burst = ['launch.state_changed', 'launch.state_changed', 'work_item.state_changed', 'integration.completed', 'work_item.archived', 'work_item.deleted'];
      for (const [at, type] of burst.entries()) {
        if (at > 0) await vi.advanceTimersByTimeAsync(100);
        t.button.onEvent(event(type));
      }
      // Each event restarts the 300 ms wait: 500 ms in, nothing has been asked yet.
      expect(t.launchOverview).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(299);
      expect(t.launchOverview).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(t.launchOverview).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(2000);
      expect(t.launchOverview).toHaveBeenCalledTimes(2);
    });

    it('ignores events that do not change what can be opened', async () => {
      vi.useFakeTimers();
      const t = setup();
      await t.button.refresh();

      for (const type of ['launch.progress', 'launch.log', 'work_item.comment_added', 'chat.message_created']) t.button.onEvent(event(type));
      await vi.advanceTimersByTimeAsync(1000);

      expect(t.launchOverview).toHaveBeenCalledTimes(1);
    });

    it('shows the change a launch event brings', async () => {
      vi.useFakeTimers();
      const t = setup();
      await t.button.refresh();
      expect(t.main().textContent).toBe('Open');

      const running = environment();
      t.state.overview = overviewOf({ targets: [{ ...newest, environmentId: running.id }, main], environments: [running] });
      t.button.onEvent(event('launch.state_changed'));
      await vi.advanceTimersByTimeAsync(300);

      expect(t.main().textContent).toBe('Open: a1b2c3d4');
    });

    it('a throw while the tabs or the dialog handle an event never reaches the board, and the button still refreshes (M5)', async () => {
      vi.useFakeTimers();
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const t = setup();
      await t.button.refresh();
      t.openDialog.mockReturnValueOnce({ onEvent: () => { throw new Error('dialog broke'); } });
      t.main().click();
      vi.spyOn(t.button.pendingTabs, 'onEvent').mockImplementation(() => { throw new Error('tabs broke'); });

      expect(() => t.button.onEvent(event('launch.state_changed'))).not.toThrow();
      expect(errors).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(300);
      expect(t.launchOverview).toHaveBeenCalledTimes(2);
      errors.mockRestore();
    });

    it('passes every event to the waiting tabs and to the dialog it opened last', async () => {
      const t = setup();
      await t.button.refresh();
      const first = { onEvent: vi.fn() };
      const second = { onEvent: vi.fn() };
      t.openDialog.mockReturnValueOnce(first).mockReturnValueOnce(second);

      const tabs = vi.spyOn(t.button.pendingTabs, 'onEvent');
      t.button.onEvent(event('launch.progress'));
      t.main().click();
      const types = ['launch.progress', 'launch.log', 'launch.state_changed', 'chat.message_created'];
      for (const type of types) t.button.onEvent(event(type));
      expect(first.onEvent.mock.calls.map(([e]) => (e as ServerEvent).type)).toEqual(types);
      // The tabs Start opened do not depend on a dialog: they hear every event, before and after one opens.
      expect(tabs).toHaveBeenCalledTimes(types.length + 1);

      // Manage running opens another one: from then on only that one hears the stream.
      t.state.overview = overviewOf({ environments: [environment({ state: 'preparing' })] });
      await t.button.refresh();
      t.more().click();
      t.items().find((i) => i.textContent!.includes('Manage running'))!.click();
      t.button.onEvent(event('launch.log'));
      expect(first.onEvent).toHaveBeenCalledTimes(types.length);
      expect(second.onEvent).toHaveBeenCalledTimes(1);
    });
  });

  it('writes its words in the language of the page', async () => {
    overwriteGetLocale(() => 'hu');
    const running = environment();
    const t = setup(overviewOf({ targets: [{ ...newest, environmentId: running.id }, main], environments: [running] }));
    await t.button.refresh();

    expect(t.main().textContent).toBe('Megnyitás: a1b2c3d4');
    t.more().click();
    expect(t.items().at(-1)!.textContent).toBe('Futó környezetek kezelése…');
  });
});

describe('tabs opened by Start & open (Ruling 28)', () => {
  const plan: LaunchPlan & { digest: string } = {
    target: { kind: 'task', workItemId: TASK_NEW }, title: 'Add CSV export to campaign report', cwd: '/wt/t', branch: 'orq/t', aheadOfMain: 1,
    ports: { app: 4412 }, url: 'http://localhost:4412', recipeSource: 'repo', database: { mode: 'none', migrations: [], copyName: null, recreate: false },
    checks: [], steps: [], services: [], lines: ['# runs in /wt/t'], warnings: [], blockers: [], alreadyServing: false, missingPrograms: [], digest: 'd',
  };

  /** The button with real launch dialogs, as main.ts wires them; every tab Start opens is recorded. */
  function wired(overviews: Record<string, LaunchOverview>) {
    const state = { project: 'p1' };
    const tabs: Array<{ navigate: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = [];
    const launchOverview = vi.fn(async (projectId: string) => overviews[projectId]!);
    const client = {
      launchOverview,
      launchPlan: vi.fn(async () => plan),
      launchStart: vi.fn(async () => environment({ state: 'preparing', url: null })),
      launchLog: vi.fn(async () => ({ text: '' })),
    } as unknown as OrqestriaClient;
    const pendingTab = () => {
      const tab = { navigate: vi.fn(), close: vi.fn() };
      tabs.push(tab);
      return tab;
    };
    const button = new OpenProjectButton({
      client,
      projectId: () => state.project,
      openDialog: (target, overview, pendingTabs) => openLaunchDialog({ client, projectId: state.project, target, overview, onEditRecipe: () => undefined, pendingTab, pendingTabs }),
    });
    document.body.appendChild(button.el);
    const dialog = () => document.querySelector<HTMLDialogElement>('dialog.launch');
    return {
      state, tabs, button, launchOverview, overviews,
      main: () => button.el.querySelector<HTMLButtonElement>('.open-project__main')!,
      start: () => dialog()!.querySelector<HTMLButtonElement>('[data-action="start"]')!.click(),
      closeDialog: () => dialog()!.querySelector<HTMLButtonElement>('.launch__close')!.click(),
      dialog,
    };
  }
  const progressOf = (env: EnvironmentView): ServerEvent => ({ projectId: 'p1', type: 'launch.progress', payload: { environment: env }, createdAt: '2026-10-19T10:00:00.000Z' });
  const flush = async () => {
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
  };

  it('a tab still closes when its environment fails after its dialog closed and another one opened', async () => {
    vi.useFakeTimers();
    const w = wired({ p1: overviewOf() });
    await w.button.refresh();
    w.main().click();
    await flush();
    w.start();
    await flush();
    expect(w.tabs).toHaveLength(1);
    w.closeDialog();
    expect(w.dialog()).toBeNull();
    // Still preparing, so the button opens a dialog again.
    w.main().click();
    await flush();
    expect(w.dialog()).not.toBeNull();

    w.button.onEvent(progressOf(environment({ state: 'failed', url: null })));
    expect(w.tabs[0]!.close).toHaveBeenCalledTimes(1);
    expect(w.tabs[0]!.navigate).not.toHaveBeenCalled();
  });

  it('a tab started before a project switch is settled by asking its project, then the asking stops', async () => {
    vi.useFakeTimers();
    const w = wired({ p1: overviewOf(), p2: overviewOf({ targets: [main] }) });
    await w.button.refresh();
    w.main().click();
    await flush();
    w.start();
    await flush();
    w.closeDialog();
    w.state.project = 'p2';
    await w.button.refresh();

    // p1's events no longer arrive; its overview says the environment runs.
    w.overviews.p1 = overviewOf({ environments: [environment({ state: 'running', url: 'http://localhost:4412' })] });
    await vi.advanceTimersByTimeAsync(3000);
    expect(w.launchOverview).toHaveBeenCalledWith('p1');
    expect(w.tabs[0]!.navigate).toHaveBeenCalledWith('http://localhost:4412');

    const asked = w.launchOverview.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(w.launchOverview).toHaveBeenCalledTimes(asked);
  });
});

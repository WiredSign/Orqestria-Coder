/**
 * "Open project", the split button at the right end of the topbar. The main part opens the chosen
 * target: straight to its address when it already runs (or is a remote URL), otherwise through the
 * launch dialog, which plans and starts it. The ▾ part picks the target: a finished task's branch,
 * `main`, or a remote address from the recipe, and "Manage running…" brings back the dialog of an
 * environment that is on. The choice is remembered per project in this browser.
 *
 * The button also keeps the tabs Start & open opened (app/pendingTabs.ts): it outlives the dialogs,
 * so such a tab reaches the app (or closes) even after its dialog was closed or replaced, or the
 * project was switched. The stream's events go to those tabs first, then to the dialog opened last.
 */
import { m } from '@orqestria/i18n';
import type { EnvironmentView, LaunchOverview, LaunchTargetRef, LaunchTargetView, OrqestriaClient, ServerEvent } from '../src/client/api';
import { h, icon } from '../src/dom';
import type { LaunchDialog } from './launchDialog';
import { PendingTabs } from './pendingTabs';

export interface OpenProjectOptions {
  client: Pick<OrqestriaClient, 'launchOverview' | 'launchSetup'>;
  /** The selected project, read every time it is needed. */
  projectId: () => string | null;
  /**
   * Opens the launch dialog on a target (or on a running environment, from "Manage running…"), with
   * the registry its Start hands the opened tab to. What it returns gets the stream's events until
   * another dialog is opened.
   */
  openDialog: (target: LaunchTargetRef, overview: LaunchOverview, pendingTabs: PendingTabs) => Pick<LaunchDialog, 'onEvent'> | undefined;
  /** Where an address is shown; a new browser tab unless a test or the host says otherwise. */
  open?: (url: string) => void;
  /**
   * A project without a usable recipe: an agent makes it openable in an Agent Hub task (spec 4.2),
   * started by the server or already open; this shows that task's conversation. Without it such a
   * project leaves the button off.
   */
  onSetUp?: (conversationId: string) => void;
  /** Opens the recipe editor, for a person who writes the recipe themselves. */
  onEditRecipe?: () => void;
}

/** What changes the targets or the state of an environment: the overview is asked for again. */
const REFRESH_EVENTS = new Set(['launch.state_changed', 'chat.launch_recipe_applied', 'chat.task_updated', 'integration.completed', 'work_item.state_changed', 'work_item.archived', 'work_item.deleted']);
/** A burst of events, such as a task finishing, asks once. */
const REFRESH_DELAY_MS = 300;
const STORAGE_PREFIX = 'orqestria.launchTarget.';

/** The same identity in the menu and in storage. */
function keyOf(target: LaunchTargetView): string {
  if (target.kind === 'task') return `task:${target.workItemId}`;
  return target.kind === 'main' ? 'main' : `remote:${target.url}`;
}

/** A target the launch dialog can start, as opposed to a remote address, which is only opened. */
type StartableTarget = Exclude<LaunchTargetView, { kind: 'remote' }>;
type TaskTarget = Extract<LaunchTargetView, { kind: 'task' }>;

function refOf(target: StartableTarget): LaunchTargetRef {
  return target.kind === 'task' ? { kind: 'task', workItemId: target.workItemId } : { kind: 'main' };
}

/** Newest first; tasks finished at the same moment stay in the order the server gave. */
function tasksNewestFirst(targets: LaunchTargetView[]): TaskTarget[] {
  const tasks = targets.filter((t): t is TaskTarget => t.kind === 'task');
  return tasks.sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
}

/** The newest finished task, else `main`, else the first remote address. */
function defaultTarget(targets: LaunchTargetView[]): LaunchTargetView | null {
  return tasksNewestFirst(targets)[0] ?? targets.find((t) => t.kind === 'main') ?? targets.find((t) => t.kind === 'remote') ?? null;
}

function environmentOf(overview: LaunchOverview, target: LaunchTargetView): EnvironmentView | null {
  if (target.kind === 'remote' || target.environmentId === null) return null;
  return overview.environments.find((env) => env.id === target.environmentId) ?? null;
}

/** The address of an environment that answers, else null: a starting or failed one has nothing to open. */
function runningUrl(env: EnvironmentView | null): string | null {
  return env?.state === 'running' ? env.url : null;
}

/** The app's port: the one the environment was given, else the one in its address. */
function portOf(env: EnvironmentView, url: string): number | null {
  if (env.ports.app) return env.ports.app;
  try {
    return Number(new URL(url).port) || null;
  } catch {
    return null;
  }
}

function isWebAddress(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

function openInNewTab(url: string): void {
  window.open(url, '_blank', 'noopener');
}

const REF_MAX = 10;

/** The reference a running target carries in the label: the start of the task's id, or the branch of `main`, cut to ten characters (the tooltip keeps it whole). */
function shortRef(target: StartableTarget): string {
  const ref = target.kind === 'task' ? target.workItemId.slice(0, 8) : target.branch;
  return ref.length > REF_MAX ? `${ref.slice(0, REF_MAX - 1)}…` : ref;
}

function labelOf(target: LaunchTargetView): string {
  if (target.kind === 'task') return target.title;
  return target.kind === 'main' ? target.branch : target.name;
}

/**
 * No usable recipe: `error` is the server's reason when one is there but cannot be read; `task` is
 * the open Agent Hub task in which an agent makes the project openable, if there is one.
 */
interface SetUp { error: string | null; task: LaunchOverview['setup'] }

const ITEM_ICON = { task: 'bx-git-branch', main: 'bx-folder-open', remote: 'bx-link-external' } as const;

let mounted = 0;

export class OpenProjectButton {
  readonly el: HTMLElement;
  /** The tabs Start & open opened, followed until their environment runs, fails or stops. */
  readonly pendingTabs: PendingTabs;
  private readonly d: Required<Omit<OpenProjectOptions, 'onSetUp' | 'onEditRecipe'>> & Pick<OpenProjectOptions, 'onSetUp' | 'onEditRecipe'>;
  private readonly main: HTMLButtonElement;
  private readonly dot: HTMLElement;
  private readonly label: HTMLElement;
  private readonly more: HTMLButtonElement;
  private readonly menu: HTMLElement;
  /** Why the button is off, read with both parts (aria-describedby); the same text is their tooltip. */
  private readonly reason: HTMLElement;
  /** The project the answer below belongs to. */
  private loadedFor: string | null = null;
  private overview: LaunchOverview | null = null;
  private failed = false;
  /** Why the last hand-over to an agent did not go through, shown on the button until the next one. */
  private setUpError: string | null = null;
  /** Numbers the requests, so an answer that was overtaken is dropped. */
  private requests = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The dialog opened last: it shows its environment as the events come. */
  private dialog: Pick<LaunchDialog, 'onEvent'> | null = null;
  /** What was picked in this page, for when storage is blocked. */
  private readonly picks = new Map<string, string>();
  private readonly onOutsideClick = (event: Event): void => {
    if (!event.composedPath().includes(this.el)) this.closeMenu(false);
  };

  constructor(o: OpenProjectOptions) {
    this.d = { client: o.client, projectId: o.projectId, openDialog: o.openDialog, open: o.open ?? openInNewTab, onSetUp: o.onSetUp, onEditRecipe: o.onEditRecipe };
    this.pendingTabs = new PendingTabs({ client: o.client });
    this.dot = h('span', { class: 'open-project__dot', 'data-running': 'false', 'aria-hidden': 'true' });
    this.label = h('span', { class: 'open-project__label' });
    this.main = h('button', { type: 'button', class: 'open-project__main' }, this.dot, this.label);
    this.more = h('button', { type: 'button', class: 'open-project__more', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, icon('bx-chevron-down'));
    this.menu = h('div', { class: 'open-project__menu', role: 'menu', hidden: true });
    this.reason = h('span', { class: 'visually-hidden', id: `open-project-reason-${++mounted}` });
    this.el = h('div', { class: 'open-project', role: 'group' }, this.main, this.more, this.menu, this.reason);

    this.main.addEventListener('click', () => this.activate());
    this.more.addEventListener('click', () => (this.menu.hidden ? this.openMenu(true) : this.closeMenu(false)));
    this.el.addEventListener('keydown', (event) => this.onKeydown(event));
    this.render();
  }

  /** The target a click on the main part would use; null while the button is disabled. */
  get target(): LaunchTargetView | null {
    return this.state().target;
  }

  /** Asks the server again which targets exist and which environments run. Never rejects. */
  async refresh(): Promise<void> {
    const projectId = this.d.projectId();
    const request = ++this.requests;
    if (projectId === null) {
      this.loadedFor = null;
      this.overview = null;
      this.failed = false;
      this.render();
      return;
    }
    // Another project: what is shown belongs to the previous one, so show nothing of it while the answer is on its way.
    if (this.loadedFor !== projectId) this.render();
    let overview: LaunchOverview | null = null;
    try {
      overview = await this.d.client.launchOverview(projectId);
    } catch {
      // Handled below: the last answer for this project stays, and without one the button says so.
    }
    if (request !== this.requests) return;
    if (overview) {
      this.overview = overview;
    } else if (this.loadedFor !== projectId) {
      this.overview = null;
    }
    this.loadedFor = projectId;
    this.failed = this.overview === null;
    this.render();
  }

  /**
   * Every event of the project's stream passes through here: to the waiting tabs, the dialog, and
   * some to the button. It is called before the board handles the event, so a throw in the tabs or
   * the dialog is logged and goes no further (M5).
   */
  onEvent(event: ServerEvent): void {
    try {
      this.pendingTabs.onEvent(event);
    } catch (error) {
      console.error('Open project: the waiting tabs could not handle an event', error); // i18n-ignore: developer log
    }
    try {
      this.dialog?.onEvent(event);
    } catch (error) {
      console.error('Open project: the dialog could not handle an event', error); // i18n-ignore: developer log
    }
    if (!REFRESH_EVENTS.has(event.type)) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, REFRESH_DELAY_MS);
  }

  // ------------------------------------------------------------------ state

  /**
   * What the button shows right now. `reason` is why it is disabled: a sentence, an empty string
   * while the first answer is on its way, or null when it can be used. `setUp` is set when the
   * project has no usable recipe and the button offers to set its launch up instead.
   */
  private state(): { projectId: string | null; overview: LaunchOverview | null; target: LaunchTargetView | null; reason: string | null; setUp: SetUp | null } {
    const projectId = this.d.projectId();
    if (projectId === null) return { projectId, overview: null, target: null, reason: m.launch_button_no_project(), setUp: null };
    const overview = this.loadedFor === projectId ? this.overview : null;
    if (!overview) return { projectId, overview: null, target: null, reason: this.failed && this.loadedFor === projectId ? m.launch_button_unavailable() : '', setUp: null };
    if (overview.recipe === null) {
      if (this.d.onSetUp) return { projectId, overview, target: null, reason: null, setUp: { error: overview.recipeError ?? null, task: overview.setup ?? null } };
      return { projectId, overview, target: null, reason: overview.recipeError ?? m.launch_button_no_recipe(), setUp: null };
    }
    const key = this.rememberedKey(projectId);
    const target = overview.targets.find((t) => keyOf(t) === key) ?? defaultTarget(overview.targets);
    return { projectId, overview, target, reason: target ? null : '', setUp: null };
  }

  private rememberedKey(projectId: string): string | null {
    try {
      const stored = localStorage.getItem(STORAGE_PREFIX + projectId);
      if (stored !== null) return stored;
    } catch {
      // Blocked storage: what was picked in this page still counts.
    }
    return this.picks.get(projectId) ?? null;
  }

  private remember(projectId: string, key: string): void {
    this.picks.set(projectId, key);
    try {
      localStorage.setItem(STORAGE_PREFIX + projectId, key);
    } catch {
      // Blocked storage: kept for this page only.
    }
  }

  /** The environment "Manage running…" opens: the latest one that is preparing, running or failed. */
  private managed(overview: LaunchOverview): EnvironmentView | null {
    const live = overview.environments.filter((env) => env.state !== 'stopped');
    return live.sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''))[0] ?? null;
  }

  // ------------------------------------------------------------------ actions

  /** Refreshes the project's launch overview and opens the launch dialog on the current startable target. */
  async openModal(requested?: LaunchTargetRef): Promise<void> {
    await this.refresh();
    const { overview, target } = this.state();
    if (!overview) return;
    const startable = requested ? overview.targets.find(t => t.kind === requested.kind && (t.kind !== 'task' || requested.kind === 'task' && t.workItemId === requested.workItemId))
      : target && target.kind !== 'remote'
      ? target
      : overview.targets.find((t): t is StartableTarget => t.kind !== 'remote') ?? null;
    if (!startable || startable.kind === 'remote') return;
    this.dialog = this.d.openDialog(refOf(startable), overview, this.pendingTabs) ?? null;
  }

  private activate(): void {
    const { overview, target, setUp } = this.state();
    if (setUp) {
      void this.askToSetUp(setUp);
      return;
    }
    if (!overview || !target) return;
    if (target.kind === 'remote') {
      this.show(target.url);
      return;
    }
    const url = runningUrl(environmentOf(overview, target));
    if (url !== null) this.show(url);
    else this.dialog = this.d.openDialog(refOf(target), overview, this.pendingTabs) ?? null;
  }

  /**
   * Hands the set-up to an agent: the server starts the task (it gives the agent its own words about
   * a recipe it cannot read), or the open one is shown again. Never rejects: what went wrong is shown.
   */
  private async askToSetUp(setUp: SetUp): Promise<void> {
    this.closeMenu(false);
    const projectId = this.d.projectId();
    if (projectId === null || !this.d.onSetUp) return;
    if (setUp.task) {
      this.d.onSetUp(setUp.task.conversationId);
      return;
    }
    try {
      const started = await this.d.client.launchSetup(projectId);
      this.setUpError = null;
      this.d.onSetUp(started.conversationId);
      void this.refresh();
    } catch (error) {
      this.setUpError = error instanceof Error ? error.message : String(error);
      this.render();
    }
  }

  private show(url: string): void {
    if (isWebAddress(url)) this.d.open(url);
  }

  private pick(projectId: string, target: LaunchTargetView): void {
    this.remember(projectId, keyOf(target));
    this.closeMenu(true);
    this.render();
  }

  private manage(overview: LaunchOverview): void {
    const env = this.managed(overview);
    this.closeMenu(true);
    if (env) this.dialog = this.d.openDialog(env.workItemId === null ? { kind: 'main' } : { kind: 'task', workItemId: env.workItemId }, overview, this.pendingTabs) ?? null;
  }

  // ------------------------------------------------------------------ rendering

  private render(): void {
    const { projectId, overview, target, reason, setUp } = this.state();
    const disabled = reason !== null;
    // aria-disabled rather than disabled: the parts stay focusable, so a keyboard reaches them and hears why they are off.
    this.reason.textContent = reason ?? '';
    for (const part of [this.main, this.more]) {
      part.setAttribute('aria-disabled', String(disabled));
      if (reason) part.setAttribute('aria-describedby', this.reason.id);
      else part.removeAttribute('aria-describedby');
    }
    this.more.setAttribute('aria-label', m.launch_button_menu());
    this.menu.setAttribute('aria-label', m.launch_button_menu());
    this.el.setAttribute('aria-label', m.launch_button_label());

    // A remote address is only opened, so it never shows as running.
    const startable = target && target.kind !== 'remote' ? target : null;
    const env = overview && startable ? environmentOf(overview, startable) : null;
    const url = runningUrl(env);
    const port = env && url ? portOf(env, url) : null;
    this.dot.setAttribute('data-running', String(url !== null));
    const running = startable && port !== null;
    this.label.textContent = setUp
      ? (setUp.task ? m.launch_button_setting_up() : m.launch_button_set_up())
      : running ? m.launch_button_running({ ref: shortRef(startable) }) : m.launch_button_open();

    const targetTitle = !target ? '' : running ? m.launch_button_target_running({ target: labelOf(target), port: String(port) }) : m.launch_button_target({ target: labelOf(target) });
    this.main.title = setUp ? this.setUpTitle(setUp) : reason ?? targetTitle;
    this.more.title = reason ?? m.launch_button_menu();

    if (disabled && !this.menu.hidden) this.closeMenu(false);
    if (setUp) this.renderSetUpMenu(setUp);
    else this.renderMenu(projectId, overview, target);
  }

  /** What the set-up button says it does: the agent's task as it stands, else what a click starts. */
  private setUpTitle(setUp: SetUp): string {
    if (setUp.task) return setUp.task.status === 'choosing' ? m.launch_button_setting_up_choose() : m.launch_button_setting_up_title();
    return this.setUpError ?? setUp.error ?? m.launch_button_set_up_title();
  }

  /** Without a recipe the menu offers the two ways to get one: an agent makes it openable, or the person writes it. */
  private renderSetUpMenu(setUp: SetUp): void {
    const item = (key: string, iconName: string, text: string, run: () => void): HTMLButtonElement => {
      const button = h('button', { type: 'button', role: 'menuitem', class: 'open-project__item', 'data-key': key },
        icon(iconName, 'open-project__item-icon'),
        h('span', { class: 'open-project__item-label' }, text));
      button.addEventListener('click', run);
      return button;
    };
    const edit = this.d.onEditRecipe;
    this.menu.replaceChildren(
      item('set-up', 'bx-bot', setUp.task ? m.launch_menu_follow_agent() : m.launch_menu_set_up_agent(), () => void this.askToSetUp(setUp)),
      ...(edit ? [item('write', 'bx-edit', m.launch_menu_write_recipe(), () => {
        this.closeMenu(false);
        edit();
      })] : []),
    );
  }

  private renderMenu(projectId: string | null, overview: LaunchOverview | null, chosen: LaunchTargetView | null): void {
    const focused = this.menu.contains(document.activeElement) ? document.activeElement?.getAttribute('data-key') : null;
    this.menu.replaceChildren();
    if (!projectId || !overview || !chosen) return;

    const tasks = tasksNewestFirst(overview.targets);
    const groups: HTMLElement[][] = [
      tasks.map((t) => this.targetItem(projectId, overview, t, chosen)),
      overview.targets.filter((t) => t.kind === 'main').map((t) => this.targetItem(projectId, overview, t, chosen)),
      overview.targets.filter((t) => t.kind === 'remote').map((t) => this.targetItem(projectId, overview, t, chosen)),
      this.managed(overview) ? [this.manageItem(overview)] : [],
    ].filter((group) => group.length > 0);
    groups.forEach((group, at) => {
      if (at > 0) this.menu.appendChild(h('div', { class: 'open-project__separator', role: 'separator' }));
      this.menu.append(...group);
    });

    if (focused) this.items().find((item) => item.getAttribute('data-key') === focused)?.focus();
  }

  private targetItem(projectId: string, overview: LaunchOverview, target: LaunchTargetView, chosen: LaunchTargetView): HTMLButtonElement {
    const checked = keyOf(target) === keyOf(chosen);
    const chips: HTMLElement[] = [];
    if (target.kind === 'task') {
      chips.push(h('span', { class: 'open-project__chip', 'data-state': target.state }, target.state === 'done' ? m.launch_state_done() : m.launch_state_waiting_approval()));
    }
    if (runningUrl(environmentOf(overview, target)) !== null) {
      chips.push(h('span', { class: 'open-project__chip', 'data-state': 'running' }, m.launch_state_running()));
    }
    const item = h('button', {
      type: 'button', role: 'menuitemradio', class: 'open-project__item', 'aria-checked': String(checked), 'data-key': keyOf(target), title: labelOf(target),
    },
    icon(ITEM_ICON[target.kind], 'open-project__item-icon'),
    h('span', { class: 'open-project__item-label' }, labelOf(target)),
    ...chips,
    checked ? icon('bx-check', 'open-project__item-check') : null);
    item.addEventListener('click', () => this.pick(projectId, target));
    return item;
  }

  private manageItem(overview: LaunchOverview): HTMLButtonElement {
    const item = h('button', { type: 'button', role: 'menuitem', class: 'open-project__item', 'data-key': 'manage' },
      icon('bx-cog', 'open-project__item-icon'),
      h('span', { class: 'open-project__item-label' }, m.launch_menu_manage()));
    item.addEventListener('click', () => this.manage(overview));
    return item;
  }

  // ------------------------------------------------------------------ the menu

  private items(): HTMLButtonElement[] {
    return [...this.menu.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)')];
  }

  private openMenu(focusFirst: boolean): void {
    if (this.more.getAttribute('aria-disabled') === 'true') return;
    this.menu.hidden = false;
    this.more.setAttribute('aria-expanded', 'true');
    document.addEventListener('click', this.onOutsideClick);
    if (focusFirst) this.items()[0]?.focus();
  }

  private closeMenu(returnFocus: boolean): void {
    this.menu.hidden = true;
    this.more.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', this.onOutsideClick);
    if (returnFocus) this.more.focus();
  }

  private onKeydown(event: KeyboardEvent): void {
    const open = !this.menu.hidden;
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      this.closeMenu(true);
      return;
    }
    if (!open) {
      if (event.target === this.more && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        this.openMenu(true);
      }
      return;
    }
    if (event.key === 'Tab') {
      this.closeMenu(false);
      return;
    }
    const items = this.items();
    const at = items.indexOf(event.target as HTMLButtonElement);
    const last = items.length - 1;
    const moves: Record<string, number> = { ArrowDown: at >= last ? 0 : at + 1, ArrowUp: at <= 0 ? last : at - 1, Home: 0, End: last };
    const next = moves[event.key];
    if (next === undefined) return;
    event.preventDefault();
    items[next]?.focus();
  }
}

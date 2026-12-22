/**
 * The "Open project" dialog (spec "The modal: two panels" and "Failure handling", the approved
 * mockup's three states): the steps on the left, a dark terminal with tabs on the right
 * (app/launchTerminal.ts), the actions of the state at the bottom.
 *
 * - The state follows the target's environment: none or stopped → the plan (asked from the
 *   server), preparing → progress, failed → the failure, running → running. `launch.progress`
 *   moves it along; a `launch.state_changed` whose progress never arrived is caught up from the
 *   overview.
 * - The plan shown is always the server's answer for the choices made: every switch asks for the
 *   plan again, so its lines, blockers and `digest` are those of what will run, and Start sends
 *   that digest (Ruling 20). The choices sent are only those that differ from the plan's defaults.
 *   Commit and Stash are one choice: ticking one unticks the other, in the choices that are sent (M10).
 * - Start & open opens the browser tab inside the click (browsers block a later one), then starts,
 *   and hands the tab to the registry the Open project button owns (app/pendingTabs.ts). That
 *   sends it to the app when the environment runs and closes it when it fails or stops, whatever
 *   happens to this dialog meanwhile (Ruling 28). When the browser does not allow the tab, the
 *   start goes on, the dialog says so, and once the app runs it points at Open ↗ instead.
 * - Texts the server wrote (labels, reasons, warnings, blockers, errors, log lines, task titles)
 *   are shown as they are; everything else comes from the `launch` catalog.
 */
import { getLocale, m } from '@orqestria/i18n';
import {
  ApiError,
  type EnvironmentView,
  type LaunchOverview,
  type LaunchPlan,
  type LaunchTargetRef,
  type LaunchTargetView,
  type OrqestriaClient,
  type PlanService,
  type PlanStep,
  type ServerEvent,
  type ServiceView,
  type StepView,
  type LaunchToolId,
  type ToolInstallJob,
} from '../src/client/api';
import { showProgram } from '../src/client/launchPrograms';
import { h, icon } from '../src/dom';
import { LaunchTerminal, PLAN_TAB, type TerminalTab } from './launchTerminal';
import { openPendingTab, type PendingTab } from './pendingTab';
import type { PendingTabs } from './pendingTabs';

export interface LaunchDialogOptions {
  client: OrqestriaClient;
  projectId: string;
  target: LaunchTargetRef;
  overview: LaunchOverview;
  /**
   * Opens the recipe editor (app/recipeEditor.ts). `saved` is for the editor to call once the recipe
   * was saved: the dialog then plans again, because the steps and services may have changed.
   */
  onEditRecipe: (saved: () => void) => void;
  /** Opens a new conversation in the Agent Hub with the failure and its log, to find the cause and fix it. */
  onFixWithAgent?: (prompt: string) => void;
  /** Shows the Agent Hub conversation a failure already went to (`handedTo`), where an agent fixes it. */
  onShowConversation?: (conversationId: string) => void;
  /** Opens the tab the app will show in, inside the Start click. `openPendingTab` unless a test says otherwise. */
  pendingTab?: () => PendingTab | null;
  /** Takes the tab once Start succeeded, and follows its environment from then on. */
  pendingTabs: Pick<PendingTabs, 'add'>;
}

export interface LaunchDialog {
  readonly el: HTMLDialogElement;
  /** Every event of the project's stream; the dialog picks what concerns it. */
  onEvent(event: ServerEvent): void;
  close(): void;
}

type Plan = LaunchPlan & { digest: string };
type State = 'plan' | 'progress' | 'failure' | 'running';
type StartableTarget = Exclude<LaunchTargetView, { kind: 'remote' }>;
type Failure = { kind: 'step'; index: number; label: string } | { kind: 'service'; id: string; label: string };

/** The log tab of the setup steps on the server; every service's tab is its id. */
const SETUP_TAB = 'setup';
/** `launch.state_changed` comes just before the `launch.progress` of the same change: give that a moment. */
const RESYNC_DELAY_MS = 600;
/** A started app opens in a tab that cannot reach back into Orqestria. */
const LINK_REL = 'noopener noreferrer'; // i18n-ignore: a link attribute

let opened = 0;

function stateOf(env: EnvironmentView | null): State {
  if (!env || env.state === 'stopped') return 'plan';
  if (env.state === 'preparing') return 'progress';
  return env.state === 'failed' ? 'failure' : 'running';
}

function isWebAddress(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function messageOf(error: unknown): string {
  return error instanceof ApiError ? error.message : String(error);
}

function unit(value: number, name: 'second' | 'minute' | 'hour'): string {
  return new Intl.NumberFormat(getLocale(), { style: 'unit', unit: name, unitDisplay: 'short', maximumFractionDigits: 0 }).format(value);
}

function seconds(ms: number): string {
  return unit(Math.round(ms / 1000), 'second');
}

/** How long an environment has been up: seconds, then minutes, then hours. */
function uptime(startedAt: string): string | null {
  const ms = Date.now() - Date.parse(startedAt);
  if (!Number.isFinite(ms)) return null;
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return seconds(Math.max(0, ms));
  return minutes < 60 ? unit(minutes, 'minute') : unit(Math.floor(minutes / 60), 'hour');
}

function sameTarget(view: StartableTarget, ref: LaunchTargetRef): boolean {
  return view.kind === 'task' ? ref.kind === 'task' && ref.workItemId === view.workItemId : ref.kind === 'main';
}

function refOf(view: StartableTarget): LaunchTargetRef {
  return view.kind === 'task' ? { kind: 'task', workItemId: view.workItemId } : { kind: 'main' };
}

function isEnvironmentView(value: unknown): value is EnvironmentView {
  if (!value || typeof value !== 'object') return false;
  const env = value as Partial<EnvironmentView>;
  return typeof env.id === 'string' && typeof env.state === 'string' && Array.isArray(env.steps) && Array.isArray(env.services);
}

/** The failed step or service of a failed environment. */
function failureOf(env: EnvironmentView | null): Failure | null {
  if (env?.state !== 'failed') return null;
  const named = (id: string) => env.failedStep === null || env.failedStep === id;
  const index = env.steps.findIndex((step) => step.status === 'failed' && named(step.id));
  if (index >= 0) return { kind: 'step', index, label: env.steps[index]!.label };
  const service = env.services.find((s) => s.status === 'failed' && named(s.id));
  return service ? { kind: 'service', id: service.id, label: service.label } : null;
}

/** Whether the server refused a start because what would run is not the plan that was shown (Ruling 20). */
function planChanged(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 409) return false;
  const details = error.details;
  return Boolean(details) && typeof details === 'object' && (details as { reason?: unknown }).reason === 'plan_changed';
}

/** The environment to stop at the limit: `details.oldest` of the server's refusal. */
function oldestOf(details: unknown): { environmentId: string; name: string } | null {
  if (!details || typeof details !== 'object') return null;
  const oldest = (details as { oldest?: unknown }).oldest;
  if (typeof oldest === 'string') return { environmentId: oldest, name: oldest.slice(0, 8) };
  if (!oldest || typeof oldest !== 'object') return null;
  const { environmentId, title, workItemId } = oldest as Record<string, unknown>;
  if (typeof environmentId !== 'string') return null;
  const name = typeof title === 'string' && title !== '' ? title : typeof workItemId === 'string' ? workItemId.slice(0, 8) : environmentId.slice(0, 8);
  return { environmentId, name };
}

/** Rebuilds part of the dialog and gives the focus back to the control that had it (by `data-focus`). */
function keepFocus(container: HTMLElement, rebuild: () => void, fallback: () => HTMLElement | null): void {
  const active = document.activeElement;
  const key = active instanceof HTMLElement && container.contains(active) ? active.dataset.focus : undefined;
  rebuild();
  if (key === undefined) return;
  const again = [...container.querySelectorAll<HTMLElement>('[data-focus]')].find((el) => el.dataset.focus === key && !(el as HTMLButtonElement).disabled);
  (again ?? fallback())?.focus();
}

/** Product names, not translated. */
const TOOL_NAMES: Record<LaunchToolId, string> = { node: 'Node.js', pnpm: 'pnpm', yarn: 'Yarn', bun: 'Bun', php: 'PHP + Composer', android: 'Android SDK' }; // i18n-ignore
const toolNames = (tools: LaunchToolId[]): string => tools.map((tool) => TOOL_NAMES[tool]).join(', ');

function sectionLabel(text: string): HTMLElement {
  return h('div', { class: 'launch__label' }, text);
}

const STEP_TONE: Record<StepView['status'], string> = { done: 'ok', running: 'run', pending: 'do', skipped: 'skip', failed: 'bad' };
const SERVICE_TONE: Record<ServiceView['status'], string> = { pending: 'skip', starting: 'run', ready: 'live', failed: 'bad', stopped: 'skip' };

class LaunchDialogView implements LaunchDialog {
  readonly el: HTMLDialogElement;
  private readonly d: Required<Pick<LaunchDialogOptions, 'client' | 'projectId' | 'onEditRecipe' | 'pendingTab' | 'pendingTabs'>> & Pick<LaunchDialogOptions, 'onFixWithAgent' | 'onShowConversation'>;
  private readonly prefix: string;
  private readonly targets: StartableTarget[];
  private readonly envs = new Map<string, EnvironmentView>();
  private target: LaunchTargetRef;
  private env: EnvironmentView | null = null;
  private plan: Plan | null = null;
  private planLoading = false;
  private planError: string | null = null;
  /** Numbers the plan requests, so an answer that was overtaken is dropped. */
  private planRequests = 0;
  /** The person's switches that differ from the plan's defaults. */
  private choices: Record<string, boolean> = {};
  private readonly defaults = new Map<string, boolean>();
  private commitMessage = '';
  /** A start or an action is on its way. */
  private working = false;
  private notice: { text: string; alert: boolean } | null = null;
  private offer: { environmentId: string; name: string } | null = null;
  private sentBack = false;
  /** The browser did not let Start open its tab: the app has to be opened with Open ↗. */
  private tabBlocked = false;
  /** The state the terminal last chose a tab for. */
  private shownState: State | null = null;
  /** The start (`startedAt`) the terminal's logs belong to, and the tabs already filled from the server. */
  private logRun: string | null = null;
  private readonly fetched = new Set<string>();
  private resyncTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  /** The missing-programs install this dialog started, while it runs. */
  private installing: ToolInstallJob | null = null;

  private readonly closeButton: HTMLButtonElement;
  private readonly chip: HTMLElement;
  private readonly picker: HTMLElement;
  private readonly pickerButton: HTMLButtonElement;
  private readonly menu: HTMLElement;
  private readonly meta: HTMLElement;
  private readonly steps: HTMLElement;
  private readonly terminal: LaunchTerminal;
  private readonly notes: HTMLElement;
  private readonly footer: HTMLElement;

  constructor(o: LaunchDialogOptions) {
    this.d = {
      client: o.client, projectId: o.projectId, onEditRecipe: o.onEditRecipe, onFixWithAgent: o.onFixWithAgent, onShowConversation: o.onShowConversation, pendingTab: o.pendingTab ?? (() => openPendingTab()), pendingTabs: o.pendingTabs,
    };
    this.prefix = `launch-${++opened}`;
    this.target = o.target;
    this.targets = o.overview.targets.filter((t): t is StartableTarget => t.kind !== 'remote');
    for (const env of o.overview.environments) this.envs.set(env.id, env);

    const titleId = `${this.prefix}-title`;
    this.el = h('dialog', { class: 'cai-dialog cai-dialog--wide launch', 'aria-labelledby': titleId });
    this.closeButton = h('button', { type: 'button', class: 'launch__close', 'aria-label': m.launch_dialog_close() }, icon('bx-x'));
    this.chip = h('span', { class: 'launch__chip', hidden: true });
    this.pickerButton = h('button', { type: 'button', class: 'launch__picker-button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', title: m.launch_button_menu() });
    this.menu = h('div', { class: 'launch__menu', role: 'menu', hidden: true, 'aria-label': m.launch_button_menu() });
    this.picker = h('div', { class: 'launch__picker' }, this.pickerButton, this.menu);
    this.meta = h('div', { class: 'launch__meta' });
    this.steps = h('div', { class: 'launch__steps' });
    this.terminal = new LaunchTerminal({ idPrefix: this.prefix, onShow: (key) => this.fillTab(key) });
    this.notes = h('div', { class: 'launch__notes' });
    this.footer = h('footer', { class: 'launch__foot' });
    this.el.append(
      h('header', { class: 'launch__head' },
        h('div', { class: 'launch__title' }, icon('bx-play', 'launch__title-icon'), h('h2', { id: titleId }, m.launch_button_label()), this.chip, this.closeButton),
        this.picker,
        this.meta),
      h('div', { class: 'launch__two' }, this.steps, this.terminal.el),
      this.notes,
      this.footer);

    this.closeButton.addEventListener('click', () => this.close());
    this.el.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.close();
    });
    this.pickerButton.addEventListener('click', () => (this.menu.hidden ? this.openMenu() : this.closeMenu(false)));
    this.picker.addEventListener('keydown', (event) => this.onPickerKeydown(event));
    this.el.addEventListener('click', (event) => {
      if (!this.menu.hidden && !event.composedPath().includes(this.picker)) this.closeMenu(false);
    });

    document.body.appendChild(this.el);
    this.el.showModal();
    this.load();
  }

  // ------------------------------------------------------------------ the public side

  onEvent(event: ServerEvent): void {
    if (this.closed) return;
    const payload = event.payload ?? {};
    if (event.type === 'launch.progress') {
      if (isEnvironmentView(payload.environment)) this.applyEnv(payload.environment);
      return;
    }
    if (event.type === 'launch.log') {
      const { environmentId, tab, lines } = payload;
      if (environmentId !== this.env?.id || typeof tab !== 'string' || !Array.isArray(lines)) return;
      this.terminal.append(tab, lines.filter((line): line is string => typeof line === 'string'));
      return;
    }
    if (event.type === 'launch.state_changed') {
      const { environmentId, workItemId, state } = payload;
      if (typeof environmentId !== 'string' || typeof state !== 'string') return;
      const ours = environmentId === this.env?.id || (this.env === null && (this.target.kind === 'task' ? workItemId === this.target.workItemId : workItemId === null));
      if (ours) this.scheduleResync(RESYNC_DELAY_MS, environmentId, state);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.el.open) this.el.close();
    this.el.remove();
  }

  // ------------------------------------------------------------------ state

  /** Shows the current target from scratch: its environment's state, or a fresh plan. */
  private load(): void {
    this.planRequests++;
    this.env = this.envFor(this.target);
    this.plan = null;
    this.planLoading = false;
    this.planError = null;
    this.choices = {};
    this.defaults.clear();
    this.commitMessage = '';
    this.notice = null;
    this.offer = null;
    this.sentBack = false;
    this.tabBlocked = false;
    this.shownState = null;
    this.terminal.reset();
    this.fetched.clear();
    this.logRun = this.env?.startedAt ?? null;
    if (stateOf(this.env) === 'plan') void this.requestPlan();
    this.render();
  }

  private belongs(env: EnvironmentView, target: LaunchTargetRef = this.target): boolean {
    if (env.projectId !== this.d.projectId) return false;
    return target.kind === 'task' ? env.workItemId === target.workItemId : env.mode === 'main';
  }

  private envFor(target: LaunchTargetRef): EnvironmentView | null {
    for (const env of this.envs.values()) if (this.belongs(env, target)) return env;
    return null;
  }

  /** An environment as the server last described it: from an answer, an event or the overview. */
  private applyEnv(env: EnvironmentView): void {
    this.envs.set(env.id, env);
    if (this.closed || !this.belongs(env)) return;
    const before = stateOf(this.env);
    this.env = env;
    const now = stateOf(env);
    if (now !== 'plan' && env.startedAt !== this.logRun) {
      // A new start: its logs begin empty on the server too.
      this.terminal.reset();
      this.fetched.clear();
      this.logRun = env.startedAt;
    }
    if (now !== 'failure') this.sentBack = false;
    if (now === 'plan') this.tabBlocked = false;
    if (now === 'plan' && before !== 'plan') {
      // Stopped: what comes next is a new start, planned again.
      this.plan = null;
      this.choices = {};
      this.defaults.clear();
      this.commitMessage = '';
      void this.requestPlan();
    }
    this.render();
  }

  private scheduleResync(delay: number, environmentId?: string, state?: string): void {
    clearTimeout(this.resyncTimer);
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = undefined;
      // The progress event came after all.
      if (environmentId !== undefined && this.envs.get(environmentId)?.state === state) return;
      void this.resync();
    }, delay);
  }

  private async resync(): Promise<void> {
    let overview: LaunchOverview;
    try {
      overview = await this.d.client.launchOverview(this.d.projectId);
    } catch {
      return; // the next event tries again
    }
    for (const env of overview.environments) this.applyEnv(env);
  }

  // ------------------------------------------------------------------ the plan

  private async requestPlan(): Promise<void> {
    const request = ++this.planRequests;
    const chosen = Object.keys(this.choices).length > 0 ? { ...this.choices } : null;
    this.planLoading = true;
    try {
      const { client, projectId } = this.d;
      const plan = chosen ? await client.launchPlan(projectId, this.target, chosen) : await client.launchPlan(projectId, this.target);
      if (request !== this.planRequests) return;
      this.acceptPlan(plan);
    } catch (error) {
      if (request !== this.planRequests) return;
      this.planError = messageOf(error);
      // The target runs already (started elsewhere, Ruling 17): show that instead.
      const details = error instanceof ApiError ? error.details : null;
      if (details && typeof details === 'object' && typeof (details as { environmentId?: unknown }).environmentId === 'string') this.scheduleResync(0);
    }
    this.planLoading = false;
    this.render();
  }

  private acceptPlan(plan: Plan): void {
    const items = [...plan.steps, ...plan.services];
    const ids = new Set(items.map((item) => item.id));
    for (const id of Object.keys(this.choices)) if (!ids.has(id)) delete this.choices[id];
    for (const item of items) if (!Object.hasOwn(this.choices, item.id)) this.defaults.set(item.id, item.on);
    this.plan = plan;
    this.planError = null;
  }

  /**
   * The recipe was saved in the editor: what the plan showed may be out of date, so it is planned
   * again from the defaults (the person's switches were about the old recipe). An environment that
   * is on its way keeps what it started with; the new recipe applies to the next start.
   */
  private recipeSaved(): void {
    if (this.closed || stateOf(this.env) !== 'plan') return;
    this.plan = null;
    this.planError = null;
    this.choices = {};
    this.defaults.clear();
    void this.requestPlan();
    this.render();
  }

  /**
   * A switch: shown at once, then the plan for the new choices replaces it (lines, blockers, digest).
   * Commit and Stash are one choice (M10): ticking one unticks the other in the choices too, so the
   * plan asked for and the digest Start sends are of what is shown.
   */
  private toggle(id: string, on: boolean): void {
    if (!this.plan) return;
    const changes = new Map<string, boolean>([[id, on]]);
    const saves = new Set(['git-commit', 'git-stash']);
    const ticked = this.plan.steps.find((step) => step.id === id);
    if (on && ticked && saves.has(ticked.action.type)) {
      for (const step of this.plan.steps) {
        if (step.id !== id && step.on && saves.has(step.action.type)) changes.set(step.id, false);
      }
    }
    for (const [key, value] of changes) {
      if (this.defaults.get(key) === value) delete this.choices[key];
      else this.choices[key] = value;
    }
    const flip = <T extends PlanStep | PlanService>(item: T): T => (changes.has(item.id) ? { ...item, on: changes.get(item.id)! } : item);
    this.plan = { ...this.plan, steps: this.plan.steps.map(flip), services: this.plan.services.map(flip) };
    void this.requestPlan();
    this.render();
  }

  private commitOn(plan: Plan): boolean {
    return plan.steps.some((step) => step.on && step.action.type === 'git-commit');
  }

  /** Start runs only the plan the server gave for the switches shown: not while it is asked for, or could not be had. */
  private canStart(): boolean {
    const plan = this.plan;
    if (!plan || this.planLoading || this.planError !== null || this.working || plan.alreadyServing || plan.blockers.length > 0) return false;
    return !this.commitOn(plan) || this.commitMessage.trim() !== '';
  }

  // ------------------------------------------------------------------ actions

  private onStart(): void {
    if (!this.canStart()) return;
    // Inside the click, before anything is awaited: a tab opened later is blocked as a popup.
    const tab = this.d.pendingTab();
    void this.start(tab);
  }

  private async start(tab: PendingTab | null): Promise<void> {
    const plan = this.plan;
    if (!plan) {
      tab?.close();
      return;
    }
    this.working = true;
    this.notice = null;
    this.offer = null;
    this.render();
    try {
      const commitMessage = this.commitOn(plan) ? this.commitMessage.trim() : undefined;
      const env = await this.d.client.launchStart(this.d.projectId, this.target, { ...this.choices }, commitMessage, plan.digest);
      if (tab) this.d.pendingTabs.add(this.d.projectId, env.id, tab);
      this.tabBlocked = tab === null;
      this.working = false;
      this.applyEnv(env);
    } catch (error) {
      tab?.close();
      this.working = false;
      this.startRefused(error);
    }
    this.render();
  }

  private startRefused(error: unknown): void {
    if (planChanged(error)) {
      // Ruling 20: what would run is not what was shown. Show the new plan; nothing starts.
      this.notice = { text: m.launch_plan_changed(), alert: false };
      void this.requestPlan();
      return;
    }
    this.notice = { text: messageOf(error), alert: true };
    this.offer = error instanceof ApiError ? oldestOf(error.details) : null;
  }

  /** At the limit of environments: stop the oldest, then start this one (a click, so the tab opens now). */
  private onStopOldest(): void {
    const offer = this.offer;
    if (!offer || !this.canStart()) return;
    const tab = this.d.pendingTab();
    void (async () => {
      this.working = true;
      this.offer = null;
      this.notice = null;
      this.render();
      try {
        await this.d.client.launchStop(offer.environmentId);
      } catch (error) {
        tab?.close();
        this.working = false;
        this.notice = { text: messageOf(error), alert: true };
        this.render();
        return;
      }
      this.working = false;
      await this.start(tab);
    })();
  }

  private async act(run: (environmentId: string) => Promise<EnvironmentView>): Promise<void> {
    const env = this.env;
    if (!env || this.working) return;
    this.working = true;
    this.notice = null;
    this.render();
    try {
      const next = await run(env.id);
      this.working = false;
      this.applyEnv(next);
    } catch (error) {
      this.working = false;
      this.notice = { text: messageOf(error), alert: true };
    }
    this.render();
  }

  private async sendBack(): Promise<void> {
    const env = this.env;
    if (!env || this.working) return;
    this.working = true;
    this.render();
    try {
      const { message } = await this.d.client.launchSendBack(env.id);
      this.sentBack = true;
      this.notice = { text: message, alert: false };
    } catch (error) {
      this.notice = { text: messageOf(error), alert: true };
    }
    this.working = false;
    this.render();
  }

  private async copyLog(): Promise<void> {
    const active = this.terminal.activeKey;
    const failure = failureOf(this.env);
    const key = active !== PLAN_TAB ? active : failure?.kind === 'service' ? failure.id : SETUP_TAB;
    try {
      await navigator.clipboard.writeText(this.terminal.text(key));
      this.notice = { text: m.launch_copied(), alert: false };
    } catch {
      this.notice = { text: m.launch_copy_failed(), alert: true };
    }
    this.render();
  }

  private async fixWithAgent(): Promise<void> {
    const env = this.env;
    if (!env || !this.d.onFixWithAgent || this.working) return;
    const active = this.terminal.activeKey;
    const failure = failureOf(env);
    const key = active !== PLAN_TAB ? active : failure?.kind === 'service' ? failure.id : SETUP_TAB;
    let log = this.terminal.text(key).trim();
    if (!log) {
      this.working = true;
      this.renderFooter();
      try {
        log = (await this.d.client.launchLog(env.id, key)).text.trim();
      } catch {
        // Sent with the error summary alone when the log cannot be read.
      }
      this.working = false;
    }
    if (this.closed) return;
    const view = this.targets.find((t) => sameTarget(t, this.target));
    const target = view?.kind === 'task' ? view.title : view?.kind === 'main' ? view.branch : (this.plan?.branch ?? this.plan?.title ?? 'main');
    const step = failure?.label ?? m.launch_tab_setup();
    const head = [m.launch_fix_prompt({ target, step }), env.error].filter((line): line is string => Boolean(line)).join('\n');
    const tail = log ? log.split('\n').slice(-40).join('\n').slice(-3000) : '';
    const prompt = tail ? `${head}\n\n${tail}` : head;
    this.close();
    this.d.onFixWithAgent(prompt);
  }

  /** A log tab is shown for the first time in this start: its earlier text comes from the server. */
  private fillTab(key: string): void {
    const env = this.env;
    if (key === PLAN_TAB || !env || stateOf(env) === 'plan' || this.fetched.has(key)) return;
    this.fetched.add(key);
    this.terminal.beginFill(key);
    const run = this.logRun;
    const current = () => this.env?.id === env.id && this.logRun === run;
    this.d.client.launchLog(env.id, key).then(({ text }) => {
      if (current()) this.terminal.fill(key, text);
    }, () => {
      if (!current()) return;
      this.fetched.delete(key);
      this.terminal.cancelFill(key);
    });
  }

  private switchTarget(view: StartableTarget): void {
    this.closeMenu(true);
    if (sameTarget(view, this.target)) return;
    this.target = refOf(view);
    this.load();
  }

  // ------------------------------------------------------------------ rendering

  private render(): void {
    if (this.closed) return;
    this.renderHeader();
    this.renderSteps();
    this.renderTerminal();
    this.renderNotes();
    this.renderFooter();
  }

  private renderHeader(): void {
    const chip = this.chipText();
    this.chip.hidden = chip === null;
    this.chip.textContent = chip?.text ?? '';
    this.chip.dataset.tone = chip?.tone ?? '';
    this.pickerButton.replaceChildren(...this.pickerContent(this.targets.find((t) => sameTarget(t, this.target)) ?? null), icon('bx-chevron-down', 'launch__picker-chevron'));
    this.renderMenu();
    // The port field keeps what the person is typing: an update while it has focus leaves it be.
    if (this.meta.contains(document.activeElement)) return;
    const meta = this.metaLine();
    const port = this.portField();
    this.meta.replaceChildren(meta, ...(port ? [meta ? ' · ' : '', port] : []));
    this.meta.hidden = meta === '' && !port;
  }

  /**
   * Main mode, before a start: the app port as a field. A new port is kept for the project and the
   * plan is made again on it; an empty field goes back to the recipe's port.
   */
  private portField(): HTMLElement | null {
    const port = this.plan?.ports.app;
    if (this.target.kind !== 'main' || stateOf(this.env) !== 'plan' || !port) return null;
    const input = h('input', {
      type: 'number', class: 'launch__port-input', min: '1', max: '65535', step: '1', value: String(port),
      'aria-label': m.launch_port_label(), title: m.launch_port_hint(), disabled: this.planLoading || this.working,
    }) as HTMLInputElement;
    input.addEventListener('keydown', (event) => { if (event.key === 'Enter') input.blur(); });
    input.addEventListener('change', () => void this.changePort(input.value.trim()));
    return h('label', { class: 'launch__port-field' }, m.launch_port_prefix(), input);
  }

  private async changePort(value: string): Promise<void> {
    const port = value === '' ? null : Number(value);
    if (port !== null && port === this.plan?.ports.app) return;
    try {
      await this.d.client.setLaunchPort(this.d.projectId, port);
      this.recipeSaved();
    } catch (error) {
      this.planError = messageOf(error);
      this.render();
    }
  }

  private chipText(): { text: string; tone: string } | null {
    const env = this.env;
    switch (stateOf(env)) {
      case 'plan':
        return null;
      case 'progress':
        return { text: m.launch_chip_preparing(), tone: 'run' };
      case 'failure': {
        const failure = failureOf(env);
        const text = failure?.kind === 'step' ? m.launch_chip_failed_step({ number: String(failure.index + 1) })
          : failure?.kind === 'service' ? m.launch_chip_failed_service({ name: failure.label }) : m.launch_chip_failed();
        return { text, tone: 'bad' };
      }
      case 'running': {
        const duration = env?.startedAt ? uptime(env.startedAt) : null;
        return { text: duration ? m.launch_chip_running({ duration }) : m.launch_chip_running_plain(), tone: 'ok' };
      }
    }
  }

  private pickerContent(view: StartableTarget | null): Array<Node | string> {
    if (view?.kind === 'task') {
      return [
        h('span', { class: 'launch__chip launch__chip--ref' }, `#${view.workItemId.slice(0, 8)}`),
        h('b', { class: 'launch__picker-title' }, view.title),
        h('span', { class: 'launch__chip', 'data-tone': view.state === 'done' ? 'muted' : 'warn' }, view.state === 'done' ? m.launch_state_done() : m.launch_state_waiting_approval()),
      ];
    }
    if (view?.kind === 'main') return [icon('bx-folder-open', 'launch__picker-icon'), h('b', { class: 'launch__picker-title' }, view.branch)];
    const fallback = this.target.kind === 'task' ? `#${this.target.workItemId.slice(0, 8)}` : (this.plan?.branch ?? this.plan?.title ?? '');
    return [h('b', { class: 'launch__picker-title' }, fallback)];
  }

  private metaLine(): string {
    const plan = this.plan;
    const parts: string[] = [];
    if (plan?.branch) parts.push(plan.branch);
    if (plan && plan.aheadOfMain !== null) parts.push(m.launch_meta_ahead({ count: plan.aheadOfMain }));
    const port = plan?.ports.app ?? this.env?.ports.app;
    // Main mode before a start shows the port as a field (`portField`).
    const asField = this.target.kind === 'main' && stateOf(this.env) === 'plan';
    if (port && !asField) parts.push(m.launch_meta_port({ port: String(port) }));
    return parts.join(' · ');
  }

  private renderSteps(): void {
    const env = this.env;
    const state = stateOf(env);
    const rows = state === 'plan' ? this.planRows() : state === 'running' ? this.runningRows(env!) : this.progressRows(env!);
    keepFocus(this.steps, () => this.steps.replaceChildren(...rows), () => this.closeButton);
    this.steps.setAttribute('aria-busy', String(state === 'plan' && this.planLoading));
  }

  private planRows(): HTMLElement[] {
    const plan = this.plan;
    if (!plan) return this.planLoading ? [h('p', { class: 'launch__muted' }, m.launch_plan_loading())] : [];
    const out: HTMLElement[] = [];
    if (plan.checks.length > 0) {
      out.push(sectionLabel(m.launch_section_checked()));
      for (const check of plan.checks) {
        out.push(h('div', { class: 'launch__step', 'data-kind': 'check', 'data-id': check.id },
          h('span', { class: 'launch__ico', 'data-tone': check.ok ? 'ok' : 'warn', role: 'img', 'aria-label': check.ok ? m.launch_check_passed() : m.launch_check_not_passed() }, icon(check.ok ? 'bx-check' : 'bx-x')),
          h('div', { class: 'launch__text' },
            h('span', { class: 'launch__name' }, check.label),
            check.detail ? h('p', { class: 'launch__reason' }, check.detail) : null),
          h('small', { class: 'launch__auto' }, m.launch_check_auto())));
      }
    }
    if (plan.steps.length > 0) {
      out.push(sectionLabel(m.launch_section_steps()));
      let number = 0;
      plan.steps.forEach((step, index) => {
        if (step.on) number += 1;
        const tone = !step.on ? 'skip' : step.action.type === 'copy-db' ? 'warn' : 'do';
        out.push(this.planItem('step', index, step, step.on ? String(number) : '–', tone));
        if (step.on && step.action.type === 'git-commit') out.push(this.commitField());
      });
    }
    if (plan.services.length > 0) {
      out.push(sectionLabel(m.launch_section_services()));
      plan.services.forEach((service, index) => out.push(this.planItem('service', index, service, '●', service.on ? 'do' : 'skip')));
    }
    return out;
  }

  private planItem(kind: 'step' | 'service', index: number, item: PlanStep | PlanService, glyph: string, tone: string): HTMLElement {
    const nameId = `${this.prefix}-${kind}-${index}`;
    const reasonId = `${nameId}-reason`;
    const input = h('input', {
      type: 'checkbox', role: 'switch', class: 'launch__switch', checked: item.on, disabled: !item.toggle,
      'aria-labelledby': nameId, 'aria-describedby': item.reason ? reasonId : null, 'data-focus': `${kind}:${item.id}`,
    });
    input.addEventListener('change', () => this.toggle(item.id, input.checked));
    return h('div', { class: 'launch__step', 'data-kind': kind, 'data-id': item.id, 'data-on': String(item.on) },
      h('span', { class: 'launch__ico', 'data-tone': tone, 'aria-hidden': 'true' }, glyph),
      h('div', { class: 'launch__text' },
        h('span', { class: 'launch__name', id: nameId }, item.label),
        item.changedByTask ? h('span', { class: 'launch__badge' }, m.launch_badge_changed()) : null,
        item.reason ? h('p', { class: 'launch__reason', id: reasonId }, item.reason) : null),
      input);
  }

  private commitField(): HTMLElement {
    const id = `${this.prefix}-commit`;
    const input = h('input', { type: 'text', id, class: 'launch__input', value: this.commitMessage, autocomplete: 'off', required: true, 'data-focus': 'commit' });
    input.addEventListener('input', () => {
      this.commitMessage = input.value;
      this.renderFooter();
    });
    return h('div', { class: 'launch__commit' }, h('label', { for: id }, m.launch_commit_message()), input);
  }

  private stepStatus(status: StepView['status']): string {
    return { done: m.launch_status_done, running: m.launch_status_running, pending: m.launch_status_pending, skipped: m.launch_status_skipped, failed: m.launch_status_failed }[status]();
  }

  private progressRows(env: EnvironmentView): HTMLElement[] {
    const out: HTMLElement[] = [];
    if (env.steps.length > 0) out.push(sectionLabel(m.launch_section_steps()));
    env.steps.forEach((step, index) => {
      const glyph = step.status === 'done' ? icon('bx-check') : step.status === 'failed' ? icon('bx-x')
        : step.status === 'running' ? icon('bx-loader-alt', 'launch__spin') : step.status === 'skipped' ? '–' : String(index + 1);
      const aside = step.status === 'skipped' ? m.launch_status_skipped() : step.status === 'running' ? m.launch_status_running()
        : step.status === 'done' && step.durationMs !== null ? seconds(step.durationMs) : null;
      out.push(h('div', { class: 'launch__step', 'data-kind': 'step', 'data-id': step.id, 'data-status': step.status },
        h('span', { class: 'launch__ico', 'data-tone': STEP_TONE[step.status], role: 'img', 'aria-label': this.stepStatus(step.status) }, glyph),
        h('div', { class: 'launch__text' }, h('span', { class: 'launch__name' }, step.label)),
        aside ? h('small', { class: 'launch__aside' }, aside) : null));
    });
    if (env.services.length > 0) {
      out.push(sectionLabel(m.launch_section_services()));
      for (const service of env.services) out.push(this.serviceRow(env, service));
    }
    if (env.state === 'failed' && env.error) out.push(h('div', { class: 'launch__error' }, env.error));
    return out;
  }

  private serviceRow(env: EnvironmentView, service: ServiceView): HTMLElement {
    const glyph = service.status === 'failed' ? icon('bx-x') : service.status === 'starting' ? icon('bx-loader-alt', 'launch__spin') : '●';
    const aside = {
      pending: m.launch_service_not_started(),
      starting: m.launch_service_starting(),
      ready: service.pid !== null ? m.launch_pid({ pid: String(service.pid) }) : null,
      failed: m.launch_status_failed(),
      stopped: m.launch_service_stopped(),
    }[service.status];
    const port = env.ports[service.id];
    const where = isWebAddress(service.url)
      ? h('a', { class: 'launch__link', href: service.url, target: '_blank', rel: LINK_REL, title: m.launch_open_title({ url: service.url }) }, hostOf(service.url), icon('bx-link-external'))
      : service.window && service.status === 'ready' ? h('span', { class: 'launch__port' }, m.launch_service_in_window())
      : port && service.status === 'ready' ? h('span', { class: 'launch__port' }, `:${port}`) : null;
    return h('div', { class: 'launch__step', 'data-kind': 'service', 'data-id': service.id, 'data-status': service.status },
      h('span', { class: 'launch__ico', 'data-tone': SERVICE_TONE[service.status], 'aria-hidden': 'true' }, glyph),
      h('div', { class: 'launch__text' }, h('span', { class: 'launch__name' }, service.label), where ? h('div', { class: 'launch__where' }, where) : null),
      aside ? h('small', { class: 'launch__aside' }, aside) : null);
  }

  private runningRows(env: EnvironmentView): HTMLElement[] {
    const done = env.steps.filter((step) => step.status === 'done').length;
    const total = env.steps.reduce((sum, step) => sum + (step.durationMs ?? 0), 0);
    const out: HTMLElement[] = [];
    if (env.steps.length > 0) {
      out.push(sectionLabel(m.launch_section_setup()),
        h('div', { class: 'launch__step', 'data-kind': 'summary', 'data-id': SETUP_TAB },
          h('span', { class: 'launch__ico', 'data-tone': 'ok', 'aria-hidden': 'true' }, icon('bx-check')),
          h('div', { class: 'launch__text' }, h('span', { class: 'launch__name' }, m.launch_steps_done({ count: done }))),
          h('small', { class: 'launch__aside' }, seconds(total))));
    }
    if (env.services.length > 0) {
      out.push(sectionLabel(m.launch_section_services()));
      for (const service of env.services) out.push(this.serviceRow(env, service));
    }
    if (env.database) {
      out.push(sectionLabel(m.launch_section_database()),
        h('div', { class: 'launch__step', 'data-kind': 'database' },
          h('span', { class: 'launch__ico', 'data-tone': 'warn', 'aria-hidden': 'true' }, icon('bx-data')),
          h('div', { class: 'launch__text' },
            h('span', { class: 'launch__name launch__mono' }, env.database.name),
            h('p', { class: 'launch__reason' }, m.launch_db_dropped()))));
    }
    return out;
  }

  private tabsFor(): TerminalTab[] {
    const tabs: TerminalTab[] = [{ key: PLAN_TAB, label: m.launch_tab_plan() }];
    const env = this.env;
    if (!env || stateOf(env) === 'plan') return tabs;
    const failure = failureOf(env);
    tabs.push({ key: SETUP_TAB, label: m.launch_tab_setup(), status: failure?.kind === 'step' ? 'failed' : null });
    for (const service of env.services) {
      const status = service.status === 'failed' ? 'failed' : service.status === 'starting' || service.status === 'ready' ? 'alive' : null;
      tabs.push({ key: service.id, label: service.label, status });
    }
    return tabs;
  }

  /** The tab a state opens on: the plan, the setup while it runs, what failed, the first service. */
  private defaultTab(state: State): string {
    const env = this.env;
    if (state === 'plan' || !env) return PLAN_TAB;
    if (state === 'failure') {
      const failure = failureOf(env);
      return failure?.kind === 'service' ? failure.id : SETUP_TAB;
    }
    return state === 'running' ? (env.services[0]?.id ?? SETUP_TAB) : SETUP_TAB;
  }

  private renderTerminal(): void {
    const state = stateOf(this.env);
    const preferred = state !== this.shownState ? this.defaultTab(state) : undefined;
    this.shownState = state;
    const note = state === 'plan' ? (this.planLoading ? m.launch_plan_loading() : '') : m.launch_plan_not_shown();
    this.terminal.setPlan(this.plan?.lines ?? null, note);
    this.terminal.setTabs(this.tabsFor(), preferred);
  }

  private renderNotes(): void {
    const parts: HTMLElement[] = [];
    const plan = stateOf(this.env) === 'plan' ? this.plan : null;
    if (plan && plan.warnings.length > 0) {
      parts.push(h('ul', { class: 'launch__warnings', 'aria-label': m.launch_warnings_label() },
        ...plan.warnings.map((warning) => h('li', {}, icon('bx-error'), h('span', {}, warning)))));
    }
    if (plan && plan.blockers.length > 0) {
      parts.push(h('div', { class: 'launch__blockers' },
        h('p', { class: 'launch__blockers-title' }, icon('bx-error-circle'), m.launch_blockers_title()),
        h('ul', {}, ...plan.blockers.map((blocker) => h('li', {}, blocker)))));
    }
    if (this.planError && stateOf(this.env) === 'plan') parts.push(h('p', { class: 'launch__notice', 'data-tone': 'error', role: 'alert' }, this.planError));
    if (stateOf(this.env) === 'failure' && this.env?.handedTo) parts.push(h('p', { class: 'launch__notice', 'data-tone': 'info', 'data-notice': 'handed-to-agent', role: 'status' }, m.launch_handed_to_agent()));
    if (this.notice) {
      parts.push(h('p', { class: 'launch__notice', 'data-tone': this.notice.alert ? 'error' : 'info', role: this.notice.alert ? 'alert' : 'status' }, this.notice.text));
    }
    const state = stateOf(this.env);
    if (this.tabBlocked && (state === 'progress' || state === 'running')) {
      parts.push(h('p', { class: 'launch__notice', 'data-tone': 'info', 'data-notice': 'tab-blocked', id: `${this.prefix}-tab-blocked`, role: 'status' },
        state === 'running' ? m.launch_tab_blocked_running({ button: m.launch_open() }) : m.launch_tab_blocked({ button: m.launch_open() })));
    }
    const installable = plan?.missingPrograms.filter((program) => program.tool).map((program) => program.binary) ?? [];
    if (installable.length > 0) {
      const install = h('button', { type: 'button', class: 'launch__btn launch__offer', 'data-focus': 'install-tools', disabled: this.installing !== null || this.planLoading },
        icon('bx-download'), this.installing ? m.launch_tools_installing({ tools: toolNames(this.installing.tools) }) : m.launch_tools_install());
      install.addEventListener('click', () => void this.installTools(installable));
      // The Android tools come under Google's SDK licence: the person accepts it by starting the install.
      const android = plan?.missingPrograms.some((program) => program.tool === 'android') ?? false;
      parts.push(h('div', { class: 'launch__tools' }, install, h('small', { class: 'launch__muted' }, m.launch_tools_note()),
        ...(android ? [h('small', { class: 'launch__muted', 'data-notice': 'android-licence' }, m.launch_tools_android_licence())] : [])));
    }
    // A program Orqestria cannot install may already be on this computer as an app: the person shows it once.
    for (const program of plan?.missingPrograms.filter((missing) => !missing.tool) ?? []) {
      const row = h('div', { class: 'launch__tools', 'data-program': program.binary });
      if (program.choices?.length) {
        row.append(h('small', { class: 'launch__muted' }, m.launch_program_choices({ name: program.binary })));
        for (const path of program.choices) {
          const pick = h('button', { type: 'button', class: 'launch__btn launch__offer', disabled: this.planLoading }, path);
          pick.addEventListener('click', () => void this.showProgram(program.binary, path));
          row.append(pick);
        }
      }
      const locate = h('button', { type: 'button', class: 'launch__btn launch__offer', 'data-focus': `locate:${program.binary}`, disabled: this.planLoading },
        icon('bx-search'), m.launch_program_locate({ name: program.binary }));
      locate.addEventListener('click', () => void this.showProgram(program.binary));
      row.append(locate);
      parts.push(row);
    }
    if (this.offer) {
      const offer = h('button', { type: 'button', class: 'launch__btn launch__offer', 'data-focus': 'offer', disabled: !this.canStart() }, m.launch_capacity_stop({ name: this.offer.name }));
      offer.addEventListener('click', () => this.onStopOldest());
      parts.push(offer);
    }
    keepFocus(this.notes, () => this.notes.replaceChildren(...parts), () => this.firstFooterButton());
    this.notes.hidden = parts.length === 0;
  }

  /** The person shows where a program is (a listed copy, or the Mac's dialog); then the plan is checked again. */
  private async showProgram(name: string, path?: string): Promise<void> {
    this.notice = null;
    try {
      const shown = await showProgram(this.d.client, name, path);
      if (this.closed) return;
      if (shown.path) this.notice = { text: m.launch_program_located({ name, path: shown.path }), alert: false };
    } catch (error) {
      this.notice = { text: messageOf(error), alert: true };
    }
    void this.requestPlan();
    this.render();
  }

  /** Installs the missing programs Orqestria knows, outside the agent sandbox, then checks the plan again. */
  private async installTools(programs: string[]): Promise<void> {
    this.notice = null;
    try {
      let job = await this.d.client.launchToolsInstall(programs);
      this.installing = job;
      this.render();
      while (job.state === 'running' && !this.closed) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        job = await this.d.client.launchToolsJob();
      }
      if (this.closed) return;
      const last = job.lines.filter((line) => line.trim()).at(-1);
      this.notice = job.state === 'succeeded' ? { text: m.launch_tools_installed(), alert: false }
        : { text: [job.error, last].filter(Boolean).join('\n'), alert: true };
    } catch (error) {
      this.notice = { text: messageOf(error), alert: true };
    }
    this.installing = null;
    void this.requestPlan();
    this.render();
  }

  private button(action: string, text: string, options: { tone?: 'ghost' | 'dark' | 'ai'; icon?: string; disabled?: boolean; onClick: () => void }): HTMLButtonElement {
    const button = h('button', {
      type: 'button', class: `launch__btn${options.tone ? ` launch__btn--${options.tone}` : ''}`, 'data-action': action, 'data-focus': `action:${action}`, disabled: options.disabled,
    }, options.icon ? icon(options.icon) : null, text);
    button.addEventListener('click', options.onClick);
    return button;
  }

  private openLink(url: string): HTMLAnchorElement {
    // After a blocked tab this is the way to the app: it stands out, and says why.
    const attention = this.tabBlocked && stateOf(this.env) === 'running';
    const link = h('a', {
      class: `launch__btn launch__btn--dark${attention ? ' launch__btn--attention' : ''}`, 'data-action': 'open', 'data-focus': 'action:open', href: url, target: '_blank', rel: LINK_REL,
      title: m.launch_open_title({ url }), 'aria-describedby': attention ? `${this.prefix}-tab-blocked` : null,
    }, m.launch_open(), icon('bx-link-external'));
    link.addEventListener('click', () => {
      if (!this.tabBlocked) return;
      this.tabBlocked = false;
      // After the browser has followed the link.
      setTimeout(() => this.render(), 0);
    });
    return link;
  }

  private firstFooterButton(): HTMLElement | null {
    return this.footer.querySelector<HTMLElement>('.launch__btn:not(:disabled)') ?? this.closeButton;
  }

  private renderFooter(): void {
    const env = this.env;
    const busy = this.working;
    const spacer = () => h('span', { class: 'launch__spacer' });
    const items: HTMLElement[] = [];
    switch (stateOf(env)) {
      case 'plan': {
        const plan = this.plan;
        if (plan?.alreadyServing) {
          // Already answering: open it, or change the recipe or the port (in the header) to start another.
          items.push(
            this.button('edit-recipe', m.launch_edit_recipe(), { tone: 'ghost', icon: 'bx-edit-alt', onClick: () => this.d.onEditRecipe(() => this.recipeSaved()) }),
            spacer(),
            this.button('cancel', m.launch_cancel(), { onClick: () => this.close() }));
          if (isWebAddress(plan.url)) items.push(this.openLink(plan.url));
          break;
        }
        items.push(
          this.button('edit-recipe', m.launch_edit_recipe(), { tone: 'ghost', icon: 'bx-edit-alt', onClick: () => this.d.onEditRecipe(() => this.recipeSaved()) }),
          spacer(),
          this.button('cancel', m.launch_cancel(), { onClick: () => this.close() }),
          this.button('start', m.launch_start(), { tone: 'dark', icon: 'bx-play', disabled: !this.canStart(), onClick: () => this.onStart() }));
        break;
      }
      case 'progress':
        items.push(
          this.button('edit-recipe', m.launch_edit_recipe(), { tone: 'ghost', icon: 'bx-edit-alt', onClick: () => this.d.onEditRecipe(() => this.recipeSaved()) }),
          spacer(),
          this.button('stop', m.launch_stop_all(), { icon: 'bx-stop', disabled: busy, onClick: () => void this.act((id) => this.d.client.launchStop(id)) }));
        break;
      case 'failure':
        items.push(this.button('copy-log', m.launch_copy_log(), { tone: 'ghost', icon: 'bx-copy', onClick: () => void this.copyLog() }));
        // An agent already got this failure: follow that one instead of starting a second chat.
        const handedTo = env?.handedTo ?? null;
        const show = this.d.onShowConversation;
        if (handedTo && show) {
          items.push(this.button('follow-agent', m.launch_follow_agent(), { tone: 'ai', icon: 'bx-bot', onClick: () => {
            this.close();
            show(handedTo.conversationId);
          } }));
        } else if (this.d.onFixWithAgent) {
          items.push(this.button('fix-with-agent', m.launch_fix_with_agent(), { tone: 'ai', icon: 'bx-bot', disabled: busy, onClick: () => void this.fixWithAgent() }));
        }
        items.push(
          spacer(),
          // A failed environment may have started services, and has a task folder to clean up (I2).
          this.button('stop', m.launch_stop_all(), { icon: 'bx-stop', disabled: busy, onClick: () => void this.act((id) => this.d.client.launchStop(id)) }),
          this.button('retry', m.launch_retry_step(), { icon: 'bx-revision', disabled: busy, onClick: () => void this.act((id) => this.d.client.launchRetry(id)) }),
          ...(env?.skippable === false ? [] : [this.button('skip', m.launch_skip_step(), { icon: 'bx-skip-next', disabled: busy, onClick: () => void this.act((id) => this.d.client.launchSkip(id)) })]));
        if (env?.sendBack) {
          items.push(this.button('send-back', env.sendBack === 'request_changes' ? m.launch_send_back() : m.launch_add_log(), {
            tone: 'ai', icon: env.sendBack === 'request_changes' ? 'bx-send' : 'bx-message-square-add', disabled: busy || this.sentBack, onClick: () => void this.sendBack(),
          }));
        }
        break;
      case 'running':
        items.push(
          this.button('restart', m.launch_restart(), { tone: 'ghost', icon: 'bx-refresh', disabled: busy, onClick: () => void this.act((id) => this.d.client.launchRestart(id)) }),
          spacer(),
          this.button('stop', m.launch_stop_all(), { icon: 'bx-stop', disabled: busy, onClick: () => void this.act((id) => this.d.client.launchStop(id)) }));
        if (isWebAddress(env?.url)) items.push(this.openLink(env.url));
        break;
    }
    keepFocus(this.footer, () => this.footer.replaceChildren(...items), () => this.firstFooterButton());
  }

  // ------------------------------------------------------------------ the target picker

  private menuItems(): HTMLButtonElement[] {
    return [...this.menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
  }

  /** Rebuilt with the header; an event that arrives while the menu is open keeps the focused item. */
  private renderMenu(): void {
    const items = this.targets.map((view) => {
      const checked = sameTarget(view, this.target);
      const key = view.kind === 'task' ? `task:${view.workItemId}` : 'main';
      const item = h('button', { type: 'button', role: 'menuitemradio', class: 'launch__menu-item', 'aria-checked': String(checked), 'data-focus': key },
        icon(view.kind === 'task' ? 'bx-git-branch' : 'bx-folder-open', 'launch__menu-icon'),
        h('span', { class: 'launch__menu-label' }, view.kind === 'task' ? view.title : view.branch),
        view.kind === 'task' ? h('span', { class: 'launch__chip', 'data-tone': view.state === 'done' ? 'muted' : 'warn' }, view.state === 'done' ? m.launch_state_done() : m.launch_state_waiting_approval()) : null,
        checked ? icon('bx-check', 'launch__menu-check') : null);
      item.addEventListener('click', () => this.switchTarget(view));
      return item;
    });
    keepFocus(this.menu, () => this.menu.replaceChildren(...items), () => this.pickerButton);
  }

  private openMenu(): void {
    this.menu.hidden = false;
    this.pickerButton.setAttribute('aria-expanded', 'true');
    (this.menuItems().find((item) => item.getAttribute('aria-checked') === 'true') ?? this.menuItems()[0])?.focus();
  }

  private closeMenu(returnFocus: boolean): void {
    this.menu.hidden = true;
    this.pickerButton.setAttribute('aria-expanded', 'false');
    if (returnFocus) this.pickerButton.focus();
  }

  private onPickerKeydown(event: KeyboardEvent): void {
    if (this.menu.hidden) {
      if (event.target === this.pickerButton && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        this.openMenu();
      }
      return;
    }
    if (event.key === 'Escape') {
      // The menu closes; the dialog stays.
      event.preventDefault();
      event.stopPropagation();
      this.closeMenu(true);
      return;
    }
    if (event.key === 'Tab') {
      this.closeMenu(false);
      return;
    }
    const items = this.menuItems();
    const at = items.indexOf(event.target as HTMLButtonElement);
    const last = items.length - 1;
    const moves: Record<string, number> = { ArrowDown: at >= last ? 0 : at + 1, ArrowUp: at <= 0 ? last : at - 1, Home: 0, End: last };
    const next = moves[event.key];
    if (next === undefined) return;
    event.preventDefault();
    items[next]?.focus();
  }
}

export function openLaunchDialog(o: LaunchDialogOptions): LaunchDialog {
  return new LaunchDialogView(o);
}

/**
 * The Publish wizard inside the page (design §9.3), as a conversation: the phases as a short row of
 * marks on top, then Orqestria asks, one question per screen, in a bubble beside its logo (the title
 * and one grey sentence), and the person's part follows below it: the options as their replies, or
 * the fields, the sign-in or the plan. The footer has Back on the left, **Save and Continue Later** as
 * a quiet secondary that goes back to `#/publish`, and one primary on the right. The focus moves to
 * the title (`#publish-q-title`) on every new question; Return takes the primary; the slide honours
 * reduced motion.
 *
 * The server holds the draft: every answer, Back and reload returns the next screen. Its refusals:
 * - `version_conflict` (another window changed the draft, Review Focus 5): the current question is
 *   loaded again, with a polite line saying so;
 * - `conflict` / `plan_changed` on the approval: the draft is loaded again and the new plan shown
 *   with a short notice. The approval is never sent again by itself.
 * The draft is read again on `publish.analysis_finished` and `publish.target_changed` of its target.
 * Before a sign-in or a values screen, the wizard asks whether a domain change runs for the target
 * (M2, `TargetView.domainRun`): while one does, those screens wait (questions.ts), and the end of a run
 * reads the draft again.
 * A screen that reads the draft before it acts (the values' Continue) waits for the newest read, an
 * event's included, so it never answers with a version it did not see (Ruling 112).
 */
import { m } from '@orqestria/i18n';
import { ApiError, type OrqestriaClient, type ServerEvent } from '../../src/client/api';
import { h } from '../../src/dom';
import { renderPhaseBar } from './phaseBar';
import { renderQuestion, type QuestionContext, type Screen } from './questions';
import { noticeText } from './texts';
import type { DraftView, Environment, PublishAnswer } from './types';

export interface WizardDeps {
  client: OrqestriaClient;
  go: (hash: string) => void;
  onFixWithTeam?: (prompt: string) => void;
}

type Motion = 'fwd' | 'back' | 'none';

/** The logo Orqestria asks beside. */
const ORQESTRIA_LOGO = '/brand/orqestria-splash.png'; // i18n-ignore: an asset path
/** The events that change what the draft shows. */
const RELOAD_EVENTS = new Set(['publish.analysis_finished', 'publish.target_changed']);
/** The screens a running domain change holds (the server refuses a sign-in and a value under it). */
const HELD_KINDS: ReadonlySet<string> = new Set(['login', 'values', 'secret']);
/** The states of a run that has ended. */
const ENDED_RUNS: ReadonlySet<string> = new Set(['succeeded', 'partially_succeeded', 'failed', 'cancelled', 'rolled_back']);
const RELOAD_MS = 200;

const messageOf = (error: unknown): string => (error instanceof ApiError || error instanceof Error ? error.message : String(error));
const reasonOf = (error: ApiError): unknown => (typeof error.details === 'object' && error.details !== null ? (error.details as { reason?: unknown }).reason : undefined);
/** Two views that would draw the same screen (a reload that changed nothing must not wipe what the person is typing). */
const sameScreen = (a: DraftView, b: DraftView): boolean => JSON.stringify({ ...a, notices: [] }) === JSON.stringify({ ...b, notices: [] });

export class PublishWizard {
  readonly el: HTMLElement;
  private readonly d: WizardDeps;
  private readonly phases: HTMLElement;
  private readonly main: HTMLElement;
  private readonly foot: HTMLElement;
  private readonly notices: HTMLElement;
  private readonly alerts: HTMLElement;
  private projectId: string | null = null;
  private env: Environment = 'live';
  private component = 'app';
  private view: DraftView | null = null;
  private shownId: string | null = null;
  private memo: Record<string, unknown> = {};
  /**
   * The screen's generation (Ruling 91a): it goes up with every new question, every reset and every
   * hide. A screen's late answer (a sign-in or an install it was following) carries the generation it
   * was made in, and does nothing once another screen is up: it neither redraws nor follows again.
   */
  private generation = 0;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private visible = false;
  private busy = false;
  private loads = 0;
  /** The newest read of the draft: an older one's answer is dropped, so what waits for a read waits for this one. */
  private latest: Promise<void> = Promise.resolve();
  /** A domain change runs for the draft's target: its sign-in and values wait (M2). */
  private domainBusy = false;
  /** The licence's Orqestria server places, read once per project for the host picker (plan step A3); null until read. */
  private places: { projectId: string; available: number; entitled: number; connected: boolean; hasLicence: boolean } | null = null;
  private placesFor: string | null = null;

  constructor(deps: WizardDeps) {
    this.d = deps;
    this.phases = h('div', { class: 'pub-wizard__phases' });
    this.main = h('div', { class: 'pub-wizard__main' });
    this.alerts = h('div', { class: 'pub-wizard__alerts', role: 'alert', 'aria-live': 'assertive' });
    this.notices = h('div', { class: 'pub-wizard__notices', role: 'status', 'aria-live': 'polite' });
    this.foot = h('div', { class: 'pub-wizard__foot' });
    this.el = h('div', { class: 'pub-wizard pub-wizard--chat' }, this.phases, this.main, this.alerts, this.notices, this.foot);
    this.el.addEventListener('keydown', (event) => this.onKey(event));
  }

  /** Opens the wizard of an environment: each visit starts from the draft as the server has it, with the focus on the title. */
  async show(projectId: string, env: Environment, component = 'app'): Promise<void> {
    const same = this.projectId === projectId && this.env === env && this.component === component;
    this.visible = true;
    this.projectId = projectId;
    this.env = env;
    this.component = component;
    this.shownId = null;
    this.memo = {};
    this.generation += 1;
    this.clearTimers();
    if (!same) {
      this.view = null;
      this.notices.replaceChildren();
      this.alerts.replaceChildren();
      this.main.replaceChildren(h('p', { class: 'pub-working', role: 'status' }, h('span', { class: 'pub-spinner', 'aria-hidden': 'true' }), m.common_loading()));
      this.foot.replaceChildren();
      this.phases.replaceChildren();
    }
    await this.load('fwd');
  }

  hide(): void {
    this.visible = false;
    this.generation += 1;
    this.clearTimers();
    clearTimeout(this.reloadTimer);
  }

  onEvent(event: ServerEvent): void {
    // A screen held by a domain change reads the draft again when a run ends.
    const held = this.domainBusy && event.type === 'publish.run_state_changed' && ENDED_RUNS.has(String(event.payload.state ?? ''));
    if (!this.visible || !this.projectId || event.projectId !== this.projectId || (!RELOAD_EVENTS.has(event.type) && !held)) return;
    const targetId = event.payload.targetId;
    if (this.view && typeof targetId === 'string' && targetId !== this.view.targetId) return;
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => void this.load('none'), RELOAD_MS);
  }

  // ------------------------------------------------------------ the server

  /**
   * Reads the draft and shows it: a new question slides in, the same one stays as it is unless it
   * changed. `reset` starts the question afresh from what the server has (after another window changed it).
   */
  private load(motion: Motion, reset = false): Promise<void> {
    const read = this.read(motion, reset);
    this.latest = read;
    return read;
  }

  /**
   * Resolves once the newest read has (Ruling 112). A read that a newer one replaced (an event's, while
   * a screen's own read was out) drops its answer, so a screen that reads before it acts waits for the
   * newer one too: it then acts on the draft as the server has it, never on an older version.
   */
  private async loaded(): Promise<void> {
    for (let seen: Promise<void> | null = null; seen !== this.latest;) {
      seen = this.latest;
      await seen;
    }
  }

  private async read(motion: Motion, reset: boolean): Promise<void> {
    const projectId = this.projectId;
    if (!projectId) return;
    const load = ++this.loads;
    try {
      const view = await this.d.client.publishDraft(projectId, this.env, this.component);
      const busy = await this.domainChange(projectId, view);
      if (load !== this.loads || !this.visible) return;
      const changed = busy !== this.domainBusy;
      this.domainBusy = busy;
      if (!reset && !changed && this.view && view.question.id === this.shownId && sameScreen(view, this.view)) {
        this.say(view);
        return;
      }
      this.render(view, motion, reset);
    } catch (error) {
      if (load !== this.loads) return;
      this.alert(messageOf(error));
      if (!this.view) this.renderFooter(null, false);
    }
  }

  /**
   * Whether a domain change runs for the draft's target, asked only before a screen it holds (a sign-in,
   * values). A page that cannot tell lets the screen be: the server still refuses what the run would not allow.
   */
  private async domainChange(projectId: string, view: DraftView): Promise<boolean> {
    if (!HELD_KINDS.has(view.question.kind)) return false;
    const overview = await this.d.client.publishOverview(projectId).catch(() => null);
    const run = overview?.targets.find((target) => target.id === view.targetId)?.domainRun ?? null;
    return run !== null && !ENDED_RUNS.has(run.state);
  }

  /** Try Again on a blocker of the plan: the server makes the plan again, and the draft it answers with is shown. */
  private async renewPlan(): Promise<void> {
    const projectId = this.projectId;
    if (!projectId) return;
    const load = ++this.loads;
    try {
      const view = await this.d.client.renewPublishPlan(projectId, this.env, this.component);
      this.domainBusy = await this.domainChange(projectId, view);
      if (load !== this.loads || !this.visible) return;
      this.render(view, 'none');
    } catch (error) {
      if (load !== this.loads) return;
      this.alert(messageOf(error));
    }
  }

  private async answer(value: PublishAnswer): Promise<void> {
    const view = this.view;
    if (!view || !this.projectId || this.busy) return;
    this.setBusy(true);
    try {
      const next = await this.d.client.answerPublishQuestion(this.projectId, this.env, this.component, view.question.id, value, view.version);
      this.domainBusy = await this.domainChange(this.projectId, next);
      if (!this.visible) return;
      const approval = typeof value === 'object' && value !== null;
      if (approval && next.runId) {
        this.view = next;
        this.d.go(`#/publish/runs/${encodeURIComponent(next.runId)}`);
        return;
      }
      this.render(next, 'fwd');
    } catch (error) {
      await this.refused(error);
    } finally {
      this.setBusy(false);
    }
  }

  private async back(): Promise<void> {
    const view = this.view;
    if (!view || !this.projectId || this.busy) return;
    this.setBusy(true);
    try {
      const previous = await this.d.client.publishBack(this.projectId, this.env, this.component, view.version);
      this.domainBusy = await this.domainChange(this.projectId, previous);
      this.render(previous, 'back');
    } catch (error) {
      await this.refused(error);
    } finally {
      this.setBusy(false);
    }
  }

  /**
   * What the server refused, said in its words; a stale draft, or a plan that changed or ran out
   * (Ruling 91d), is loaded again and the new plan shown, never answered again by itself.
   */
  private async refused(error: unknown): Promise<void> {
    if (error instanceof ApiError && error.code === 'version_conflict') {
      this.notice(m.publish_wizard_changed_elsewhere());
      await this.load('none', true);
      return;
    }
    const reason = error instanceof ApiError && error.code === 'conflict' ? reasonOf(error) : undefined;
    if (reason === 'plan_changed' || reason === 'plan_expired') {
      const text = reason === 'plan_expired' ? m.publish_wizard_plan_expired() : m.publish_wizard_plan_changed();
      this.memo.notice = text;
      this.notice(text);
      await this.load('none');
      return;
    }
    this.alert(messageOf(error));
  }

  // ------------------------------------------------------------ drawing

  private render(view: DraftView, motion: Motion, reset = false): void {
    const fresh = view.question.id !== this.shownId;
    if (fresh || reset) {
      this.clearTimers();
      this.memo = {};
      this.generation += 1;
      this.alerts.replaceChildren();
    }
    this.view = view;
    this.shownId = view.question.id;
    this.say(view);
    this.draw(fresh ? (motion === 'none' ? 'fwd' : motion) : 'none', fresh);
  }

  /**
   * The licence's server places, for the host picker's Orqestria server row: read once per project,
   * and the picker is drawn again when they arrive. A licence without hosting, or a read that fails,
   * leaves the row out.
   */
  private readPlaces(projectId: string): void {
    if (this.placesFor === projectId || typeof this.d.client.hostingView !== 'function') return;
    this.placesFor = projectId;
    void this.d.client.hostingView(projectId).then((hosting) => {
      const quota = hosting.overview?.quota;
      this.places = {
        projectId,
        available: quota?.available ?? 0,
        entitled: quota?.entitled ?? 0,
        connected: Boolean(hosting.licenceId) && (hosting.overview !== null || hosting.device.state === 'registered'),
        hasLicence: Boolean(hosting.licenceId),
      };
      if (this.visible && this.projectId === projectId && this.view?.question.id === 'hosting.recommend') {
        // The recommendation may have moved to the new row; a host the person picked stays picked.
        if (this.memo.picked !== true) delete this.memo.selected;
        this.draw('none', false);
      }
    }, () => { /* no row: the hosts the wizard offers stay as they are */ });
  }

  /** The notices that came with a view, as polite lines (the server sends each once); the analysis screen says its failure itself. */
  private say(view: DraftView): void {
    const notices = view.question.id === 'project.analyzing' ? view.notices.filter((item) => item.code !== 'analysis_failed') : view.notices;
    if (notices.length) this.notices.replaceChildren(...notices.map((item) => h('p', {}, noticeText(item.code, item.params ?? {}))));
  }

  private draw(motion: Motion, focusTitle: boolean): void {
    const view = this.view;
    if (!view || !this.projectId) return;
    if (view.question.id === 'hosting.recommend') this.readPlaces(this.projectId);
    const focusedId = (document.activeElement as HTMLElement | null)?.id;
    // Everything the screen can do later is bound to its generation: once another screen is up, it does nothing.
    const generation = this.generation;
    const live = (): boolean => generation === this.generation && this.visible;
    const ctx: QuestionContext = {
      view, client: this.d.client, projectId: this.projectId, memo: this.memo, domainBusy: this.domainBusy,
      // An Orqestria server takes the Live release of the whole project (plan step A3).
      ...(view.question.id === 'hosting.recommend' && view.environment === 'live' && view.component === 'app' && this.places?.projectId === this.projectId
        ? {
            orqestria: {
              available: this.places.available,
              entitled: this.places.entitled,
              connected: this.places.connected,
              hasLicence: this.places.hasLicence,
              open: () => { if (live()) this.d.go('#/publish/orqestria'); },
            },
          }
        : {}),
      ...(this.d.onFixWithTeam ? { onFixWithTeam: (prompt: string) => { if (live()) this.d.onFixWithTeam!(prompt); } } : {}),
      answer: async (value) => {
        if (live()) await this.answer(value);
      },
      reload: async () => {
        if (!live()) return;
        await this.load('none');
        await this.loaded();
      },
      renewPlan: async () => {
        if (live()) await this.renewPlan();
      },
      current: () => this.view,
      live,
      later: (ms, fn) => {
        if (live()) this.later(ms, () => { if (live()) fn(); });
      },
      announce: (text) => {
        if (live()) this.notice(text);
      },
      alert: (text) => {
        if (live()) this.alert(text);
      },
      redraw: () => {
        if (live()) this.draw('none', false);
      },
      go: (hash) => this.d.go(hash),
      setPrimaryDisabled: (disabled) => {
        if (!live()) return;
        const primary = this.foot.querySelector<HTMLButtonElement>('#publish-next');
        if (!primary) return;
        primary.dataset.off = disabled ? 'true' : 'false';
        primary.disabled = disabled || this.busy;
      },
      saveLater: () => this.d.go('#/publish'),
    };
    const screen = renderQuestion(ctx);
    this.phases.replaceChildren(renderPhaseBar(view.phases));
    // Orqestria asks beside its logo; the person's part (the options, the fields, the plan) follows under the bubble.
    const pane = h('div', { class: `pub-pane${motion === 'fwd' ? ' pub-pane--fwd' : motion === 'back' ? ' pub-pane--back' : ''}`, 'data-question': view.question.id },
      h('div', { class: 'pub-ask' },
        h('img', { class: 'pub-ask__logo', src: ORQESTRIA_LOGO, alt: '', width: '44', height: '44' }),
        h('div', { class: 'pub-ask__bubble' },
          h('p', { class: 'pub-ask__who', 'aria-hidden': 'true' }, 'Orqestria'), // i18n-ignore: a product name
          h('h2', { class: 'pub-q-title', id: 'publish-q-title', tabindex: '-1' }, screen.title),
          h('p', { class: 'pub-q-sub' }, screen.sentence))),
      h('div', { class: 'pub-reply' }, ...screen.body));
    this.main.replaceChildren(pane);
    this.renderFooter(screen, view.canGoBack);
    if (focusTitle) pane.querySelector<HTMLElement>('#publish-q-title')?.focus();
    else if (focusedId) document.getElementById(focusedId)?.focus();
  }

  private renderFooter(screen: Screen | null, canGoBack: boolean): void {
    const back = h('button', { type: 'button', class: 'pub-btn', id: 'publish-back' }, m.publish_wizard_back());
    back.hidden = !canGoBack && !screen?.back;
    back.disabled = screen?.backDisabled === true;
    back.dataset.off = screen?.backDisabled === true ? 'true' : 'false';
    back.addEventListener('click', () => { if (screen?.back) screen.back(); else void this.back(); });
    const items: HTMLElement[] = [back, h('span', { class: 'pub-spacer' })];
    if (screen?.secondary) {
      const secondary = h('button', { type: 'button', class: 'pub-btn', id: 'publish-secondary' }, screen.secondary.label);
      secondary.addEventListener('click', screen.secondary.onClick);
      items.push(secondary);
    }
    if (!screen || screen.later !== false) {
      const later = h('button', { type: 'button', class: 'pub-btn pub-btn--quiet', id: 'publish-later' }, m.publish_wizard_later());
      later.disabled = screen?.backDisabled === true;
      later.addEventListener('click', () => { if (screen?.saveLater) screen.saveLater(); else this.d.go('#/publish'); });
      items.push(later);
    }
    if (screen?.primary) {
      const primary = h('button', { type: 'button', class: 'pub-btn pub-btn--blue', id: 'publish-next', 'data-primary': '' }, screen.primary.label);
      primary.dataset.off = screen.primary.disabled === true ? 'true' : 'false';
      primary.disabled = screen.primary.disabled === true || this.busy;
      primary.addEventListener('click', screen.primary.onClick);
      items.push(primary);
    }
    this.foot.replaceChildren(...items);
  }

  private setBusy(on: boolean): void {
    this.busy = on;
    for (const button of this.foot.querySelectorAll<HTMLButtonElement>('#publish-next, #publish-back')) {
      button.disabled = on || button.dataset.off === 'true';
    }
  }

  private notice(text: string): void {
    this.notices.replaceChildren(h('p', {}, text));
  }

  private alert(text: string): void {
    this.alerts.replaceChildren(h('p', { class: 'pub-problem' }, text));
  }

  /**
   * Return takes the footer's primary wherever the focus is in the wizard, except on a button, a link
   * or a text area (as setup.ts). It never approves a plan: that is the plan summary's own button, and
   * a click (Ruling 90).
   */
  private onKey(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.isComposing) return;
    const target = event.target as HTMLElement;
    if (target.closest('textarea, button, a, select, summary, .pub-plan')) return;
    const primary = this.foot.querySelector<HTMLButtonElement>('#publish-next[data-primary]');
    if (primary && !primary.disabled) {
      event.preventDefault();
      primary.click();
    }
  }

  private later(ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.visible) fn();
    }, ms);
    this.timers.add(timer);
  }

  private clearTimers(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
}

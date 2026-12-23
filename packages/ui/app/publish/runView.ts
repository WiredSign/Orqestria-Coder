/**
 * A publish run step by step (design §9.4), at `#/publish/runs/<runId>`.
 *
 * - **Rows.** One per step, as the launch dialog draws them (`data-status`): a glyph and the state as
 *   a word, the step's plain title, when it started and how long it took, and a one-line result.
 * - **Failures** (D24). The reason in one sentence and one action (texts.ts reasonText). The output
 *   is only under **Details**, the run's redacted log, which catches up through `publishRunLog` from
 *   the last line it has. A failure nobody has words for offers **What Went Wrong?**, the agent's
 *   reading (`explainPublishFailure`), labelled as such, with **Fix It with the Team**, which hands
 *   the failure to the Agent Hub as the launch dialog's "Fix with agent" does.
 * - **Decisions.** A step whose outcome nobody can tell (`outcome_unknown`) offers Check Again,
 *   Treat as Failed and Treat as Done (Ruling 84: always; a `not_verifiable` refusal is said in its
 *   words and the step stays as it was). A step that waits for the person offers Continue.
 * - **Stop Safely**, while the run goes on, says it stops after the current step; it promises no undo.
 *   On Live it also says that an uploaded version still goes live, and that Roll Back is the way back
 *   (Ruling 98); a run whose stop came too late says so, in words of what happened (`run.notices`, Ruling 102).
 * - **Live.** The project stream's `publish.*` events of the run update it; a polite region says
 *   each step change, an assertive one each failure. The polite line follows the run: what it said
 *   about a step or the run is cleared once that changed, a failure was said, or the view changed
 *   (Ruling 115). While the stream reconnects, the run is read every 10 s (D27).
 * - **Summary**, once the run ended with a version up: the address, the version, the environment, each check, and App
 *   works · Domain · HTTPS on lines of their own. A run that published but is not fully checked says
 *   why. After a Live publish, a domain the wizard was given and that is not connected yet is offered:
 *   **Connect pelda.hu** opens the domain flow with the name sent.
 * - **A domain run** (`kind: 'dns'`, M2) is never shown as a publish (Ruling 13): it is titled by what it
 *   does and the domain ("Connecting pelda.hu"), its states are said in their own words, its result shows
 *   the domain's ownership, DNS and HTTPS states and the way on, and Try Again makes the same domain plan
 *   for the same binding. A step's Edit leads to the domain's flow, not to the wizard.
 */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type OrqestriaClient, type ServerEvent } from '../../src/client/api';
import { h, icon } from '../../src/dom';
import { renderDomainStates } from './domainFlow';
import { envName, httpsUrl, publishedUrl, renderPlanPanel } from './overview';
import { versionNodes } from './planSummary';
import {
  bindingStateText, checkText, domainRunStateText, noticeText, providerName, reasonText, runStateText, stepStateText, stepTitle, tlsStateText, type Check, type ReasonText,
} from './texts';
import type { DeploymentPlan, DeploymentStep, DnsAction, DomainBindingView, Environment, RunView as Run, RunState, StepDecision, StepState, TargetView } from './types';

export interface RunViewDeps {
  client: OrqestriaClient;
  go: (hash: string) => void;
  projectId: () => string | null;
  /** Hands a failure to the AI team (main.ts: the Agent Hub, as the launch dialog's "Fix with agent"). */
  onFixWithTeam?: (prompt: string) => void;
  /** The page's subtitle (main.ts): "Publish run", or "Domain change" for a domain run (never a publish, Ruling 13). */
  setSubtitle?: (text: string) => void;
}

export type StreamStatus = 'open' | 'reconnecting' | 'closed';

/** How often the run is read while the stream reconnects (D27). */
export const RUN_POLL_MS = 10_000;
/** Step events come in bursts; the run is read once after them. */
const RELOAD_MS = 150;
const LINK_REL = 'noopener noreferrer'; // i18n-ignore: a link attribute
/** The lines of the log a "Fix It with the Team" prompt carries, at most. */
const PROMPT_LOG_LINES = 40;

/** A run that still goes on: Stop Safely is offered. */
const GOING: ReadonlySet<RunState> = new Set<RunState>(['running', 'verifying', 'rolling_back']);
/** A run that ended: nothing is read any more. */
const ENDED: ReadonlySet<RunState> = new Set<RunState>(['succeeded', 'partially_succeeded', 'failed', 'cancelled', 'rolled_back']);
/** A run that ended with a version up: the summary is shown (a run that failed before says so in its failed step). */
const PUBLISHED: ReadonlySet<RunState> = new Set<RunState>(['succeeded', 'partially_succeeded', 'rolled_back']);
/** A domain run that did what it was for: its result shows the domain and the way on. */
const DOMAIN_DONE: ReadonlySet<RunState> = new Set<RunState>(['succeeded', 'partially_succeeded']);

/** A domain run's title, by what it does (Ruling for Task 9). */
const DOMAIN_HEADINGS: Record<DnsAction, (inputs: { domain: string }) => string> = {
  connect: m.publish_run_heading_connect,
  records: m.publish_run_heading_records,
  redirect: m.publish_run_heading_redirect,
  disconnect: m.publish_run_heading_disconnect,
};
/** What approving a domain plan does, on its button. */
const DOMAIN_APPROVALS: Record<DnsAction, (inputs: { domain: string }) => string> = {
  connect: m.publish_domain_connect_approve,
  records: () => m.publish_domain_records_approve(),
  redirect: () => m.publish_domain_redirect_approve(),
  disconnect: () => m.publish_domain_disconnect_confirm(),
};
/** The glyph of a step's state; the word beside it says the same. */
const GLYPHS: Record<StepState, string> = {
  pending: 'bx-circle', running: 'bx-loader-alt', waiting_user: 'bx-user-voice', waiting_provider: 'bx-time-five',
  succeeded: 'bx-check', failed: 'bx-x', skipped: 'bx-minus', outcome_unknown: 'bx-help-circle',
};

const errorText = (error: unknown): string => (error instanceof ApiError || error instanceof Error ? error.message : String(error));

interface Verification { ok: boolean | null; verifiedBy: string | null; checks: Check[] }
/** What the polite line says about the run: a step in a state, or the run in one (Ruling 115). Null: nothing about it. */
type PoliteSays = { step: string; state: StepState } | { run: RunState } | null;

/** `run.verification` (Ruling 85), read defensively. */
function verificationOf(run: Run): Verification | null {
  const value = run.verification;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const checks = Array.isArray(value.checks)
    ? value.checks.flatMap((check): Check[] => (typeof check === 'object' && check !== null && !Array.isArray(check) && typeof check.code === 'string' && typeof check.ok === 'boolean'
      ? [{ code: check.code, ok: check.ok, ...(typeof check.params === 'object' && check.params !== null && !Array.isArray(check.params) ? { params: check.params as Record<string, string | number> } : {}) }]
      : []))
    : [];
  return { ok: typeof value.ok === 'boolean' ? value.ok : null, verifiedBy: typeof value.verifiedBy === 'string' ? value.verifiedBy : null, checks };
}

function timeText(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleTimeString(getLocale(), { timeStyle: 'short' });
}

function durationText(from: string | null, to: string | null): string | null {
  if (!from || !to) return null;
  const ms = Date.parse(to) - Date.parse(from);
  if (!Number.isFinite(ms) || ms < 0) return null;
  const seconds = Math.round(ms / 1000);
  const unit = seconds >= 120 ? { value: Math.round(seconds / 60), unit: 'minute' } : { value: seconds, unit: 'second' };
  return new Intl.NumberFormat(getLocale(), { style: 'unit', unit: unit.unit, unitDisplay: 'short' }).format(unit.value);
}

export class RunView {
  readonly el: HTMLElement;
  private readonly d: RunViewDeps;
  private readonly body: HTMLElement;
  private readonly polite: HTMLElement;
  private readonly assertive: HTMLElement;
  private runId: string | null = null;
  private run: Run | null = null;
  private plan: DeploymentPlan | null = null;
  private target: TargetView | null = null;
  /** A domain run's domain, and the target's domains (for the Domain line and the offer to connect one). */
  private binding: DomainBindingView | null = null;
  private domains: DomainBindingView[] = [];
  private visible = false;
  private stream: StreamStatus = 'open';
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private loads = 0;
  private busy = false;
  // Details
  private detailsOpen = false;
  private log: string[] = [];
  private logNext = 0;
  private catchingUp = false;
  /** The highest line number a `publish.log` event named while a catch-up was under way. */
  private seenWhileCatchingUp = 0;
  /** Which catch-up is the current one: one for another run that answers late changes nothing. */
  private catchUpToken = 0;
  // What Went Wrong?
  private readonly readings = new Map<string, string | null | 'loading'>();
  /** Shown instead of the run while a new plan is made and approved (Try Again). */
  private planning = false;
  private politeSays: PoliteSays = null;

  constructor(deps: RunViewDeps) {
    this.d = deps;
    this.body = h('div', { class: 'pub-run__body' });
    this.polite = h('div', { class: 'pub-run__polite visually-hidden', role: 'status', 'aria-live': 'polite' });
    this.assertive = h('div', { class: 'pub-run__assertive', role: 'alert', 'aria-live': 'assertive' });
    this.el = h('section', { class: 'pub-run' }, this.assertive, this.body, this.polite);
  }

  async show(runId: string): Promise<void> {
    const fresh = runId !== this.runId;
    this.visible = true;
    this.planning = false;
    if (fresh) {
      this.runId = runId;
      this.run = null;
      this.plan = null;
      this.target = null;
      this.binding = null;
      this.domains = [];
      this.detailsOpen = false;
      this.log = [];
      this.logNext = 0;
      this.catchingUp = false;
      this.catchUpToken += 1;
      this.readings.clear();
      this.assertive.replaceChildren();
      this.quiet();
      this.body.replaceChildren(h('p', { class: 'pub-working', role: 'status' }, h('span', { class: 'pub-spinner', 'aria-hidden': 'true' }), m.common_loading()));
    }
    await this.load(true);
    this.syncPolling();
  }

  hide(): void {
    this.visible = false;
    this.syncPolling();
    clearTimeout(this.reloadTimer);
    // Nothing is said about a run that is not on screen.
    this.quiet();
  }

  /** The stream's state (main.ts onStatus): while it reconnects the run is read every 10 s. */
  setStreamStatus(status: StreamStatus): void {
    this.stream = status;
    this.syncPolling();
  }

  onEvent(event: ServerEvent): void {
    if (!this.visible || !this.runId || event.projectId !== this.d.projectId()) return;
    const p = event.payload;
    if (event.type === 'publish.log') {
      if (p.runId === this.runId && typeof p.line === 'string' && typeof p.n === 'number') this.logLine(p.line, p.n);
      return;
    }
    if (event.type === 'publish.step_state_changed' && p.runId === this.runId) {
      this.sayStep(String(p.key ?? ''), String(p.state ?? '') as StepState);
      this.reloadSoon();
      return;
    }
    if (event.type === 'domain.binding_changed' && this.run?.subject && p.bindingId === this.run.subject.bindingId) {
      this.reloadSoon(true);
      return;
    }
    if (event.type === 'publish.run_state_changed' && p.runId === this.runId) {
      const state = String(p.state ?? '') as RunState;
      const text = this.domainOf()
        ? m.publish_domain_run_state_change({ domain: this.domainName(), state: this.stateText(state) })
        : m.publish_run_state_change({ state: this.stateText(state) });
      if (state === 'failed' || state === 'needs_decision') this.sayAssertively(text);
      else this.sayPolitely(text, { run: state });
      this.reloadSoon(true);
      return;
    }
    if (event.type === 'publish.release_live' && this.run && p.targetId === this.run.targetId) this.reloadSoon(true);
  }

  // ------------------------------------------------------------ reading

  private reloadSoon(all = false): void {
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => void this.load(all), RELOAD_MS);
  }

  /** Reads the run, and with `all` its plan and its target too (the version, the environment, the address). */
  private async load(all = false): Promise<void> {
    const runId = this.runId;
    if (!runId) return;
    const load = ++this.loads;
    try {
      const run = await this.d.client.publishRun(runId);
      const projectId = this.d.projectId();
      const subject = run.kind === 'dns' ? run.subject ?? null : null;
      const [plan, overview, binding] = await Promise.all([
        all || !this.plan ? this.d.client.publishPlan(run.planId).catch(() => this.plan) : Promise.resolve(this.plan),
        (all || !this.target) && projectId ? this.d.client.publishOverview(projectId).catch(() => null) : Promise.resolve(null),
        subject && (all || !this.binding) ? this.d.client.domainBinding(subject.bindingId).catch(() => this.binding) : Promise.resolve(this.binding),
      ]);
      if (load !== this.loads || runId !== this.runId || !this.visible) return;
      this.run = run;
      this.plan = plan;
      this.binding = subject ? binding : null;
      if (overview) {
        this.target = overview.targets.find((target) => target.id === run.targetId) ?? this.target;
        this.domains = (overview.domains ?? []).filter((domain) => domain.targetId === run.targetId);
      }
      this.syncPolling();
      if (!this.planning) this.render();
    } catch (error) {
      if (load !== this.loads) return;
      this.assertive.replaceChildren(h('p', { class: 'pub-problem' }, errorText(error)));
    }
  }

  /** Polling while the stream reconnects and the run goes on; nothing otherwise. */
  private syncPolling(): void {
    const wanted = this.visible && this.stream === 'reconnecting' && (this.run === null || !ENDED.has(this.run.state));
    if (wanted && this.pollTimer === undefined) this.pollTimer = setInterval(() => void this.load(), RUN_POLL_MS);
    if (!wanted && this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private env(): Environment {
    return this.target?.environment ?? 'live';
  }

  /** The run's domain and what it does, when it is a domain run (Ruling 13). */
  private domainOf(run: Run | null = this.run): { bindingId: string; action: DnsAction; wwwMode?: 'to_apex' | 'to_www' } | null {
    return run?.kind === 'dns' && run.subject ? run.subject : null;
  }

  /** A run's state in words: a domain run's never reads as a publish. */
  private stateText(state: RunState): string {
    return this.domainOf() || this.isServerOperation() || this.isTakeDown() ? domainRunStateText(state) : runStateText(state);
  }

  private isTakeDown(): boolean {
    return (this.run?.kind ?? this.plan?.kind) === 'take_down';
  }

  private isServerOperation(): boolean {
    const kind = this.run?.kind ?? this.plan?.kind;
    return kind === 'bootstrap' || kind === 'settings';
  }

  private domainName(): string {
    return this.binding?.name ?? m.publish_domain_your_domain();
  }

  private sayStep(key: string, state: StepState): void {
    const step = this.run?.steps.find((candidate) => candidate.key === key);
    const text = m.publish_run_step_change({ step: stepTitle(step?.kind ?? ('' as DeploymentStep['kind']), key), state: stepStateText(state) });
    if (state === 'failed' || state === 'outcome_unknown') this.sayAssertively(text);
    else this.sayPolitely(text, { step: key, state });
  }

  /** A failure, said at once; the polite line said something earlier about the run, which is no longer so. */
  private sayAssertively(text: string): void {
    this.assertive.replaceChildren(h('p', {}, text));
    this.quiet();
  }

  private sayPolitely(text: string, says: PoliteSays): void {
    this.polite.replaceChildren(h('p', {}, text));
    this.politeSays = says;
  }

  private quiet(): void {
    this.polite.replaceChildren();
    this.politeSays = null;
  }

  /** The polite line follows the run as it is read (Ruling 115): a step or a run state that has changed since is no longer said. */
  private politeFollows(run: Run): void {
    const says = this.politeSays;
    if (says === null) return;
    const still = 'run' in says ? run.state === says.run : run.steps.find((step) => step.key === says.step)?.state === says.state;
    if (!still) this.quiet();
  }

  // ------------------------------------------------------------ drawing

  private render(): void {
    const run = this.run;
    if (!run) return;
    this.politeFollows(run);
    const focusedKey = (document.activeElement as HTMLElement | null)?.dataset.focus;
    const env = this.env();
    const rollback = this.plan?.kind === 'rollback';
    const domain = this.domainOf(run);
    const setup = this.isServerOperation();
    const takeDown = this.isTakeDown();
    const setupTitle = (run.kind ?? this.plan?.kind) === 'settings' ? m.publish_ssh_run_operation_title() : m.publish_ssh_run_title();
    this.d.setSubtitle?.(setup ? setupTitle : domain ? m.publish_run_title_domain() : m.publish_run_title());
    const heading = takeDown ? m.publish_plan_panel_take_down({ environment: envName(env) }) : setup ? setupTitle : domain ? DOMAIN_HEADINGS[domain.action]({ domain: this.domainName() })
      : rollback ? m.publish_run_heading_rollback({ environment: envName(env) }) : m.publish_run_heading_publish({ environment: envName(env) });
    const parts: Array<Node | null> = [
      h('header', { class: 'pub-run__head' },
        h('div', {},
          h('h2', { id: 'pub-run-title', tabindex: '-1' }, heading),
          this.plan && !domain && !setup && !takeDown ? h('p', { class: 'pub-run__version' }, ...versionNodes(this.plan.sourceRevision.sha, this.plan.sourceRevision.subject)) : null,
          // No click approved it: a standing rule did (Ruling 95).
          run.approval === 'rule' ? h('p', { class: 'pub-run__rule' }, icon('bx-check-shield'), h('span', {}, m.publish_by_rule())) : null),
        h('span', { class: 'pub-state', 'data-state': run.state }, this.stateText(run.state))),
      run.notices?.length ? h('div', { class: 'pub-run__notices' }, ...run.notices.map((item) => h('p', { class: 'pub-run__notice', role: 'status' }, noticeText(item.code, item.params ?? {})))) : null,
      this.stopControl(run),
      h('ol', { class: 'pub-steps', 'aria-label': m.publish_plan_steps() }, ...run.steps.map((step) => this.stepRow(run, step))),
      setup ? h('section', { class: 'pub-run__summary' },
        run.state === 'succeeded' && (run.kind ?? this.plan?.kind) === 'bootstrap' ? h('p', { role: 'status' }, m.publish_ssh_run_done()) : null,
        this.button(m.publish_ssh_return_setup(), 'return-setup', () => this.d.go(`#/publish/setup/${env}`)))
        : takeDown ? (run.state === 'succeeded' ? h('section', { class: 'pub-run__summary' }, h('p', { role: 'status' }, m.publish_take_down_done())) : null)
        : domain ? (DOMAIN_DONE.has(run.state) ? this.domainSummary(domain) : null) : PUBLISHED.has(run.state) ? this.summary(run) : null,
      this.details(),
    ];
    this.body.replaceChildren(...parts.filter((part): part is Node => part !== null));
    if (focusedKey) [...this.body.querySelectorAll<HTMLElement>('[data-focus]')].find((el) => el.dataset.focus === focusedKey)?.focus();
  }

  private button(label: string, focus: string, onClick: () => void, tone: 'plain' | 'primary' = 'plain', iconName?: string): HTMLButtonElement {
    const el = h('button', { type: 'button', class: tone === 'primary' ? 'cai-button cai-button--dark' : 'cai-button', 'data-focus': focus }, iconName ? icon(iconName) : null, label);
    el.disabled = this.busy;
    el.addEventListener('click', onClick);
    return el;
  }

  private stopControl(run: Run): HTMLElement | null {
    if (!GOING.has(run.state)) return null;
    const hintId = 'pub-run-stop-hint';
    const liveId = 'pub-run-stop-live';
    // On Live an uploaded version goes live by itself: the stop waits for its release (Ruling 98). A domain run uploads nothing.
    const live = this.env() === 'live' && this.plan?.kind !== 'rollback' && !this.domainOf(run) && !this.isServerOperation() && !this.isTakeDown();
    const stop = this.button(m.publish_run_stop(), 'stop', () => void this.act(() => this.d.client.cancelPublishRun(run.id)), 'plain', 'bx-stop-circle');
    stop.setAttribute('aria-describedby', live ? `${hintId} ${liveId}` : hintId);
    return h('div', { class: 'pub-run__stop' }, stop,
      h('span', { class: 'pub-muted', id: hintId }, m.publish_run_stop_hint()),
      live ? h('span', { class: 'pub-muted pub-run__stop-live', id: liveId }, m.publish_run_stop_live_hint()) : null);
  }

  private stepRow(run: Run, step: DeploymentStep): HTMLElement {
    const started = timeText(step.startedAt);
    const took = durationText(step.startedAt, step.finishedAt);
    const time = [started, took].filter((part): part is string => part !== null).join(' · ');
    const extra: Node[] = [];
    let result: string | null = null;
    if (step.state === 'failed' && step.error) {
      const said = reasonText(step.error.reason, step.error.params ?? {});
      result = said.text;
      extra.push(this.failureAction(run, step, said));
      const reading = this.readings.get(step.key);
      if (reading !== undefined) extra.push(this.reading(run, step, said, reading));
    } else if (step.state === 'failed') {
      result = reasonText('unknown').text;
    } else if (step.state === 'outcome_unknown') {
      result = m.publish_run_unknown_result();
      if (run.state === 'needs_decision') {
        const decide = (action: StepDecision) => () => void this.act(() => this.d.client.decidePublishStep(run.id, step.key, action));
        extra.push(h('div', { class: 'pub-step__actions' },
          this.button(m.publish_action_check_again(), `decide-${step.key}-check`, decide('check_again')),
          this.button(m.publish_run_treat_failed(), `decide-${step.key}-failed`, decide('treat_failed')),
          this.button(m.publish_run_treat_done(), `decide-${step.key}-done`, decide('treat_done'))));
      }
    } else if (step.state === 'waiting_user') {
      result = m.publish_run_waiting_result();
      extra.push(h('div', { class: 'pub-step__actions' },
        this.button(m.publish_wizard_continue(), `continue-${step.key}`, () => void this.act(() => this.d.client.decidePublishStep(run.id, step.key, 'continue')), 'primary')));
    } else if (step.state === 'waiting_provider') {
      result = m.publish_run_waiting_provider_result();
    }
    return h('li', { class: 'pub-step', 'data-status': step.state, 'data-key': step.key },
      h('span', { class: 'pub-step__glyph', 'data-status': step.state, 'aria-hidden': 'true' }, icon(GLYPHS[step.state] ?? 'bx-circle', step.state === 'running' ? 'pub-step__spin' : '')),
      h('div', { class: 'pub-step__main' },
        h('div', { class: 'pub-step__line' },
          h('span', { class: 'pub-step__title' }, stepTitle(step.kind, step.key)),
          h('span', { class: 'pub-step__word' }, stepStateText(step.state))),
        time ? h('span', { class: 'pub-step__time' }, time) : null,
        result ? h('p', { class: 'pub-step__result' }, result) : null,
        ...extra));
  }

  /** The one thing to do about a failure. A failure without words of its own asks the agent instead of opening the log. */
  private failureAction(run: Run, step: DeploymentStep, said: ReasonText): HTMLElement {
    const env = this.env();
    const focus = `fail-${step.key}`;
    if (said.action.kind === 'details') {
      return h('div', { class: 'pub-step__actions' }, this.button(m.publish_run_explain(), focus, () => void this.explain(run, step), 'plain', 'bx-bulb'));
    }
    const domain = this.domainOf(run);
    const onClick = (): void => {
      switch (said.action.kind) {
        case 'edit':
          // A domain's way on is its own flow (its records, its plan), not the wizard.
          this.d.go(domain ? `#/publish/domains/${encodeURIComponent(domain.bindingId)}/setup` : `#/publish/setup/${env}`);
          return;
        case 'reconnect':
          this.d.go(`#/publish/setup/${env}`);
          return;
        case 'retry':
          void this.tryAgain(run);
          return;
        case 'fix_with_team':
          void this.fixWithTeam(run, step, said, null);
          return;
      }
    };
    return h('div', { class: 'pub-step__actions' }, this.button(said.action.label, focus, onClick, 'primary'));
  }

  private reading(run: Run, step: DeploymentStep, said: ReasonText, reading: string | null | 'loading'): HTMLElement {
    if (reading === 'loading') return h('p', { class: 'pub-working', role: 'status' }, h('span', { class: 'pub-spinner', 'aria-hidden': 'true' }), m.publish_run_explaining());
    return h('div', { class: 'pub-explain' },
      h('h4', {}, m.publish_run_agent_reading()),
      h('p', {}, reading ?? m.publish_run_no_reading()),
      this.d.onFixWithTeam ? this.button(m.publish_action_fix_with_team(), `team-${step.key}`, () => void this.fixWithTeam(run, step, said, reading), 'primary', 'bx-bot') : null);
  }

  private summary(run: Run): HTMLElement {
    const verification = verificationOf(run);
    const env = this.env();
    const provider = providerName(this.target?.provider ?? 'vercel');
    // The release the run put live: one it made, or an earlier one a rollback put back (Ruling 93).
    const live = this.target?.liveRelease ?? null;
    const release = live !== null && run.releaseId !== null && live.id === run.releaseId ? live : null;
    const url = release?.url ?? null;
    const verified = run.state === 'succeeded' && verification?.ok === true;
    const link = publishedUrl(url, this.target, verified);
    const throughProvider = verification?.verifiedBy === 'provider' || verification?.checks.some((check) => check.code === 'checked_through_provider') === true;
    const appText = verification === null ? m.publish_summary_app_unchecked()
      : throughProvider ? m.publish_summary_app_provider({ provider })
        : verification.ok === false || verification.checks.some((check) => !check.ok) ? m.publish_summary_app_failed() : m.publish_summary_app_works();
    const appTone = verification === null || throughProvider ? 'warn' : appText === m.publish_summary_app_works() ? 'ok' : 'bad';
    const failedStep = run.steps.find((step) => step.state === 'failed' && step.error);
    const why = run.state !== 'partially_succeeded' ? null
      : throughProvider ? noticeText('checked_through_provider')
        : failedStep?.error ? reasonText(failedStep.error.reason, failedStep.error.params ?? {}).text : m.publish_summary_partial();
    // Vercel's protection sends the check elsewhere: it is said as the protection it is.
    const protectedAddress = failedStep?.error?.params?.cause === 'deployment_protection';
    const checkLine = (check: Check): HTMLElement => {
      const tone = check.code === 'version_unchecked' ? 'warn' : check.ok ? 'ok' : 'bad';
      const text = check.code === 'redirected_elsewhere' && protectedAddress ? reasonText('permission_denied', { cause: 'deployment_protection' }).text : checkText(check);
      return h('li', { class: 'pub-check', 'data-tone': tone }, text);
    };
    const line = (cls: string, label: string, value: string, tone: string) => h('div', { class: `pub-run__line ${cls}`, 'data-tone': tone }, h('dt', {}, label), h('dd', {}, value));
    return h('section', { class: 'pub-run__summary', 'aria-labelledby': 'pub-run-summary-title' },
      h('h3', { id: 'pub-run-summary-title' }, m.publish_summary_title()),
      why ? h('p', { class: 'pub-run__why' }, why) : null,
      h('dl', { class: 'pub-run__facts' },
        h('div', { class: 'pub-run__line' }, h('dt', {}, m.publish_card_address()), h('dd', {}, link ? h('a', { href: link, target: '_blank', rel: LINK_REL }, link) : url ?? m.publish_card_no_address())),
        this.plan ? h('div', { class: 'pub-run__line' }, h('dt', {}, m.publish_card_version()), h('dd', {}, ...versionNodes(this.plan.sourceRevision.sha, this.plan.sourceRevision.subject))) : null,
        h('div', { class: 'pub-run__line' }, h('dt', {}, m.publish_plan_environment()), h('dd', {}, envName(env))),
        line('pub-run__app', m.publish_summary_app(), appText, appTone),
        this.domainLine(line),
        this.httpsLine(line, provider, verified && !!httpsUrl(url))),
      this.connectOffer(env),
      h('h4', {}, m.publish_summary_checks()),
      verification && verification.checks.length
        ? h('ul', { class: 'pub-checks' }, ...verification.checks.map(checkLine))
        : h('p', { class: 'pub-muted' }, m.publish_summary_no_checks()));
  }

  /** The Domain line: the target's primary domain and its state, else the test address. */
  private domainLine(line: (cls: string, label: string, value: string, tone: string) => HTMLElement): HTMLElement {
    const primary = this.domains.find((domain) => domain.primary);
    if (!primary) return line('pub-run__domain', m.publish_card_domain(), m.publish_domain_test_address(), 'ok');
    const state = bindingStateText(primary);
    return line('pub-run__domain', m.publish_card_domain(), `${primary.name} · ${state.text}`, state.tone === 'ok' ? 'ok' : state.tone === 'bad' ? 'bad' : 'warn');
  }

  private httpsLine(line: (cls: string, label: string, value: string, tone: string) => HTMLElement, provider: string, verified: boolean): HTMLElement {
    const primary = this.domains.find((domain) => domain.primary);
    if (!primary && this.target?.provider === 'sftp') {
      return line('pub-run__https', m.publish_card_https(), verified ? m.publish_domain_tls_ok() : m.publish_ssh_https_unverified(), verified ? 'ok' : 'warn');
    }
    if (!primary && this.target?.provider === 'ssh_docker') {
      if (this.env() === 'test') return line('pub-run__https', m.publish_card_https(), m.publish_ssh_test_http(), 'warn');
      return line('pub-run__https', m.publish_card_https(), verified ? m.publish_domain_tls_ok() : m.publish_ssh_https_unverified(), verified ? 'ok' : 'warn');
    }
    if (!primary) return line('pub-run__https', m.publish_card_https(), m.publish_https_platform({ provider }), 'ok');
    return line('pub-run__https', m.publish_card_https(), tlsStateText(primary.tlsState), primary.tlsState === 'ok' ? 'ok' : primary.tlsState === 'failed' ? 'bad' : 'warn');
  }

  /**
   * After a Live publish: the domain the wizard was given, not connected yet, is offered (Ruling for Task 9).
   * Connect pelda.hu opens the domain flow with the name, which it sends at once.
   */
  private connectOffer(env: Environment): HTMLElement | null {
    const name = this.target?.domainName;
    const run = this.run;
    if (env !== 'live' || !name || !run || this.domains.length > 0) return null;
    const connect = this.button(m.publish_domain_connect_button({ domain: name }), 'connect-domain',
      () => this.d.go(`#/publish/domains/new/${encodeURIComponent(run.targetId)}/${encodeURIComponent(name)}`), 'primary', 'bx-globe');
    return h('div', { class: 'pub-run__connect' }, h('p', {}, m.publish_domain_connect_offer({ domain: name })), connect);
  }

  /** A domain run that did what it was for: what it did, the domain's three states, and the way on. */
  private domainSummary(domain: { bindingId: string; action: DnsAction; wwwMode?: 'to_apex' | 'to_www' }): HTMLElement {
    const name = this.domainName();
    const said = domain.action === 'connect' ? m.publish_domain_summary_connected({ domain: name })
      : domain.action === 'records' ? m.publish_domain_summary_records()
        : domain.action === 'redirect' ? m.publish_domain_summary_redirect() : m.publish_domain_summary_disconnected({ domain: name });
    const setup = `#/publish/domains/${encodeURIComponent(domain.bindingId)}/setup`;
    const next = domain.action === 'disconnect'
      ? this.button(m.shell_back_to_publish(), 'domain-next', () => this.d.go('#/publish'), 'primary')
      : this.button(m.publish_wizard_continue(), 'domain-next', () => this.d.go(setup), 'primary');
    return h('section', { class: 'pub-run__summary', 'aria-labelledby': 'pub-run-summary-title' },
      h('h3', { id: 'pub-run-summary-title' }, m.publish_domain_summary_title()),
      h('p', {}, said),
      this.binding && domain.action !== 'disconnect' ? renderDomainStates(this.binding) : null,
      h('div', { class: 'pub-step__actions' }, next));
  }

  private details(): HTMLElement {
    const toggle = h('button', { type: 'button', class: 'cai-button', 'aria-expanded': this.detailsOpen ? 'true' : 'false', 'aria-controls': 'pub-run-log', 'data-focus': 'details' },
      icon(this.detailsOpen ? 'bx-chevron-down' : 'bx-chevron-right'), m.publish_run_details());
    toggle.addEventListener('click', () => void this.toggleDetails());
    const copy = h('button', { type: 'button', class: 'cai-button', 'data-focus': 'copy-log' }, icon('bx-copy'), m.publish_run_copy_log());
    copy.addEventListener('click', () => void this.copyLog());
    return h('div', { class: 'pub-run__details' },
      h('div', { class: 'pub-run__details-bar' }, toggle, copy),
      this.detailsOpen ? h('pre', { class: 'pub-log', id: 'pub-run-log', 'aria-label': m.publish_run_log_label(), tabindex: '0' }, this.log.length ? this.log.join('\n') : m.publish_run_log_empty()) : null);
  }

  // ------------------------------------------------------------ doing

  /** One action at a time; what the server refuses is said in its words, and the run is read again. */
  private async act(call: () => Promise<unknown>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.render();
    try {
      await call();
      this.assertive.replaceChildren();
    } catch (error) {
      // A Treat as Done the host cannot confirm (not_verifiable), a decision that is no longer open: the step stays as it was.
      this.assertive.replaceChildren(h('p', { class: 'pub-problem' }, errorText(error)));
    } finally {
      this.busy = false;
    }
    await this.load();
  }

  private async toggleDetails(): Promise<void> {
    this.detailsOpen = !this.detailsOpen;
    this.render();
    if (this.detailsOpen) await this.catchUp();
  }

  /**
   * The log lines after the last one the view has. While it runs, live lines are not added (the page it
   * fetches holds them, or a further round does): a line is never added twice. The lines are kept by
   * their number, so what the server answers for `after` replaces anything from there on.
   */
  private async catchUp(): Promise<void> {
    const runId = this.runId;
    if (!runId || this.catchingUp) return;
    const token = ++this.catchUpToken;
    this.catchingUp = true;
    this.seenWhileCatchingUp = 0;
    try {
      for (;;) {
        const from = this.logNext;
        const page = await this.d.client.publishRunLog(runId, from);
        if (token !== this.catchUpToken || runId !== this.runId) return;
        this.log = [...this.log.slice(0, from), ...page.lines];
        this.logNext = page.next;
        this.updateLog();
        // A line came during the fetch that the page did not hold yet: one more round.
        if (this.seenWhileCatchingUp <= this.logNext || page.next <= from) break;
      }
    } catch {
      // The next event or opening Details tries again.
    } finally {
      if (token === this.catchUpToken) this.catchingUp = false;
    }
  }

  private logLine(line: string, n: number): void {
    if (!this.detailsOpen) return;
    if (this.catchingUp) {
      this.seenWhileCatchingUp = Math.max(this.seenWhileCatchingUp, n);
      return;
    }
    if (n === this.logNext + 1) {
      this.log.push(line);
      this.logNext = n;
      this.updateLog();
    } else if (n > this.logNext + 1) {
      void this.catchUp();
    }
  }

  private updateLog(): void {
    const pre = this.body.querySelector<HTMLElement>('#pub-run-log');
    if (!pre) return;
    const atEnd = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
    pre.textContent = this.log.length ? this.log.join('\n') : m.publish_run_log_empty();
    if (atEnd) pre.scrollTop = pre.scrollHeight;
  }

  private async copyLog(): Promise<void> {
    if (this.logNext === 0) await this.catchUp();
    try {
      await navigator.clipboard.writeText(this.log.join('\n'));
      this.sayPolitely(m.common_copied(), null);
    } catch {
      this.assertive.replaceChildren(h('p', { class: 'pub-problem' }, m.publish_run_copy_failed()));
    }
  }

  private async explain(run: Run, step: DeploymentStep): Promise<void> {
    if (this.readings.get(step.key) === 'loading') return;
    this.readings.set(step.key, 'loading');
    this.render();
    let text: string | null = null;
    try {
      text = (await this.d.client.explainPublishFailure(run.id, step.key)).text;
    } catch {
      text = null;
    }
    this.readings.set(step.key, text);
    if (this.runId === run.id) this.render();
  }

  /** The failure, the agent's reading and the end of the log, as the Agent Hub's first message (launchDialog.ts fixWithAgent). */
  private async fixWithTeam(run: Run, step: DeploymentStep, said: ReasonText, reading: string | null): Promise<void> {
    if (!this.d.onFixWithTeam) return;
    if (this.logNext === 0) await this.catchUp();
    const head = [
      m.publish_run_fix_prompt({ environment: envName(this.env()), step: stepTitle(step.kind, step.key) }),
      said.text,
      reading ? `${m.publish_run_agent_reading()}: ${reading}` : null,
    ].filter((part): part is string => part !== null).join('\n');
    const tail = (this.log.length ? this.log : (step.error?.logTail ?? '').split('\n')).slice(-PROMPT_LOG_LINES).join('\n').slice(-3000).trim();
    this.d.onFixWithTeam(tail ? `${head}\n\n${tail}` : head);
  }

  /** Try Again for a run that ended: a new plan of the same target, shown for approval in place of the run. */
  private async tryAgain(run: Run): Promise<void> {
    if (this.isServerOperation()) { this.d.go(`#/publish/setup/${this.env()}`); return; }
    const target = this.target;
    this.planning = true;
    // The plan takes the run's place: nothing about the run that ended is said under it (Ruling 115).
    this.quiet();
    const domain = this.domainOf(run);
    if (domain) {
      // The same domain plan for the same binding, never a publish (Ruling 13). A redirect that failed left the
      // binding as it was, so it is asked again for the other way round.
      const binding = this.binding;
      const heading = DOMAIN_HEADINGS[domain.action]({ domain: this.domainName() });
      await renderPlanPanel(this.body, {
        client: this.d.client, target, environment: this.env(), kind: 'dns', title: heading, primaryLabel: DOMAIN_APPROVALS[domain.action]({ domain: this.domainName() }),
        facts: binding?.facts ?? null,
        // The address the failed plan asked for (its subject, Minor 3); a server too old to say it: a redirect asks the binding's other way.
        make: () => {
          const mode = domain.wwwMode ?? (domain.action === 'redirect' ? (binding?.wwwMode === 'to_www' ? 'to_apex' : 'to_www') : undefined);
          return mode && (domain.action === 'redirect' || domain.action === 'connect')
            ? this.d.client.createDomainPlan(domain.bindingId, domain.action, mode)
            : this.d.client.createDomainPlan(domain.bindingId, domain.action);
        },
        go: this.d.go,
        onBlockerEdit: () => this.d.go(`#/publish/domains/${encodeURIComponent(domain.bindingId)}/setup`),
        onCancel: () => {
          this.planning = false;
          this.render();
        },
      });
      return;
    }
    await renderPlanPanel(this.body, {
      client: this.d.client,
      target,
      environment: this.env(),
      kind: this.isTakeDown() ? 'take_down' : this.plan?.kind === 'rollback' ? 'rollback' : 'publish',
      make: () => (this.plan?.kind === 'rollback' ? this.d.client.createPublishRollbackPlan(run.id) : this.d.client.createPublishPlan(run.targetId, this.isTakeDown() ? 'take_down' : 'publish')),
      go: this.d.go,
      onCancel: () => {
        this.planning = false;
        this.render();
      },
    });
  }
}

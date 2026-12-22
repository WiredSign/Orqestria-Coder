/**
 * Publish, next to Open in the topbar. It shows once an environment of the project is set up, and opens
 * a small dialog: the environment to publish to (Test first when there is one), then Publish New Version,
 * which makes the plan and shows it for Approve as the Publish page does (`renderPlanPanel`; a plan a
 * standing rule covers starts at once). The run is followed in the same dialog: its state, its steps,
 * and the run's log under a toggle, which catches up from the last line it has. A run that already goes
 * is followed instead of offering a new one. Decisions, failures and the summary are the run page's:
 * Open the run goes there.
 *
 * Nothing goes to Live unapproved: the dialog only shortens the way to the same plan and approval. The run
 * is read on its events and every 5 s besides while it goes (the stream may reconnect meanwhile); a gap in
 * the log's lines is filled by reading it again. A switch of project closes the dialog.
 */
import { m } from '@orqestria/i18n';
import type { OrqestriaClient, ServerEvent } from '../src/client/api';
import { h, icon } from '../src/dom';
import { envName, renderPlanPanel } from './publish/overview';
import { runStateText, stepStateText, stepTitle } from './publish/texts';
import type { RunState, RunView, TargetView } from './publish/types';

export interface PublishButtonOptions {
  client: Pick<OrqestriaClient, 'publishOverview' | 'createPublishPlan' | 'approvePublishPlan' | 'startPublishRun' | 'publishRun' | 'publishRunLog'>;
  /** The selected project, read every time it is needed. */
  projectId: () => string | null;
  /** Goes to a hash of the app (the run page, the Publish setup). */
  go: (hash: string) => void;
}

/** A run that ended: it is not read any more. */
const ENDED: ReadonlySet<RunState> = new Set<RunState>(['succeeded', 'partially_succeeded', 'failed', 'cancelled', 'rolled_back']);
/** Step events come in bursts; the run is read once after them. */
const RELOAD_MS = 150;
/** The run is also read this often while it goes, in case the stream misses an event. */
const POLL_MS = 5_000;
/** Publish events of the project read the environments again after this long. */
const REFRESH_MS = 300;
const RUN_HASH = /^#\/publish\/runs\/([^/]+)$/;

/** Live and Test that can be published, Test first: a new version is usually tried there. */
function publishable(targets: TargetView[]): TargetView[] {
  return targets.filter((t) => t.state === 'ready').sort((a, b) => (a.environment === b.environment ? 0 : a.environment === 'test' ? -1 : 1));
}

export class PublishButton {
  readonly el: HTMLButtonElement;
  private readonly d: PublishButtonOptions;
  private targets: TargetView[] = [];
  private loads = 0;
  private dialog: QuickPublishDialog | null = null;
  /** The project the button was read for: a switch closes a dialog of the one before. */
  private shownFor: string | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: PublishButtonOptions) {
    this.d = options;
    this.el = h('button', { type: 'button', class: 'publish-button', hidden: true }, icon('bx-rocket'), h('span', {}, m.publish_quick_button()));
    this.el.addEventListener('click', () => this.open());
  }

  /** Reads which environments are set up; the button hides when none is (or no project is chosen). */
  async refresh(): Promise<void> {
    const projectId = this.d.projectId();
    const load = ++this.loads;
    if (projectId !== this.shownFor) {
      this.shownFor = projectId;
      this.dialog?.close();
    }
    if (!projectId) {
      this.targets = [];
      this.el.hidden = true;
      return;
    }
    try {
      const overview = await this.d.client.publishOverview(projectId);
      if (load !== this.loads) return;
      this.targets = publishable(overview.targets);
    } catch {
      if (load !== this.loads) return;
      this.targets = [];
    }
    this.el.hidden = this.targets.length === 0;
  }

  /** The project stream's events: a set-up change shows or hides the button, a run's events reach the dialog. */
  onEvent(event: ServerEvent): void {
    if (event.projectId !== this.d.projectId()) return;
    this.dialog?.onEvent(event);
    // A run's steps come in bursts: the environments are read once after them.
    if (event.type.startsWith('publish.') && event.type !== 'publish.log') { // i18n-ignore: event types
      clearTimeout(this.refreshTimer);
      this.refreshTimer = setTimeout(() => void this.refresh(), REFRESH_MS);
    }
  }

  open(): void {
    if (this.el.hidden || this.targets.length === 0) return;
    this.dialog?.close();
    this.dialog = new QuickPublishDialog(this.d, this.targets, () => {
      this.dialog = null;
    });
  }
}

class QuickPublishDialog {
  private readonly el: HTMLDialogElement;
  private readonly body: HTMLElement;
  private runId: string | null = null;
  private run: RunView | null = null;
  private logLines: string[] = [];
  private logNext = 0;
  private logOpen = false;
  /** One catch-up at a time: two would add the same lines twice. */
  private catchingUp = false;
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor(private readonly d: PublishButtonOptions, targets: TargetView[], onClosed: () => void) {
    const titleId = 'pub-quick-title';
    const close = h('button', { type: 'button', class: 'pub-settings__close', 'aria-label': m.common_close() }, icon('bx-x'));
    close.addEventListener('click', () => this.close());
    this.body = h('div', { class: 'pub-quick__body' });
    this.el = h('dialog', { class: 'cai-dialog pub-settings pub-quick', 'aria-labelledby': titleId },
      h('div', { class: 'pub-settings__head' }, h('h2', { id: titleId }, m.publish_quick_title()), close),
      this.body);
    this.el.addEventListener('close', () => {
      this.closed = true;
      clearTimeout(this.reloadTimer);
      clearInterval(this.pollTimer);
      this.el.remove();
      onClosed();
    });
    document.body.appendChild(this.el);
    this.el.showModal();

    const going = targets.find((t) => t.activeRun);
    if (going?.activeRun) void this.follow(going.activeRun.id);
    else this.choose(targets);
  }

  close(): void {
    if (!this.closed) this.el.close();
  }

  // ------------------------------------------------------------ choosing

  private choose(targets: TargetView[]): void {
    let chosen = targets[0]!;
    const options = targets.map((target, at) => {
      const radio = h('input', { type: 'radio', name: 'pub-quick-env', value: target.id }) as HTMLInputElement;
      radio.checked = at === 0;
      radio.addEventListener('change', () => {
        if (radio.checked) chosen = target;
      });
      return h('label', { class: 'pub-quick__env' }, radio, h('span', {}, envName(target.environment)));
    });
    const start = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, icon('bx-rocket'), m.publish_action_publish_new());
    start.addEventListener('click', () => void this.plan(chosen, targets));
    this.body.replaceChildren(
      h('fieldset', { class: 'pub-quick__envs' }, h('legend', {}, m.publish_quick_environment()), ...options),
      h('div', { class: 'pub-quick__actions' }, start),
    );
  }

  private async plan(target: TargetView, targets: TargetView[]): Promise<void> {
    const slot = h('div', { class: 'pub-quick__plan' });
    this.body.replaceChildren(slot);
    await renderPlanPanel(slot, {
      client: this.d.client as OrqestriaClient,
      target,
      environment: target.environment,
      kind: 'publish',
      make: () => this.d.client.createPublishPlan(target.id, 'publish'),
      // The run is followed here; anything else (the setup of the environment) is the page's.
      go: (hash) => {
        const run = RUN_HASH.exec(hash);
        if (run) {
          void this.follow(decodeURIComponent(run[1]!));
          return;
        }
        this.close();
        this.d.go(hash);
      },
      onCancel: () => this.choose(targets),
    });
  }

  // ------------------------------------------------------------ following

  private async follow(runId: string): Promise<void> {
    this.runId = runId;
    this.pollTimer = setInterval(() => void this.reload(), POLL_MS);
    await this.reload();
  }

  onEvent(event: ServerEvent): void {
    if (!this.runId || this.closed) return;
    const p = event.payload;
    if (p.runId !== this.runId) return;
    if (event.type === 'publish.log') {
      // `n` is the line's number from 1; a line already read (or one after a gap) waits for the next catch-up.
      if (typeof p.line !== 'string' || typeof p.n !== 'number') return;
      if (p.n === this.logNext + 1) {
        this.logLines.push(p.line);
        this.logNext = p.n;
        this.renderLog();
      } else if (p.n > this.logNext + 1 && this.logOpen) {
        void this.catchUpLog();
      }
      return;
    }
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => void this.reload(), RELOAD_MS);
  }

  private async reload(): Promise<void> {
    const runId = this.runId;
    if (!runId || this.closed) return;
    try {
      const run = await this.d.client.publishRun(runId);
      if (this.closed || runId !== this.runId) return;
      this.run = run;
      if (ENDED.has(run.state)) clearInterval(this.pollTimer);
      this.renderRun();
      if (this.logOpen) await this.catchUpLog();
    } catch {
      if (!this.closed && !this.run) this.body.replaceChildren(h('p', { class: 'pub-problem', role: 'alert' }, m.publish_quick_load_failed()));
    }
  }

  private async catchUpLog(): Promise<void> {
    const runId = this.runId;
    if (!runId || this.catchingUp) return;
    this.catchingUp = true;
    try {
      const page = await this.d.client.publishRunLog(runId, this.logNext);
      if (this.closed || runId !== this.runId || page.next <= this.logNext) return;
      this.logLines.push(...page.lines);
      this.logNext = page.next;
      this.renderLog();
    } catch {
      // The log is read again at the next change of the run.
    } finally {
      this.catchingUp = false;
    }
  }

  // ------------------------------------------------------------ rendering

  private renderRun(): void {
    const run = this.run!;
    const going = !ENDED.has(run.state);
    const state = h('p', { class: 'pub-quick__status', 'data-state': run.state, role: 'status' },
      going ? h('span', { class: 'pub-spinner', 'aria-hidden': 'true' }) : null,
      h('strong', { class: 'pub-quick__state' }, runStateText(run.state)));
    const steps = h('ol', { class: 'pub-quick__steps' }, ...run.steps.map((step) => h('li', { class: 'pub-quick__step', 'data-status': step.state },
      h('span', { class: 'pub-quick__step-title' }, stepTitle(step.kind, step.key)),
      h('span', { class: 'pub-quick__step-state' }, stepStateText(step.state)))));
    const log = h('details', { class: 'pub-quick__log' }, h('summary', {}, m.publish_quick_log()), h('pre', {})) as HTMLDetailsElement;
    log.open = this.logOpen;
    log.addEventListener('toggle', () => {
      this.logOpen = log.open;
      if (log.open) void this.catchUpLog();
    });
    const openRun = h('button', { type: 'button', class: 'cai-button' }, m.publish_quick_open_run());
    openRun.addEventListener('click', () => {
      const runId = this.runId!;
      this.close();
      this.d.go(`#/publish/runs/${encodeURIComponent(runId)}`);
    });
    this.body.replaceChildren(state, steps, log, h('div', { class: 'pub-quick__actions' }, openRun));
    this.renderLog();
  }

  private renderLog(): void {
    const pre = this.body.querySelector<HTMLElement>('.pub-quick__log pre'); // i18n-ignore: a selector
    if (!pre) return;
    pre.textContent = this.logLines.length ? this.logLines.join('\n') : m.publish_run_log_empty();
    pre.scrollTop = pre.scrollHeight;
  }
}

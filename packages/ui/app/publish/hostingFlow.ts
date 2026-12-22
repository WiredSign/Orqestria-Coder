/**
 * Publishing a version to an Orqestria server (plan step A3), inside the Orqestria server panel.
 *
 * 1. The project is checked against what an Orqestria server runs, and the version is prepared;
 *    while the project is still being read, the page asks again.
 * 2. What would block it is named, or what the person approves is shown plainly: where (the
 *    project's server or a new one), which version, its port and health check, and what happens.
 * 3. After the approval the version is handed over; an upload cut short is sent again with the
 *    same approval. From then on the page only follows what orqestria.com reports: the steps done,
 *    the one going on, and where it stopped and why.
 */
import { m } from '@orqestria/i18n';
import { ApiError, type HostingOperationView, type HostingReleaseDraftView, type HostingTargetView, type OrqestriaClient } from '../../src/client/api';
import { h } from '../../src/dom';
import { noticeText } from './texts';

export interface ReleaseFlowDeps {
  client: OrqestriaClient;
  projectId: string;
  /** The project's server, or null for a new one. */
  target: HostingTargetView | null;
  /** Waits between two looks; a test passes one that does not. */
  wait: (ms: number) => Promise<void>;
  /** The release ended well, or the person went back: the panel shows the servers again. */
  done: () => void;
}

const LOOK_MS = 3000;
/** Reading a project takes minutes at most; after this many looks the person is asked to try again. */
const MAX_READS = 120;
/** Reads of an operation that fail one after another before the page stops looking and offers to look again. */
const MAX_FAILED_LOOKS = 10;
/** Refusals that make the draft unusable: anything else sends the same approved version again (its operation is the same). */
const STALE = new Set(['approval_changed', 'release_unknown', 'release_blocked']);
/** Reasons a switch-back was started for that a public check found, after the install itself went through. */
const CHECK_REASONS = new Set(['release_unhealthy', 'release_mismatch']);

/** The steps of a release, in order, as orqestria.com names them (orqestria-account docs/api/hosting-v1.md). */
const MACHINE_STEPS = ['reserve_name', 'create_machine', 'verify_isolation', 'verify_identity', 'verify_dns', 'verify_tls'] as const;
const RELEASE_STEPS = ['deploy_release', 'verify_release', 'release_live'] as const;
const RESTORE_STEPS = ['restore_release', 'verify_restore'] as const;
type Step = (typeof MACHINE_STEPS)[number] | (typeof RELEASE_STEPS)[number] | (typeof RESTORE_STEPS)[number];

const STEP_TEXT: Record<Step, () => string> = {
  reserve_name: () => m.publish_hosting_progress_reserve_name(),
  create_machine: () => m.publish_hosting_progress_create_machine(),
  verify_isolation: () => m.publish_hosting_progress_verify_isolation(),
  verify_identity: () => m.publish_hosting_progress_verify_identity(),
  verify_dns: () => m.publish_hosting_progress_verify_dns(),
  verify_tls: () => m.publish_hosting_progress_verify_tls(),
  deploy_release: () => m.publish_hosting_progress_deploy_release(),
  verify_release: () => m.publish_hosting_progress_verify_release(),
  release_live: () => m.publish_hosting_progress_release_live(),
  restore_release: () => m.publish_hosting_progress_restore_release(),
  verify_restore: () => m.publish_hosting_progress_verify_restore(),
};

/** Why a step waits or stopped, by the code orqestria.com gives. */
const ERROR_TEXT: Record<string, () => string> = {
  provider_timeout: () => m.publish_hosting_error_provider_timeout(),
  provider_unavailable: () => m.publish_hosting_error_provider_unavailable(),
  provider_refused: () => m.publish_hosting_error_provider_refused(),
  isolation_pending: () => m.publish_hosting_error_isolation_pending(),
  isolation_failed: () => m.publish_hosting_error_isolation_failed(),
  host_unreachable: () => m.publish_hosting_error_host_unreachable(),
  host_identity_mismatch: () => m.publish_hosting_error_host_identity_mismatch(),
  dns_mismatch: () => m.publish_hosting_error_dns_mismatch(),
  tls_invalid: () => m.publish_hosting_error_tls_invalid(),
  deploy_failed: () => m.publish_hosting_error_deploy_failed(),
  release_mismatch: () => m.publish_hosting_error_release_mismatch(),
  release_unhealthy: () => m.publish_hosting_error_release_unhealthy(),
  restore_failed: () => m.publish_hosting_error_restore_failed(),
  runner_timeout: () => m.publish_hosting_error_runner_timeout(),
  runner_unavailable: () => m.publish_hosting_error_runner_unavailable(),
  artifact_expired: () => m.publish_hosting_error_artifact_expired(),
  artifact_unavailable: () => m.publish_hosting_error_artifact_unavailable(),
  machine_not_ready: () => m.publish_hosting_error_machine_not_ready(),
  payment_locked: () => m.publish_hosting_error_payment_locked(),
  admin_locked: () => m.publish_hosting_error_admin_locked(),
  forbidden: () => m.publish_hosting_error_forbidden(),
  internal_error: () => m.publish_hosting_error_internal_error(),
};

const errorText = (code: string): string => (Object.hasOwn(ERROR_TEXT, code) ? ERROR_TEXT[code]!() : m.publish_hosting_error_other({ code }));
const messageOf = (error: unknown): string => (error instanceof Error && error.message ? error.message : m.publish_hosting_failed());
const reasonOf = (error: unknown): string | undefined => (error instanceof ApiError ? (error.details as { reason?: string } | null)?.reason : undefined);
const finished = (operation: HostingOperationView): boolean => ['succeeded', 'failed', 'cancelled'].includes(operation.status);
const status = (text: string): HTMLElement => h('p', { class: 'pub-hosting__lead', role: 'status' }, text);
const problem = (text: string): HTMLElement => h('p', { class: 'pub-problem', role: 'alert' }, text);

export class HostingReleaseFlow {
  readonly el = h('div', { class: 'pub-hosting__flow' });
  private readonly d: ReleaseFlowDeps;
  private stopped = false;
  /** The page is not shown: no looks until it is again. */
  private paused = false;
  /** The operation being followed, and whether a loop looks at it now. */
  private following: { kind: 'create' | 'deploy'; operation: HostingOperationView } | null = null;
  private looking = false;

  constructor(d: ReleaseFlowDeps) {
    this.d = d;
  }

  /** Prepares the version and shows what there is to approve. */
  async start(): Promise<void> {
    this.show(status(m.publish_hosting_checking()));
    for (let reads = 0; reads < MAX_READS && !this.stopped; reads += 1) {
      let prepared;
      try {
        prepared = await this.d.client.hostingPrepareRelease(this.d.projectId, this.d.target?.targetId ?? null);
      } catch (error) {
        return this.show(problem(messageOf(error)), this.actions(this.button(m.publish_hosting_again(), () => void this.start(), true), this.back()));
      }
      if (prepared.state === 'ready') return this.review(prepared.draft);
      this.show(status(m.publish_hosting_reading()));
      await this.d.wait(LOOK_MS);
    }
    if (!this.stopped) this.show(problem(m.publish_hosting_failed()), this.actions(this.button(m.publish_hosting_again(), () => void this.start(), true), this.back()));
  }

  stop(): void {
    this.stopped = true;
  }

  /** The page went out of view: looking waits. */
  pause(): void {
    this.paused = true;
  }

  /** The page is shown again: an operation still under way is followed again. */
  resume(): void {
    this.paused = false;
    if (this.following && !this.looking && !finished(this.following.operation)) void this.follow(this.following.kind, this.following.operation);
  }

  private review(draft: HostingReleaseDraftView): void {
    if (draft.blockers.length > 0 || draft.approvalDigest === null) {
      return this.show(
        h('h3', { class: 'pub-hosting__flow-title' }, m.publish_hosting_blocked_title()),
        h('ul', { class: 'pub-hosting__blockers' }, ...draft.blockers.map((notice) => h('li', {}, noticeText(notice.code, notice.params ?? {})))),
        this.actions(this.back()),
      );
    }
    const where = this.d.target?.hostname ?? (this.d.target ? m.publish_hosting_unnamed() : m.publish_hosting_summary_new_server());
    const row = (label: string, value: Node | string): Node[] => [h('dt', {}, label), h('dd', {}, value)];
    const summary = h('div', { class: 'pub-hosting__summary' },
      h('dl', {},
        ...row(m.publish_hosting_summary_where(), where),
        ...row(m.publish_hosting_summary_version(), h('code', {}, draft.revision.sha.slice(0, 7))),
        ...(draft.settings ? [...row(m.publish_hosting_summary_port(), String(draft.settings.port)), ...row(m.publish_hosting_summary_health(), h('code', {}, draft.settings.healthPath))] : [])),
      h('p', {}, draft.kind === 'create' ? m.publish_hosting_summary_create_body() : m.publish_hosting_summary_deploy_body()),
      ...(draft.warnings.length > 0
        ? [h('p', { class: 'pub-hosting__warnings-title' }, m.publish_hosting_summary_warnings()),
          h('ul', { class: 'pub-hosting__warnings' }, ...draft.warnings.map((notice) => h('li', {}, noticeText(notice.code, notice.params ?? {}))))]
        : []));
    const approve = this.button(m.publish_hosting_approve(), () => void this.submit(draft), true);
    this.show(summary, this.actions(approve, this.back()));
  }

  private async submit(draft: HostingReleaseDraftView): Promise<void> {
    this.show(status(m.publish_hosting_sending()));
    let operation: HostingOperationView;
    try {
      operation = await this.d.client.hostingSubmitRelease(draft.draftId, draft.approvalDigest!);
    } catch (error) {
      if (this.stopped) return;
      // Unless the draft itself is no longer good, the same approved version goes again to the same operation:
      // a new draft would start a second one.
      const again = STALE.has(reasonOf(error) ?? '')
        ? this.button(m.publish_hosting_again(), () => void this.start(), true)
        : this.button(m.publish_hosting_resend(), () => void this.submit(draft), true);
      return this.show(problem(messageOf(error)), this.actions(again, this.back()));
    }
    await this.follow(draft.kind, operation);
  }

  /**
   * Shows what orqestria.com reports until the operation ends, while the page is shown. Reads that
   * keep failing end the looking, with a way to look again.
   */
  private async follow(kind: 'create' | 'deploy', first: HostingOperationView): Promise<void> {
    this.following = { kind, operation: first };
    this.looking = true;
    let operation = first;
    let failed = 0;
    try {
      while (!this.stopped && !this.paused) {
        this.show(this.progress(kind, operation));
        if (finished(operation)) break;
        await this.d.wait(LOOK_MS);
        // Taken off the page: looking waits until the panel is shown again (resume).
        if (!this.el.isConnected) this.paused = true;
        if (this.stopped || this.paused) return;
        try {
          operation = await this.d.client.hostingOperation(this.d.projectId, operation.operationId);
          this.following = { kind, operation };
          failed = 0;
        } catch (error) {
          failed += 1;
          if (failed >= MAX_FAILED_LOOKS) {
            const again = this.button(m.publish_hosting_check_again(), () => void this.follow(kind, operation), true);
            return this.show(this.progress(kind, operation), problem(messageOf(error)), this.actions(again, this.back()));
          }
          this.show(this.progress(kind, operation), problem(messageOf(error)));
        }
      }
    } finally {
      this.looking = false;
    }
    if (this.stopped || this.paused) return;
    if (operation.status === 'succeeded') return this.d.done();
    this.show(this.progress(kind, operation), this.actions(this.button(m.publish_hosting_again(), () => void this.start(), true), this.back()));
  }

  /** The steps as a list (done, now, stopped, still to come), and the reason when there is one. */
  private progress(kind: 'create' | 'deploy', operation: HostingOperationView): HTMLElement {
    if ((RESTORE_STEPS as readonly string[]).includes(operation.step ?? '')) return this.switchingBack(kind, operation);
    const steps: Step[] = [...(kind === 'create' ? MACHINE_STEPS : []), ...RELEASE_STEPS];
    // A machine that is ready waits for its release: the install is the step to come.
    const at = operation.step === 'machine_ready' ? steps.indexOf('deploy_release') - 0.5 : steps.indexOf((operation.step ?? '') as Step);
    const state = (index: number): string => {
      if (operation.status === 'succeeded') return 'done';
      if (index < at) return 'done';
      if (index === at) return operation.status === 'failed' || operation.status === 'cancelled' ? 'failed' : 'now';
      return 'todo';
    };
    const list = h('ol', { class: 'pub-hosting__progress' }, ...steps.map((step, index) => h('li', { 'data-state': state(index) }, STEP_TEXT[step]())));
    const stopped = operation.status === 'failed' || operation.status === 'cancelled';
    return this.tracking(stopped ? m.publish_hosting_progress_stopped() : m.publish_hosting_progress_title(), list, this.reason(operation));
  }

  /**
   * A new version that is being taken back, or was: where it failed (the install, or the check of
   * the live address), and the switch back to the previous version. The reason is why it failed.
   */
  private switchingBack(kind: 'create' | 'deploy', operation: HostingOperationView): HTMLElement {
    const atCheck = CHECK_REASONS.has(operation.errorCode ?? '');
    const ended = finished(operation);
    const restoreFailed = operation.errorCode === 'restore_failed';
    const item = (step: Step, state: string): HTMLElement => h('li', { 'data-state': state }, STEP_TEXT[step]());
    const list = h('ol', { class: 'pub-hosting__progress' },
      ...(kind === 'create' ? MACHINE_STEPS.map((step) => item(step, 'done')) : []),
      item('deploy_release', atCheck ? 'done' : 'failed'),
      item('verify_release', atCheck ? 'failed' : 'todo'),
      item('restore_release', !ended ? 'now' : restoreFailed ? 'failed' : 'done'));
    const title = !ended ? m.publish_hosting_progress_title() : restoreFailed ? m.publish_hosting_progress_stopped() : m.publish_hosting_progress_rolled_back();
    return this.tracking(title, list, this.reason(operation));
  }

  private tracking(title: string, list: HTMLElement, reason: HTMLElement | null): HTMLElement {
    return h('div', { class: 'pub-hosting__tracking' }, h('h3', { class: 'pub-hosting__flow-title' }, title), list, ...(reason ? [reason] : []));
  }

  private reason(operation: HostingOperationView): HTMLElement | null {
    if (operation.errorCode === null) return null;
    return finished(operation) ? problem(errorText(operation.errorCode))
      : h('p', { class: 'pub-hosting__lead', role: 'status' }, m.publish_hosting_retrying({ reason: errorText(operation.errorCode) }));
  }

  private show(...content: Node[]): void {
    if (!this.stopped) this.el.replaceChildren(...content);
  }

  private actions(...buttons: HTMLElement[]): HTMLElement {
    return h('div', { class: 'pub-hosting__actions' }, ...buttons);
  }

  private button(label: string, run: () => void, primary = false): HTMLButtonElement {
    const button = h('button', { type: 'button', class: primary ? 'cai-button cai-button--dark' : 'cai-button' }, label);
    button.addEventListener('click', () => {
      button.disabled = true;
      run();
    });
    return button;
  }

  private back(): HTMLButtonElement {
    return this.button(m.publish_hosting_back(), () => {
      this.stop();
      this.d.done();
    });
  }
}

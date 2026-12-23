/**
 * The Publish page's overview (design §9.2): one card per environment, Live first, then Test. A card
 * says where the app answers, its state as a word and a colour, the last publish (when, approved by
 * whom, which commit), and the domain and HTTPS each on a line of its own (D17). A run that is going
 * or waits for a decision comes first, with a link to the run view. Before anything is set up the
 * page shows one title, one sentence and Set Up Publishing.
 *
 * The card's actions that change something (Publish New Version, Roll Back…, Settings) are the
 * page's to carry out (`actions`); Open, Logs and Manage Domain are done here. Manage Domain opens the
 * domains of Live (M2), with Connect a Domain…; Test keeps its test address and says so. The Domain
 * line names the primary domain and its state, and the address is that domain once its HTTPS works
 * (M2-12). A domain change is never "the last publish" (Ruling 13): one that runs is a quiet line on the
 * Domain fact, one that failed is said there through the domain's last change.
 * Publish New Version and Roll Back… make a plan and show it in the page (`renderPlanPanel`):
 * nothing runs before Approve, and a second click while it starts is ignored. A plan a standing rule
 * covers (`coveredByRule`) starts at once instead, with no approval and no summary (Ruling 95).
 */
import { m } from '@orqestria/i18n';
import type { ProjectStatus, StatusTarget } from '../projectStatus/types';
import { statusIcon } from '../projectStatus/icons';
import { targetSummary } from '../projectStatus/model';
import { summaryLabel } from '../projectStatus/view';
import { ApiError, type GoLiveStatus, type OrqestriaClient } from '../../src/client/api';
import { h, icon } from '../../src/dom';
import { renderPlanSummary, versionNodes } from './planSummary';
import { bindingStateText, cardStateText, domainRunStateText, editsPublishSetup, momentText, noticeText, providerName, runStateText, tlsStateText, type CardState } from './texts';
import type { DeploymentPlan, DomainBindingView, DomainFacts, Environment, Json, PublishOverview, RunState, TargetView } from './types';

export interface OverviewActions {
  go: (hash: string) => void;
  /** Publish New Version: plan, show, approve, run. */
  publish?: (target: TargetView) => void;
  /** Roll Back…: the same with a rollback plan. */
  rollBack?: (target: TargetView) => void;
  /** Take Offline…: the same with a plan that deletes the site at the host. */
  takeDown?: (target: TargetView) => void;
  /** Settings: the target's values and standing rules. */
  settings?: (target: TargetView) => void;
  /** The one-time question's answer: automatic go-live on (Yes) or off (Not now). */
  goLive?: (on: boolean) => Promise<void>;
  /** Rules: the project's go-live rules document in the Knowledge Base. */
  rules?: (documentId: string) => void;
  /** Optional backend diagnostics, using the existing MCP installer. */
  supabase?: () => Promise<void>;
}

/** The environments in the order the cards show them. */
const ENVIRONMENTS: readonly Environment[] = ['live', 'test'];
const LINK_REL = 'noopener noreferrer'; // i18n-ignore: a link attribute

export const envName = (env: Environment): string => (env === 'live' ? m.publish_env_live() : m.publish_env_test());
const envHint = (env: Environment, target?: TargetView): string => (env === 'live' ? m.publish_env_live_hint() : target?.provider === 'ssh_docker' ? m.publish_ssh_test_public_hint() : m.publish_env_test_hint());

/**
 * The state of an environment's card (design §9.2): a set-up environment that was never published is
 * Ready (Ruling 91f), not "Not set up".
 */
export function cardState(target: TargetView | undefined): CardState {
  if (!target) return 'not_set_up';
  if (target.activeRun) return target.activeRun.state === 'needs_decision' ? 'needs_attention' : 'updating';
  if (stillOffline(target)) return 'offline';
  if (target.lastRun?.state === 'failed' || target.lastRun?.state === 'needs_decision') return 'needs_attention';
  // Published, but a check failed or a step after the release did not finish (Ruling 99, M2); a Test that
  // could only be checked through the host is as checked as it can be.
  if (target.lastRun?.state === 'partially_succeeded' && !checkedThroughHost(target.lastRun.verification)) return 'needs_attention';
  if (target.liveRelease) return 'live';
  return target.state === 'ready' ? 'ready' : 'not_set_up';
}

/** The site is down, and nothing was published or tried since: what the last publish came to is history then. */
function stillOffline(target: TargetView): boolean {
  return !!target.offline && (target.lastRun === null || target.lastRun.startedAt <= target.offline.at);
}

/** A run's checks passed, but only the host's own state could be read (`verifiedBy: 'provider'`, D29). */
function checkedThroughHost(verification: Json): boolean {
  return typeof verification === 'object' && verification !== null && !Array.isArray(verification) && verification.verifiedBy === 'provider' && verification.ok === true;
}

/** The address as a link target, only when it is an `https:` address (Ruling 91g); anything else is shown as text. */
export function httpsUrl(url: string | null | undefined): string | null {
  if (typeof url !== 'string' || url === '') return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** Verified file-host addresses and own-server Test releases can offer their configured HTTP link. */
export function publishedUrl(url: string | null | undefined, target: TargetView | null, verified: boolean): string | null {
  const secure = httpsUrl(url);
  const explicitHttp = target?.provider === 'sftp' || (target?.provider === 'ssh_docker' && target.environment === 'test');
  if (secure || !url || !verified || !explicitHttp) return secure;
  try { return new URL(url).protocol === 'http:' ? url : null; } catch { return null; }
}

function verifiedRelease(target: TargetView): boolean {
  const run = target.lastRun;
  const verification = run?.verification;
  return !!target.liveRelease && run?.releaseId === target.liveRelease.id && run.state === 'succeeded'
    && !!verification && typeof verification === 'object' && !Array.isArray(verification) && verification['ok'] === true;
}

/** The host of an address, for the sentence that names it. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function stateBadge(state: CardState): HTMLElement {
  return h('span', { class: 'pub-state', 'data-state': state }, cardStateText(state));
}

function button(label: string, onClick: () => void, tone: 'primary' | 'plain' = 'plain', iconName?: string): HTMLButtonElement {
  const el = h('button', { type: 'button', class: tone === 'primary' ? 'cai-button cai-button--dark' : 'cai-button' }, iconName ? icon(iconName) : null, label);
  el.addEventListener('click', onClick);
  return el;
}

function fact(cls: string, label: string, ...value: Array<Node | string>): HTMLElement {
  return h('div', { class: `pub-card__fact ${cls}` }, h('dt', {}, label), h('dd', {}, ...value));
}

/** The run that is going, or that waits for the person, shown before anything else on the card. */
function runNotice(target: TargetView): HTMLElement | null {
  const run = target.activeRun;
  if (run) {
    return h('p', { class: 'pub-card__run', 'data-state': run.state, role: 'status' },
      h('span', {}, run.kind === 'take_down' ? domainRunStateText(run.state) : runStateText(run.state)), ' ', h('a', { href: `#/publish/runs/${encodeURIComponent(run.id)}` }, m.publish_card_view_run()));
  }
  if (target.lastRun?.state === 'failed' && !stillOffline(target)) {
    return h('p', { class: 'pub-card__run', 'data-state': 'failed' },
      h('span', {}, m.publish_card_last_failed()), ' ', h('a', { href: `#/publish/runs/${encodeURIComponent(target.lastRun.id)}` }, m.publish_card_view_run()));
  }
  return null;
}

/** The states of a run that still goes on. */
const RUNNING: ReadonlySet<RunState> = new Set<RunState>(['running', 'verifying', 'needs_decision', 'cancel_requested', 'rolling_back']);

/**
 * The Domain fact (M2): the primary domain and its state, else the test address; a domain change that runs
 * is a quiet line with its run, one that failed is said through the domain's last change (Ruling 13).
 */
function domainFact(target: TargetView, primary: DomainBindingView | undefined, domains: readonly DomainBindingView[]): Array<Node | string> {
  const value: Array<Node | string> = [];
  if (primary) {
    const state = bindingStateText(primary);
    value.push(h('span', { class: 'pub-card__domain-name' }, primary.name), ' · ', h('span', { class: 'pub-domain-badge', 'data-tone': state.tone }, state.text));
  } else {
    value.push(m.publish_domain_test_address());
  }
  const run = target.domainRun ?? null;
  const failed = domains.find((domain) => domain.lastChange?.outcome === 'failed' && domain.activeRunId === null);
  if (run && RUNNING.has(run.state)) {
    // One that waits for the person says so (Minor 2); one that stops says that; one that goes on is quiet.
    const said = run.state === 'needs_decision' ? m.publish_domain_needs_decision()
      : run.state === 'running' || run.state === 'verifying' ? m.publish_domain_changing() : domainRunStateText(run.state);
    value.push(h('span', { class: 'pub-card__domain-run', role: 'status', 'data-state': run.state }, said, ' ', h('a', { href: `#/publish/runs/${encodeURIComponent(run.id)}` }, m.publish_card_view_run())));
  } else if (failed) {
    value.push(h('span', { class: 'pub-card__domain-run', 'data-state': 'failed' }, m.publish_domain_change_failed(), ' ',
      failed.lastRunId ? h('a', { href: `#/publish/runs/${encodeURIComponent(failed.lastRunId)}` }, m.publish_card_view_run()) : ''));
  }
  return value;
}

/** A card of an environment that has no target yet, or whose setup is not finished. */
function setupCard(env: Environment, target: TargetView | undefined, actions: OverviewActions): HTMLElement {
  const started = target !== undefined;
  const titleId = `pub-card-${env}-title`;
  return h('article', { class: 'pub-card pub-card--empty', 'data-env': env, 'aria-labelledby': titleId },
    h('header', { class: 'pub-card__head' },
      h('div', {}, h('h3', { id: titleId }, envName(env)), h('p', { class: 'pub-card__hint' }, envHint(env, target))),
      stateBadge('not_set_up')),
    h('p', { class: 'pub-card__text' }, started ? m.publish_card_setup_unfinished() : m.publish_card_not_set_up()),
    h('div', { class: 'pub-card__actions' },
      button(started ? m.publish_card_continue_setup() : m.publish_card_set_up(), () => actions.go(`#/publish/setup/${env}`), 'primary')));
}

function setUpCard(target: TargetView, actions: OverviewActions, domains: readonly DomainBindingView[], rulesId: string | null, status?: StatusTarget): HTMLElement {
  const env = target.environment;
  const state = cardState(target);
  const titleId = `pub-card-${env}-title`;
  const offline = target.offline ?? null;
  const primary = domains.find((domain) => domain.primary);
  // The address follows HTTPS (M2-12): the primary domain once its HTTPS works, before that the host's address.
  const url = !offline && primary?.tlsState === 'ok' ? `https://${primary.address}` : target.liveRelease?.url ?? null; // i18n-ignore: a URL scheme
  const verified = verifiedRelease(target);
  const link = publishedUrl(url, target, verified);
  const https = primary ? tlsStateText(primary.tlsState) : target.provider === 'ssh_docker'
    ? env === 'test' ? m.publish_ssh_test_http() : verified && httpsUrl(url) ? m.publish_domain_tls_ok() : m.publish_ssh_https_unverified()
    : m.publish_https_platform({ provider: providerName(target.provider) });
  const testUrl = target.liveRelease?.url ?? null;
  const last = target.lastPublish;
  const lastText = last === null
    ? m.publish_card_never()
    : last.approval === 'rule' ? m.publish_card_last_by_rule({ time: momentText(last.at) }) : last.approval === 'plan' ? m.publish_card_last_by_you({ time: momentText(last.at) }) : momentText(last.at);
  const version = last === null ? null : versionNodes(last.sha, last.subject);
  const domainNote = h('p', { class: 'pub-card__domain-note', role: 'status', hidden: true });
  const takeDownNote = h('p', { class: 'pub-card__domain-note', role: 'status', hidden: true });

  const items: HTMLElement[] = [];
  items.push(button(m.publish_action_publish_new(), () => actions.publish?.(target), 'primary', 'bx-rocket'));
  if (link) items.push(h('a', { class: 'cai-button', href: link, target: '_blank', rel: LINK_REL }, icon('bx-link-external'), m.common_open()));
  const lastRunId = target.lastRun?.id ?? target.lastPublish?.runId ?? null;
  if (lastRunId) items.push(button(m.publish_action_logs(), () => actions.go(`#/publish/runs/${encodeURIComponent(lastRunId)}`), 'plain', 'bx-list-ul'));
  items.push(button(m.publish_action_manage_domain(), () => {
    // Live has its domains (M2-1); Test keeps its test address, and says so.
    if (env === 'live') return actions.go(`#/publish/domains/target/${encodeURIComponent(target.id)}`);
    domainNote.hidden = !domainNote.hidden;
    domainNote.textContent = `${testUrl ? m.publish_domain_note({ host: hostOf(testUrl) }) : m.publish_domain_none()} ${m.publish_domain_live_only_note()}`;
  }, 'plain', 'bx-globe'));
  items.push(button(m.publish_action_settings(), () => actions.settings?.(target), 'plain', 'bx-cog'));
  // The go-live rules are the project's, so Live, where they act, shows them.
  if (env === 'live' && rulesId) items.push(button(m.publish_golive_rules(), () => actions.rules?.(rulesId), 'plain', 'bx-book-content'));
  // Only a host that can go back, and only once there is a version to go back from.
  if (target.rollback !== 'none' && target.lastPublish !== null) items.push(button(m.publish_action_roll_back(), () => actions.rollBack?.(target), 'plain', 'bx-undo'));
  if (target.liveRelease) items.push(button(m.publish_action_take_down(), () => {
    const refusal = target.takeDownRefusal ?? null;
    if (refusal === null) return actions.takeDown?.(target);
    takeDownNote.hidden = !takeDownNote.hidden;
    takeDownNote.textContent = noticeText(refusal, {});
  }, 'plain', 'bx-power-off'));

  return h('article', { class: 'pub-card', 'data-env': env, 'data-state': state, 'aria-labelledby': titleId },
    runNotice(target),
    h('header', { class: 'pub-card__head' },
      h('div', {}, h('h3', { id: titleId }, envName(env)), h('p', { class: 'pub-card__hint' }, envHint(env, target))),
      stateBadge(state)),
    offline ? h('p', { class: 'pub-card__text pub-card__offline' }, (offline.reason === 'gone' ? m.publish_offline_gone : m.publish_offline_taken_down)({ time: momentText(offline.at) })) : null,
    h('dl', { class: 'pub-card__facts' },
      offline ? null : fact('pub-card__address', m.publish_card_address(), link ? h('a', { href: link, target: '_blank', rel: LINK_REL }, link) : url ?? m.publish_card_no_address()),
      offline ? null : fact('pub-card__last', m.publish_card_last_publish(), lastText),
      version ? fact('pub-card__version-row', m.publish_card_version(), h('span', { class: 'pub-card__version' }, ...version)) : null,
      offline && !primary ? null : fact('pub-card__domain', m.publish_card_domain(), ...domainFact(target, primary, domains)),
      offline ? null : fact('pub-card__https', m.publish_card_https(), https)),
    domainNote,
    takeDownNote,
    h('div', { class: 'pub-card__actions' }, ...items),
    h('div', { class: 'pub-status', 'data-status-target': target.id },
      h('span', { 'data-state': status ? targetSummary(status) : 'unavailable' }, status ? summaryLabel(targetSummary(status)) : m.status_summary_unavailable()),
      h('a', { href: `#/project-status/${encodeURIComponent(target.id)}` }, statusIcon('bx-pulse'), m.status_title())));
}

/**
 * The one-time question after the first Live publish (go-live design §3.1): may finished work go live
 * on its own, by the project's rules. Either answer is kept; Settings changes it later.
 */
function goLiveQuestion(status: GoLiveStatus, actions: OverviewActions): HTMLElement {
  const titleId = 'pub-golive-title';
  const answer = (on: boolean) => () => {
    for (const each of buttons) each.disabled = true;
    void (actions.goLive?.(on) ?? Promise.resolve()).finally(() => {
      for (const each of buttons) each.disabled = false;
    });
  };
  const buttons = [button(m.publish_golive_yes(), answer(true), 'primary', 'bx-check'), button(m.publish_golive_not_now(), answer(false))];
  return h('article', { class: 'pub-golive', 'aria-labelledby': titleId },
    h('h3', { id: titleId }, m.publish_golive_question()),
    h('p', { class: 'pub-golive__hint' }, m.publish_golive_hint()),
    status.testAccessKey ? h('p', { class: 'pub-golive__hint' }, m.publish_golive_test_access_key()) : null,
    h('div', { class: 'pub-golive__actions' }, ...buttons));
}

/** The overview of a project: the empty state, or a card per environment, under the go-live question while it is open. */
export function renderOverview(overview: PublishOverview, actions: OverviewActions, goLive: GoLiveStatus | null = null, status: ProjectStatus | null = null): HTMLElement {
  const withBackend = (content: HTMLElement): HTMLElement => {
    if (!actions.supabase) return content;
    const connect = h('button', { type: 'button', class: 'cai-button', 'data-supabase-connect': '' }, m.publish_supabase_connect());
    connect.addEventListener('click', async () => {
      if (connect.disabled) return;
      connect.disabled = true;
      try { await actions.supabase!(); } finally { connect.disabled = false; }
    });
    return h('div', { class: 'pub-overview' }, content,
      h('section', { class: 'pub-panel pub-supabase', 'aria-labelledby': 'pub-supabase-title' },
        h('h2', { id: 'pub-supabase-title' }, m.publish_supabase_title()), h('p', {}, m.publish_supabase_body()),
        h('div', { class: 'pub-supabase__actions' }, connect,
          h('a', { href: 'https://supabase.com/docs/guides/deployment', target: '_blank', rel: LINK_REL }, m.publish_supabase_deploy_guide()))));
  };
  const targets = overview.targets;
  if (targets.length === 0) {
    const setUp = button(m.publish_setup_button(), () => actions.go('#/publish/setup/live'), 'primary', 'bx-rocket');
    return withBackend(h('section', { class: 'pub-empty' },
      h('div', { class: 'pub-empty__icon', 'aria-hidden': 'true' }, icon('bx-rocket')),
      h('h2', {}, m.publish_empty_title()),
      h('p', {}, m.publish_empty_body()),
      setUp));
  }
  const cards = ENVIRONMENTS.map((env) => {
    // One component per environment in M1: the first target of the environment is its card.
    const target = targets.find((candidate) => candidate.environment === env);
    const ready = target !== undefined && (target.state === 'ready' || target.liveRelease !== null || target.lastRun !== null);
    return ready ? setUpCard(target, actions, (overview.domains ?? []).filter((domain) => domain.targetId === target.id), goLive?.documentId ?? null, status?.targets.find((item) => item.id === target.id)) : setupCard(env, target, actions);
  });
  const section = h('section', { class: 'pub-cards', 'aria-label': m.publish_cards_label() }, ...cards);
  return withBackend(goLive?.state === 'unanswered' ? h('div', { class: 'pub-overview' }, goLiveQuestion(goLive, actions), section) : section);
}

/** Snapshot polling only touches the status text; publish forms and buttons keep their state. */
export function updateOverviewStatus(root: HTMLElement, status: ProjectStatus | null, failed = false): void {
  for (const row of root.querySelectorAll<HTMLElement>('.pub-status[data-status-target]')) {
    const target = status?.targets.find((item) => item.id === row.dataset.statusTarget);
    const label = row.querySelector<HTMLElement>('span');
    if (!label) continue;
    const summary = target ? targetSummary(target) : 'unavailable';
    label.dataset.state = failed ? 'attention' : summary;
    label.textContent = failed ? m.status_read_failed_short() : summaryLabel(summary);
  }
}

// ------------------------------------------------------------------ a plan, approved and started

export interface PlanPanel {
  client: OrqestriaClient;
  /** The target the plan is for, when the page knows it (its account is named in the plan). */
  target: TargetView | null;
  environment: Environment;
  /** `dns`: a domain plan (M2), titled and approved in its own words (`title`, `primaryLabel`), never as a publish. */
  kind: 'publish' | 'rollback' | 'dns' | 'take_down';
  /** Makes the plan: `createPublishPlan(targetId, 'publish')`, `createPublishRollbackPlan(runId)` or `createDomainPlan(bindingId, action)`. */
  make: () => Promise<DeploymentPlan>;
  go: (hash: string) => void;
  onCancel: () => void;
  /** A domain plan's title and approve label. */
  title?: string;
  primaryLabel?: string;
  /** A domain plan's domain as detection found it: its email records are listed as lines that stay. */
  facts?: DomainFacts | null;
  /** Where a blocker's Edit or Reconnect leads (default: the setup of the environment). */
  onBlockerEdit?: () => void;
}

const refusalOf = (error: unknown): unknown =>
  error instanceof ApiError && typeof error.details === 'object' && error.details !== null ? (error.details as { reason?: unknown }).reason : undefined;

/**
 * Makes a plan and shows it in `root` for approval (design §6.1). Approve approves exactly that plan
 * (its hash) and starts it; the run view opens. A plan that changed or ran out before the approval is
 * made again and shown with a notice: it is never approved by itself. The Idempotency-Key of the
 * start (api.ts) makes a repeated start the same run.
 */
export async function renderPlanPanel(root: HTMLElement, panel: PlanPanel): Promise<void> {
  const title = panel.title ?? (panel.kind === 'take_down' ? m.publish_plan_panel_take_down({ environment: envName(panel.environment) }) : panel.kind === 'rollback' ? m.publish_plan_panel_rollback({ environment: envName(panel.environment) }) : m.publish_plan_panel_publish({ environment: envName(panel.environment) }));
  const heading = h('h2', { id: 'pub-panel-title', tabindex: '-1' }, title);
  const slot = h('div', { class: 'pub-panel__plan' }, h('p', { class: 'pub-working', role: 'status' }, h('span', { class: 'pub-spinner', 'aria-hidden': 'true' }), m.publish_plan_making()));
  root.replaceChildren(h('section', { class: 'pub-panel', 'aria-labelledby': 'pub-panel-title' }, heading, slot));
  heading.focus();

  const show = async (shown: string | null): Promise<void> => {
    let notice = shown;
    let plan: DeploymentPlan;
    try {
      plan = await panel.make();
    } catch (error) {
      const back = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
      back.addEventListener('click', panel.onCancel);
      slot.replaceChildren(h('p', { class: 'pub-problem', role: 'alert' }, error instanceof Error ? error.message : String(error)), back);
      return;
    }
    // A standing rule covers it (Ruling 95): it starts at once, without the approval and without the summary.
    // A start the rule no longer covers (it ran out meanwhile) shows the plan for approval, with the reason.
    if (panel.kind === 'publish' && plan.coveredByRule) {
      try {
        const run = await panel.client.startPublishRun(plan.id, plan.planHash);
        panel.go(`#/publish/runs/${encodeURIComponent(run.id)}`);
        return;
      } catch (error) {
        notice = error instanceof Error ? error.message : String(error);
      }
    }
    const primaryLabel = panel.primaryLabel ?? (panel.kind === 'take_down' ? m.publish_approve_take_down() : panel.kind === 'rollback' ? m.publish_approve_rollback() : panel.environment === 'live' ? m.publish_approve_live() : m.publish_approve_test());
    // Approved in this panel already: a retry (the start's answer was lost) only starts it again, and the
    // start's Idempotency-Key gives back the same run (Ruling 91c).
    let approved = false;
    slot.replaceChildren(renderPlanSummary(plan, {
      primaryLabel,
      account: panel.target?.account?.name ?? null,
      ...(panel.target ? { provider: panel.target.provider } : {}),
      environment: panel.environment,
      notice,
      facts: panel.facts ?? null,
      onCancel: panel.onCancel,
      // Add Value and Sign In Again open the setup of the environment; a host that could not be asked is asked again.
      onBlockerAction: (kind, code) => {
        if (kind === 'retry') void show(null);
        else if (panel.onBlockerEdit && kind === 'edit' && !editsPublishSetup(code)) panel.onBlockerEdit();
        else panel.go(`#/publish/setup/${panel.environment}`);
      },
      onApprove: async () => {
        if (!approved) {
          try {
            await panel.client.approvePublishPlan(plan.id, plan.planHash);
          } catch (error) {
            const reason = refusalOf(error);
            if (reason === 'plan_changed' || reason === 'plan_expired') {
              // A domain or take-down plan is no publish: its notice names none.
              const dns = panel.kind === 'dns' || panel.kind === 'take_down';
              await show(reason === 'plan_expired' ? (dns ? m.publish_domain_plan_expired() : m.publish_wizard_plan_expired()) : (dns ? m.publish_domain_plan_changed() : m.publish_wizard_plan_changed()));
              return;
            }
            throw error;
          }
          approved = true;
        }
        const run = await panel.client.startPublishRun(plan.id, plan.planHash);
        panel.go(`#/publish/runs/${encodeURIComponent(run.id)}`);
      },
    }));
  };
  await show(null);
}

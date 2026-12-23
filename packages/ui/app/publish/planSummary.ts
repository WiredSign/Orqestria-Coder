/**
 * What a plan will do, as the person approves it (design §6.1): the account, the environment, the
 * version (short SHA and subject), each resource change marked paid or free, each cost line, the
 * warnings and the blockers, the downtime, what the database gets, and what can be rolled back. A
 * provider that also publishes by itself on a push (`provider_deploys_on_push`) is said first and
 * plainly. A blocker turns the primary off, and carries the one thing to do about it (Ruling 94).
 *
 * The primary runs `onApprove` once: a second click while it runs is ignored, and a failure is said
 * in the summary (its text, never a code) with the button usable again. It is a click only: no
 * keyboard shortcut (Return) approves a plan (Ruling 90).
 *
 * A domain plan (`kind: 'dns'`, M2) publishes nothing: it has no version, no downtime, no database and
 * no "going back" line, and its blockers say it cannot run (not "before you can publish"). Its DNS
 * changes are shown as the domain's DNS table (dnsTable.ts), with the email records as lines that stay
 * when the page passes the domain's facts.
 */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError } from '../../src/client/api';
import { h, icon } from '../../src/dom';
import { changesOf, renderDnsTable } from './dnsTable';
import { sshOperationLabel } from './sshPermissions';
import { blockerAction, costText, downtimeText, effectText, migrationText, noticeText, paidText, resourceText, rollbackText, stepTitle, type ActionKind } from './texts';
import type { DeploymentPlan, DomainFacts, Environment, Json, PlanNotice, ProviderKind } from './types';

export interface PlanSummaryOptions {
  primaryLabel: string;
  onApprove: () => Promise<void>;
  onCancel: () => void;
  /** The label of the button that leaves the plan; Cancel by default. */
  cancelLabel?: string;
  /** The account the plan publishes with, by name, when the page knows it. */
  account?: string | null;
  provider?: ProviderKind;
  environment?: Environment;
  /** A short line above the plan (the plan changed since the person saw it). */
  notice?: string | null;
  /**
   * What a blocker's one action does (Ruling 94, texts.ts blockerAction): `reconnect` and `edit` open
   * the setup of the environment, `retry` makes the plan again. Without it, blockers carry no action.
   */
  onBlockerAction?: (kind: ActionKind, code: string) => void;
  /** A project-file fix is offered only when the page can really open the team's request. */
  onFixWithTeam?: (code: string) => void;
  /** A domain plan's domain, as detection found it: its email records are listed under the DNS changes as lines that stay. */
  facts?: DomainFacts | null;
  /**
   * The summary sits in a dialog whose own confirm approves the plan (Disconnect…, Ruling 17): it has no
   * buttons of its own then, and `onApprove` and `onCancel` are not used.
   */
  embedded?: boolean;
}

const PUSH = 'provider_deploys_on_push';
const OPERATION_FIELDS: Record<string, string[]> = {
  'server.inspect': [], 'app.logs': [], 'app.restart': [], 'app.remove': [], 'db.backup': [], 'db.drop': [],
  'release.cleanup': ['releaseIds'], 'files.delete': ['paths'], 'volume.delete': ['volume'],
  'db.read': ['table', 'columns', 'where', 'limit'], 'db.write': ['table', 'values', 'where', 'mode'],
  'db.delete': ['table', 'where'], 'db.schema': ['table', 'columns', 'action'], 'db.restore': ['restoreBackupId'],
};
function validOperationScope(plan: DeploymentPlan): boolean {
  const change = plan.resourceDiff.find((item) => item.item === 'ssh_operation');
  if (!change) return plan.sshOperation === undefined;
  const operation = plan.sshOperation;
  if (!operation || !Object.hasOwn(OPERATION_FIELDS, operation.operation) || change.name !== operation.operation || !operation.payload || typeof operation.payload !== 'object' || Array.isArray(operation.payload)) return false;
  const safe = (data: unknown, depth = 0): boolean => {
    if (depth > 4) return false;
    if (data === null || typeof data === 'string' || typeof data === 'boolean') return true;
    if (typeof data === 'number') return Number.isFinite(data);
    return !!data && typeof data === 'object' && Object.keys(data).length <= 100 && Object.entries(data).every(([key, item]) => !['__proto__', 'constructor', 'prototype'].includes(key) && safe(item, depth + 1));
  };
  return Object.keys(operation.payload).every((key) => OPERATION_FIELDS[operation.operation]!.includes(key)) && safe(operation.payload);
}

const errorText = (error: unknown): string => (error instanceof ApiError || error instanceof Error ? error.message : String(error));
const notice = (item: PlanNotice): HTMLElement => h('li', {}, noticeText(item.code, item.params ?? {}));

/** A blocker with the one thing to do about it, when there is one and the page can do it. */
function blocker(item: PlanNotice, options: PlanSummaryOptions): HTMLElement {
  const action = blockerAction(item.code, item.params ?? {});
  const apply = action?.kind === 'fix_with_team'
    ? options.onFixWithTeam && (() => options.onFixWithTeam!(item.code))
    : action && options.onBlockerAction && (() => options.onBlockerAction!(action.kind, item.code));
  const li = h('li', {}, h('span', {}, noticeText(item.code, item.params ?? {})));
  if (action && apply) {
    const fix = h('button', { type: 'button', class: 'cai-button pub-plan__fix' }, action.label);
    fix.addEventListener('click', apply);
    li.append(' ', fix);
  }
  return li;
}

/**
 * A version as the page shows it: the short SHA and the subject, or "An earlier version" when
 * Orqestria does not know its commit (a rollback to a release it did not make, Ruling 93).
 */
export function versionNodes(sha: string, subject: string | null | undefined): Array<Node | string> {
  if (sha === '') return [m.publish_version_earlier()];
  return [h('code', {}, sha.slice(0, 7)), subject ? ` ${subject}` : ''];
}

function fact(label: string, ...value: Array<Node | string>): HTMLElement {
  return h('div', { class: 'pub-plan__fact' }, h('dt', {}, label), h('dd', {}, ...value));
}

/** Human-readable exact scope, so approval is for a particular table, row filter, backup or path. */
function operationScope(plan: DeploymentPlan): HTMLElement | null {
  if (!plan.sshOperation || !validOperationScope(plan)) return null;
  const { operation, payload } = plan.sshOperation;
  const fields: Record<string, () => string> = {
    table: m.publish_ssh_scope_table, columns: m.publish_ssh_scope_columns, where: m.publish_ssh_scope_where,
    values: m.publish_ssh_scope_values, mode: m.publish_ssh_scope_mode, action: m.publish_ssh_scope_mode,
    restoreBackupId: m.publish_ssh_scope_backup, paths: m.publish_ssh_scope_paths, releaseIds: m.publish_ssh_scope_releases,
    volume: m.publish_ssh_scope_volume, limit: m.publish_ssh_scope_limit, backupRequired: m.publish_ssh_scope_backup_before,
  };
  const value = (data: Json): Node => {
    if (Array.isArray(data)) return h('ul', {}, ...data.map((item) => h('li', {}, value(item))));
    if (data && typeof data === 'object') return h('dl', {}, ...Object.entries(data).map(([name, item]) => fact(name, value(item))));
    if (data === null) return h('span', {}, m.publish_ssh_scope_empty());
    if (typeof data === 'boolean') return h('span', {}, data ? m.publish_ssh_scope_yes() : m.publish_ssh_scope_no());
    if (typeof data === 'number') return h('code', {}, new Intl.NumberFormat(getLocale(), { maximumSignificantDigits: 21 }).format(data));
    return h('code', {}, String(data));
  };
  const modes: Record<string, () => string> = { insert: m.publish_ssh_scope_insert, update: m.publish_ssh_scope_update, create_table: m.publish_ssh_scope_create_table, add_columns: m.publish_ssh_scope_add_columns };
  return h('section', { class: 'pub-plan__operation' }, h('h3', {}, m.publish_ssh_scope_title()), h('p', {}, sshOperationLabel(operation)),
    h('dl', { class: 'pub-plan__facts' }, ...Object.entries(payload).filter(([key]) => fields[key]).map(([key, data]) => fact(fields[key]!(), (key === 'mode' || key === 'action') && typeof data === 'string' && modes[data] ? modes[data]!() : value(data))),
      operation === 'db.read' && (!payload.where || (typeof payload.where === 'object' && Object.keys(payload.where).length === 0)) ? fact(m.publish_ssh_scope_where(), m.publish_ssh_scope_any_row()) : null,
      ['db.write', 'db.delete', 'db.schema', 'db.restore', 'db.drop'].includes(operation) ? fact(m.publish_ssh_scope_backup_before(), plan.steps.some((step) => step.key === 'ssh.backup') ? m.publish_ssh_scope_yes() : m.publish_ssh_scope_no()) : null));
}

export function renderPlanSummary(plan: DeploymentPlan, d: PlanSummaryOptions): HTMLElement {
  const validScope = validOperationScope(plan);
  const blocked = plan.blockers.length > 0 || !validScope;
  const onPush = [...plan.blockers, ...plan.warnings].filter((item) => item.code === PUSH);
  const warnings = plan.warnings.filter((item) => item.code !== PUSH);
  const blockers = plan.blockers.filter((item) => item.code !== PUSH);
  const env = d.environment === undefined ? null : d.environment === 'live' ? m.publish_env_live() : m.publish_env_test();
  // A domain plan publishes nothing (Ruling 13): no version, database or going-back line, and its own blocker words.
  const dns = plan.kind === 'dns';
  // Nor does a take-down: what it deletes and that it is for good are its changes and warnings.
  const takeDown = plan.kind === 'take_down';
  const setup = plan.kind === 'bootstrap' || plan.kind === 'settings';
  const changesOfDns = dns ? changesOf(plan.dnsDiff) : [];

  const error = h('p', { class: 'cai-error pub-plan__error', role: 'alert' });
  const cancel = h('button', { type: 'button', class: 'cai-button pub-plan__cancel' }, d.cancelLabel ?? m.common_cancel());
  cancel.addEventListener('click', () => d.onCancel());
  // An approval is a click (Ruling 90): this button is never the one Return takes.
  const approve = h('button', { type: 'button', class: 'cai-button cai-button--dark pub-plan__approve' }, d.primaryLabel);
  approve.disabled = blocked;
  let busy = false;
  approve.addEventListener('click', async () => {
    if (busy || blocked) return;
    busy = true;
    approve.disabled = true;
    approve.textContent = m.publish_approving();
    error.textContent = '';
    try {
      await d.onApprove();
    } catch (failure) {
      error.textContent = errorText(failure);
    } finally {
      busy = false;
      approve.disabled = blocked;
      approve.textContent = d.primaryLabel;
    }
  });

  const changes = plan.resourceDiff.length === 0
    ? h('p', { class: 'pub-muted' }, m.publish_plan_no_changes())
    : h('ul', { class: 'pub-plan__list' }, ...plan.resourceDiff.map((change) => h('li', { 'data-paid': change.paid ? 'true' : 'false' },
      h('span', {}, resourceText(change)), ' ', ['file_hosting', 'do_database'].includes(change.item) && !change.paid ? null
        : h('span', { class: `pub-mark pub-mark--${change.paid ? 'paid' : 'free'}` }, paidText(change.paid)))));
  const costs = plan.cost.length === 0
    ? h('p', { class: 'pub-muted' }, m.publish_plan_no_costs())
    : h('ul', { class: 'pub-plan__list' }, ...plan.cost.map((line) => h('li', {}, costText(line))));
  const steps = h('details', { class: 'pub-plan__steps' },
    h('summary', {}, m.publish_plan_steps()),
    h('ol', {}, ...plan.steps.map((step) => h('li', {}, h('span', {}, stepTitle(step.kind, step.key)), ' ', h('span', { class: 'pub-muted' }, `(${effectText(step.effect)})`)))));

  return h('section', { class: 'pub-plan', 'aria-label': m.publish_plan_label() },
    d.notice ? h('p', { class: 'pub-plan__notice', role: 'status' }, d.notice) : null,
    validScope ? null : h('p', { class: 'pub-problem', role: 'alert' }, m.publish_ssh_plan_unavailable()),
    onPush.length ? h('p', { class: 'pub-plan__push', role: 'note' }, icon('bx-error'), ' ', noticeText(PUSH, onPush[0]!.params ?? {})) : null,
    blockers.length ? h('div', { class: 'pub-plan__blockers' },
      h('h3', {}, setup ? m.publish_ssh_plan_blockers() : dns || takeDown ? m.publish_plan_blockers_dns() : m.publish_plan_blockers()),
      h('ul', {}, ...blockers.map((item) => blocker(item, d))),
      h('p', {}, setup ? m.publish_ssh_plan_blocked() : dns || takeDown ? m.publish_plan_blocked_hint_dns() : m.publish_plan_blocked_hint())) : null,
    h('dl', { class: 'pub-plan__facts' },
      setup || d.provider === 'ssh_docker' ? null : fact(m.publish_plan_account(), d.account ? d.account : m.publish_plan_account_unknown()),
      env ? fact(m.publish_plan_environment(), env) : null,
      dns || setup || takeDown ? null : fact(m.publish_card_version(), ...versionNodes(plan.sourceRevision.sha, plan.sourceRevision.subject))),
    operationScope(plan),
    h('h3', {}, m.publish_plan_changes()), dns && plan.resourceDiff.length === 0 && changesOfDns.length > 0 ? null : changes,
    changesOfDns.length ? renderDnsTable(changesOfDns, d.facts ?? null) : null,
    h('h3', {}, m.publish_plan_costs()), costs,
    warnings.length ? h('div', { class: 'pub-plan__warnings' }, h('h3', {}, m.publish_plan_warnings()), h('ul', {}, ...warnings.map(notice))) : null,
    // A domain plan has no downtime line either: "the old version answers" is a publish's, and what happens to the
    // address is the plan's own to say (Disconnect's primary note, I1).
    dns || setup || takeDown ? null : h('dl', { class: 'pub-plan__facts' },
      fact(m.publish_plan_downtime(), downtimeText(plan.downtime)),
      fact(m.publish_plan_database(), migrationText(plan.migrationPlan)),
      fact(m.publish_plan_rollback(), rollbackText(plan.rollbackPlan.capability))),
    steps,
    d.embedded ? null : error,
    d.embedded ? null : h('div', { class: 'pub-plan__actions' }, cancel, h('span', { class: 'pub-spacer' }), approve));
}

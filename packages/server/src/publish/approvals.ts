/**
 * What binds an approval to a plan, and when a standing rule may stand in for a click (design §6.2,
 * §6.3). Pure functions: no database, no clock of their own, no events. The engine looks the rows
 * up, recomputes the hash, asks the secrets and the store whatever it needs to, and passes the answers in.
 *
 * - `planHash` covers every field of a plan except its own bookkeeping (id, hash, state, expiry,
 *   creation time), plus the target's account, remote resource and region. A new field on a plan is
 *   therefore covered from the day it exists: changing any of them needs a new approval.
 * - Every comparison against a time fails closed: a date that cannot be read counts as expired, and
 *   an instant equal to the expiry is already past it.
 */
import { createHash } from 'node:crypto';
import type {
  CostLine,
  DeploymentApproval,
  DeploymentPlan,
  DeploymentRule,
  DeploymentTarget,
  PlanNotice,
} from './types.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * JSON with the keys of every object sorted, no whitespace and `undefined` left out, so two values
 * that mean the same thing write the same text. Follows `JSON.stringify` otherwise: `toJSON` is
 * honored, an `undefined` array element and a non-finite number become `null`, and a top-level
 * `undefined` gives `'null'`.
 */
export function canonicalJson(value: unknown): string {
  return write(value) ?? 'null';
}

function write(value: unknown): string | undefined {
  if (value !== null && typeof value === 'object' && 'toJSON' in value && typeof value.toJSON === 'function') {
    return write(value.toJSON());
  }
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => write(item) ?? 'null').join(',')}]`;
  const entries: string[] = [];
  for (const key of Object.keys(value).sort()) {
    const written = write((value as Record<string, unknown>)[key]);
    if (written !== undefined) entries.push(`${JSON.stringify(key)}:${written}`);
  }
  return `{${entries.join(',')}}`;
}

/** The plan fields that are the plan's own bookkeeping and so are not part of what is approved. */
const NOT_HASHED = ['id', 'planHash', 'state', 'expiresAt', 'createdAt'] as const;

/** SHA-256 (hex) of the plan as the person approved it, with the target's account, resource and region. */
export function planHash(
  plan: Omit<DeploymentPlan, 'id' | 'planHash' | 'state' | 'expiresAt' | 'createdAt'>,
  target: Pick<DeploymentTarget, 'accountRef' | 'remoteResourceId' | 'region'> & Partial<Pick<DeploymentTarget, 'id' | 'provider'>>,
): string {
  // Taken out by name rather than picked, so that a whole DeploymentPlan hashes like its stripped form.
  const fields: Record<string, unknown> = { ...plan };
  for (const key of NOT_HASHED) delete fields[key];
  const { accountRef, region } = target;
  // SSH's resource namespace is fixed before the first connection; recording it after preflight
  // must not change an approved hash. Other providers keep their existing remote-resource binding.
  const remoteResourceId = ['ssh_docker', 'sftp', 'do_app'].includes(target.provider ?? '') ? target.id : target.remoteResourceId;
  return createHash('sha256').update(canonicalJson({ plan: fields, target: { accountRef, remoteResourceId, region } })).digest('hex');
}

/** A plan lives 24 hours, or until the first of its quotes runs out, whichever comes first. */
export function planExpiry(createdAt: Date, quoteExpiries: Date[]): Date {
  return new Date(Math.min(createdAt.getTime() + DAY_MS, ...quoteExpiries.map((at) => at.getTime())));
}

/** True at the expiry instant and after it, and when the text is not a date at all. */
function isPast(iso: string, now: Date): boolean {
  return !(now.getTime() < Date.parse(iso));
}

/**
 * Whether an approval still stands for a plan about to start. `recomputedHash` is `planHash` computed
 * again from the rows as they are now. Quotes and prices are the engine's to check (it fetches them).
 * - `not_approved`: there is no approval, or it belongs to another plan.
 * - `plan_changed`: the plan or the approval no longer matches the hash computed now, or the plan
 *   belongs to another target than the one given.
 * - `plan_expired`: the plan or the approval has run out.
 */
export function checkApproval(input: {
  plan: DeploymentPlan;
  target: DeploymentTarget;
  approval: DeploymentApproval | null;
  now: Date;
  recomputedHash: string;
}): { ok: true } | { ok: false; reason: 'plan_changed' | 'plan_expired' | 'not_approved' } {
  const { plan, target, approval, now, recomputedHash } = input;
  if (!approval || approval.planId !== plan.id) return { ok: false, reason: 'not_approved' };
  if (plan.targetId !== target.id) return { ok: false, reason: 'plan_changed' };
  if (approval.planHash !== recomputedHash || plan.planHash !== recomputedHash) return { ok: false, reason: 'plan_changed' };
  if (isPast(plan.expiresAt, now) || isPast(approval.expiresAt, now)) return { ok: false, reason: 'plan_expired' };
  return { ok: true };
}

const NEVER_BY_RULE = new Set(['dns', 'paid', 'destructive']);

/**
 * The warnings a standing rule may start a plan past whatever the person has seen (Ruling 104): changes
 * that are not committed are not published, whoever starts it.
 */
const WARNINGS_A_RULE_MAY_START = new Set(['uncommitted_changes']);

/** A warning's code and details, so the same warning about something else (another project name) differs. */
function warningKey(warning: PlanNotice): string {
  return canonicalJson({ code: warning.code, params: warning.params ?? {} });
}

/**
 * What a cost line adds per month to a rule's monthly limit, or null when it cannot be told: an
 * amount that is not known, usage-based or billed elsewhere is over any limit, and so is another
 * currency. A yearly cost counts a twelfth; a one-off cost counts in full.
 */
function monthlyAmount(line: CostLine, currency: string): number | null {
  if (line.kind !== 'fixed' || line.currency !== currency) return null;
  return line.period === 'year' ? line.amount / 12 : line.amount;
}

/**
 * Whether a standing rule approves this plan without a click (design §6.3). Only a `publish` plan of
 * the rule's own target that adds no paid resource, has no dns or destructive effect and is not the
 * first Live run, and whose every warning the person has seen already (Ruling 108: one the last published
 * plan of the target carried, with the same details, or one of WARNINGS_A_RULE_MAY_START; the person does
 * not see a plan a rule starts, so a new warning such as a Vercel project that already exists makes it a
 * plan for a click); whose cost increase
 * (`costDelta`, the lines that are new or higher than before) fits the limit; and, when the rule asks
 * for it, whose commit already succeeded on Test.
 */
export function ruleCovers(input: RuleCheck): boolean {
  return ruleRefusal(input) === null;
}

export interface RuleCheck {
  rule: DeploymentRule;
  plan: DeploymentPlan;
  isFirstLiveRun: boolean;
  succeededOnTest: (sha: string) => boolean;
  costDelta: CostLine[];
  /** The warnings of the target's last published plan. */
  seenWarnings: readonly PlanNotice[];
  now: Date;
}

/**
 * Why a standing rule does not cover a plan, the first reason in ruleCovers' order, or null when it
 * covers it. `blocked` (the plan has a blocker) and `no_rule` (the target has no rule that stands) are
 * the engine's to say, as is `offline` (the site was taken down or is gone: publishing it again is the person's) (whyNotCovered): this function is given one rule and a plan that could start.
 */
export type RuleRefusal = 'revoked' | 'expired' | 'other_target' | 'not_publish' | 'first_live' | 'new_warning' | 'paid' | 'dns' | 'destructive'
  | 'cost' | 'test_first' | 'blocked' | 'no_rule' | 'offline';

export function ruleRefusal(input: RuleCheck): RuleRefusal | null {
  const { rule, plan, isFirstLiveRun, succeededOnTest, costDelta, seenWarnings, now } = input;
  if (rule.revokedAt !== null) return 'revoked';
  if (rule.expiresAt !== null && isPast(rule.expiresAt, now)) return 'expired';
  if (plan.kind !== 'publish') return 'not_publish';
  if (plan.targetId !== rule.targetId) return 'other_target';
  if (isFirstLiveRun) return 'first_live';
  const seen = new Set(seenWarnings.map(warningKey));
  if (plan.warnings.some((warning) => !WARNINGS_A_RULE_MAY_START.has(warning.code) && !seen.has(warningKey(warning)))) return 'new_warning';
  if (plan.resourceDiff.some((change) => change.paid)) return 'paid';
  const never = plan.steps.find((step) => NEVER_BY_RULE.has(step.effect));
  if (never) return never.effect as 'dns' | 'paid' | 'destructive';
  if (plan.dnsDiff.length > 0) return 'dns';
  if (plan.migrationPlan?.class === 'destructive') return 'destructive';

  let added = 0;
  for (const line of costDelta) {
    const amount = monthlyAmount(line, rule.costLimit.currency);
    if (amount === null) return 'cost';
    added += amount;
  }
  if (!(added <= rule.costLimit.amount)) return 'cost';

  return rule.requireTestFirst && !succeededOnTest(plan.sourceRevision.sha) ? 'test_first' : null;
}

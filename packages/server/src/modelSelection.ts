import { createHash } from 'node:crypto';
import type { WorkItem, LeadAllocation } from './workItems.ts';
import type { ProviderId } from '@orqestria/providers';
import type { AgentModelSelection } from './agents.ts';
import type { ModelRequirements } from '@orqestria/providers';
import { calibrateAutoTierWithBandit, type EmpiricalTierCalibration } from './learning/banditRouter.ts';

export type IntelligenceTier = 'light' | 'balanced' | 'strong';
export type SelectionReason = 'simple_task' | 'development_task' | 'critical_task' | 'complex_context' | 'verified_failure' | 'replanning' | 'manual_tier' | 'manual_model' | 'workflow_choice' | 'work_item_choice' | 'project_lead_choice' | 'frugal_plan';
export interface ModelSelectionDecision {
  tier: IntelligenceTier | null;
  reason: SelectionReason;
  source: 'auto' | 'agent' | 'workflow' | 'work_item' | 'project_lead';
  leadAllocation?: LeadAllocation & { phase: string; actualWorkVersion: number; requestedEffort: string | null; dispatchedEffort: string | null };
  model: string | null;
  requestedModel?: string | null;
  catalogSource?: 'live' | 'documented_alias';
  provider: ProviderId;
  escalated: boolean;
}
/** The structure of a task; never its words, which say nothing reliable in every language. */
export interface SelectionTask {
  phase?: string;
  type?: string;
  weight?: 'light' | 'normal' | 'heavy';
  source?: string;
  contextChars?: number;
  contextDocuments?: number;
  dependencies?: number;
  previousTier?: IntelligenceTier;
  previousReason?: SelectionReason;
  /** The preceding attempt of this phase completed its required review; a new failure still takes precedence. */
  previousVerifiedSuccess?: boolean;
  verifiedFailure?: boolean;
  /** A recovery diagnosis must revise an evidenced planning gap after an earlier repair failed. */
  replanning?: boolean;
}
export interface SelectionPlan {
  tier: IntelligenceTier;
  reason: SelectionReason;
  source: ModelSelectionDecision['source'];
  escalated: boolean;
}
const TIERS: IntelligenceTier[] = ['light', 'balanced', 'strong'];

/** A task's shape and verified history, never an agent's identity or a separate model call. */
export function selectTaskModel(
  mode: AgentModelSelection | null | undefined,
  task: SelectionTask,
  workflowTier?: IntelligenceTier,
  empiricalCalibration?: EmpiricalTierCalibration,
): SelectionPlan | null {
  if (!mode || mode === 'manual') return null;
  if (mode !== 'auto') return { tier: mode, reason: 'manual_tier', source: 'agent', escalated: false };
  if (workflowTier) return { tier: workflowTier, reason: 'workflow_choice', source: 'workflow', escalated: false };
  if (task.replanning) return { tier: 'strong', reason: 'replanning', source: 'auto', escalated: false };
  let tier: IntelligenceTier = 'balanced';
  let reason: SelectionReason = 'development_task';
  if (task.weight === 'heavy' || task.source === 'security' || task.type === 'epic' || task.phase === 'design') {
    tier = 'strong'; reason = 'critical_task';
  } else if ((task.contextChars ?? 0) > 80_000 || (task.contextDocuments ?? 0) > 8 || (task.dependencies ?? 0) >= 3) {
    tier = 'strong'; reason = 'complex_context';
  } else if ((task.contextChars ?? 0) <= 24_000 && (task.weight === 'light' && (task.dependencies ?? 0) <= 1 && (task.contextDocuments ?? 0) <= 2
    || task.phase === 'documentation'
    || (!['implementation', 'fix', 'merge_resolution'].includes(task.phase ?? '') && task.weight === 'light'))) {
    tier = 'light'; reason = 'simple_task';
  }
  if (!task.previousTier && !task.verifiedFailure && empiricalCalibration) {
    tier = calibrateAutoTierWithBandit(tier, reason, task.phase, task.weight, empiricalCalibration);
  }
  // Keep the stronger executor while the problem remains open. Once the phase's repair was
  // verified, a different repair returns to its own task tier; fresh quality evidence keeps escalation.
  if (task.previousTier && (!task.previousVerifiedSuccess || task.verifiedFailure) && TIERS.indexOf(task.previousTier) > TIERS.indexOf(tier)) {
    tier = task.previousTier;
    reason = task.previousReason ?? reason;
  }
  if (task.verifiedFailure && task.previousTier && task.previousTier !== 'strong') {
    const raised = TIERS[TIERS.indexOf(task.previousTier) + 1]!;
    if (TIERS.indexOf(raised) >= TIERS.indexOf(tier)) return { tier: raised, reason: 'verified_failure', source: 'auto', escalated: true };
  }
  return { tier, reason, source: 'auto', escalated: false };
}

/**
 * The tier an automatic strong choice drops to on a CLI in frugal mode (providerMonitor.ts), or null when
 * it stands: a person's or workflow's tier, replanning, a verified failure and the premise step of a heavy
 * item or an epic keep the strong model; other strong work runs balanced there.
 */
export function frugalTier(plan: SelectionPlan, task: SelectionTask): IntelligenceTier | null {
  if (plan.source !== 'auto' || plan.tier !== 'strong' || plan.escalated) return null;
  if (plan.reason === 'replanning' || plan.reason === 'verified_failure') return null;
  if ((PREMISE_PHASES as readonly string[]).includes(task.phase ?? '') && (task.weight === 'heavy' || task.type === 'epic')) return null;
  return 'balanced';
}

/** What a walk offers to run on a CLI in frugal mode (engines.ts walkEngines): nothing when the choice stands. */
export function frugalSelection(plan: SelectionPlan, task: SelectionTask, levels: Record<string, Record<string, string>>): { frugal?: { level: IntelligenceTier; models: Record<ProviderId, string> } } {
  const tier = frugalTier(plan, task);
  return tier ? { frugal: { level: tier, models: modelsAtLevel(tier, levels) } } : {};
}

/** The run's decision when its CLI ran the frugal tier (the provider's resolved level is below the plan's). */
export function frugalRecord(plan: SelectionPlan, ran: { level: IntelligenceTier } | undefined): Partial<Pick<ModelSelectionDecision, 'tier' | 'reason'>> {
  return ran && TIERS.indexOf(ran.level) < TIERS.indexOf(plan.tier) ? { tier: ran.level, reason: 'frugal_plan' } : {};
}

/**
 * Only blocking reviewer evidence with a concrete location that the reviewer says the code causes
 * (its "cause"); setup, uncertainty and an unnamed cause cannot upgrade a model.
 */
export function verifiedQualityFailure(findings: ReadonlyArray<{ severity: string; location: string; evidence: string; cause?: string }>): boolean {
  return findings.some((f) => (f.severity === 'major' || f.severity === 'critical') && f.location.trim().length > 0
    && f.evidence.trim().length > 0 && f.cause === 'code');
}

export interface LeadHandoffPreference {
  avoidProvider: string;
  preferredProviders?: readonly string[];
  requireCrossProvider?: boolean;
}

export interface RepairLeadCandidate<A extends { id: string; name: string }> {
  agent: A;
  provider: string;
  primaryUsable: boolean;
  roleScore: number;
  rank: number;
  held: number;
  load: number;
  general: number;
}

/**
 * The model families (other than `avoidProvider`) whose reviewers substantiated a blocking `cause: 'code'`
 * defect in this round, with `challenge` seats ordered ahead of `verify` seats.
 */
export function preferredRepairProviders(
  reviews: ReadonlyArray<{ reviewerAgentId: string; provider: string; findings: ReadonlyArray<{ severity: string; location: string; evidence: string; cause?: string; repeats?: string }> }>,
  seats: ReadonlyArray<{ agentId: string; mode?: string }> | undefined,
  avoidProvider: string,
  onlyRepeated = false,
): ProviderId[] {
  const modeOf = (agentId: string): string => seats?.find((s) => s.agentId === agentId)?.mode ?? 'verify';
  const relevant = reviews
    .filter((r) => r.provider && r.provider !== avoidProvider && verifiedQualityFailure(
      onlyRepeated ? r.findings.filter((f) => /^F\d+$/i.test(f.repeats ?? '')) : r.findings, // keyword-ok: structured F1/F2 finding reference
    ))
    .sort((a, b) => Number(modeOf(b.reviewerAgentId) === 'challenge') - Number(modeOf(a.reviewerAgentId) === 'challenge'));
  return [...new Set(relevant.map((r) => r.provider as ProviderId))];
}

/**
 * Orders candidate leads for a repair or handoff: an agent whose role covers the phase comes first;
 * within eligible roles, a model family that spotted the defect (challenge seat first) beats any other
 * cross-provider family, which in turn beats the stuck lead's own model family.
 */
export function compareRepairLeadCandidates<A extends { id: string; name: string }>(
  a: RepairLeadCandidate<A>,
  b: RepairLeadCandidate<A>,
  handoff?: LeadHandoffPreference,
): number {
  if (handoff) {
    const roleMatch = Number(b.roleScore > 0) - Number(a.roleScore > 0);
    if (roleMatch !== 0) return roleMatch;
    const preferred = handoff.preferredProviders ?? [];
    const tierOf = (c: RepairLeadCandidate<A>): number =>
      c.provider === handoff.avoidProvider ? 0 : preferred.includes(c.provider) ? 2 : 1;
    const tierDiff = tierOf(b) - tierOf(a);
    if (tierDiff !== 0) return tierDiff;
    if (tierOf(a) === 2) {
      const idxDiff = preferred.indexOf(a.provider) - preferred.indexOf(b.provider);
      if (idxDiff !== 0) return idxDiff;
    }
    const primaryDiff = Number(b.primaryUsable) - Number(a.primaryUsable);
    if (primaryDiff !== 0) return primaryDiff;
  }
  return b.rank - a.rank
    || b.held - a.held
    || a.load - b.load
    || b.general - a.general
    || a.agent.name.localeCompare(b.agent.name);
}

export function modelsAtLevel(level: IntelligenceTier, levels: Record<string, Record<string, string>>): Record<ProviderId, string> {
  return { 'claude-code': levels['claude-code']?.[level] ?? '', codex: levels.codex?.[level] ?? '', antigravity: levels.antigravity?.[level] ?? '' };
}

/** Single upstream root-cause, architecture or research step per workflow whose premise steers downstream steps. */
export const PREMISE_PHASES = ['diagnosis', 'design', 'investigation'] as const;

/**
 * Requests elevated `boost` (`xhigh`) reasoning for a `strong` lead either after a verified code-quality
 * failure or upfront on the single premise-forming read-only step of a `heavy` item.
 */
export function shouldBoostLeadReasoning(input: {
  role: 'lead' | 'reviewer';
  phase?: string;
  weight?: 'light' | 'normal' | 'heavy';
  modelQualityFailure?: boolean;
}): boolean {
  if (input.role !== 'lead') return false;
  if (input.modelQualityFailure === true) return true;
  return input.weight === 'heavy' && (PREMISE_PHASES as readonly string[]).includes(input.phase ?? '');
}

/** A size estimate excludes known insufficient windows; it never verifies undocumented capacity. */
export function modelInputRequirements(prompt: string, files: readonly { kind: string; withPrompt?: boolean }[]): ModelRequirements {
  return { estimatedContextTokens: Math.ceil(prompt.length / 4), ...(files.some(file => file.kind === 'image' && file.withPrompt !== false) ? { images: true } : {}) };
}

/** State/evidence changes retain advice; semantic changes and manual staffing invalidate it. */
export function leadAllocationFingerprint(item: WorkItem, dependencies: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify({ projectId: item.projectId, parentId: item.parentId, type: item.type,
    title: item.title, description: item.description, acceptance: item.acceptance, acceptanceChecks: item.acceptanceChecks,
    template: item.template, weight: item.runPolicy.weight, reviewRounds: item.runPolicy.reviewRounds, strictness: item.runPolicy.strictness, lead: item.preferredLeadAgentId, reviewers: item.manualReviewerIds, allocationMode: item.allocationMode,
    dependencies: [...dependencies].sort() })).digest('hex');
}

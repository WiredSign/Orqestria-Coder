/**
 * Bayesian Contextual Bandit & Pareto Tier Calibration (Moonshot #3).
 *
 * Maintains conjugate Beta(α, β) clean first-pass posteriors per structural context cell
 * `(phase, weight)` and intelligence tier (`light`, `balanced`, `strong`) from SQLite
 * run records alone (zero raw text, zero extra LLM calls).
 *
 * Within `mode === 'auto'`, promotes tiers whose empirical retry-adjusted cost exceeds
 * the next tier's cost, and economizes `complex_context` escalations when `balanced`
 * has proven high clean-completion reliability in this project.
 */
import type { Db } from '../db.ts';
import type { IntelligenceTier, ModelSelectionDecision } from '../modelSelection.ts';

export interface TierPosteriorCell {
  attempts: number;
  cleanFirstPass: number;
  /** Laplace-smoothed posterior mean (cleanFirstPass + 1) / (attempts + 2). */
  posteriorCleanRate: number;
  /** Average total attempts required when starting at this tier. */
  avgTotalRounds: number;
}

export interface EmpiricalTierCalibration {
  lookup: (phase: string | undefined, weight: 'light' | 'normal' | 'heavy' | undefined, tier: IntelligenceTier) => TierPosteriorCell | null;
}

const TIER_UNIT_COST: Record<IntelligenceTier, number> = {
  light: 1.0,
  balanced: 2.4,
  strong: 5.5,
};

export const PROMOTE_MIN_SAMPLES = 5;
export const ECONOMIZE_MIN_SAMPLES = 8;
export const ECONOMIZE_CLEAN_RATE = 0.88;

function cellKey(phase: string, weight: string, tier: IntelligenceTier): string {
  return `${phase}::${weight}::${tier}`;
}

export function computeEmpiricalTierCalibration(db: Db, projectId: string): EmpiricalTierCalibration {
  const rows = db.prepare(`
    SELECT
      pa.run_id AS run_id,
      pa.phase AS phase,
      pa.attempt AS attempt,
      pa.state AS state,
      pa.lead_agent_id AS lead_agent_id,
      pa.selection AS selection,
      COALESCE(CASE WHEN json_valid(wi.run_policy) THEN json_extract(wi.run_policy, '$.weight') END, 'normal') AS weight,
      (SELECT MAX(pa2.attempt) FROM phase_attempts pa2 WHERE pa2.run_id = pa.run_id AND pa2.phase = pa.phase) AS max_attempt
    FROM phase_attempts pa
    JOIN runs r ON r.id = pa.run_id
    JOIN work_items wi ON wi.id = r.work_item_id
    WHERE r.project_id = ?
      AND pa.attempt = 1
      AND pa.state IN ('approved', 'complete', 'revision_requested', 'failed')
  `).all(projectId) as Array<{
    run_id: string;
    phase: string;
    attempt: number;
    state: string;
    lead_agent_id: string | null;
    selection: string;
    weight: string;
    max_attempt: number;
  }>;

  const buckets = new Map<string, { attempts: number; clean: number; totalRounds: number }>();

  const recordBucket = (key: string, clean: boolean, rounds: number) => {
    const cur = buckets.get(key) ?? { attempts: 0, clean: 0, totalRounds: 0 };
    cur.attempts += 1;
    if (clean) cur.clean += 1;
    cur.totalRounds += Math.max(1, rounds);
    buckets.set(key, cur);
  };

  for (const row of rows) {
    let parsed: { modelSelections?: Record<string, ModelSelectionDecision> };
    try {
      parsed = JSON.parse(row.selection) as { modelSelections?: Record<string, ModelSelectionDecision> };
    } catch {
      continue;
    }
    const selections = parsed.modelSelections;
    if (!selections) continue;
    const leadDecision = (row.lead_agent_id ? selections[row.lead_agent_id] : undefined) ?? Object.values(selections)[0];
    const tier = leadDecision?.tier;
    if (tier !== 'light' && tier !== 'balanced' && tier !== 'strong') continue;

    const clean = (row.state === 'approved' || row.state === 'complete') && row.max_attempt === 1;
    recordBucket(cellKey(row.phase, row.weight, tier), clean, row.max_attempt);
    recordBucket(cellKey('*', row.weight, tier), clean, row.max_attempt);
  }

  return {
    lookup(phase, weight, tier) {
      const w = weight ?? 'normal';
      const specific = phase ? buckets.get(cellKey(phase, w, tier)) : undefined;
      const chosen = (specific && specific.attempts >= PROMOTE_MIN_SAMPLES) ? specific : buckets.get(cellKey('*', w, tier));
      if (!chosen || chosen.attempts === 0) return null;
      return {
        attempts: chosen.attempts,
        cleanFirstPass: chosen.clean,
        posteriorCleanRate: (chosen.clean + 1) / (chosen.attempts + 2),
        avgTotalRounds: chosen.totalRounds / chosen.attempts,
      };
    },
  };
}

/**
 * Calibrates a baseline `auto` tier choice using empirical Beta posteriors and retry-adjusted Pareto cost.
 * Never overrides explicit `critical_task` floors (`heavy`, `security`, `epic`, `design`) downward.
 */
export function calibrateAutoTierWithBandit(
  baseTier: IntelligenceTier,
  baseReason: string,
  phase: string | undefined,
  weight: 'light' | 'normal' | 'heavy' | undefined,
  calibration: EmpiricalTierCalibration | undefined,
): IntelligenceTier {
  if (!calibration) return baseTier;

  if (baseTier === 'light') {
    const stats = calibration.lookup(phase, weight, 'light');
    if (stats && stats.attempts >= PROMOTE_MIN_SAMPLES) {
      const expectedLightCost = TIER_UNIT_COST.light * stats.avgTotalRounds;
      if (stats.posteriorCleanRate < 0.45 || expectedLightCost >= TIER_UNIT_COST.balanced) {
        return 'balanced';
      }
    }
    return 'light';
  }

  if (baseTier === 'balanced') {
    const stats = calibration.lookup(phase, weight, 'balanced');
    if (stats && stats.attempts >= PROMOTE_MIN_SAMPLES) {
      const expectedBalancedCost = TIER_UNIT_COST.balanced * stats.avgTotalRounds;
      if (stats.posteriorCleanRate < 0.40 || expectedBalancedCost >= TIER_UNIT_COST.strong * 0.95) {
        return 'strong';
      }
    }
    return 'balanced';
  }

  // `baseTier === 'strong'`: only soft `complex_context` escalations can economize to `balanced`
  // when `balanced` has proven high clean-pass reliability in this exact structural cell.
  if (baseReason === 'complex_context') {
    const balStats = calibration.lookup(phase, weight, 'balanced');
    if (balStats && balStats.attempts >= ECONOMIZE_MIN_SAMPLES && balStats.posteriorCleanRate >= ECONOMIZE_CLEAN_RATE) {
      return 'balanced';
    }
  }

  return 'strong';
}

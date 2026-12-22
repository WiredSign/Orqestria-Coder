/**
 * The reviewer seats of a phase, by the work item's weight
 * (docs/superpowers/specs/2026-10-29-roles-modes-decisions-design.md, A3): a light item runs
 * without a reviewer unless one is pinned, a normal item keeps the step's settings, a heavy item
 * gets two verify seats and a challenge seat on the strongest models. Pure: the orchestrator's
 * reviewer selection obeys the plan.
 */
import type { Db } from '../db.ts';
import { weightOf, type WorkItem } from '../workItems.ts';
import { LIMITS, seatMode, type Mode, type ModelLevel, type ResolvedStep } from './steps.ts';
import { PHASES, type PhaseDefinition, type PhaseId } from './templates.ts';

/** Neutral Beta(1, 1) Laplace prior for a reviewer with no resolved history in the phase kind: (0 + 1) / (0 + 2) = 0.5. */
export const DEFAULT_REVIEWER_PRECISION = 0.5;

export interface SeatPlan {
  /** Reviewer seats to fill. */
  count: number;
  /** One mode per seat, in seat order. */
  modes: Mode[];
  /** The model level every seat runs on; undefined leaves the step's own. */
  level: ModelLevel | undefined;
  /** Fill the seats manual allocation leaves open from the rules' pool (heavy only). */
  fill: boolean;
  /**
   * A seat the rules would fill from the pool stays empty when only a proven-silent reviewer is left
   * for it (`provenSilent`). Only a normal item on the step type's own seat count: a count somebody
   * set on the step, the reviewers anybody named and a heavy item's bench keep every seat.
   */
  skipSilent?: boolean;
}

/** The seats of `phase` for `item`: the manual reviewers or the step's count as today, raised or cut by the weight. */
export function planSeats(phase: ResolvedStep, item: Pick<WorkItem, 'allocationMode' | 'manualReviewerIds' | 'runPolicy'>): SeatPlan {
  if (phase.reviewers === 0) return { count: 0, modes: [], level: phase.step.level, fill: false };
  const pinned = item.allocationMode === 'manual' ? item.manualReviewerIds : phase.step.reviewerIds ?? [];
  switch (weightOf(item)) {
    case 'light': {
      // The risk is not worth a review: only a reviewer somebody chose runs, on the light level.
      const count = Math.min(phase.reviewers, pinned.length);
      return { count, modes: Array.from({ length: count }, () => 'verify' as const), level: 'light', fill: false };
    }
    case 'heavy': {
      // The bench is for the code. A document (a specification, a design, a plan) is proofread by one
      // strong verify seat: three seats on every document cost the coffee runs their budget before any code.
      if (phase.kind !== 'change') return { count: 1, modes: ['verify'], level: 'strong', fill: true };
      const count = Math.min(Math.max(phase.reviewers, 2), LIMITS.reviewerCount[1]);
      const modes: Mode[] = ['verify', 'challenge', 'verify'];
      return { count, modes: modes.slice(0, count), level: 'strong', fill: true };
    }
    default:
      return {
        count: phase.reviewers, modes: Array.from({ length: phase.reviewers }, (_, i) => seatMode(phase.step, i)), level: phase.step.level, fill: false,
        ...(phase.step.reviewerCount === undefined ? { skipSilent: true } : {}),
      };
  }
}

export interface ReviewerCandidate<A extends { id: string; name: string }> {
  agent: A;
  /** The first CLI this reviewer can run on now (with non-author fallbacks ordered first). */
  provider: string;
  /** True when the reviewer's own configured primary CLI is that first usable CLI. */
  primaryUsable: boolean;
  /** Match score of the agent's roles against REVIEWER_ROLES. */
  roleScore: number;
  /** True when the effective CLI is past its soft quota mark. */
  softLimited: boolean;
  /**
   * Empirical Laplace-smoothed precision in (0, 1) for this phase kind from past reviews
   * ((verifiedFixed + 1) / (totalBlocking + rejectedByLead + invalidJson + 2)); defaults to 0.5.
   */
  precision?: number;
  /** What this agent caught on `provider` in this phase kind (`reviewerCatchStats`); absent when it has no record there. */
  catch?: ReviewerCatchStats;
}

/** How many flawed rounds a reviewer saw on one provider, and in how many of them it raised a finding of its own. */
export interface ReviewerCatchStats {
  seen: number;
  caught: number;
  /** Laplace-smoothed (caught + 1) / (seen + 2). */
  catchRate: number;
}

/** A reviewer with no record on its provider: the same neutral prior as an unknown precision. */
export const DEFAULT_CATCH_RATE = 0.5;
/** The flawed rounds a catch record reads, newest first: models change, and an old record must not outlive them. */
export const CATCH_WINDOW = 20;
export const SILENT_MIN_SEEN = 8;
export const SILENT_MAX_CATCH_RATE = 0.15;

/** Enough flawed rounds seen, and next to none of them caught: this seat's verdict has not changed an outcome. */
export function provenSilent(stats: Pick<ReviewerCatchStats, 'seen' | 'catchRate'> | undefined): boolean {
  return Boolean(stats) && stats!.seen >= SILENT_MIN_SEEN && stats!.catchRate < SILENT_MAX_CATCH_RATE;
}

export interface ReviewerPrecisionStats {
  verifiedFixed: number;
  totalBlocking: number;
  rejectedByLead: number;
  invalidJson: number;
  precision: number;
}

/** The blocking findings of a project's phases, each classified by what became of it. Parameters: the phases as JSON, the project. */
const BLOCKING_FINDINGS_CTES = `
  WITH phase_list AS (
    SELECT value AS phase FROM json_each(?)
  ),
  scoped_attempts AS (
    SELECT pa.id AS attempt_id,
           pa.run_id,
           pa.phase,
           pa.attempt,
           pa.state,
           pa.selection
    FROM phase_attempts pa
    JOIN runs ru ON ru.id = pa.run_id
    WHERE ru.project_id = ?
      AND pa.phase IN (SELECT phase FROM phase_list)
  ),
  approved_finals AS (
    SELECT sa.run_id,
           sa.phase,
           MAX(sa.attempt) AS final_attempt
    FROM scoped_attempts sa
    WHERE sa.state IN ('approved', 'complete')
    GROUP BY sa.run_id, sa.phase
  ),
  final_open_findings AS (
    SELECT sa.run_id,
           sa.phase,
           lower(trim(coalesce(json_extract(f.value, '$.location'), ''))) AS loc,
           lower(trim(coalesce(json_extract(f.value, '$.evidence'), ''))) AS ev,
           upper(trim(coalesce(json_extract(f.value, '$.repeats'), ''))) AS repeats_ref
    FROM approved_finals af
    JOIN scoped_attempts sa
      ON sa.run_id = af.run_id AND sa.phase = af.phase AND sa.attempt = af.final_attempt
    JOIN reviews r
      ON r.attempt_id = sa.attempt_id AND r.verdict != 'invalid'
    JOIN json_each(CASE WHEN json_valid(r.findings) THEN r.findings ELSE '[]' END) f
  ),
  lead_rulings AS (
    SELECT sa.run_id,
           sa.phase,
           sa.attempt AS ruled_at_attempt,
           json_extract(rl.value, '$.ruled') AS ruling,
           lower(trim(coalesce(json_extract(rl.value, '$.location'), ''))) AS loc,
           lower(trim(coalesce(json_extract(rl.value, '$.evidence'), ''))) AS ev
    FROM scoped_attempts sa
    JOIN json_each(
      CASE
        WHEN json_valid(sa.selection) AND json_type(sa.selection, '$.rulings') = 'array'
        THEN json_extract(sa.selection, '$.rulings')
        ELSE '[]'
      END
    ) rl
    WHERE json_extract(rl.value, '$.ruled') IN ('reject', 'later')
  ),
  invalid_reviews AS (
    SELECT r.reviewer_agent_id AS agent_id,
           COUNT(*) AS invalid_json
    FROM scoped_attempts sa
    JOIN reviews r ON r.attempt_id = sa.attempt_id
    WHERE r.verdict = 'invalid'
      AND NOT EXISTS (
        SELECT 1
        FROM json_each(
          CASE
            WHEN json_valid(sa.selection) AND json_type(sa.selection, '$.budgetSkippedSeats') = 'array'
            THEN json_extract(sa.selection, '$.budgetSkippedSeats')
            ELSE '[]'
          END
        ) bs
        WHERE bs.value = r.reviewer_agent_id
      )
    GROUP BY r.reviewer_agent_id
  ),
  raw_blocking AS (
    SELECT r.id AS review_id,
           r.reviewer_agent_id AS agent_id,
           sa.attempt_id,
           sa.run_id,
           sa.phase,
           sa.attempt,
           af.final_attempt,
           lower(trim(coalesce(json_extract(f.value, '$.location'), ''))) AS loc,
           lower(trim(coalesce(json_extract(f.value, '$.evidence'), ''))) AS ev,
           json_extract(f.value, '$.ruled') AS inline_ruled,
           'F' || ROW_NUMBER() OVER (
             PARTITION BY sa.attempt_id
             ORDER BY r.created_at, r.id, CAST(f.key AS INTEGER)
           ) AS f_ref
    FROM scoped_attempts sa
    JOIN reviews r ON r.attempt_id = sa.attempt_id AND r.verdict != 'invalid'
    LEFT JOIN approved_finals af ON af.run_id = sa.run_id AND af.phase = sa.phase
    JOIN json_each(CASE WHEN json_valid(r.findings) THEN r.findings ELSE '[]' END) f
    WHERE coalesce(json_extract(f.value, '$.kind'), 'fix') = 'fix'
      AND json_extract(f.value, '$.severity') IN ('critical', 'major')
      AND length(trim(coalesce(json_extract(f.value, '$.evidence'), ''))) > 0
      AND coalesce(json_extract(f.value, '$.outsideChange'), 0) != 1
      AND coalesce(json_extract(f.value, '$.note'), 0) != 1
      AND upper(trim(coalesce(json_extract(f.value, '$.location'), ''))) NOT LIKE 'ROADMAP CHECKS THE AUTHOR WROTE%'
      AND upper(trim(coalesce(json_extract(f.value, '$.location'), ''))) NOT LIKE 'AUTHOR SCREEN DECLARATIONS%'
      AND upper(trim(coalesce(json_extract(f.value, '$.location'), ''))) NOT LIKE '%ORQESTRIA-CHECKS%'
      AND upper(trim(coalesce(json_extract(f.value, '$.location'), ''))) NOT LIKE '%ORQESTRIA-SCREENS%'
  ),
  classified_blocking AS (
    SELECT rb.agent_id,
           rb.attempt_id,
           CASE
             WHEN rb.inline_ruled = 'reject'
               OR EXISTS (
                 SELECT 1 FROM lead_rulings lr
                 WHERE lr.run_id = rb.run_id
                   AND lr.phase = rb.phase
                   AND lr.ruled_at_attempt > rb.attempt
                   AND lr.ruling = 'reject'
                   AND lr.loc = rb.loc
                   AND lr.ev = rb.ev
               )
             THEN 1 ELSE 0
           END AS is_rejected,
           CASE
             WHEN rb.inline_ruled IN ('reject', 'later')
               OR EXISTS (
                 SELECT 1 FROM lead_rulings lr
                 WHERE lr.run_id = rb.run_id
                   AND lr.phase = rb.phase
                   AND lr.ruled_at_attempt > rb.attempt
                   AND lr.loc = rb.loc
                   AND lr.ev = rb.ev
               )
             THEN 1 ELSE 0
           END AS is_ruled,
           CASE
             WHEN rb.final_attempt IS NOT NULL AND rb.attempt < rb.final_attempt
             THEN 1 ELSE 0
           END AS has_approved_horizon,
           CASE
             WHEN rb.final_attempt IS NOT NULL
               AND rb.attempt < rb.final_attempt
               AND NOT EXISTS (
                 SELECT 1 FROM final_open_findings fof
                 WHERE fof.run_id = rb.run_id
                   AND fof.phase = rb.phase
                   AND (
                     (fof.loc = rb.loc AND fof.ev = rb.ev)
                     OR (rb.attempt = rb.final_attempt - 1 AND fof.repeats_ref = rb.f_ref)
                   )
               )
             THEN 1 ELSE 0
           END AS is_fixed_in_final
    FROM raw_blocking rb
  )
`;

const REVIEWER_PRECISION_SQL = `${BLOCKING_FINDINGS_CTES},
  finding_totals AS (
    SELECT cb.agent_id,
           SUM(CASE WHEN cb.is_ruled = 0 AND cb.is_fixed_in_final = 1 THEN 1 ELSE 0 END) AS verified_fixed,
           SUM(CASE WHEN cb.is_ruled = 1 OR cb.has_approved_horizon = 1 THEN 1 ELSE 0 END) AS total_blocking,
           SUM(cb.is_rejected) AS rejected_by_lead
    FROM classified_blocking cb
    GROUP BY cb.agent_id
  ),
  all_reviewers AS (
    SELECT agent_id FROM finding_totals
    UNION
    SELECT agent_id FROM invalid_reviews
  )
  SELECT ar.agent_id AS agentId,
         coalesce(ft.verified_fixed, 0) AS verifiedFixed,
         coalesce(ft.total_blocking, 0) AS totalBlocking,
         coalesce(ft.rejected_by_lead, 0) AS rejectedByLead,
         coalesce(ir.invalid_json, 0) AS invalidJson,
         CAST(coalesce(ft.verified_fixed, 0) + 1 AS REAL) /
           CAST(coalesce(ft.total_blocking, 0) + coalesce(ft.rejected_by_lead, 0) + coalesce(ir.invalid_json, 0) + 2 AS REAL) AS precision
  FROM all_reviewers ar
  LEFT JOIN finding_totals ft ON ft.agent_id = ar.agent_id
  LEFT JOIN invalid_reviews ir ON ir.agent_id = ar.agent_id
`;

function phasesForKind(phase: Pick<ResolvedStep, 'id' | 'kind'> | PhaseDefinition['kind']): string[] {
  const kind = typeof phase === 'string' ? phase : phase.kind;
  const matching: string[] = (Object.keys(PHASES) as PhaseId[]).filter((id) => PHASES[id].kind === kind);
  if (typeof phase !== 'string' && !matching.includes(phase.id)) matching.push(phase.id);
  return matching;
}

/**
 * Single-query SQLite Bayesian precision breakdown per reviewer agent in `projectId` for `phase`'s kind:
 * `precision = (verifiedFixed + 1) / (totalBlocking + rejectedByLead + invalidJson + 2)`.
 */
export function reviewerPrecisionStats(
  db: Db,
  projectId: string,
  phase: Pick<ResolvedStep, 'id' | 'kind'> | PhaseDefinition['kind'],
): Map<string, ReviewerPrecisionStats> {
  const phases = phasesForKind(phase);
  if (!phases.length) return new Map();
  const rows = db.prepare(REVIEWER_PRECISION_SQL).all(JSON.stringify(phases), projectId) as Array<{
    agentId: string;
    verifiedFixed: number;
    totalBlocking: number;
    rejectedByLead: number;
    invalidJson: number;
    precision: number;
  }>;
  return new Map(
    rows.map((row) => [
      row.agentId,
      {
        verifiedFixed: Number(row.verifiedFixed),
        totalBlocking: Number(row.totalBlocking),
        rejectedByLead: Number(row.rejectedByLead),
        invalidJson: Number(row.invalidJson),
        precision: Number(row.precision),
      },
    ]),
  );
}

/** Empirical Laplace-smoothed precision per reviewer agent in `projectId` for `phase`'s kind. */
export function reviewerPrecisionByAgent(
  db: Db,
  projectId: string,
  phase: Pick<ResolvedStep, 'id' | 'kind'> | PhaseDefinition['kind'],
): Map<string, number> {
  const out = new Map<string, number>();
  for (const [agentId, stats] of reviewerPrecisionStats(db, projectId, phase)) {
    out.set(agentId, stats.precision);
  }
  return out;
}

/**
 * A flawed round is an attempt in which some reviewer's blocking finding was fixed by the approved
 * final attempt and not ruled out by the lead (the precision query's own classification). A reviewer
 * saw it with a valid review, and caught it with a blocking finding of its own that the lead did
 * not reject.
 */
const REVIEWER_CATCH_SQL = `${BLOCKING_FINDINGS_CTES},
  flawed AS (
    SELECT DISTINCT attempt_id FROM classified_blocking WHERE is_ruled = 0 AND is_fixed_in_final = 1
  ),
  seen AS (
    SELECT r.reviewer_agent_id AS agent_id,
           r.provider,
           EXISTS (
             SELECT 1 FROM classified_blocking cb
             WHERE cb.attempt_id = r.attempt_id AND cb.agent_id = r.reviewer_agent_id AND cb.is_rejected = 0
           ) AS caught,
           ROW_NUMBER() OVER (PARTITION BY r.reviewer_agent_id, r.provider ORDER BY r.created_at DESC, r.id DESC) AS recency
    FROM flawed f
    JOIN reviews r ON r.attempt_id = f.attempt_id AND r.verdict != 'invalid'
  )
  SELECT agent_id AS agentId, provider, COUNT(*) AS seen, SUM(caught) AS caught
  FROM seen
  WHERE recency <= ?
  GROUP BY agent_id, provider
`;

/**
 * The catch record of every reviewer in `projectId` for `phase`'s kind, by agent and then by the
 * provider the review ran on: the same agent judges differently on another model, so the pair is the
 * unit. Precision cannot see a reviewer that never objects (it scores the unknown's 0.5); this can.
 */
export function reviewerCatchStats(
  db: Db,
  projectId: string,
  phase: Pick<ResolvedStep, 'id' | 'kind'> | PhaseDefinition['kind'],
): Map<string, Map<string, ReviewerCatchStats>> {
  const out = new Map<string, Map<string, ReviewerCatchStats>>();
  const phases = phasesForKind(phase);
  if (!phases.length) return out;
  const rows = db.prepare(REVIEWER_CATCH_SQL).all(JSON.stringify(phases), projectId, CATCH_WINDOW) as Array<{ agentId: string; provider: string; seen: number; caught: number }>;
  for (const row of rows) {
    const seen = Number(row.seen);
    const caught = Number(row.caught);
    let byProvider = out.get(row.agentId);
    if (!byProvider) { byProvider = new Map(); out.set(row.agentId, byProvider); }
    byProvider.set(row.provider, { seen, caught, catchRate: (caught + 1) / (seen + 2) });
  }
  return out;
}

/**
 * Pairwise Laplace-smoothed joint-miss rate across defective (`revision_requested`) attempts
 * shared by two reviewers: penalizes echo-chamber reviewer pairs in `assignReviewerSeats`.
 */
export function reviewerMissCorrelations(
  db: Db,
  projectId: string,
  phase: Pick<ResolvedStep, 'id' | 'kind'> | PhaseDefinition['kind'],
): Map<string, Map<string, number>> {
  const phases = phasesForKind(phase);
  if (!phases.length) return new Map();
  const rows = db.prepare(`
    WITH phase_list AS (SELECT value AS phase FROM json_each(?)),
    defective_attempts AS (
      SELECT pa.id AS attempt_id
      FROM phase_attempts pa
      JOIN runs ru ON ru.id = pa.run_id
      WHERE ru.project_id = ?
        AND pa.phase IN (SELECT phase FROM phase_list)
        AND pa.state = 'revision_requested'
    )
    SELECT
      r1.reviewer_agent_id AS agent_a,
      r2.reviewer_agent_id AS agent_b,
      COUNT(*) AS shared_defective,
      SUM(CASE WHEN r1.verdict = 'approved' AND r2.verdict = 'approved' THEN 1 ELSE 0 END) AS joint_misses
    FROM defective_attempts da
    JOIN reviews r1 ON r1.attempt_id = da.attempt_id AND r1.verdict != 'invalid'
    JOIN reviews r2 ON r2.attempt_id = da.attempt_id AND r2.verdict != 'invalid' AND r1.reviewer_agent_id < r2.reviewer_agent_id
    GROUP BY r1.reviewer_agent_id, r2.reviewer_agent_id
    HAVING COUNT(*) >= 2
  `).all(JSON.stringify(phases), projectId) as Array<{
    agent_a: string;
    agent_b: string;
    shared_defective: number;
    joint_misses: number;
  }>;

  const out = new Map<string, Map<string, number>>();
  const put = (a: string, b: string, rho: number) => {
    let inner = out.get(a);
    if (!inner) { inner = new Map(); out.set(a, inner); }
    inner.set(b, rho);
  };
  for (const row of rows) {
    const rho = (Number(row.joint_misses) + 0.5) / (Number(row.shared_defective) + 2.0);
    put(row.agent_a, row.agent_b, rho);
    put(row.agent_b, row.agent_a, rho);
  }
  return out;
}

export interface AssignedSeats<A extends { id: string; name: string }> {
  agents: A[];
  modes: Mode[];
  providers: string[];
  dropped: Array<{ agentId: string; reason: string }>;
  /** Seats left empty because only a proven-silent reviewer was left for them (`SeatPlan.skipSilent`). */
  silentSkipped?: number;
}

/**
 * Fills the planned reviewer seats from the manual or step-chosen reviewers and the available pool:
 * challenge seats are filled before verify seats by a model family different from `leadProvider`
 * wherever one is usable, preferring a reviewer whose own primary CLI can run directly, and falling
 * back to `leadProvider` when no other family remains so the run never stalls. A plan that skips
 * silent seats leaves a pool seat empty when its candidate is proven silent and no other agent brings
 * the same kind of provider, but never the last one: with nobody seated, the silent candidate that
 * caught the most sits.
 */
export function assignReviewerSeats<A extends { id: string; name: string }>(
  seats: { count: number; fill: boolean; modes: readonly Mode[]; skipSilent?: boolean },
  leadProvider: string,
  manual: ReadonlyArray<ReviewerCandidate<A>>,
  stepChosen: ReadonlyArray<ReviewerCandidate<A>>,
  pool: ReadonlyArray<ReviewerCandidate<A>>,
  missCorrelations?: ReadonlyMap<string, ReadonlyMap<string, number>>,
): AssignedSeats<A> {
  const dropped: Array<{ agentId: string; reason: string }> = [];
  const inOrder = (items: ReadonlyArray<unknown>): Mode[] => items.map((_, i) => seats.modes[i] ?? 'verify');
  if (seats.count === 0) return { agents: [], modes: [], providers: [], dropped };
  const chosen: Array<ReviewerCandidate<A>> = [];
  if (manual.length) {
    if (!seats.fill) {
      return { agents: manual.map((c) => c.agent), modes: inOrder(manual), providers: manual.map((c) => c.provider), dropped };
    }
    chosen.push(...manual);
  } else {
    for (const c of stepChosen) {
      if (chosen.length >= seats.count) break;
      if (chosen.some((x) => x.agent.id === c.agent.id)) continue;
      if (c.provider === leadProvider) dropped.push({ agentId: c.agent.id, reason: 'same provider as the lead picked for this attempt' });
      else chosen.push(c);
    }
  }
  const byPreference = pool.filter((c) => !chosen.some((x) => x.agent.id === c.agent.id) && !dropped.some((d) => d.agentId === c.agent.id));
  const providers = new Set<string>([leadProvider, ...chosen.map((c) => c.provider)]);
  const picks = new Map<number, ReviewerCandidate<A>>();
  const soft = (c: ReviewerCandidate<A>) => Number(c.softLimited);
  const rank = (c: ReviewerCandidate<A>) => c.roleScore - 2 * soft(c);
  const maxRhoWithPanel = (c: ReviewerCandidate<A>): number => {
    if (!missCorrelations) return 0;
    let worst = 0;
    for (const member of [...chosen, ...picks.values()]) {
      const rho = missCorrelations.get(member.agent.id)?.get(c.agent.id) ?? 0;
      if (rho > worst) worst = rho;
    }
    return worst;
  };
  const effectivePrecision = (c: ReviewerCandidate<A>) =>
    ((c.precision ?? DEFAULT_REVIEWER_PRECISION) - 0.35 * maxRhoWithPanel(c)) * (c.catch?.catchRate ?? DEFAULT_CATCH_RATE);
  // The candidate the order seats next; in a plan that skips silent seats a proven-silent one gives
  // way to the first candidate that is not and whose provider is as new to the panel, else to nobody.
  const silentPassed: ReviewerCandidate<A>[] = [];
  let silentSkipped = 0;
  const takeNext = (): ReviewerCandidate<A> | undefined => {
    const head = byPreference[0]!;
    if (!seats.skipSilent || !provenSilent(head.catch)) return byPreference.shift();
    const other = byPreference.findIndex((c) => !provenSilent(c.catch) && providers.has(c.provider) === providers.has(head.provider));
    if (other !== -1) return byPreference.splice(other, 1)[0];
    silentPassed.push(byPreference.shift()!);
    silentSkipped += 1;
    return undefined;
  };
  const fallback = (c: ReviewerCandidate<A>) => Number(!c.primaryUsable);
  const order = (a: ReviewerCandidate<A>, b: ReviewerCandidate<A>) =>
    Number(providers.has(a.provider)) - Number(providers.has(b.provider))
    || fallback(a) - fallback(b)
    || rank(b) - rank(a)
    || effectivePrecision(b) - effectivePrecision(a)
    || soft(a) - soft(b)
    || a.agent.name.localeCompare(b.agent.name);
  const unlike = (a: ReviewerCandidate<A>, b: ReviewerCandidate<A>) =>
    Number(a.provider === leadProvider) - Number(b.provider === leadProvider);
  const open = Array.from({ length: Math.max(0, seats.count - chosen.length) }, (_, i) => chosen.length + i);
  for (const seat of [...open].sort((a, b) => Number(seats.modes[b] === 'challenge') - Number(seats.modes[a] === 'challenge'))) {
    if (!byPreference.length) break;
    byPreference.sort(seats.modes[seat] === 'challenge' ? (a, b) => unlike(a, b) || order(a, b) : order);
    const next = takeNext();
    if (!next) continue;
    picks.set(seat, next);
    providers.add(next.provider);
  }
  if (silentPassed.length && chosen.length + picks.size === 0) {
    const best = silentPassed.reduce((a, b) => (b.catch!.catchRate > a.catch!.catchRate ? b : a));
    silentPassed.splice(silentPassed.indexOf(best), 1);
    picks.set(open[0]!, best);
    providers.add(best.provider);
    silentSkipped -= 1;
  }
  for (const c of silentPassed) dropped.push({ agentId: c.agent.id, reason: `caught ${c.catch!.caught} of ${c.catch!.seen} flawed rounds on ${c.provider}` });
  const selected = [...chosen];
  const modes = inOrder(chosen);
  for (const seat of open) {
    if (picks.has(seat)) {
      selected.push(picks.get(seat)!);
      modes.push(seats.modes[seat] ?? 'verify');
    }
  }
  // If a step-chosen reviewer on an early verify seat holds the only cross-provider family while
  // the challenge seat had to fall back to the lead's family from the pool, let the cross-provider
  // reviewer take the challenge seat.
  if (!manual.length) {
    for (let ci = 0; ci < selected.length; ci++) {
      if (modes[ci] !== 'challenge' || selected[ci]!.provider !== leadProvider) continue;
      const vi = selected.findIndex((c, i) => modes[i] === 'verify' && c.provider !== leadProvider);
      if (vi !== -1) {
        const tmp = selected[ci]!;
        selected[ci] = selected[vi]!;
        selected[vi] = tmp;
      }
    }
  }
  return {
    agents: selected.map((c) => c.agent),
    modes,
    providers: selected.map((c) => c.provider),
    dropped,
    ...(silentSkipped ? { silentSkipped } : {}),
  };
}

import { harnessStats, type HarnessStats } from './harnessUsage.ts';
import { countRepoRulesInDb } from './repoLessons.ts';
import { evidenceGaps, type AcceptanceChecks, type Evidence } from '../workflow/evidence.ts';
/**
 * The structural record of one project's run (docs/superpowers/specs/2026-10-30-learning-telemetry.md): the
 * numbers scripts/runMetrics.ts prints and learning/share.ts sends, from the database alone, no model call.
 * Only counts, sums, ratios and enumerations: never a prompt, code, a path, a name, a person's text or an error text.
 * Read-only: a home opened `readOnly` serves it.
 */
import { adapters, type ProviderId } from '@orqestria/providers';
import type { Db } from '../db.ts';
import { SETTING_DEFAULTS } from '../settings.ts';
import { runtimeVersion } from '../version.ts';
import { STATES, WEIGHTS, WORK_ITEM_TYPES, type Weight, type WorkItemState, type WorkItemType } from '../workItems.ts';
import { PHASES, type PhaseDefinition, type PhaseId } from '../workflow/templates.ts';
import { sameFinding, type Finding } from '../workflow/reviews.ts';

export type ExecutionRole = 'lead' | 'reviewer';
export const REVIEW_VERDICTS = ['approved', 'changes_requested', 'rejected', 'invalid'] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];
/** A task's waits for the person (chatTasks.ts TASK_WAITING): each is a question put to them. */
export const QUESTION_KINDS = ['choosing', 'awaiting_start', 'awaiting_unblock', 'awaiting_merge'] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];
export type PhaseKind = PhaseDefinition['kind'] | 'unknown';
const PHASE_KINDS: readonly PhaseKind[] = ['document', 'change', 'test', 'plan', 'knowledge', 'unknown'];

export interface RoleStats {
  count: number;
  failed: number;
  /** Minutes the executions took, summed (parallel reviewers add up). */
  minutes: number;
  /** Rounded to cents; the executions without a price add nothing. */
  usd: number;
  /** Executions that reported a price. */
  priced: number;
}

/** What the reviews of one seat mode or one provider found; `unique` are the findings no other review of the same attempt named. */
export interface SeatStats {
  reviews: number;
  findings: number;
  unique: number;
}
export const SEAT_MODES = ['verify', 'challenge'] as const;

export interface ModelTierStats {
  /** Primary lead attempt outcomes; distinct preflight/purpose operations are excluded. */
  outcomes: { attempts: number; completedAttempts: number; firstPassAttempts: number; retryExecutions: number };
  executions: number;
  succeeded: number;
  failed: number;
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  /** CLI-reported value; may be notional subscription usage, never a bill. */
  reportedCostUsd: number | null;
  costObservations: number;
}

export interface ModelSelectionStats {
  byTier: Record<'light' | 'balanced' | 'strong', ModelTierStats>;
  escalations: number;
  firstPass: { completedRuns: number; firstPassRuns: number; rate: number | null };
  /** No labelled evaluation, redundant-retry judgement or billing source is available. */
  selectionAccuracy: null;
  unnecessaryRetries: null;
  billedApiCostUsd: null;
}

export interface DynamicStats {
  runs: number; consultations: number; failedConsultations: number; consultationMs: number;
  consultedItems: number; consultsPerItem: Array<{ consults: number; items: number }>;
  roundsPerQuestion: Array<{ rounds: number; questions: number }>;
  /** Only host-recorded cap hits; a hit alone is never a decision. */
  capQuestions: number; decidedAfterCap: number; assumedAfterCap: number; unknownBasisAfterCap: number;
  finalChecks: number; approvedChecks: number; rejectedChecks: number;
  reserveItems: number; roadmapProposals: number; businessChecks: number; ownerQuestions: number;
  byRole: Record<'draft' | 'spec' | 'opinion' | 'unblock', number>;
  recovery: {
    decisions: number;
    byOwner: Record<'project_lead' | 'cortex' | 'person' | 'unknown', number>;
    /** Current state of the exact resumed run; earlier strategies in that run are superseded. */
    results: Record<'active' | 'waiting_approval' | 'paused' | 'blocked' | 'failed' | 'cancelled' | 'completed' | 'superseded' | 'unknown', number>;
  };
  configuration: { changes: number; revisions: number[]; effectiveRevision: number; contractRevisions: Array<{ revision: number; runs: number }> };
}

export interface RunRecord {
  harness: HarnessStats;
  dynamic: DynamicStats;
  modelSelection: ModelSelectionStats;
  /** The Orqestria that made the record. */
  version: string;
  workItems: { byState: Record<WorkItemState, number>; byType: Record<WorkItemType, number>; byWeight: Record<Weight, number> };
  runs: {
    count: number;
    executionsUsed: number;
    executionBudget: number;
    restarts: number;
    budgetExhausted: number;
    /** First execution start to last execution end; null without executions. */
    wallMinutes: number | null;
    /** Runs that went two rounds without progress, and the restarts the ladder skipped for that. */
    stalled: number;
    restartsSkipped: number;
    revisionRounds: number;
  };
  executions: {
    byRole: Record<ExecutionRole, RoleStats>;
    /** Failed executions by error class (@orqestria/providers ErrorClass; `unknown` without one), most frequent first. */
    failedByClass: Record<string, number>;
    usd: number;
    unpriced: number;
  };
  reviews: {
    /** Most frequent first. */
    verdicts: Record<ReviewVerdict, number>;
    findings: number;
    /** Findings whose place a review of an earlier attempt already named. */
    repeatedFindings: number;
    reviewedAttempts: number;
    attempts: number;
    /** Attempts whose predecessor in the phase was approved, or sent back although its reviews found nothing. */
    reworkAfterApproval: number;
    /** By the seat's mode (a seat without one verifies) and by the reviewer's CLI: whether a seat earns its run. */
    bySeat: Record<(typeof SEAT_MODES)[number], SeatStats>;
    byProvider: Record<ProviderId, SeatStats>;
  };
  criteria: {
    acceptance: { total: number; proven: number; /** False in a home from before the evidence column (migration 0058). */ evidenceRecorded: boolean };
    roadmap: { total: number; proven: number };
  };
  merged: {
    /** Agent Hub tasks whose work was merged (the `merged` note). */
    noted: number;
    /** Work items on the default branch (integration.ts). */
    workItems: number;
    /** Of those, the ones whose latest run has a passing test run as proof. */
    withGreenTests: number;
  };
  errors: { tickets: number; reports: number };
  person: {
    /** Stuck work items the person was asked about. */
    questions: number;
    questionsByKind: Record<QuestionKind, number>;
    firstQuestionMinutes: number | null;
    messages: number;
    speakerFailed: number;
    internalBlocks: number;
    waysChosen: number;
    waysAssumed: number;
  };
  /** devlogs: the development log's entries (devlog.ts), what the next task will know; written at a completed merge. */
  knowledge: { decisions: number; insights: number; devlogs: number; repoRules: number; learnedSkills: number };
  phases: { attemptsByKind: Record<PhaseKind, number> };
  /** The agents that ran in the project's executions, by CLI and by model (`unset` for the CLI's default). */
  team: { byProvider: Record<ProviderId, number>; byModel: Record<string, number> };
  /** The runtime settings (settings.ts), numbers and switches only. */
  settings: Record<string, number | boolean>;
}

type Row = Record<string, string | number | null>;

const num = (v: string | number | null | undefined) => Number(v ?? 0);
const minutes = (from: string | number | null | undefined, to: string | number | null | undefined) =>
  from && to ? Math.round((Date.parse(String(to)) - Date.parse(String(from))) / 60000) : null;
/** A record of every key, in the keys' order, with the counted rows' numbers; keys outside `keys` go to `fallback`. */
function counts<K extends string>(keys: readonly K[], rows: Row[], key: string, value: string, fallback?: K): Record<K, number> {
  const out = Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
  for (const row of rows) {
    const k = String(row[key]) as K;
    if (k in out) out[k] += num(row[value]);
    else if (fallback) out[fallback] += num(row[value]);
  }
  return out;
}
/** A record in the rows' order (most frequent first when the SQL orders so). */
const ordered = (rows: Row[], key: string, value: string): Record<string, number> =>
  Object.fromEntries(rows.map((row) => [String(row[key]), num(row[value])]));
/** The same record, most frequent first; the keys' order breaks ties. */
const mostFrequentFirst = <K extends string>(record: Record<K, number>): Record<K, number> =>
  Object.fromEntries((Object.entries(record) as Array<[K, number]>).sort((a, b) => b[1] - a[1])) as Record<K, number>;

export function runRecord(db: Db, projectId: string): RunRecord {
  const all = (sql: string, ...args: Array<string | number>) => db.prepare(sql).all(...args) as Row[];
  const one = (sql: string, ...args: Array<string | number>) => (db.prepare(sql).get(...args) ?? {}) as Row;
  const P = projectId;

  const span = one('SELECT min(started_at) first, max(finished_at) last FROM executions WHERE project_id = ?', P);
  const items = all('SELECT state, count(*) n FROM work_items WHERE project_id = ? AND deleted_at IS NULL GROUP BY state', P);
  const types = all('SELECT type, count(*) n FROM work_items WHERE project_id = ? AND deleted_at IS NULL GROUP BY type', P);
  const weights = all(`SELECT coalesce(json_extract(run_policy, '$.weight'), 'normal') weight, count(*) n FROM work_items WHERE project_id = ? AND deleted_at IS NULL GROUP BY weight`, P);
  const runs = one(
    `SELECT count(*) n, sum(execution_count) used, sum(json_extract(budget, '$.maxExecutions')) budget,
            sum(coalesce(json_extract(budget, '$.restartsUsed'), 0)) restarts,
            sum(CASE WHEN blocked_reason LIKE 'Execution budget%' THEN 1 ELSE 0 END) exhausted
     FROM runs WHERE project_id = ?`, P);
  const byRole = all(
    `SELECT role, count(*) n, sum(state = 'failed') failed,
            round(sum((julianday(finished_at) - julianday(started_at)) * 1440), 0) minutes,
            round(sum(json_extract(usage, '$.costUsd')), 2) usd, sum(json_extract(usage, '$.costUsd') IS NOT NULL) priced
     FROM executions WHERE project_id = ? GROUP BY role ORDER BY role`, P);
  const errors = all(`SELECT coalesce(error_class, 'unknown') cls, count(*) n FROM executions WHERE project_id = ? AND state = 'failed' GROUP BY cls ORDER BY n DESC`, P);
  const verdicts = all(
    `SELECT r.verdict, count(*) n FROM reviews r JOIN executions e ON e.id = r.execution_id WHERE e.project_id = ? GROUP BY r.verdict ORDER BY n DESC`, P);
  const rounds = one(
    `SELECT count(*) n FROM phase_attempts a JOIN runs r ON r.id = a.run_id WHERE r.project_id = ? AND a.state = 'revision_requested'`, P);
  const findings = all(
    `SELECT r.attempt_id attempt, substr(coalesce(json_extract(f.value, '$.location'), json_extract(f.value, '$.file'), json_extract(f.value, '$.title'), ''), 1, 48) loc
     FROM reviews r JOIN executions e ON e.id = r.execution_id, json_each(r.findings) f
     WHERE e.project_id = ? ORDER BY r.created_at, r.rowid`, P);
  // A finding repeats when a review of an earlier attempt already named the same place.
  const seen = new Map<string, string>();
  let repeated = 0;
  for (const f of findings) {
    const loc = String(f.loc);
    const first = seen.get(loc);
    if (first && first !== f.attempt) repeated += 1;
    if (!first) seen.set(loc, String(f.attempt));
  }

  const conv = `SELECT id FROM chat_conversations WHERE project_id = ?`;
  const userMessages = one(`SELECT count(*) n FROM chat_messages WHERE conversation_id IN (${conv}) AND role = 'user'`, P);
  const speakerFailed = one(`SELECT count(*) n FROM chat_messages WHERE conversation_id IN (${conv}) AND role = 'assistant' AND kind = 'message' AND status = 'failed'`, P);
  const questions = all(
    `SELECT created_at FROM events WHERE project_id = ? AND type = 'chat.task_updated' AND json_extract(payload, '$.status') = 'awaiting_unblock' ORDER BY created_at`, P);
  const notes = all(
    `SELECT json_extract(note, '$.kind') note_kind, count(*) n, sum(coalesce(json_extract(note, '$.assumed'), 0)) assumed, sum(coalesce(json_extract(note, '$.count'), 0)) counted
     FROM chat_messages WHERE conversation_id IN (${conv}) AND chat_messages.kind = 'note' GROUP BY note_kind`, P);
  const note = (kind: string) => notes.find((n) => n.note_kind === kind);
  const internalBlocks = one(
    `SELECT count(*) n FROM chat_messages WHERE conversation_id IN (${conv}) AND kind = 'note' AND json_extract(note, '$.kind') = 'blocked' AND content LIKE '%internal error%'`, P);
  // The progress ladder: work items whose run went two rounds without progress, and the restarts it skipped for that.
  const stalledRuns = one(`SELECT count(DISTINCT json_extract(payload, '$.workItemId')) n FROM events WHERE project_id = ? AND type = 'run.progress' AND json_extract(payload, '$.stall') >= 2`, P);
  const skippedRestarts = one(`SELECT count(*) n FROM events WHERE project_id = ? AND type = 'run.restart_skipped'`, P);
  const decisions = one(`SELECT count(*) n FROM knowledge_documents WHERE project_id = ? AND canonical_key LIKE 'decision:%'`, P);
  const devlogs = one(`SELECT count(*) n FROM knowledge_documents WHERE project_id = ? AND doc_type = 'devlog'`, P);
  const hasSkillsTable = all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'skills'`).length > 0;
  const hasProjectSkills = all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_skills'`).length > 0;
  const learnedSkills = hasSkillsTable
    ? one(
        hasProjectSkills
          ? `SELECT count(*) n FROM skills s WHERE s.origin = 'learned' AND s.status = 'available' AND (s.project_id = ? OR EXISTS (SELECT 1 FROM project_skills ps WHERE ps.project_id = ? AND ps.skill_id = s.id AND ps.enabled = 1))`
          : `SELECT count(*) n FROM skills s WHERE s.origin = 'learned' AND s.status = 'available' AND s.project_id = ?`,
        ...(hasProjectSkills ? [P, P] : [P]),
      )
    : { n: 0 };
  const criteria = one(
    `SELECT count(*) n FROM roadmap_criteria c JOIN roadmap_items i ON i.id = c.item_id WHERE c.project_id = ? AND c.archived_at IS NULL AND i.archived_at IS NULL`, P);
  const proven = one(
    `SELECT count(DISTINCT criterion_id) n FROM roadmap_verifications WHERE project_id = ? AND result = 'pass' AND invalidated_at IS NULL AND (kind = 'person' OR stage = 'default')`, P);
  // The evidence contract (workflow/evidence.ts): the work items' acceptance criteria with proof for the item's latest run.
  // A home from before migration 0058 has no evidence column: its criteria have no proof.
  const hasEvidence = all(`PRAGMA table_info(work_items)`).some((c) => c.name === 'evidence');
  const hasChecks = all(`PRAGMA table_info(work_items)`).some(c => c.name === 'acceptance_checks');
  const workItems = all(
    `SELECT w.id, w.acceptance, ${hasChecks ? 'w.acceptance_checks' : 'NULL'} acceptance_checks, ${hasEvidence ? 'w.evidence' : "'[]'"} evidence,
            (SELECT r.id FROM runs r WHERE r.work_item_id = w.id ORDER BY r.created_at DESC LIMIT 1) run
     FROM work_items w WHERE w.project_id = ? AND w.deleted_at IS NULL`, P);
  const evidenceOf = (w: Row) => JSON.parse(String(w.evidence ?? '[]')) as Evidence[];
  const acceptanceCriteria = workItems.reduce((sum, w) => sum + (JSON.parse(String(w.acceptance ?? '[]')) as string[]).length, 0);
  const acceptanceProven = workItems.reduce((sum, w) => {
    const acceptance = JSON.parse(String(w.acceptance ?? '[]')) as string[];
    const evidence = evidenceOf(w);
    const acceptanceChecks = w.acceptance_checks ? JSON.parse(String(w.acceptance_checks)) as AcceptanceChecks : null;
    return sum + acceptance.length - evidenceGaps({acceptance,evidence,acceptanceChecks}, w.run === null ? null : String(w.run)).length;
  }, 0);
  // Richness and stability: the work items on the default branch (integration.ts records each merge), and those whose latest run has a passing test run as proof.
  const mergedIds = new Set(all(
    `SELECT DISTINCT i.work_item_id id FROM integrations i JOIN projects p ON p.id = i.project_id WHERE i.project_id = ? AND i.state = 'completed' AND i.target_branch = p.default_branch`, P).map((r) => String(r.id)));
  const mergedGreen = workItems.filter((w) => mergedIds.has(String(w.id)) && evidenceOf(w).some((e) => e.kind === 'test' && (e.runId === null || e.runId === w.run))).length;
  const errorTickets = one(`SELECT count(*) n, coalesce(sum(event_count), 0) reports FROM error_tickets WHERE project_id = ?`, P);
  // Cleanliness: findings per attempt the reviewers judged, and rework: an attempt whose predecessor in the same phase was
  // approved (then sent back by the tests, the try-out or a proof gap) or sent back although its reviews found nothing.
  const reviewedAttempts = one(`SELECT count(DISTINCT r.attempt_id) n FROM reviews r JOIN executions e ON e.id = r.execution_id WHERE e.project_id = ?`, P);
  const attempts = one(`SELECT count(*) n FROM phase_attempts a JOIN runs r ON r.id = a.run_id WHERE r.project_id = ?`, P);
  const rework = one(
    `SELECT count(*) n FROM phase_attempts a JOIN runs r ON r.id = a.run_id
     JOIN phase_attempts p ON p.run_id = a.run_id AND p.phase = a.phase AND p.attempt = a.attempt - 1
     WHERE r.project_id = ? AND (p.state IN ('approved', 'complete')
       OR (p.state = 'revision_requested' AND EXISTS (SELECT 1 FROM reviews v WHERE v.attempt_id = p.id)
         AND NOT EXISTS (SELECT 1 FROM reviews v WHERE v.attempt_id = p.id AND (v.verdict <> 'approved' OR json_array_length(v.findings) > 0))))`, P);
  // Efficiency: every kind of question a task put to the person (chatTasks.ts TASK_WAITING), not only the stuck ones above.
  const questionKinds = all(
    `SELECT json_extract(payload, '$.status') kind, count(*) n FROM events WHERE project_id = ? AND type = 'chat.task_updated'
     AND json_extract(payload, '$.status') IN (${QUESTION_KINDS.map((k) => `'${k}'`).join(', ')}) GROUP BY kind ORDER BY kind`, P);
  const phaseAttempts = all(`SELECT a.phase, count(*) n FROM phase_attempts a JOIN runs r ON r.id = a.run_id WHERE r.project_id = ? GROUP BY a.phase`, P);
  const byProvider = all(`SELECT provider, count(DISTINCT agent_id) n FROM executions WHERE project_id = ? GROUP BY provider`, P);
  const byModel = all(`SELECT coalesce(model, 'unset') model, count(DISTINCT agent_id) n FROM executions WHERE project_id = ? GROUP BY model ORDER BY model`, P);
  const settings = all(`SELECT key, value FROM settings`);

  const roleStats = (role: ExecutionRole): RoleStats => {
    const r = byRole.find((row) => row.role === role);
    return { count: num(r?.n), failed: num(r?.failed), minutes: num(r?.minutes), usd: num(r?.usd), priced: num(r?.priced) };
  };
  const lead = roleStats('lead');
  const reviewer = roleStats('reviewer');
  const snapshot: Record<string, number | boolean> = {};
  for (const [key, fallback] of Object.entries(SETTING_DEFAULTS)) {
    if (typeof fallback !== 'number' && typeof fallback !== 'boolean') continue;
    const saved = settings.find((row) => row.key === key);
    const value = saved ? JSON.parse(String(saved.value)) as unknown : fallback;
    snapshot[key] = typeof value === typeof fallback ? value as number | boolean : fallback;
  }
  const kindOf = (phase: string): PhaseKind => (Object.hasOwn(PHASES, phase) ? PHASES[phase as PhaseId].kind : 'unknown');

  return {
    harness: harnessStats(db, projectId),
    dynamic: dynamicStats(db, projectId),
    modelSelection: modelSelectionStats(db, projectId),
    version: runtimeVersion().version,
    workItems: {
      byState: counts(STATES, items, 'state', 'n'),
      byType: counts(WORK_ITEM_TYPES, types, 'type', 'n'),
      byWeight: counts(WEIGHTS, weights, 'weight', 'n', 'normal'),
    },
    runs: {
      count: num(runs.n), executionsUsed: num(runs.used), executionBudget: num(runs.budget), restarts: num(runs.restarts), budgetExhausted: num(runs.exhausted),
      wallMinutes: minutes(span.first, span.last),
      stalled: num(stalledRuns.n), restartsSkipped: num(skippedRestarts.n), revisionRounds: num(rounds.n),
    },
    executions: {
      byRole: { lead, reviewer },
      failedByClass: ordered(errors, 'cls', 'n'),
      usd: lead.usd + reviewer.usd,
      unpriced: lead.count - lead.priced + reviewer.count - reviewer.priced,
    },
    reviews: {
      verdicts: mostFrequentFirst(counts(REVIEW_VERDICTS, verdicts, 'verdict', 'n')),
      findings: findings.length,
      repeatedFindings: repeated,
      reviewedAttempts: num(reviewedAttempts.n),
      attempts: num(attempts.n),
      reworkAfterApproval: num(rework.n),
      ...seatStats(db, projectId),
    },
    criteria: {
      acceptance: { total: acceptanceCriteria, proven: acceptanceProven, evidenceRecorded: hasEvidence },
      roadmap: { total: num(criteria.n), proven: num(proven.n) },
    },
    merged: { noted: num(note('merged')?.n), workItems: mergedIds.size, withGreenTests: mergedGreen },
    errors: { tickets: num(errorTickets.n), reports: num(errorTickets.reports) },
    person: {
      questions: questions.length,
      questionsByKind: counts(QUESTION_KINDS, questionKinds, 'kind', 'n'),
      firstQuestionMinutes: questions[0] ? minutes(span.first, questions[0].created_at) : null,
      messages: num(userMessages.n),
      speakerFailed: num(speakerFailed.n),
      internalBlocks: num(internalBlocks.n),
      waysChosen: num(note('unblock_chosen')?.n),
      waysAssumed: num(note('unblock_chosen')?.assumed),
    },
    knowledge: {
      decisions: num(decisions.n),
      insights: num(note('review_insights')?.counted),
      devlogs: num(devlogs.n),
      repoRules: countRepoRulesInDb(db, P),
      learnedSkills: num(learnedSkills.n),
    },
    phases: { attemptsByKind: counts(PHASE_KINDS, phaseAttempts.map((row) => ({ kind: kindOf(String(row.phase)), n: row.n ?? null })), 'kind', 'n') },
    team: {
      byProvider: counts(Object.keys(adapters) as ProviderId[], byProvider, 'provider', 'n'),
      byModel: ordered(byModel, 'model', 'n'),
    },
    settings: snapshot,
  };
}

/** Internal ids join durable evidence only; every returned field is numeric or a fixed enumeration. */
function dynamicStats(db: Db, projectId: string): DynamicStats {
  const all = (sql: string) => db.prepare(sql).all(projectId) as Row[];
  const one = (sql: string) => (db.prepare(sql).get(projectId) ?? {}) as Row;
  const itemColumns = new Set((db.prepare('PRAGMA table_info(work_items)').all() as Array<{name: string}>).map(column => column.name));
  const runColumns = new Set((db.prepare('PRAGMA table_info(runs)').all() as Array<{name: string}>).map(column => column.name));
  const consults = all(`SELECT r.work_item_id item, json_extract(c.value,'$.questionId') question,
    json_extract(c.value,'$.questionFingerprint') fingerprint, json_extract(c.value,'$.role') role,
    json_extract(c.value,'$.outcome') outcome, json_extract(c.value,'$.durationMs') duration
    FROM phase_attempts a JOIN runs r ON r.id=a.run_id, json_each(a.selection,'$.dynamicConsults') c
    WHERE r.project_id=? AND r.template='dynamic'`);
  const caps = all(`SELECT r.work_item_id item, json_extract(c.value,'$.questionId') question,
    json_extract(c.value,'$.questionFingerprint') fingerprint, json_extract(c.value,'$.at') at
    FROM phase_attempts a JOIN runs r ON r.id=a.run_id, json_each(a.selection,'$.dynamicCapQuestions') c
    WHERE r.project_id=? AND r.template='dynamic'`);
  // Keep the broker's identity rule: a shared id OR normalized-question digest connects renamed rounds.
  const parent = new Map<string, string>();
  const root = (key: string): string => {
    const next = parent.get(key);
    if (!next) { parent.set(key, key); return key; }
    if (next === key) return key;
    const found = root(next); parent.set(key, found); return found;
  };
  const key = (row: Row, field: 'question' | 'fingerprint') => typeof row[field] === 'string' && row[field] ? JSON.stringify([row.item,field,row[field]]) : null;
  const identity = (row: Row) => key(row,'question') ?? key(row,'fingerprint');
  for (const row of [...consults, ...caps]) {
    const id = key(row,'question'), fingerprint = key(row,'fingerprint');
    if (id) root(id); if (fingerprint) root(fingerprint);
    if (id && fingerprint) parent.set(root(fingerprint),root(id));
  }
  const perItem = new Map(all(`SELECT w.id FROM work_items w WHERE w.project_id=? AND w.deleted_at IS NULL
    AND (w.template='dynamic' OR EXISTS (SELECT 1 FROM runs r WHERE r.work_item_id=w.id AND r.template='dynamic'))`).map(row => [String(row.id),0]));
  const rounds = new Map<string, number>();
  for (const row of consults) {
    if (perItem.has(String(row.item))) perItem.set(String(row.item),perItem.get(String(row.item))!+1);
    const id = identity(row); if (id) rounds.set(root(id),(rounds.get(root(id)) ?? 0)+1);
  }
  const histogram = (values: Iterable<number>) => {
    const bins = new Map<number,number>();
    for (const value of values) bins.set(value,(bins.get(value) ?? 0)+1);
    return [...bins].sort(([a],[b]) => a-b);
  };
  const capTimes = new Map<string,number>();
  for (const row of caps) {
    const id = identity(row), at = Date.parse(String(row.at));
    if (id && Number.isFinite(at)) capTimes.set(root(id),Math.min(capTimes.get(root(id)) ?? Infinity,at));
  }
  const afterCap = new Map<string,{ assumed: boolean; known: boolean }>();
  const decisions = all(`SELECT d.work_item_id item, q.value question, v.created_at at,
      json_extract(v.provenance,'$.assumed') assumed, json_extract(v.provenance,'$.decisions[' || q.key || ']') choice
    FROM knowledge_revisions v JOIN knowledge_documents d ON d.id=v.document_id,
      json_each(v.provenance,'$.questionIds') q
    WHERE d.project_id=? AND json_extract(v.provenance,'$.source')='review_decision'
      AND json_extract(v.provenance,'$.phase')='dynamic'
      AND COALESCE(json_extract(v.provenance,'$.personConfirmed'),0) != 1`);
  for (const row of decisions) {
    const id = key(row,'question');
    if (!id || !parent.has(id) || typeof row.choice !== 'string' || !row.choice.trim()) continue;
    const group = root(id), at = Date.parse(String(row.at)), cappedAt = capTimes.get(group);
    if (cappedAt === undefined || !Number.isFinite(at) || at < cappedAt) continue;
    const prior = afterCap.get(group);
    afterCap.set(group,{assumed:prior?.assumed === true || row.assumed === 1,known:prior?.known === true || row.assumed === 0 || row.assumed === 1});
  }
  const checks = one(`SELECT SUM(CASE WHEN json_type(a.selection,'$.dynamicFinalReview')='object' THEN 1 ELSE 0 END) n,
    SUM(json_extract(a.selection,'$.dynamicFinalReview.status')='approved') approved,
    SUM(json_extract(a.selection,'$.dynamicFinalReview.status')='changes_requested') rejected,
    SUM(CASE WHEN json_type(a.selection,'$.dynamicOwnerQuestion')='object' THEN 1 ELSE 0 END) owner
    FROM phase_attempts a JOIN runs r ON r.id=a.run_id WHERE r.project_id=? AND r.template='dynamic'`);
  const items = itemColumns.has('dynamic_state') ? one(`SELECT SUM(json_extract(dynamic_state,'$.reserve')=1) reserve,
    SUM(COALESCE(json_extract(dynamic_state,'$.businessExecutionCount'),0)) business FROM work_items WHERE project_id=?`) : {};
  const proposals = one(`SELECT COUNT(DISTINCT p.value) n FROM events e, json_each(e.payload,'$.proposalIds') p
    WHERE e.project_id=? AND e.type='dynamic.proposal_resolved' AND json_extract(e.payload,'$.result')='roadmap'
      AND p.type='text' AND length(p.value)>0`);
  const recoveryRows = all(`SELECT e.id, json_extract(e.payload,'$.decisionOwner') owner, r.id run, r.state state
    FROM events e JOIN work_items w ON w.id=json_extract(e.payload,'$.workItemId') AND w.project_id=e.project_id
    LEFT JOIN runs r ON r.id=json_extract(e.payload,'$.runId') AND r.project_id=e.project_id AND r.work_item_id=w.id AND r.template='dynamic'
    WHERE e.project_id=? AND e.type='chat.recovery_strategy' AND (r.id IS NOT NULL OR w.template='dynamic') ORDER BY e.id`);
  const byOwner: DynamicStats['recovery']['byOwner'] = {project_lead:0,cortex:0,person:0,unknown:0};
  const results: DynamicStats['recovery']['results'] = {active:0,waiting_approval:0,paused:0,blocked:0,failed:0,cancelled:0,completed:0,superseded:0,unknown:0};
  const latest = new Map<string,number>();
  for (const row of recoveryRows) if (row.run !== null) latest.set(String(row.run),num(row.id));
  for (const row of recoveryRows) {
    const owner = String(row.owner) as keyof typeof byOwner;
    byOwner[Object.hasOwn(byOwner,owner) ? owner : 'unknown'] += 1;
    const state = row.run === null ? 'unknown' : latest.get(String(row.run)) !== num(row.id) ? 'superseded' : String(row.state) as keyof typeof results;
    results[Object.hasOwn(results,state) ? state : 'unknown'] += 1;
  }
  const config = all(`SELECT json_extract(payload,'$.revision') revision FROM events WHERE project_id=? AND type='project.dynamic_workflow_changed'`);
  const revisions = [...new Set(config.map(row => num(row.revision)).filter(revision => Number.isSafeInteger(revision) && revision > 0))].sort((a,b)=>a-b);
  const effective = one(`SELECT json_extract(settings,'$.dynamicWorkflow.revision') revision FROM projects WHERE id=?`).revision;
  const contractRevisions = runColumns.has('dynamic_contract') ? all(`SELECT json_extract(dynamic_contract,'$.revision') revision, COUNT(*) n FROM runs
    WHERE project_id=? AND template='dynamic' AND json_type(dynamic_contract,'$.revision')='integer' GROUP BY revision ORDER BY revision`)
    .map(row => ({revision:num(row.revision),runs:num(row.n)})) : [];
  return {
    runs:num(one("SELECT COUNT(*) n FROM runs WHERE project_id=? AND template='dynamic'").n),consultations:consults.length,
    failedConsultations:consults.filter(row=>['failed','timed_out','cancelled','interrupted'].includes(String(row.outcome))).length,
    consultationMs:consults.reduce((sum,row)=>sum+Math.max(0,num(row.duration)),0),
    consultedItems:[...perItem.values()].filter(value=>value>0).length,
    consultsPerItem:histogram(perItem.values()).map(([consults,items])=>({consults,items})),
    roundsPerQuestion:histogram(rounds.values()).map(([rounds,questions])=>({rounds,questions})),
    capQuestions:capTimes.size,decidedAfterCap:afterCap.size,assumedAfterCap:[...afterCap.values()].filter(value=>value.assumed).length,
    unknownBasisAfterCap:[...afterCap.values()].filter(value=>!value.known).length,
    finalChecks:num(checks.n),approvedChecks:num(checks.approved),rejectedChecks:num(checks.rejected),ownerQuestions:num(checks.owner),
    reserveItems:num(items.reserve),roadmapProposals:num(proposals.n),businessChecks:num(items.business),
    byRole:counts(['draft','spec','opinion','unblock'],consults.map(row=>({...row,n:1})),'role','n'),
    recovery:{decisions:recoveryRows.length,byOwner,results},
    configuration:{changes:config.length,revisions,effectiveRevision:Number.isSafeInteger(num(effective)) && num(effective)>=0 ? num(effective) : 0,contractRevisions},
  };
}

/** Aggregate only executions with a recorded routing decision; old executions remain unclassified. */
/** Each review counted under its seat's mode and its CLI, with the findings only it named in its attempt (`sameFinding`). */
function seatStats(db: Db, projectId: string): Pick<RunRecord['reviews'], 'bySeat' | 'byProvider'> {
  const rows = db.prepare(
    `SELECT r.attempt_id attempt, r.reviewer_agent_id agent, r.provider, r.findings, a.selection
     FROM reviews r JOIN executions e ON e.id = r.execution_id JOIN phase_attempts a ON a.id = r.attempt_id
     WHERE e.project_id = ? ORDER BY r.created_at, r.rowid`).all(projectId) as Array<{ attempt: string; agent: string; provider: string; findings: string; selection: string | null }>;
  const empty = (): SeatStats => ({ reviews: 0, findings: 0, unique: 0 });
  const bySeat = Object.fromEntries(SEAT_MODES.map((mode) => [mode, empty()])) as RunRecord['reviews']['bySeat'];
  const byProvider = Object.fromEntries((Object.keys(adapters) as ProviderId[]).map((id) => [id, empty()])) as RunRecord['reviews']['byProvider'];
  const parse = <T>(text: string | null, fallback: T): T => { try { return (text ? JSON.parse(text) : fallback) as T; } catch { return fallback; } };
  const reviews = rows.map((row) => {
    const seat = parse<{ reviewers?: Array<{ agentId?: string; mode?: string }> }>(row.selection, {}).reviewers?.find((s) => s.agentId === row.agent);
    const raw = parse<Array<Record<string, unknown>>>(row.findings, []);
    const findings = (Array.isArray(raw) ? raw : []).map((f) => ({
      location: String(f.location ?? f.file ?? ''), evidence: String(f.evidence ?? f.title ?? ''), fix: String(f.fix ?? ''),
    }) as Finding);
    return { ...row, mode: seat?.mode === 'challenge' ? 'challenge' as const : 'verify' as const, findings };
  });
  for (const review of reviews) {
    const others = reviews.filter((r) => r !== review && r.attempt === review.attempt).flatMap((r) => r.findings);
    const unique = review.findings.filter((f) => !others.some((o) => sameFinding(f, o))).length;
    for (const stats of [bySeat[review.mode], byProvider[review.provider as ProviderId]]) {
      if (!stats) continue;
      stats.reviews += 1; stats.findings += review.findings.length; stats.unique += unique;
    }
  }
  return { bySeat, byProvider };
}

function modelSelectionStats(db: Db, projectId: string): ModelSelectionStats {
  const routed = `WITH choices AS (
    SELECT json_extract(payload, '$.executionId') execution_id, max(id) event_id FROM events
    WHERE project_id = ? AND type = 'execution.started' AND json_type(payload, '$.modelSelection') = 'object'
    GROUP BY json_extract(payload, '$.executionId')
  ), routed AS (
    SELECT e.*, json_extract(v.payload, '$.modelSelection.tier') tier,
      json_extract(v.payload, '$.modelSelection.escalated') escalated
    FROM choices c JOIN events v ON v.id = c.event_id
    JOIN executions e ON e.id = c.execution_id AND e.project_id = v.project_id
  )`;
  const rows = db.prepare(`${routed}
    SELECT tier, count(*) n, sum(state = 'succeeded') succeeded, sum(state = 'failed') failed,
      round(sum((julianday(finished_at) - julianday(started_at)) * 86400000)) duration,
      sum(json_extract(usage, '$.inputTokens')) input, sum(json_extract(usage, '$.outputTokens')) output,
      sum(json_extract(usage, '$.costUsd')) cost, count(json_extract(usage, '$.costUsd')) priced
    FROM routed GROUP BY tier`).all(projectId) as Row[];
  // keyword-ok: these are machine-owned execution step identifiers, never natural-language titles or prompts.
  const outcomes = db.prepare(`${routed}, lead_steps AS (
    SELECT e.*, e.rowid execution_order, a.phase, a.attempt, a.state attempt_state,
      a.id || ':lead:' || e.agent_id base_key
    FROM executions e JOIN phase_attempts a ON a.id=e.attempt_id WHERE e.role='lead'
  ), phase_leads AS (
    SELECT * FROM lead_steps WHERE step_key=base_key OR
      (substr(step_key,1,length(base_key)+6)=base_key || ':retry' AND length(step_key)>length(base_key)+6
        AND substr(step_key,length(base_key)+7) NOT GLOB '*[^0-9]*')
  )
    SELECT e.tier, count(DISTINCT e.attempt_id) attempts,
      count(DISTINCT CASE WHEN a.attempt_state IN ('approved','complete') AND e.state='succeeded' THEN a.attempt_id END) completed,
      count(DISTINCT CASE WHEN a.attempt_state IN ('approved','complete') AND e.state='succeeded' AND a.attempt=1
        AND (SELECT count(*) FROM phase_leads x WHERE x.attempt_id=a.attempt_id)=1 THEN a.attempt_id END) first_pass,
      sum(EXISTS (SELECT 1 FROM phase_leads x WHERE x.run_id=e.run_id AND x.phase=a.phase
          AND x.execution_order<a.execution_order)) retries
    FROM routed e JOIN phase_leads a ON a.id=e.id GROUP BY e.tier`).all(projectId) as Row[];
  const observed = (value: Row[string] | undefined): number | null => value == null ? null : Number(value);
  const byTier = Object.fromEntries((['light', 'balanced', 'strong'] as const).map(tier => {
    const row = rows.find(row => row.tier === tier);
    const outcome = outcomes.find(row => row.tier === tier);
    return [tier, { outcomes:{attempts:num(outcome?.attempts),completedAttempts:num(outcome?.completed),firstPassAttempts:num(outcome?.first_pass),retryExecutions:num(outcome?.retries)}, executions: num(row?.n), succeeded: num(row?.succeeded), failed: num(row?.failed),
      durationMs: observed(row?.duration), inputTokens: observed(row?.input), outputTokens: observed(row?.output),
      reportedCostUsd: observed(row?.cost), costObservations: num(row?.priced) }];
  })) as ModelSelectionStats['byTier'];
  const escalations = db.prepare(`${routed} SELECT count(*) n FROM (
    SELECT DISTINCT run_id, attempt_id, agent_id FROM routed WHERE escalated = 1
  )`).get(projectId) as Row;
  const first = db.prepare(`${routed} SELECT count(*) completed,
    sum(NOT EXISTS (SELECT 1 FROM phase_attempts a WHERE a.run_id = r.id AND a.attempt > 1)
      AND NOT EXISTS (SELECT 1 FROM executions e WHERE e.run_id = r.id AND e.state <> 'succeeded')) first_pass
    FROM runs r WHERE r.id IN (SELECT run_id FROM routed) AND r.state = 'completed'`).get(projectId) as Row;
  const completedRuns = num(first.completed), firstPassRuns = num(first.first_pass);
  return { byTier, escalations: num(escalations.n), firstPass: { completedRuns, firstPassRuns, rate: completedRuns ? firstPassRuns / completedRuns : null },
    selectionAccuracy: null, unnecessaryRetries: null, billedApiCostUsd: null };
}

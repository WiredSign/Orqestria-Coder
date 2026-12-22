/**
 * Autonomous Self-Cleaning Learning Hygiene (Phase 6 — Closed-Loop Telemetry,
 * Semantic Consolidation, Empirical Promotion & Safe Archiving).
 *
 * Operates exclusively on structural provenance (`byPerson`, `origin`, `reviewed_by`, `humanProtected`),
 * zero-quota multilingual vector embeddings (`embedText`, `cosineSimilarity`), and empirical
 * execution outcomes (`phase_attempts` clean first-pass lift, revision delta, prompt char cost).
 *
 * Hard Safety Invariant:
 *   - NEVER modifies, merges away, deactivates, or archives:
 *     1. Any `KnowledgeDocument` with `humanProtected === true`
 *     2. Any `RepoLessonRule` with `byPerson === true`
 *     3. Any `Skill` with `origin !== 'learned'` or reviewed/trusted by a human actor
 */
import { m, type Locale } from '@orqestria/i18n';
import type { Db } from '../db.ts';
import type { EventStore } from '../events.ts';
import type { KnowledgeStore } from '../knowledge.ts';
import { cosineSimilarity, embedText } from '../semanticIndex.ts';
import type { SkillRegistry } from '../skills.ts';
import {
  MEMORY_QUARANTINE_KEY,
  readMemoryQuarantine,
  type InjectedMemoryFootprint,
  type MemoryQuarantineEntry,
  type MemoryQuarantineRecord,
} from './creditAssignment.ts';
import {
  readRepoLessons,
  writeRepoLessons,
  type RepoLessonRule,
} from './repoLessons.ts';

export const ARCHIVED_LESSONS_KEY = 'lessons:archived';

export const HYGIENE_MIN_INJECTED_RUNS = 3;
export const HYGIENE_MIN_BLOAT_RUNS = 5;
export const HYGIENE_MIN_BASELINE_RUNS = 2;
export const HYGIENE_PROMOTION_UPLIFT = 0.15;
export const HYGIENE_PROMOTION_CLEAN_RATE = 0.75;
export const HYGIENE_RETIRE_NEGATIVE_UPLIFT = -0.15;
export const HYGIENE_BLOAT_CHAR_THRESHOLD = 600;
export const HYGIENE_SEMANTIC_DEDUP_COSINE = 0.44;
export const HYGIENE_SEMANTIC_STRONG_COSINE = 0.62;

const SYSTEM_ACTORS: ReadonlySet<string> = new Set([
  'orchestrator',
  'runtime',
  'Orqestria',
  'agent',
]);

export interface LearnedArtifactTelemetry {
  kind: 'repo_rule' | 'learned_skill';
  id: string;
  contentHash?: string;
  injectedRuns: number;
  baselineRuns: number;
  cleanFirstPassRate: number;
  baselineCleanRate: number;
  uplift: number;
  avgRevisionsSaved: number;
  tokenCostChars: number;
  netEfficiencyScore: number;
}

export interface ArchivedRepoLessonRule extends RepoLessonRule {
  archivedAt: string;
  archiveReason: 'negative_uplift' | 'zero_lift_token_bloat';
  uplift: number;
  injectedRuns: number;
}

export interface ArchivedLessonsRecord {
  version: 1;
  rules: ArchivedRepoLessonRule[];
}

export interface AutonomousHygieneReport {
  telemetry: LearnedArtifactTelemetry[];
  consolidatedRuleCount: number;
  promotedRuleIds: string[];
  promotedSkillIds: string[];
  archivedRuleIds: string[];
  retiredSkillIds: string[];
}

interface AttemptOutcomeSample {
  clean: boolean;
  extraAttempts: number;
  weight: 'light' | 'normal' | 'heavy';
  rules: Set<string>;
  skills: Set<string>;
}

interface StoredSkillRow {
  id: string;
  name: string;
  origin: string;
  project_id: string | null;
  content_hash: string;
  body: string;
  executable: string;
  trust: string;
  status: string;
  reviewed_by: string | null;
}

function isMachineManagedLearnedSkill(row: StoredSkillRow): boolean {
  if (row.origin !== 'learned' || row.status !== 'available') return false;
  if (row.reviewed_by !== null && !SYSTEM_ACTORS.has(row.reviewed_by)) return false;
  try {
    const exec = JSON.parse(row.executable) as unknown[];
    if (Array.isArray(exec) && exec.length > 0) return false;
  } catch {
    return false;
  }
  return true;
}

function loadProjectOutcomeSamples(db: Db, projectId: string): AttemptOutcomeSample[] {
  const outcomeSql =
    "SELECT pa.state AS state, pa.selection AS selection, COALESCE(CASE WHEN json_valid(wi.run_policy) THEN json_extract(wi.run_policy, '$.weight') END, 'normal') AS item_weight, (SELECT MAX(pa2.attempt) FROM phase_attempts pa2 WHERE pa2.run_id = pa.run_id AND pa2.phase = pa.phase) AS max_attempt FROM phase_attempts pa JOIN runs r ON r.id = pa.run_id JOIN work_items wi ON wi.id = r.work_item_id WHERE r.project_id = ? AND pa.attempt = 1 AND pa.state IN ('approved', 'complete', 'revision_requested', 'failed')"; // i18n-ignore: internal SQL.
  const rows = db.prepare(outcomeSql).all(projectId) as Array<{
    state: string;
    selection: string;
    item_weight: 'light' | 'normal' | 'heavy';
    max_attempt: number;
  }>;

  const samples: AttemptOutcomeSample[] = [];
  for (const row of rows) {
    let injected: InjectedMemoryFootprint | undefined;
    try {
      const parsed = JSON.parse(row.selection) as { injectedMemory?: InjectedMemoryFootprint };
      injected = parsed.injectedMemory;
    } catch {
      continue;
    }
    if (!injected) continue;
    const maxAttempt = Math.max(1, Number(row.max_attempt || 1));
    const clean = (row.state === 'approved' || row.state === 'complete') && maxAttempt === 1;
    samples.push({
      clean,
      extraAttempts: Math.max(0, maxAttempt - 1),
      weight: injected.weight ?? row.item_weight ?? 'normal',
      rules: new Set(injected.repoRuleIds ?? []),
      skills: new Set(injected.skillHashes ?? []),
    });
  }
  return samples;
}

function evaluateSampleSplit(
  samples: readonly AttemptOutcomeSample[],
  predicate: (sample: AttemptOutcomeSample) => boolean,
  tokenCostChars: number,
): Omit<LearnedArtifactTelemetry, 'kind' | 'id' | 'contentHash'> {
  const inAll = samples.filter(predicate);
  const outAll = samples.filter((s) => !predicate(s));

  const cleanFirstPassRate = inAll.length > 0 ? inAll.filter((s) => s.clean).length / inAll.length : 0;
  const baselineCleanRate = outAll.length > 0 ? outAll.filter((s) => s.clean).length / outAll.length : 0;

  let uplift = 0;
  if (inAll.length > 0 && outAll.length > 0) {
    const weights: ReadonlyArray<'light' | 'normal' | 'heavy'> = ['light', 'normal', 'heavy'];
    let weightedDiff = 0;
    let totalMass = 0;
    for (const w of weights) {
      const wIn = inAll.filter((s) => s.weight === w);
      const wOut = outAll.filter((s) => s.weight === w);
      if (wIn.length >= 2 && wOut.length >= 2) {
        const pIn = wIn.filter((s) => s.clean).length / wIn.length;
        const pOut = wOut.filter((s) => s.clean).length / wOut.length;
        const mass = wIn.length + wOut.length;
        weightedDiff += mass * (pIn - pOut);
        totalMass += mass;
      }
    }
    uplift = totalMass > 0 ? weightedDiff / totalMass : cleanFirstPassRate - baselineCleanRate;
  }

  const avgInExtra =
    inAll.length > 0 ? inAll.reduce((acc, s) => acc + s.extraAttempts, 0) / inAll.length : 0;
  const avgOutExtra =
    outAll.length > 0 ? outAll.reduce((acc, s) => acc + s.extraAttempts, 0) / outAll.length : 0;
  const avgRevisionsSaved = inAll.length > 0 && outAll.length > 0 ? avgOutExtra - avgInExtra : 0;

  // Net efficiency rewards empirical clean-pass uplift and saved revision loops, penalized by prompt character cost.
  const netEfficiencyScore = Number(
    (uplift * 1000 + avgRevisionsSaved * 250 - tokenCostChars / 20).toFixed(2),
  );

  return {
    injectedRuns: inAll.length,
    baselineRuns: outAll.length,
    cleanFirstPassRate: Number(cleanFirstPassRate.toFixed(4)),
    baselineCleanRate: Number(baselineCleanRate.toFixed(4)),
    uplift: Number(uplift.toFixed(4)),
    avgRevisionsSaved: Number(avgRevisionsSaved.toFixed(4)),
    tokenCostChars,
    netEfficiencyScore,
  };
}

/**
 * Computes closed-loop empirical clean-pass uplift, saved revisions, and prompt token cost
 * for machine-learned repo rules (`!byPerson`) and machine-learned skills (`origin === 'learned'`).
 */
export function computeLearnedArtifactTelemetry(
  db: Db,
  knowledge: KnowledgeStore,
  _skills: SkillRegistry | undefined,
  projectId: string,
): LearnedArtifactTelemetry[] {
  const samples = loadProjectOutcomeSamples(db, projectId);
  const out: LearnedArtifactTelemetry[] = [];

  const repoRules = readRepoLessons(knowledge, projectId).record.rules;
  for (const rule of repoRules) {
    if (rule.byPerson) continue;
    const tokenCostChars = rule.rule.length + (rule.modulePath === 'root' ? 2 : rule.modulePath.length + 5);
    const metrics = evaluateSampleSplit(samples, (s) => s.rules.has(rule.id), tokenCostChars);
    out.push({
      kind: 'repo_rule',
      id: rule.id,
      ...metrics,
    });
  }

  const learnedSkillsSql =
    "SELECT id, name, origin, project_id, content_hash, body, executable, trust, status, reviewed_by FROM skills WHERE project_id = ? AND origin = 'learned' AND status = 'available'"; // i18n-ignore: internal SQL.
  const skillRows = db.prepare(learnedSkillsSql).all(projectId) as unknown as StoredSkillRow[];

  for (const row of skillRows) {
    if (!isMachineManagedLearnedSkill(row)) continue;
    const tokenCostChars = Math.min(row.body.length, 6_000);
    const metrics = evaluateSampleSplit(samples, (s) => s.skills.has(row.content_hash), tokenCostChars);
    out.push({
      kind: 'learned_skill',
      id: row.id,
      contentHash: row.content_hash,
      ...metrics,
    });
  }

  return out;
}

export function readArchivedLessons(knowledge: KnowledgeStore, projectId: string): ArchivedLessonsRecord {
  const doc = knowledge.documentByKey(projectId, ARCHIVED_LESSONS_KEY);
  if (!doc) return { version: 1, rules: [] };
  const rev = knowledge.revision(doc.id, doc.currentVersion);
  const stored = rev.provenance.archivedLessons as ArchivedLessonsRecord | undefined;
  if (stored && stored.version === 1 && Array.isArray(stored.rules)) {
    return stored;
  }
  return { version: 1, rules: [] };
}

function formatArchivedLessonsMarkdown(record: ArchivedLessonsRecord, locale?: Locale): string {
  const options = locale ? { locale } : undefined;
  const lines = [m.srv_lessons_archive_intro({}, options), ''];
  for (const rule of record.rules) {
    const scope = rule.modulePath === 'root' ? '' : `[${rule.modulePath}] `;
    lines.push(
      m.srv_lessons_archive_entry(
        {
          scope,
          rule: rule.rule,
          uplift: rule.uplift.toFixed(2),
          runs: String(rule.injectedRuns),
        },
        options,
      ),
    );
  }
  return `${lines.join('\n')}\n`;
}

function writeArchivedLessons(
  knowledge: KnowledgeStore,
  projectId: string,
  record: ArchivedLessonsRecord,
  locale?: Locale,
): void {
  const existingDoc = knowledge.documentByKey(projectId, ARCHIVED_LESSONS_KEY);
  if (existingDoc?.humanProtected) return;
  const options = locale ? { locale } : undefined;
  knowledge.writeRevision({
    projectId,
    canonicalKey: ARCHIVED_LESSONS_KEY,
    docType: 'note',
    title: m.srv_lessons_archive_doc_title({}, options),
    content: formatArchivedLessonsMarkdown(record, locale),
    provenance: { source: 'autonomous_learning_hygiene', archivedLessons: record },
    actor: 'orchestrator',
  });
}

function appendQuarantineEntries(
  knowledge: KnowledgeStore,
  projectId: string,
  newEntries: readonly MemoryQuarantineEntry[],
): void {
  if (!newEntries.length) return;
  const existingDoc = knowledge.documentByKey(projectId, MEMORY_QUARANTINE_KEY);
  if (existingDoc?.humanProtected) return;

  const current = readMemoryQuarantine(knowledge, projectId);
  const map = new Map(current.entries.map((e) => [`${e.kind}:${e.id}`, e]));
  let added = false;
  for (const entry of newEntries) {
    const key = `${entry.kind}:${entry.id}`;
    if (!map.has(key)) {
      map.set(key, entry);
      added = true;
    }
  }
  if (!added) return;
  const updated: MemoryQuarantineRecord = { version: 1, entries: [...map.values()] };
  knowledge.writeRevision({
    projectId,
    canonicalKey: MEMORY_QUARANTINE_KEY,
    docType: 'note',
    title: 'Quarantined negative-transfer memory items', // i18n-ignore: internal JSON quarantine note
    content: JSON.stringify(updated, null, 2),
    provenance: { source: 'autonomous_learning_hygiene', quarantine: updated },
    actor: 'orchestrator',
  });
}

function shareFileAnchor(a: RepoLessonRule, b: RepoLessonRule): boolean {
  if (!a.files.length || !b.files.length) return false;
  const setA = new Set(a.files);
  return b.files.some((f) => setA.has(f));
}

function areRulesSemanticallyRedundant(
  a: RepoLessonRule,
  vecA: Float32Array,
  b: RepoLessonRule,
  vecB: Float32Array,
): boolean {
  if (a.modulePath !== b.modulePath) return false;
  const sim = cosineSimilarity(vecA, vecB);
  if (sim >= HYGIENE_SEMANTIC_STRONG_COSINE) return true;
  return sim >= HYGIENE_SEMANTIC_DEDUP_COSINE && shareFileAnchor(a, b);
}

/**
 * Runs closed-loop autonomous hygiene on a project's machine-learned rules and skills:
 *   1. Consolidates semantically redundant `!byPerson` repo rules in the same module.
 *   2. Promotes empirically proven non-executable `origin === 'learned'` skills & boosts proven rules.
 *   3. Archives/retires harmful or zero-lift token-bloated `!byPerson` rules and machine-learned skills.
 *   4. Strictly preserves all `humanProtected` documents, `byPerson` rules, and human-authored/reviewed skills.
 */
export function runAutonomousLearningHygiene(input: {
  db: Db;
  knowledge: KnowledgeStore;
  skills?: SkillRegistry | undefined;
  events: EventStore;
  projectId: string;
  locale?: Locale;
}): AutonomousHygieneReport {
  const { db, knowledge, skills, events, projectId, locale } = input;
  const stamp = new Date().toISOString();

  const telemetry = computeLearnedArtifactTelemetry(db, knowledge, skills, projectId);
  const ruleStats = new Map(
    telemetry.filter((t) => t.kind === 'repo_rule').map((t) => [t.id, t]),
  );
  const skillStats = new Map(
    telemetry.filter((t) => t.kind === 'learned_skill').map((t) => [t.id, t]),
  );

  const promotedRuleIds: string[] = [];
  const promotedSkillIds: string[] = [];
  const archivedRuleIds: string[] = [];
  const retiredSkillIds: string[] = [];
  let consolidatedRuleCount = 0;

  // Guard: if a person manually protected the entire `lessons:repo` document, never touch its rules!
  const repoDoc = knowledge.documentByKey(projectId, 'lessons:repo');
  const currentRepo = readRepoLessons(knowledge, projectId);
  const quarantineAdditions: MemoryQuarantineEntry[] = [];

  if (!repoDoc?.humanProtected && currentRepo.record.rules.length > 0) {
    let repoChanged = false;
    const newlyArchived: ArchivedRepoLessonRule[] = [];

    // Separate immutable human rules (`byPerson: true`) from machine-learned rules (`!byPerson`).
    const humanRules = currentRepo.record.rules.filter((r) => Boolean(r.byPerson));
    const learnedRules = currentRepo.record.rules.filter((r) => !r.byPerson);

    // Step 1: Retire harmful or zero-lift token-bloated machine-learned rules BEFORE consolidation.
    const survivingLearned: RepoLessonRule[] = [];
    for (const rule of learnedRules) {
      const stat = ruleStats.get(rule.id);
      const isHarmful =
        stat !== undefined
        && stat.injectedRuns >= HYGIENE_MIN_INJECTED_RUNS
        && stat.baselineRuns >= HYGIENE_MIN_BASELINE_RUNS
        && stat.uplift <= HYGIENE_RETIRE_NEGATIVE_UPLIFT;
      const isZeroLiftBloated =
        stat !== undefined
        && stat.injectedRuns >= HYGIENE_MIN_BLOAT_RUNS
        && stat.baselineRuns >= HYGIENE_MIN_BASELINE_RUNS
        && stat.uplift <= 0
        && stat.avgRevisionsSaved <= 0
        && stat.tokenCostChars >= HYGIENE_BLOAT_CHAR_THRESHOLD;

      if (isHarmful || isZeroLiftBloated) {
        archivedRuleIds.push(rule.id);
        newlyArchived.push({
          ...rule,
          archivedAt: stamp,
          archiveReason: isHarmful ? 'negative_uplift' : 'zero_lift_token_bloat',
          uplift: stat!.uplift,
          injectedRuns: stat!.injectedRuns,
        });
        quarantineAdditions.push({
          kind: 'repo_rule',
          id: rule.id,
          uplift: stat!.uplift,
          injectedSamples: stat!.injectedRuns,
          baselineSamples: stat!.baselineRuns,
          quarantinedAt: stamp,
        });
        repoChanged = true;
        continue;
      }

      // Boost empirically proven rules so `selectRepoLessonsForPrompt` prioritizes them.
      const isProven =
        stat !== undefined
        && stat.injectedRuns >= HYGIENE_MIN_INJECTED_RUNS
        && stat.baselineRuns >= HYGIENE_MIN_BASELINE_RUNS
        && stat.uplift >= HYGIENE_PROMOTION_UPLIFT
        && stat.cleanFirstPassRate >= HYGIENE_PROMOTION_CLEAN_RATE;
      if (isProven) {
        promotedRuleIds.push(rule.id);
        if (rule.hits < 3) {
          survivingLearned.push({ ...rule, hits: 3 });
          repoChanged = true;
          continue;
        }
      }
      survivingLearned.push(rule);
    }

    // Step 2: Semantic deduplication of surviving machine-learned rules.
    //   - If a `!byPerson` rule is semantically redundant with an existing `byPerson` rule in the
    //     same module, drop the redundant machine copy while keeping the `byPerson` rule 100% verbatim!
    //   - Otherwise consolidate redundant `!byPerson` pairs into the higher-efficiency concise canonical rule.
    const humanVecs = humanRules.map((r) => ({ rule: r, vec: embedText(`${r.modulePath} ${r.rule}`) }));
    const sortedLearned = [...survivingLearned].sort((a, b) => {
      const effA = ruleStats.get(a.id)?.netEfficiencyScore ?? 0;
      const effB = ruleStats.get(b.id)?.netEfficiencyScore ?? 0;
      if (effA !== effB) return effB - effA;
      if (a.hits !== b.hits) return b.hits - a.hits;
      return a.rule.length - b.rule.length;
    });

    const canonicalLearned: Array<{ rule: RepoLessonRule; vec: Float32Array }> = [];
    for (const candidate of sortedLearned) {
      const candVec = embedText(`${candidate.modulePath} ${candidate.rule}`);
      const coveredByHuman = humanVecs.some((h) =>
        areRulesSemanticallyRedundant(h.rule, h.vec, candidate, candVec),
      );
      if (coveredByHuman) {
        consolidatedRuleCount++;
        repoChanged = true;
        continue;
      }

      const existingIdx = canonicalLearned.findIndex((c) =>
        areRulesSemanticallyRedundant(c.rule, c.vec, candidate, candVec),
      );
      if (existingIdx >= 0) {
        const winner = canonicalLearned[existingIdx]!;
        canonicalLearned[existingIdx] = {
          vec: winner.vec,
          rule: {
            ...winner.rule,
            hits: winner.rule.hits + candidate.hits,
            files: [...new Set([...winner.rule.files, ...candidate.files])].slice(0, 6),
            createdAt:
              winner.rule.createdAt <= candidate.createdAt
                ? winner.rule.createdAt
                : candidate.createdAt,
            lastHitAt:
              winner.rule.lastHitAt >= candidate.lastHitAt
                ? winner.rule.lastHitAt
                : candidate.lastHitAt,
          },
        };
        consolidatedRuleCount++;
        repoChanged = true;
        continue;
      }

      canonicalLearned.push({ rule: candidate, vec: candVec });
    }

    if (newlyArchived.length > 0) {
      const archivedRecord = readArchivedLessons(knowledge, projectId);
      const existingArchivedIds = new Set(archivedRecord.rules.map((r) => r.id));
      const mergedArchived = [
        ...archivedRecord.rules,
        ...newlyArchived.filter((r) => !existingArchivedIds.has(r.id)),
      ];
      writeArchivedLessons(knowledge, projectId, { version: 1, rules: mergedArchived }, locale);
    }

    if (repoChanged) {
      writeRepoLessons(knowledge, {
        projectId,
        record: {
          ...currentRepo.record,
          rules: [...humanRules, ...canonicalLearned.map((c) => c.rule)],
        },
        ...(locale ? { locale } : {}),
        actor: 'orchestrator',
      });
    }
  }

  // Step 3: Autonomous Promotion & Retirement of machine-managed `origin === 'learned'` skills.
  if (skills) {
    const learnedSkillsSql =
      "SELECT id, name, origin, project_id, content_hash, body, executable, trust, status, reviewed_by FROM skills WHERE project_id = ? AND origin = 'learned' AND status = 'available'"; // i18n-ignore: internal SQL.
    const skillRows = db.prepare(learnedSkillsSql).all(projectId) as unknown as StoredSkillRow[];

    const activeSkills = skills.activeSkillIds(projectId);

    for (const row of skillRows) {
      if (!isMachineManagedLearnedSkill(row)) continue;
      const stat = skillStats.get(row.id);
      if (!stat) continue;

      const isProven =
        stat.injectedRuns >= HYGIENE_MIN_INJECTED_RUNS
        && stat.baselineRuns >= HYGIENE_MIN_BASELINE_RUNS
        && stat.uplift >= HYGIENE_PROMOTION_UPLIFT
        && stat.cleanFirstPassRate >= HYGIENE_PROMOTION_CLEAN_RATE;

      if (isProven && row.trust === 'untrusted') {
        skills.setTrust(row.id, 'trusted', 'orchestrator');
        if (!activeSkills.has(row.id)) {
          skills.activate(projectId, [row.id], 'orchestrator');
        }
        promotedSkillIds.push(row.id);
        continue;
      }

      const isHarmful =
        stat.injectedRuns >= HYGIENE_MIN_INJECTED_RUNS
        && stat.baselineRuns >= HYGIENE_MIN_BASELINE_RUNS
        && stat.uplift <= HYGIENE_RETIRE_NEGATIVE_UPLIFT;
      const isZeroLiftBloated =
        stat.injectedRuns >= HYGIENE_MIN_BLOAT_RUNS
        && stat.baselineRuns >= HYGIENE_MIN_BASELINE_RUNS
        && stat.uplift <= 0
        && stat.avgRevisionsSaved <= 0
        && stat.tokenCostChars >= HYGIENE_BLOAT_CHAR_THRESHOLD;

      if ((isHarmful || isZeroLiftBloated) && activeSkills.has(row.id)) {
        skills.deactivate(projectId, row.id, 'orchestrator');
        quarantineAdditions.push({
          kind: 'skill_hash',
          id: row.content_hash,
          uplift: stat.uplift,
          injectedSamples: stat.injectedRuns,
          baselineSamples: stat.baselineRuns,
          quarantinedAt: stamp,
        });
        retiredSkillIds.push(row.id);
      }
    }
  }

  if (quarantineAdditions.length > 0) {
    appendQuarantineEntries(knowledge, projectId, quarantineAdditions);
  }

  if (
    consolidatedRuleCount > 0
    || promotedRuleIds.length > 0
    || promotedSkillIds.length > 0
    || archivedRuleIds.length > 0
    || retiredSkillIds.length > 0
  ) {
    events.append({
      projectId,
      type: 'learning.hygiene_completed',
      payload: {
        consolidatedRuleCount,
        promotedRuleIds,
        promotedSkillIds,
        archivedRuleIds,
        retiredSkillIds,
      },
      actor: 'orchestrator',
    });
  }

  return {
    telemetry,
    consolidatedRuleCount,
    promotedRuleIds,
    promotedSkillIds,
    archivedRuleIds,
    retiredSkillIds,
  };
}

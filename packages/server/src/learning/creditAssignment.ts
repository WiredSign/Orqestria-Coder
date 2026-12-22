/**
 * Counterfactual Memory Credit Assignment & Automatic Negative-Transfer Quarantine (Moonshot #6).
 *
 * Records structural identifiers (rule IDs and skill content hashes — never raw prose)
 * injected into first-attempt lead prompts, computes weight-stratified marginal uplift
 * ΔP(CleanFirstPass) across project runs, and automatically mutes demonstrably harmful
 * learned rules and skills (including human-approved ones) in reversible project quarantine
 * without deleting any underlying document or file.
 */
import type { Db } from '../db.ts';
import type { EventStore } from '../events.ts';
import type { KnowledgeStore } from '../knowledge.ts';

export const MEMORY_QUARANTINE_KEY = 'lessons:quarantine';
export const QUARANTINE_MIN_INJECTED = 8;
export const QUARANTINE_MIN_BASELINE = 5;
export const QUARANTINE_NEGATIVE_UPLIFT_THRESHOLD = -0.20;

export interface InjectedMemoryFootprint {
  repoRuleIds: string[];
  skillHashes: string[];
  weight: 'light' | 'normal' | 'heavy';
}

export interface MemoryQuarantineEntry {
  kind: 'repo_rule' | 'skill_hash';
  id: string;
  uplift: number;
  injectedSamples: number;
  baselineSamples: number;
  quarantinedAt: string;
}

export interface MemoryQuarantineRecord {
  version: 1;
  entries: MemoryQuarantineEntry[];
}

export interface CreditAssignmentReport {
  quarantinedRuleIds: string[];
  quarantinedSkillHashes: string[];
  evaluated: Array<{
    kind: 'repo_rule' | 'skill_hash';
    id: string;
    injectedSamples: number;
    baselineSamples: number;
    uplift: number;
  }>;
}

export function readMemoryQuarantine(knowledge: Pick<KnowledgeStore, 'documentByKey' | 'revision'> | undefined, projectId: string): MemoryQuarantineRecord {
  if (!knowledge) return { version: 1, entries: [] };
  const doc = knowledge.documentByKey(projectId, MEMORY_QUARANTINE_KEY);
  if (!doc) return { version: 1, entries: [] };
  try {
    const parsed = JSON.parse(knowledge.revision(doc.id, doc.currentVersion).content) as Partial<MemoryQuarantineRecord>;
    if (parsed.version === 1 && Array.isArray(parsed.entries)) {
      return { version: 1, entries: parsed.entries };
    }
  } catch {
    // Corrupted JSON falls back safely to empty quarantine.
  }
  return { version: 1, entries: [] };
}

export function isMemoryQuarantined(
  knowledge: Pick<KnowledgeStore, 'documentByKey' | 'revision'> | undefined,
  projectId: string,
  target: { ruleId?: string; skillHash?: string },
): boolean {
  const record = readMemoryQuarantine(knowledge, projectId);
  if (!record.entries.length) return false;
  return record.entries.some(
    (e) =>
      (target.ruleId && e.kind === 'repo_rule' && e.id === target.ruleId)
      || (target.skillHash && e.kind === 'skill_hash' && e.id === target.skillHash),
  );
}

export function recordAttemptMemoryInjection(db: Db, attemptId: string, footprint: InjectedMemoryFootprint): void {
  const row = db.prepare('SELECT selection FROM phase_attempts WHERE id = ?').get(attemptId) as { selection: string } | undefined;
  if (!row) return;
  let selection: Record<string, unknown> = {};
  try {
    selection = JSON.parse(row.selection) as Record<string, unknown>;
  } catch {
    selection = {};
  }
  const normalized: InjectedMemoryFootprint = {
    repoRuleIds: [...new Set(footprint.repoRuleIds.filter(Boolean))],
    skillHashes: [...new Set(footprint.skillHashes.filter(Boolean))],
    weight: footprint.weight,
  };
  selection.injectedMemory = normalized;
  db.prepare('UPDATE phase_attempts SET selection = ? WHERE id = ?').run(JSON.stringify(selection), attemptId);
}

function writeMemoryQuarantine(knowledge: KnowledgeStore, projectId: string, record: MemoryQuarantineRecord): void {
  const content = JSON.stringify(record, null, 2);
  knowledge.writeRevision({
    projectId,
    canonicalKey: MEMORY_QUARANTINE_KEY,
    docType: 'note',
    title: 'Quarantined negative-transfer memory items',
    content,
    provenance: { source: 'memory_credit_assignment', quarantine: record },
    actor: 'orchestrator',
  });
}

/**
 * Evaluates weight-stratified marginal clean first-pass uplift for every injected repo rule
 * and skill hash in `projectId`, automatically quarantining demonstrably harmful items.
 */
export function evaluateAndQuarantineMemory(
  db: Db,
  knowledge: KnowledgeStore,
  events: EventStore,
  projectId: string,
): CreditAssignmentReport {
  const rows = db.prepare(`
    SELECT
      pa.id AS attempt_id,
      pa.state AS state,
      pa.selection AS selection,
      COALESCE(CASE WHEN json_valid(wi.run_policy) THEN json_extract(wi.run_policy, '$.weight') END, 'normal') AS item_weight,
      (SELECT MAX(pa2.attempt) FROM phase_attempts pa2 WHERE pa2.run_id = pa.run_id AND pa2.phase = pa.phase) AS max_attempt
    FROM phase_attempts pa
    JOIN runs r ON r.id = pa.run_id
    JOIN work_items wi ON wi.id = r.work_item_id
    WHERE r.project_id = ?
      AND pa.attempt = 1
      AND pa.state IN ('approved', 'complete', 'revision_requested', 'failed')
  `).all(projectId) as Array<{
    attempt_id: string;
    state: string;
    selection: string;
    item_weight: 'light' | 'normal' | 'heavy';
    max_attempt: number;
  }>;

  type Sample = { clean: boolean; weight: 'light' | 'normal' | 'heavy'; rules: Set<string>; skills: Set<string> };
  const samples: Sample[] = [];
  const candidateRules = new Set<string>();
  const candidateSkills = new Set<string>();

  for (const row of rows) {
    let injected: InjectedMemoryFootprint | undefined;
    try {
      const parsed = JSON.parse(row.selection) as { injectedMemory?: InjectedMemoryFootprint };
      injected = parsed.injectedMemory;
    } catch {
      continue;
    }
    if (!injected) continue;
    const rules = new Set(injected.repoRuleIds ?? []);
    const skills = new Set(injected.skillHashes ?? []);
    for (const r of rules) candidateRules.add(r);
    for (const s of skills) candidateSkills.add(s);
    const clean = (row.state === 'approved' || row.state === 'complete') && row.max_attempt === 1;
    samples.push({ clean, weight: injected.weight ?? row.item_weight ?? 'normal', rules, skills });
  }

  const computeStratifiedUplift = (hasItem: (s: Sample) => boolean): { nIn: number; nOut: number; uplift: number } | null => {
    const inAll = samples.filter(hasItem);
    const outAll = samples.filter((s) => !hasItem(s));
    if (inAll.length < QUARANTINE_MIN_INJECTED || outAll.length < QUARANTINE_MIN_BASELINE) return null;

    // Weight-stratified difference in clean pass rates when strata overlap, else pooled Laplace rate difference.
    const weights: Array<'light' | 'normal' | 'heavy'> = ['light', 'normal', 'heavy'];
    let weightedDiff = 0;
    let totalWeight = 0;
    for (const w of weights) {
      const wIn = inAll.filter((s) => s.weight === w);
      const wOut = outAll.filter((s) => s.weight === w);
      if (wIn.length >= 2 && wOut.length >= 2) {
        const pIn = wIn.filter((s) => s.clean).length / wIn.length;
        const pOut = wOut.filter((s) => s.clean).length / wOut.length;
        const stratumMass = wIn.length + wOut.length;
        weightedDiff += stratumMass * (pIn - pOut);
        totalWeight += stratumMass;
      }
    }
    const uplift = totalWeight > 0
      ? weightedDiff / totalWeight
      : (inAll.filter((s) => s.clean).length / inAll.length) - (outAll.filter((s) => s.clean).length / outAll.length);

    return { nIn: inAll.length, nOut: outAll.length, uplift };
  };

  const current = readMemoryQuarantine(knowledge, projectId);
  const existingMap = new Map(current.entries.map((e) => [`${e.kind}:${e.id}`, e]));
  const evaluated: CreditAssignmentReport['evaluated'] = [];
  const newlyQuarantined: MemoryQuarantineEntry[] = [];
  const stamp = new Date().toISOString();

  const inspectCandidate = (kind: 'repo_rule' | 'skill_hash', id: string, predicate: (s: Sample) => boolean) => {
    const res = computeStratifiedUplift(predicate);
    if (!res) return;
    evaluated.push({ kind, id, injectedSamples: res.nIn, baselineSamples: res.nOut, uplift: res.uplift });
    if (res.uplift <= QUARANTINE_NEGATIVE_UPLIFT_THRESHOLD) {
      const key = `${kind}:${id}`;
      if (!existingMap.has(key)) {
        const entry: MemoryQuarantineEntry = {
          kind,
          id,
          uplift: Number(res.uplift.toFixed(4)),
          injectedSamples: res.nIn,
          baselineSamples: res.nOut,
          quarantinedAt: stamp,
        };
        existingMap.set(key, entry);
        newlyQuarantined.push(entry);
      }
    }
  };

  for (const ruleId of candidateRules) inspectCandidate('repo_rule', ruleId, (s) => s.rules.has(ruleId));
  for (const skillHash of candidateSkills) inspectCandidate('skill_hash', skillHash, (s) => s.skills.has(skillHash));

  if (newlyQuarantined.length > 0) {
    const updated: MemoryQuarantineRecord = { version: 1, entries: [...existingMap.values()] };
    writeMemoryQuarantine(knowledge, projectId, updated);
    for (const entry of newlyQuarantined) {
      events.append({
        projectId,
        type: 'learning.memory_quarantined',
        payload: {
          kind: entry.kind,
          id: entry.id,
          uplift: entry.uplift,
          injectedSamples: entry.injectedSamples,
          baselineSamples: entry.baselineSamples,
        },
        actor: 'orchestrator',
      });
    }
  }

  const finalEntries = [...existingMap.values()];
  return {
    quarantinedRuleIds: finalEntries.filter((e) => e.kind === 'repo_rule').map((e) => e.id),
    quarantinedSkillHashes: finalEntries.filter((e) => e.kind === 'skill_hash').map((e) => e.id),
    evaluated,
  };
}

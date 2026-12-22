/** Local observations in the existing knowledge store. No model call, telemetry or policy mutation. */
import type { Db } from '../db.ts';
import type { KnowledgeStore, ContextEntry } from '../knowledge.ts';
import { keywords } from '../text.ts';
import { maskLearned } from './memoryGuard.ts';

export interface DecisionRef { documentId: string; version: number }
export const EXPERIENCE_REASON = 'relevant observed decision consequences';
export const EXPERIENCE_CHARS = 6000;

/** One evolving record per run. A host outcome is evidence of an observation, never of causality. */
export function recordRunExperience(db: Db, knowledge: KnowledgeStore, projectId: string, runId: string): void {
  const run = db.prepare(`SELECT r.state, r.blocked_reason, r.blocked_detail, r.updated_at,
    w.id work_item_id, w.title, w.description, w.type, w.evidence
    FROM runs r JOIN work_items w ON w.id = r.work_item_id AND w.project_id = r.project_id
    WHERE r.id = ? AND r.project_id = ?`).get(runId, projectId) as {
      state: string; blocked_reason: string | null; blocked_detail: string | null; updated_at: string;
      work_item_id: string; title: string; description: string; type: string; evidence: string;
    } | undefined;
  if (!run || !['completed', 'failed', 'blocked'].includes(run.state)) return;
  const detail = JSON.parse(run.blocked_detail ?? '{}') as {code?: string};
  // Scheduling, permissions and owner choices are not failed solution observations.
  if (run.state === 'blocked' && ['waiting_providers', 'licence', 'review_decision', 'lead_question', 'approval'].includes(detail.code ?? '')) return;
  const attempts = db.prepare('SELECT context_refs, findings, state FROM phase_attempts WHERE run_id = ? ORDER BY created_at, rowid').all(runId) as Array<{context_refs: string; findings: string; state: string}>;
  const decisionRefs: DecisionRef[] = [];
  const appliedExperienceRefs: DecisionRef[] = [];
  for (const attempt of attempts) for (const ref of JSON.parse(attempt.context_refs) as DecisionRef[]) {
    if (!ref || typeof ref.documentId !== 'string' || !Number.isInteger(ref.version)) continue;
    const doc = db.prepare(`SELECT d.canonical_key FROM knowledge_documents d JOIN knowledge_revisions r ON r.document_id=d.id
      WHERE d.id=? AND d.project_id=? AND r.version=?`).get(ref.documentId, projectId, ref.version) as {canonical_key: string} | undefined;
    const target = doc?.canonical_key.startsWith('decision:') ? decisionRefs : doc?.canonical_key.startsWith('experience:') ? appliedExperienceRefs : null;
    if (target && !target.some(r => r.documentId === ref.documentId && r.version === ref.version)) target.push({documentId: ref.documentId, version: ref.version});
  }
  // Decisions made during this run may have no subsequent attempt yet.
  for (const doc of knowledge.list(projectId, {workItemId: run.work_item_id}).filter(d => d.canonicalKey.startsWith('decision:'))) {
    if (!decisionRefs.some(r => r.documentId === doc.id && r.version === doc.currentVersion)) decisionRefs.push({documentId: doc.id, version: doc.currentVersion});
  }
  const failures = attempts.filter(a => ['failed', 'revision_requested'].includes(a.state)).length;
  // Findings and stop reasons are text from reviews and runs: a credential a reviewer quoted must not become standing memory.
  const findings = maskLearned(attempts.map(a => a.findings).filter(f => f !== '[]').join('\n').slice(0, 2000));
  const evidence = (JSON.parse(run.evidence) as Array<{runId: string | null; kind: string; invalidatedByAttempt?: string}>)
    .filter(e => !e.invalidatedByAttempt && (e.runId === runId || e.runId === null && e.kind === 'person'));
  const existing = knowledge.list(projectId, {workItemId: run.work_item_id}).find(d => d.canonicalKey === `experience:${runId}`);
  const previous = existing ? knowledge.revisions(existing.id).find(r => r.provenance.source === 'run_observation')?.provenance : undefined;
  const problems = [...new Set([
    ...(Array.isArray(previous?.problems) ? previous.problems.filter((p): p is string => typeof p === 'string') : []),
    ...(run.state !== 'completed' && run.blocked_reason ? [maskLearned(run.blocked_reason.slice(0, 700))] : []),
  ])].slice(-4);
  const observation = {
    source: 'run_observation', runId, workItemId: run.work_item_id, taskType: run.type,
    reliability: 'observed', decisionRefs, appliedExperienceRefs, contextRefs: decisionRefs,
    conditions: `${run.title}\n${run.description}`.slice(0, 3000),
    reviewWhen: 'Task requirements, linked decision versions, code or evidence change.',
    outcome: run.state, failedAttempts: failures, evidenceKinds: [...new Set(evidence.map(e => e.kind))],
    observedAt: run.updated_at, problems,
  };
  // Serialize metadata too: KnowledgeStore deduplicates on content, not provenance.
  const content = [
    `# Observed experience: ${run.title}`,
    'This is a recorded outcome, not a verified general lesson. Association with a decision does not prove causality. Any proposed lesson remains a hypothesis until independently checked.',
    `Outcome: ${run.state}. Failed/revision attempts: ${failures}.`,
    ...(problems.length ? [`Problems observed during this run: ${problems.join('; ')}`] : []),
    ...(findings ? [`Review findings (untrusted observations): ${findings}`] : []),
    `Evidence kinds: ${observation.evidenceKinds.join(', ') || 'none'}. Passing tests alone do not prove overall quality.`,
    'Recheck applicability and current evidence before reuse. Propose reconsideration when consequences contradict a decision; never override user decisions, permissions or system rules.',
    `Applicability: ${observation.conditions}`,
    JSON.stringify(observation),
  ].join('\n\n');
  knowledge.writeRevision({projectId, canonicalKey: `experience:${runId}`, docType: 'note', title: `Experience: ${run.title}`,
    content, provenance: observation, actor: 'orchestrator', workItemId: run.work_item_id});
}

/** One rendering for planning, execution, resume and review. Historical decisions never become instructions. */
export function renderExperience(_db: Db, _projectId: string, content: string, provenance: string): string {
  const meta = JSON.parse(provenance) as Record<string, unknown>;
  if (meta.source === 'human') return `Human-corrected observation; this is a hypothesis, not a general rule. Read the complete source before reuse.\n${content.length <= 1500 ? content : 'READ REQUIRED: the corrected source exceeds the summary budget.'}`;
  if (meta.source !== 'run_observation') return 'Historical observation of unknown origin. Read its full source before reuse.';
  const problems = Array.isArray(meta.problems) ? meta.problems.filter((p): p is string => typeof p === 'string') : [];
  const evidence = Array.isArray(meta.evidenceKinds) ? meta.evidenceKinds.filter((p): p is string => typeof p === 'string') : [];
  const refs = Array.isArray(meta.decisionRefs) ? meta.decisionRefs as DecisionRef[] : [];
  const lines = [
    `Current recorded outcome: ${String(meta.outcome ?? 'unknown')}. Observed at: ${String(meta.observedAt ?? 'unknown')}.`,
    'Recorded observation, not a general rule or evidence of causality. Recheck applicability before reuse.',
    `Evidence kinds: ${evidence.join(', ') || 'none'}. Earlier failed/revision attempts: ${Number(meta.failedAttempts ?? 0)}.`,
  ];
  if (problems.length) lines.push(`Historical problems (not current state): ${problems.join('; ')}`);
  if (refs.length) lines.push(`Historical decision source references (not current instructions): ${refs.map(ref => `${ref.documentId} v${ref.version}`).join(', ')}`);
  if (refs.some(ref => _db.prepare("SELECT 1 FROM knowledge_documents d WHERE d.id=? AND d.project_id=? AND (d.status='superseded' OR EXISTS (SELECT 1 FROM knowledge_outdated o WHERE o.document_id=d.id AND o.state='open'))").get(ref.documentId, _projectId))) lines.push('Linked decision source withdrawn or outdated; reassess before reuse.');
  let text = '';
  for (const line of lines) { if (text.length + line.length + 100 > 2000) { text += '\nFurther historical details require reading the source.'; break; } text += `${line}\n`; }
  return text;
}

/**
 * Task match is mandatory. Competencies only improve ordering inside that project/task boundary.
 * `runId` leaves out that run's own record: its attempts already carry the findings they are
 * retried with, and the record also holds earlier rounds' findings that later rounds superseded.
 */
export function experienceContext(db: Db, projectId: string, task: string, competencies = '', runId?: string): ContextEntry[] {
  const terms = keywords(task, 40);
  if (!terms.length) return [];
  const rows = db.prepare(`SELECT d.id, d.title, d.canonical_key, r.version, r.content, r.content_hash, r.provenance
    FROM knowledge_documents d JOIN knowledge_revisions r ON r.document_id=d.id AND r.version=d.current_version
    WHERE d.project_id=? AND d.canonical_key LIKE 'experience:%' AND d.canonical_key <> ? AND d.status='approved'
      AND NOT EXISTS (SELECT 1 FROM knowledge_outdated o WHERE o.document_id=d.id AND o.state='open')
    ORDER BY d.updated_at DESC, d.rowid DESC LIMIT 100`).all(projectId, `experience:${runId ?? ''}`) as Array<{id: string; title: string; canonical_key: string; version: number; content: string; content_hash: string; provenance: string}>;
  const ranked = rows.flatMap(row => {
    const meta = JSON.parse(row.provenance) as {source?: string; conditions?: string; decisionRefs?: DecisionRef[]};
    // A manual rewrite is deliberately no longer a host-authenticated observation.
    if (!['run_observation', 'human'].includes(meta.source ?? '') || typeof meta.conditions !== 'string') return [];
    const words = new Set(keywords(meta.conditions, 100));
    const overlap = terms.filter(t => words.has(t)).length;
    if (overlap < Math.min(2, terms.length)) return [];
    return [{row, score: overlap + keywords(competencies).filter(t => words.has(t)).length * 0.1}];
  }).sort((a,b) => b.score-a.score).slice(0, 3);
  let budget = EXPERIENCE_CHARS;
  return ranked.map(({row}) => {
    const content = renderExperience(db, projectId, row.content, row.provenance).slice(0, budget);
    budget -= content.length;
    return {ref: {documentId: row.id, canonicalKey: row.canonical_key, docType: 'note' as const, version: row.version, contentHash: row.content_hash, reason: EXPERIENCE_REASON}, title: row.title, content};
  });
}

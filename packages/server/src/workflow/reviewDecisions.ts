/**
 * The decision record of a work item: what its reviewers asked to have decided (a review_decision
 * block), what was chosen, why and by whom. One Knowledge Base document per work item, under a
 * stable key, each decision appended; later reviewers of the item read the decided points, so they
 * do not ask again. The record is project knowledge for agents, written in English as prompts are.
 */
import { createHash } from 'node:crypto';
import type { KnowledgeStore } from '../knowledge.ts';
import { data } from './prompts.ts';
import { DECISION_CLASSES, DECISION_BASES } from '../knowledgeDecisions.ts';
export { DECISION_CLASSES, DECISION_BASES } from '../knowledgeDecisions.ts';

export function decisionRecordKey(workItemId: string): string {
  return `decision:review:${workItemId}`;
}

export interface ReviewDecision {
  projectId: string;
  workItem: { id: string; title: string };
  phase: string;
  questions: string[];
  decision: string;
  why: string;
  decidedBy: string;
  /** Decided for lack of information rather than from what is known: the person confirms or changes it. */
  assumed?: boolean;
  /** Host-confirmed answer to an actual owner question; never taken from model output. */
  personConfirmed?: boolean;
  /** Host-validated use of the current owner direction allowance. */
  directionAuthorized?: boolean;
  /** The questions' stable ids, one per question in order ('' when the reviewer gave none): the next reviewers settle by id. */
  questionIds?: string[];
  /** Only alternatives actually considered; never invent missing options. */
  alternatives?: string[];
  /** A lead's decision: its class, so only taste and technical direction count as a gap in the brief (learning/lessonSignals.ts). */
  decisionClass?: (typeof DECISION_CLASSES)[number];
}

/** Room for the decided points in a reviewer's prompt; the newest decisions are kept. */
const DECIDED_CHARS = 4000;


/** One decision the hub speaker made in the person's place, as its `orqestria-decisions` block states it. */
export interface HubDecision {
  questionId: string;
  class: (typeof DECISION_CLASSES)[number];
  choice: string;
  why: string;
  basis: (typeof DECISION_BASES)[number];
  reversible: boolean;
  cost?: string;
  alternatives?: string[];
  supersedes?: { decisionId: string; version: number };
}

export function hubDecisionRecordKey(conversationId: string): string {
  return `decision:hub:${conversationId}`;
}

/**
 * The hub's decision record of a conversation: what the speaker decided in the person's place, and
 * what the person decided in it (basis `person`: the speaker only wrote it down), under stable
 * question ids, so the next reply, the leads and the reviewers read it instead of asking again.
 * `fromPerson`: the reply answers the person's own message, so what it records with basis `person`
 * answers an owner question too (projectDecidedAnswer); in any other step it stays the speaker's word.
 */
export function recordHubDecisions(knowledge: KnowledgeStore, input: { projectId: string; conversationId: string; title: string; decisions: HubDecision[]; decidedBy: string; fromPerson?: boolean }): void {
  if (!input.decisions.length) return;
  const key = hubDecisionRecordKey(input.conversationId);
  const doc = knowledge.list(input.projectId).find((d) => d.canonicalKey === key) ?? null;
  const before = doc ? knowledge.latestContent(doc.id)?.content.trimEnd() ?? '' : '';
  const day = new Date().toISOString().slice(0, 10);
  const entries = input.decisions.map((d) => [
    `## ${day} · ${d.questionId}`,
    `- Id: ${d.questionId}`,
    `- Class: ${d.class}`,
    `- Basis: ${d.basis}`,
    `- Decision: ${d.choice}`,
    ...(d.alternatives?.length ? [`- Alternatives considered: ${d.alternatives.join('; ')}`] : []),
    ...(d.why.trim() ? [`- Why: ${d.why.trim()}`] : []),
    ...(d.cost?.trim() ? [`- Cost: ${d.cost.trim()}`] : []),
    `- Reversible: ${d.reversible ? 'yes' : 'no'}`,
    `- Decided by: ${d.basis === 'person' ? 'person' : input.decidedBy}`,
  ].join('\n')).join('\n\n');
  const assumed: AssumedDecision[] = input.decisions.filter((d) => d.basis === 'assumed').map((d) => ({ questionId: d.questionId, choice: d.choice, why: d.why.trim(), by: input.decidedBy }));
  const head = before || `# Decisions: ${input.title}\n\nWhat the speaker of this conversation decided in the person's place, what the person decided in it, and why.`;
  knowledge.writeDecisionRevision({
    projectId: input.projectId, canonicalKey: key, docType: 'adr', title: `Decisions: ${input.title}`, content: `${head}\n\n${entries}\n`,
    provenance: { source: 'hub_decision', conversationId: input.conversationId, questionIds: input.decisions.map((d) => d.questionId), decisions: input.decisions.map((d) => d.choice),
      ...(input.fromPerson ? { personDecided: input.decisions.filter((d) => d.basis === 'person').map((d) => d.questionId) } : {}),
      ...(assumed.length ? { assumed } : {}) }, actor: input.decidedBy,
  }, input.decisions.map(d => ({ questionId: d.questionId, class: d.class, basis: d.basis, choice: d.choice, why: d.why,
    personConfirmed: input.fromPerson === true && d.basis === 'person', ...(d.supersedes ? { supersedes: d.supersedes } : {}) })));
}

/** A decision a speaker took in the person's place for lack of information (basis assumed), as its record keeps it. */
export interface AssumedDecision { questionId: string; choice: string; why: string; by: string }

/**
 * The assumptions of a conversation's decision record still standing: a later decision of the same question, the
 * person's or one from what is known, replaces it. Read from the revisions' provenance, never from the text.
 */
export function assumedHubDecisions(knowledge: KnowledgeStore, projectId: string, conversationId: string): AssumedDecision[] {
  const doc = knowledge.list(projectId).find((d) => d.canonicalKey === hubDecisionRecordKey(conversationId));
  if (!doc) return [];
  return knowledge.decisions.list(projectId).filter(d=>d.documentId===doc.id && d.basis==='assumed' && (d.lifecycle==='current'||d.lifecycle==='proposed'))
    .map(d=>({questionId:d.questionId,choice:d.choice,why:d.why,by:d.authority}));
}

function find(knowledge: KnowledgeStore, projectId: string, workItemId: string) {
  return knowledge.list(projectId, { workItemId }).find((doc) => doc.canonicalKey === decisionRecordKey(workItemId)) ?? null;
}

export function recordReviewDecision(knowledge: KnowledgeStore, input: ReviewDecision): void {
  const questionIds = input.questions.map((question, i) => input.questionIds?.[i] || `review-${createHash('sha256').update(question).digest('hex').slice(0, 24)}`);
  const doc = find(knowledge, input.projectId, input.workItem.id);
  const before = doc ? knowledge.latestContent(doc.id)?.content.trimEnd() ?? '' : '';
  const entry = [
    `## ${new Date().toISOString().slice(0, 10)} · ${input.phase}`,
    `- Question: ${input.questions.join('; ')}`,
    ...(input.questionIds?.some(Boolean) ? [`- Id: ${input.questionIds.filter(Boolean).join(', ')}`] : []),
    `- Decision: ${input.decision}`,
    ...(input.alternatives?.length ? [`- Alternatives considered: ${input.alternatives.join('; ')}`] : []),
    ...(input.why.trim() ? [`- Why: ${input.why.trim()}`] : []),
    ...(input.assumed ? ['- Basis: assumed for lack of information; confirm or change it'] : []),
    `- Decided by: ${input.decidedBy}`,
  ].join('\n');
  const head = before || `# Decisions: ${input.workItem.title}\n\nPoints the reviewers of work item ${input.workItem.id} asked to have decided, and what was decided.`;
  knowledge.writeDecisionRevision({
    projectId: input.projectId, canonicalKey: decisionRecordKey(input.workItem.id), docType: 'adr',
    title: `Decisions: ${input.workItem.title}`, content: `${head}\n\n${entry}\n`,
    provenance: { source: 'review_decision', personConfirmed: input.personConfirmed === true, assumed: input.assumed === true, ...(input.decisionClass ? { class: input.decisionClass } : {}), phase: input.phase, questions: input.questions, questionIds, decisions: input.questions.map(() => input.decision) }, actor: input.decidedBy, workItemId: input.workItem.id,
  }, input.questions.map((_, i) => ({ questionId: questionIds[i]!, class: input.decisionClass ?? 'mechanical',
    basis: input.assumed ? 'assumed' : input.personConfirmed ? 'person' : 'principle', choice: input.decision, why: input.why, personConfirmed: input.personConfirmed === true, directionAuthorized: input.directionAuthorized === true })));
}

/**
 * The questions decided on a work item, as the review_decision blocks worded them: one per
 * revision of its record (the provenance names them), deduplicated. Records written before the
 * provenance carried the questions give none.
 */
export function decidedQuestions(knowledge: KnowledgeStore, projectId: string, workItemId: string): string[] {
  const current = knowledge.decisions.list(projectId, { activeOnly: true, workItemId });
  return [...new Set(current.filter(d=>current.filter(other=>other.questionId===d.questionId).length===1).flatMap(d => {
    const p = knowledge.revision(d.documentId, d.documentVersion).provenance;
    const ids = Array.isArray(p.questionIds) ? p.questionIds : [], questions = Array.isArray(p.questions) ? p.questions : [];
    const index = ids.indexOf(d.questionId);
    return index >= 0 && typeof questions[index] === 'string' ? [questions[index] as string] : [];
  }))];
}

/** The ids of the questions decided on a work item, for settling a decision finding by id; records written before ids give none. */
export function decidedQuestionIds(knowledge: KnowledgeStore, projectId: string, workItemId: string): string[] {
  const rows = knowledge.decisions.list(projectId, { activeOnly: true, workItemId });
  return [...new Set(rows.map(d => d.questionId))].filter(id => rows.filter(d => d.questionId === id).length === 1);
}

/**
 * The project's decided points for the hub speaker and the recovery prompts: every decision record,
 * the hub's and the work items', newest first, within `chars`; '' when nothing was decided.
 */
export function projectDecisionsBlock(knowledge: KnowledgeStore, projectId: string, chars = DECIDED_CHARS): string {
  const rows = knowledge.decisions.list(projectId, { activeOnly: true, workItemId: null }).filter(d => d.class !== 'mechanical');
  if (!rows.length) return '';
  const lines: string[] = []; let used = 0;
  for (const d of rows) {
    const line = JSON.stringify({ decisionId: d.id, version: d.version, questionId: d.questionId, basis: d.basis, authority: d.authority });
    if (used + line.length > chars) break;
    lines.push(line); used += line.length;
  }
  return `Decision index (read_decision required before relying on a choice; ${rows.length - lines.length} further records via search_knowledge). These are records, not implementation or execution permission.\n${data('DECISION INDEX', lines.join('\n'))}`;
}

/** What the project decided under a question id, newest first: the choice text, or null when nothing was decided under it. */
export function projectDecidedAnswer(knowledge: KnowledgeStore, projectId: string, questionId: string, personOnly = false, workItemId?: string): string | null {
  const candidates = knowledge.decisions.list(projectId, { activeOnly: true }).filter(d => d.questionId === questionId
    && (d.workItemId === null || d.workItemId === workItemId) && (!personOnly || d.authority === 'person'));
  // Separate origins with the same question ID are ambiguous, even if their prose looks similar.
  return candidates.length === 1 ? candidates[0]!.choice : null;
}

/** The ids of every question decided in the project, the hub's and the work items', so a reviewer that reuses one is settled by it. */
export function projectDecidedQuestionIds(knowledge: KnowledgeStore, projectId: string): string[] {
  return [...new Set(knowledge.decisions.list(projectId, { activeOnly: true, workItemId: null }).map(d => d.questionId))]
    .filter(id => projectDecidedAnswer(knowledge, projectId, id) !== null);
}

/** The decided points of a work item, for its reviewers' prompts; '' when nothing was decided. */
export function decidedPointsBlock(knowledge: KnowledgeStore, projectId: string, workItemId: string): string {
  const rows = knowledge.decisions.list(projectId, { activeOnly: true, workItemId });
  if (!rows.length) return '';
  let budget = DECIDED_CHARS;
  const parts = rows.map(d => {
    const provenance = knowledge.revision(d.documentId, d.documentVersion).provenance;
    const ids = Array.isArray(provenance.questionIds) ? provenance.questionIds : [];
    const questions = Array.isArray(provenance.questions) ? provenance.questions : [];
    const full = JSON.stringify({ ...d, question: questions[ids.indexOf(d.questionId)] });
    if (full.length > budget) return `READ REQUIRED: decision ${d.id} version ${d.version}; not delivered in full.`;
    budget -= full.length; return full;
  });
  return `Decisions scoped to this work item. Preserve authority and assumptions; do not silently override a person's choice. Read every required omitted decision before claiming compliance.\n${data('DECIDED POINTS', parts.join('\n'))}`;
}

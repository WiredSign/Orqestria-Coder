/**
 * The signals about how work built on a brief went (handoff lessons design, steps 1–3), each with the author it
 * teaches: a spec finding whose quote the orchestrator checked (specFindings.ts) teaches whoever wrote the quoted
 * text; a lead's assumption of taste or technical direction, the person's own change request and the person
 * rewriting an assumed decision teach the work item's brief author. Nothing the program composed counts, and a
 * brief a person wrote teaches nobody. Ids are stable, so the author learns from each signal once.
 */
import type { Db } from '../db.ts';
import type { KnowledgeRevision, KnowledgeStore } from '../knowledge.ts';
import { decisionRecordKey, hubDecisionRecordKey } from '../workflow/reviewDecisions.ts';
import { CORTEX_AUTHOR } from './briefAuthor.ts';
import type { BriefKind, Finding, SpecGap } from '../workflow/reviews.ts';

export interface LessonSignal {
  /** F:<reviewId>:<index>, A:<revisionId>, C:<commentId> or E:<revisionId>. */
  id: string;
  author: string;
  kind: BriefKind;
  source: 'review' | 'assumption' | 'change_request' | 'assumption_rewritten';
  /** A reviewer's judgement with a checked quote: the author cannot set it aside (lessons.ts checkLessonOps). */
  fromReviewer: boolean;
  gap?: SpecGap;
  quote?: string;
  text: string;
  workItemId: string;
}

/** The decision classes that are a point the brief left open; how to build it (mechanical) is the lead's. */
const BRIEF_CLASSES = ['taste', 'technical_direction'];
/** The earlier work items of an author whose late person signals are read. */
const LATE_ITEMS = 30;
const TEXT_CHARS = 1200;

const clipped = (text: string) => (text.length > TEXT_CHARS ? `${text.slice(0, TEXT_CHARS - 1)}…` : text);

interface ItemRow { id: string; brief_author: string | null; chat_conversation_id: string | null }

function items(db: Db, ids: string[]): ItemRow[] {
  return db.prepare('SELECT id, brief_author, chat_conversation_id FROM work_items WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as unknown as ItemRow[];
}

/** Every signal from the task's work items: their runs' spec findings and what their brief left to the lead or the person. */
export function taskSignals(db: Db, knowledge: KnowledgeStore, projectId: string, workItemIds: string[]): LessonSignal[] {
  const rows = items(db, workItemIds);
  return unique([
    ...reviewSignals(db, workItemIds),
    ...rows.flatMap((row) => [...assumptions(knowledge, projectId, row), ...personSignals(db, knowledge, projectId, row)]),
  ]);
}

/**
 * The author's signals on its earlier work items, outside `exceptWorkItemIds`: what the person sent back or
 * rewrote after their task ended, and what a skipped turn left unlearned. The caller drops the ones it saw.
 */
export function lateSignals(db: Db, knowledge: KnowledgeStore, projectId: string, author: string, exceptWorkItemIds: string[]): LessonSignal[] {
  const ids = (db.prepare('SELECT id FROM work_items WHERE project_id = ? AND brief_author = ? AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC LIMIT ?')
    .all(projectId, author, JSON.stringify(exceptWorkItemIds), LATE_ITEMS) as Array<{ id: string }>).map((row) => row.id);
  return ids.length ? taskSignals(db, knowledge, projectId, ids).filter((signal) => signal.author === author) : [];
}

function unique(signals: LessonSignal[]): LessonSignal[] {
  const seen = new Set<string>();
  return signals.filter((signal) => !seen.has(signal.id) && Boolean(seen.add(signal.id)));
}

function reviewSignals(db: Db, workItemIds: string[]): LessonSignal[] {
  const rows = db.prepare(`
    SELECT r.id, r.findings, ru.work_item_id FROM reviews r JOIN phase_attempts pa ON pa.id = r.attempt_id JOIN runs ru ON ru.id = pa.run_id
    WHERE ru.work_item_id IN (SELECT value FROM json_each(?)) ORDER BY r.created_at, r.id
  `).all(JSON.stringify(workItemIds)) as Array<{ id: string; findings: string; work_item_id: string }>;
  return rows.flatMap((row) => (JSON.parse(row.findings) as Finding[]).flatMap((finding, index) => finding.cause === 'spec' && finding.specSource ? [{
    id: `F:${row.id}:${index}`, author: finding.specSource.author, kind: finding.specSource.kind, source: 'review' as const, fromReviewer: true,
    ...(finding.specGap ? { gap: finding.specGap } : {}), ...(finding.specQuote ? { quote: finding.specQuote } : {}),
    text: clipped([finding.evidence, finding.fix].filter((part) => part.trim()).join('\n')), workItemId: row.work_item_id,
  }] : []));
}

function assumptions(knowledge: KnowledgeStore, projectId: string, row: ItemRow): LessonSignal[] {
  if (!row.brief_author) return [];
  return revisionsOf(knowledge, projectId, decisionRecordKey(row.id), row.id).flatMap((rev) => {
    const p = rev.provenance;
    if (p.source !== 'review_decision' || p.assumed !== true || !BRIEF_CLASSES.includes(String(p.class))) return [];
    const questions = Array.isArray(p.questions) ? p.questions.map(String) : [];
    const decisions = Array.isArray(p.decisions) ? p.decisions.map(String) : [];
    return [{ id: `A:${rev.id}`, author: row.brief_author!, kind: 'task_spec' as const, source: 'assumption' as const, fromReviewer: false,
      text: clipped(`The lead had to assume (${String(p.class)}): ${questions.join('; ')} → ${decisions[0] ?? ''}`), workItemId: row.id }];
  });
}

function personSignals(db: Db, knowledge: KnowledgeStore, projectId: string, row: ItemRow): LessonSignal[] {
  const author = row.brief_author;
  const requests = author ? (db.prepare("SELECT id, body FROM comments WHERE work_item_id = ? AND kind = 'change_request' AND generated = 0 ORDER BY created_at").all(row.id) as Array<{ id: string; body: string }>)
    .map((comment) => ({ id: `C:${comment.id}`, author, kind: 'task_spec' as const, source: 'change_request' as const, fromReviewer: false, text: clipped(`The person asked for a change: ${comment.body}`), workItemId: row.id })) : [];
  // A lead's assumption on a work item left open in that item's brief; the conversation's record holds what its speaker assumed.
  const rewritten = (revisions: KnowledgeRevision[], authorOf: (before: KnowledgeRevision) => string | null) => revisions.flatMap((rev, index) => {
    const before = revisions[index - 1];
    const by = before && rev.provenance.source === 'human' && wasAssumed(before) ? authorOf(before) : null;
    return by ? [{ id: `E:${rev.id}`, author: by, kind: 'task_spec' as const, source: 'assumption_rewritten' as const, fromReviewer: false,
      text: clipped(`The person rewrote a decision the team had assumed. Assumed: ${assumedText(before!)}. The record now reads: ${rev.content}`), workItemId: row.id }] : [];
  });
  return [
    ...requests,
    ...rewritten(revisionsOf(knowledge, projectId, decisionRecordKey(row.id), row.id), () => author),
    ...(row.chat_conversation_id ? rewritten(revisionsOf(knowledge, projectId, hubDecisionRecordKey(row.chat_conversation_id), null), (before) => speakerOf(db, before)) : []),
  ];
}

/** Who assumed in a Hub decision record's revision: its speaker, by the name it recorded. */
function speakerOf(db: Db, rev: KnowledgeRevision): string | null {
  const by = (Array.isArray(rev.provenance.assumed) ? rev.provenance.assumed as Array<{ by?: unknown }> : []).map((entry) => entry.by).find((name): name is string => typeof name === 'string' && name.length > 0);
  if (!by) return null;
  const agent = db.prepare("SELECT id FROM agents WHERE name = ? AND (system IS NULL OR system <> 'cortex') LIMIT 1").get(by) as { id: string } | undefined;
  return agent?.id ?? (by === 'Cortex' ? CORTEX_AUTHOR : null);
}

function revisionsOf(knowledge: KnowledgeStore, projectId: string, key: string, workItemId: string | null): KnowledgeRevision[] {
  const doc = knowledge.list(projectId, workItemId ? { workItemId } : {}).find((d) => d.canonicalKey === key);
  return doc ? knowledge.revisions(doc.id).sort((a, b) => a.version - b.version) : [];
}

const wasAssumed = (rev: KnowledgeRevision) => rev.provenance.assumed === true || (Array.isArray(rev.provenance.assumed) && rev.provenance.assumed.length > 0);

function assumedText(rev: KnowledgeRevision): string {
  const p = rev.provenance;
  if (Array.isArray(p.assumed)) return (p.assumed as Array<{ questionId?: unknown; choice?: unknown }>).map((a) => `${String(a.questionId)} → ${String(a.choice)}`).join('; ');
  const questions = Array.isArray(p.questions) ? p.questions.map(String).join('; ') : '';
  return `${questions} → ${Array.isArray(p.decisions) ? String(p.decisions[0] ?? '') : ''}`;
}

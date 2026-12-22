/**
 * The knowledge steps' own text work (docs/superpowers/specs/2026-10-19-knowledge-steps-design.md):
 * the blocks a Knowledge review's and a Knowledge update's lead read, the parsers of their answers,
 * the update's artifact as diffs for its reviewers, and what the review hands to later steps. Pure:
 * no database. Everything here is model input or stored run notes, so it stays English.
 */
import { formatUnified, lineDiff } from '../diff.ts';
import type { DocType, IndexEntry, KnowledgeReviewSnapshot } from '../knowledge.ts';
import type { BlockShape } from './blockRetry.ts';
import { data } from './prompts.ts';
import type { UpdateSettings } from './steps.ts';

export const REVIEW_FENCE = 'knowledge-review';
export const UPDATE_FENCE = 'knowledge-update';
/** The two blocks as the retry names them (blockRetry.ts): nothing relevant, contradicted or outdated is a valid answer. */
export const KNOWLEDGE_REVIEW_BLOCK: BlockShape = { fence: REVIEW_FENCE, example: '{"relevant":[],"contradictions":[],"outdated":[]}' };
export const KNOWLEDGE_UPDATE_BLOCK: BlockShape = { fence: UPDATE_FENCE, example: '{"revalidated":[],"outdated":[]}' };

/** What an approved Knowledge review found, with each key resolved against the index it was shown. */
export interface ReviewResult {
  relevant: Array<{ documentId: string; key: string; title: string; why: string; version?: number; sectionIds?: string[] }>;
  decisions?: Array<{ decisionId: string; version: number }>;
  roadmapIds?: string[];
  contradictions: Array<{ documentId: string; key: string; title: string; document: string; workItem: string }>;
  outdated: Array<{ documentId: string; key: string; title: string; why: string }>;
  /** What was left out of the answer and why, for the attempt's selection. */
  dropped: string[];
}

/** Why a document is one a Knowledge update checks. */
export type CandidateWhy = 'flagged in this run' | 'names a changed file' | 'handed on by the review' | 'this work item' | 'parent work item' | 'flagged' | 'related';

/** A document a Knowledge update checks, and what it may do with it. */
export interface UpdateCandidate {
  documentId: string;
  key: string;
  title: string;
  docType: DocType;
  version: number;
  /** Its full text when it was shown in full, else null (listed by title only). */
  content: string | null;
  rewritable: boolean;
  /** Why it may only be flagged ('open work item', 'adr', 'written by Orqestria' for a development log, 'not shown in full'); null when rewritable. */
  flagOnly: string | null;
  why: CandidateWhy;
  /** The reasons of its open outdated flags, newest first: revalidating it closes them all. */
  flags: string[];
  /**
   * Its text holds the look-alike markers ‹‹‹ or ››› itself. When it does not, any the lead's
   * rewrite holds are the <<< and >>> the prompt's data fence turned into them, and go back.
   */
  lookalikes?: boolean;
  snapshot?: KnowledgeReviewSnapshot;
}

/** What an approved Knowledge update does to the Knowledge Base. */
export interface UpdateResult {
  changes: Array<{ documentId: string; key: string; title: string; version: number; why: string; content: string }>;
  revalidated: Array<{ documentId: string; key: string; title: string; why: string }>;
  outdated: Array<{ documentId: string; key: string; title: string; why: string }>;
  dropped: string[];
}

const RELEVANT_MAX = 5;
const NOTES_CHARS = 4_000;
const WHY_CHARS = 500;
const QUOTE_CHARS = 1_000;

const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const list = (value: unknown): Array<Record<string, unknown>> => (Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => typeof v === 'object' && v !== null) : []);

/** The last fenced block tagged `tag`, its body and where it sits; null when there is none. */
function lastFence(answer: string, tag: string): { body: string; start: number; end: number } | null {
  const fence = new RegExp('^```' + tag + '[^\\n]*\\n([\\s\\S]*?)^```[ \\t]*$', 'gm');
  let found: { body: string; start: number; end: number } | null = null;
  for (const match of answer.matchAll(fence)) found = { body: match[1]!, start: match.index, end: match.index + match[0].length };
  return found;
}

/** The JSON object of the last block tagged `tag`, or an error a revision round hands back to the lead. */
function fencedObject(answer: string, tag: string): { value: Record<string, unknown> } | { error: string } {
  const fence = lastFence(answer, tag);
  if (!fence) return { error: `The answer has no ${tag} block: end it with a fenced block tagged ${tag} that holds only the JSON object described in the instructions.` };
  try {
    const value = JSON.parse(fence.body) as unknown;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return { error: `The ${tag} block must hold one JSON object, not ${Array.isArray(value) ? 'a list' : String(value)}.` };
    return { value: value as Record<string, unknown> };
  } catch (error) {
    return { error: `The ${tag} block is not valid JSON: ${(error as Error).message}` };
  }
}

/** Reads a Knowledge review's block against the index its lead was shown. */
export function parseReviewAnswer(answer: string, index: IndexEntry[], available: { decisions?: Array<{id: string; version: number; lifecycle: string}>; roadmapIds?: string[] } = {}): { result: ReviewResult } | { error: string } {
  const parsed = fencedObject(answer, REVIEW_FENCE);
  if ('error' in parsed) return parsed;
  const byKey = new Map(index.map((e) => [e.canonicalKey, e]));
  const result: ReviewResult = { relevant: [], contradictions: [], outdated: [], dropped: [] };
  const known = (entry: Record<string, unknown>, what: string) => {
    const key = text(entry.key, 200);
    const found = byKey.get(key) ?? index.find(doc => doc.documentId === entry.documentId);
    if (found && entry.version !== undefined && entry.version !== found.version) { result.dropped.push(`${what}: source version changed: ${found.canonicalKey}`); return undefined; }
    if (!found) result.dropped.push(`${what} names a document that is not in the index: ${key || '(no key)'}`);
    return found;
  };
  for (const entry of list(parsed.value.relevant)) {
    const doc = known(entry, 'a relevant entry');
    if (!doc || result.relevant.some((r) => r.key === doc.canonicalKey)) continue;
    if (result.relevant.length >= RELEVANT_MAX) {
      result.dropped.push(`more than ${RELEVANT_MAX} relevant documents: ${doc.canonicalKey}`);
      continue;
    }
    const sectionIds = Array.isArray(entry.sectionIds) ? entry.sectionIds.filter((id): id is string => typeof id === 'string') : undefined;
    if (sectionIds?.some(id => !doc.sectionIds?.includes(id))) { result.dropped.push(`unknown source section: ${doc.canonicalKey}`); continue; }
    result.relevant.push({ documentId: doc.documentId, key: doc.canonicalKey, title: doc.title, why: text(entry.why, WHY_CHARS), version: doc.version, ...(sectionIds?.length ? { sectionIds } : {}) });
  }
  for (const entry of list(parsed.value.contradictions)) {
    const doc = known(entry, 'a contradiction');
    if (!doc) continue;
    const document = text(entry.document, QUOTE_CHARS);
    const workItem = text(entry.workItem, QUOTE_CHARS);
    if (!document || !workItem) {
      result.dropped.push(`a contradiction without both quotes: ${doc.canonicalKey}`);
      continue;
    }
    result.contradictions.push({ documentId: doc.documentId, key: doc.canonicalKey, title: doc.title, document, workItem });
  }
  for (const entry of list(parsed.value.outdated)) {
    const doc = known(entry, 'an outdated entry');
    if (!doc) continue;
    const why = text(entry.why, WHY_CHARS);
    if (!why) {
      result.dropped.push(`an outdated document without what changed: ${doc.canonicalKey}`);
      continue;
    }
    if (!result.outdated.some((o) => o.key === doc.canonicalKey)) result.outdated.push({ documentId: doc.documentId, key: doc.canonicalKey, title: doc.title, why });
  }
  for (const selected of list(parsed.value.decisions)) {
    const found = available.decisions?.find(d => d.id === selected.decisionId && d.version === selected.version && d.lifecycle === 'current');
    if (found) (result.decisions ??= []).push({ decisionId: found.id, version: found.version });
    else result.dropped.push('unknown, changed or inactive decision selection');
  }
  if (Array.isArray(parsed.value.roadmapIds)) result.roadmapIds = parsed.value.roadmapIds.filter((id): id is string => typeof id === 'string' && Boolean(available.roadmapIds?.includes(id)));
  return { result };
}

/** The opening and closing lines of a rewritten document; a revision round sees them defused (‹‹‹, ›››). */
const UPDATE_OPEN = /^(?:<<<|‹‹‹)UPDATE (\S+)[ \t]*$/;
const UPDATE_CLOSE = /^(?:>>>|›››)END UPDATE[ \t]*$/;

/**
 * The UPDATE blocks of an answer and the text around them, or an error. A block ends at the last
 * closing line before the next block opens, so a document that itself shows the closing line (one
 * about this format) is not cut short.
 */
function updateBlocks(answer: string): { blocks: Array<{ key: string; why: string; content: string }>; rest: string } | { error: string } {
  const lines = answer.split('\n');
  const blocks: Array<{ key: string; why: string; content: string }> = [];
  const rest: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = UPDATE_OPEN.exec(lines[i]!);
    if (!open) {
      rest.push(lines[i]!);
      continue;
    }
    const key = open[1]!;
    let next = i + 1;
    while (next < lines.length && !UPDATE_OPEN.test(lines[next]!)) next++;
    let end = next - 1;
    while (end > i && !UPDATE_CLOSE.test(lines[end]!)) end--;
    if (end <= i) return { error: `The update of ${key} has no closing >>>END UPDATE line.` };
    // The lines after the closing one, up to the next block, are the answer's own text.
    rest.push(...lines.slice(end + 1, next));
    const body = lines.slice(i + 1, end);
    const why = /^WHY:\s*(.*)$/.exec(body[0] ?? '');
    blocks.push({ key, why: why ? why[1]!.trim().slice(0, WHY_CHARS) : '', content: (why ? body.slice(1) : body).join('\n') });
    i = next - 1;
  }
  return { blocks, rest: rest.join('\n') };
}

/** Reads a Knowledge update's answer against the candidates its lead was shown. */
export function parseUpdateAnswer(answer: string, candidates: UpdateCandidate[], settings: Required<UpdateSettings>): { result: UpdateResult } | { error: string } {
  const split = updateBlocks(answer);
  if ('error' in split) return split;
  const parsed = fencedObject(split.rest, UPDATE_FENCE);
  if ('error' in parsed) return parsed;
  const byKey = new Map(candidates.map((c) => [c.key, c]));
  const result: UpdateResult = { changes: [], revalidated: [], outdated: [], dropped: [] };
  if (!settings.rewrite && split.blocks.length) {
    return { error: 'This step may not rewrite documents: list every document the change made wrong under outdated in the knowledge-update block, without UPDATE blocks.' };
  }
  for (const block of split.blocks) {
    const candidate = byKey.get(block.key);
    if (!candidate) {
      result.dropped.push(`an update of a document that is not a candidate: ${block.key}`);
      continue;
    }
    if (!candidate.rewritable) return { error: `${block.key} may only be flagged (${candidate.flagOnly ?? 'not rewritable'}): list it under outdated in the knowledge-update block instead of rewriting it.` };
    if (!block.content.trim()) return { error: `The update of ${block.key} has no text: give the complete new text of the document.` };
    if (result.changes.some((c) => c.key === block.key)) return { error: `${block.key} is updated twice: give one complete new text.` };
    const content = candidate.lookalikes ? block.content : block.content.replace(/‹‹‹/g, '<<<').replace(/›››/g, '>>>');
    result.changes.push({ documentId: candidate.documentId, key: candidate.key, title: candidate.title, version: candidate.version, why: block.why, content });
  }
  const entries = (value: unknown, what: string) => {
    const out: Array<{ documentId: string; key: string; title: string; why: string }> = [];
    for (const entry of list(value)) {
      const key = text(entry.key, 200);
      const candidate = byKey.get(key);
      if (!candidate) result.dropped.push(`${what} names a document that is not a candidate: ${key || '(no key)'}`);
      else if (what === 'revalidated' && candidate.flagOnly === 'not shown in full') result.dropped.push(`cannot revalidate an unread complete source: ${key}`);
      else if (result.changes.some((c) => c.key === key)) result.dropped.push(`${what} names a document it also rewrote: ${key}`);
      else if (!out.some((o) => o.key === key)) out.push({ documentId: candidate.documentId, key, title: candidate.title, why: text(entry.why, WHY_CHARS) });
    }
    return out;
  };
  result.revalidated = entries(parsed.value.revalidated, 'revalidated');
  result.outdated = entries(parsed.value.outdated, 'outdated').filter((o) => {
    if (result.revalidated.some((r) => r.key === o.key)) {
      result.dropped.push(`outdated names a document it also revalidated: ${o.key}`);
      return false;
    }
    return true;
  });
  return { result };
}

/** The update's lead answer without its UPDATE blocks and its block: the summary. */
function summaryOf(answer: string): string {
  const split = updateBlocks(answer);
  const rest = 'error' in split ? answer : split.rest;
  const fence = lastFence(rest, UPDATE_FENCE);
  return (fence ? rest.slice(0, fence.start) + rest.slice(fence.end) : rest).trim();
}

/**
 * The artifact a Knowledge update's reviewers judge: the summary, each change as a diff against the
 * version the lead was shown (`shown`), and the documents it confirmed and flagged.
 */
export function renderUpdateArtifact(answer: string, result: UpdateResult, shown: (documentId: string) => string): string {
  const parts = [summaryOf(answer) || 'No summary.'];
  for (const change of result.changes) {
    const diff = lineDiff(shown(change.documentId), change.content, 2);
    parts.push([
      `## ${change.title} [${change.key}] v${change.version}`,
      `Why: ${change.why || '(no reason given)'}`,
      diff.truncated ? 'The new text is too large to compare line by line; it replaces the whole document.' : ['```diff', formatUnified(diff) || '(no change)', '```'].join('\n'),
    ].join('\n\n'));
  }
  const listed = (title: string, entries: UpdateResult['revalidated']) => (entries.length ? [`## ${title}`, ...entries.map((e) => `- ${e.title} [${e.key}]: ${e.why || '(no reason given)'}`)].join('\n') : null);
  for (const section of [listed('Confirmed as still right', result.revalidated), listed('Flagged as outdated', result.outdated)]) if (section) parts.push(section);
  if (result.dropped.length) parts.push(['## Left out of the answer', ...result.dropped.map((d) => `- ${d}`)].join('\n'));
  if (!result.changes.length && !result.revalidated.length && !result.outdated.length) parts.push('No document changed, confirmed or flagged.');
  return parts.join('\n\n');
}

/** A Knowledge review's brief without its block. */
export function reviewBrief(answer: string): string {
  const fence = lastFence(answer, REVIEW_FENCE);
  return (fence ? answer.slice(0, fence.start) + answer.slice(fence.end) : answer).trim();
}

/** What every later step of the run reads from the approved review, fenced as data. */
export function reviewNotes(brief: string, result: ReviewResult): string {
  const contradictions = result.contradictions.length
    ? `\n\nContradictions the review listed:\n${result.contradictions.map((c) => `- ${c.title} [${c.key}]: "${c.document}" / work item: "${c.workItem}"`).join('\n')}`
    : '';
  // The contradictions are what later steps must not miss, so the brief gives way to them.
  const room = Math.max(0, NOTES_CHARS - contradictions.length);
  const body = (brief.length > room ? `${brief.slice(0, Math.max(0, room - 20))}\n[… truncated]` : brief) + contradictions;
  const lead = result.contradictions.length
    ? 'Notes from the knowledge review of this work item (approved by its reviewers). Where the work item and a document listed under contradictions conflict, the work item wins: build what the work item asks; the document will be updated.'
    : 'Notes from the knowledge review of this work item (approved by its reviewers):';
  return `${lead}\n${data('KNOWLEDGE REVIEW NOTES', body.slice(0, NOTES_CHARS))}`;
}

/** The contradictions as the approval a person decides on lists them (stored, like other approval summaries). */
export function contradictionSummary(result: ReviewResult): string {
  return [
    'The work item contradicts approved knowledge:',
    ...result.contradictions.map((c) => `- ${c.title} [${c.key}]: "${c.document}" / work item: "${c.workItem}"`),
    'Approve to go on with the work item as written: the contradicted documents get outdated flags. Request changes to have the review look again.',
  ].join('\n');
}

/** The index of the Knowledge Base, as data: what a Knowledge review and its reviewers look across. */
export function indexBlock(index: IndexEntry[]): string {
  const lines = index.map((e) => `- [${e.canonicalKey}] ${e.title} v${e.version} (id=${e.documentId}; ${e.docType}; purpose=${e.reliability?.purpose ?? 'unclassified'}; freshness=${e.reliability?.freshness ?? 'unknown'}; updated ${e.updatedAt.slice(0, 10)})${e.outdated ? ', flagged as outdated' : ''}`);
  return `The approved documents of this project (the Knowledge Base index; the full texts of some of them are above):\n${data('KNOWLEDGE BASE INDEX', lines.join('\n') || '(none)')}`;
}

/** The index and how a Knowledge review's lead answers. */
export function reviewLeadBlock(index: IndexEntry[]): string {
  return [
    indexBlock(index),
    [
      'How to answer:',
      '- Read what the work item asks, the documents above and, where it helps, the code in the current directory.',
      '- Use search_knowledge/read_knowledge/read_decision for omitted sources. Relevant entries may name documentId, version and sectionIds; decisions use decisionId and version, and roadmapIds may name existing parts. Read full required units before claiming a contradiction or validation. These structured selections are checked against the project and captured versions.',
      '- Write a short brief: the relevant documents and why, where the work item contradicts approved knowledge, and the documents that look out of date.',
      `- End the brief with a fenced block tagged ${REVIEW_FENCE} that holds only a JSON object:`,
      '```' + REVIEW_FENCE,
      '{"relevant":[{"key":"…","why":"…"}],"contradictions":[{"key":"…","document":"the document\'s words","workItem":"the work item\'s words"}],"outdated":[{"key":"…","why":"what changed"}]}',
      '```',
      `- Use only keys from the index. At most ${RELEVANT_MAX} relevant documents, most important first: the ones the later steps must build on.`,
      '- A contradiction is where the work item asks for something an approved document rules out. Quote both sides word for word.',
      '- A document is outdated only when you can say what changed, in the code or in a newer document. Say it in "why".',
      `- Write [] for a list with nothing in it; with nothing to report the block is ${KNOWLEDGE_REVIEW_BLOCK.example}.`,
    ].join('\n'),
  ].join('\n\n');
}

/** The candidates and the change, as data: what a Knowledge update and its reviewers look at. */
export function candidatesBlock(candidates: UpdateCandidate[], change: { stat: string; note: string | null }): string {
  const lines = candidates.map((c) => `- [${c.key}] ${c.title} v${c.version} (${c.docType}) — ${c.why}; ${c.rewritable ? 'rewritable' : `flag only: ${c.flagOnly ?? 'not rewritable'}`}${c.flags.map((reason) => `; open flag: ${reason}`).join('')}`);
  return [
    `The documents to check (candidates), why each one is here, and what may be done with it:\n${data('CANDIDATES', lines.join('\n') || '(none)')}`,
    `The change this work item delivered (files and line counts; read the code in the current directory for the details):\n${data('CHANGED FILES', change.stat.trim() || 'No file changed in this run.')}`,
    ...(change.note ? [`The work item's implementation note:\n${data('IMPLEMENTATION NOTE', change.note)}`] : []),
  ].join('\n\n');
}

/** The candidates and how a Knowledge update's lead answers. */
export function updateLeadBlock(candidates: UpdateCandidate[], change: { stat: string; note: string | null }, settings: Required<UpdateSettings>): string {
  const rules = settings.rewrite
    ? [
      '- First a short summary of what you checked.',
      '- For each document you rewrite, one block in this form, with the complete new text of the document:',
      '<<<UPDATE the-key',
      'WHY: what changed and why, in one line',
      'the complete new text of the document',
      '>>>END UPDATE',
      '- Rewrite only documents marked rewritable, and only where the delivered work or the code makes them wrong. Keep everything that is still right, and the document\'s language, title and structure.',
    ]
    : [
      '- First a short summary of what you checked.',
      '- Do not rewrite any document in this step: list every document the change made wrong under outdated.',
    ];
  return [
    candidatesBlock(candidates, change),
    [
      'How to answer:',
      ...rules,
      `- End with a fenced block tagged ${UPDATE_FENCE} that holds only a JSON object:`,
      '```' + UPDATE_FENCE,
      '{"revalidated":[{"key":"…","why":"…"}],"outdated":[{"key":"…","why":"what changed"}]}',
      '```',
      `- "revalidated" lists the documents with an open outdated flag that you checked and found still right; "outdated" lists documents that are wrong but that you may not or cannot rewrite, saying what changed. Use only keys from the candidates, and write [] for a list with nothing in it; with nothing to report the block is ${KNOWLEDGE_UPDATE_BLOCK.example}.`,
    ].join('\n'),
  ].join('\n\n');
}

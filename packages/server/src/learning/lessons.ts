/**
 * The rules a brief's author wrote from how work built on its briefs (handoff lessons design, step 5): one
 * Knowledge document per author and project (`lessons:<author>`). The rules live in the revisions'
 * provenance; the text is their rendering in the person's language, which the person may edit, and their
 * edit wins: it is merged back by the rule ids, never overwritten. The author reads its rules of one kind of
 * brief when it writes that kind again (lessonsBlock); no other agent ever does (knowledge.ts contextFor).
 * A rule the author marks as reaching everywhere is a way of thinking the person holds in any project (how they judge
 * and decide, never one project's style or content): it reaches the specifications of their other projects too
 * (wayOfThinkingBlock).
 */
import { getLocale, locales, m, type Locale } from '@orqestria/i18n';
import type { KnowledgeStore } from '../knowledge.ts';
import { guardLearned, type GuardNote } from './memoryGuard.ts';
import { BRIEF_KINDS, type BriefKind, type SpecGap } from '../workflow/reviews.ts';

export const LESSONS_PREFIX = 'lessons:';
export const lessonsKey = (author: string): string => `${LESSONS_PREFIX}${author}`;
export const isLessonsKey = (key: string): boolean => key.startsWith(LESSONS_PREFIX);

/** Rules per author and kind of brief; the person's own do not count. */
export const MAX_RULES = 8;
/** The rules in a prompt, header included. */
export const LESSONS_BLOCK_CHARS = 1500;
const SEEN_MAX = 500;
const TREND_MAX = 30;
const TREND_RECENT = 10;
const REMOVED_MAX = 100;

export interface LessonRule {
  id: string;
  text: string;
  kind: BriefKind;
  gap?: SpecGap;
  /** How many signals back it. */
  hits: number;
  lastHitAt: string;
  example?: string;
  /** The person wrote or changed it: it does not count to the cap and the author's turn cannot drop it. */
  byPerson?: true;
  /** A way of thinking that holds in any of the person's projects, not this project's style or content. */
  reach?: 'everywhere';
}

export interface LessonsState {
  author: string;
  rules: LessonRule[];
  /** What the person deleted, normalised: never added again. */
  removedByPerson: string[];
  /** The signals already learned from (lessonSignals.ts ids). */
  seen: string[];
  /** Signals per finished task, oldest first. */
  trend: Array<{ taskId: string; signals: number }>;
  nextId: number;
}

export type LessonOp =
  /** `conflicts`: the rules this one says the opposite of: it replaces the author's own, and gives way to the person's. */
  | { op: 'add'; rule: string; gap?: SpecGap; example?: string; evidence: string[]; reach?: 'everywhere'; conflicts?: string[] }
  | { op: 'merge'; into: string; evidence: string[] }
  | { op: 'drop'; id: string; why: string };

/** What the operations need of a signal. */
export interface OpSignal { id: string; kind: BriefKind; fromReviewer: boolean }

const HEADERS: Record<BriefKind, string> = {
  task_spec: 'Rules you wrote from your earlier specifications in this project; follow them unless this task clearly differs.',
  document: 'Rules you wrote from your earlier documents in this project; follow them unless this document clearly differs.',
  finding: 'Rules you wrote from your earlier review findings in this project; follow them unless this finding clearly differs.',
};

const normal = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();

export function emptyLessons(author: string): LessonsState {
  return { author, rules: [], removedByPerson: [], seen: [], trend: [], nextId: 1 };
}

const heading = (kind: BriefKind, locale?: Locale): string => kind === 'task_spec' ? m.srv_lessons_heading_task_spec({}, locale ? { locale } : undefined)
  : kind === 'document' ? m.srv_lessons_heading_document({}, locale ? { locale } : undefined) : m.srv_lessons_heading_finding({}, locale ? { locale } : undefined);

/** The kind whose heading, in any language, this is: the document may have been rendered in another. */
function kindOfHeading(text: string): BriefKind | null {
  return BRIEF_KINDS.find((kind) => locales.some((locale) => heading(kind, locale) === text.trim())) ?? null;
}

/** An example line's text without its label, in whichever language it was rendered. */
function exampleOf(line: string): string {
  const text = line.trim();
  const label = locales.map((locale) => m.srv_lessons_example({ text: '' }, { locale }).trim()).find((prefix) => text.startsWith(prefix));
  return (label ? text.slice(label.length) : text).trim();
}

/**
 * The person's text over the state it was rendered from: a rule whose line is gone was deleted, a changed
 * line is the person's rule now, a new line without an id is a rule of its section the person wrote.
 */
export function mergePersonEdit(state: LessonsState, text: string, at: string): LessonsState {
  const kept = new Set<string>();
  const exampled = new Set<number>();
  const rules: LessonRule[] = [];
  let nextId = state.nextId;
  let kind: BriefKind = 'task_spec';
  let last = -1;
  for (const line of text.split('\n')) {
    // keyword-ok: our own rendering's headings, ids and indented example lines, never prose to classify
    if (/^\s+\S/.test(line)) {
      // An indented line is the example of the rule above it.
      const rule = rules[last];
      if (!rule) continue;
      const example = exampleOf(line);
      exampled.add(last);
      if (example !== (rule.example ?? '')) rules[last] = { ...rule, ...(example ? { example } : {}), byPerson: true };
      continue;
    }
    const head = /^#{2,}\s+(.+)$/.exec(line);
    if (head) { kind = kindOfHeading(head[1]!) ?? kind; last = -1; continue; }
    const entry = /^[-*]\s+(?:\[(L\d+)\]\s*)?(.*\S)\s*$/.exec(line); // keyword-ok: our rendered rule line
    if (!entry) { last = -1; continue; }
    const [, id, body] = entry;
    const rule = id && !kept.has(id) ? state.rules.find((r) => r.id === id) : undefined;
    if (rule) {
      kept.add(rule.id);
      rules.push(normal(rule.text) === normal(body!) ? { ...rule, kind } : { ...rule, kind, text: body!, byPerson: true });
    } else {
      rules.push({ id: `L${nextId++}`, text: body!, kind, hits: 0, lastHitAt: at, byPerson: true });
    }
    last = rules.length - 1;
  }
  // An example whose line the person deleted is gone.
  rules.forEach((rule, index) => {
    if (rule.example && !exampled.has(index)) {
      const { example: _deleted, ...rest } = rule;
      rules[index] = { ...rest, byPerson: true };
    }
  });
  const removed = state.rules.filter((rule) => !kept.has(rule.id)).map((rule) => normal(rule.text));
  return { ...state, rules, nextId, removedByPerson: [...new Set([...state.removedByPerson, ...removed])].slice(-REMOVED_MAX) };
}

/** Why the author's operations cannot be applied, said to it for its one retry; null when they can. */
export function checkLessonOps(state: LessonsState, ops: LessonOp[], signals: OpSignal[]): string | null {
  const byId = new Map(signals.map((s) => [s.id, s]));
  const used = new Set<string>();
  const counts = new Map<BriefKind, number>(BRIEF_KINDS.map((kind) => [kind, state.rules.filter((r) => r.kind === kind && !r.byPerson).length]));
  for (const op of ops) {
    if (op.op === 'drop') {
      const rule = state.rules.find((r) => r.id === op.id);
      if (!rule) return `"drop" ${op.id}: there is no such rule`;
      if (rule.byPerson) return `"drop" ${op.id}: the person wrote that rule; keep it`;
      counts.set(rule.kind, counts.get(rule.kind)! - 1);
      continue;
    }
    const unknown = op.evidence.find((id) => !byId.has(id));
    if (unknown) return `"evidence" names ${unknown}, which is not one of the signals`;
    const kinds = new Set(op.evidence.map((id) => byId.get(id)!.kind));
    if (kinds.size > 1) return 'an operation mixes signals of different kinds of brief; write one rule per kind of brief';
    op.evidence.forEach((id) => used.add(id));
    if (op.op === 'add') {
      const missing = op.conflicts?.find((id) => !state.rules.some((r) => r.id === id));
      if (missing) return `"conflicts" names ${missing}, which is not one of your rules`;
    }
    const kind = [...kinds][0]!;
    if (op.op === 'merge') {
      const rule = state.rules.find((r) => r.id === op.into);
      if (!rule) return `"merge" into ${op.into}: there is no such rule`;
      if (rule.kind !== kind) return `"merge" into ${op.into}: that rule is about another kind of brief than its evidence`;
    } else counts.set(kind, counts.get(kind)! + 1);
  }
  const reviewer = signals.find((s) => s.fromReviewer && !used.has(s.id));
  if (reviewer) return `signal ${reviewer.id} comes from a reviewer with a checked quote: put it in the evidence of an "add" or a "merge"`;
  const over = BRIEF_KINDS.find((kind) => counts.get(kind)! > MAX_RULES);
  if (over) return `the rules for ${over} would be ${counts.get(over)}, at most ${MAX_RULES}: merge into an existing rule or drop one`;
  return null;
}

/**
 * The operations as they may be stored (memoryGuard.ts): credentials and personal data masked, a rule that tries to
 * steer later turns left out, and a new rule that contradicts one the person wrote left out too: the person's stays.
 */
export function guardLessonOps(state: LessonsState, ops: LessonOp[]): { ops: LessonOp[]; notes: GuardNote[] } {
  const notes: GuardNote[] = [];
  const kept: LessonOp[] = [];
  for (const op of ops) {
    if (op.op !== 'add') { kept.push(op); continue; }
    const rule = guardLearned(op.rule, 'rule');
    if (rule.refused) { notes.push({ surface: 'lessons', kinds: rule.kinds, action: 'refused' }); continue; }
    if (op.conflicts?.some((id) => state.rules.find((r) => r.id === id)?.byPerson)) { notes.push({ surface: 'lessons', kinds: [], action: 'kept_person_rule' }); continue; }
    const example = op.example ? guardLearned(op.example, 'rule') : null;
    if (example?.refused) notes.push({ surface: 'lessons', kinds: example.kinds, action: 'refused' });
    const kinds = [...new Set([...rule.kinds, ...(example?.refused ? [] : example?.kinds ?? [])])];
    if (kinds.length) notes.push({ surface: 'lessons', kinds, action: 'masked' });
    const { example: _example, ...rest } = op;
    kept.push({ ...rest, rule: rule.text, ...(example && !example.refused ? { example: example.text } : {}) });
  }
  return { ops: kept, notes };
}

/** The operations applied (checked first, checkLessonOps); `applied`: how many changed a rule. Records the task's signals in `seen` and the trend. */
export function applyLessonOps(state: LessonsState, ops: LessonOp[], signals: OpSignal[], taskId: string, at: string): { state: LessonsState; applied: number } {
  const kindOf = new Map(signals.map((s) => [s.id, s.kind]));
  let rules = [...state.rules];
  let nextId = state.nextId;
  let applied = 0;
  const merge = (rule: LessonRule, evidence: string[]) => {
    rules = rules.map((r) => (r.id === rule.id ? { ...r, hits: r.hits + evidence.length, lastHitAt: at } : r));
    applied++;
  };
  for (const op of ops) {
    if (op.op === 'drop') {
      if (rules.some((r) => r.id === op.id && !r.byPerson)) { rules = rules.filter((r) => r.id !== op.id); applied++; }
    } else if (op.op === 'merge') {
      const rule = rules.find((r) => r.id === op.into);
      if (rule) merge(rule, op.evidence);
    } else {
      const text = op.rule.replace(/\s+/g, ' ').trim();
      if (!text || state.removedByPerson.includes(normal(text))) continue;
      const same = rules.find((r) => normal(r.text) === normal(text));
      if (same) { merge(same, op.evidence); continue; }
      const example = op.example?.replace(/\s+/g, ' ').trim();
      const replaced = new Set((op.conflicts ?? []).filter((id) => rules.some((r) => r.id === id && !r.byPerson)));
      if (replaced.size) rules = rules.filter((r) => !replaced.has(r.id));
      rules.push({ id: `L${nextId++}`, text, kind: kindOf.get(op.evidence[0]!) ?? 'task_spec', ...(op.gap ? { gap: op.gap } : {}), hits: op.evidence.length, lastHitAt: at, ...(example ? { example } : {}), ...(op.reach === 'everywhere' ? { reach: 'everywhere' as const } : {}) });
      applied++;
    }
  }
  const seen = [...new Set([...state.seen, ...signals.map((s) => s.id)])].slice(-SEEN_MAX);
  const trend = [...state.trend.filter((entry) => entry.taskId !== taskId), { taskId, signals: signals.length }].slice(-TREND_MAX);
  return { state: { ...state, rules, nextId, seen, trend }, applied };
}

/**
 * The author's rules as the newest revision that carries them has them (a revision something else wrote keeps
 * none), with the person's latest text merged in when the person wrote the latest revision. `version`: the
 * document's version it was read at, so a write after a long turn can tell the person edited meanwhile.
 */
export function readLessons(knowledge: KnowledgeStore, projectId: string, author: string): { documentId: string | null; version: number; state: LessonsState } {
  const doc = knowledge.documentByKey(projectId, lessonsKey(author));
  if (!doc) return { documentId: null, version: 0, state: emptyLessons(author) };
  const revisions = knowledge.revisions(doc.id).sort((a, b) => b.version - a.version);
  const stored = revisions.map((rev) => rev.provenance.lessons as LessonsState | undefined).find((lessons) => lessons && Array.isArray(lessons.rules));
  const state = stored ? { ...emptyLessons(author), ...stored, author } : emptyLessons(author);
  const latest = revisions[0];
  return { documentId: doc.id, version: doc.currentVersion, state: latest?.provenance.source === 'human' ? mergePersonEdit(state, latest.content, latest.createdAt) : state };
}

/** The document's text in the person's language: one section per kind of brief, a rule a line with its id, then the trend. */
export function renderLessons(state: LessonsState, authorName: string, locale?: Locale): string {
  const options = locale ? { locale } : undefined;
  const parts = [`# ${m.srv_lessons_doc_title({ name: authorName }, options)}`, m.srv_lessons_intro({ name: authorName }, options)];
  const trend = trendLine(state, locale);
  if (trend) parts.push(trend);
  for (const kind of BRIEF_KINDS) {
    const rules = state.rules.filter((r) => r.kind === kind);
    if (!rules.length) continue;
    parts.push([`## ${heading(kind, locale)}`, ...rules.flatMap((r) => [`- [${r.id}] ${r.text}`, ...(r.example ? [`  ${m.srv_lessons_example({ text: r.example }, options)}`] : [])])].join('\n'));
  }
  return `${parts.join('\n\n')}\n`;
}

function trendLine(state: LessonsState, locale?: Locale): string | null {
  if (!state.trend.length) return null;
  const format = new Intl.NumberFormat(locale ?? getLocale(), { maximumFractionDigits: 1 });
  const average = (entries: LessonsState['trend']) => format.format(entries.reduce((sum, e) => sum + e.signals, 0) / entries.length);
  const recent = state.trend.slice(-TREND_RECENT);
  const before = state.trend.slice(0, -TREND_RECENT);
  const options = locale ? { locale } : undefined;
  return m.srv_lessons_trend({ count: recent.length, average: average(recent) }, options) + (before.length ? ` ${m.srv_lessons_trend_before({ average: average(before) }, options)}` : '');
}

/** Stores the state as a new revision, also after the person edited the document (their edit is in the state already). */
export function writeLessons(knowledge: KnowledgeStore, input: { projectId: string; author: string; authorName: string; state: LessonsState; locale?: Locale; actor: string }): { documentId: string; changed: boolean } {
  const result = knowledge.writeRevision({
    projectId: input.projectId, canonicalKey: lessonsKey(input.author), docType: 'note',
    title: m.srv_lessons_doc_title({ name: input.authorName }, input.locale ? { locale: input.locale } : undefined),
    content: renderLessons(input.state, input.authorName, input.locale), provenance: { source: 'lessons', lessons: input.state }, actor: input.actor,
  });
  return { documentId: result.document.id, changed: result.changed };
}

/** The author's rules for one kind of brief, for its prompt: the person's first, then by hits; '' when none. */
export function lessonsBlock(knowledge: KnowledgeStore, projectId: string, author: string, kind: BriefKind): string {
  const rules = readLessons(knowledge, projectId, author).state.rules.filter((r) => r.kind === kind)
    .sort((a, b) => Number(Boolean(b.byPerson)) - Number(Boolean(a.byPerson)) || b.hits - a.hits || b.lastHitAt.localeCompare(a.lastHitAt));
  if (!rules.length) return '';
  let block = HEADERS[kind];
  for (const rule of rules) {
    const line = `\n- ${rule.text}`;
    if (block.length + line.length > LESSONS_BLOCK_CHARS) break;
    block += line;
  }
  return block;
}

/** The person's ways of thinking in a specification prompt, header included. */
export const WAY_OF_THINKING_CHARS = 1500;
const WAY_OF_THINKING_HEADER = 'How the person thinks, learned from what they sent back in their other projects. These are ways of judging and deciding, not a style, look or content to copy: apply them with this project\'s own goals and direction.';

/** The rules marked as reaching everywhere from the person's other projects, most backed first; '' when none. */
export function wayOfThinkingBlock(knowledge: KnowledgeStore, projectId: string): string {
  const seen = new Set<string>();
  const rules: LessonRule[] = [];
  for (const doc of knowledge.lessonDocumentsElsewhere(projectId)) {
    const author = doc.canonicalKey.slice(LESSONS_PREFIX.length);
    for (const rule of readLessons(knowledge, doc.projectId, author).state.rules) {
      if (rule.reach !== 'everywhere' || seen.has(normal(rule.text))) continue;
      seen.add(normal(rule.text));
      rules.push(rule);
    }
  }
  if (!rules.length) return '';
  rules.sort((a, b) => b.hits - a.hits || b.lastHitAt.localeCompare(a.lastHitAt));
  let block = WAY_OF_THINKING_HEADER;
  for (const rule of rules) {
    const line = `\n- ${rule.text}`;
    if (block.length + line.length > WAY_OF_THINKING_CHARS) break;
    block += line;
  }
  return block;
}

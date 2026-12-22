/**
 * What the Roadmap's AI passes ask and how their answers are checked (Roadmap design §8.1, §8.2, C18).
 * Everything an agent answers is data: titles and texts are cut to size, ids that are not this project's
 * are dropped, a leaf without a source is dropped, empty groups go, and a cycle or a tree deeper than
 * four levels makes the whole answer unusable. The prompts are model input (English, not translated).
 */
import { jsonObjectIn } from '../mcpReadme.ts';
import { data } from '../workflow/prompts.ts';
import { ROADMAP_CRITERIA_MAX, ROADMAP_CRITERION_MAX, ROADMAP_KINDS, ROADMAP_MAX_DEPTH, ROADMAP_TEXT_MAX, ROADMAP_TITLE_MAX, type RoadmapKind, type RoadmapSource } from './types.ts';

export type ComposeOrigin = 'asked' | 'built' | 'suggested';

export interface ComposedItem {
  key: string;
  /** A key of this answer, or null with `parentId` for an existing part (or the top). */
  parentKey: string | null;
  parentId: string | null;
  title: string;
  kind: RoadmapKind;
  route: string | null;
  description: string;
  origin: ComposeOrigin;
  committed: boolean;
  sources: RoadmapSource[];
  criteria: string[];
  workItemIds: string[];
}

export interface ComposePayload {
  goal: string;
  audience: string;
  releaseGoal: string;
  questions: string[];
  items: ComposedItem[];
}

export interface ElaboratePayload {
  description: string;
  criteria: string[];
  /** Parts under the elaborated one (parentKey null) or under each other. */
  children: ComposedItem[];
  /** A part already in the plan that does the same; its children go there instead of a copy. */
  similarItemId: string | null;
}

export interface ParseContext {
  workItemIds: Set<string>;
  conversationIds: Set<string>;
  /** Message id → its conversation. */
  messageIds: Map<string, string>;
  /** Live parts of the plan and their depth (a main part is 1). */
  itemDepths: Map<string, number>;
}

const MAX_ITEMS = 300;
const MAX_QUESTIONS = 8;
const ORIGINS: readonly ComposeOrigin[] = ['asked', 'built', 'suggested'];
const str = (x: unknown, max: number) => (typeof x === 'string' ? x.trim().slice(0, max) : '');

/** The language composed text is written in, by the page's locale when the conversations give none. */
const LANGUAGES: Record<string, string> = { en: 'English', hu: 'Hungarian', de: 'German' };

export function composePrompt(input: {
  project: string;
  locale: string;
  conversations: Array<{ id: string; title: string; summary: string | null; messages: Array<{ id: string; text: string }> }>;
  workItems: Array<{ id: string; title: string; type: string; state: string; acceptance: string[] }>;
  overview: string | null;
  brief: string | null;
  plan: Array<{ id: string; depth: number; title: string; committed: boolean }>;
  answers: string[];
}): string {
  const lines = [
    `You are drafting the Roadmap of the software project "${input.project}": a plan in plain words for a person who is not a developer.`,
    'The plan is a tree of parts: main parts (groups of the app) → pages or features → expected behaviour, at most four levels, no empty groups, no part twice under one parent.',
    'Read the material below and the repository in the current folder (read-only: change nothing). Tell apart what the person asked for (in a conversation or a work item: origin "asked"), what the code already has though nobody asked here (origin "built"), and your own suggestions (origin "suggested").',
    'Every part that is not a group of other parts needs at least one source: {"conversationId": "...", "messageId": "..."} for a request in a conversation, {"workItemId": "..."} for a work item, {"path": "relative/path"} for where the code has it. Use only ids from the material.',
    'For each part that should work in a checkable way, give 1 to 5 "criteria": short sentences of what must be true for it to count as done ("A saved note is still there after a reload.").',
    'Link existing work items to the parts they build with "workItemIds". Never invent work items.',
    'When something is unclear and matters, ask it in "questions" (at most 8 short questions) instead of guessing.',
    input.plan.length ? 'CURRENT PLAN lists parts that exist already: do not repeat them; put a new part under one of them with "parentId": its id.' : 'The plan is empty.',
    `Write titles, descriptions, criteria and questions in the language the person writes in the conversations; when there are none, in ${LANGUAGES[input.locale] ?? 'English'}. Code, paths and identifiers stay as they are.`,
    'Answer with one JSON object only, in a ```json block:',
    '{"goal": "one or two sentences", "audience": "who it is for", "releaseGoal": "what the first version must do", "questions": ["..."], "items": [{"key": "k1", "parentKey": null, "parentId": null, "title": "...", "kind": "group|page|capability", "route": "/path or null", "description": "...", "origin": "asked|built|suggested", "sources": [...], "criteria": ["..."], "workItemIds": ["..."]}]}',
  ];
  const blocks: string[] = [];
  if (input.answers.length) blocks.push(data("THE PERSON'S ANSWERS TO YOUR EARLIER QUESTIONS", input.answers.map((a) => `- ${a}`).join('\n')));
  if (input.brief) blocks.push(data('PROJECT BRIEF', input.brief));
  if (input.overview) blocks.push(data('PROJECT OVERVIEW', input.overview));
  if (input.plan.length) blocks.push(data('CURRENT PLAN', input.plan.map((p) => `${'  '.repeat(p.depth - 1)}- ${p.title} (id: ${p.id}${p.committed ? '' : ', idea'})`).join('\n')));
  if (input.workItems.length) {
    blocks.push(data('WORK ITEMS', input.workItems.map((w) => `- ${w.title} (id: ${w.id}; ${w.type}, ${w.state})${w.acceptance.length ? `\n  done when: ${w.acceptance.join(' | ')}` : ''}`).join('\n')));
  }
  for (const c of input.conversations) {
    const body = [c.summary ? `Summary: ${c.summary}` : '', ...c.messages.map((x) => `[messageId ${x.id}] ${x.text}`)].filter(Boolean).join('\n');
    blocks.push(data(`CONVERSATION ${c.id}: ${c.title}`, body));
  }
  return [...lines, '', ...blocks].join('\n');
}

export function elaboratePrompt(input: {
  locale: string;
  part: { id: string; title: string; description: string; path: string[] };
  children: string[];
  criteria: string[];
  notes: string[];
  plan: Array<{ id: string; depth: number; title: string }>;
  workItems: Array<{ title: string; state: string }>;
  goals?: string | null;
  research?: string | null;
  businessPlan?: string | null;
}): string {
  return [
    `You are helping to work out one part of a software project's Roadmap: "${input.part.path.join(' › ')}".`,
    'Read the repository in the current folder if it helps (read-only: change nothing).',
    'Propose: a short description of what this part does for its user; 1 to 5 criteria (short checkable sentences of what must be true for it to count as done); and the parts under it that are missing (each with its own criteria), at most 10. Do not repeat what it already has.',
    'If a part elsewhere in CURRENT PLAN already does the same, give its id as "similarItemId" and put the missing parts there instead of making a copy.',
    `Write in the language of the plan's titles; when unsure, in ${LANGUAGES[input.locale] ?? 'English'}.`,
    'Answer with one JSON object only, in a ```json block:',
    '{"description": "...", "criteria": ["..."], "children": [{"key": "c1", "parentKey": null, "title": "...", "kind": "page|capability", "description": "...", "criteria": ["..."]}], "similarItemId": null}',
    '',
    data('THE PART', [`Title: ${input.part.title}`, input.part.description ? `Description: ${input.part.description}` : '', input.children.length ? `Parts under it: ${input.children.join('; ')}` : '', input.criteria.length ? `Criteria: ${input.criteria.join(' | ')}` : '', input.notes.length ? `Notes: ${input.notes.join(' | ')}` : ''].filter(Boolean).join('\n')),
    ...(input.goals ? [data('PROJECT GOALS', input.goals)] : []),
    ...(input.research ? [data('PROJECT RESEARCH', input.research)] : []),
    ...(input.businessPlan ? [data('BUSINESS PLAN', input.businessPlan)] : []),
    data('CURRENT PLAN', input.plan.map((p) => `${'  '.repeat(p.depth - 1)}- ${p.title} (id: ${p.id})`).join('\n')),
    ...(input.workItems.length ? [data('ITS WORK ITEMS', input.workItems.map((w) => `- ${w.title} (${w.state})`).join('\n'))] : []),
  ].join('\n');
}

/** A composition answer, checked; `{ error }` when it cannot be used at all. */
export function parseCompose(answer: string, ctx: ParseContext): ComposePayload | { error: string } {
  const json = jsonObjectIn(answer) as Record<string, unknown> | null;
  if (!json) return { error: 'the answer held no JSON object' };
  const items = itemsFrom(json.items, ctx, { leafNeedsSource: true });
  if ('error' in items) return items;
  return {
    goal: str(json.goal, 400),
    audience: str(json.audience, ROADMAP_TEXT_MAX),
    releaseGoal: str(json.releaseGoal, ROADMAP_TEXT_MAX),
    questions: (Array.isArray(json.questions) ? json.questions : []).map((q) => str(q, 500)).filter(Boolean).slice(0, MAX_QUESTIONS),
    items,
  };
}

/** An elaboration answer for the part `itemId` (at `depth`), checked; `{ error }` when unusable. */
export function parseElaborate(answer: string, ctx: ParseContext & { itemId: string; depth: number; related: Set<string> }): ElaboratePayload | { error: string } {
  const json = jsonObjectIn(answer) as Record<string, unknown> | null;
  if (!json) return { error: 'the answer held no JSON object' };
  const similar = str(json.similarItemId, 64);
  const similarItemId = similar && ctx.itemDepths.has(similar) && !ctx.related.has(similar) ? similar : null;
  // The children hang under the part (or the similar part), so their depth starts below the deeper of the two.
  const base = Math.max(ctx.depth, similarItemId ? ctx.itemDepths.get(similarItemId)! : 0);
  const children = itemsFrom(json.children, { ...ctx, itemDepths: new Map() }, { leafNeedsSource: false, baseDepth: base, max: 10 });
  if ('error' in children) return children;
  return {
    description: str(json.description, ROADMAP_TEXT_MAX),
    criteria: criteriaFrom(json.criteria),
    children: children.map((c) => ({ ...c, parentId: null, origin: 'suggested' as const, committed: true })),
    similarItemId,
  };
}

function criteriaFrom(value: unknown): string[] {
  return (Array.isArray(value) ? value : []).map((c) => str(c, ROADMAP_CRITERION_MAX)).filter(Boolean).slice(0, ROADMAP_CRITERIA_MAX);
}

function sourcesFrom(value: unknown, ctx: ParseContext): RoadmapSource[] {
  const out: RoadmapSource[] = [];
  for (const raw of Array.isArray(value) ? value : []) {
    if (!raw || typeof raw !== 'object') continue;
    const s = raw as Record<string, unknown>;
    const conversationId = str(s.conversationId, 64);
    const messageId = str(s.messageId, 64);
    const workItemId = str(s.workItemId, 64);
    const path = str(s.path, 300);
    if (conversationId && ctx.conversationIds.has(conversationId)) {
      out.push(messageId && ctx.messageIds.get(messageId) === conversationId ? { kind: 'conversation', conversationId, messageId } : { kind: 'conversation', conversationId });
    } else if (workItemId && ctx.workItemIds.has(workItemId)) out.push({ kind: 'work_item', workItemId });
    else if (path && !path.startsWith('/') && !path.split('/').includes('..')) out.push({ kind: 'code', path });
  }
  return out;
}

function itemsFrom(value: unknown, ctx: ParseContext, opts: { leafNeedsSource: boolean; baseDepth?: number; max?: number }): ComposedItem[] | { error: string } {
  const raw = (Array.isArray(value) ? value : []).filter((v): v is Record<string, unknown> => Boolean(v) && typeof v === 'object');
  const items: ComposedItem[] = [];
  const keys = new Set<string>();
  for (const v of raw.slice(0, opts.max ?? MAX_ITEMS)) {
    const key = str(v.key, 64) || `k${items.length + 1}`;
    const title = str(v.title, ROADMAP_TITLE_MAX);
    if (!title || keys.has(key)) continue;
    keys.add(key);
    const kind = (ROADMAP_KINDS as readonly string[]).includes(String(v.kind)) ? (v.kind as RoadmapKind) : 'capability';
    const origin = (ORIGINS as readonly string[]).includes(String(v.origin)) ? (v.origin as ComposeOrigin) : 'suggested';
    const parentId = str(v.parentId, 64);
    items.push({
      key,
      parentKey: str(v.parentKey, 64) || null,
      parentId: parentId && ctx.itemDepths.has(parentId) ? parentId : null,
      title,
      kind,
      route: str(v.route, ROADMAP_TITLE_MAX) || null,
      description: str(v.description, ROADMAP_TEXT_MAX),
      origin,
      committed: typeof v.committed === 'boolean' ? v.committed : origin !== 'suggested',
      sources: sourcesFrom(v.sources, ctx),
      criteria: criteriaFrom(v.criteria),
      workItemIds: (Array.isArray(v.workItemIds) ? v.workItemIds : []).map((w) => str(w, 64)).filter((w) => ctx.workItemIds.has(w)),
    });
  }
  // A parent key that names no item of the answer makes the item a main part (or a child of its parentId).
  for (const item of items) if (item.parentKey && !keys.has(item.parentKey)) item.parentKey = null;
  const byKey = new Map(items.map((i) => [i.key, i]));
  // Cycles and depth, before anything is dropped.
  const depthOf = new Map<string, number>();
  for (const item of items) {
    const seen = new Set<string>();
    let current: ComposedItem | undefined = item;
    let depth = 0;
    while (current) {
      if (seen.has(current.key)) return { error: `a cycle through "${current.title}"` };
      seen.add(current.key);
      depth += 1;
      if (!current.parentKey) {
        depth += current.parentId ? ctx.itemDepths.get(current.parentId)! : opts.baseDepth ?? 0;
        break;
      }
      current = byKey.get(current.parentKey);
    }
    if (depth > ROADMAP_MAX_DEPTH) return { error: `"${item.title}" would be ${depth} levels deep, more than ${ROADMAP_MAX_DEPTH}` };
    depthOf.set(item.key, depth);
  }
  // Drop, until nothing changes: leaves without a source, empty groups, and anything under a dropped part.
  let kept = items;
  for (;;) {
    const keptKeys = new Set(kept.map((i) => i.key));
    const hasChild = new Set(kept.filter((i) => i.parentKey).map((i) => i.parentKey!));
    const next = kept.filter((i) => {
      if (i.parentKey && !keptKeys.has(i.parentKey)) return false;
      if (hasChild.has(i.key)) return true;
      if (i.kind === 'group') return false;
      return !opts.leafNeedsSource || i.sources.length > 0;
    });
    if (next.length === kept.length) break;
    kept = next;
  }
  // One title per parent (case and spaces aside); a later one and what hangs under it go.
  const titles = new Set<string>();
  const dropped = new Set<string>();
  const out: ComposedItem[] = [];
  for (const item of kept) {
    if (item.parentKey && dropped.has(item.parentKey)) {
      dropped.add(item.key);
      continue;
    }
    const id = `${item.parentKey ?? `#${item.parentId ?? ''}`}\u0000${item.title.toLowerCase().replace(/\s+/g, ' ').trim()}`;
    if (titles.has(id)) {
      dropped.add(item.key);
      continue;
    }
    titles.add(id);
    out.push(item);
  }
  return out;
}

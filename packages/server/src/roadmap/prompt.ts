/**
 * The Roadmap as agents read it, and how they propose into it (Roadmap design §8.3, C11, C12): the
 * `PROJECT ROADMAP` block of a Hub reply's prompt (goal, who it is for, the first version's goal, the
 * plan as indented lines with ids, then what is left unmerged or uncommitted), the rules that come with
 * it, and the `orqestria-roadmap` block a reply proposes ideas in. Everything here is model input.
 */
import type { Leftovers, LeftoverOwner } from './leftovers.ts';
import type { LiveState } from './live.ts';
import { ROADMAP_TEXT_MAX, ROADMAP_TITLE_MAX, type RoadmapItem, type RoadmapPlan, type RoadmapProgress } from './types.ts';

export const ROADMAP_FENCE = 'orqestria-roadmap';
const MAX_IDEAS = 5;
const REASON_MAX = 500;

// Model input: not translated.
const OWNER_WORDS: Record<LeftoverOwner, string> = {
  orqestria: 'an Orqestria agent',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  person_or_tool: 'not an Orqestria agent (the person or another tool)',
  unknown: 'unknown',
};

/** The rules that come with the block, for the speaker of a Hub reply. */
export const ROADMAP_RULES: string[] = [
  'The project\'s goal and plan are in PROJECT ROADMAP. Keep what you propose within that goal. When the person asks for something outside it, say so in one sentence and offer to add it to the Roadmap as an idea.',
  `To propose new parts for the plan, end your reply with a fenced \`${ROADMAP_FENCE}\` block holding a JSON array of at most ${MAX_IDEAS} objects: {"title": "Short name of the part", "parentId": "id of the part it belongs under, from PROJECT ROADMAP, or null", "description": "what it should do", "reason": "why, in one sentence"}. They become ideas only after the person accepts them; never present them as decided.`,
  'When a reply also proposes a task, include only new Roadmap parts that task serves: the task start card offers them as checked options. The person can uncheck any and approve the work without adding it; do not claim the plan changed before that approval.',
  'When PROJECT ROADMAP lists unmerged branches or uncommitted changes that touch the request, say so and ask before starting the same work again.',
];

/** The `PROJECT ROADMAP` block's text; null when the plan has neither a goal nor parts. */
export function roadmapBlock(input: { plan: RoadmapPlan; items: RoadmapItem[]; leftovers: Leftovers | null; progress?: RoadmapProgress; live?: Record<string, LiveState> }, budget = 12_000): string | null {
  const { plan, items, leftovers } = input;
  if (!plan.goal && !items.length) return null;
  const head: string[] = [];
  if (plan.goal) head.push(`Goal: ${plan.goal}`); // i18n-ignore: model input
  if (plan.audience) head.push(`For: ${plan.audience}`); // i18n-ignore: model input
  if (plan.releaseGoal) head.push(`First version: ${plan.releaseGoal}`); // i18n-ignore: model input
  const tail = leftovers ? leftoverLines(leftovers) : [];
  const depth = depths(items);
  const state = (item: RoadmapItem): string => {
    const proof = input.progress?.items[item.id]?.chip ?? (item.committed ? 'planned' : 'idea');
    if (proof === 'idea') return proof;
    const live = input.live?.[item.id];
    if (live?.waiting) return `waiting: ${live.waiting}; proof: ${proof}`;
    if (live) return `working; proof: ${proof}`;
    return proof;
  };
  const fits = (maxDepth: number) => [...head, ...treeLines(items, depth, maxDepth, state), ...tail].join('\n');
  let maxDepth = 4;
  let text = fits(maxDepth);
  while (text.length > budget && maxDepth > 1) text = fits((maxDepth -= 1));
  return text.length <= budget ? text : cut([...head, ...treeLines(items, depth, 1, state)], tail, budget);
}

/** The main parts (and then the leftovers) that fit, with how many main parts were left out; never over the budget. */
function cut(lines: string[], tail: string[], budget: number): string {
  const more = (k: number) => `(+${k} more main parts)`; // i18n-ignore: model input
  const out: string[] = [];
  let size = 0;
  let dropped = 0;
  const room = more(lines.length).length + 1;
  for (const line of lines) {
    const main = line.startsWith('- [');
    if (dropped || size + line.length + 1 + room > budget) {
      if (main) dropped += 1;
      continue;
    }
    out.push(line);
    size += line.length + 1;
  }
  if (dropped) {
    out.push(more(dropped));
    size += room;
  }
  for (const line of tail) {
    if (size + line.length + 1 > budget) break;
    out.push(line);
    size += line.length + 1;
  }
  return out.join('\n').slice(0, budget);
}

/** A reply's `orqestria-roadmap` ideas, and its text without the block; a block that is not JSON stays in the text. */
export function extractRoadmapIdeas(answer: string): { content: string; ideas: Array<{ title: string; anchorItemId: string | null; description: string; reason: string }> } {
  let ideas: Array<{ title: string; anchorItemId: string | null; description: string; reason: string }> = [];
  const fence = new RegExp(`\\n?\`\`\`${ROADMAP_FENCE}[^\\n]*\\n([\\s\\S]*?)\`\`\`[ \\t]*`);
  const content = answer.replace(fence, (block, json: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      return block;
    }
    const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' && Array.isArray((parsed as { ideas?: unknown }).ideas) ? (parsed as { ideas: unknown[] }).ideas : [];
    const str = (x: unknown, max: number) => (typeof x === 'string' ? x.trim().slice(0, max) : '');
    ideas = list
      .filter((v): v is Record<string, unknown> => Boolean(v) && typeof v === 'object')
      .map((v) => ({ title: str(v.title, ROADMAP_TITLE_MAX), anchorItemId: str(v.parentId, 64) || null, description: str(v.description, ROADMAP_TEXT_MAX), reason: str(v.reason, REASON_MAX) }))
      .filter((idea) => idea.title)
      .slice(0, MAX_IDEAS);
    return '';
  });
  return { content: content.trim(), ideas };
}

function depths(items: RoadmapItem[]): Map<string, number> {
  const byId = new Map(items.map((i) => [i.id, i]));
  const depth = new Map<string, number>();
  const of = (item: RoadmapItem): number => {
    const known = depth.get(item.id);
    if (known) return known;
    const parent = item.parentId ? byId.get(item.parentId) : undefined;
    const d = parent ? of(parent) + 1 : 1;
    depth.set(item.id, d);
    return d;
  };
  for (const item of items) of(item);
  return depth;
}

/** The plan's lines down to `maxDepth`; each parent whose children are left out says how many. */
function treeLines(items: RoadmapItem[], depth: Map<string, number>, maxDepth: number, state: (item: RoadmapItem) => string): string[] {
  if (!items.length) return [];
  const byId = new Map(items.map((i) => [i.id, i]));
  // Each part below maxDepth is counted once, under its nearest shown ancestor.
  const counts = new Map<string, number>();
  for (const item of items) {
    if (depth.get(item.id)! <= maxDepth) continue;
    let shown = item;
    while (depth.get(shown.id)! > maxDepth) shown = byId.get(shown.parentId!)!;
    counts.set(shown.id, (counts.get(shown.id) ?? 0) + 1);
  }
  const out = ['Plan:']; // i18n-ignore: model input
  for (const item of items) {
    const d = depth.get(item.id)!;
    if (d > maxDepth) continue;
    out.push(`${'  '.repeat(d - 1)}- [${state(item)}] ${item.title} (id: ${item.id})`);
    const more = counts.get(item.id);
    if (more) out.push(`${'  '.repeat(d)}(+${more} more)`); // i18n-ignore: model input
  }
  return out;
}

function leftoverLines(leftovers: Leftovers): string[] {
  const lines: string[] = [];
  for (const b of leftovers.branches) {
    const what = b.workItem ? `"${b.workItem.title}"` : 'no work item';
    const who = b.agents.length ? b.agents.join(', ') : OWNER_WORDS[b.owner];
    lines.push(`Unmerged: ${b.branch} — ${what}, ${b.reason === 'no_work_item' ? 'not Orqestria work' : b.reason}, by ${who}`); // i18n-ignore: model input
  }
  for (const u of leftovers.uncommitted) {
    const where = u.scope === 'checkout' ? 'the project folder' : u.path;
    const who = u.workItem ? `"${u.workItem.title}" (${u.agents.join(', ') || OWNER_WORDS[u.owner]})` : OWNER_WORDS[u.owner];
    lines.push(`Uncommitted: ${u.files}${u.incomplete ? '+' : ''} files in ${where} — ${who}`); // i18n-ignore: model input
  }
  const unmapped = leftovers.unmapped;
  if (unmapped?.total) {
    const more = unmapped.total > 10 ? ` (+${unmapped.total - 10} more)` : '';
    lines.push(`Outside the Roadmap: ${unmapped.total} product files changed on the default branch belong to no part: ${unmapped.files.slice(0, 10).join(', ')}${more}`); // i18n-ignore: model input
  }
  return lines;
}

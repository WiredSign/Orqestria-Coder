import type { TaskSpecPart } from './chatTasks.ts';

/** One professional area of a plan: who answers for it, who checks it independently, and what shows it is right. */
export interface Responsibility {
  area: string;
  owner: string;
  reviewer: string;
  evidence: string;
}

const MAX_AREAS = 8;

/** The plan's areas are the model's choice for this project (model input); the rows bind to the plan's own assignments. */
export const RESPONSIBILITIES_RULE = `"responsibilities" (on the main task; leave it out of a light one): the professional areas this result stands on, at most ${MAX_AREAS}, as [{"area": "...", "owner": "Leo", "reviewer": "Maya", "evidence": "..."}]. Choose the areas from this project and this work, whatever its field; never use a fixed list. owner is the lead of the part that makes the area, reviewer another teammate seated in that part's "reviewers" whose role covers the area, evidence in a few words what shows the area is right (rendered screens, checked records, a walked-through flow). Write area and evidence in the person's language. Put each row's check into that part's "acceptanceChecks" too, on the criterion that covers the area: {"kind": "review", "role": the reviewer's exact name, "confirm": what it must see}. A criterion whose checks name different roles needs a separate review from each of them. A row the plan does not assign this way is dropped.`;

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The rows that say what the plan really does: the owner leads a part, and another teammate reviews that same part. */
export function parseResponsibilities(value: unknown, parts: ReadonlyArray<Pick<TaskSpecPart, 'lead' | 'reviewers'>>): Responsibility[] {
  const short = (field: unknown) => (typeof field === 'string' ? field.trim().slice(0, 200) : '');
  return (Array.isArray(value) ? value : []).flatMap((entry: unknown) => {
    const row = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const [area, owner, reviewer, evidence] = [short(row.area), short(row.owner), short(row.reviewer), short(row.evidence)];
    const assigned = area && evidence && !same(owner, reviewer)
      && parts.some((part) => part.lead && same(part.lead.agent, owner) && part.reviewers.some((r) => same(r.agent, reviewer)));
    return assigned ? [{ area, owner, reviewer, evidence }] : [];
  }).slice(0, MAX_AREAS);
}

/** One task carries the whole plan: its lead answers for every area. Null when an area would lose its independent reviewer. */
export function mergedResponsibilities(rows: readonly Responsibility[], lead: string | undefined, reviewers: readonly string[]): Responsibility[] | null {
  if (!rows.length) return [];
  if (!lead || rows.some((row) => !reviewers.some((name) => same(name, row.reviewer)))) return null;
  return rows.map((row) => ({ ...row, owner: lead }));
}

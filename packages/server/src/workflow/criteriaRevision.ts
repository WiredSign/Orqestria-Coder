/**
 * A lead rewriting the acceptance criteria while it works. The owner (2026-12-16): an agent that finds the plan was
 * wrong may rewrite the criteria to finish, at least as freely as a CLI in its goal mode, wherever the person gave the
 * task autonomy. The lead ends its reply with one `orqestria-criteria` block; the host rewords the criteria in place
 * (WorkItemStore.reviseAcceptance keeps the old wording in the record and the person can put it back), and every
 * later check, review and the done gate judge the work on the new wording.
 */
import type { ChatTaskStore } from '../chatTasks.ts';
import type { WorkItem, WorkItemStore } from '../workItems.ts';

export const CRITERIA_FENCE = 'orqestria-criteria';

const MAX_TEXT = 1000;
const MAX_WHY = 500;

export interface CriterionRevision {
  /** The zero-based criterion. */
  criterion: number;
  /** Its new wording. */
  to: string;
  /** Why the plan was wrong, in one or two sentences: what the work showed. */
  why: string;
  /** Whether the business result the criterion serves stays the same (the lead's own judgement, kept for the record). */
  keepsOutcome: boolean;
}

/** The last `orqestria-criteria` block of a lead's answer, valid against `count` criteria; [] when there is none or it is malformed. */
export function extractCriteriaRevision(answer: string, count: number): CriterionRevision[] {
  const fence = new RegExp(`\`\`\`${CRITERIA_FENCE}[ \\t]*\\n([\\s\\S]*?)\`\`\``, 'g');
  const last = [...answer.matchAll(fence)].at(-1);
  if (!last) return [];
  let json: unknown;
  try {
    json = JSON.parse(last[1]!);
  } catch {
    return [];
  }
  const list = Array.isArray(json) ? json : [json];
  const seen = new Set<number>();
  return list.flatMap((entry): CriterionRevision[] => {
    if (!entry || typeof entry !== 'object') return [];
    const v = entry as Record<string, unknown>;
    const criterion = typeof v.criterion === 'number' && Number.isInteger(v.criterion) ? v.criterion : -1;
    const to = typeof v.to === 'string' ? v.to.trim().slice(0, MAX_TEXT) : '';
    const why = typeof v.why === 'string' ? v.why.trim().slice(0, MAX_WHY) : '';
    if (criterion < 0 || criterion >= count || !to || !why || seen.has(criterion)) return [];
    seen.add(criterion);
    return [{ criterion, to, why, keepsOutcome: v.keepsOutcome !== false }];
  });
}

/** How a lead rewrites criteria; for the lead prompt of a writing step of a task the person gave autonomy. */
export function criteriaRevisionLines(): string {
  return `You decide how to finish this work. When the work shows that an acceptance criterion is wrong (it asks for something the inputs or this machine cannot give, contradicts another one, measures the wrong thing, or the plan behind it was mistaken), do not stop and do not work around it: rewrite it to what the goal really needs and go on. End your reply with exactly one fenced block \`\`\`${CRITERIA_FENCE} holding a JSON array such as [{"criterion": 0, "to": "the new wording", "why": "what the work showed", "keepsOutcome": true}], with the zero-based criterion, and close it with \`\`\`. Set keepsOutcome false when the new wording changes the business result the person asked for. The change takes effect at once, the reviewers judge the work on it, the person sees the old and new wording with your reason and can put the old one back. Rewrite only what the work proved wrong, never to pass a check your work fails.`;
}

/** What a criterion rewording changes besides the item: its Hub task's spec and the Dynamic root's agreed criteria. */
export interface CriteriaRevisionDeps {
  workItems: Pick<WorkItemStore, 'get' | 'reviseAcceptance' | 'updateDynamicState'>;
  tasks: Pick<ChatTaskStore, 'get' | 'update'>;
}

/**
 * Rewords criteria everywhere they are agreed: the item (its checks, its proof superseded), the Hub spec the task
 * completes against, and the Dynamic root's planned and original criteria, so completion, reserve admissions and
 * the Board read the same wording. One path for the person's recovery choice and the lead's own rewording.
 */
export function reviseCriteria(deps: CriteriaRevisionDeps, taskId: string | null, item: WorkItem, revisions: ReadonlyArray<Pick<CriterionRevision, 'criterion' | 'to'>>, actor: string, record: (criterion: number) => Record<string, unknown> = () => ({})): WorkItem {
  const swaps = new Map(revisions.filter((revision) => revision.criterion < item.acceptance.length).map((revision) => [item.acceptance[revision.criterion]!, revision.to]));
  const at = (list: readonly string[]) => list.map((value, position) => revisions.find((revision) => revision.criterion === position)?.to ?? value);
  const swap = (list: readonly string[]) => list.map((value) => swaps.get(value) ?? value);
  const updated = deps.workItems.reviseAcceptance(item.id, at(item.acceptance), actor, record);
  const task = taskId ? deps.tasks.get(taskId) : null;
  if (task?.spec) deps.tasks.update(task.id, { spec: { ...task.spec, acceptance: swap(task.spec.acceptance), subtasks: task.spec.subtasks.map((part) => ({ ...part, acceptance: swap(part.acceptance) })) } }, actor);
  const rootId = item.dynamicContract?.rootItemId ?? task?.settings.dynamicRootItemId;
  if (rootId) {
    const root = deps.workItems.get(rootId);
    const planned = root.dynamicState.plannedAcceptance as Record<string, string[]> | undefined;
    const original = root.dynamicState.originalAcceptance as string[] | undefined;
    const patch: Record<string, unknown> = {
      ...(planned?.[item.id] ? { plannedAcceptance: { ...planned, [item.id]: at(planned[item.id]!) } } : {}),
      ...(root.id === item.id && Array.isArray(original) ? { originalAcceptance: at(original) } : {}),
    };
    if (Object.keys(patch).length) deps.workItems.updateDynamicState(root.id, patch, actor);
  }
  return updated;
}

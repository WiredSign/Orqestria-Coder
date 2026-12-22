/**
 * The Roadmap's progress (Roadmap design §6): a pure function of the plan's parts, their criteria,
 * the verifications and the linked work, so the page and an agent always see the same numbers and
 * the client can never write one.
 *
 * - The unit is a committed criterion: a live criterion of a live, committed part. Ideas never count.
 * - A criterion is proven when every current check passed on the same commit. A
 *   check counts on the default branch only (design C22); the person's "Kipróbáltam, működik" counts
 *   at once. A pass in a task's Preview waits for the merge and counts nothing yet.
 * - A part's percentage is the weight of its subtree's proven criteria over all of them, rounded down,
 *   summed, never averaged; a criterion counts once however many work items link the part.
 * - Every committed part, including groups, needs criteria in its release subtree. Neither the
 *   project nor its ancestors claim complete proof while any descendant remains unassessed.
 */
import type { RoadmapEvidence } from './evidence.ts';
import type { CriterionState, ItemProgress, RoadmapCheck, RoadmapCriterion, RoadmapItem, RoadmapLink, RoadmapProgress, RoadmapVerification, RowChip, VerificationEvidence } from './types.ts';

/** How long proof that stopped counting is mentioned on the strip. */
const LOST_DAYS = 7;

const counts = (v: RoadmapVerification) => !v.invalidatedAt && (v.kind === 'person' || v.stage === 'default');
const newestFirst = (a: RoadmapVerification, b: RoadmapVerification) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0);

interface CriterionView { state: CriterionState; by: string | null; at: string | null; evidence: VerificationEvidence | null; lost: 'changed' | 'failed' | 'bug' | null }

/** The bugs linked to a part (or above it): one still open, and when the newest was linked. */
interface Bugs { open: boolean; since: string | null }

/** Current is newest first: each check contributes only its latest result for this source snapshot. */
function batchResult(latest: RoadmapVerification, current: RoadmapVerification[], checks: RoadmapCheck[]): RoadmapVerification | null {
  if (latest.kind === 'person' || latest.checkId === null) return latest;
  const authored = checks.find(check => check.id === latest.checkId);
  if (!authored || (latest.stage === 'branch' && authored.workItemId !== latest.evidence.workItemId)) return null;
  const expected = checks.filter(check => latest.stage === 'default' ? check.scope === 'default'
    : check.workItemId === authored.workItemId && check.scope === authored.scope && check.sourceRunId === authored.sourceRunId);
  const results = expected.map(check => current.find(result => result.checkId === check.id && result.stage === latest.stage
    && result.evidence.commit === latest.evidence.commit && result.evidence.workItemId === latest.evidence.workItemId));
  return results.find(result => result?.result === 'failed') ?? (results.every(Boolean) ? latest : null);
}

function criterionView(criterion: RoadmapCriterion, all: RoadmapVerification[], checks: RoadmapCheck[], since: number, bugs: Bugs): CriterionView {
  const recentIso = (iso: string) => Date.parse(iso) >= since;
  // An open bug takes the proof back (design C17); once it is done, only proof newer than the bug counts.
  if (bugs.open) {
    const had = all.some((v) => counts(v) && v.result === 'passed' && v.criterionVersion === criterion.version);
    return { state: 'bug', by: null, at: bugs.since, evidence: null, lost: had && bugs.since && recentIso(bugs.since) ? 'bug' : null };
  }
  const own = bugs.since ? all.filter((v) => v.createdAt > bugs.since!) : all;
  // Store order is oldest first (timestamp, insertion order). Reverse before the stable sort so a
  // later result wins even when two records share the same millisecond.
  const sorted = [...own].reverse().sort(newestFirst);
  const current = sorted.filter((v) => !v.invalidatedAt && v.criterionVersion === criterion.version);
  const latest = current.find(v => counts(v) && (v.checkId === null || v.kind === 'person' || checks.some(check => check.scope === 'default' && check.id === v.checkId)));
  const counting = latest ? batchResult(latest, current, checks) : null;
  const recent = (iso: string) => Date.parse(iso) >= since;
  if (counting) {
    const state: CriterionState = counting.result === 'failed' ? 'failed' : counting.kind === 'person' ? 'confirmed' : 'verified';
    // A failure after a pass is proof lost; a failure with no pass before it was never proof.
    const lostByFailure = state === 'failed' && recent(counting.createdAt)
      && current.slice(current.indexOf(counting) + 1).some((v) => counts(v) && v.result === 'passed');
    return { state, by: counting.by, at: counting.createdAt, evidence: counting.kind === 'person' ? null : counting.evidence, lost: lostByFailure ? 'failed' : null };
  }
  const waiting = current.find((v) => v.stage === 'branch' && batchResult(v, current, checks)?.result === 'passed');
  if (waiting) return { state: 'waiting_merge', by: waiting.by, at: waiting.createdAt, evidence: waiting.evidence, lost: null };
  const invalidated = sorted.find((v) => v.invalidatedAt && v.result === 'passed');
  if (invalidated) return { state: 'changed', by: invalidated.by, at: invalidated.invalidatedAt!, evidence: null, lost: recent(invalidated.invalidatedAt!) ? 'changed' : null };
  const proven = sorted.find((v) => counts(v) && v.result === 'passed' && v.criterionVersion < criterion.version);
  if (proven) return { state: 'changed', by: proven.by, at: proven.createdAt, evidence: null, lost: recent(criterion.updatedAt) ? 'changed' : null };
  return { state: 'open', by: null, at: null, evidence: null, lost: null };
}

export function computeProgress(input: { items: RoadmapItem[]; criteria: RoadmapCriterion[]; checks: RoadmapCheck[]; verifications: RoadmapVerification[]; links: RoadmapLink[]; now?: number }): RoadmapProgress {
  const since = (input.now ?? Date.now()) - LOST_DAYS * 86_400_000;
  const byCriterion = new Map<string, RoadmapVerification[]>();
  for (const v of input.verifications) byCriterion.set(v.criterionId, [...(byCriterion.get(v.criterionId) ?? []), v]);
  const items = new Map(input.items.map((i) => [i.id, i]));
  const children = new Map<string, RoadmapItem[]>();
  for (const i of input.items) if (i.parentId) children.set(i.parentId, [...(children.get(i.parentId) ?? []), i]);
  const criteriaOf = new Map<string, RoadmapCriterion[]>();
  for (const c of input.criteria) if (items.has(c.itemId)) criteriaOf.set(c.itemId, [...(criteriaOf.get(c.itemId) ?? []), c]);
  const doneWork = new Set(input.links.filter((l) => l.state === 'done').map((l) => l.itemId));

  // The bugs on each part: those linked to it or to a part above it.
  const bugLinks = input.links.filter((l) => l.type === 'bug');
  const bugsOf = (itemId: string): Bugs => {
    const chain = new Set<string>();
    for (let at = items.get(itemId); at; at = at.parentId ? items.get(at.parentId) : undefined) chain.add(at.id);
    const mine = bugLinks.filter((l) => chain.has(l.itemId));
    const newest = mine.map((l) => l.createdAt).sort().at(-1) ?? null;
    return { open: mine.some((l) => l.state !== 'done' && l.state !== 'cancelled'), since: newest };
  };
  const views: Record<string, CriterionView> = {};
  for (const c of input.criteria) if (items.has(c.itemId)) views[c.id] = criterionView(c, byCriterion.get(c.id) ?? [], input.checks.filter(check => check.criterionId === c.id && check.criterionVersion === c.version), since, bugsOf(c.itemId));

  const subtree = (id: string): RoadmapItem[] => [items.get(id)!, ...(children.get(id) ?? []).flatMap((child) => subtree(child.id))];
  const releaseMembership = new Map<string, boolean>();
  const inRelease = (item: RoadmapItem): boolean => {
    const known = releaseMembership.get(item.id);
    if (known !== undefined) return known;
    const parent = item.parentId ? items.get(item.parentId) : undefined;
    const included = item.committed && (!parent || inRelease(parent));
    releaseMembership.set(item.id, included);
    return included;
  };
  const releaseParts = new Map(input.items.map((item) => [item.id, subtree(item.id).filter(inRelease)]));
  const releaseCriteria = new Map(input.items.map((item) => [item.id, releaseParts.get(item.id)!.flatMap((p) => criteriaOf.get(p.id) ?? [])]));
  const unassessed = input.items.filter((item) => inRelease(item) && releaseCriteria.get(item.id)!.length === 0).map((item) => item.id);
  const unassessedIds = new Set(unassessed);
  const proven = (state: CriterionState) => state === 'verified' || state === 'confirmed';
  const percentOf = (list: RoadmapCriterion[]): number | null => {
    const all = list.reduce((sum, c) => sum + c.weight, 0);
    if (!all) return null;
    const done = list.filter((c) => proven(views[c.id]!.state)).reduce((sum, c) => sum + c.weight, 0);
    return Math.floor((100 * done) / all + 1e-9);
  };

  const out: Record<string, ItemProgress> = {};
  for (const item of input.items) {
    const parts = releaseParts.get(item.id)!;
    const committed = releaseCriteria.get(item.id)!;
    const verified = committed.filter((c) => proven(views[c.id]!.state)).length;
    const assessed = !parts.some((p) => unassessedIds.has(p.id));
    const percent = percentOf(committed);
    const included = inRelease(item);
    const base = { percent: included ? percent === 100 && !assessed ? 99 : percent : null, verified: included ? verified : 0, count: included ? committed.length : 0 };
    let chip: RowChip;
    if (!included) chip = 'idea';
    else if (!committed.length) chip = 'unassessed';
    else if (verified === committed.length && assessed) chip = committed.every((c) => views[c.id]!.state === 'confirmed') ? 'confirmed' : 'verified';
    else if (parts.some((p) => doneWork.has(p.id) || p.sources.some((s) => s.kind === 'code')) || committed.some((c) => views[c.id]!.state === 'waiting_merge')) chip = 'awaiting';
    else chip = 'planned';
    out[item.id] = { ...base, chip };
  }

  const committedAll = input.items.filter(inRelease).flatMap((i) => criteriaOf.get(i.id) ?? []);
  let percent = percentOf(committedAll);
  if (percent === 100 && unassessed.length) percent = 99;
  const lost = (['changed', 'failed', 'bug'] as const)
    .map((reason) => ({ reason, count: committedAll.filter((c) => views[c.id]!.lost === reason).length }))
    .filter((l) => l.count > 0);
  return {
    total: { percent, verified: committedAll.filter((c) => proven(views[c.id]!.state)).length, count: committedAll.length, unassessed },
    items: out,
    criteria: Object.fromEntries(Object.entries(views).map(([id, { lost: _lost, ...view }]) => [id, view])),
    lost,
  };
}

export interface ProjectCompletion {
  doneCount: number;
  totalCount: number;
  progressPercent: number | null;
}

/**
 * Unified project completion estimate shared by the Roadmap, Project Overview, and sidebar navigation.
 * Roadmap proof is authoritative. An empty/uncommitted Roadmap has no measured outcome yet;
 * completed preparation tasks cannot establish project completion.
 */
export function projectCompletion(
  roadmap: { items(projectId: string): RoadmapItem[]; criteria(projectId: string): RoadmapCriterion[]; links(projectId: string): RoadmapLink[] } | undefined,
  roadmapEvidence: Pick<RoadmapEvidence, 'verifications' | 'currentChecks'> | undefined,
  projectId: string,
  workCounts: { doneCount: number; totalCount: number },
): ProjectCompletion {
  if (roadmap) {
    const { total } = computeProgress({
      items: roadmap.items(projectId),
      criteria: roadmap.criteria(projectId),
      links: roadmap.links(projectId),
      verifications: roadmapEvidence?.verifications(projectId) ?? [],
      checks: roadmapEvidence?.currentChecks(projectId, undefined, 'all') ?? [],
    });
    if (total.count > 0) {
      return { doneCount: total.verified, totalCount: total.count, progressPercent: total.percent };
    }
    if (total.unassessed.length > 0) {
      return { doneCount: 0, totalCount: total.unassessed.length, progressPercent: 0 };
    }
    return { ...workCounts, progressPercent: null };
  }
  const { doneCount, totalCount } = workCounts;
  if (totalCount <= 0) return { doneCount: 0, totalCount: 0, progressPercent: null };
  const raw = Math.max(0, Math.floor((100 * doneCount) / totalCount + 1e-9));
  return { doneCount, totalCount, progressPercent: doneCount < totalCount ? Math.min(99, raw) : 100 };
}

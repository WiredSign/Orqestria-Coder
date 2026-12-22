/**
 * A project run's "done" (docs/superpowers/specs/2026-11-05-autonomous-project-run-design.hu.md §7): every
 * criterion of the run's frozen Roadmap items, in its current version, verified on the default branch. The
 * criteria only the person can prove (a real account, real data, publishing) are counted apart: without them
 * the run can be done pending the owner's check. An item without criteria is never done.
 */
import type { RoadmapCriterion, RoadmapProgress } from './types.ts';

export interface RunScopeProgress {
  /** The scope's criteria the run itself can prove, and how many of them are. */
  total: number;
  verified: number;
  /** The criteria the person must prove. */
  ownerOnly: { total: number; confirmed: number };
  /** Scope items with no criterion at all: nothing can prove them. */
  withoutCriteria: string[];
  /** Scope items whose every criterion is proven. */
  provenItemIds: string[];
  state: 'open' | 'done_pending_owner' | 'done';
}

const PROVEN = new Set(['verified', 'confirmed']);

export function runScopeProgress(progress: RoadmapProgress, criteria: RoadmapCriterion[], scope: { itemIds: string[]; ownerOnlyCriterionIds: string[] }): RunScopeProgress {
  const items = new Set(scope.itemIds);
  const ownerOnly = new Set(scope.ownerOnlyCriterionIds);
  const inScope = criteria.filter((criterion) => items.has(criterion.itemId));
  const proven = (criterion: RoadmapCriterion) => PROVEN.has(progress.criteria[criterion.id]?.state ?? 'open');
  const own = inScope.filter((criterion) => !ownerOnly.has(criterion.id));
  const owners = inScope.filter((criterion) => ownerOnly.has(criterion.id));
  const withCriteria = new Set(inScope.map((criterion) => criterion.itemId));
  const result = {
    total: own.length,
    verified: own.filter(proven).length,
    ownerOnly: { total: owners.length, confirmed: owners.filter(proven).length },
    withoutCriteria: scope.itemIds.filter((id) => !withCriteria.has(id)),
    provenItemIds: scope.itemIds.filter((id) => withCriteria.has(id) && inScope.filter((criterion) => criterion.itemId === id).every(proven)),
  };
  const ownDone = scope.itemIds.length > 0 && result.withoutCriteria.length === 0 && result.verified === result.total;
  const state = !ownDone ? 'open' : result.ownerOnly.confirmed === result.ownerOnly.total ? 'done' : 'done_pending_owner';
  return { ...result, state };
}

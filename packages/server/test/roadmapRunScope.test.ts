import { describe, expect, it } from 'vitest';
import { runScopeProgress } from '../src/roadmap/runScope.ts';
import type { CriterionState, RoadmapCriterion, RoadmapProgress } from '../src/roadmap/types.ts';

const criterion = (id: string, itemId: string) => ({ id, itemId }) as RoadmapCriterion;
function progressOf(states: Record<string, CriterionState>): RoadmapProgress {
  return {
    total: { percent: null, verified: 0, count: 0, unassessed: [] },
    items: {},
    criteria: Object.fromEntries(Object.entries(states).map(([id, state]) => [id, { state, by: null, at: null, evidence: null }])),
    lost: [],
  } as RoadmapProgress;
}
const criteria = [criterion('a1', 'A'), criterion('a2', 'A'), criterion('b1', 'B'), criterion('b2', 'B'), criterion('x1', 'X')];
const scope = (ownerOnly: string[] = []) => ({ itemIds: ['A', 'B'], ownerOnlyCriterionIds: ownerOnly });

describe('a project run measured against its scope', () => {
  it('counts verified and confirmed criteria of scope items only', () => {
    const result = runScopeProgress(progressOf({ a1: 'verified', a2: 'confirmed', b1: 'open', b2: 'failed', x1: 'verified' }), criteria, scope());
    expect(result).toMatchObject({ total: 4, verified: 2, state: 'open', withoutCriteria: [] });
  });

  it('is done when every scope criterion is verified', () => {
    expect(runScopeProgress(progressOf({ a1: 'verified', a2: 'verified', b1: 'confirmed', b2: 'verified', x1: 'open' }), criteria, scope()).state).toBe('done');
  });

  it("excludes owner-only criteria from the night's done", () => {
    const night = runScopeProgress(progressOf({ a1: 'verified', a2: 'verified', b1: 'verified', b2: 'open' }), criteria, scope(['b2']));
    expect(night).toMatchObject({ state: 'done_pending_owner', ownerOnly: { total: 1, confirmed: 0 } });
    const morning = runScopeProgress(progressOf({ a1: 'verified', a2: 'verified', b1: 'verified', b2: 'confirmed' }), criteria, scope(['b2']));
    expect(morning).toMatchObject({ state: 'done', ownerOnly: { total: 1, confirmed: 1 } });
  });

  it('lists scope items without criteria and never calls them done', () => {
    const result = runScopeProgress(progressOf({ a1: 'verified', a2: 'verified' }), criteria.filter((c) => c.itemId !== 'B'), scope());
    expect(result.withoutCriteria).toEqual(['B']);
    expect(result.state).toBe('open');
  });

  it('is never done with an empty scope', () => {
    expect(runScopeProgress(progressOf({}), criteria, { itemIds: [], ownerOnlyCriterionIds: [] }).state).toBe('open');
  });

  it('ignores a removed criterion', () => {
    const result = runScopeProgress(progressOf({ a1: 'verified', a2: 'verified', b1: 'verified', gone: 'open' }), criteria.filter((c) => c.id !== 'b2'), scope(['gone']));
    expect(result).toMatchObject({ total: 3, verified: 3, ownerOnly: { total: 0, confirmed: 0 }, state: 'done' });
  });
});

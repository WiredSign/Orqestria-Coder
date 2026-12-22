/**
 * When Dynamic can take a work item. Dynamic needs observable acceptance outcomes and sits either
 * alone or directly under a top-level epic; anything else runs a classic phase workflow.
 */
import type { WorkItem } from '../workItems.ts';

export type DynamicDefaultSkip = 'no_acceptance' | 'parent_shape';

/** A parent Dynamic accepts: none, or an epic that is itself top level. */
export function dynamicParentFits(parent: Pick<WorkItem, 'type' | 'parentId'> | null): boolean {
  return !parent || (parent.type === 'epic' && !parent.parentId);
}

/** Why an item that would get Dynamic as its type default cannot take it; null when it can. */
export function dynamicDefaultSkip(acceptance: readonly string[], parent: Pick<WorkItem, 'type' | 'parentId'> | null): DynamicDefaultSkip | null {
  if (!acceptance.some((criterion) => criterion.trim())) return 'no_acceptance';
  return dynamicParentFits(parent) ? null : 'parent_shape';
}

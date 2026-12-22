/**
 * Environments follow their owners (spec 6.3, 10): a task that is merged, whose worktree is
 * removed, or that is archived or deleted lets its environment go, and what nobody uses any more
 * is collected. A project's main environment stays while the project exists (an archived one can
 * come back). Collecting removes links Orqestria made, never a program or any data.
 */
import type { StoredEvent } from '../events.ts';
import type { EnvironmentManager } from './manager.ts';

/** The events after which a task's environment has no use. */
const TASK_GONE = new Set(['integration.completed', 'worktree.removed', 'work_item.archived', 'work_item.deleted']);

function taskIds(event: StoredEvent): string[] {
  const { workItemIds, workItemId } = event.payload;
  if (Array.isArray(workItemIds)) return workItemIds.filter((id): id is string => typeof id === 'string');
  return typeof workItemId === 'string' ? [workItemId] : [];
}

/** Subscribes to task lifecycle events and collects once now; returns the unsubscribe. */
export function followOwners(events: { subscribe(listener: (event: StoredEvent) => void): () => void }, manager: Pick<EnvironmentManager, 'release' | 'collect'>, log: (error: unknown) => void = (error) => console.error('environment: could not collect', error)): () => void {
  void manager.collect().catch(log);
  return events.subscribe((event) => {
    if (!TASK_GONE.has(event.type)) return;
    for (const id of taskIds(event)) {
      // An id that cannot name an owner (not ours) has nothing to let go.
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) continue;
      void manager.release(`task:${id}`).catch(log);
    }
  });
}

import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import type { PublishAuthorityContext } from '../publish/agentAuthority.ts';
import type { WorkItem, WorkItemStore } from '../workItems.ts';
export type WorkItemReader = Pick<WorkItemStore, 'get' | 'list' | 'children' | 'dependencies'>;
const missing = () => new DomainError('not_found', m.srv_work_work_item_not_found());
function scopedItem(store: WorkItemReader, projectId: string, id: string): WorkItem {
  let item: WorkItem; try { item = store.get(id); } catch { throw missing(); }
  // get() intentionally retains removed records for owner history; agent reads use the live project list.
  if (item.projectId !== projectId || item.archivedAt || !store.list(projectId).some(live => live.id === id)) throw missing();
  return item;
}
/** Recompute direct relationships from host data on every read; there is no caller-selected relation mode. */
export function visibleWorkItemIds(store: WorkItemReader, context: PublishAuthorityContext): Set<string> {
  if (context.owner.type === 'chat_reply') return new Set(store.list(context.projectId).map(item => item.id));
  if (context.owner.type !== 'work_item') return new Set();
  const own = scopedItem(store, context.projectId, context.owner.workItemId);
  const related = [...store.children(own.id), ...store.dependencies(own.id)];
  if (own.parentId) { try { related.push(scopedItem(store, context.projectId, own.parentId)); } catch { /* hidden parent */ } }
  return new Set([own.id, ...related.filter(item => item.projectId === context.projectId && !item.archivedAt).map(item => item.id)]);
}
export function assertReadableWorkItem(store: WorkItemReader, context: PublishAuthorityContext, id: string): WorkItem {
  const item = scopedItem(store, context.projectId, id);
  if (!visibleWorkItemIds(store, context).has(id)) throw missing();
  return item;
}

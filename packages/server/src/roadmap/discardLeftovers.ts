/**
 * The lead's decision to set unfinished work aside (roadmap/unfinished.ts), carried out: what the
 * named tasks left uncommitted is put away (GitViewService.discard keeps a copy under a git ref).
 * Only work whose task was stopped or finished, never work that is still open or paused.
 */
import type { GitViewService } from '../gitView.ts';

export async function discardSetAsideLeftovers(git: Pick<GitViewService, 'changes' | 'discard'>, projectId: string, workItemIds: string[] | undefined, actor: string): Promise<string[]> {
  if (!workItemIds?.length) return [];
  const put: string[] = [];
  for (const changes of await git.changes(projectId)) {
    if (!changes.workItemId || !workItemIds.includes(changes.workItemId) || !changes.taskEnded || !changes.forgotten) continue;
    // A folder that changed meanwhile, or a git that fails, keeps its work: the next plan sees it again.
    const done = await git.discard(projectId, { scope: changes.scope, seen: changes.files }, actor).then(() => true, () => false);
    if (done) put.push(changes.workItemId);
  }
  return put;
}

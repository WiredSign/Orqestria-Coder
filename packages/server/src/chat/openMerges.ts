/**
 * Finished parts of an autonomous task that are not in the default branch yet, while the task itself still works or
 * waits for the person. A part lands when it finishes (completion.ts mergeFinished); what stopped that one merge used to
 * hold the part until the whole task ended, which a waiting task never does.
 */
import { boardOptions } from '../boardSettings.ts';
import type { ChatService } from '../chat.ts';
import type { ChatTask } from '../chatTasks.ts';
import { RUNTIME_ACTOR } from '../chatTasks.ts';
import { git } from '../git.ts';
import type { Integration } from '../integration.ts';
import { projectPause } from '../projects.ts';
import type { WorkItem } from '../workItems.ts';
import { dependenciesIn, leafIds, mergeFinished } from './completion.ts';
import { note } from './unblock.ts';

/** Conflicts of one part that are resolved while its task goes on; past this the task's own end decides. */
const MAX_CONFLICTS = 3;
const sweeping = new WeakSet<ChatService>();

/** On each heartbeat, without model calls unless a conflict needs its resolution run. */
export async function landFinishedParts(o: ChatService): Promise<void> {
  if (sweeping.has(o)) return;
  sweeping.add(o);
  try {
    const rows = o.d.db.prepare(`SELECT t.id FROM chat_tasks t JOIN projects p ON p.id = t.project_id
      WHERE p.status = 'active' AND t.autonomy = 'autonomous' AND t.status IN ('running', 'unblocking', 'awaiting_unblock') ORDER BY t.updated_at`)
      .all() as Array<{ id: string }>;
    for (const { id } of rows) {
      try {
        for (const leaf of leafIds(o, o.tasks.get(id))) {
          if (!mayLand(o, id)) break;
          await landPart(o, o.tasks.get(id), o.d.workItems.get(leaf));
        }
      } catch (error) {
        // One project that cannot be read (its disk is not attached) never holds back the others.
        console.error('chat: finished parts not checked', id, error instanceof Error ? error.message : String(error)); // i18n-ignore: runtime log
      }
    }
  } finally { sweeping.delete(o); }
}

function mayLand(o: ChatService, taskId: string): boolean {
  if (o.stopped || !o.d.db.isOpen || o.d.enabled?.() === false) return false;
  const task = o.tasks.get(taskId);
  const project = o.d.projects.get(task.projectId);
  if (!['running', 'unblocking', 'awaiting_unblock'].includes(task.status) || task.autonomy !== 'autonomous' || task.settings.projectLead?.manual
    || !o.mayDecide(task) || projectPause(project) || boardOptions(o.d.db, project.id).reviewColumn
    || o.mergingTasks.has(taskId) || o.completingTasks.has(taskId)) return false;
  // With every part done a running task is at its own merge, which handles the same ends.
  return task.status !== 'running' || leafIds(o, task).some((id) => o.d.workItems.get(id).state !== 'done');
}

async function landPart(o: ChatService, task: ChatTask, item: WorkItem): Promise<void> {
  const worktree = o.d.worktrees.forWorkItem(item.id);
  if (item.state !== 'done' || worktree?.status !== 'active') return;
  const receipts = o.d.integration.list(item.id);
  if (receipts.some((receipt) => receipt.state === 'completed' || receipt.state === 'nothing_to_integrate')) return;
  const { repoPath, defaultBranch } = o.d.projects.get(task.projectId);
  const sha = async (branch: string) => (await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], { allowFailure: true })).stdout.trim();
  const [head, tip] = [await sha(defaultBranch), await sha(worktree.branch)];
  if (!head || !tip || !(await dependenciesIn(o, item))) return;
  const last = receipts.at(-1);
  const tried = last?.baseSha === head && last.branchSha === tip;
  if (tried && last.state === 'conflict') {
    if (receipts.filter((receipt) => receipt.state === 'conflict').length <= MAX_CONFLICTS && !(await carriedBySibling(o, task, item, tip))) await resolve(o, task, item, last, defaultBranch);
    return;
  }
  // The same merge on the same commits meets the same end, except where only the project folder stood in its way.
  if (tried && !(last.state === 'checkout_dirty' && !(await git(repoPath, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim())) return;
  const key = `${item.id}:${tip}:${head}:${last?.id ?? ''}`;
  if (o.d.events.matching(task.projectId, 'chat.part_merge_retried', 'key', key).length) return;
  await mergeFinished(o, task.id, item.id, () => {
    o.d.events.append({ projectId: task.projectId, type: 'chat.part_merge_retried', payload: { taskId: task.id, workItemId: item.id, key }, actor: RUNTIME_ACTOR });
  });
}

/** Another finished or working part whose branch holds this one brings it in: resolving both would do the work twice. */
async function carriedBySibling(o: ChatService, task: ChatTask, item: WorkItem, tip: string): Promise<boolean> {
  const { repoPath } = o.d.projects.get(task.projectId);
  for (const id of leafIds(o, task)) {
    const branch = id === item.id || !['running', 'validating', 'done'].includes(o.d.workItems.get(id).state) ? null : o.d.worktrees.forWorkItem(id)?.branch;
    if (branch && (await git(repoPath, ['merge-base', '--is-ancestor', tip, `refs/heads/${branch}`], { allowFailure: true })).exitCode === 0) return true;
  }
  return false;
}

/** The part's own reviewed resolution run, once per conflict; it lands when that run completes. */
async function resolve(o: ChatService, task: ChatTask, item: WorkItem, conflict: Integration, branch: string): Promise<void> {
  if (o.d.events.matching(task.projectId, 'run.started', 'resolvesIntegrationId', conflict.id).length) return;
  try {
    await o.d.orchestrator.resolveMerge(item.id, conflict.id, RUNTIME_ACTOR);
    note(o, task, { kind: 'merge_conflict', title: item.title, branch, files: Array.isArray(conflict.details.files) ? conflict.details.files.length : 0 }, RUNTIME_ACTOR);
  } catch (error) {
    // Nothing started (no free engine, a pause): the next heartbeat asks again.
    console.error('chat: conflict resolution not started', item.id, error instanceof Error ? error.message : String(error)); // i18n-ignore: runtime log
  }
}

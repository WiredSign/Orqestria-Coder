/**
 * Unfinished work of the team, for planning: what Orqestria's earlier work left unmerged or uncommitted, why it was
 * stopped, and where it lies. The planning step may read those folders; the lead decides what becomes of each.
 */
import { data } from '../workflow/prompts.ts';
import type { Leftovers, LeftoverWork } from './leftovers.ts';

export interface UnfinishedWork extends LeftoverWork { path: string | null; branch: string | null; uncommittedFiles: number }

/** One entry per work item, whether its work lies on a branch, in a folder, or both. */
export function unfinishedWork(leftovers: Leftovers | null | undefined): UnfinishedWork[] {
  const found = new Map<string, UnfinishedWork>();
  for (const b of leftovers?.branches ?? []) {
    if (b.workItem) found.set(b.workItem.id, { ...b.workItem, path: b.worktreePath, branch: b.branch, uncommittedFiles: 0 });
  }
  for (const u of leftovers?.uncommitted ?? []) {
    if (u.workItem) found.set(u.workItem.id, { ...u.workItem, path: u.path, branch: u.branch, uncommittedFiles: u.files });
  }
  return [...found.values()];
}

/** The folders a planning step may read besides the project's own. */
export const unfinishedDirs = (leftovers: Leftovers | null | undefined): string[] => unfinishedWork(leftovers).flatMap((w) => (w.path ? [w.path] : []));

/** For the lead (model input). */
export const UNFINISHED_WORK_RULE = 'Unfinished work: before you plan, check whether any of the UNFINISHED WORK covers the same ground as this task. For each that does, read its folder (git status, git diff, git log) and why it stopped, then decide yourself: go on with it, reuse named parts of it, or set it aside. Work stopped because its approach was wrong is not a base to build on. Work that is blocked is still open: depend on it with "dependsOnWorkItemIds" instead of doing it twice. Write the decision and its reason in the description. Whoever builds this task cannot open those folders, so write what is to be carried over into the description itself. Work you set aside whose task is cancelled or done: list its workItemId in "discardLeftoverWorkItemIds" (on the main task) and its uncommitted changes are put away, with a copy kept in git, so nobody takes them for current work later. Never delete anything yourself, and do not ask the person: this is your decision.';

/** The block for a planning prompt; empty when nothing was left. Only the lead gets the rule to decide. */
export function unfinishedWorkBlock(leftovers: Leftovers | null | undefined, decides: boolean): string {
  const work = unfinishedWork(leftovers);
  if (!work.length) return '';
  const lines = work.slice(0, 20).map((w) => JSON.stringify({ workItemId: w.id, title: w.title, state: w.state, why: w.why ?? 'no reason was recorded', folder: w.path, branch: w.branch, uncommittedFiles: w.uncommittedFiles }));
  return ['', decides ? UNFINISHED_WORK_RULE : 'Unfinished work of the team is listed below; its folders are readable for you. Use it as evidence where it touches your area. The lead decides what becomes of it.', data('UNFINISHED WORK', lines.join('\n'))].join('\n');
}

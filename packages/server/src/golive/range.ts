/**
 * What a publish carries (go-live design §5.1a). Publish ships one whole commit, the tip of the branch,
 * so a publish carries every merge since the commit that is live: the work items whose completed
 * integration into the branch has a merge commit the tip contains and the live commit does not. A merge
 * whose commit left the branch (the branch was reset) is carried by no publish. Git answers which
 * commit contains which; the integrations say which work item a merge commit is.
 */
import type { Db } from '../db.ts';
import { git, gitText } from '../git.ts';

export interface RangeDeps { db: Db; repoPath: string; branch: string }

/** Where a change touches the database's schema: the usual migration folders of the stacks Orqestria knows. */
export const MIGRATION_PATH = /(^|\/)(migrations?|database\/migrations|prisma\/migrations|db\/migrate)\//i;

export async function branchTip(repoPath: string, branch: string): Promise<string> {
  return gitText(repoPath, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]);
}

/**
 * The work items whose latest completed integration into `branch` has a merge commit `tip` contains and
 * `liveSha` does not (every one the tip contains, when nothing is live or the live commit is not in the
 * repository), oldest merge first.
 */
export async function unpublished(d: RangeDeps, projectId: string, liveSha: string | null, tip: string): Promise<Array<{ workItemId: string; mergeSha: string }>> {
  const rows = d.db.prepare(`
    SELECT work_item_id, merge_sha FROM integrations
    WHERE project_id = ? AND target_branch = ? AND state = 'completed' AND merge_sha IS NOT NULL
    ORDER BY created_at, rowid
  `).all(projectId, d.branch) as Array<{ work_item_id: string; merge_sha: string }>;
  // An item merged twice counts by its latest merge, in that merge's place.
  const latest = new Map<string, string>();
  for (const row of rows) {
    latest.delete(row.work_item_id);
    latest.set(row.work_item_id, row.merge_sha);
  }
  const live = liveSha !== null && (await isCommit(d.repoPath, liveSha)) ? liveSha : null;
  const out: Array<{ workItemId: string; mergeSha: string }> = [];
  for (const [workItemId, mergeSha] of latest) {
    if (!(await isAncestor(d.repoPath, mergeSha, tip))) continue;
    if (live !== null && (await isAncestor(d.repoPath, mergeSha, live))) continue;
    out.push({ workItemId, mergeSha });
  }
  return out;
}

/** The files changed from `from` to `to` (every file of `to` without `from`), and whether one is a migration. */
export async function changeOf(repoPath: string, from: string | null, to: string): Promise<{ files: number; migrations: boolean }> {
  const listed = from === null
    ? await gitText(repoPath, ['ls-tree', '-r', '--name-only', to])
    : await gitText(repoPath, ['diff', '--name-only', from, to]);
  const files = listed.split('\n').filter(Boolean);
  return { files: files.length, migrations: files.some((path) => MIGRATION_PATH.test(path)) };
}

/** The commit of the work item's latest completed integration into `branch`, or null. */
export function mergeShaOf(db: Db, workItemId: string, branch: string): string | null {
  const row = db.prepare(`
    SELECT merge_sha FROM integrations WHERE work_item_id = ? AND target_branch = ? AND state = 'completed' AND merge_sha IS NOT NULL
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  `).get(workItemId, branch) as { merge_sha: string } | undefined;
  return row?.merge_sha ?? null;
}

/** Whether `of` contains the commit `ancestor` (false when either is not in the repository). */
export async function contains(repoPath: string, ancestor: string, of: string): Promise<boolean> {
  return isAncestor(repoPath, ancestor, of);
}

async function isAncestor(repoPath: string, ancestor: string, of: string): Promise<boolean> {
  return (await git(repoPath, ['merge-base', '--is-ancestor', ancestor, of], { allowFailure: true })).exitCode === 0;
}

async function isCommit(repoPath: string, sha: string): Promise<boolean> {
  return (await git(repoPath, ['cat-file', '-e', `${sha}^{commit}`], { allowFailure: true })).exitCode === 0;
}

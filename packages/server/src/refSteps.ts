/**
 * Repository ref steps a work item asks for (tag a commit, delete a local branch). The orchestrator owns Git, so the lead
 * names them in a fenced block and the host applies them after the item's integration, only where nothing is lost: a
 * tag is only ever new (or already the same), and a branch goes only when its tip stays reachable from a tag or from
 * the default branch. The default branch, any branch a worktree has checked out, and remote branches are never touched.
 */
import type { Db } from './db.ts';
import type { EventStore } from './events.ts';
import { git, noHooksConfig, parseWorktreeList } from './git.ts';

export const REFS_FENCE = 'orqestria-refs';

export type RefStep = { op: 'tag'; name: string; target: string } | { op: 'delete_branch'; name: string };
export type RefOutcome = { step: RefStep; result: 'applied' | 'already' | 'skipped'; reason?: string };

/** The steps of the newest fenced block in an answer; anything malformed is dropped. */
export function parseRefSteps(answer: string): RefStep[] {
  const blocks = [...answer.matchAll(new RegExp('```' + REFS_FENCE + '[^\\n]*\\n([\\s\\S]*?)```', 'g'))];
  const body = blocks.at(-1)?.[1];
  if (!body) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed.slice(0, 50).flatMap((raw): RefStep[] => {
    if (!raw || typeof raw !== 'object') return [];
    const { op, name, target } = raw as Record<string, unknown>;
    if (typeof name !== 'string' || !name || name.length > 200) return [];
    if (op === 'tag' && typeof target === 'string' && target && target.length <= 200) return [{ op, name, target }];
    if (op === 'delete_branch') return [{ op, name }];
    return [];
  });
}

/** The ref steps of the item's latest run: from its newest lead answer that names any. */
export function latestRefSteps(db: Db, workItemId: string): RefStep[] {
  const rows = db.prepare(`SELECT e.answer FROM executions e WHERE e.role = 'lead' AND e.state = 'succeeded' AND e.answer LIKE ?
    AND e.run_id = (SELECT r.id FROM runs r WHERE r.work_item_id = ? ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1)
    ORDER BY e.started_at DESC, e.rowid DESC LIMIT 1`).all(`%${REFS_FENCE}%`, workItemId) as Array<{ answer: string }>;
  return rows.length ? parseRefSteps(rows[0]!.answer) : [];
}

async function commitOf(repo: string, rev: string): Promise<string | null> {
  if (rev.startsWith('-')) return null;
  const found = await git(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`], { allowFailure: true });
  return found.exitCode === 0 ? found.stdout.trim() : null;
}

async function validRef(repo: string, ref: string): Promise<boolean> {
  return (await git(repo, ['check-ref-format', ref], { allowFailure: true })).exitCode === 0;
}

/** Applies the steps in order (tags first, so a branch kept by its new tag may go) and reports each. */
export async function applyRefSteps(repo: string, defaultBranch: string, steps: RefStep[], home: string): Promise<RefOutcome[]> {
  const ordered = [...steps.filter((s) => s.op === 'tag'), ...steps.filter((s) => s.op === 'delete_branch')];
  const out: RefOutcome[] = [];
  for (const step of ordered) {
    if (step.op === 'tag') {
      const ref = `refs/tags/${step.name}`;
      if (!await validRef(repo, ref)) { out.push({ step, result: 'skipped', reason: 'invalid_name' }); continue; }
      const target = await commitOf(repo, step.target);
      if (!target) { out.push({ step, result: 'skipped', reason: 'target_missing' }); continue; }
      const existing = await commitOf(repo, ref);
      if (existing) { out.push(existing === target ? { step, result: 'already' } : { step, result: 'skipped', reason: 'tag_exists' }); continue; }
      // The empty old value makes the update fail if the tag appeared meanwhile: a tag is never moved.
      const made = await git(repo, [...noHooksConfig(home), 'update-ref', ref, target, ''], { allowFailure: true });
      out.push(made.exitCode === 0 ? { step, result: 'applied' } : { step, result: 'skipped', reason: 'tag_exists' });
      continue;
    }
    const ref = `refs/heads/${step.name}`;
    if (!await validRef(repo, ref)) { out.push({ step, result: 'skipped', reason: 'invalid_name' }); continue; }
    if (step.name === defaultBranch) { out.push({ step, result: 'skipped', reason: 'default_branch' }); continue; }
    const tip = await commitOf(repo, ref);
    if (!tip) { out.push({ step, result: 'already' }); continue; }
    const listing = await git(repo, ['worktree', 'list', '--porcelain'], { allowFailure: true });
    if (listing.exitCode !== 0 || listing.truncated || parseWorktreeList(listing.stdout).some((wt) => wt.branch === ref || wt.branch === step.name)) {
      out.push({ step, result: 'skipped', reason: 'checked_out' }); continue;
    }
    // Kept elsewhere: a tag, or the default branch, contains the tip. Then deleting the branch loses no commit.
    const holders = await git(repo, ['for-each-ref', '--format=%(refname)', '--contains', tip, 'refs/tags', `refs/heads/${defaultBranch}`], { allowFailure: true });
    if (holders.exitCode !== 0 || !holders.stdout.trim()) { out.push({ step, result: 'skipped', reason: 'would_lose_commits' }); continue; }
    // The expected old value: a branch that moved meanwhile stays.
    const gone = await git(repo, [...noHooksConfig(home), 'update-ref', '-d', ref, tip], { allowFailure: true });
    out.push(gone.exitCode === 0 ? { step, result: 'applied' } : { step, result: 'skipped', reason: 'branch_moved' });
  }
  return out;
}

/** After the item's integration: the ref steps its lead named, applied and recorded. */
export async function applyItemRefSteps(d: { db: Db; events: EventStore; home: string }, projectId: string, workItemId: string, repo: string, defaultBranch: string, actor: string): Promise<RefOutcome[]> {
  const steps = latestRefSteps(d.db, workItemId);
  if (!steps.length) return [];
  const outcomes = await applyRefSteps(repo, defaultBranch, steps, d.home);
  d.events.append({ projectId, type: 'integration.refs_applied', payload: { workItemId, outcomes }, actor });
  return outcomes;
}

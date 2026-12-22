/**
 * One Git worktree and branch per work item (MASTER-PRD "Git and safety").
 *
 * - Worktrees live under RuntimeConfig.worktreeRoot/<projectId>/<workItemId>: never in a temp dir
 *   (agent sandboxes treat those as writable) and never inside the project repository.
 * - Adding and removing worktrees is serialized per project (integration lock).
 * - The orchestrator makes checkpoint commits itself: Codex's workspace-write sandbox cannot write
 *   a worktree's gitdir. Repository hooks are disabled for these commits, and for adding a
 *   worktree (post-checkout), so repository code never runs from Orqestria's own git commands.
 * - Manual removal keeps branches. Automatic finalization removes only the exact owned branch
 *   recorded as integrated into the default branch; its commits remain reachable there.
 * - Every server git call in a worktree takes its gitdir from the project's repository, not from the
 *   worktree's `.git` pointer, which an agent run can rewrite (git.ts `pinWorktree`); a run that
 *   changed the pointer gets it put back (`restorePointer`).
 */
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { m, type LocalizedString } from '@orqestria/i18n';
import { samePath } from '@orqestria/providers';
import { PRESERVED_FOLDER, type RuntimeConfig } from './config.ts';
import { now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import { git, gitText, noHooksConfig, parseStatus, parseWorktreeList, pinWorktree, restoreGitPointer, safeCommitConfig } from './git.ts';
import { containsDatabase } from './launch/workspace.ts';
import { stopLeftoverProcesses } from './leftoverProcesses.ts';
import type { KeyedMutex } from './locks.ts';
import { assertAllowedLocation, isInside } from './paths.ts';
import type { ProjectRegistry } from './projects.ts';
import type { WorkItemStore } from './workItems.ts';
import { orderDiffByRisk, sensitivePatterns } from './workflow/riskSignals.ts';
import { probeLiveSiblingMergeTree, type SiblingMergeConflict } from './workflow/commutativity.ts';
import type { DesignWorkingCopy } from './moodboard/types.ts';

/** A path inside installed packages, which a reinstall brings back. */
/** The largest list of ignored files a cleanup reads, about two million package files. */
const IGNORED_LIST_BYTES = 256 * 1024 * 1024;
const inPackages = (path: string) => /(^|\/)(node_modules|vendor)(\/|$)/.test(path);

/**
 * A merge commit that holds nothing `tip` lacks: two parents, both on `tip`, and a tree that is their
 * automatic merge, so no hand-made change lives in the merge itself. Reads only.
 */
async function supersededMerge(repoPath: string, sha: string, tip: string, dataDir: string): Promise<boolean> {
  const [, ...parents] = (await gitText(repoPath, ['rev-list', '--parents', '-n', '1', sha])).split(' ');
  if (parents.length !== 2) return false;
  for (const parent of parents) {
    if ((await git(repoPath, ['merge-base', '--is-ancestor', parent, tip], { allowFailure: true })).exitCode !== 0) return false;
  }
  const merged = await git(repoPath, [...noHooksConfig(dataDir), 'merge-tree', '--write-tree', parents[0]!, parents[1]!], { allowFailure: true });
  return merged.exitCode === 0 && merged.stdout.split('\n')[0]?.trim() === await gitText(repoPath, ['rev-parse', `${sha}^{tree}`]);
}

/**
 * Merges one dependency branch (no fast-forward). On a conflict the merge stays in progress.
 * `--no-log` keeps the trailers the message's last lines, where the Git page reads them.
 */
async function mergeDependency(path: string, ref: string, workItemId: string, dataDir: string): Promise<{ files: string[] | null }> {
  // A branch wins over a tag of the same name, which bare `git merge main` would take.
  const branch = (await git(path, ['show-ref', '--verify', '--quiet', `refs/heads/${ref}`], { allowFailure: true })).exitCode === 0;
  // The runtime's own identity, no repository hooks, no signing prompts.
  const merge = await git(path, [...COMMIT_IDENTITY, ...safeCommitConfig(dataDir), 'merge', '--no-ff', '--no-log', '--no-edit', '-m', `Bring in dependency ${ref}\n\nOrqestria-Work-Item: ${workItemId}\nOrqestria-Actor: orchestrator`, branch ? `refs/heads/${ref}` : ref], { allowFailure: true });
  if (merge.exitCode === 0) return { files: null };
  const files = parseStatus((await git(path, ['status', '--porcelain=v1', '-z'], { allowFailure: true })).stdout)
    .filter((c) => c.status.includes('U') || c.status === 'AA' || c.status === 'DD')
    .map((c) => c.path);
  return { files };
}

export interface Worktree {
  id: string;
  projectId: string;
  workItemId: string;
  path: string;
  branch: string;
  baseRef: string;
  baseSha: string;
  status: 'active' | 'removed' | 'missing';
  /** Dependency branches merged into this worktree; a conflicted one waits for an agent to resolve it. */
  mergeState: MergeState;
  createdAt: string;
  updatedAt: string;
}

export interface MergeState {
  /** A merge left in progress (MERGE_HEAD) because it conflicted, with the conflicted files. */
  inProgress: { ref: string; files: string[] } | null;
  /** Branches still to merge after the one in progress is resolved. */
  pending: string[];
  merged: string[];
}

export interface ConflictMarker {
  file: string;
  line: number;
  text: string;
}

export interface WorktreeStatus {
  worktree: Worktree;
  exists: boolean;
  head: string | null;
  changes: Array<{ status: string; path: string }>;
  /** Commits on the task branch since the base commit. */
  ahead: number;
  /** Commits on the project's default branch that the task branch does not have. */
  behindDefault: number;
  /** Task-branch commits that are not yet in the default branch. */
  unmerged: number;
}

interface WorktreeRow {
  id: string;
  project_id: string;
  work_item_id: string;
  path: string;
  branch: string;
  base_ref: string;
  base_sha: string;
  status: Worktree['status'];
  merge_state: string;
  created_at: string;
  updated_at: string;
}

interface DesignCopyRow { id: string; directory: string; cwd: string }

function designPathspec(copies: DesignCopyRow[], leftovers: Iterable<string> = []): string[] {
  return ['--', '.', ...copies.map(copy => `:(top,literal,exclude).orqestria/design-edit/${copy.id}`),
    ...[...leftovers].map(path => `:(top,literal,exclude)${path}`)];
}

export const COMMIT_IDENTITY = ['-c', 'user.name=Orqestria', '-c', 'user.email=orqestria@localhost'];
/** No repository hooks, no signing prompts for orchestrator commits and for a person's commit from the Git page. */
export const SAFE_COMMIT_CONFIG = ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false'];

export class WorktreeManager {
  private readonly db: Db;
  private readonly events: EventStore;
  private readonly config: RuntimeConfig;
  private readonly projects: ProjectRegistry;
  private readonly workItems: WorkItemStore;
  private readonly locks: KeyedMutex;
  /** Defaults to the running platform; injectable so the Windows path rules are tested anywhere. */
  private readonly platform: NodeJS.Platform;

  constructor(deps: { db: Db; events: EventStore; config: RuntimeConfig; projects: ProjectRegistry; workItems: WorkItemStore; locks: KeyedMutex; platform?: NodeJS.Platform }) {
    this.db = deps.db;
    this.events = deps.events;
    this.config = deps.config;
    this.projects = deps.projects;
    this.workItems = deps.workItems;
    this.locks = deps.locks;
    this.platform = deps.platform ?? process.platform;
    assertAllowedLocation(this.config.worktreeRoot, this.config.forbiddenRoots, m.srv_core_location_worktree_root());
    const rows = this.db.prepare('SELECT w.path, p.repo_path FROM worktrees w JOIN projects p ON p.id = w.project_id').all() as Array<{ path: string; repo_path: string }>;
    for (const row of rows) pinWorktree(row.path, row.repo_path);
  }

  /**
   * Creates the work item's worktree and branch from `baseRef` (default branch by default).
   * `mergeRefs` are merged into it right away (no fast-forward, hooks off), so work that depends
   * on several unfinished branches sees all of them; the base then becomes the merge result, so
   * the task's own diff and commits exclude the dependencies' changes.
   */
  async create(workItemId: string, options: { actor: string; baseRef?: string; mergeRefs?: string[]; keepConflicts?: boolean }): Promise<Worktree> {
    const item = this.workItems.get(workItemId);
    const project = this.projects.get(item.projectId);
    if (project.status !== 'active') throw new DomainError('conflict', m.srv_core_project_archived());

    return this.locks.run(project.id, async () => {
      const existing = this.rowForWorkItem(workItemId);
      if (existing) {
        if (existing.status === 'active' && (await isDirectory(existing.path))) return toWorktree(existing);
        const restored = await this.restore(existing, project.repoPath, options.actor);
        if (restored) return restored;
        throw new DomainError('conflict', m.srv_core_worktree_already_existed({ status: existing.status }), { worktreeId: existing.id });
      }

      const path = join(this.config.worktreeRoot, project.id, item.id);
      assertAllowedLocation(path, this.config.forbiddenRoots, m.srv_core_location_task_worktree());
      if (isInside(path, project.repoPath)) throw new DomainError('forbidden_path', m.srv_core_worktree_inside_repo(), { path });
      const baseRef = options.baseRef ?? project.defaultBranch;
      // A branch first: a tag of the same name (a release tagged `main`) would otherwise win and start the task from its old commit.
      const asBranch = await git(project.repoPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${baseRef}^{commit}`], { allowFailure: true });
      const base = asBranch.exitCode === 0 ? asBranch : await git(project.repoPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${baseRef}^{commit}`], { allowFailure: true });
      if (base.exitCode !== 0) throw new DomainError('validation_error', m.srv_core_base_ref_not_commit({ baseRef }), { baseRef });
      const baseSha = base.stdout.trim();
      const branch = `cai/${item.id.slice(0, 8)}-${slug(item.title)}`;
      await this.reclaimLeftover(project.repoPath, project.id, path, branch, baseSha);

      await mkdir(join(this.config.worktreeRoot, project.id), { recursive: true });
      const pathWasThere = (await lstatOrMissing(path)) !== null;
      // The tip this call last gave the branch; compensation deletes the branch only while it is still that.
      let startSha = baseSha;
      try {
        // Hooks off: `worktree add` runs post-checkout, and repository code must not run from Orqestria's own git.
        await git(project.repoPath, [...noHooksConfig(this.config.home), 'worktree', 'add', '--quiet', '-b', branch, path, baseSha]);
        pinWorktree(path, project.repoPath);

        const mergeState: MergeState = { inProgress: null, pending: [], merged: [] };
        const refs = options.mergeRefs ?? [];
        for (const [index, ref] of refs.entries()) {
          const outcome = await mergeDependency(path, ref, item.id, this.config.home);
          if (outcome.files) {
            const files = outcome.files;
            if (options.keepConflicts && files.length) {
              // Left in progress for the merge-resolution phase; later branches are merged after it.
              mergeState.inProgress = { ref, files };
              mergeState.pending = refs.slice(index + 1);
              break;
            }
            await git(path, [...noHooksConfig(this.config.home), 'merge', '--abort'], { allowFailure: true });
            throw new DomainError('conflict', files.length ? m.srv_core_dependencies_conflict_in({ files: files.join(', ') }) : m.srv_core_dependencies_conflict(), { refs: [baseRef, ...(options.mergeRefs ?? [])], files });
          }
          mergeState.merged.push(ref);
          startSha = await gitText(path, ['rev-parse', 'HEAD']);
        }

        const timestamp = now();
        const id = randomUUID();
        transaction(this.db, () => {
          this.db.prepare(`
            INSERT INTO worktrees (id, project_id, work_item_id, path, branch, base_ref, base_sha, status, merge_state, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
          `).run(id, project.id, item.id, path, branch, refs.length ? [baseRef, ...refs].join(' + ') : baseRef, startSha, JSON.stringify(mergeState), timestamp, timestamp);
          this.events.append({
            projectId: project.id,
            type: 'worktree.created',
            payload: { worktreeId: id, workItemId: item.id, path, branch, baseRef, baseSha: startSha, mergedRefs: mergeState.merged, mergeConflict: mergeState.inProgress, pendingMerges: mergeState.pending },
            actor: options.actor,
          });
        });
        return this.get(id);
      } catch (error) {
        // Compensate: the branch and folder were made a moment ago and hold no work of their own.
        await this.undoCreate(project.repoPath, path, pathWasThere, branch, startSha);
        throw error;
      }
    });
  }

  /**
   * Takes back what this create made before it failed: its own worktree (never a path that was there
   * before), then the branch, only while its tip is still `tip` and no checkout uses it.
   */
  private async undoCreate(repoPath: string, path: string, pathWasThere: boolean, branch: string, tip: string): Promise<void> {
    if (!pathWasThere) {
      await git(repoPath, ['worktree', 'remove', '--force', path], { allowFailure: true });
      if (await isDirectory(path)) await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
    await this.deleteUnusedBranch(repoPath, branch, tip);
  }

  /** Deletes `branch` only if it points at `tip` and no listed worktree has it checked out. */
  private async deleteUnusedBranch(repoPath: string, branch: string, tip: string): Promise<boolean> {
    const listing = await git(repoPath, ['worktree', 'list', '--porcelain'], { allowFailure: true });
    if (listing.exitCode !== 0 || listing.truncated || parseWorktreeList(listing.stdout).some(entry => entry.branch === branch)) return false;
    // Compare-and-delete: refused when the branch moved since it was read.
    return (await git(repoPath, ['update-ref', '-d', `refs/heads/${branch}`, tip], { allowFailure: true })).exitCode === 0;
  }

  /**
   * Clears what an earlier create of this task left when it failed or the runtime stopped before the
   * row was written: the branch, when no row owns it, its tip is still the base commit and no checkout
   * but this task's own missing or empty folder uses it. A branch holding commits, owned or checked
   * out elsewhere is someone's work: it stays and the create is refused as before.
   */
  private async reclaimLeftover(repoPath: string, projectId: string, path: string, branch: string, baseSha: string): Promise<void> {
    const folderEmpty = async () => (await readdir(path).catch(() => ['?'])).length === 0;
    const branchExists = (await git(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFailure: true })).exitCode === 0;
    const refused = () => new DomainError('conflict', m.srv_core_branch_exists({ branch }), { branch });
    if (!branchExists) {
      if (await isDirectory(path)) throw new DomainError('conflict', m.srv_core_worktree_folder_exists(), { path });
      return;
    }
    if (this.db.prepare('SELECT 1 FROM worktrees WHERE project_id = ? AND branch = ?').get(projectId, branch)) throw refused();
    if ((await gitText(repoPath, ['rev-parse', `refs/heads/${branch}`])) !== baseSha) throw refused();
    const listing = await git(repoPath, ['worktree', 'list', '--porcelain'], { allowFailure: true });
    if (listing.exitCode !== 0 || listing.truncated) throw refused();
    const users = parseWorktreeList(listing.stdout).filter(entry => entry.branch === branch);
    if (users.some(entry => !samePath(entry.path, path, this.platform))) throw refused();
    if (await isDirectory(path)) {
      if (!(await folderEmpty())) throw new DomainError('conflict', m.srv_core_worktree_folder_exists(), { path });
      await rmdir(path);
    }
    if (users.length) await git(repoPath, ['worktree', 'remove', '--force', path], { allowFailure: true });
    if (!(await this.deleteUnusedBranch(repoPath, branch, baseSha))) throw refused();
  }

  get(id: string): Worktree {
    const row = this.db.prepare('SELECT * FROM worktrees WHERE id = ?').get(id) as WorktreeRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_core_worktree_not_found(), { worktreeId: id });
    return toWorktree(row);
  }

  forWorkItem(workItemId: string): Worktree | null {
    const row = this.rowForWorkItem(workItemId);
    return row ? toWorktree(row) : null;
  }

  /**
   * The worktree, with its folder there: a recorded worktree whose folder vanished (a disk cleanup, a person) is rebuilt
   * from its branch, which holds the work. Throws when it cannot be (removed, branch gone, a merge was in progress).
   */
  async ensure(id: string, actor: string): Promise<Worktree> {
    const current = this.get(id);
    // The usual case asks nothing of the project lock: a step must not wait behind a merge to find its folder there.
    if (current.status === 'active' && (await isDirectory(current.path))) return current;
    const project = this.projects.get(current.projectId);
    return this.locks.run(project.id, async () => {
      const row = this.db.prepare('SELECT * FROM worktrees WHERE id = ?').get(id) as unknown as WorktreeRow;
      if (row.status === 'active' && (await isDirectory(row.path))) return toWorktree(row);
      const restored = await this.restore(row, project.repoPath, actor);
      if (!restored) throw new DomainError('conflict', m.srv_core_worktree_status({ status: row.status }), { worktreeId: id });
      return restored;
    });
  }

  /**
   * Checks the worktree's branch out again at its recorded path (the path CLI sessions are keyed by), under the
   * project lock. Null when it cannot: removed on purpose, something else at the path, a merge in progress that a
   * fresh checkout would lose, or the branch gone or checked out elsewhere.
   */
  private async restore(row: WorktreeRow, repoPath: string, actor: string): Promise<Worktree | null> {
    if (row.status === 'removed') return null;
    if (toWorktree(row).mergeState.inProgress) return null;
    if ((await lstatOrMissing(row.path)) !== null) return null;
    const branch = await git(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${row.branch}`], { allowFailure: true });
    if (branch.exitCode !== 0) return null;
    // The vanished folder's registration would make Git refuse the branch as checked out.
    await git(repoPath, ['worktree', 'prune'], { allowFailure: true });
    await mkdir(dirname(row.path), { recursive: true });
    const added = await git(repoPath, [...noHooksConfig(this.config.home), 'worktree', 'add', '--quiet', row.path, row.branch], { allowFailure: true });
    if (added.exitCode !== 0) return null;
    pinWorktree(row.path, repoPath);
    const head = await gitText(row.path, ['rev-parse', 'HEAD']);
    transaction(this.db, () => {
      this.db.prepare("UPDATE worktrees SET status = 'active', updated_at = ? WHERE id = ?").run(now(), row.id);
      this.events.append({
        projectId: row.project_id,
        type: 'worktree.restored',
        payload: { worktreeId: row.id, workItemId: row.work_item_id, path: row.path, branch: row.branch, head, was: row.status },
        actor,
      });
    });
    return this.get(row.id);
  }

  list(projectId: string): Worktree[] {
    return (this.db.prepare('SELECT * FROM worktrees WHERE project_id = ? ORDER BY created_at').all(projectId) as unknown as WorktreeRow[]).map(toWorktree);
  }

  async status(id: string): Promise<WorktreeStatus> {
    const worktree = this.get(id);
    const project = this.projects.get(worktree.projectId);
    const exists = worktree.status !== 'removed' && (await isDirectory(worktree.path));
    if (!exists) {
      return { worktree, exists: false, head: null, changes: [], ahead: 0, behindDefault: 0, unmerged: 0 };
    }
    const copies = await this.designCopies(worktree);
    const [statusText, head] = await Promise.all([
      git(worktree.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all', ...designPathspec(copies)]).then((r) => r.stdout),
      gitText(worktree.path, ['rev-parse', 'HEAD']),
    ]);
    // Counted in the task's own worktree: it shares the refs and objects, and does not depend on
    // the person's checkout, whose .git an unconfined agent may have changed (runGuard.ts).
    const counts = async (range: string) => Number((await gitText(worktree.path, ['rev-list', '--count', range])) || 0);
    const [ahead, behindDefault, unmerged] = await Promise.all([
      counts(`${worktree.baseSha}..${head}`),
      counts(`${head}..${project.defaultBranch}`),
      counts(`${project.defaultBranch}..${head}`),
    ]);
    return { worktree, exists: true, head, changes: parseStatus(statusText), ahead, behindDefault, unmerged };
  }

  /** Commits everything in the worktree as a milestone; returns null when there is nothing to commit. */
  /**
   * Merges the next dependency branches waiting for this worktree. Stops at the first conflict,
   * which stays in progress for an agent; returns it, or null when nothing conflicted.
   */
  async mergeNextPending(id: string, actor: string, reviewBaseSha?: string): Promise<{ ref: string; files: string[] } | null> {
    const worktree = this.requireActive(id);
    return this.locks.run(worktree.projectId, async () => {
      const state = this.get(id).mergeState;
      // A whole-task writer keeps its host-frozen review baseline across dependency merges.
      // The standalone resolution phase keeps its existing advancing-base behavior.
      if (reviewBaseSha && worktree.baseSha !== reviewBaseSha) {
        this.saveMergeState(worktree, state, reviewBaseSha, 'worktree.review_base_changed', { baseSha: reviewBaseSha }, actor);
      }
      if (state.inProgress) return state.inProgress;
      while (state.pending.length) {
        const ref = state.pending.shift()!;
        const outcome = await mergeDependency(worktree.path, ref, worktree.workItemId, this.config.home);
        if (outcome.files && !outcome.files.length) {
          await git(worktree.path, [...noHooksConfig(this.config.home), 'merge', '--abort'], { allowFailure: true });
          throw new DomainError('git_error', m.srv_core_merge_failed_no_conflict({ ref }), { ref });
        }
        if (outcome.files) {
          state.inProgress = { ref, files: outcome.files };
          this.saveMergeState(worktree, state, null, 'worktree.merge_conflict', { ref, files: outcome.files }, actor);
          return state.inProgress;
        }
        state.merged.push(ref);
        this.saveMergeState(worktree, state, reviewBaseSha ?? await gitText(worktree.path, ['rev-parse', 'HEAD']), 'worktree.dependency_merged', { ref }, actor);
      }
      return null;
    });
  }

  /**
   * Records that the merge in progress was resolved and committed as `sha`. The standalone
   * merge phase advances the base; a whole-task writer supplies its frozen review baseline.
   */
  finishMerge(id: string, sha: string, actor: string, reviewBaseSha = sha): MergeState {
    const worktree = this.requireActive(id);
    const state = worktree.mergeState;
    if (!state.inProgress) return state;
    const resolved = state.inProgress;
    state.merged.push(resolved.ref);
    state.inProgress = null;
    this.saveMergeState(worktree, state, reviewBaseSha, 'worktree.merge_resolved', { ref: resolved.ref, files: resolved.files, sha }, actor);
    return state;
  }

  /**
   * Registers a branch to merge into this worktree before its next run, as dependency branches
   * are at creation: the run's merge-resolution phase brings it in and an agent resolves what
   * conflicts (the Agent Hub brings the target branch in after an integration conflict).
   */
  queueMerge(id: string, ref: string, actor: string): MergeState {
    const worktree = this.requireActive(id);
    const state = worktree.mergeState;
    if (state.inProgress?.ref === ref || state.pending.includes(ref)) return state;
    state.pending.push(ref);
    this.saveMergeState(worktree, state, null, 'worktree.merge_queued', { ref }, actor);
    return state;
  }

  /** Files of the merge in progress that Git still lists as unmerged. */
  async unmergedFiles(id: string): Promise<string[]> {
    const worktree = this.requireActive(id);
    // Hooks off: `git diff` with no revision refreshes the index and writes it when a file's stat data is stale (post-index-change).
    const out = await git(worktree.path, [...noHooksConfig(this.config.home), 'diff', '--name-only', '--diff-filter=U', '-z'], { allowFailure: true });
    return out.stdout.split('\0').filter(Boolean);
  }

  /**
   * Tracked and new files of the worktree (ignored ones left out), sorted, at most `limit` of them,
   * with the total. agy's own agent has no tool that lists directories, so its prompt carries these.
   */
  async files(id: string, limit = 1000): Promise<{ paths: string[]; total: number }> {
    const worktree = this.requireActive(id);
    const copies = await this.designCopies(worktree);
    const out = await git(worktree.path, ['ls-files', '--cached', '--others', '--exclude-standard', '-z', ...designPathspec(copies)], { allowFailure: true });
    const all = [...new Set(out.stdout.split('\0').filter(Boolean))].sort();
    return { paths: all.slice(0, limit), total: all.length };
  }

  /**
   * Conflict markers in changed or unmerged files: lines starting with <<<<<<< or >>>>>>>, and
   * ======= lines in files that also have one of those. Such a file must never be committed.
   */
  async conflictMarkers(id: string): Promise<ConflictMarker[]> {
    const worktree = this.requireActive(id);
    const status = await this.status(id);
    const files = [...new Set([...status.changes.filter((c) => !c.status.includes('D')).map((c) => c.path), ...(await this.unmergedFiles(id))])].slice(0, 500);
    const found: ConflictMarker[] = [];
    for (const file of files) {
      let text: string;
      try {
        const info = await stat(join(worktree.path, file));
        if (!info.isFile() || info.size > 2 * 1024 * 1024) continue;
        text = await readFile(join(worktree.path, file), 'utf8');
      } catch {
        continue;
      }
      const lines = text.split('\n');
      const sides = lines.some((l) => /^(<{7}|>{7})( |$)/.test(l));
      if (!sides) continue;
      lines.forEach((l, i) => {
        // A file with Windows line endings leaves a \r at the end of every line.
        if (/^(<{7}|>{7})( |$)/.test(l) || /^={7}\r?$/.test(l)) found.push({ file, line: i + 1, text: l.replace(/\r$/, '').slice(0, 80) });
      });
      if (found.length >= 50) break;
    }
    return found;
  }

  /** What a merge-resolution commit changed relative to both parents (combined diff), plus a stat. */
  async resolutionDiff(id: string): Promise<{ stat: string; combined: string }> {
    const worktree = this.requireActive(id);
    const mergeCommit = (await git(worktree.path, ['rev-list', '--merges', '-n', '1', `${worktree.baseSha}..HEAD`], { allowFailure: true })).stdout.trim() || 'HEAD';
    const [statText, combined] = await Promise.all([
      git(worktree.path, [...noHooksConfig(this.config.home), 'diff', '--stat', `${mergeCommit}^1`, 'HEAD'], { allowFailure: true }).then((r) => r.stdout.trim()),
      git(worktree.path, ['show', '--cc', '--no-color', '--no-textconv', '--format=Merge %H%nParents %P%n', mergeCommit], { allowFailure: true }).then((r) => r.stdout),
    ]);
    return { stat: statText, combined: combined.slice(0, 512 * 1024) };
  }

  private saveMergeState(worktree: Worktree, state: MergeState, baseSha: string | null, eventType: string, payload: Record<string, unknown>, actor: string): void {
    transaction(this.db, () => {
      this.db.prepare('UPDATE worktrees SET merge_state = ?, base_sha = COALESCE(?, base_sha), updated_at = ? WHERE id = ?')
        .run(JSON.stringify(state), baseSha, now(), worktree.id);
      this.events.append({ projectId: worktree.projectId, type: eventType, payload: { worktreeId: worktree.id, workItemId: worktree.workItemId, ...payload }, actor });
    });
  }

  /**
   * The untracked files among `changes` that a check run itself created in this task's folder (tests.leftovers):
   * caches and reports, never the work. They are not committed and never stop a merge; they stay where they are.
   */
  untrackedLeftovers(worktree: Worktree, changes: ReadonlyArray<{ status: string; path: string }>): string[] {
    const left = new Set(this.events.matching(worktree.projectId, 'tests.leftovers', 'workItemId', worktree.workItemId)
      .flatMap((event) => (Array.isArray(event.payload.leftovers) ? event.payload.leftovers.filter((path): path is string => typeof path === 'string') : [])));
    return changes.filter((change) => change.status === '??' && left.has(change.path)).map((change) => change.path);
  }

  async checkpoint(id: string, options: { actor: string; message: string }): Promise<{ sha: string; files: number; siblingConflicts?: SiblingMergeConflict[] } | null> {
    const worktree = this.requireActive(id);
    return this.locks.run(worktree.projectId, async () => {
      const copies = await this.designCopies(worktree);
      await this.unstageDesignCopies(worktree, copies);
      const status = await this.status(id);
      if (!status.exists) throw new DomainError('conflict', m.srv_core_worktree_folder_missing(), { worktreeId: id });
      // A resolved merge is committed even when the resolution changed no file (it records both parents).
      const merging = (await git(worktree.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFailure: true })).exitCode === 0;
      // What a check run left behind (caches, reports) is not the work: it is never committed.
      const leftovers = this.untrackedLeftovers(worktree, status.changes);
      if (status.changes.length === leftovers.length && !merging) return null;
      // Git treats even an excluded literal path as an explicit ignored-file argument. Already
      // ignored folders need no extra pathspec; keep their existing ignore rules in force.
      const ignoredPaths = new Set<string>();
      for (const copy of copies) {
        const path = `.orqestria/design-edit/${copy.id}`;
        const ignored = await git(worktree.path, [...noHooksConfig(this.config.home), 'check-ignore', '--quiet', '--', path], { allowFailure: true });
        if (ignored.exitCode !== 0 && ignored.exitCode !== 1) {
          throw new DomainError('conflict', m.srv_moodboard_projection_conflict(), { worktreeId: id });
        }
        if (ignored.exitCode === 0) ignoredPaths.add(path);
      }
      await git(worktree.path, [...noHooksConfig(this.config.home), 'add', '--all', ...designPathspec(copies.filter(copy => !ignoredPaths.has(`.orqestria/design-edit/${copy.id}`)), leftovers)]);
      const message = options.message.trim() || 'Checkpoint';
      // Revising an in-progress merge resolution after MERGE_HEAD was committed amends the 2-parent merge commit in place.
      const amendMerge = !merging && this.get(id).mergeState.inProgress !== null
        && (await gitText(worktree.path, ['rev-list', '--parents', '-n', '1', 'HEAD'])).trim().split(' ').length > 2;
      await git(worktree.path, [
        ...COMMIT_IDENTITY,
        ...safeCommitConfig(this.config.home),
        'commit', '--quiet', '--no-verify', ...(amendMerge ? ['--amend'] : []),
        '-m', message,
        '-m', `Orqestria-Work-Item: ${worktree.workItemId}\nOrqestria-Actor: ${options.actor}`,
      ]);
      const sha = await gitText(worktree.path, ['rev-parse', 'HEAD']);
      this.events.append({
        projectId: worktree.projectId,
        type: 'worktree.checkpointed',
        payload: { worktreeId: id, workItemId: worktree.workItemId, sha, files: status.changes.length, message },
        actor: options.actor,
      });

      const siblings = (this.db.prepare(
        "SELECT work_item_id, branch FROM worktrees WHERE project_id = ? AND status = 'active' AND id != ?",
      ).all(worktree.projectId, id) as Array<{ work_item_id: string; branch: string }>).map((r) => ({
        workItemId: r.work_item_id,
        branch: r.branch,
      }));
      const project = this.projects.get(worktree.projectId);
      const siblingConflicts = siblings.length
        ? await probeLiveSiblingMergeTree(project.repoPath, this.config.home, worktree.branch, siblings)
        : [];
      if (siblingConflicts.length) {
        this.events.append({
          projectId: worktree.projectId,
          type: 'worktree.commutativity_conflict',
          payload: { worktreeId: id, workItemId: worktree.workItemId, branch: worktree.branch, conflicts: siblingConflicts },
          actor: options.actor,
        });
      }

      return { sha, files: status.changes.length, ...(siblingConflicts.length ? { siblingConflicts } : {}) };
    });
  }

  /** Diff of the task branch (committed and uncommitted tracked changes) against its base commit. */
  async diff(id: string, options: { maxBytes?: number } = {}): Promise<{ stat: string; patch: string; truncated: boolean; untracked: string[] }> {
    const worktree = this.requireActive(id);
    const copies = await this.designCopies(worktree);
    const maxBytes = options.maxBytes ?? 512 * 1024;
    // Against the working tree, so the index may be refreshed and written: hooks off. No textconv or external diff program of the repository.
    const [stat, patch, status] = await Promise.all([
      gitText(worktree.path, [...noHooksConfig(this.config.home), 'diff', '--stat', worktree.baseSha, ...designPathspec(copies)]),
      git(worktree.path, [...noHooksConfig(this.config.home), 'diff', '--no-color', '--no-ext-diff', '--no-textconv', worktree.baseSha, ...designPathspec(copies)]).then((r) => r.stdout),
      this.status(id),
    ]);
    const truncated = Buffer.byteLength(patch) > maxBytes;
    const ordered = truncated ? orderDiffByRisk(patch, sensitivePatterns(this.projects.get(worktree.projectId).settings.sensitivePaths)) : patch;
    return {
      stat,
      patch: truncated ? Buffer.from(ordered).subarray(0, maxBytes).toString('utf8') : ordered,
      truncated,
      untracked: status.changes.filter((c) => c.status === '??').map((c) => c.path),
    };
  }

  /**
   * The files the task branch changed against its base, committed or not, and new untracked ones:
   * what a Knowledge update checks the documents against.
   */
  async changedFiles(id: string): Promise<string[]> {
    const worktree = this.requireActive(id);
    const copies = await this.designCopies(worktree);
    const [names, status] = await Promise.all([
      git(worktree.path, [...noHooksConfig(this.config.home), 'diff', '--name-only', '-z', worktree.baseSha, ...designPathspec(copies)]).then((r) => r.stdout.split('\0').filter(Boolean)),
      this.status(id),
    ]);
    return [...new Set([...names, ...status.changes.filter((c) => c.status === '??').map((c) => c.path)])];
  }

  /** Only folders registered by the moodboard runtime are excluded; neighboring user files remain ordinary Git work. */
  private async designCopies(worktree: Worktree): Promise<DesignCopyRow[]> {
    const cwd = await realpath(worktree.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return worktree.path;
      throw error;
    });
    const copies = this.db.prepare('SELECT id,directory,cwd FROM moodboard_working_copies WHERE project_id=? AND cwd IN (?,?)')
      .all(worktree.projectId, worktree.path, cwd) as unknown as DesignCopyRow[];
    for (const copy of copies) {
      if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(copy.id)
        || copy.directory !== join(copy.cwd, '.orqestria', 'design-edit', copy.id)) {
        throw new DomainError('conflict', m.srv_moodboard_projection_conflict(), { worktreeId: worktree.id });
      }
    }
    return copies;
  }

  /** Also protect a draft which a caller explicitly staged before asking the runtime to checkpoint. */
  private async unstageDesignCopies(worktree: Worktree, copies: DesignCopyRow[]): Promise<void> {
    if (!copies.length) return;
    const paths = copies.map(copy => `:(top,literal).orqestria/design-edit/${copy.id}`);
    const committed = await gitText(worktree.path, ['ls-tree', '-r', '--name-only', 'HEAD', '--', ...paths]);
    // Previously committed data needs a deliberate repair, not an implicit history rewrite.
    if (committed) throw new DomainError('conflict', m.srv_moodboard_projection_conflict(), { worktreeId: worktree.id });
    const indexed = await gitText(worktree.path, ['ls-files', '--cached', '--', ...paths]);
    if (indexed) await git(worktree.path, [...noHooksConfig(this.config.home), 'restore', '--staged', '--', ...paths]);
  }

  /**
   * Preserve editable copies before Git removes their workspace. A recorded inode identifies an
   * interrupted rename so a restart can finish the DB update without overwriting another folder.
   * The same scoped copy ID remains usable by trusted recovery; no agent authority is extended.
   */
  private async preserveDesignCopies(worktree: Worktree, actor: string): Promise<void> {
    const copies = await this.designCopies(worktree);
    if (!copies.length) return;
    await this.unstageDesignCopies(worktree, copies);
    const home = await realpath(this.config.home);
    const archiveCwd = join(home, 'design-working-copies', worktree.id);
    for (const copy of copies) {
      const destination = join(archiveCwd, '.orqestria', 'design-edit', copy.id);
      const fail = () => new DomainError('conflict', m.srv_moodboard_projection_conflict(), { worktreeId: worktree.id, copyId: copy.id });
      await checkedDirectories(copy.cwd, ['.orqestria', 'design-edit'], false, fail);
      const source = await lstatOrMissing(copy.directory);
      const previous = this.events.matching(worktree.projectId, 'worktree.design_copy_preserving', 'copyId', copy.id)[0]?.payload;
      if (source && (!source.isDirectory() || source.isSymbolicLink())) throw fail();
      if (previous && (previous.worktreeId !== worktree.id || previous.source !== copy.directory || previous.destination !== destination
        || previous.cwd !== archiveCwd || (source && (previous.device !== source.dev || previous.inode !== source.ino)))) throw fail();
      if (!source && !previous) throw fail();
      await checkedDirectories(home, ['design-working-copies', worktree.id, '.orqestria', 'design-edit'], true, fail);
      const target = await lstatOrMissing(destination);
      if (source && target) throw fail();
      if (!source && (!target?.isDirectory() || target.isSymbolicLink() || target.dev !== previous!.device || target.ino !== previous!.inode)) throw fail();
      const proof = previous ?? {
        worktreeId: worktree.id, copyId: copy.id, source: copy.directory, destination, cwd: archiveCwd,
        device: source!.dev, inode: source!.ino,
      };
      if (!previous) this.events.append({ projectId: worktree.projectId, type: 'worktree.design_copy_preserving', payload: proof, actor,
        idempotencyKey: `worktree-design-preserving:${copy.id}` });
      if (source) {
        // Recheck after the durable event and immediately before touching either filesystem path.
        await checkedDirectories(copy.cwd, ['.orqestria', 'design-edit'], false, fail);
        await checkedDirectories(home, ['design-working-copies', worktree.id, '.orqestria', 'design-edit'], false, fail);
        const current = await lstat(copy.directory);
        if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== proof.device || current.ino !== proof.inode
          || await lstatOrMissing(destination)) throw fail();
        // An EXDEV failure leaves the original untouched; never copy-and-delete uncertain data.
        await rename(copy.directory, destination);
      }
      const preserved = await lstat(destination);
      if (!preserved.isDirectory() || preserved.isSymbolicLink() || preserved.dev !== proof.device || preserved.ino !== proof.inode) throw fail();
      transaction(this.db, () => {
        this.db.prepare('UPDATE moodboard_working_copies SET cwd=?,directory=? WHERE id=? AND project_id=? AND cwd=? AND directory=?')
          .run(archiveCwd, destination, copy.id, worktree.projectId, copy.cwd, copy.directory);
        const receipts = this.db.prepare("SELECT actor,request_id,result FROM moodboard_requests WHERE project_id=? AND operation='working.create' AND json_extract(result,'$.id')=?")
          .all(worktree.projectId, copy.id) as Array<{ actor: string; request_id: string; result: string }>;
        for (const receipt of receipts) {
          const result = JSON.parse(receipt.result) as DesignWorkingCopy;
          const relocated = { ...result, dir: destination, markdownPath: join(destination, 'design.md'),
            images: result.images.map(image => ({ ...image, path: join(destination, image.relativePath) })) };
          this.db.prepare('UPDATE moodboard_requests SET result=? WHERE project_id=? AND actor=? AND request_id=?')
            .run(JSON.stringify(relocated), worktree.projectId, receipt.actor, receipt.request_id);
        }
        this.events.append({ projectId: worktree.projectId, type: 'worktree.design_copy_preserved', payload: proof, actor,
          idempotencyKey: `worktree-design-preserved:${copy.id}` });
      });
    }
  }

  /** Diff between two commits of the task branch: what one revision changed. */
  async diffBetween(id: string, from: string, to: string, options: { maxBytes?: number } = {}): Promise<string> {
    const worktree = this.requireActive(id);
    const maxBytes = options.maxBytes ?? 64 * 1024;
    const patch = (await git(worktree.path, [...noHooksConfig(this.config.home), 'diff', '--no-color', '--no-ext-diff', '--no-textconv', from, to])).stdout;
    if (Buffer.byteLength(patch) <= maxBytes) return patch;
    const ordered = orderDiffByRisk(patch, sensitivePatterns(this.projects.get(worktree.projectId).settings.sensitivePaths));
    return `${Buffer.from(ordered).subarray(0, maxBytes).toString('utf8')}\n[diff truncated]`;
  }

  /** Git timeline of the task branch: commits since the base, newest first, with runtime trailers. */
  async commits(id: string): Promise<Array<{ sha: string; author: string; date: string; subject: string; actor: string | null; files: number; insertions: number; deletions: number }>> {
    const worktree = this.get(id);
    const project = this.projects.get(worktree.projectId);
    const finalized = this.events.matching(project.id, 'worktree.finalized', 'worktreeId', id)[0]?.payload;
    const recordedTip = typeof finalized?.branchSha === 'string' ? finalized.branchSha : '';
    const tip = worktree.status === 'removed' && recordedTip ? recordedTip
      : (await git(project.repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${worktree.branch}^{commit}`], { allowFailure: true })).stdout.trim() || recordedTip;
    if (!tip) return [];
    const base = tip === recordedTip && typeof finalized?.baseSha === 'string' ? finalized.baseSha : worktree.baseSha;
    const out = await gitText(project.repoPath, ['log', '--format=%x1e%H%x1f%an%x1f%aI%x1f%s%x1f%b', '--shortstat', `${base}..${tip}`]);
    return out.split('\x1e').filter((b) => b.trim()).map((block) => {
      const [header, ...rest] = block.split('\n');
      const [sha = '', author = '', date = '', subject = '', body = ''] = (header ?? '').split('\x1f');
      const fullBody = [body, ...rest].join('\n');
      const stat = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(fullBody);
      return {
        sha,
        author,
        date,
        subject,
        actor: /(?:Orqestria|CodersAI)-Actor: (.+)/.exec(fullBody)?.[1]?.trim() ?? null,
        files: Number(stat?.[1] ?? 0),
        insertions: Number(stat?.[2] ?? 0),
        deletions: Number(stat?.[3] ?? 0),
      };
    });
  }

  /** Diff of one commit, only for commits on this task branch. */
  async commitDiff(id: string, sha: string, maxBytes = 512 * 1024): Promise<{ sha: string; patch: string; truncated: boolean }> {
    if (!/^[0-9a-f]{7,40}$/.test(sha)) throw new DomainError('validation_error', m.srv_core_not_a_commit_id());
    const worktree = this.get(id);
    const project = this.projects.get(worktree.projectId);
    const commits = await this.commits(id);
    const match = commits.find((c) => c.sha.startsWith(sha));
    if (!match) throw new DomainError('not_found', m.srv_core_commit_not_on_branch(), { sha });
    const patch = (await git(project.repoPath, ['show', '--format=', '--no-color', '--no-ext-diff', '--no-textconv', match.sha])).stdout;
    const truncated = Buffer.byteLength(patch) > maxBytes;
    return { sha: match.sha, patch: truncated ? Buffer.from(patch).subarray(0, maxBytes).toString('utf8') : patch, truncated };
  }

  /**
   * Moves what Git ignores in a merged worktree to `<home>/preserved-files/<worktree>` before the
   * worktree is removed: a build output, a cache, a .env, a local database. Of packages only
   * `packagedData`, the local data files found in them, is moved. A rename keeps the file itself; one
   * that cannot be renamed (another disk) or whose place is taken stops the cleanup, and what was
   * moved before stays moved.
   */
  private async preserveIgnored(wt: Worktree, actor: string, packagedData: string[]): Promise<void> {
    const listing = await git(wt.path, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']);
    if (listing.truncated) throw new DomainError('conflict', m.srv_core_worktree_finalize_ignored(), { worktreeId: wt.id });
    const listed = [...listing.stdout.split('\0').map((entry) => entry.replace(/\/$/, ''))
      .filter((path) => path && !inPackages(path) && path !== '.git' && !path.startsWith('.git/')), ...packagedData];
    // A path inside a folder that is moved whole goes with that folder: moving it again would find its own place taken.
    const paths = [...new Set(listed)].filter((path, _, all) => !all.some((other) => other !== path && path.startsWith(`${other}/`)));
    if (!paths.length) return;
    const destination = join(await realpath(this.config.home), PRESERVED_FOLDER, wt.id);
    for (const path of paths) {
      // An earlier cleanup that stopped part way moved this one already: what is gone from the work is kept.
      if (!await lstat(join(wt.path, path)).then(() => true, () => false)) continue;
      const target = join(destination, path);
      if (await lstat(target).then(() => true, () => false)) throw new DomainError('conflict', m.srv_core_worktree_finalize_ignored(), { worktreeId: wt.id, paths: [path] });
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      try {
        await rename(join(wt.path, path), target);
      } catch (error) {
        throw new DomainError('conflict', m.srv_core_worktree_finalize_ignored(), { worktreeId: wt.id, paths: [path], reason: (error as NodeJS.ErrnoException).code ?? String(error) });
      }
    }
    this.events.append({ projectId: wt.projectId, type: 'worktree.ignored_preserved', payload: { worktreeId: wt.id, workItemId: wt.workItemId, destination, paths }, actor });
  }

  /** Finalizes only the recorded integrated tip; an immutable event lets interrupted cleanup resume. */
  async finalizeIntegrated(id: string, options: { actor: string }): Promise<Worktree> {
    const project = this.projects.get(this.get(id).projectId);
    return this.locks.run(project.id, async () => {
      const wt = this.get(id);
      const previous = this.events.matching(project.id, 'worktree.finalized', 'worktreeId', id)[0]?.payload;
      const created = this.events.matching(project.id, 'worktree.created', 'worktreeId', id)[0]?.payload;
      if (wt.path !== join(this.config.worktreeRoot, project.id, wt.workItemId)
        || created?.path !== wt.path || created?.branch !== wt.branch
        || !wt.branch.startsWith(`cai/${wt.workItemId.slice(0, 8)}-`)
        || [project.defaultBranch, 'main', 'master'].includes(wt.branch)) {
        throw new DomainError('conflict', m.srv_core_worktree_finalize_ownership(), { worktreeId: id });
      }
      const integrationPath = join(this.config.worktreeRoot, project.id, `_integration-${wt.workItemId}`);
      const remainingIntegration = await lstat(integrationPath).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
      if (remainingIntegration) {
        const preserved = this.events.matching(project.id, 'integration.workspace_preserved', 'workItemId', wt.workItemId)
          .find(event => event.payload.source === integrationPath)?.payload;
        const listing = await git(project.repoPath, ['worktree', 'list', '--porcelain']);
        const entry = parseWorktreeList(listing.stdout).find(entry => samePath(entry.path, integrationPath, this.platform));
        const common = await realpath(await gitText(project.repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
        if (!remainingIntegration.isDirectory() || !preserved || preserved.destination !== integrationPath
          || listing.truncated || !entry?.detached || !entry.head || entry.head !== preserved.head
          || !samePath(await realpath(await gitText(integrationPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])), common, this.platform)) {
          throw new DomainError('conflict', m.execution_policy_integration_existing({ path: integrationPath }), { worktreeId: id, path: integrationPath });
        }
      }
      if (this.workItems.get(wt.workItemId).state !== 'done') throw new DomainError('conflict', m.srv_core_integrate_done_only());
      if (this.db.prepare("SELECT 1 FROM runs WHERE work_item_id = ? AND state IN ('active', 'waiting_approval', 'paused', 'blocked')").get(wt.workItemId)) {
        throw new DomainError('conflict', m.srv_core_open_run_conflict());
      }
      const integrated = this.db.prepare(`SELECT id, state, target_branch AS targetBranch, branch_sha AS branchSha, merge_sha AS mergeSha
        FROM integrations WHERE work_item_id = ? AND project_id = ? ORDER BY rowid DESC LIMIT 1`).get(wt.workItemId, project.id) as {
        id: string; state: string; targetBranch: string; branchSha: string; mergeSha: string | null;
      } | undefined;
      if (!integrated || !['completed', 'nothing_to_integrate'].includes(integrated.state) || integrated.targetBranch !== project.defaultBranch) {
        throw new DomainError('conflict', m.srv_core_worktree_finalize_not_integrated(), { worktreeId: id });
      }
      const proof = { worktreeId: id, workItemId: wt.workItemId, integrationId: integrated.id, path: wt.path, branch: wt.branch,
        branchSha: integrated.branchSha, mergeSha: integrated.mergeSha, baseSha: wt.baseSha, targetBranch: project.defaultBranch };
      if (previous && Object.entries(proof).some(([key, value]) => previous[key] !== value)) {
        throw new DomainError('conflict', m.srv_core_worktree_finalize_changed(), { worktreeId: id });
      }
      const defaultRef = `refs/heads/${project.defaultBranch}`;
      const defaultTip = await gitText(project.repoPath, ['rev-parse', '--verify', `${defaultRef}^{commit}`]);
      for (const sha of [proof.branchSha, ...(proof.mergeSha ? [proof.mergeSha] : [])]) {
        if ((await git(project.repoPath, ['merge-base', '--is-ancestor', sha, defaultTip], { allowFailure: true })).exitCode !== 0) {
          throw new DomainError('conflict', m.srv_core_worktree_finalize_not_integrated(), { worktreeId: id });
        }
      }
      // A completed cleanup never owns a newly recreated path or ref. Still recheck integration.
      if (wt.status === 'removed' && previous) return wt;
      const ref = `refs/heads/${wt.branch}`;
      if ((await git(project.repoPath, ['symbolic-ref', '--quiet', ref], { allowFailure: true })).exitCode === 0) {
        throw new DomainError('conflict', m.srv_core_worktree_finalize_ownership(), { worktreeId: id });
      }
      const branch = await git(project.repoPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFailure: true });
      const tip = branch.stdout.trim();
      if ((tip && tip !== proof.branchSha) || (!tip && !previous)) throw new DomainError('conflict', m.srv_core_worktree_finalize_changed(), { worktreeId: id });
      const usesBranch = (ref: string | undefined) => ref?.replace(/^refs\/heads\//, '') === wt.branch;
      const dependent = this.list(project.id).find((other) => other.id !== id && other.status === 'active'
        && (usesBranch(other.mergeState.inProgress?.ref) || other.mergeState.pending.some(usesBranch)));
      const listing = await git(project.repoPath, ['worktree', 'list', '--porcelain']);
      if (listing.truncated) throw new DomainError('conflict', m.srv_core_worktree_finalize_ownership(), { worktreeId: id });
      const listed = parseWorktreeList(listing.stdout);
      if (wt.mergeState.inProgress || wt.mergeState.pending.length || dependent || listed.some((other) => other.branch === wt.branch && !samePath(other.path, wt.path, this.platform))) {
        throw new DomainError('conflict', m.srv_core_worktree_finalize_in_use(), { worktreeId: id, dependentWorktreeId: dependent?.id });
      }
      // Failed integration attempts can leave one runtime-owned recovery branch. Never hide it
      // behind a successful completion if its recorded merge is still outside the default branch.
      const retained = this.db.prepare("SELECT merge_sha AS mergeSha, details FROM integrations WHERE work_item_id = ? AND state = 'checkout_dirty' ORDER BY rowid DESC")
        .all(wt.workItemId) as Array<{ mergeSha: string | null; details: string }>;
      const cleanupBranches = new Map<string, string>();
      const seen = new Set<string>();
      for (const attempt of retained) {
        const kept = (JSON.parse(attempt.details) as { keptOnBranch?: string }).keptOnBranch;
        if (!kept || seen.has(kept)) continue;
        seen.add(kept);
        if (kept !== `cai/integrated/${wt.workItemId.slice(0, 8)}`) throw new DomainError('conflict', m.srv_core_worktree_finalize_ownership(), { keptOnBranch: kept });
        const keptRef = `refs/heads/${kept}`;
        const head = (await git(project.repoPath, ['rev-parse', '--verify', '--quiet', `${keptRef}^{commit}`], { allowFailure: true })).stdout.trim();
        if (!head) continue;
        if (!attempt.mergeSha || head !== attempt.mergeSha || (await git(project.repoPath, ['symbolic-ref', '--quiet', keptRef], { allowFailure: true })).exitCode === 0) {
          throw new DomainError('conflict', m.srv_core_worktree_finalize_changed(), { keptOnBranch: kept });
        }
        // A later merge (the person's, from the board) makes a merge of its own, so this one may never reach main: it
        // is released only when it holds nothing main lacks.
        if ((await git(project.repoPath, ['merge-base', '--is-ancestor', head, defaultTip], { allowFailure: true })).exitCode !== 0
          && !(await supersededMerge(project.repoPath, head, defaultTip, this.config.home))) {
          throw new DomainError('conflict', m.srv_core_worktree_finalize_not_integrated(), { keptOnBranch: kept });
        }
        const usesKept = (ref: string | undefined) => ref?.replace(/^refs\/heads\//, '') === kept;
        if (listed.some((other) => other.branch === kept) || this.list(project.id).some((other) => other.status === 'active'
          && (usesKept(other.mergeState.inProgress?.ref) || other.mergeState.pending.some(usesKept)))) {
          throw new DomainError('conflict', m.srv_core_worktree_finalize_in_use(), { keptOnBranch: kept });
        }
        cleanupBranches.set(kept, head);
      }
      const entry = listed.find((other) => samePath(other.path, wt.path, this.platform));
      const folder = await lstat(wt.path).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
      if (folder) {
        if (!folder.isDirectory() || !entry || entry.branch !== wt.branch || entry.head !== proof.branchSha) {
          throw new DomainError('conflict', m.srv_core_worktree_finalize_ownership(), { worktreeId: id });
        }
        // What an agent left running here would keep writing the files moved aside below.
        const stopped = await stopLeftoverProcesses(wt.path, { since: new Date(wt.createdAt) });
        if (stopped.length) this.events.append({ projectId: project.id, type: 'worktree.processes_stopped', payload: { worktreeId: id, workItemId: wt.workItemId, processes: stopped }, actor: options.actor });
        const status = await gitText(wt.path, ['status', '--porcelain=v1', '--untracked-files=all']);
        if (status) throw new DomainError('conflict', m.srv_core_worktree_uncommitted(), { worktreeId: id });
        // Every file of the packages is named here (a JavaScript project's run to tens of thousands): the default cap would
        // cut the list and hold the cleanup forever. A list past even this one still stops it.
        const ignoredResult = await git(wt.path, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { maxBytes: IGNORED_LIST_BYTES });
        if (ignoredResult.truncated) throw new DomainError('conflict', m.srv_core_worktree_finalize_ignored(), { worktreeId: id });
        // Packages are reinstallable and go with the worktree; the local data they hold (a .env, a database) is kept.
        const packaged = ignoredResult.stdout.split('\0').filter((path) => path && inPackages(path));
        const packagedData: string[] = [];
        for (const path of packaged) {
          if (/(^|\/)\.env(?:[./]|$)|\.(?:db|sqlite|sqlite3)(?:[-.]|$)/i.test(path) || await containsDatabase(join(wt.path, path))) packagedData.push(path);
        }
        // Everything else Git ignores (build outputs, caches, a .env, a local database) is moved, never deleted.
        await this.preserveIgnored(wt, options.actor, packagedData);
      } else if (!previous || entry) {
        throw new DomainError('conflict', m.srv_core_worktree_finalize_ownership(), { worktreeId: id });
      }
      if (!previous) this.events.append({ projectId: project.id, type: 'worktree.finalized', payload: proof, actor: options.actor, idempotencyKey: `worktree-finalized:${id}` });
      if (folder) await git(project.repoPath, ['worktree', 'remove', wt.path]);
      // Verify main and delete every exact task ref under one Git ref lock transaction. If main
      // rewinds or a task ref moves during filesystem cleanup, no task ref is deleted.
      const input = ['start', `verify ${defaultRef} ${defaultTip}`, ...(tip ? [`delete ${ref} ${proof.branchSha}`] : []),
        ...[...cleanupBranches].map(([branch, sha]) => `delete refs/heads/${branch} ${sha}`), 'prepare', 'commit', ''].join('\n');
      const deleted = await git(project.repoPath, [...noHooksConfig(this.config.home), 'update-ref', '--no-deref', '--stdin'], { input, allowFailure: true });
      if (deleted.exitCode !== 0) throw new DomainError('conflict', m.srv_core_worktree_finalize_changed(), { worktreeId: id });
      transaction(this.db, () => {
        this.db.prepare("UPDATE worktrees SET status = 'removed', updated_at = ? WHERE id = ?").run(now(), id);
        this.events.append({ projectId: project.id, type: 'worktree.removed', payload: { ...proof, branchDeleted: wt.branch, integrationBranchesDeleted: [...cleanupBranches.keys()] }, actor: options.actor });
      });
      return this.get(id);
    });
  }

  /**
   * Removes the worktree folder. Uncommitted changes or commits not yet in the default branch
   * make this a destructive action that needs an explicit approval. The branch is kept.
   */
  async remove(id: string, options: { actor: string; approval?: { approvedBy: string; reason?: string } }): Promise<Worktree> {
    const worktree = this.get(id);
    if (worktree.status === 'removed') return worktree;
    const project = this.projects.get(worktree.projectId);
    return this.locks.run(project.id, async () => {
      const status = await this.status(id);
      const riskMessages: Array<(options?: { locale?: 'en' }) => LocalizedString> = [];
      if (status.changes.length) riskMessages.push((o) => m.srv_core_worktree_risk_uncommitted({ count: status.changes.length }, o));
      if (status.unmerged) riskMessages.push((o) => m.srv_core_worktree_risk_unmerged({ count: status.unmerged, branch: project.defaultBranch }, o));
      // `risks` goes into the error details and the event history in English; the message is in the reader's language.
      const risks: string[] = riskMessages.map((risk) => risk({ locale: 'en' }));
      if (risks.length && !options.approval) {
        throw new DomainError('requires_approval', m.srv_core_worktree_remove_risky({ risks: riskMessages.map((risk) => risk()).join(', ') }), { worktreeId: id, risks });
      }
      if (status.exists) {
        await this.preserveDesignCopies(worktree, options.actor);
        await git(project.repoPath, ['worktree', 'remove', ...(risks.length ? ['--force'] : []), worktree.path]);
      }
      transaction(this.db, () => {
        this.db.prepare("UPDATE worktrees SET status = 'removed', updated_at = ? WHERE id = ?").run(now(), id);
        this.events.append({
          projectId: project.id,
          type: 'worktree.removed',
          payload: { worktreeId: id, workItemId: worktree.workItemId, branchKept: worktree.branch, risks, approval: options.approval ?? null },
          actor: options.actor,
        });
      });
      return this.get(id);
    });
  }

  /**
   * Compares the database with `git worktree list`: active worktrees whose folder disappeared
   * are marked missing; worktrees under the root that the database does not know are reported.
   * Nothing on disk is deleted.
   */
  async reconcile(projectId: string, actor: string): Promise<{ missing: string[]; untracked: string[] }> {
    const project = this.projects.get(projectId);
    return this.locks.run(projectId, async () => {
      const listed = parseWorktreeList(await gitText(project.repoPath, ['worktree', 'list', '--porcelain']));
      // Git prints C:/… where Orqestria stored C:\… (and not always in the same case) on Windows.
      const same = (a: string, b: string) => samePath(a, b, this.platform);
      const listedPaths = listed.filter((w) => !w.prunable).map((w) => w.path);
      const known = this.list(projectId);
      const missing: string[] = [];
      for (const wt of known.filter((w) => w.status === 'active')) {
        if (!listedPaths.some((p) => same(p, wt.path)) || !(await isDirectory(wt.path))) {
          missing.push(wt.id);
          transaction(this.db, () => {
            this.db.prepare("UPDATE worktrees SET status = 'missing', updated_at = ? WHERE id = ?").run(now(), wt.id);
            this.events.append({ projectId, type: 'worktree.missing', payload: { worktreeId: wt.id, path: wt.path }, actor });
          });
        }
      }
      const root = join(this.config.worktreeRoot, projectId);
      const untracked = listed.map((w) => w.path).filter((p) => isInside(p, root, this.platform) && !known.some((w) => same(w.path, p)));
      return { missing, untracked };
    });
  }

  /**
   * After an agent run in `path`: puts the task worktree's `.git` pointer back when the run changed
   * it, and records what it found there. True when it had changed; false when it had not, or `path`
   * is not an active task worktree.
   */
  async restorePointer(path: string, actor: string): Promise<boolean> {
    const row = this.db.prepare("SELECT * FROM worktrees WHERE path = ? AND status = 'active'").get(path) as WorktreeRow | undefined;
    if (!row) return false;
    const restored = await restoreGitPointer(row.path);
    if (!restored) return false;
    this.events.append({
      projectId: row.project_id,
      type: 'worktree.git_pointer_restored',
      payload: { worktreeId: row.id, workItemId: row.work_item_id, found: restored.found },
      actor,
    });
    return true;
  }

  private rowForWorkItem(workItemId: string): WorktreeRow | undefined {
    return this.db.prepare('SELECT * FROM worktrees WHERE work_item_id = ?').get(workItemId) as WorktreeRow | undefined;
  }

  private requireActive(id: string): Worktree {
    const worktree = this.get(id);
    if (worktree.status !== 'active') throw new DomainError('conflict', m.srv_core_worktree_status({ status: worktree.status }), { worktreeId: id });
    return worktree;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then((s) => s.isDirectory(), () => false);
}

async function lstatOrMissing(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

/** Never follow agent-replaced directory pointers while preserving runtime-owned data. */
async function checkedDirectories(base: string, segments: string[], create: boolean, fail: () => DomainError): Promise<void> {
  const root = await lstat(base);
  if (!root.isDirectory() || root.isSymbolicLink() || await realpath(base) !== base) throw fail();
  let path = base;
  for (const segment of segments) {
    path = join(path, segment);
    if (create) await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const entry = await lstat(path);
    if (!entry.isDirectory() || entry.isSymbolicLink() || await realpath(path) !== path) throw fail();
  }
}

/** Branch-safe ASCII slug of a title. */
export function slug(title: string): string {
  const s = title
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return s || 'task';
}

function toWorktree(row: WorktreeRow): Worktree {
  return {
    id: row.id,
    projectId: row.project_id,
    workItemId: row.work_item_id,
    path: row.path,
    branch: row.branch,
    baseRef: row.base_ref,
    baseSha: row.base_sha,
    status: row.status,
    mergeState: { inProgress: null, pending: [], merged: [], ...(JSON.parse(row.merge_state || '{}') as Partial<MergeState>) },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

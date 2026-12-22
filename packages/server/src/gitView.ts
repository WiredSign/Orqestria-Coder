/**
 * What the Git page reads (GIT-VIEW-DESIGN.md "The graph", "Uncommitted changes", "Bottom
 * panel"): a page of the commit graph with its developments and attribution, the uncommitted
 * changes of the project checkout and of each active task worktree, one commit's details, and the
 * diff of one file. Git runs through `git()`.
 *
 * The one write is `commit` ("Commit from the UI"): a person's explicit commit of the files they
 * selected, without repository hooks. Nothing else here writes to a repository.
 *
 * Everything is scoped to one project. Ids from the client (a worktree, a work item, a document)
 * that belong to another project are answered as not found.
 */
import { lstat, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { m, type LocalizedString } from '@orqestria/i18n';
import type { AgentRegistry } from './agents.ts';
import type { Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import { git, gitText, parseWorktreeList, repositoryUnreadable, type GitConfig, type GitResult } from './git.ts';
import { GitAttribution, type CommitAttribution, type DevelopmentCard, type DevelopmentSummary, type DocRef, type OpenRunState } from './gitAttribution.ts';
import {
  commitFilePatch,
  readCommitFiles,
  existingCommits,
  filtersOff,
  independentTips,
  isCommit,
  parseFolderStatus,
  readLog,
  readRange,
  readRefSnapshot,
  workingFilePatch,
  type FileChange,
  type FolderStatus,
  type LogCommit,
} from './gitLog.ts';
import { GoLiveStore } from './golive/store.ts';
import type { KeyedMutex } from './locks.ts';
import type { GitRemoteOperation } from './gitConnections.ts';
import type { Project, ProjectRegistry } from './projects.ts';
import type { WorkItemStore } from './workItems.ts';
import { SAFE_COMMIT_CONFIG, type Worktree, type WorktreeManager } from './worktrees.ts';

export interface GitIdentity {
  name: string;
  email: string;
}

export interface GitViewDeps {
  db: Db;
  events: EventStore;
  projects: ProjectRegistry;
  workItems: WorkItemStore;
  worktrees: WorktreeManager;
  agents: AgentRegistry;
  locks: KeyedMutex;
  /** A folder in no repository, where an untracked file's diff runs (gitLog.ts `workingFilePatch`). */
  noRepoDir: string;
  /** The most status output read from git (runProcess's bound by default); tests set a small one. */
  statusMaxBytes?: number;
  /** The git identity a commit in `cwd` is made with; null when none is configured. Default: `git config user.name` / `user.email` there. */
  readIdentity?: (cwd: string) => Promise<GitIdentity | null>;
  /** Supplies provider credentials only to verified, connected remotes. */
  remoteOperation?: GitRemoteOperation;
}

interface OwnedWorktreeFolder {
  cwd: string;
  worktree: Worktree;
  head: string;
}

export type GraphDevelopment = DevelopmentSummary & {
  /** The work item's task branch; null when it never had a worktree here. */
  branch: string | null;
  tip: string | null;
  /** The branch tip is reachable from the default branch (read from the graph, not from the integrations table). */
  integrated: boolean;
  /** A completed, unmerged task with an active worktree can use the integration action. */
  canMerge: boolean;
  /** The Knowledge Base documents it wrote or updated (its card's "Wrote or updated"), newest first, at most three. */
  documents: Array<{ documentId: string; title: string }>;
  /** How many documents it wrote or updated in all, so the page counts the ones it does not name. */
  documentCount: number;
};

export interface SyncState {
  /** The branch the project checkout is on; null on a detached HEAD. */
  branch: string | null;
  /** Its upstream branch (`origin/main`), or null when none is configured or its ref is gone. */
  upstream: string | null;
  /** Commits HEAD has that the upstream has not, as of the last fetch; 0 when there is no upstream. */
  ahead: number;
  /** Commits the upstream has that HEAD has not, as of the last fetch; 0 when there is no upstream. */
  behind: number;
}

/** A local branch, for the page's branch filter. */
export interface BranchHead {
  name: string;
  sha: string;
  /** The work item whose task branch it is (from the project's worktrees, removed ones too); null for any other branch. */
  workItemId: string | null;
  /** That work item's title and its parent's, to name the branch as its development; null for any other branch. */
  title: string | null;
  parentTitle: string | null;
}

export interface GraphPage {
  defaultBranch: string;
  defaultTip: string | null;
  /** Where the project checkout stands against its upstream branch. */
  sync: SyncState;
  /**
   * Where the history was read from: the fewest commits that reach it. "Load more" passes them
   * back, so pages stay consistent while refs move.
   */
  tips: string[];
  commits: LogCommit[];
  hasMore: boolean;
  sourceLimited?: boolean;
  developments: Record<string, GraphDevelopment>;
  attribution: Record<string, CommitAttribution>;
  /**
   * The work item of each task branch that exists, from every worktree the project had (removed
   * ones too): a branch with no commit of its own on the page (a task waiting for approval) is still
   * shown as its development, never as `cai/…`.
   */
  branches: Record<string, string>;
  /** The local branch the page was read from (`branch` asked for), or null for every branch and worktree HEAD. */
  branch: string | null;
  /** Every local branch, by name. */
  heads: BranchHead[];
}

export interface WorkingChanges {
  /** 'checkout' for the project folder, else the worktree id. */
  scope: 'checkout' | string;
  workItemId: string | null;
  branch: string | null;
  head: string | null;
  files: FileChange[];
  activity: ReturnType<GitAttribution['activity']> | null;
  /** Changes in a task worktree whose work item is not being worked on (no open run). */
  forgotten: boolean;
  /** The task worktree's work item was stopped or finished: these changes never went in (discard puts them away). */
  taskEnded: boolean;
  mergeInProgress: boolean;
  /** git printed more status than is read: `files` misses changes, and nothing is committed here from the page. */
  incomplete: boolean;
}

/** Project-wide status, independent of graph pagination and commit attribution. */
export interface GitStatusSummary {
  /** Null when the configured default branch could not be compared. */
  unmergedBranches: number | null;
  attention: Array<{ branch: string | null; workItemId: string | null; scope: string | null }>;
  /** Counts file entries across the checkout and active task worktrees. */
  modifiedFiles: number;
  incomplete: boolean;
}

export interface CommitDetail {
  commit: LogCommit;
  files: FileChange[];
  sourceLimited?: boolean;
  attribution: CommitAttribution;
  development: DevelopmentCard | null;
  knowledge: { wrote: DocRef[]; builtOn: DocRef[] };
}

export interface FilePatch {
  patch: string;
  truncated: boolean;
}

export interface CommitInput {
  /** 'checkout' or the id of an active task worktree of the project. */
  scope: string;
  /** Paths exactly as the folder's status lists them (a rename may be named by its old path). */
  paths: string[];
  /**
   * The status entries of the selected files as the person saw them when they chose: a path whose
   * entry changed since is refused, so a commit never carries a change the person did not see.
   */
  seen: FileChange[];
  message: string;
}

const SHA = /^[0-9a-f]{7,40}$/;
/**
 * Text that would pass for one of Orqestria's own trailers, anywhere in a message: gitLog.ts reads
 * them from the message's trailers, and git takes a message's last lines as its trailers.
 */
const RUNTIME_TRAILER = /(?:Orqestria|CodersAI)-(?:Work-Item|Actor):/i;
/** `git status` codes of a file with unresolved conflicts. */
const UNMERGED = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
/**
 * Half-done git operations other than a merge, by the file git keeps in the folder's git dir while
 * one runs (`git am` uses rebase-apply too), with what a commit refused meanwhile says.
 */
const OPERATIONS: ReadonlyArray<{ file: string; refusal: () => LocalizedString }> = [
  { file: 'CHERRY_PICK_HEAD', refusal: m.srv_git_cherry_pick_in_progress },
  { file: 'REVERT_HEAD', refusal: m.srv_git_revert_in_progress },
  { file: 'rebase-merge', refusal: m.srv_git_rebase_in_progress },
  { file: 'rebase-apply', refusal: m.srv_git_rebase_in_progress },
];
/** What a refused commit says about the work item's open run (an active one names its agent when one is running). */
const OPEN_RUN_REFUSAL: Record<OpenRunState, () => LocalizedString> = {
  active: m.srv_git_task_running,
  waiting_approval: m.srv_git_task_waiting_approval,
  paused: m.srv_git_task_paused,
  blocked: m.srv_git_task_blocked,
};
/** Tips a "Load more" may pass back (the first page returns the independent ones, usually a few). */
export const MAX_GRAPH_TIPS = 5000;
/** Folders whose changes are read at the same time: a poll every 10 s must not start gits for every worktree at once. */
const FOLDERS_AT_ONCE = 4;
/** Documents a development row names (GIT-VIEW-DESIGN.md "Compact mode"). */
const ROW_DOCUMENTS = 3;
const REMOTE_TIMEOUT_MS = 2 * 60_000;

export class GitViewService {
  private readonly d: GitViewDeps;
  private readonly attribution: GitAttribution;
  private readonly readIdentity: (cwd: string) => Promise<GitIdentity | null>;

  constructor(deps: GitViewDeps) {
    this.d = deps;
    this.attribution = new GitAttribution({ db: deps.db, workItems: deps.workItems, agents: deps.agents });
    this.readIdentity = deps.readIdentity ?? configuredIdentity;
  }

  /**
   * One page of the history reachable from `tips`, or, without them, from every local branch and
   * the HEAD of the checkout and of each active task worktree (a detached HEAD is on no branch),
   * reduced to the independent ones. A page whose tips are all gone is empty. With `branch` (the
   * page's branch filter) the history starts at that local branch's tip alone; a name that is no
   * local branch of the repository is not found. The name never reaches git: its tip comes from
   * the branch list.
   */
  async graph(projectId: string, options: { limit: number; skip: number; tips?: string[]; branch?: string }): Promise<GraphPage> {
    const project = this.d.projects.get(projectId);
    const branches = await this.branches(project);
    const filter = options.branch ?? null;
    const filterTip = filter === null ? null : branches.tips.get(filter);
    if (filterTip === undefined) throw new DomainError('not_found', m.srv_git_branch_not_found(), { branch: filter });
    const heads = options.tips || filterTip !== null ? { tips: [], truncated: false } : await this.heads(project);
    const tips = options.tips
      ? await this.liveTips(project.repoPath, options.tips)
      : filterTip !== null ? [filterTip] : await independentTips(project.repoPath, [...new Set([...branches.bySha.keys(), ...heads.tips])]);
    const [{ commits, hasMore, sourceLimited }, sync] = await Promise.all([
      readLog(project.repoPath, tips, { limit: options.limit, skip: options.skip, refs: branches.bySha }),
      this.syncState(project.repoPath),
    ]);
    const rows = this.d.worktrees.list(projectId);
    const worktrees = new Map(rows.map((w) => [w.workItemId, w]));
    const summaries = this.attribution.summaries(projectId, commits);
    const documents = this.attribution.writtenDocuments(projectId, Object.keys(summaries), ROW_DOCUMENTS);
    const developments: Record<string, GraphDevelopment> = {};
    const live = new GoLiveStore(this.d.db).liveIds(projectId);
    for (const [workItemId, summary] of Object.entries(summaries)) {
      const branch = summary.known ? worktrees.get(workItemId)?.branch ?? null : null;
      const tip = branch === null ? null : branches.tips.get(branch) ?? null;
      const integrated = branch !== null && tip !== null && branches.integrated.has(branch);
      const written = documents.get(workItemId);
      developments[workItemId] = { ...summary, branch, tip, integrated, live: live.has(workItemId),
        canMerge: summary.known && summary.state === 'done' && !integrated && tip !== null && worktrees.get(workItemId)?.status === 'active', documents: written?.documents ?? [], documentCount: written?.total ?? 0 };
    }
    return {
      defaultBranch: project.defaultBranch,
      defaultTip: branches.tips.get(project.defaultBranch) ?? null,
      sync,
      tips,
      commits,
      hasMore,
      ...((sourceLimited || branches.truncated || heads.truncated) ? { sourceLimited: true } : {}),
      developments,
      attribution: this.attribution.commits(projectId, commits),
      branches: Object.fromEntries(rows.filter((w) => branches.tips.has(w.branch)).map((w) => [w.branch, w.workItemId])),
      branch: filter,
      heads: this.branchHeads(projectId, branches.tips, rows),
    };
  }

  /** Uncommitted changes of the project checkout and of each active task worktree; only folders that have some. */
  async changes(projectId: string): Promise<WorkingChanges[]> {
    return (await this.readWorkingChanges(projectId)).entries.filter((e) => e.files.length > 0);
  }

  /** Read-only summary for the header and sidebar. No history, network fetch, or repository writes. */
  async statusSummary(projectId: string): Promise<GitStatusSummary> {
    const project = this.d.projects.get(projectId);
    const [branches, working] = await Promise.all([this.branches(project), this.readWorkingChanges(projectId)]);
    const unmerged = [...branches.tips.keys()].filter((name) => name !== project.defaultBranch && !branches.integrated.has(name));
    const worktrees = new Map(this.d.worktrees.list(projectId).map((w) => [w.branch, w]));
    const blocked = new Set((this.d.db.prepare(`
      SELECT id FROM work_items WHERE project_id = ? AND (state IN ('blocked', 'failed') OR
        (SELECT state FROM runs WHERE work_item_id = work_items.id ORDER BY created_at DESC, rowid DESC LIMIT 1) = 'blocked' OR
        (SELECT state FROM integrations WHERE work_item_id = work_items.id ORDER BY created_at DESC, rowid DESC LIMIT 1)
          IN ('conflict', 'tests_failed', 'checkout_dirty'))
    `).all(projectId) as Array<{ id: string }>).map((item) => item.id));
    const attention = new Map<string, GitStatusSummary['attention'][number]>();
    for (const branch of unmerged) {
      const worktree = worktrees.get(branch);
      if (worktree && blocked.has(worktree.workItemId)) attention.set(branch, {
        branch, workItemId: worktree.workItemId, scope: worktree.status === 'active' ? worktree.id : null,
      });
    }
    for (const entry of working.entries) {
      if (!entry.mergeInProgress && !entry.files.some((file) => UNMERGED.has(file.status))) continue;
      const key = entry.branch ?? entry.scope;
      if (!attention.has(key)) attention.set(key, { branch: entry.branch, workItemId: entry.workItemId, scope: entry.scope });
    }
    return {
      unmergedBranches: branches.complete ? unmerged.length : null,
      attention: [...attention.values()],
      modifiedFiles: working.entries.reduce((count, entry) => count + entry.files.length, 0),
      incomplete: !branches.complete || working.incomplete,
    };
  }

  /** Keep clean scopes too: a merge can still be in progress after its files were resolved. */
  async readWorkingChanges(projectId: string): Promise<{ entries: WorkingChanges[]; incomplete: boolean }> {
    const project = this.d.projects.get(projectId);
    const worktrees = await this.activeWorktrees(projectId);
    // The page polls this: a folder git cannot read (gone, or no longer a worktree) has no entry,
    // and the others still show. A few folders at a time, so a poll starts a bounded number of gits.
    const [checkout, ...tasks] = await inPool([project.repoPath, ...worktrees.map((w) => w.path)], FOLDERS_AT_ONCE, (cwd) => this.folderState(cwd).catch(unreadable));
    const entries: WorkingChanges[] = checkout ? [{ scope: 'checkout', workItemId: null, ...checkout, activity: null, forgotten: false, taskEnded: false }] : [];
    worktrees.forEach((worktree, i) => {
      const state = tasks[i];
      if (!state) return;
      // Being worked on means an open run (see GitAttribution.activity); changes without one are forgotten.
      const activity = this.attribution.activity(worktree.workItemId);
      entries.push({ scope: worktree.id, workItemId: worktree.workItemId, ...state, activity, forgotten: activity.runState === null, taskEnded: this.taskEnded(worktree.workItemId) });
    });
    return { entries, incomplete: [checkout, ...tasks].some((state) => !state || state.incomplete)
      || worktrees.length !== this.d.worktrees.list(projectId).filter((w) => w.status === 'active').length };
  }

  /** Status for a single validated folder. It never substitutes the project checkout. */
  async scopeStatus(projectId: string, scope: string) {
    const project = this.d.projects.get(projectId);
    if (scope === 'checkout') return this.folderState(project.repoPath);
    const owned = await this.ownedWorktreeFolder(project, scope);
    const state = await this.folderState(owned.cwd);
    if (state.branch !== owned.worktree.branch || state.head !== owned.head) throw new DomainError('conflict', m.srv_application_snapshot_changed());
    await assertWorktreeHead(owned);
    return state;
  }

  /** Only the active worktree's history since its stored base. */
  async worktreeGraph(projectId: string, scope: string, options: { limit: number; skip: number; branch?: string }) {
    const owned = await this.ownedWorktreeFolder(this.d.projects.get(projectId), scope);
    const { cwd, worktree, head } = owned;
    if (options.branch !== undefined && options.branch !== worktree.branch) {
      throw new DomainError('not_found', m.srv_git_branch_not_found());
    }
    const page = await readRange(cwd, worktree.baseSha, head, options.limit, options.skip);
    await assertWorktreeHead(owned);
    return { ...page, branch: worktree.branch, head, base: worktree.baseSha };
  }

  async commitDetail(projectId: string, sha: string, scope?: string): Promise<CommitDetail> {
    const project = this.d.projects.get(projectId);
    const { cwd, commitId, owned } = await this.commitFolder(project, sha, scope);
    const [{ commits: [commit], sourceLimited }, { files, truncated }] = await Promise.all([
      readLog(cwd, [commitId], { limit: 1, skip: 0, ...(scope === undefined ? {} : { refs: new Map() }) }),
      readCommitFiles(cwd, commitId),
    ]);
    if (owned) await assertWorktreeHead(owned);
    if (!commit) throw new DomainError('not_found', m.srv_git_commit_not_found(), { sha });
    const attribution = this.attribution.commits(projectId, [commit])[commit.sha]!;
    const workItemId = commit.workItemId && this.ownItems(projectId, [commit.workItemId]).has(commit.workItemId) ? commit.workItemId : null;
    return {
      commit,
      files,
      ...((truncated || sourceLimited) ? { sourceLimited: true } : {}),
      attribution,
      development: workItemId ? this.development(projectId, workItemId) : null,
      // Only a checkpoint was written by an attempt. A dependency merge carries the dependent
      // item's trailer, and an attempt of that item that changed nothing records the merge as its commit.
      knowledge: attribution.kind === 'checkpoint' ? this.attribution.commitKnowledge(projectId, commit.sha, commit.workItemId) : { wrote: [], builtOn: [] },
    };
  }

  /** One file of a commit; a rename is shown as one, with its old path. */
  async commitFileDiff(projectId: string, sha: string, path: string, scope?: string): Promise<FilePatch> {
    const project = this.d.projects.get(projectId);
    assertPath(path);
    const { cwd, commitId, owned } = await this.commitFolder(project, sha, scope);
    const { files } = await readCommitFiles(cwd, commitId);
    if (owned) await assertWorktreeHead(owned);
    const file = files.find((f) => f.path === path);
    if (!file) throw new DomainError('not_found', m.srv_git_commit_file_not_found(), { sha, path });
    const patch = await commitFilePatch(cwd, commitId, file.path, undefined, file.from);
    if (owned) await assertWorktreeHead(owned);
    return patch;
  }

  private async commitFolder(project: Project, sha: string, scope?: string) {
    const owned = scope === undefined ? null : await this.ownedWorktreeFolder(project, scope);
    const cwd = owned?.cwd ?? project.repoPath;
    await this.assertCommit(cwd, sha);
    const commitId = await gitText(cwd, ['rev-parse', '--verify', `${sha}^{commit}`]);
    if (owned) {
      const ancestor = (tip: string) => git(cwd, ['merge-base', '--is-ancestor', commitId, tip], { allowFailure: true });
      const [head, base] = await Promise.all([ancestor(owned.head), ancestor(owned.worktree.baseSha)]);
      if (head.exitCode !== 0 || base.exitCode !== 1) throw new DomainError('not_found', m.srv_git_commit_not_found());
      await assertWorktreeHead(owned);
    }
    return { cwd, commitId, owned };
  }

  /** One uncommitted file of the checkout (`scope` 'checkout') or of a task worktree (its id). */
  async changesFileDiff(projectId: string, scope: string, path: string, owned = false): Promise<FilePatch> {
    const project = this.d.projects.get(projectId);
    assertPath(path);
    const target = owned ? await this.ownedWorktreeFolder(project, scope) : null;
    const { cwd } = target ?? await this.scopeFolder(project, scope);
    const config = await filtersOff(cwd);
    // Only a path of the folder's own status: an untracked file is read straight from disk.
    const status = await this.status(cwd, config);
    if (target && (status.branch !== target.worktree.branch || status.head !== target.head)) {
      throw new DomainError('conflict', m.srv_application_snapshot_changed());
    }
    const change = status.files.find((c) => c.path === path);
    if (!change) throw new DomainError('not_found', m.srv_git_file_unchanged(), { scope, path });
    if (target) await assertWorktreeHead(target);
    const patch = await workingFilePatch(cwd, change, { noRepoDir: this.d.noRepoDir, config, ...(target ? { head: target.head } : {}) });
    if (target) await assertWorktreeHead(target);
    return patch;
  }

  /**
   * A person's commit of the files they selected in the checkout or in a task worktree
   * (GIT-VIEW-DESIGN.md "Commit from the UI"). Serialized with the project's other Git writes.
   * Refused in a task worktree while its work item is being worked on (the next checkpoint would
   * pass the commit off as the agent's), while a merge, cherry-pick, revert or rebase is half done,
   * and while files have unresolved conflicts. Commits exactly the selected files with the
   * repository's own identity and no hooks; other staged changes stay staged, and a commit that
   * fails leaves the index as it was.
   */
  async commit(projectId: string, input: CommitInput, actor: string): Promise<{ sha: string; files: number }> {
    const project = this.d.projects.get(projectId);
    const message = input.message.trim();
    if (!message) throw new DomainError('validation_error', m.srv_git_message_required());
    if (RUNTIME_TRAILER.test(message)) throw new DomainError('validation_error', m.srv_git_message_trailers());
    if (input.paths.length === 0) throw new DomainError('validation_error', m.srv_git_no_files());
    assertSeenDescribesPaths(input.paths, input.seen);
    return this.d.locks.run(projectId, async () => {
      const { cwd, worktree } = await this.scopeFolder(project, input.scope);
      const workItemId = worktree?.workItemId ?? null;
      this.assertNoOpenRun(input.scope, workItemId);
      // A commit in the middle of a merge, cherry-pick, revert or rebase would become part of it
      // (merge resolution in a task worktree belongs to the orchestrator); git refuses most anyway.
      const busy = await operationInProgress(cwd);
      if (busy) throw new DomainError('conflict', busy, { scope: input.scope });
      // Read as the page reads it, filters off; the commit itself runs them (see below). A status
      // cut short misses changes, and the checks below need every one (a change under a path).
      const read = await this.status(cwd, await filtersOff(cwd));
      if (read.incomplete) throw new DomainError('conflict', m.srv_git_status_cut(), { scope: input.scope });
      const status = read.files;
      const unmerged = status.filter((c) => UNMERGED.has(c.status)).map((c) => c.path);
      if (unmerged.length > 0) throw new DomainError('conflict', m.srv_git_unresolved_conflicts(), { scope: input.scope, paths: unmerged.slice(0, 50) });
      const entries = selectedChanges(status, input.paths, input.seen);
      assertNothingElseNamed(status, entries);
      await assertNoFolders(cwd, entries);
      await assertRemovedPathsEmpty(cwd, status, entries);
      const identity = await this.readIdentity(cwd);
      if (!identity) throw new DomainError('conflict', m.srv_git_identity_missing(), { scope: input.scope });

      // `commit --only` commits each path as it is in the folder, staged or not (and a deletion or a
      // rename's old path from HEAD); only an untracked file has to be added first. Nothing else
      // is staged, so a commit that fails leaves a half-staged file as it was. The repository's
      // filters run on these two (git-lfs must keep working for a person's own commit); hooks and
      // fsmonitor do not (git.ts).
      const untracked = entries.filter((e) => e.status === '??').map((e) => e.path);
      if (untracked.length > 0) await git(cwd, ['--literal-pathspecs', ...SAFE_COMMIT_CONFIG, 'add', '--', ...untracked], { ownerContentFilters: true });
      const trailers = [...(workItemId ? [`Orqestria-Work-Item: ${workItemId}`] : []), `Orqestria-Actor: ${identity.name}`].join('\n');
      try {
        await git(cwd, [
          '--literal-pathspecs',
          ...SAFE_COMMIT_CONFIG,
          'commit', '--quiet', '--no-verify', '--only',
          '-m', message,
          '-m', trailers,
          '--', ...commitPaths(entries),
        ], { ownerContentFilters: true });
      } catch (error) {
        // A commit that fails leaves the index as it was: the files staged for it are untracked
        // again, so the status (and what the person saw) still holds for a retry.
        if (untracked.length > 0) await git(cwd, ['--literal-pathspecs', ...SAFE_COMMIT_CONFIG, 'reset', '-q', '--', ...untracked], { allowFailure: true });
        throw error;
      }
      const sha = await gitText(cwd, ['rev-parse', 'HEAD']);
      this.d.events.append({ projectId, type: 'git.committed', payload: { scope: input.scope, workItemId, sha, files: entries.length }, actor });
      return { sha, files: entries.length };
    });
  }

  private taskEnded(workItemId: string): boolean {
    const state = this.d.db.prepare('SELECT state FROM work_items WHERE id = ?').get(workItemId) as { state: string } | undefined;
    return state?.state === 'cancelled' || state?.state === 'done';
  }

  /** Refuses a write in a task worktree while its work item has an open run. */
  private assertNoOpenRun(scope: string, workItemId: string | null): void {
    if (!workItemId) return;
    const activity = this.attribution.activity(workItemId);
    if (activity.runState === null) return;
    const refusal = activity.runState === 'active' && activity.agent ? m.srv_git_agent_working({ agent: activity.agent.name }) : OPEN_RUN_REFUSAL[activity.runState]();
    throw new DomainError('conflict', refusal, { scope, workItemId, runState: activity.runState });
  }

  /**
   * Puts away what a task worktree has uncommitted, for a person or the lead who set that work aside.
   * Only in a task worktree (the project folder is the person's own), never while its work item has an
   * open run, and only while the folder holds exactly what was `seen`. The changes, untracked files
   * included, are kept as a stash commit under refs/orqestria/discarded/<work item>, so they can be
   * brought back with `git stash apply <ref>`.
   */
  async discard(projectId: string, input: { scope: string; seen: FileChange[] }, actor: string): Promise<{ ref: string; files: number }> {
    const project = this.d.projects.get(projectId);
    if (input.scope === 'checkout') throw new DomainError('validation_error', m.srv_git_discard_checkout());
    return this.d.locks.run(projectId, async () => {
      const { cwd, worktree } = await this.scopeFolder(project, input.scope);
      const workItemId = worktree!.workItemId;
      this.assertNoOpenRun(input.scope, workItemId);
      const busy = await operationInProgress(cwd);
      if (busy) throw new DomainError('conflict', busy, { scope: input.scope });
      const read = await this.status(cwd, await filtersOff(cwd));
      if (read.incomplete) throw new DomainError('conflict', m.srv_git_status_cut(), { scope: input.scope });
      const key = (c: FileChange) => `${c.status}\0${c.path}\0${c.from ?? ''}`;
      const now = read.files.map(key).sort().join('\n');
      if (!read.files.length || now !== input.seen.map(key).sort().join('\n')) throw new DomainError('conflict', m.srv_git_discard_moved_on(), { scope: input.scope });
      // The stash message stays in the repository, so it is not translated.
      const stashed = await git(cwd, [...SAFE_COMMIT_CONFIG, 'stash', 'push', '--include-untracked', '--quiet', '-m', `Orqestria: discarded leftovers of ${workItemId}`], { allowFailure: true });
      if (stashed.exitCode !== 0) throw new DomainError('git_error', m.srv_git_discard_failed({ reason: gitFailureDetail(stashed) }), { scope: input.scope });
      const sha = await gitText(cwd, ['rev-parse', 'refs/stash']);
      // shortcut: one ref per work item, a later discard of the same task replaces it; add a date to the name if that happens.
      const ref = `refs/orqestria/discarded/${workItemId}`;
      await git(cwd, ['update-ref', ref, sha]);
      await git(cwd, ['stash', 'drop', '--quiet', 'stash@{0}']);
      this.d.events.append({ projectId, type: 'git.discarded', payload: { scope: input.scope, workItemId, ref, sha, files: read.files.length }, actor });
      return { ref, files: read.files.length };
    });
  }

  /** Pushes the project checkout's current branch to its configured upstream. */
  async push(projectId: string, actor: string): Promise<SyncState> {
    const project = this.d.projects.get(projectId);
    return this.d.locks.run(projectId, async () => {
      const state = await this.syncState(project.repoPath);
      if (!state.branch) throw new DomainError('conflict', m.srv_git_push_detached());
      if (!state.upstream) throw new DomainError('conflict', m.srv_git_push_no_upstream({ branch: state.branch }), { branch: state.branch });
      const result = this.d.remoteOperation
        ? await this.d.remoteOperation(projectId, 'push', (args, options) => git(project.repoPath, args, { ...options, allowFailure: true, timeoutMs: REMOTE_TIMEOUT_MS }))
        : await git(project.repoPath, ['push'], { allowFailure: true, timeoutMs: REMOTE_TIMEOUT_MS });
      if (result.exitCode !== 0) {
        throw new DomainError('git_error', m.srv_git_push_failed({ upstream: state.upstream, detail: gitFailureDetail(result) }), {
          branch: state.branch,
          upstream: state.upstream,
          exitCode: result.exitCode,
        });
      }
      const next = await this.syncState(project.repoPath);
      this.d.events.append({ projectId, type: 'git.pushed', payload: { branch: state.branch, upstream: state.upstream }, actor });
      return next;
    });
  }

  /** Fast-forwards the project checkout's current branch from its configured upstream (`git pull --ff-only --no-rebase`). */
  async pull(projectId: string, actor: string): Promise<SyncState> {
    const project = this.d.projects.get(projectId);
    return this.d.locks.run(projectId, async () => {
      const state = await this.syncState(project.repoPath);
      if (!state.branch) throw new DomainError('conflict', m.srv_git_pull_detached());
      if (!state.upstream) throw new DomainError('conflict', m.srv_git_pull_no_upstream({ branch: state.branch }), { branch: state.branch });
      const busy = await operationInProgress(project.repoPath);
      if (busy) throw new DomainError('conflict', busy, { scope: 'checkout' });
      const result = this.d.remoteOperation
        ? await this.d.remoteOperation(projectId, 'pull', (args, options) => git(project.repoPath, args, { ...options, allowFailure: true, timeoutMs: REMOTE_TIMEOUT_MS }))
        : await git(project.repoPath, ['pull', '--ff-only', '--no-rebase'], { allowFailure: true, timeoutMs: REMOTE_TIMEOUT_MS });
      if (result.exitCode !== 0) {
        throw new DomainError('git_error', m.srv_git_pull_failed({ upstream: state.upstream, detail: gitFailureDetail(result) }), {
          branch: state.branch,
          upstream: state.upstream,
          exitCode: result.exitCode,
        });
      }
      const next = await this.syncState(project.repoPath);
      this.d.events.append({ projectId, type: 'git.pulled', payload: { branch: state.branch, upstream: state.upstream }, actor });
      return next;
    });
  }

  development(projectId: string, workItemId: string): DevelopmentCard {
    this.d.projects.get(projectId);
    if (!this.ownItems(projectId, [workItemId]).has(workItemId)) throw new DomainError('not_found', m.srv_work_work_item_not_found(), { workItemId });
    return { ...this.attribution.card(workItemId), live: new GoLiveStore(this.d.db).liveIds(projectId).has(workItemId) };
  }

  /** The developments that wrote a document and those built on it, from the document's own project only. */
  documentDevelopments(documentId: string): ReturnType<GitAttribution['documentDevelopments']> {
    const document = this.d.db.prepare('SELECT project_id AS projectId FROM knowledge_documents WHERE id = ?').get(documentId) as { projectId: string } | undefined;
    if (!document) throw new DomainError('not_found', m.srv_core_document_not_found(), { documentId });
    const { wrote, usedBy } = this.attribution.documentDevelopments(documentId);
    const own = this.ownItems(document.projectId, [...wrote, ...usedBy].map((d) => d.workItemId));
    return { wrote: wrote.filter((d) => own.has(d.workItemId)), usedBy: usedBy.filter((d) => own.has(d.workItemId)) };
  }

  // ------------------------------------------------------------------ internals

  /**
   * The tips a "Load more" passes back: commit ids only, at most 5000. A tip that no longer names
   * a commit is dropped, so the page still loads.
   */
  private async liveTips(repoPath: string, tips: string[]): Promise<string[]> {
    if (tips.length > MAX_GRAPH_TIPS) throw new DomainError('validation_error', m.srv_git_too_many_tips({ max: MAX_GRAPH_TIPS }), { tips: tips.length });
    return existingCommits(repoPath, [...new Set(tips)]);
  }

  /**
   * HEAD of the project checkout and of each active task worktree, from one `git worktree list`.
   * The checkout comes first: a project is a repository's own folder, never a linked worktree.
   */
  private async heads(project: Project): Promise<{ tips: string[]; truncated: boolean }> {
    const active = new Set((await this.activeWorktrees(project.id)).map((w) => w.path));
    const { stdout, truncated } = await git(project.repoPath, ['worktree', 'list', '--porcelain']);
    const listed = parseWorktreeList(stdout);
    if (truncated) listed.pop();
    const tips = listed.filter((entry, i) => (i === 0 || active.has(entry.path)) && !entry.prunable)
      .flatMap((entry) => (entry.head !== null && !/^0+$/.test(entry.head) ? [entry.head] : [])); // all zeros: no commit yet
    return { tips, truncated };
  }

  /** Local branch tips by name, and the branches whose tip is reachable from the default branch. */
  private async branches(project: Project) {
    const [{ refs: bySha, truncated }, merged] = await Promise.all([
      readRefSnapshot(project.repoPath),
      // Batched `merge-base --is-ancestor <tip> <default>` for every branch; fails when the default branch is gone.
      git(project.repoPath, ['for-each-ref', `--merged=refs/heads/${project.defaultBranch}`, '--format=%(refname:lstrip=2)', 'refs/heads'], { allowFailure: true }),
    ]);
    const tips = new Map<string, string>();
    for (const [sha, names] of bySha) for (const name of names) tips.set(name, sha);
    const integrated = new Set(merged.exitCode === 0 ? merged.stdout.split('\n').filter(Boolean) : []);
    return { tips, bySha, integrated, truncated: truncated || merged.truncated,
      complete: !truncated && !merged.truncated && (merged.exitCode === 0 || tips.size === 0) };
  }

  /** Every local branch by name, a task branch with its work item and that item's titles (one query). */
  private branchHeads(projectId: string, tips: Map<string, string>, worktrees: Worktree[]): BranchHead[] {
    const itemOf = new Map(worktrees.map((w) => [w.branch, w.workItemId]));
    const ids = [...new Set([...tips.keys()].flatMap((name) => itemOf.get(name) ?? []))];
    const titles = new Map((this.d.db.prepare(`
      SELECT w.id, w.title, p.title AS parentTitle FROM work_items w LEFT JOIN work_items p ON p.id = w.parent_id
      WHERE w.project_id = ? AND w.id IN (SELECT value FROM json_each(?))
    `).all(projectId, JSON.stringify(ids)) as Array<{ id: string; title: string; parentTitle: string | null }>).map((r) => [r.id, r]));
    return [...tips].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, sha]) => {
      const workItemId = itemOf.get(name) ?? null;
      const item = workItemId === null ? undefined : titles.get(workItemId);
      return { name, sha, workItemId, title: item?.title ?? null, parentTitle: item?.parentTitle ?? null };
    });
  }

  /** The project checkout's branch, its upstream, and how many commits it is ahead and behind. */
  private async syncState(repoPath: string): Promise<SyncState> {
    const branch = (await git(repoPath, ['branch', '--show-current'], { allowFailure: true })).stdout.trim() || null;
    if (!branch) return { branch: null, upstream: null, ahead: 0, behind: 0 };
    const line = (await git(repoPath, ['for-each-ref', '--format=%(upstream:short)\t%(upstream:track,nobracket)', `refs/heads/${branch}`], { allowFailure: true })).stdout.trim();
    const [upstream = '', track = ''] = line.split('\t');
    if (!upstream || track === 'gone') return { branch, upstream: null, ahead: 0, behind: 0 };
    const ahead = Number(/ahead (\d+)/.exec(track)?.[1] ?? 0);
    const behind = Number(/behind (\d+)/.exec(track)?.[1] ?? 0);
    return { branch, upstream, ahead, behind };
  }

  /** The project's active task worktrees whose folder exists, oldest first. */
  private async activeWorktrees(projectId: string): Promise<Worktree[]> {
    const active = this.d.worktrees.list(projectId).filter((w) => w.status === 'active');
    const present = await Promise.all(active.map((w) => isDirectory(w.path)));
    return active.filter((_, i) => present[i]);
  }

  /** The folder of a scope: the project checkout, or an active task worktree of this project (with that worktree). */
  private async scopeFolder(project: Project, scope: string): Promise<{ cwd: string; worktree: Worktree | null }> {
    if (!scope) throw new DomainError('validation_error', m.srv_git_scope_invalid());
    if (scope === 'checkout') return { cwd: project.repoPath, worktree: null };
    const worktree = this.d.worktrees.list(project.id).find((w) => w.id === scope && w.status === 'active');
    if (!worktree || !(await isDirectory(worktree.path))) throw new DomainError('not_found', m.srv_git_worktree_not_found(), { worktreeId: scope });
    return { cwd: worktree.path, worktree };
  }

  private async ownedWorktreeFolder(project: Project, scope: string): Promise<OwnedWorktreeFolder> {
    const { cwd, worktree } = await this.scopeFolder(project, scope);
    if (!worktree || !(await isFolder(cwd))) throw new DomainError('not_found', m.srv_git_worktree_not_found());
    return { cwd, worktree, head: await worktreeHead(cwd, worktree) };
  }

  /** Changed files, HEAD, branch (null when detached) and merge state of a checkout or worktree folder: three gits. */
  private async folderState(cwd: string): Promise<Pick<WorkingChanges, 'branch' | 'head' | 'files' | 'mergeInProgress' | 'incomplete'>> {
    const [config, merging] = await Promise.all([filtersOff(cwd), mergeInProgress(cwd)]);
    const { head, branch, files, incomplete } = await this.status(cwd, config);
    return { branch, head, files, mergeInProgress: merging, incomplete };
  }

  /**
   * A folder's status, with HEAD and its branch; `config` is its `filtersOff`, so git runs no
   * filter of the repository on the files. A submodule counts as changed when its checked-out
   * commit is (what a commit here takes), not for changes inside it: telling those would run git,
   * and the submodule's own filters, in it. `incomplete` when git printed more than is read.
   */
  private async status(cwd: string, config: GitConfig): Promise<FolderStatus & { incomplete: boolean }> {
    const args = ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--ignore-submodules=dirty'];
    const { stdout, truncated } = await git(cwd, args, { config, ...(this.d.statusMaxBytes === undefined ? {} : { maxBytes: this.d.statusMaxBytes }) });
    return { ...parseFolderStatus(stdout), incomplete: truncated };
  }

  /** A malformed commit id is invalid; one that names no commit of the repository is not found. */
  private async assertCommit(repoPath: string, sha: string): Promise<void> {
    if (!SHA.test(sha)) throw new DomainError('validation_error', m.srv_core_not_a_commit_id(), { sha });
    if (!(await isCommit(repoPath, sha))) throw new DomainError('not_found', m.srv_git_commit_not_found(), { sha });
  }

  /** The ids among `workItemIds` of work items of the project. */
  private ownItems(projectId: string, workItemIds: string[]): Set<string> {
    const rows = this.d.db.prepare('SELECT id FROM work_items WHERE project_id = ? AND id IN (SELECT value FROM json_each(?))')
      .all(projectId, JSON.stringify(workItemIds)) as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  }
}

/** A git failure in one folder leaves that folder out; anything else is still an error. */
function unreadable(error: unknown): null {
  if (repositoryUnreadable(error)) return null;
  throw error;
}

/** The `fatal:` or `error:` line of a failed git command, skipping `hint:` advice lines. */
function gitFailureDetail(result: GitResult): string {
  const lines = result.stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const named = lines.find((line) => /^(fatal|error|! \[rejected\]):/.test(line)) ?? lines.find((line) => !line.startsWith('hint:'));
  return (named ?? lines.at(-1) ?? m.srv_core_git_unknown_error()).replace(/^(fatal|error):\s*/, '');
}

function assertPath(path: string): void {
  if (!path || path.length > 4096 || path.includes('\0')) throw new DomainError('validation_error', m.srv_git_path_invalid());
}

/**
 * The status entries a person selected. A path must be one the status lists, exactly: nothing
 * outside the folder, no pattern, no folder of changed files. A rename may also be named by its
 * old path. A path that names two entries (a file removed from git and back in the folder) is
 * refused: the commit could not tell them apart.
 *
 * Each entry must still be what the person saw (`seen`): an untracked new file staged meanwhile
 * as a rename would take the old path's deletion along, which the person may have left out.
 */
function selectedChanges(status: FileChange[], paths: string[], seen: FileChange[]): FileChange[] {
  const byPath = groupBy(status, (c) => c.path);
  const bySource = groupBy(status, (c) => c.from);
  const selected = new Set<FileChange>();
  for (const path of paths) {
    const named = byPath.get(path) ?? bySource.get(path) ?? [];
    const [entry] = named;
    if (!entry) throw new DomainError('validation_error', m.srv_git_path_not_changed(), { path });
    if (named.length > 1) throw new DomainError('validation_error', m.srv_git_path_twice({ path }), { path });
    if (entry.status === 'AD') throw new DomainError('validation_error', m.srv_git_path_added_deleted({ path }), { path });
    const looked = seen.find((c) => c.path === path) ?? seen.find((c) => c.from === path);
    if (!looked) throw new DomainError('validation_error', m.srv_git_path_not_seen({ path }), { path });
    if (looked.status !== entry.status || looked.path !== entry.path || (looked.from ?? null) !== (entry.from ?? null)) {
      throw new DomainError('conflict', m.srv_git_path_moved_on({ path }), { path, seen: looked, now: entry });
    }
    selected.add(entry);
  }
  return [...selected];
}

/**
 * `seen` describes the selected files, each once: an entry for a file the request does not commit,
 * or the same entry twice, is a request the page never sends.
 */
function assertSeenDescribesPaths(paths: string[], seen: FileChange[]): void {
  const selected = new Set(paths);
  const described = new Set<string>();
  for (const change of seen) {
    const key = JSON.stringify([change.status, change.path, change.from ?? null]);
    if (described.has(key)) throw new DomainError('validation_error', m.srv_git_seen_twice({ path: change.path }), { path: change.path });
    described.add(key);
    if (!selected.has(change.path) && !(change.from !== undefined && selected.has(change.from))) {
      throw new DomainError('validation_error', m.srv_git_seen_extra({ path: change.path }), { path: change.path });
    }
  }
}

function groupBy(status: FileChange[], key: (c: FileChange) => string | undefined): Map<string, FileChange[]> {
  const groups = new Map<string, FileChange[]>();
  for (const change of status) {
    const k = key(change);
    if (k !== undefined) groups.set(k, [...(groups.get(k) ?? []), change]);
  }
  return groups;
}

/** The paths a change removes: a deleted file, and the old path of a rename. */
function removedPaths(change: FileChange): string[] {
  return [
    ...(change.status.includes('D') ? [change.path] : []),
    ...(change.status.includes('R') && change.from !== undefined ? [change.from] : []),
  ];
}

/**
 * `commit --only` commits a path as it is in the folder, whatever the status says: a file at a
 * path the change removes would be committed instead of the removal, even an ignored one that git
 * does not list (a secret taken out of git). Such a path must be empty, unless the selection
 * commits a new file there on purpose.
 */
async function assertRemovedPathsEmpty(cwd: string, status: FileChange[], entries: FileChange[]): Promise<void> {
  for (const entry of entries) {
    for (const path of removedPaths(entry)) {
      const occupant = status.find((c) => c.path === path && c !== entry);
      if (occupant && entries.includes(occupant)) continue;
      if (!(await exists(join(cwd, path)))) continue;
      if (occupant) throw new DomainError('validation_error', m.srv_git_path_also_committed({ path }), { path });
      throw new DomainError('conflict', m.srv_git_path_back({ path }), { path });
    }
  }
}

/**
 * git reads a path as everything under it (a folder's files), and adding a file in the index
 * replaces a file at a folder of its path: committing `p` would also commit a deleted `p/x`, and
 * committing a new `q/a` the deletion of the file `q`. So no change the person left out may lie
 * under a path the commit names, or over one.
 */
function assertNothingElseNamed(status: FileChange[], entries: FileChange[]): void {
  const selected = new Set(entries);
  const named = new Set(commitPaths(entries).map(withoutSlash));
  const folders = new Set([...named].flatMap(foldersOf));
  for (const change of status) {
    if (selected.has(change)) continue;
    for (const path of [change.path, change.from]) {
      if (path === undefined) continue;
      const own = withoutSlash(path);
      if (folders.has(own) || foldersOf(own).some((folder) => named.has(folder))) {
        throw new DomainError('validation_error', m.srv_git_path_also_committed({ path: change.path }), { path: change.path });
      }
    }
  }
}

/** The folders a path is in: "a/b/c" is in "a" and "a/b". */
function foldersOf(path: string): string[] {
  const parts = path.split('/');
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/'));
}

/** A nested repository is listed with a slash at the end ("nested/"). */
const withoutSlash = (path: string) => path.replace(/\/$/, '');

/**
 * A selected path that is a folder on disk would commit what lies in it. Only a repository of its
 * own (a submodule, or a repository nested in the folder) is committed, and git commits it as the
 * commit it has checked out.
 */
async function assertNoFolders(cwd: string, entries: FileChange[]): Promise<void> {
  for (const entry of entries) {
    if (removedPaths(entry).includes(entry.path)) continue; // a removal: assertRemovedPathsEmpty
    const path = join(cwd, entry.path);
    if ((await isFolder(path)) && !(await exists(join(path, '.git')))) {
      throw new DomainError('validation_error', m.srv_git_path_is_folder({ path: entry.path }), { path: entry.path });
    }
  }
}

/** What a commit of these entries names: each path, and the old path of a rename (a copy's source stays as it is). */
function commitPaths(entries: FileChange[]): string[] {
  return [...new Set(entries.flatMap((e) => [e.path, ...removedPaths(e)]))];
}

/** Obtain the object of the recorded branch and its checkout marker from the same ref record. */
async function worktreeHead(cwd: string, worktree: Worktree): Promise<string> {
  const ref = `refs/heads/${worktree.branch}`;
  const { stdout } = await git(cwd, ['for-each-ref', '--format=%(HEAD)%09%(objectname)%09%(refname)', ref]);
  const [marker, head, name] = stdout.trimEnd().split('	');
  if (marker !== '*' || name !== ref || !head || !SHA.test(head)) throw new DomainError('not_found', m.srv_git_worktree_not_found());
  return head;
}

async function assertWorktreeHead({ cwd, worktree, head }: OwnedWorktreeFolder): Promise<void> {
  if (await worktreeHead(cwd, worktree) !== head) throw new DomainError('conflict', m.srv_application_snapshot_changed());
}

async function mergeInProgress(cwd: string): Promise<boolean> {
  return (await git(cwd, ['rev-parse', '--quiet', '--verify', 'MERGE_HEAD'], { allowFailure: true })).exitCode === 0;
}

/** Why a commit must wait for the git operation half done in a folder ("A merge is in progress here…"); null when none. */
async function operationInProgress(cwd: string): Promise<LocalizedString | null> {
  if (await mergeInProgress(cwd)) return m.srv_git_merge_in_progress();
  // A linked worktree keeps these in its own git dir, which --git-path resolves.
  const { stdout } = await git(cwd, ['rev-parse', ...OPERATIONS.flatMap((o) => ['--git-path', o.file])]);
  const paths = stdout.split('\n');
  for (const [i, operation] of OPERATIONS.entries()) {
    const path = paths[i];
    if (path && (await exists(resolve(cwd, path)))) return operation.refusal();
  }
  return null;
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, () => false);
}

/** A folder itself, not a link to one. */
async function isFolder(path: string): Promise<boolean> {
  return lstat(path).then((s) => s.isDirectory(), () => false);
}

/** The identity git commits with in `cwd`: its `user.name` and `user.email`, both required. */
async function configuredIdentity(cwd: string): Promise<GitIdentity | null> {
  const [name, email] = await Promise.all(['user.name', 'user.email'].map(async (key) => (await git(cwd, ['config', '--get', key], { allowFailure: true })).stdout.trim()));
  return name && email ? { name, email } : null;
}

/** `work` for each item, at most `limit` at a time; the results in the items' order. */
export async function inPool<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then((s) => s.isDirectory(), () => false);
}

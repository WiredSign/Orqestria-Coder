/**
 * What several agents leave behind in a project's repository (Roadmap design §9.1, C28, C29): local
 * branches with commits that are not in the default branch, and folders of the repository with
 * uncommitted changes, each with whose it is. Orqestria's own work is named by its work item and the
 * agents that ran on it; another tool by the folder of its worktree (Claude Code, Codex); the project
 * checkout by "not an Orqestria agent", since Orqestria's agents write only in their own worktrees.
 * Work still being done is left out. Git runs read-only, at most once a minute per project.
 */
import { realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../db.ts';
import { git, parseWorktreeList, type WorktreeListEntry } from '../git.ts';
import { parseFolderStatus } from '../gitLog.ts';
import type { ProjectRegistry } from '../projects.ts';
import { claimsOf, isProduct } from './coverage.ts';
import type { RoadmapStore } from './store.ts';

export type LeftoverOwner = 'orqestria' | 'claude-code' | 'codex' | 'person_or_tool' | 'unknown';
export type LeftoverReason = 'done' | 'cancelled' | 'failed' | 'archived' | 'blocked' | 'no_work_item' | 'other';
export interface LeftoverWork {
  id: string;
  title: string;
  state: string;
  conversationId: string | null;
  /** Why its last run ended: what the person wrote when stopping it, or what it is blocked on; null when none was recorded. */
  why: string | null;
}

export interface UnmergedBranch {
  branch: string;
  /** Commits on the branch that the default branch lacks. */
  ahead: number;
  lastCommitAt: string;
  lastAuthor: string;
  worktreePath: string | null;
  workItem: LeftoverWork | null;
  agents: string[];
  owner: LeftoverOwner;
  reason: LeftoverReason;
}

export interface UncommittedPlace {
  path: string;
  scope: 'checkout' | 'worktree';
  branch: string | null;
  files: number;
  /** Git printed more than is read: there are at least `files`. */
  incomplete: boolean;
  newestAt: string | null;
  workItem: LeftoverWork | null;
  agents: string[];
  owner: LeftoverOwner;
}

/** Product files the default branch changed since the Roadmap began that no live part has as a source (coverage.ts). */
export interface UnmappedFiles {
  files: string[];
  total: number;
}

export interface Leftovers {
  branches: UnmergedBranch[];
  uncommitted: UncommittedPlace[];
  unmapped: UnmappedFiles;
  checkedAt: string;
}

const MAX_BRANCHES = 50;
const MAX_STATS = 200;
const MAX_UNMAPPED = 50;
const CACHE_MS = 60_000;
const IN_PROGRESS_STATES = new Set(['running', 'validating', 'waiting_approval']);

interface WorktreeRow { path: string; branch: string; work_item_id: string; title: string; state: string; archived_at: string | null; chat_conversation_id: string | null; open_run: number; why: string | null }

export class RoadmapLeftovers {
  private readonly cache = new Map<string, { at: number; value: Leftovers }>();
  private readonly inFlight = new Map<string, Promise<Leftovers>>();
  private readonly d: { db: Db; projects: ProjectRegistry; roadmap?: RoadmapStore; now?: () => number; statusMaxBytes?: number };

  constructor(d: { db: Db; projects: ProjectRegistry; roadmap?: RoadmapStore; now?: () => number; statusMaxBytes?: number }) {
    this.d = d;
  }

  /** The last answer computed for the project, without running git; null before the first. */
  cached(projectId: string): Leftovers | null {
    return this.cache.get(projectId)?.value ?? null;
  }

  async get(projectId: string, opts: { maxAgeMs?: number } = {}): Promise<Leftovers> {
    const clock = this.d.now?.() ?? Date.now();
    const hit = this.cache.get(projectId);
    if (hit && clock - hit.at < (opts.maxAgeMs ?? CACHE_MS)) return hit.value;
    const pending = this.inFlight.get(projectId);
    if (pending) return pending;
    const request = this.compute(projectId, clock).then((value) => {
      this.cache.set(projectId, { at: clock, value });
      return value;
    });
    this.inFlight.set(projectId, request);
    try {
      return await request;
    } finally {
      if (this.inFlight.get(projectId) === request) this.inFlight.delete(projectId);
    }
  }

  private async compute(projectId: string, clock: number): Promise<Leftovers> {
    const project = this.d.projects.get(projectId);
    const repo = project.repoPath;
    const ours = this.orqestriaWorktrees(projectId);
    const byBranch = new Map(ours.map((w) => [w.branch, w]));
    const byPath = new Map(ours.map((w) => [real(w.path), w]));
    const list = parseWorktreeList((await git(repo, ['worktree', 'list', '--porcelain'])).stdout).filter((w) => !w.bare && !w.prunable);
    const pathOfBranch = new Map(list.filter((w) => w.branch).map((w) => [w.branch!.replace(/^refs\/heads\//, ''), w.path]));

    const branches: UnmergedBranch[] = [];
    const listed = await git(repo, ['branch', '--no-merged', project.defaultBranch, '--sort=-committerdate', '--format=%(refname:short)%09%(committerdate:iso-strict)%09%(authorname)'], { allowFailure: true });
    for (const line of listed.stdout.split('\n')) {
      if (branches.length >= MAX_BRANCHES) break;
      const [branch, lastCommitAt, lastAuthor] = line.split('\t');
      if (!branch || branch === project.defaultBranch) continue;
      const row = byBranch.get(branch);
      if (row && inProgress(row)) continue;
      const worktreePath = pathOfBranch.get(branch) ?? null;
      const ahead = Number((await git(repo, ['rev-list', '--count', `${project.defaultBranch}..${branch}`], { allowFailure: true })).stdout.trim()) || 0;
      branches.push({
        branch,
        ahead,
        lastCommitAt: lastCommitAt ?? '',
        lastAuthor: lastAuthor ?? '',
        worktreePath,
        workItem: row ? work(row) : null,
        agents: row ? this.agentsOf(row.work_item_id) : [],
        owner: row ? 'orqestria' : toolOf(worktreePath, branch),
        reason: row ? reasonOf(row) : 'no_work_item',
      });
    }

    const checkout = real(repo);
    const uncommitted: UncommittedPlace[] = [];
    for (const entry of list) {
      const path = real(entry.path);
      const row = byPath.get(path);
      if (row && inProgress(row)) continue;
      const place = await this.status(entry);
      if (!place.files) continue;
      const scope = path === checkout ? 'checkout' : 'worktree';
      uncommitted.push({
        path: entry.path,
        scope,
        branch: place.branch,
        files: place.files,
        incomplete: place.incomplete,
        newestAt: place.newestAt,
        workItem: row ? work(row) : null,
        agents: row ? this.agentsOf(row.work_item_id) : [],
        owner: row ? 'orqestria' : scope === 'checkout' ? 'person_or_tool' : toolOf(entry.path, place.branch ?? ''),
      });
    }
    return { branches, uncommitted, unmapped: await this.unmapped(projectId, repo, project.defaultBranch), checkedAt: new Date(clock).toISOString() };
  }

  /** What reached the default branch since the Roadmap's first part, outside any part: also work done without Orqestria. */
  private async unmapped(projectId: string, repo: string, branch: string): Promise<UnmappedFiles> {
    const since = (this.d.db.prepare('SELECT MIN(created_at) AS at FROM roadmap_items WHERE project_id = ?').get(projectId) as { at: string | null } | undefined)?.at;
    if (!this.d.roadmap || !since) return { files: [], total: 0 };
    const owned = claimsOf(this.d.roadmap.items(projectId).flatMap((item) => item.sources.flatMap((source) => (source.kind === 'code' ? [source.path] : []))));
    const ref = `refs/heads/${branch}`;
    const touched = await git(repo, ['log', '--no-renames', '--name-only', '--format=', `--since=${since.slice(0, 19)}Z`, ref, '--'], { allowFailure: true });
    const candidates = [...new Set(touched.stdout.split('\n').filter(Boolean))].filter((path) => isProduct(path) && !owned(path)).slice(0, 2000);
    if (!candidates.length) return { files: [], total: 0 };
    const present = await git(repo, ['ls-tree', '-r', '-z', '--name-only', ref, '--', ...candidates], { allowFailure: true });
    const files = present.stdout.split('\0').filter(Boolean).sort();
    return { files: files.slice(0, MAX_UNMAPPED), total: files.length };
  }

  private async status(entry: WorktreeListEntry): Promise<{ branch: string | null; files: number; incomplete: boolean; newestAt: string | null }> {
    const args = ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--ignore-submodules=dirty'];
    const result = await git(entry.path, args, { allowFailure: true, ...(this.d.statusMaxBytes === undefined ? {} : { maxBytes: this.d.statusMaxBytes }) });
    const status = parseFolderStatus(result.stdout);
    let newest = 0;
    for (const file of status.files.slice(0, MAX_STATS)) {
      try {
        newest = Math.max(newest, statSync(join(entry.path, file.path)).mtimeMs);
      } catch {
        // deleted or unreadable: it has no time of its own
      }
    }
    return { branch: status.branch, files: status.files.length, incomplete: result.truncated, newestAt: newest ? new Date(newest).toISOString() : null };
  }

  private orqestriaWorktrees(projectId: string): WorktreeRow[] {
    return this.d.db.prepare(`
      SELECT t.path, t.branch, t.work_item_id, w.title, w.state, w.archived_at, w.chat_conversation_id,
        EXISTS (SELECT 1 FROM runs r WHERE r.work_item_id = w.id AND r.state IN ('active', 'waiting_approval', 'paused')) AS open_run,
        (SELECT CASE r.state WHEN 'cancelled' THEN (SELECT json_extract(e.payload, '$.reason') FROM events e
            WHERE e.project_id = t.project_id AND e.type = 'run.cancelled' AND json_extract(e.payload, '$.runId') = r.id ORDER BY e.id DESC LIMIT 1)
          ELSE r.blocked_reason END FROM runs r WHERE r.work_item_id = w.id ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1) AS why
      FROM worktrees t JOIN work_items w ON w.id = t.work_item_id
      WHERE t.project_id = ? AND t.status != 'removed'
    `).all(projectId) as unknown as WorktreeRow[];
  }

  /** The agents that ran on a work item, lead or reviewer, by name. */
  private agentsOf(workItemId: string): string[] {
    const rows = this.d.db.prepare(`
      SELECT a.name, MIN(e.started_at) AS first FROM executions e JOIN runs r ON r.id = e.run_id JOIN agents a ON a.id = e.agent_id
      WHERE r.work_item_id = ? GROUP BY a.id ORDER BY first
    `).all(workItemId) as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }
}

function inProgress(row: WorktreeRow): boolean {
  return row.archived_at === null && (row.open_run === 1 || IN_PROGRESS_STATES.has(row.state));
}

function work(row: WorktreeRow): LeftoverWork {
  return { id: row.work_item_id, title: row.title, state: row.state, conversationId: row.chat_conversation_id, why: row.why };
}

function reasonOf(row: WorktreeRow): LeftoverReason {
  if (row.archived_at) return 'archived';
  if (row.state === 'done' || row.state === 'cancelled' || row.state === 'failed' || row.state === 'blocked') return row.state;
  return 'other';
}

/**
 * The tool a worktree folder or branch name belongs to, when it is not Orqestria's. The innermost tool
 * folder decides: a repository may itself sit in another tool's worktree.
 */
function toolOf(path: string | null, branch: string): LeftoverOwner {
  const claude = path?.lastIndexOf('/.claude/worktrees/') ?? -1;
  const codex = path?.lastIndexOf('/.codex/worktrees/') ?? -1;
  if (claude >= 0 || codex >= 0) return claude > codex ? 'claude-code' : 'codex';
  if (branch.startsWith('claude/')) return 'claude-code';
  if (branch.startsWith('codex/')) return 'codex';
  return 'unknown';
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Project registry. A project is one Git repository (MASTER-PRD "Structure"); registering it
 * never modifies the repository, and archiving it never deletes anything.
 */
import { randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { m } from '@orqestria/i18n';
import type { RuntimeConfig } from './config.ts';
import { isUniqueViolation, now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import { git } from './git.ts';
import { assertAllowedLocation, isInside, realDirectory } from './paths.ts';
import { revokeProjectLead, type ProjectLeadPolicy } from './projectLead.ts';

export interface Project {
  id: string;
  name: string;
  repoPath: string;
  defaultBranch: string;
  priority: number;
  settings: Record<string, unknown>;
  status: 'active' | 'archived';
  createdAt: string;
  updatedAt: string;
}

/** A paused project (settings.pause): nothing in it starts or continues until the person resumes it. */
export interface ProjectPause {
  workItemIds: string[];
  at: string;
}

export function projectPause(project: Pick<Project, 'settings'>): ProjectPause | null {
  const pause = project.settings.pause as ProjectPause | undefined;
  return pause && Array.isArray(pause.workItemIds) ? pause : null;
}

interface ProjectRow {
  id: string;
  name: string;
  repo_path: string;
  default_branch: string;
  priority: number;
  settings: string;
  status: 'active' | 'archived';
  created_at: string;
  updated_at: string;
}

export interface RegisterProjectInput {
  repoPath: string;
  name?: string;
  priority?: number;
  settings?: Record<string, unknown>;
  /** The folder came with its own code (not made empty by Orqestria): its registration says so, and projectDiscovery.ts gets to know it. */
  existing?: boolean;
}

export class ProjectRegistry {
  private readonly db: Db;
  private readonly events: EventStore;
  private readonly config: RuntimeConfig;

  constructor(db: Db, events: EventStore, config: RuntimeConfig) {
    this.db = db;
    this.events = events;
    this.config = config;
  }

  /** Import defaults are committed before subscribers can scan an existing repository. */
  async registerExisting(input: RegisterProjectInput, actor: string, initialize?: (project: Project) => void): Promise<Project> {
    return this.register({
      ...input,
      existing: true,
      settings: { securityMode: 'monitor', errorTrackingMode: 'monitor', ...input.settings },
    }, actor, initialize);
  }

  /** The setup initializer is synchronous and commits with registration, before any event is published. */
  async register(input: RegisterProjectInput, actor: string, initialize?: (project: Project) => void): Promise<Project> {
    if (input.settings && Object.hasOwn(input.settings, 'projectLead')) {
      throw new DomainError('validation_error', m.srv_project_lead_use_policy_route());
    }
    if (input.settings && Object.hasOwn(input.settings, 'dynamicWorkflow')) {
      throw new DomainError('validation_error', m.srv_dynamic_use_settings_route());
    }
    const repoPath = await this.validateRepository(input.repoPath);
    const existing = this.db.prepare('SELECT * FROM projects WHERE repo_path = ?').get(repoPath) as ProjectRow | undefined;
    if (existing) throw new DomainError('conflict', m.srv_core_repository_registered(), { projectId: existing.id });

    const defaultBranch = await detectDefaultBranch(repoPath);
    const timestamp = now();
    const project: Project = {
      id: randomUUID(),
      name: input.name?.trim() || basename(repoPath),
      repoPath,
      defaultBranch,
      priority: input.priority ?? 0,
      settings: input.settings ?? {},
      status: 'active',
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    try {
      transaction(this.db, () => {
        this.db.prepare(`
          INSERT INTO projects (id, name, repo_path, default_branch, priority, settings, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
        `).run(project.id, project.name, repoPath, defaultBranch, project.priority, JSON.stringify(project.settings), timestamp, timestamp);
        this.events.append({
          projectId: project.id,
          type: 'project.registered',
          payload: { name: project.name, repoPath, defaultBranch, ...(input.existing ? { existing: true } : {}) },
          actor,
        });
        initialize?.(project);
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new DomainError('conflict', m.srv_core_repository_registered());
      throw error;
    }
    return this.get(project.id);
  }

  list(options: { includeArchived?: boolean } = {}): Project[] {
    const rows = options.includeArchived
      ? this.db.prepare('SELECT * FROM projects ORDER BY priority DESC, name').all()
      : this.db.prepare("SELECT * FROM projects WHERE status = 'active' ORDER BY priority DESC, name").all();
    return (rows as unknown as ProjectRow[]).map(toProject);
  }

  get(id: string): Project {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_core_project_not_found(), { projectId: id });
    return toProject(row);
  }

  update(id: string, patch: { name?: string; priority?: number; settings?: Record<string, unknown> }, actor: string): Project {
    return transaction(this.db, () => {
      const current = this.get(id);
      if (patch.settings && Object.hasOwn(patch.settings, 'projectLead')
        && JSON.stringify(patch.settings.projectLead) !== JSON.stringify(current.settings.projectLead)) {
        throw new DomainError('validation_error', m.srv_project_lead_use_policy_route());
      }
      if (patch.settings && Object.hasOwn(patch.settings, 'dynamicWorkflow')
        && JSON.stringify(patch.settings.dynamicWorkflow) !== JSON.stringify(current.settings.dynamicWorkflow)) {
        throw new DomainError('validation_error', m.srv_dynamic_use_settings_route());
      }
      const next = {
        name: patch.name?.trim() || current.name,
        priority: patch.priority ?? current.priority,
        // The pause and the project run have their own routes (setPause, projectRun.ts): a settings save from an older copy cannot change them.
        settings: patch.settings ? (({ pause: _pause, projectRun: _run, ...rest }: Record<string, unknown>): Record<string, unknown> => ({ ...rest, ...(Object.hasOwn(current.settings, 'projectRun') ? { projectRun: current.settings.projectRun } : {}), ...(Object.hasOwn(current.settings, 'projectLead') ? { projectLead: current.settings.projectLead } : {}), ...(Object.hasOwn(current.settings, 'dynamicWorkflow') ? { dynamicWorkflow: current.settings.dynamicWorkflow } : {}), ...(Object.hasOwn(current.settings, 'pause') ? { pause: current.settings.pause } : {}) }))(patch.settings) : current.settings,
      };
      this.db.prepare('UPDATE projects SET name = ?, priority = ?, settings = ?, updated_at = ? WHERE id = ?')
        .run(next.name, next.priority, JSON.stringify(next.settings), now(), id);
      const lead = next.settings.projectLead as ProjectLeadPolicy | undefined;
      if (lead?.agentId && Array.isArray(next.settings.inactiveAgentIds) && next.settings.inactiveAgentIds.includes(lead.agentId)) {
        revokeProjectLead(this.db, this.events, id, lead.agentId, actor);
      }
      this.events.append({ projectId: id, type: 'project.updated', payload: { changes: patch }, actor });
      return this.get(id);
    });
  }

  /**
   * The person's pause of the whole project (orchestrator pauseProject/resumeProject): `workItemIds`
   * are the runs the pause stopped, which resuming continues; null lifts the pause.
   */
  setPause(id: string, pause: ProjectPause | null, actor: string): Project {
    return transaction(this.db, () => {
      const { pause: _previous, ...settings } = this.get(id).settings;
      const next = pause ? { ...settings, pause } : settings;
      this.db.prepare('UPDATE projects SET settings = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), now(), id);
      this.events.append({ projectId: id, type: pause ? 'project.paused' : 'project.resumed', payload: pause ? { workItemIds: pause.workItemIds } : {}, actor });
      return this.get(id);
    });
  }

  /** Hides the project; its repository, worktrees and history stay untouched. */
  archive(id: string, actor: string): Project {
    return transaction(this.db, () => {
      const current = this.get(id);
      if (current.status === 'archived') return current;
      this.db.prepare("UPDATE projects SET status = 'archived', updated_at = ? WHERE id = ?").run(now(), id);
      this.events.append({ projectId: id, type: 'project.archived', payload: {}, actor });
      return this.get(id);
    });
  }

  /** The path must be the top level of a normal (non-linked) Git work tree outside forbidden roots. */
  private async validateRepository(input: string): Promise<string> {
    const path = await realDirectory(input);
    assertAllowedLocation(path, this.config.forbiddenRoots, m.srv_core_location_project_repository());
    if (isInside(path, this.config.home) || isInside(this.config.home, path)) {
      throw new DomainError('forbidden_path', m.srv_core_repository_data_dir(), { path });
    }
    if (isInside(path, this.config.worktreeRoot)) {
      throw new DomainError('forbidden_path', m.srv_core_worktree_not_project(), { path });
    }
    const top = await git(path, ['rev-parse', '--show-toplevel'], { allowFailure: true });
    if (top.exitCode !== 0) throw new DomainError('not_a_repository', m.srv_core_not_in_repository(), { path });
    const topLevel = await realDirectory(top.stdout.trim());
    if (topLevel !== path) {
      throw new DomainError('not_a_repository', m.srv_core_register_repository_root(), { path, repositoryRoot: topLevel });
    }
    // In a linked worktree the git dir (<main>/.git/worktrees/<name>) differs from the common dir.
    const dirs = await git(path, ['rev-parse', '--absolute-git-dir', '--git-common-dir'], { allowFailure: true });
    const [gitDir, commonDir] = dirs.stdout.trim().split('\n');
    if (gitDir && commonDir) {
      const [realGitDir, realCommonDir] = await Promise.all([
        realDirectory(gitDir),
        realDirectory(resolve(path, commonDir)),
      ]);
      if (realGitDir !== realCommonDir) {
        throw new DomainError('not_a_repository', m.srv_core_linked_worktree(), { path });
      }
    }
    return path;
  }
}

/**
 * The repository's branches a finished task can be merged into (Orqestria's own task branches,
 * cai/…, left out), and its main branch: the remote's default when it has one, else main, else
 * master, else the project's default branch.
 */
export async function projectBranches(repoPath: string, defaultBranch: string): Promise<{ branches: string[]; main: string }> {
  const list = await git(repoPath, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { allowFailure: true });
  const branches = list.exitCode === 0 ? list.stdout.split('\n').map((b) => b.trim()).filter((b) => b && !b.startsWith('cai/')) : [];
  const remote = await git(repoPath, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { allowFailure: true });
  const remoteDefault = remote.exitCode === 0 ? remote.stdout.trim().replace(/^origin\//, '') : '';
  const main = [remoteDefault, 'main', 'master'].find((b) => b && branches.includes(b)) ?? defaultBranch;
  return { branches: branches.length ? branches : [defaultBranch], main };
}

/**
 * The branch tasks start from and integrate into: the checked-out branch, or, on a detached HEAD,
 * the remote's default (origin/HEAD), then main, then master. It must be a local branch with a
 * commit, since worktrees and integration resolve it in this repository.
 */
async function detectDefaultBranch(repoPath: string): Promise<string> {
  const head = await git(repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFailure: true });
  const current = head.exitCode === 0 ? head.stdout.trim() : '';
  const remote = await git(repoPath, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { allowFailure: true });
  const remoteDefault = remote.exitCode === 0 ? remote.stdout.trim().replace(/^origin\//, '') : '';
  const tried = [...new Set([current, remoteDefault, 'main', 'master'].filter(Boolean))];
  for (const branch of tried) {
    const commit = await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], { allowFailure: true });
    if (commit.exitCode === 0) return branch;
  }
  const any = await git(repoPath, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { allowFailure: true });
  if (any.exitCode !== 0) {
    throw new DomainError('validation_error', m.srv_core_repository_no_commits(), { path: repoPath });
  }
  throw new DomainError('validation_error', m.srv_core_default_branch_missing({ tried: tried.join(', ') }), { path: repoPath, tried });
}

function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    repoPath: row.repo_path,
    defaultBranch: row.default_branch,
    priority: row.priority,
    settings: JSON.parse(row.settings) as Record<string, unknown>,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

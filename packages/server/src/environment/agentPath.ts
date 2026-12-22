/**
 * The development-environment folders an agent CLI gets first on PATH (spec section 6.3): for a
 * task's worktree its own stable bin folder, then the project's; for the project's checkout the
 * project's. A folder that does not exist yet is harmless on PATH, and because the owner's link is
 * swapped in one step, tools prepared during a run appear for the run's next command.
 */
import { delimiter, join } from 'node:path';

/**
 * Where Orqestria keeps the environments in its data folder: the bin folders of links, and the
 * built tools those links reach. Both hold links to programs only, so an agent may read them.
 */
export function environmentFolders(home: string): { environments: string; builds: string } {
  return { environments: join(home, 'environments'), builds: join(home, 'environment', 'builds') };
}

export interface AgentPathDeps {
  projects: Array<{ id: string; repoPath: string }>;
  worktreesOf: (projectId: string) => Array<{ path: string; workItemId: string }>;
  binOf: (owner: string) => string;
}

/**
 * The environment a run folder belongs to: the project's own checkout is its main environment, a
 * task's worktree the task's. `settings` are what the folder's recipe may also come from: the
 * project's for its checkout, none for a worktree (its own file is its declaration). `repoPath` is
 * the checkout whose .env the project's own settings come from, as Open reads them.
 */
export function folderOwner(cwd: string, d: { projects: Array<{ id: string; repoPath: string; settings: Record<string, unknown> }>; worktreesOf: AgentPathDeps['worktreesOf'] }): { owner: string; settings: Record<string, unknown>; repoPath: string } | null {
  for (const project of d.projects) {
    if (project.repoPath === cwd) return { owner: `project:${project.id}`, settings: project.settings, repoPath: project.repoPath };
    const tree = d.worktreesOf(project.id).find((candidate) => candidate.path === cwd);
    if (tree) return { owner: `task:${tree.workItemId}`, settings: {}, repoPath: project.repoPath };
  }
  return null;
}

export function agentToolPath(cwd: string, d: AgentPathDeps): string | null {
  for (const project of d.projects) {
    if (project.repoPath === cwd) return d.binOf(`project:${project.id}`);
    const tree = d.worktreesOf(project.id).find((candidate) => candidate.path === cwd);
    if (tree) return [d.binOf(`task:${tree.workItemId}`), d.binOf(`project:${project.id}`)].join(delimiter);
  }
  return null;
}

/**
 * The setup assistant's first project: a new folder with Git, a README and the person's brief,
 * or an existing folder (offered Git when it has none, without committing dependencies, secrets
 * or build output).
 */
import { randomUUID } from 'node:crypto';
import { m, verbatim, type LocalizedString } from '@orqestria/i18n';
import { existsSync } from 'node:fs';
import { mkdir, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { SYSTEM_OFF_AGENTS_KEY, type AgentRegistry } from './agents.ts';
import { DEFAULT_TEAM } from './defaultTeam.ts';
import { BUILTIN_TEAM_PRESETS, recommendBuiltinTeamPresetIds } from './catalog/presets.ts';
import { attachFoundationExperts, projectFoundationExperts } from './catalog/foundationExperts.ts';
import type { Db } from './db.ts';
import { DomainError } from './errors.ts';
import { git, noHooksConfig, safeCommitConfig } from './git.ts';
import { BRIEF_KEY, type KnowledgeStore } from './knowledge.ts';
import { isInside, realDirectory } from './paths.ts';
import type { Project, ProjectRegistry } from './projects.ts';
import type { ProjectLeadSelection, ProjectLeadService } from './projectLead.ts';
import { detectTemplates, type SkillRegistry } from './skills.ts';
import { commitIdentity } from './commitIdentity.ts';
import type { WorkflowStore } from './workflow/store.ts';

export interface SetupProjectContext {
  projects: ProjectRegistry;
  knowledge: KnowledgeStore;
  skills: SkillRegistry;
  agents?: AgentRegistry;
  db?: Db;
  workflows?: WorkflowStore;
  projectLead?: ProjectLeadService;
  forbiddenRoots: string[];
  /** The person's home folder, for `~`. */
  home: string;
  /** Orqestria's data folder; scratch Git folders for the file count go in its setup/ folder. */
  dataDir: string;
  /** Where Orqestria keeps task worktrees; never a project. */
  worktreeRoot: string;
}

export interface FolderInfo {
  path: string;
  exists: boolean;
  empty: boolean;
  isGit: boolean;
  branch: string | null;
  commits: number | null;
  registeredProjectId: string | null;
  /** The repository this folder is a subfolder of; Orqestria adds whole repositories only. */
  insideRepository: string | null;
  /** Why this folder cannot be a project (a temp folder, Orqestria's own data), checked before anything else. */
  blocked: LocalizedString | null;
  /** Project templates whose kind of code the folder has (skills.ts detection). */
  templates: Array<{ id: string; name: string }>;
  /** For a folder without Git: the files the first commit would contain. */
  firstCommitFiles: number | null;
  tooLarge: boolean;
}

export type CreateProjectInput =
  /** `inPlace`: the location is an empty folder the person chose to be the project folder itself. */
  | { mode: 'new'; name: string; location: string; inPlace?: boolean; description?: string; templateId?: string; agentIds?: string[]; projectLead?: ProjectLeadSelection }
  | { mode: 'existing'; path: string; name?: string; description?: string; initGit?: boolean; agentIds?: string[]; projectLead?: ProjectLeadSelection };

export type PendingProjectTeam =
  | { mode: 'manual'; agentIds: string[] }
  | { mode: 'auto'; name: string; description?: string; templateIds: string[] };

const PROJECT_PRESET_AGENTS = new Map(BUILTIN_TEAM_PRESETS.map((preset) => [preset.id, preset.agentNames]));

const ALL_DEFAULT_NAMES = new Set(DEFAULT_TEAM.map((m) => m.name.toLowerCase()));

/** The default members a project's kinds start it with when automatic team selection is on (catalog/presets.ts). */
export function recommendProjectAgentNames(context: { templateIds?: readonly string[] }): string[] {
  return [...new Set(recommendBuiltinTeamPresetIds({ templateIds: context.templateIds }).flatMap((id) => PROJECT_PRESET_AGENTS.get(id) ?? []))];
}

export function applyProjectTeamSelection(
  projectId: string,
  selection: PendingProjectTeam,
  projects: ProjectRegistry,
  agents: AgentRegistry,
  actor: string,
): Project {
  const all = agents.list();
  const current = projects.get(projectId);
  const nextSettings: Record<string, unknown> = { ...current.settings };
  if (!all.length) {
    nextSettings.pendingProjectTeam = selection;
    return projects.update(projectId, { settings: nextSettings }, actor);
  }
  delete nextSettings.pendingProjectTeam;
  const activeIds = new Set<string>();
  if (selection.mode === 'manual') {
    const tokens = new Set(selection.agentIds.map((tok) => tok.toLowerCase()));
    for (const a of all) {
      if (selection.agentIds.includes(a.id) || tokens.has(a.name.toLowerCase())) activeIds.add(a.id);
    }
  } else {
    const recommended = new Set(recommendProjectAgentNames({ templateIds: selection.templateIds }).map((n) => n.toLowerCase()));
    for (const a of all) {
      if (recommended.has(a.name.toLowerCase()) || !ALL_DEFAULT_NAMES.has(a.name.toLowerCase())) {
        activeIds.add(a.id);
      }
    }
  }
  // Setup may finish after the experts were installed but before the ordinary roster existed.
  // This function only applies initial/pending selections, never later team edits by the person.
  for (const expert of projectFoundationExperts({ projects, agents }, projectId)) activeIds.add(expert.id);
  nextSettings.inactiveAgentIds = all.filter((a) => !activeIds.has(a.id)).map((a) => a.id);
  // A starting team, not a refusal: whoever it leaves out, the project's lead may still staff (agents.ts).
  nextSettings[SYSTEM_OFF_AGENTS_KEY] = nextSettings.inactiveAgentIds;
  return projects.update(projectId, { settings: nextSettings }, actor);
}

export interface CreatedProject {
  project: Project;
  briefId: string | null;
  templateIds: string[];
}

/** Left out of the first commit of a folder that had no Git and no .gitignore. */
export const DEFAULT_GITIGNORE = ['node_modules/', 'vendor/', '.env', '.env.*', 'dist/', 'build/', '.DS_Store', '*.log'];
const MAX_FIRST_COMMIT_FILES = 20_000;

export function projectSlug(name: string): string {
  const slug = name.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'project';
}

/**
 * `~`, `~/x` and, on Windows, `~\x` stand for the person's home folder. `platform` defaults to
 * the running one and is injectable.
 */
export function expandHome(path: string, home: string, platform: NodeJS.Platform = process.platform): string {
  const trimmed = path.trim();
  // On Windows `a\b` is two folders; join() reads it so there, the replace does the same anywhere.
  const tail = trimmed.startsWith('~/') ? trimmed.slice(2) : platform === 'win32' && trimmed.startsWith('~\\') ? trimmed.slice(2).replace(/\\/g, '/') : null;
  const expanded = trimmed === '~' ? home : tail !== null ? join(home, tail) : trimmed;
  if (!isAbsolute(expanded)) throw new DomainError('validation_error', m.srv_setup_full_path(), { path });
  return resolve(expanded);
}

async function commitAll(repo: string, message: string, dataDir: string, db?: Db): Promise<void> {
  const email = await git(repo, ['config', 'user.email'], { allowFailure: true });
  const identity = email.stdout.trim() ? [] : commitIdentity(db);
  await git(repo, [...identity, ...safeCommitConfig(dataDir), 'commit', '-q', '--no-verify', '-m', message], { timeoutMs: 300_000 });
}

async function isEmptyDir(path: string): Promise<boolean> {
  return (await readdir(path)).length === 0;
}

/**
 * Why a folder cannot become a project, before anything is counted or written: the same places
 * project registration refuses (projects.ts validateRepository).
 */
async function locationProblem(real: string, ctx: SetupProjectContext): Promise<{ code: 'forbidden_path'; message: LocalizedString } | null> {
  for (const root of ctx.forbiddenRoots) {
    if (isInside(real, root)) return { code: 'forbidden_path', message: m.srv_setup_forbidden_root({ root }) };
  }
  const data = await realpath(ctx.dataDir).catch(() => resolve(ctx.dataDir));
  if (isInside(real, data)) return { code: 'forbidden_path', message: m.srv_setup_inside_data() };
  if (isInside(data, real)) return { code: 'forbidden_path', message: m.srv_setup_contains_data() };
  const worktrees = await realpath(ctx.worktreeRoot).catch(() => resolve(ctx.worktreeRoot));
  if (isInside(real, worktrees)) return { code: 'forbidden_path', message: m.srv_setup_worktrees() };
  return null;
}

/** The files a first `git add -A` would take, counted in a scratch Git folder, so the folder itself is not touched. */
async function countFirstCommit(folder: string, dataDir: string): Promise<number> {
  const gitDir = join(dataDir, 'setup', `count-${randomUUID()}`);
  await mkdir(join(dataDir, 'setup'), { recursive: true });
  try {
    await git(folder, ['--git-dir', gitDir, 'init', '-q']);
    // The same rule as the real first commit: the defaults always apply, next to the folder's own .gitignore.
    await mkdir(join(gitDir, 'info'), { recursive: true });
    await writeFile(join(gitDir, 'info', 'exclude'), `${DEFAULT_GITIGNORE.join('\n')}\n`);
    // A count, not the commit: a path git cannot take (a nested repository with no commit yet, an
    // unreadable file) is skipped, so a parent folder of other projects can still be described.
    const out = await git(folder, ['--git-dir', gitDir, '--work-tree', folder, 'add', '-A', '--dry-run', '--ignore-errors'], { timeoutMs: 120_000, allowFailure: true });
    if (out.exitCode !== 0 && out.exitCode !== 1) throw new DomainError('git_error', m.srv_core_git_failed({ command: 'add', detail: out.stderr.trim().split('\n').at(-1) || m.srv_core_git_unknown_error() }));
    return out.stdout.split('\n').filter(Boolean).length;
  } finally {
    await rm(gitDir, { recursive: true, force: true });
  }
}

export async function describeFolder(path: string, ctx: SetupProjectContext): Promise<FolderInfo> {
  const abs = expandHome(path, ctx.home);
  const none: FolderInfo = { path: abs, exists: false, empty: true, isGit: false, branch: null, commits: null, registeredProjectId: null, insideRepository: null, blocked: null, templates: [], firstCommitFiles: null, tooLarge: false };
  if (!existsSync(abs)) return none;
  if (!(await stat(abs)).isDirectory()) throw new DomainError('validation_error', m.srv_setup_not_a_folder(), { path: abs });
  const real = await realpath(abs);
  const problem = await locationProblem(real, ctx);
  if (problem) return { ...none, path: real, exists: true, empty: await isEmptyDir(real), blocked: problem.message };
  const top = await git(real, ['rev-parse', '--show-toplevel'], { allowFailure: true });
  const topReal = top.exitCode === 0 ? await realpath(top.stdout.trim()).catch(() => '') : '';
  const isGit = topReal === real;
  const registered = ctx.projects.list({ includeArchived: true }).find((p) => p.repoPath === real);
  const catalog = ctx.skills.catalog().templates;
  const detected = await detectTemplates(real, catalog);
  const info: FolderInfo = {
    ...none,
    path: real,
    exists: true,
    empty: await isEmptyDir(real),
    isGit,
    registeredProjectId: registered?.id ?? null,
    insideRepository: topReal && !isGit ? topReal : null,
    templates: catalog.filter((t) => detected.has(t.id)).map((t) => ({ id: t.id, name: t.name })),
  };
  if (isGit) {
    const branch = await git(real, ['symbolic-ref', '--short', 'HEAD'], { allowFailure: true });
    const count = await git(real, ['rev-list', '--count', 'HEAD'], { allowFailure: true });
    info.branch = branch.exitCode === 0 ? branch.stdout.trim() : null;
    info.commits = count.exitCode === 0 ? Number(count.stdout.trim()) : 0;
  } else if (!info.insideRepository) {
    info.firstCommitFiles = await countFirstCommit(real, ctx.dataDir);
    info.tooLarge = info.firstCommitFiles > MAX_FIRST_COMMIT_FILES;
  }
  return info;
}

interface ProjectSetupSelection { description?: string; templateIds: string[]; agentIds?: string[]; projectLead?: ProjectLeadSelection }

/** Joins registration's synchronous transaction; a stale owner cannot leave a half-registered project. */
function initializeProject(project: Project, input: ProjectSetupSelection, ctx: SetupProjectContext, actor: string): void {
  if (ctx.agents) {
    const selection: PendingProjectTeam = input.agentIds !== undefined
      ? { mode: 'manual', agentIds: input.agentIds }
      : { mode: 'auto', name: project.name, ...(input.description?.trim() ? { description: input.description.trim() } : {}), templateIds: input.templateIds };
    applyProjectTeamSelection(project.id, selection, ctx.projects, ctx.agents, actor);
    if (ctx.db && ctx.workflows) attachFoundationExperts({ ...ctx, db: ctx.db, workflows: ctx.workflows, agents: ctx.agents }, project.id, actor);
  }
  if (input.projectLead && ctx.projectLead) ctx.projectLead.initialize(project.id, input.projectLead, actor);
}

async function finish(project: Project, input: ProjectSetupSelection, ctx: SetupProjectContext, actor: string): Promise<CreatedProject> {
  const installed: string[] = [];
  for (const id of input.templateIds) {
    // Only the skills that ship with Orqestria: linked skills are fetched from the internet, which
    // the person does on Project → Skills, where they see where each one comes from.
    const shipped = ctx.skills.catalog().templates.find((t) => t.id === id)?.skills.filter((s) => !s.url).map((s) => s.name) ?? [];
    if (!shipped.length) continue;
    try {
      const result = await ctx.skills.installTemplate(project.id, id, shipped, actor);
      if (result.skills.length) installed.push(id);
    } catch {
      // A template whose skills are not shipped here is skipped; the project still works.
    }
  }
  const description = input.description?.trim();
  let briefId: string | null = null;
  if (description) {
    const names = ctx.skills.catalog().templates.filter((t) => installed.includes(t.id)).map((t) => t.name);
    const content = `${names.length ? `Kind: ${names.join(', ')}\n\n` : ''}${description}\n`;
    briefId = ctx.knowledge.createDocument({ projectId: project.id, docType: 'spec', title: m.srv_setup_brief_title(), content, canonicalKey: BRIEF_KEY }, actor).document.id;
  }
  return { project: ctx.projects.get(project.id), briefId, templateIds: installed };
}

async function createNew(input: Extract<CreateProjectInput, { mode: 'new' }>, ctx: SetupProjectContext, actor: string, start: () => void): Promise<CreatedProject> {
  const name = input.name.trim();
  const asked = expandHome(input.location, ctx.home);
  const early = await locationProblem(asked, ctx);
  if (early) throw new DomainError(early.code, early.message, { path: asked });
  await mkdir(asked, { recursive: true });
  const location = await realpath(asked);
  const problem = await locationProblem(location, ctx);
  if (problem) throw new DomainError(problem.code, problem.message, { path: location });
  const target = input.inPlace ? location : join(location, projectSlug(name));
  if (existsSync(target) && !((await stat(target)).isDirectory() && (await isEmptyDir(target)))) {
    throw new DomainError('conflict', m.srv_setup_folder_not_empty({ name: basename(target) }), { path: target });
  }
  const created = !existsSync(target);
  await mkdir(target, { recursive: true });
  const selection: ProjectSetupSelection = {
    ...(input.description ? { description: input.description } : {}),
    templateIds: input.templateId ? [input.templateId] : [],
    ...(input.agentIds !== undefined ? { agentIds: input.agentIds } : {}),
    ...(input.projectLead !== undefined ? { projectLead: input.projectLead } : {}),
  };
  let project: Project;
  start();
  try {
    await git(target, ['init', '-q', '-b', 'main']);
    const description = input.description?.trim();
    await writeFile(join(target, 'README.md'), `# ${name}\n${description ? `\n${description}\n` : ''}`);
    await git(target, [...noHooksConfig(ctx.dataDir), 'add', 'README.md']);
    await commitAll(target, `Start ${name}`, ctx.dataDir, ctx.db);
    project = await ctx.projects.register({ repoPath: target, name }, actor, (registered) => initializeProject(registered, selection, ctx, actor));
  } catch (error) {
    // A committed registration can outlive a lost response. Preserve it and its files;
    // only a confirmed rollback may make the intake retry creation.
    if (ctx.projects.list({ includeArchived: true }).some(p => p.repoPath === target)) throw error;
    await rm(created ? target : join(target, '.git'), { recursive: true, force: true });
    if (!created) await rm(join(target, 'README.md'), { force: true });
    throw creationFailure(error, 'rolled_back');
  }
  return finish(project, selection, ctx, actor);
}

async function addExisting(input: Extract<CreateProjectInput, { mode: 'existing' }>, ctx: SetupProjectContext, actor: string, start: () => void): Promise<CreatedProject> {
  const path = await realDirectory(expandHome(input.path, ctx.home));
  const info = await describeFolder(path, ctx);
  if (info.blocked) throw new DomainError('forbidden_path', info.blocked, { path });
  if (info.insideRepository) throw new DomainError('validation_error', m.srv_setup_inside_repo({ path: info.insideRepository }), { path, repository: info.insideRepository });
  if (info.registeredProjectId) throw new DomainError('conflict', m.srv_setup_already_project(), { projectId: info.registeredProjectId });
  const startGit = !info.isGit;
  if (startGit) {
    if (!input.initGit) throw new DomainError('validation_error', m.srv_setup_init_git_required());
    if (info.tooLarge) throw new DomainError('validation_error', m.srv_setup_too_large());
  }
  const writeIgnore = startGit && !existsSync(join(path, '.gitignore'));
  const selection: ProjectSetupSelection = {
    ...(input.description ? { description: input.description } : {}),
    templateIds: info.templates.map((t) => t.id),
    ...(input.agentIds !== undefined ? { agentIds: input.agentIds } : {}),
    ...(input.projectLead !== undefined ? { projectLead: input.projectLead } : {}),
  };
  let project: Project;
  start();
  try {
    if (startGit) {
      await git(path, ['init', '-q', '-b', 'main']);
      // Dependencies, secrets and build output stay out even when the folder's own .gitignore misses them.
      await mkdir(join(path, '.git', 'info'), { recursive: true });
      await writeFile(join(path, '.git', 'info', 'exclude'), `${DEFAULT_GITIGNORE.join('\n')}\n`);
      if (writeIgnore) await writeFile(join(path, '.gitignore'), `${DEFAULT_GITIGNORE.join('\n')}\n`);
      await git(path, [...noHooksConfig(ctx.dataDir), 'add', '-A'], { timeoutMs: 300_000 });
      await commitAll(path, 'Start tracking with Orqestria', ctx.dataDir, ctx.db);
    }
    project = await ctx.projects.registerExisting({ repoPath: path, ...(input.name?.trim() ? { name: input.name.trim() } : {}) }, actor, (registered) => initializeProject(registered, selection, ctx, actor));
  } catch (error) {
    if (ctx.projects.list({ includeArchived: true }).some(p => p.repoPath === path)) throw error;
    // The folder goes back to how it was: no half-made repository for the next try to trip over.
    if (startGit) {
      await rm(join(path, '.git'), { recursive: true, force: true });
      if (writeIgnore) await rm(join(path, '.gitignore'), { force: true });
    }
    throw creationFailure(error, 'rolled_back');
  }
  return finish(project, selection, ctx, actor);
}

function creationFailure(error: unknown, creationOutcome: 'not_started' | 'rolled_back'): DomainError {
  return new DomainError(error instanceof DomainError ? error.code : 'internal_error',
    verbatim(error instanceof Error ? error.message : String(error)),
    { ...(error instanceof DomainError ? error.details : {}), creationOutcome });
}

export async function createFirstProject(input: CreateProjectInput, ctx: SetupProjectContext, actor: string): Promise<CreatedProject> {
  // Before Git/registration starts, a rejected input can be corrected with the same plan.
  // Afterwards only the branch's verified rollback can authorize another creation attempt.
  let started = false;
  const start = () => { started = true; };
  try {
    if (input.projectLead) {
      if (!ctx.projectLead) throw new DomainError('validation_error', m.srv_project_lead_invalid_policy());
      ctx.projectLead.validateSelection(input.projectLead);
    }
    return await (input.mode === 'new' ? createNew(input, ctx, actor, start) : addExisting(input, ctx, actor, start));
  } catch (error) {
    if (!started) throw creationFailure(error, 'not_started');
    throw error;
  }
}

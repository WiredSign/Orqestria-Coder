/** Explicit project clones from a pinned, published catalog source and portable team. */
import { BRIEF_TEXT_MAX } from '../textLimits.ts';
import { lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { SYSTEM_OFF_AGENTS_KEY } from '../agents.ts';
import { BRIEF_KEY } from '../knowledge.ts';
import type { ProjectLeadSelection } from '../projectLead.ts';
import { FOUNDATION_EXPERT_NAMES, attachFoundationExperts } from './foundationExperts.ts';
import { isAbsolute, join, resolve } from 'node:path';
import { getLocale, m } from '@orqestria/i18n';
import { DEFAULT_TEAM, seedDefaultMember, type DefaultMember } from '../defaultTeam.ts';
import { DomainError } from '../errors.ts';
import { git, type GitOptions } from '../git.ts';
import { assertAllowedLocation, isInside, realDirectory } from '../paths.ts';
import type { Runtime } from '../runtime.ts';
import { projectSlug } from '../setupProject.ts';
import { BuiltinInventory, builtinAgentSlug } from './builtins.ts';
import { FOUNDATION_REPOSITORIES, PROJECT_FOUNDATIONS } from './projectFoundationDefinitions.ts';
import { randomUUID } from 'node:crypto';
import type { CatalogService } from './service.ts';
import type { RepositoryDirectory } from './repositoryDirectory.ts';

type Dependencies = Pick<Runtime, 'config' | 'db' | 'projects' | 'agents' | 'skills' | 'workflows' | 'knowledge' | 'projectLead'>;
type RepositoryId = keyof typeof FOUNDATION_REPOSITORIES;
export interface RepositoryProjectPreview {
  previewId?: string;
  repository: { id: string; name: string; repoUrl: string; categoryId: string; kind: 'application' | 'starter' | 'generator' | 'reference' };
  agents: Array<{ id?: string; name: string; role: string; available: boolean; enabled: boolean | null }>;
}

/** Fixed URL and team, never a URL, ref, executable or agent list supplied by a deep link. */
export function repositoryProjectDefinition(slug: string) {
  if (!Object.hasOwn(FOUNDATION_REPOSITORIES, slug)) {
    throw new DomainError('not_found', m.srv_catalog_repository_missing());
  }
  const id = slug as RepositoryId, repository = FOUNDATION_REPOSITORIES[id];
  const category = PROJECT_FOUNDATIONS.find((entry) => (entry.repositoryIds as readonly string[]).includes(id));
  if (!category || !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository.url)) {
    throw new DomainError('validation_error', m.srv_catalog_repository_missing());
  }
  const agentNames = [...new Set([...('agents' in repository ? repository.agents : category.agents), ...FOUNDATION_EXPERT_NAMES])];
  return { id, repository, category, agentNames, recommendedTeam: agentNames.map(name => ({ name, role: role(name) })) };
}

function role(name: string): string {
  const roles: Record<string, () => string> = {
    Orion: m.srv_catalog_repository_role_orion, Axel: m.srv_catalog_repository_role_axel,
    Radar: m.srv_catalog_repository_role_radar, Focus: m.srv_catalog_repository_role_focus,
    Inno: m.srv_catalog_repository_role_inno,
    Lara: m.srv_catalog_repository_role_lara, Elara: m.srv_catalog_repository_role_elara,
    Vera: m.srv_catalog_repository_role_vera, Yara: m.srv_catalog_repository_role_yara,
    Blake: m.srv_catalog_repository_role_blake, Tenant: m.srv_catalog_repository_role_tenant,
    Finn: m.srv_catalog_repository_role_finn, Mira: m.srv_catalog_repository_role_mira,
    Otto: m.srv_catalog_repository_role_otto, Atlas: m.srv_catalog_repository_role_atlas,
    Dex: m.srv_catalog_repository_role_dex, Leo: m.srv_catalog_repository_role_leo,
    Bram: m.srv_catalog_repository_role_bram,
  };
  return roles[name]?.() ?? '';
}

/** These argv settings win over any inherited command-line Git configuration. */
const CLONE_CONFIG = [
  ['core.hooksPath', '/dev/null'], ['core.fsmonitor', 'false'], ['core.attributesFile', '/dev/null'],
  ['protocol.allow', 'never'], ['protocol.https.allow', 'always'], ['protocol.ext.allow', 'never'],
  ['protocol.file.allow', 'never'], ['credential.helper', ''], ['http.followRedirects', 'false'],
  ['submodule.recurse', 'false'], ['init.templateDir', ''],
].flatMap(([key, value]) => ['-c', `${key}=${value}`]);

/** No global/system URL rewrite, credentials helper, template, SSH or inherited Git directory. */
function cloneOptions(timeoutMs = 300_000): GitOptions {
  const env: Record<string, string | undefined> = {};
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_') && key !== 'GIT_CEILING_DIRECTORIES') env[key] = undefined;
  }
  return { timeoutMs, maxBytes: 256 * 1024, env: {
    ...env, GIT_CONFIG_COUNT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false',
    SSH_ASKPASS: '/usr/bin/false', GIT_NO_REPLACE_OBJECTS: '1',
  } };
}

export class RepositoryProjects {
  private readonly runtime: Dependencies;
  private readonly runGit: typeof git;
  private readonly home: string;
  private readonly directory?: Pick<RepositoryDirectory, 'get'>;
  private readonly catalog?: Pick<CatalogService, 'preview' | 'install' | 'assignTeam' | 'library'>;
  private readonly previews = new Map<string, { expires: number; preview: RepositoryProjectPreview; packagePreviewId: string; team: { slug: string; version: string } }>();
  constructor(runtime: Dependencies, runGit: typeof git = git, options: { home?: string; directory?: Pick<RepositoryDirectory, 'get'>; catalog?: Pick<CatalogService, 'preview' | 'install' | 'assignTeam' | 'library'> } = {}) {
    this.home = options.home ?? homedir();
    this.runtime = runtime;
    this.runGit = runGit;
    this.directory = options.directory;
    this.catalog = options.catalog;
  }

  async preview(slug: string): Promise<RepositoryProjectPreview> {
    if (this.directory && this.catalog) {
      const detail = await this.directory.get(slug, { refresh: true });
      const repo = detail.repository;
      if (repo.archived) throw new DomainError('conflict', m.srv_repository_directory_archived());
      if (detail.source === 'online' && repo.recommendedTeam) {
        if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo.repoUrl)) throw new DomainError('validation_error', m.srv_catalog_repository_missing());
        const team = repo.recommendedTeam.package;
        const pkg = await this.catalog.preview({ slug: team.slug, version: team.version });
        if (pkg.package.kind !== 'team' || pkg.package.id !== team.slug || pkg.package.version !== team.version || pkg.counts.projects !== 0 || !pkg.teamMembers?.length) throw new DomainError('validation_error', m.srv_repository_directory_team_missing());
        const previewId = randomUUID();
        const preview: RepositoryProjectPreview = { previewId, repository: { id: repo.slug, name: repo.name, repoUrl: repo.repoUrl, categoryId: repo.categoryIds[0] ?? '', kind: repo.kind },
          agents: pkg.teamMembers.map(member => ({ ...member, available: member.available ?? false, enabled: member.enabled ?? null })) };
        for (const [id, saved] of this.previews) if (saved.expires <= Date.now()) this.previews.delete(id);
        if (this.previews.size >= 20) this.previews.delete(this.previews.keys().next().value!);
        this.previews.set(previewId, { expires: Date.now() + 30 * 60_000, preview, packagePreviewId: pkg.previewId, team });
        return structuredClone(preview);
      }
      // An old server/offline reference can only use an unchanged shipped source and its known team.
      if (!Object.hasOwn(FOUNDATION_REPOSITORIES, slug) || repositoryProjectDefinition(slug).repository.url !== repo.repoUrl) throw new DomainError('conflict', m.srv_repository_directory_team_missing());
    }
    return this.bundledPreview(slug);
  }

  private bundledPreview(slug: string): RepositoryProjectPreview {
    const { id, repository, category, agentNames } = repositoryProjectDefinition(slug);
    const inventory = new BuiltinInventory(this.runtime, []);
    const agents = agentNames.map((name) => {
      const identity = inventory.byId.get(`agent-${builtinAgentSlug(name)}`)!;
      const localId = inventory.local(identity), local = localId ? this.runtime.agents.get(localId) : undefined;
      const member = DEFAULT_TEAM.find((entry) => entry.name === name)!;
      return {
        ...(local ? { id: local.id } : {}), name: local?.name ?? name,
        role: local && local.role !== member.role ? local.role : role(name),
        available: !!local, enabled: local?.active ?? null,
      };
    });
    return { repository: { id, name: repository.name, repoUrl: repository.url, categoryId: category.id, kind: 'kind' in repository ? repository.kind : 'application' }, agents };
  }

  async create(slug: string, input: { name: string; parentPath: string; description?: string | undefined; projectLead?: ProjectLeadSelection | undefined; previewId?: string | undefined }, actor: string): Promise<{ projectId: string }> {
    const pinned = input.previewId ? this.previews.get(input.previewId) : undefined;
    if (input.previewId && (!pinned || pinned.expires <= Date.now() || pinned.preview.repository.id !== slug)) throw new DomainError('conflict', m.srv_repository_directory_preview_expired());
    if (!pinned && this.directory) {
      const detail = await this.directory.get(slug, { refresh: true });
      if (detail.repository.archived) throw new DomainError('conflict', m.srv_repository_directory_archived());
      if (detail.repository.recommendedTeam || !Object.hasOwn(FOUNDATION_REPOSITORIES, slug) || repositoryProjectDefinition(slug).repository.url !== detail.repository.repoUrl) throw new DomainError('conflict', m.srv_repository_directory_preview_expired());
    }
    if (pinned) {
      const current = await this.directory!.get(slug, { refresh: true });
      if (current.source !== 'online' || current.repository.archived || current.repository.repoUrl !== pinned.preview.repository.repoUrl
        || current.repository.recommendedTeam?.package.slug !== pinned.team.slug || current.repository.recommendedTeam.package.version !== pinned.team.version) throw new DomainError('conflict', m.srv_repository_directory_preview_expired());
    }
    const { id, repository, category, agentNames } = pinned ? { id: slug, repository: { url: pinned.preview.repository.repoUrl }, category: { id: pinned.preview.repository.categoryId }, agentNames: [] as string[] } : repositoryProjectDefinition(slug);
    const name = input.name.trim();
    if (input.projectLead) this.runtime.projectLead.validateSelection(input.projectLead);
    if (input.description !== undefined && (typeof input.description !== 'string' || input.description.length > BRIEF_TEXT_MAX)) throw new DomainError('validation_error', m.srv_core_invalid_request_body());
    const enteredParent = input.parentPath.trim();
    const expandedParent = enteredParent === '~' ? this.home : enteredParent.startsWith('~/') ? join(this.home, enteredParent.slice(2)) : enteredParent;
    if (!name || name.length > 120 || /[\u0000-\u001f\u007f]/.test(name) || !isAbsolute(expandedParent)) {
      throw new DomainError('validation_error', m.srv_catalog_destination());
    }
    const requestedParent = resolve(expandedParent), parent = await realDirectory(requestedParent);
    // A chosen symlink can be swapped while a network clone is running. Only canonical parents are accepted.
    if (parent !== requestedParent || (await lstat(parent)).isSymbolicLink()) {
      throw new DomainError('forbidden_path', m.srv_catalog_repository_symlink());
    }
    const path = join(parent, projectSlug(name)), config = this.runtime.config;
    assertAllowedLocation(path, config.forbiddenRoots, m.srv_core_location_project_repository());
    const [data, worktrees] = await Promise.all([
      realpath(config.home).catch(() => resolve(config.home)),
      realpath(config.worktreeRoot).catch(() => resolve(config.worktreeRoot)),
    ]);
    if (isInside(path, data) || isInside(data, path) || isInside(path, worktrees)) {
      throw new DomainError('forbidden_path', m.srv_catalog_destination());
    }
    const parentStat = await lstat(parent);
    const top = await this.runGit(parent, [...CLONE_CONFIG, 'rev-parse', '--show-toplevel'], { ...cloneOptions(20_000), allowFailure: true });
    if (top.exitCode === 0) throw new DomainError('forbidden_path', m.srv_catalog_repository_nested());
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new DomainError('conflict', m.srv_catalog_repository_exists());
      throw new DomainError('validation_error', m.srv_catalog_repository_destination_failed());
    }
    const owned = await lstat(path);
    let registeringProjectId: string | undefined;
    const stillOwned = () => {
      try {
        const currentParent = lstatSync(parent), current = lstatSync(path);
        return currentParent.dev === parentStat.dev && currentParent.ino === parentStat.ino && !currentParent.isSymbolicLink()
          && current.dev === owned.dev && current.ino === owned.ino && current.isDirectory() && !current.isSymbolicLink()
          && realpathSync(parent) === parent;
      } catch { return false; }
    };
    try {
      if (!stillOwned()) throw new DomainError('conflict', m.srv_catalog_repository_destination_changed());
      // Full history and the upstream default branch are retained. No checkout can invoke a filter during transfer.
      await this.runGit(path, [...CLONE_CONFIG, 'clone', '--no-checkout', '--no-recurse-submodules', '--template=', '--', repository.url, '.'], cloneOptions());
      if (!stillOwned()) throw new DomainError('conflict', m.srv_catalog_repository_destination_changed());
      await this.runGit(path, [...CLONE_CONFIG, 'reset', '--hard', 'HEAD'], cloneOptions(120_000));
      if (!stillOwned()) throw new DomainError('conflict', m.srv_catalog_repository_destination_changed());
      const installedTeam = pinned ? await this.catalog!.install({ previewId: pinned.packagePreviewId, confirm: true }, actor) : undefined;
      const project = await this.runtime.projects.register({ name, repoPath: path, existing: true }, actor, (project) => {
        // Registration validates Git asynchronously; recheck ownership inside its synchronous commit boundary.
        if (!stillOwned()) throw new DomainError('conflict', m.srv_catalog_repository_destination_changed());
        registeringProjectId = project.id;
        // Registration owns this transaction: a missing member or failed assignment rolls everything back.
        const inventory = new BuiltinInventory(this.runtime, []);
        const agentIds = installedTeam ? this.catalog!.library().teams.find(team => team.id === installedTeam.root)!.agentIds : agentNames.map((agentName) => {
          const identity = inventory.byId.get(`agent-${builtinAgentSlug(agentName)}`)!;
          const existing = inventory.local(identity);
          if (existing) return existing;
          const member = DEFAULT_TEAM.find((entry) => entry.name === agentName)!;
          const names = new Set(this.runtime.agents.list().map((agent) => agent.name.toLowerCase()));
          let name = member.name, copy = 2;
          while (names.has(name.toLowerCase())) name = `${member.name} (${new Intl.NumberFormat(getLocale()).format(copy++)})`;
          // DefaultMember includes literal-name union branches; only the display name changes here.
          const added = seedDefaultMember(this.runtime, { ...member, name } as DefaultMember, actor);
          // A custom same-name agent is not the built-in. Keep its identity and bind the new copy explicitly.
          this.runtime.db.prepare('INSERT OR REPLACE INTO catalog_builtin_identity (origin, kind, local_id) VALUES (?, ?, ?)') // i18n-ignore: internal SQL.
            .run(identity.origin, identity.kind, added.id);
          return added.id;
        });
        const selected = new Set(agentIds);
        // A starting team, not a refusal: the project's lead may still staff whoever it leaves out (agents.ts).
        const leftOut = this.runtime.agents.list().filter((agent) => !selected.has(agent.id)).map((agent) => agent.id);
        this.runtime.projects.update(project.id, { settings: {
          ...project.settings,
          inactiveAgentIds: leftOut,
          [SYSTEM_OFF_AGENTS_KEY]: leftOut,
          catalogRepository: { id, url: repository.url, categoryId: category.id, agentIds },
        } }, actor);
        if (installedTeam) this.catalog!.assignTeam(installedTeam.root, project.id, actor);
        attachFoundationExperts(this.runtime, project.id, actor);
        if (input.projectLead) this.runtime.projectLead.initialize(project.id, input.projectLead, actor);
        if (input.description?.trim()) this.runtime.knowledge.createDocument({ projectId: project.id, docType: 'spec', title: m.srv_setup_brief_title(), content: input.description.trim() + '\n', canonicalKey: BRIEF_KEY }, actor);
      });
      return { projectId: project.id };
    } catch (error) {
      // An after-commit observer can fail after the project was saved. Never remove that successful clone.
      const registered = this.runtime.projects.list({ includeArchived: true }).find((project) => project.repoPath === path);
      if (registered && registered.id === registeringProjectId) return { projectId: registered.id };
      if (registered) throw error;
      // Remove only the directory this attempt created; never a replacement, symlink or another project's files.
      if (stillOwned()) await rm(path, { recursive: true, force: true });
      if (error instanceof DomainError) throw error;
      throw new DomainError('git_error', m.srv_catalog_repository_clone_failed());
    }
  }
}

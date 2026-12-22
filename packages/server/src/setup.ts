/**
 * The setup assistant's server side (`/api/setup`): what this machine has, installing and signing
 * in the agent CLIs, the first project, and finishing setup (team and `setup.completedAt`).
 * Every process and OS call can be replaced, so tests never install or open anything.
 */
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { m } from '@orqestria/i18n';
import { runProcess, whichBinary, type ProviderId } from '@orqestria/providers';
import type { Agent, AgentRegistry } from './agents.ts';
import type { CortexStatus } from './chat.ts';
import type { RuntimeConfig } from './config.ts';
import { now, transaction, type Db } from './db.ts';
import { DEFAULT_TEAM, seedDefaultMember, seedDefaultTeam } from './defaultTeam.ts';
import type { EventStore } from './events.ts';
import type { KnowledgeStore } from './knowledge.ts';
import { macFolderDialog, NativeFolderChooser, type ChosenFolder, type FolderDialog } from './nativeFolder.ts';
import type { ProviderHealth, ProviderHealthService } from './providerHealth.ts';
import type { ProjectRegistry } from './projects.ts';
import type { ProjectLeadService } from './projectLead.ts';
import type { SettingsStore } from './settings.ts';
import {
  detectGit, installCommandLineTools, installGitWithWinget, InstallJobs, openInTerminal, openSignIn, providerSetup, refreshSystemPath,
  refreshUserPath, SETUP_ORDER,
  type GitStatus, type InstallJob, type InstallRunner, type ProviderSetupInfo, type RunTool, type SignInResult,
} from './setupInstall.ts';
import { applyProjectTeamSelection, createFirstProject, describeFolder, type CreatedProject, type CreateProjectInput, type FolderInfo, type PendingProjectTeam, type SetupProjectContext } from './setupProject.ts';
import type { SkillRegistry } from './skills.ts';
import type { WorkflowStore } from './workflow/store.ts';
import type { EnvironmentStatus } from './environment/provider.ts';
import type { EnvironmentAction, EnvironmentJob, EnvironmentService } from './environment/service.ts';
import { BuiltinInventory, builtinAgentSlug } from './catalog/builtins.ts';
import { FOUNDATION_EXPERT_NAMES } from './catalog/foundationExperts.ts';
import type { ShellKind } from './shellNotifier.ts';

const COMPLETED_KEY = 'setup.completedAt';

export interface SetupProviderState extends ProviderSetupInfo {
  installed: boolean;
  version: string | null;
  signedIn: boolean;
  authState?: ProviderHealth['auth']['state'];
  /** The plan the CLI reports (Claude reports "pro" or "max"), when it reports one. */
  plan: string | null;
}

export interface SetupState {
  completedAt: string | null;
  hasProjects: boolean;
  /** Orqestria's data folder, with the home folder written as ~. */
  dataDir: string;
  platform: NodeJS.Platform;
  canOpenTerminal: boolean;
  /** Inside the desktop app, which brings its own Node, so the footnote leaves Node out. */
  shell: ShellKind | null;
  node: string;
  git: GitStatus;
  projectsDir: string;
  templates: Array<{ id: string; name: string }>;
  providers: SetupProviderState[];
}

export interface SetupTeamMember {
  id: string;
  name: string;
  role: string;
  provider: ProviderId;
  avatarUrl: string | null;
}

export interface SetupCompletion {
  completedAt: string;
  cortex: ProviderId | null;
  team: SetupTeamMember[];
}

/** What tests (and only tests) replace. */
export interface SetupOverrides {
  platform?: NodeJS.Platform;
  /** Inside the desktop app: main.ts reads it from ORQESTRIA_SHELL at start (shellNotifier.ts `takeShell`). */
  shell?: ShellKind | null;
  /** The person's home folder. */
  home?: string;
  /** The environment whose PATH is searched and, on Windows, extended after an install. */
  env?: NodeJS.ProcessEnv;
  installRunner?: InstallRunner;
  openTerminal?: (file: string) => Promise<void>;
  openBrowser?: (url: string) => Promise<void>;
  which?: (binary: string) => Promise<string | null>;
  run?: RunTool;
  folderDialog?: FolderDialog;
}

export interface SetupServiceDeps extends SetupOverrides {
  config: RuntimeConfig;
  db: Db;
  events: EventStore;
  projects: ProjectRegistry;
  projectLead: ProjectLeadService;
  agents: AgentRegistry;
  knowledge: KnowledgeStore;
  skills: SkillRegistry;
  workflows: WorkflowStore;
  settings: SettingsStore;
  providers: ProviderHealthService;
  environment: EnvironmentService;
  cortex: () => Promise<CortexStatus>;
}

const defaultRun: RunTool = async (binary, args, options = {}) => {
  const result = await runProcess(binary, args, { cwd: homedir(), timeoutMs: 15_000, ...(options.env ? { env: options.env } : {}) });
  return { exitCode: result.exitCode, stdout: result.stdout };
};

/** The path with the home folder written as ~, and the platform's separator. */
function tilde(path: string, home: string, platform: NodeJS.Platform): string {
  const rel = relative(home, path);
  if (!rel || rel.startsWith('..') || rel.startsWith(sep) || isAbsolute(rel)) return path;
  const own = platform === 'win32' ? '\\' : '/';
  return `~${own}${rel.split(sep).join(own)}`;
}

function toState(info: ProviderSetupInfo, health: ProviderHealth | undefined): SetupProviderState {
  return {
    ...info,
    installed: health?.installed ?? false,
    version: health?.version ?? null,
    signedIn: health?.auth.state === 'logged_in',
    authState: health?.auth.state ?? 'unknown',
    plan: health?.auth.plan ?? null,
  };
}

export class SetupService {
  private readonly deps: SetupServiceDeps;
  private readonly platform: NodeJS.Platform;
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly which: (binary: string) => Promise<string | null>;
  private readonly run: RunTool;
  private readonly jobs: InstallJobs;
  private readonly chooser: NativeFolderChooser;
  private readonly signIns = new AbortController();

  constructor(deps: SetupServiceDeps) {
    this.deps = deps;
    this.platform = deps.platform ?? process.platform;
    this.home = deps.home ?? homedir();
    this.env = deps.env ?? process.env;
    // PATHEXT-aware on Windows: git is git.exe there.
    this.which = deps.which ?? ((binary) => whichBinary(binary, { env: this.env, platform: this.platform }));
    this.run = deps.run ?? defaultRun;
    this.jobs = new InstallJobs({
      platform: this.platform,
      ...(deps.installRunner ? { runner: deps.installRunner } : {}),
      verify: async (provider) => (await deps.providers.probeOne(provider)).installed,
      refreshPath: () => refreshUserPath({ platform: this.platform, env: this.env, run: this.run }),
    });
    this.chooser = new NativeFolderChooser({ platform: this.platform, shell: deps.shell ?? null, home: this.home, dialog: deps.folderDialog ?? macFolderDialog });
  }

  completedAt(): string | null {
    const row = this.deps.db.prepare('SELECT value FROM settings WHERE key = ?').get(COMPLETED_KEY) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as string) : null;
  }

  /** Opening the workspace must not wait for external sign-in or Git probes. */
  welcome(): Pick<SetupState, 'completedAt' | 'hasProjects' | 'platform'> {
    return {
      completedAt: this.completedAt(),
      hasProjects: this.deps.projects.list().length > 0,
      platform: this.platform,
    };
  }

  async state(): Promise<SetupState> {
    const [health, git] = await Promise.all([this.deps.providers.get(), this.git()]);
    return {
      ...this.welcome(),
      dataDir: tilde(this.deps.config.home, this.home, this.platform),
      // macOS opens Terminal, Windows a console window, the Windows desktop shell its own terminal; elsewhere the person runs the command.
      canOpenTerminal: this.platform === 'darwin' || this.platform === 'win32' || this.deps.shell === 'windows',
      shell: this.deps.shell ?? null,
      node: process.versions.node,
      git,
      projectsDir: join(this.home, 'Projects'),
      templates: this.deps.skills.catalog().templates.map((t) => ({ id: t.id, name: t.name })),
      providers: SETUP_ORDER.map((id) => toState(providerSetup(id, this.platform), health.find((h) => h.provider === id))),
    };
  }

  /**
   * Git, as `git --version` says. On Windows, Git that winget installed while the server was running
   * is on the machine PATH in the registry, not on the server's: when Git is missing, that PATH is
   * read once and the lookup repeated.
   */
  private async git(): Promise<GitStatus> {
    const detect = () => detectGit({ platform: this.platform, which: this.which, run: this.run });
    const status = await detect();
    if (status.ok || this.platform !== 'win32') return status;
    return (await refreshSystemPath({ platform: this.platform, env: this.env, run: this.run })) ? detect() : status;
  }

  async probe(provider: ProviderId): Promise<SetupProviderState> {
    return toState(providerSetup(provider, this.platform), await this.deps.providers.probeOne(provider));
  }

  install(provider: ProviderId): InstallJob {
    return this.jobs.start(provider);
  }

  installJob(provider: ProviderId): InstallJob | null {
    return this.jobs.get(provider);
  }

  /** Opens the visible terminal window of this platform on a file. */
  private openWindow(): (file: string) => Promise<void> {
    return this.deps.openTerminal ?? ((file) => openInTerminal(file, this.platform));
  }

  signIn(provider: ProviderId): Promise<SignInResult> {
    return openSignIn(provider, { platform: this.platform, shell: this.deps.shell ?? null, dataDir: this.deps.config.home, which: this.which, open: this.openWindow(), openBrowser: this.deps.openBrowser, signal: this.signIns.signal });
  }

  close(): void { this.signIns.abort(); }

  /** macOS: Apple's Command Line Tools installer. Windows: winget in a window of its own. */
  installGit(): Promise<{ started: boolean }> {
    if (this.platform === 'win32') return installGitWithWinget({ dataDir: this.deps.config.home, open: this.openWindow() });
    return installCommandLineTools(this.platform, this.run);
  }

  /** The development environment now, and its install or repair if one ran since the start. */
  async environment(): Promise<{ status: EnvironmentStatus; job: EnvironmentJob | null }> {
    return { status: await this.deps.environment.status(), job: this.deps.environment.job() };
  }

  /** Installs or repairs it behind one OS approval, when the machine needs exactly that. */
  startEnvironment(action: EnvironmentAction): Promise<EnvironmentJob> {
    return this.deps.environment.start(action);
  }

  folder(path: string): Promise<FolderInfo> {
    return describeFolder(path, this.projectContext());
  }

  /** The Mac's own folder dialog for a new project's location, opened at `start` (`~` allowed). */
  chooseFolder(start: string | undefined): Promise<ChosenFolder> {
    const trimmed = start?.trim() ?? '';
    const expanded = trimmed === '~' ? this.home : trimmed.startsWith('~/') ? join(this.home, trimmed.slice(2)) : trimmed;
    return this.chooser.choose(m.srv_setup_choose_folder_prompt(), isAbsolute(expanded) ? resolve(expanded) : null);
  }

  createProject(input: CreateProjectInput, actor: string): Promise<CreatedProject> {
    return createFirstProject(input, this.projectContext(), actor);
  }

  /** The first project form needs the real shipped team before it can select its owner. */
  prepareTeam(actor: string): Agent[] {
    return transaction(this.deps.db, () => {
      const roster = this.deps.agents.list();
      if (!this.completedAt() && !roster.length) seedDefaultTeam(this.deps, actor);
      else if (!this.completedAt() && roster.length <= FOUNDATION_EXPERT_NAMES.length) {
        const inventory = new BuiltinInventory(this.deps, []);
        const experts = new Set(FOUNDATION_EXPERT_NAMES.map(name => inventory.local(inventory.byId.get(`agent-${builtinAgentSlug(name)}`)!)).filter(Boolean));
        // An initial recommendation may install the pair before setup loads the complete roster.
        if (roster.every(agent => experts.has(agent.id))) {
          for (const member of DEFAULT_TEAM) {
            const identity = inventory.byId.get(`agent-${builtinAgentSlug(member.name)}`)!;
            if (!inventory.local(identity)) seedDefaultMember(this.deps, member, actor);
          }
          this.deps.settings.update({ 'team.enginesUpgraded': true }, actor);
        }
      }
      return this.deps.agents.list();
    });
  }

  /**
   * Seeds the default team when there is none, as it ships: every member has the other CLIs behind
   * its own, and a run skips a CLI that is not installed or signed in. An existing team is left
   * exactly as it is. Then setup counts as done.
   */
  async complete(actor: string): Promise<SetupCompletion> {
    const { agents, projects } = this.deps;
    this.prepareTeam(actor);
    for (const project of projects.list()) {
      const pending = project.settings.pendingProjectTeam as PendingProjectTeam | undefined;
      if (pending && (pending.mode === 'manual' || pending.mode === 'auto')) {
        applyProjectTeamSelection(project.id, pending, projects, agents, actor);
      }
    }
    let completedAt = this.completedAt();
    if (!completedAt) {
      completedAt = now();
      const value = completedAt;
      transaction(this.deps.db, () => {
        this.deps.db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
          .run(COMPLETED_KEY, JSON.stringify(value), value);
        this.deps.events.append({ projectId: null, type: 'setup.completed', payload: { completedAt: value }, actor });
      });
    }
    const cortex = await this.deps.cortex().then((c) => c.provider).catch(() => null);
    return {
      completedAt,
      cortex,
      team: agents.list().map((a) => ({ id: a.id, name: a.name, role: a.role, provider: a.provider, avatarUrl: a.avatarUrl })),
    };
  }

  private projectContext(): SetupProjectContext {
    const { projects, projectLead, knowledge, skills, agents, config, db, workflows } = this.deps;
    return { projects, projectLead, knowledge, skills, agents, db, workflows, forbiddenRoots: config.forbiddenRoots, home: this.home, dataDir: config.home, worktreeRoot: config.worktreeRoot };
  }
}

/**
 * LaunchService: "Open project" as one service (spec "Task mode", "Main mode", "Failure handling",
 * "Lifecycle and cleanup"). It plans a target, starts it (steps, then services), reports progress,
 * stops at a failing step with Retry and Skip, sends a failure back to the task when the failure is
 * the task's own, and tears environments down when the task's life moves on.
 *
 * - One environment per target (a finished task's worktree, or the person's own checkout), kept in
 *   `launch_environments` with its ports, what Orqestria placed in the worktree and the database
 *   copy. The steps, services, logs and the failure of the current start live in memory: after a
 *   restart an environment reads as stopped, and `recover()` stops the process groups it left.
 * - `start` returns at once in `preparing`; the work goes on in the background. Every change goes
 *   out as an ephemeral `launch.progress`, log lines as ephemeral `launch.log` (batched), and each
 *   state change as a durable `launch.state_changed`, written with the row.
 * - The work of one environment (a start, a retry, a restart, a stop, a teardown) runs one at a time
 *   under a per-environment lock. A stop or a teardown aborts the start first, so it does not wait
 *   for a 90 s readiness timeout. A restart only stops and starts the services again: no step runs.
 * - A task's worktree stays as git had it: after every step (also one that failed or was stopped)
 *   and after the services stop, what changed there is put back or recorded, and recorded files go
 *   when the environment stops. A tracked file that could not be put back is never removed. Once
 *   the agents pick the task up again, nothing there is put back or recorded any more: the stop
 *   takes back only what Orqestria placed or had already recorded (Ruling 35).
 * - Teardown follows the task: merged, worktree removed, archived or deleted: stop, take back what
 *   was placed in the worktree, retaining database copies and their environment records. Cancelled, or
 *   picked up again by the agents: stop and take back what was placed, keep the copy. Approving
 *   the final review leaves the task done, so its environment keeps running for the merge.
 * - No value from a `.env` goes into a log line, an event or a message written here.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getLocale, m, verbatim, type Locale, type LocalizedString } from '@orqestria/i18n';
import { groupAlive, processStartTime, stopGroup } from '@orqestria/providers';
import { destructiveDatabaseCommand } from '../testCommand.ts';
import { boardThreshold } from '../boardSettings.ts';
import type { RuntimeConfig } from '../config.ts';
import type { ConversationService } from '../conversation.ts';
import { isUniqueViolation, transaction, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { ProviderProbeRunner } from '../execution/providerProbe.ts';
import type { EventStore, StoredEvent } from '../events.ts';
import { git } from '../git.ts';
import { withBaseLocale, withLocale } from '../locale.ts';
import { KeyedMutex } from '../locks.ts';
import { freePort } from '../preview.ts';
import type { Project, ProjectRegistry } from '../projects.ts';
import type { WorkItem, WorkItemStore } from '../workItems.ts';
import type { WorktreeManager } from '../worktrees.ts';
import { copyKey, dropDatabaseCopy, readDbConfig } from './database.ts';
import type { DbConfig } from './database.ts';
import { detectRecipe } from './detect.ts';
import { applyChoices, buildPlan, gatherFacts, isPortFree, shown } from './plan.ts';
import type { LaunchPlan, LaunchTargetRef, PlanFacts, PlanInput, PlanService, PlanStep } from './plan.ts';
import { PORT_SETTING, RECIPE_FILE, mainPortOf, parseRecipe, personPortOf, portNames, resolveRecipe, withMainPort } from './recipe.ts';
import type { Recipe, RecipeSource, ResolvedRecipe } from './recipe.ts';
import { keepClean, processEnv, restoreEnvBackup, runPlanStep, traceable } from './steps.ts';
import { programAccess, projectEnvironment } from './programs.ts';
import type { EnvironmentManager } from '../environment/manager.ts';
import { EnvironmentFailure } from '../environment/provider.ts';
import type { ServiceRequirement } from '../environment/requirements.ts';
import { externalRedisHost, type EnvironmentServices } from '../environment/services.ts';
import type { StepRun, StepTools } from './steps.ts';
import { LaunchStore } from './store.ts';
import type { EnvPatch, EnvRecord, EnvState, ProcessRecord } from './store.ts';
import { LogBuffer, LogRelay, ServiceProcess, exitHow } from './supervisor.ts';
import { androidBuild, type AndroidDevices } from './androidDevice.ts';
import type { InstalledPrograms } from './installedPrograms.ts';
import type { AppWindow, NativeApps } from './nativeApp.ts';
import { LaunchError, TRY_DIR, resolveDotenv, removePlaced, snapshot } from './workspace.ts';

export interface StepView { id: string; label: string; status: 'pending' | 'running' | 'done' | 'skipped' | 'failed'; durationMs: number | null }
export interface ServiceView { id: string; label: string; status: 'pending' | 'starting' | 'ready' | 'failed' | 'stopped'; pid: number | null; url: string | null; /** A native app: it shows in its own window, not at an address. */ window?: true }
export interface EnvironmentView {
  id: string;
  projectId: string;
  workItemId: string | null;
  mode: 'task' | 'main';
  state: EnvState;
  url: string | null;
  ports: Record<string, number>;
  steps: StepView[];
  services: ServiceView[];
  failedStep: string | null;
  error: string | null;
  sendBack: 'request_changes' | 'note' | null;
  /** The failed step or service can be left out (Skip): never the environment, an incomplete database copy or the service the app is. */
  skippable: boolean;
  /** The failure went to the task that makes the project openable (main mode, spec 4.2): which one. */
  handedTo: LaunchSetupTask | null;
  database: { name: string } | null;
  startedAt: string | null;
}
/** The Hub task an agent makes the project openable in. */
export interface LaunchSetupTask { taskId: string; conversationId: string }
/** Host identity excludes accumulated presentation logs, which change on every retry. */
export interface LaunchSetupInput { failure?: string; failureSource?: { environmentId: string; fingerprint: string } }
/** Where Open project hands its set-up and its failures: the Agent Hub's launch task (chat.ts). */
export interface LaunchSetup {
  /** The open one with its Agent Hub status (`choosing`: it waits for the person to say how to carry it through). */
  open(projectId: string): (LaunchSetupTask & { status: string }) | null;
  start(projectId: string, input: LaunchSetupInput, actor: string): LaunchSetupTask & { existing: boolean };
}
export type LaunchTargetView =
  | { kind: 'task'; workItemId: string; title: string; state: 'waiting_approval' | 'done'; finishedAt: string; environmentId: string | null }
  | { kind: 'main'; branch: string; environmentId: string | null }
  | { kind: 'remote'; name: string; url: string };
/**
 * `recipeError` says why the project's recipe could not be read (then `recipe` is null). `setup` is
 * the open task in which an agent makes the project openable, if there is one.
 */
export interface LaunchOverview { targets: LaunchTargetView[]; environments: EnvironmentView[]; recipe: { source: RecipeSource } | null; recipeError?: string; setup: (LaunchSetupTask & { status: string }) | null }

/** The log tab of the setup steps; every service has a tab named after its id. */
const SETUP_TAB = 'setup';
/** Spec: a service gets 90 s to become ready unless the recipe says otherwise. */
const DEFAULT_READY_SECONDS = 90;
/** Spec: at most three task environments are preparing or running at once (main mode does not count). */
const MAX_TASK_ENVIRONMENTS = 3;
/** A recorded process group is ours only when its leader started within this long of the record (pid reuse). */
const START_TOLERANCE_MS = 15_000;
const SEND_BACK_TAIL_LINES = 40;
const SYSTEM = 'system';
const OPEN_RUN_STATES = "('active', 'waiting_approval', 'paused')";

/**
 * `full`: the task is merged, archived or deleted, or its worktree removed. `clear`: its run is
 * cancelled. `handover`: the agents pick it up again (a run starts or resumes, or it leaves its
 * finished state); a `clear` that leaves the worktree's other contents alone, because the agents
 * work there from that moment on (Ruling 35).
 */
type Teardown = 'full' | 'clear' | 'handover';

/** The states of a finished task, the only ones an environment runs for. */
const FINISHED_STATES = new Set(['done', 'waiting_approval']);

/**
 * A work item the board shows that is finished and not merged yet: the targets of task mode.
 * `w` is the work_items row.
 */
const FINISHED_TASK = `w.archived_at IS NULL AND w.deleted_at IS NULL
  AND (w.state = 'waiting_approval' OR (w.state = 'done' AND NOT EXISTS (
    SELECT 1 FROM integrations i WHERE i.work_item_id = w.id AND i.state = 'completed')))`;

/**
 * What a lifecycle event does to the environment of the task it names. Merged, worktree removed,
 * archived or deleted: `full`. A run is cancelled: `clear`. A run starts: `handover`. A run that
 * resumes, or the task leaving its finished state for one the agents work in: `resume`, a
 * `handover` decided by the task's state when the event is handled. Approving the final review
 * resumes the run only to finish it, and moves the task through an intermediate state to `done` in
 * one transaction, so by then the task reads `done` again and its environment stays for the merge.
 */
function teardownFor(event: StoredEvent): Teardown | 'resume' | null {
  switch (event.type) {
    case 'integration.completed':
    case 'worktree.removed':
    case 'work_item.archived':
    case 'work_item.deleted':
      return 'full';
    case 'run.started':
      return 'handover';
    case 'run.cancelled':
      return 'clear';
    case 'run.resumed':
      return 'resume';
    case 'work_item.state_changed': {
      const { from, to } = event.payload;
      const leaves = typeof from === 'string' && FINISHED_STATES.has(from) && typeof to === 'string' && !FINISHED_STATES.has(to) && to !== 'cancelled';
      return leaves ? 'resume' : null;
    }
    default:
      return null;
  }
}

const placeOf = (projectId: string, workItemId: string | null, slot: number): string => `${projectId}:${workItemId ?? ''}:${slot}`;

interface StepEntry { plan: PlanStep; view: StepView }

/**
 * Whether an agent can fix what failed by changing the recipe or the project: the environment the
 * recipe asks for cannot be provided or built, one of its own commands failed, or a service did not
 * come up or stopped. Not a declined approval, the network, the disk, a git step or the database copy.
 */
function agentCanFix(live: Pick<Live, 'steps'>, failure: Failure, error: unknown): boolean {
  if (failure.kind === 'service') return true;
  if (failure.kind === 'step') return live.steps[failure.index]!.plan.action.type === 'run';
  if (error instanceof EnvironmentFailure) return error.code === 'installer';
  return error instanceof DomainError && error.code === 'validation_error';
}

interface ServiceEntry {
  plan: PlanService;
  view: ServiceView;
  proc: ServiceProcess | null;
  processId: string | null;
  /** Skipped after it failed: not started again by Retry or Skip. */
  skipped: boolean;
  /** This service start's own bounded output, without host status lines. */
  output: string[];
  /** A phone service's adb serial while its phone runs. */
  device?: string;
}

/** `environment`: preparing the declared development environment, before the first step. */
type Failure = { kind: 'step' | 'service'; index: number } | { kind: 'environment' };

/** The current start of one environment. */
interface Live extends StepRun {
  projectId: string;
  /** The environment the app's error reporter names in its reports: `local` or `task`. */
  reporterEnv: Record<string, string>;
  actor: string;
  choices: Record<string, boolean>;
  steps: StepEntry[];
  services: ServiceEntry[];
  logs: Map<string, LogBuffer>;
  relays: Map<string, LogRelay>;
  controller: AbortController;
  failure: Failure | null;
  /** The failure can be traced to the task's own changes (ruling 8). */
  sendBackable: boolean;
  /** The language of the person who started it: a failure handed to an agent is written in their words. */
  locale: Locale;
  /** The launch task a main-mode failure went to. */
  handedTo: LaunchSetupTask | null;
  /** Lets the environment's managed services go (the last user stops them); null while none are held. */
  releaseServices: (() => Promise<void>) | null;
  /** This start's own name: a caller that gives back "its" start never stops a newer one (release). */
  token: string;
  startedAt: string;
  baselineTaken: boolean;
  /** The agents picked the task up again: nothing in the worktree is put back or recorded from then on (Ruling 35). */
  handedOver: boolean;
  /** `running` once every service is ready; a service that stops after that fails the environment. */
  phase: 'steps' | 'services' | 'running' | 'idle';
  /** Revision captured when the currently ready services started. */
  serviceRevision?: string;
  /** The Preview phase's try-out (startForPreview): nothing of it is saved as the project's recipe. */
  tryout: boolean;
  /** What the current step's own command printed, without Orqestria's lines around it. */
  stepOutput: string[];
  /** The failure's process ended on its own (LaunchError `exited`), so its output says why. */
  failureExited: boolean;
}

/** How the Preview phase's try-out start ended (startForPreview). Reports and reasons are in English: they are stored. */
export type PreviewStart =
  /** `dbCopy`: the app runs on a database copy made for this launch (a test user may be made there, Roadmap design C27). */
  | { state: 'running'; environmentId: string; url: string; dbCopy: boolean; env: NodeJS.ProcessEnv; token?: string }
  /** A native app (a service of kind `app`) runs with its window on screen: `pgid` is the app service's process group. */
  | { state: 'window'; environmentId: string; window: AppWindow; pgid: number; dbCopy: boolean; env: NodeJS.ProcessEnv; token?: string }
  /** A mobile app runs on a virtual phone without a window: `device` is its adb serial, `pgid` the phone's process group. */
  | { state: 'device'; environmentId: string; device: string; app: string; pgid: number; dbCopy: boolean; env: NodeJS.ProcessEnv; token?: string }
  /** `failed`: the step or service id; `exited`: its process ended on its own, and `log` is what it printed. */
  | { state: 'failed'; environmentId: string; sendBack: boolean; report: string; log: string; failed: string; exited: boolean; token?: string }
  /** `programs`: missing programs Orqestria cannot install, which only the person installs or shows. */
  | { state: 'not_started'; reason: string; environmentId?: string; token?: string; programs?: string[] };

/** The lines of a failed step's or service's log a try-out hands back. */
const TRYOUT_LOG_LINES = 80;

interface Prepared {
  project: Project;
  item: WorkItem | null;
  env: EnvRecord;
  resolved: ResolvedRecipe;
  plan: LaunchPlan;
  mainEnv: Map<string, string> | null;
  launchDir: string;
  cwd: string;
}

export class LaunchService {
  private readonly d: {
    enabled?: () => boolean;
    db: Db;
    events: EventStore;
    config: RuntimeConfig;
    projects: ProjectRegistry;
    workItems: WorkItemStore;
    worktrees: WorktreeManager;
    conversation: ConversationService;
    detect?: (dir: string) => Recipe | null;
    programs?: Pick<ProviderProbeRunner, 'runProgram' | 'prepareProgram'>;
    /** The development environment a recipe's `environment` needs (environment/manager.ts); without it they are not prepared. */
    environment?: Pick<EnvironmentManager, 'resolve' | 'prepare'>;
    /** Every output line of an app's services, for the error reports in it (errorTracking.ts). */
    onAppLine?: (projectId: string, line: string) => void;
    /** The project's default branch runs (Open on main): whether its app carries the error reporter is checked there. */
    onMainRunning?: (projectId: string) => void;
    /** Where the set-up and an agent-fixable main failure go (the Agent Hub, made after this service). */
    setup?: () => LaunchSetup | null;
    /** The environment's own managed services (environment/services.ts), started before the first step. */
    services?: Pick<EnvironmentServices, 'acquire'>;
    /** The windows of native apps (launch/nativeApp.ts); without it a service that opens a window cannot be told ready. */
    nativeApps?: Pick<NativeApps, 'windows' | 'ownLauncher' | 'display'>;
    /** Whether the project lets agents' and tests' code open app windows (board setting `desktopApps`). */
    desktopApps?: (projectId: string) => boolean;
    /** Virtual phones for services with a `device` (launch/androidDevice.ts). */
    devices?: AndroidDevices;
    /** Programs installed as apps rather than on PATH (launch/installedPrograms.ts). */
    installedPrograms?: InstalledPrograms;
  };
  private readonly store: LaunchStore;
  private readonly mutex = new KeyedMutex();
  private readonly lives = new Map<string, Live>();
  /** Targets whose start is being planned, so a double click cannot start one twice. */
  private readonly starting = new Set<string>();
  /** Preview places (target and slot) whose start is being planned, so two checks never take the same one. */
  private readonly placing = new Set<string>();
  private readonly pending = new Set<Promise<void>>();
  private readonly unsubscribe: () => void;
  private stopped = false;

  constructor(d: LaunchService['d']) {
    this.d = d;
    this.store = new LaunchStore(d.db);
    this.unsubscribe = d.events.subscribe((event) => this.onEvent(event));
  }

  // ------------------------------------------------------------------ reading

  /** The project's running environments and their URL, without resolving recipes (phone access lists them often). */
  running(projectId: string): Array<{ id: string; workItemId: string | null; url: string | null }> {
    return this.store.list(projectId).filter((env) => env.state === 'running').map((env) => ({ id: env.id, workItemId: env.workItemId, url: env.url }));
  }

  async overview(projectId: string): Promise<LaunchOverview> {
    const project = this.d.projects.get(projectId);
    const environments = this.store.list(projectId);
    const environmentOf = (workItemId: string | null) => environments.find((env) => env.workItemId === workItemId)?.id ?? null;
    const targets: LaunchTargetView[] = this.finishedTasks(projectId).map((task) => ({ kind: 'task', ...task, environmentId: environmentOf(task.workItemId) }));
    targets.push({ kind: 'main', branch: project.defaultBranch, environmentId: environmentOf(null) });
    const overview: LaunchOverview = { targets, environments: environments.map((env) => this.view(env)), recipe: null, setup: this.d.setup?.()?.open(projectId) ?? null };
    try {
      const resolved = this.resolve(project, project.repoPath, null);
      if (resolved) {
        overview.recipe = { source: resolved.source };
        for (const target of resolved.recipe.targets) targets.push({ kind: 'remote', name: target.name, url: target.url });
      }
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      overview.recipeError = error.message;
    }
    return overview;
  }

  /** The plan with its `digest`, which `start` can be given to refuse a plan that changed since. */
  async plan(projectId: string, target: LaunchTargetRef, choices: Record<string, boolean> = {}): Promise<LaunchPlan & { digest: string }> {
    const { plan, resolved } = await this.prepare(projectId, target, choices);
    return { ...plan, digest: planDigest(plan, resolved.recipe.env) };
  }

  /** The text of one log tab: `setup`, or a service id. Empty when there is none (yet). */
  log(environmentId: string, tab: string): string {
    this.store.get(environmentId);
    return this.lives.get(environmentId)?.logs.get(tab)?.text() ?? '';
  }

  /** The project's recipe for the editor: a repo file is in charge when there is one, and is then read-only. */
  async recipe(projectId: string): Promise<{ recipe: Recipe | null; source: RecipeSource | null; editable: boolean }> {
    const project = this.d.projects.get(projectId);
    const resolved = this.resolve(project, project.repoPath, null);
    if (!resolved) return { recipe: null, source: null, editable: true };
    return { recipe: resolved.recipe, source: resolved.source, editable: resolved.source !== 'repo' };
  }

  /**
   * Validates and stores the recipe as `settings.launch`, keeping every other setting (Ruling 25).
   * An empty object is no recipe (a PUT without a body), and while a repo `.orqestria/launch.json`
   * is in charge a saved recipe would never be used, so both are refused.
   */
  saveRecipe(projectId: string, raw: unknown, actor: string): Recipe {
    const project = this.d.projects.get(projectId);
    if (existsSync(join(project.repoPath, RECIPE_FILE))) throw new DomainError('conflict', m.srv_launch_recipe_repo_in_charge({ file: RECIPE_FILE }));
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length === 0) {
      throw new DomainError('validation_error', m.srv_launch_recipe_empty());
    }
    const recipe = parseRecipe(raw);
    this.d.projects.update(projectId, { settings: { ...project.settings, launch: recipe } }, actor);
    return recipe;
  }

  /**
   * The port the person chose for main mode, kept as `settings.launchPort` beside the recipe, so it
   * holds also while a repo `.orqestria/launch.json` is in charge; null forgets it. Task
   * environments keep free ports of their own.
   */
  setPort(projectId: string, port: number | null, actor: string): { port: number | null } {
    if (port !== null && !(Number.isInteger(port) && port >= 1 && port <= 65535)) {
      throw new DomainError('validation_error', m.srv_launch_port_invalid());
    }
    const project = this.d.projects.get(projectId);
    const { [PORT_SETTING]: _old, ...rest } = project.settings;
    this.d.projects.update(projectId, { settings: port === null ? rest : { ...rest, [PORT_SETTING]: port } }, actor);
    return { port };
  }

  /** Open project on a project without a usable recipe: an agent makes it openable (spec 4.2); an open such task is given again. */
  startSetup(projectId: string, actor: string): LaunchSetupTask & { existing: boolean } {
    const project = this.d.projects.get(projectId);
    const setup = this.d.setup?.();
    if (!setup) throw new DomainError('conflict', m.srv_launch_shutting_down());
    // A recipe that is there but cannot be read: the agent starts from the reason.
    let failure: string | undefined;
    try {
      this.resolve(project, project.repoPath, null);
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      failure = error.message;
    }
    return setup.start(projectId, failure ? { failure } : {}, actor);
  }

  detectNow(projectId: string): Recipe | null {
    const project = this.d.projects.get(projectId);
    return this.detector(project.repoPath);
  }

  /**
   * The project's launch recipe and non-stopped environments for an Agent Hub prompt: how the
   * project is currently started, where that recipe comes from, and any failure or running state.
   */
  snapshot(projectId: string): { recipe: Recipe | null; source: RecipeSource | null; error: string | null; environments: EnvironmentView[] } {
    const project = this.d.projects.get(projectId);
    const environments = this.store.list(projectId).map((env) => this.view(env)).filter((env) => env.state !== 'stopped');
    try {
      const resolved = this.resolve(project, project.repoPath, null);
      return { recipe: resolved?.recipe ?? null, source: resolved?.source ?? null, error: null, environments };
    } catch (error) {
      return { recipe: null, source: null, error: error instanceof Error ? error.message : String(error), environments };
    }
  }

  /**
   * Applies a launch recipe proposed in the Agent Hub: writes `.orqestria/launch.json` when the
   * repository file is in charge, otherwise stores `settings.launch`, and clears any failed
   * environment of the project so the next Open project plans from the updated recipe.
   */
  applyRecipe(projectId: string, raw: unknown, actor: string): { recipe: Recipe; source: 'repo' | 'settings' } {
    const project = this.d.projects.get(projectId);
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length === 0) {
      throw new DomainError('validation_error', m.srv_launch_recipe_empty());
    }
    const recipe = parseRecipe(raw);
    const file = join(project.repoPath, RECIPE_FILE);
    let source: 'repo' | 'settings';
    if (existsSync(file)) {
      writeFileSync(file, `${JSON.stringify(recipe, null, 2)}\n`, 'utf8');
      source = 'repo';
    } else {
      this.d.projects.update(projectId, { settings: { ...project.settings, launch: recipe } }, actor);
      source = 'settings';
    }
    for (const env of this.store.list(projectId)) {
      if (env.state === 'failed') void this.stopEnvironment(env.id, actor).catch(() => undefined);
    }
    return { recipe, source };
  }

  // ------------------------------------------------------------------ starting

  /** Returns at once with the environment `preparing`; the steps and services run in the background. */
  async start(projectId: string, target: LaunchTargetRef, choices: Record<string, boolean>, actor: string, commitMessage?: string, digest?: string): Promise<EnvironmentView> {
    if (this.d.enabled?.() === false) throw new DomainError('conflict', m.srv_core_power_blocked());
    if (this.stopped) throw new DomainError('conflict', m.srv_launch_shutting_down());
    const key = `${projectId}:${target.kind === 'task' ? target.workItemId : ''}`;
    if (this.starting.has(key)) throw new DomainError('conflict', m.srv_launch_already_starting());
    this.starting.add(key);
    try {
      const prepared = await this.prepare(projectId, target, choices);
      const { plan, env } = prepared;
      // The reason lets a client know this refusal whatever language its message is in.
      if (digest !== undefined && digest !== planDigest(plan, prepared.resolved.recipe.env)) throw new DomainError('conflict', m.srv_launch_plan_changed(), { reason: 'plan_changed' });
      if (plan.alreadyServing) {
        throw new DomainError('conflict', plan.url !== null ? m.srv_launch_already_serving_url({ url: plan.url }) : m.srv_launch_already_serving_port({ port: String(plan.ports.app) }));
      }
      // Each blocker is a message already rendered in the request's language.
      if (plan.blockers.length > 0) throw new DomainError('conflict', verbatim(plan.blockers.join(' ')), { blockers: plan.blockers });
      const message = commitMessage?.trim();
      if (plan.steps.some((step) => step.on && step.action.type === 'git-commit') && !message) {
        throw new DomainError('validation_error', m.srv_launch_commit_message_needed());
      }
      if (env.mode === 'task') this.assertCapacity(env.id);
      if (this.stopped) throw new DomainError('conflict', m.srv_launch_shutting_down());
      // Checked again with no await before `preparing`: the agents may have picked the task up while
      // the plan was built, and a lifecycle event from now on sees the environment and tears it down.
      if (prepared.item) this.assertFinished(prepared.item.id);
      this.forget(env.id);
      const live = this.newLive(prepared, actor, choices, message);
      this.lives.set(env.id, live);
      this.setState(env.id, 'preparing', actor, { error: null, url: null });
      this.publish(env.id);
      this.work(live, () => this.runSteps(live, 0));
      return this.view(this.store.get(env.id));
    } finally {
      this.starting.delete(key);
    }
  }

  /**
   * The Preview phase's try-out (tryout.ts): starts a task's app while its run is on, the way task
   * mode does, and settles when the app is up, has failed, or could not start. Not one of the
   * person's three environments (the try-outs run one at a time), and a detected recipe is not saved.
   * The caller always gives the environment back with `release` once it has the pictures, or at once
   * when it is not running; an aborted signal stops the start.
   */
  /** `signIn`: the settings of a test sign-in for this start alone (roadmap/login.ts `beforeStart`); a task's start only. */
  async startForPreview(projectId: string, workItemId: string | null, signal: AbortSignal, options: { cwd?: string; signIn?: Record<string, string> } = {}): Promise<PreviewStart> {
    if (this.d.enabled?.() === false) throw new DomainError('conflict', m.srv_core_power_blocked());
    if (this.stopped) return { state: 'not_started', reason: m.srv_launch_shutting_down() };
    let prepared: Prepared;
    // A start in a folder of its own runs beside another check's preview instead of ending it.
    const slot = options.cwd ? this.freeSlot(projectId, workItemId) : 0;
    const place = placeOf(projectId, workItemId, slot);
    this.placing.add(place);
    try {
      const target: LaunchTargetRef = workItemId === null ? { kind: 'main' } : { kind: 'task', workItemId };
      prepared = await withBaseLocale(() => this.prepare(projectId, target, {}, { tryout: true, slot, ...(options.cwd ? { cwd: options.cwd } : {}), ...(options.signIn ? { signIn: options.signIn } : {}) }));
    } catch (error) {
      if (error instanceof DomainError) return { state: 'not_started', reason: error.message };
      throw error;
    } finally {
      // Nothing awaits between here and `preparing`, which holds the place from then on.
      this.placing.delete(place);
    }
    const { plan, env } = prepared;
    if (plan.blockers.length > 0) {
      const programs = plan.missingPrograms.filter((program) => !program.tool).map((program) => program.binary);
      return { state: 'not_started', reason: plan.blockers.join(' '), environmentId: env.id, ...(programs.length > 0 ? { programs } : {}) };
    }
    this.forget(env.id);
    const live = this.newLive(prepared, SYSTEM, {}, undefined, true);
    this.lives.set(env.id, live);
    const abort = () => live.controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    try {
      this.setState(env.id, 'preparing', SYSTEM, { error: null, url: null });
      this.publish(env.id);
      if (signal.aborted) abort();
      const work = this.mutex.run(env.id, () => withBaseLocale(() => this.runSteps(live, 0)));
      this.track(work);
      await work.catch(() => undefined);
      const row = this.store.get(env.id);
      if (row.state === 'running' && !live.controller.signal.aborted) {
        // A reserved port is not a running app. Environment-only and non-web recipes
        // can finish successfully without starting an HTTP service.
        const url = row.url;
        const dbCopy = live.plan.database.mode === 'copy' && live.plan.database.copyName !== null;
        if (url !== null) return { state: 'running', environmentId: env.id, url, dbCopy, env: processEnv(live), token: live.token };
        const shown = await this.appWindow(live);
        if (shown) return { state: 'window', environmentId: env.id, ...shown, dbCopy, env: processEnv(live), token: live.token };
        const phone = live.services.find((service) => service.device && service.proc?.pid);
        if (phone) return { state: 'device', environmentId: env.id, device: phone.device!, app: phone.plan.device!.id, pgid: phone.proc!.pid!, dbCopy, env: processEnv(live), token: live.token };
        return { state: 'not_started', reason: withBaseLocale(() => m.srv_launch_tryout_no_app()), environmentId: env.id, token: live.token };
      }
      if (row.state === 'failed' && live.failure) {
        return {
          state: 'failed', environmentId: env.id, sendBack: live.sendBackable, report: withBaseLocale(() => this.failureReport(live, row)),
          log: this.failureLog(live), failed: this.failedId(live), exited: live.failureExited, token: live.token,
        };
      }
      return { state: 'not_started', reason: row.error ?? withBaseLocale(() => m.srv_launch_tryout_stopped()), environmentId: env.id, token: live.token };
    } catch (error) {
      // Whatever went wrong after the start, nothing of it stays running or placed in the worktree.
      await this.release(env.id).catch((cause: unknown) => console.error('launch: could not give a try-out back', cause));
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  /** The first place beside the target's own that no other check's preview uses. The person's own running app is not one to run beside: that start is refused. */
  private freeSlot(projectId: string, workItemId: string | null): number {
    const on = (env: EnvRecord | null) => env !== null && (env.state === 'preparing' || env.state === 'running');
    const own = this.store.forTarget(projectId, workItemId);
    if (own && on(own) && !this.lives.get(own.id)?.tryout) return 0;
    for (let slot = 1; ; slot++) {
      if (!this.placing.has(placeOf(projectId, workItemId, slot)) && !on(this.store.forTarget(projectId, workItemId, slot))) return slot;
    }
  }

  /**
   * A Roadmap check run on the default branch (Roadmap design §7.3, C22): the try-out's start in `cwd`, a
   * temporary worktree the caller made, under the work item `keyWorkItemId` (an environment belongs to a
   * work item), with a database copy whenever there is a database to copy. Given back with `release`.
   */
  startForCheck(projectId: string, keyWorkItemId: string, cwd: string, signal: AbortSignal, signIn?: Record<string, string>): Promise<PreviewStart> {
    if (this.d.enabled?.() === false) throw new DomainError('conflict', m.srv_core_power_blocked());
    return this.startForPreview(projectId, keyWorkItemId, signal, { cwd, ...(signIn ? { signIn } : {}) });
  }

  /** Gives a try-out's environment back: stops it, takes back what was placed in the worktree, keeps a database copy. */
  async release(environmentId: string, token?: string): Promise<void> {
    // Given with the start's token: only that start, never one that began after it (another try, the person's Open).
    if (token !== undefined && this.lives.get(environmentId)?.token !== token) return;
    await this.teardown(environmentId, 'clear', SYSTEM);
  }

  /** Whether the project has a recipe to start it with (its repo file, its settings or a detected one); an invalid one is none. */
  /** Whether the recipe that starts `cwd` has a native app (a service of kind `app`). */
  hasAppService(project: Project, cwd = project.repoPath): boolean {
    try {
      return this.resolve(project, cwd, null)?.recipe.services.some((service) => service.kind === 'app') ?? false;
    } catch {
      return false;
    }
  }

  hasRecipe(project: Project, cwd = project.repoPath): boolean {
    try {
      return this.resolve(project, cwd, null) !== null;
    } catch {
      return false;
    }
  }

  /** Runs the failed step again (or starts the services again), and goes on from there. */
  retry(environmentId: string, actor: string): EnvironmentView {
    const live = this.failedLive(environmentId, 'retried');
    const failure = live.failure!;
    this.reopen(live, actor);
    if (failure.kind === 'environment') {
      // Preparing again comes first; the steps follow as on a fresh start.
      this.work(live, () => this.runSteps(live, 0));
    } else if (failure.kind === 'step') {
      live.steps[failure.index]!.view.status = 'pending';
      this.work(live, () => this.runSteps(live, failure.index));
    } else {
      this.work(live, () => this.startServices(live));
    }
    this.publish(environmentId);
    return this.view(this.store.get(environmentId));
  }

  /** Leaves the failed step (or service) out and goes on with the next. */
  skip(environmentId: string, actor: string): EnvironmentView {
    const live = this.failedLive(environmentId, 'skipped');
    const failure = live.failure!;
    const refusal = this.skipRefusal(live, failure);
    if (refusal !== null) throw new DomainError('conflict', refusal);
    this.reopen(live, actor);
    if (failure.kind === 'environment') return this.view(this.store.get(environmentId));
    if (failure.kind === 'step') {
      live.steps[failure.index]!.view.status = 'skipped';
      this.work(live, () => this.runSteps(live, failure.index + 1));
    } else {
      const service = live.services[failure.index]!;
      service.skipped = true;
      service.view.status = 'stopped';
      this.work(live, () => this.startServices(live));
    }
    this.publish(environmentId);
    return this.view(this.store.get(environmentId));
  }

  /**
   * Stop all: the services stop and the files the steps left in the worktree are removed; what
   * Orqestria placed there (`.env`, dependency clones) and the database copy stay for the next start.
   */
  async stopEnvironment(environmentId: string, actor: string): Promise<EnvironmentView> {
    this.store.get(environmentId);
    this.lives.get(environmentId)?.controller.abort();
    // What the stop records (log lines, the error, a failed cleanup) is read later by anyone, so it is in English (locale.ts).
    await this.mutex.run(environmentId, () => withBaseLocale(() => this.halt(environmentId, actor)));
    return this.view(this.store.get(environmentId));
  }

  /**
   * Restart: the services of a running environment stop and start again, with the plan this start
   * was made with. No step runs (no git, install, migration, copy or `.env`): what runs is what the
   * person saw in the Plan when they started it. Returns at once in `preparing`.
   */
  async restart(environmentId: string, actor: string): Promise<EnvironmentView> {
    const env = this.store.get(environmentId);
    const live = this.lives.get(environmentId);
    if (env.state !== 'running' || !live || live.phase !== 'running') throw new DomainError('conflict', m.srv_launch_restart_not_running());
    if (this.stopped) throw new DomainError('conflict', m.srv_launch_shutting_down());
    live.actor = actor;
    // From here on an exit is the restart's own, not a crash.
    live.phase = 'idle';
    this.setState(environmentId, 'preparing', actor, { error: null, url: null });
    this.publish(environmentId);
    this.work(live, () => this.restartServices(live));
    return this.view(this.store.get(environmentId));
  }

  /** Reuses the approved service plan, ports and data; setup and migration steps never run here. */
  private async restartServices(live: Live): Promise<void> {
    await this.stopServices(live);
    if (this.gone(live)) return;
    for (const service of live.services) {
      if (!service.skipped) service.view.status = 'pending';
    }
    await this.startServices(live);
  }

  /**
   * Sends the failure to the task as a change request with the end of the log. With an open run
   * (a pending approval) the agents get it now; a done task without one only keeps it for its next
   * run, and the answer says so.
   */
  sendBack(environmentId: string, actor: string): { sentBack: boolean; message: string } {
    const env = this.store.get(environmentId);
    const live = this.lives.get(environmentId);
    if (env.state !== 'failed' || !live?.failure || !live.sendBackable || env.workItemId === null) {
      throw new DomainError('conflict', m.srv_launch_send_back_not_task());
    }
    // The body is model input (the agents read it), so it is English; the answer stays in the asker's language.
    const body = withBaseLocale(() => this.failureReport(live, env));
    if (this.hasOpenRun(env.workItemId)) {
      const { effect } = this.d.conversation.post(env.workItemId, { kind: 'change_request', body, generated: true }, actor);
      return { sentBack: true, message: m.srv_launch_send_back_sent({ effect }) };
    }
    // Ruling 19: with no open run, a comment, which the person sees and the task's next run reads.
    this.d.conversation.post(env.workItemId, { kind: 'comment', body, generated: true }, actor);
    return { sentBack: false, message: m.srv_launch_send_back_comment() };
  }

  // ------------------------------------------------------------------ lifecycle

  /**
   * After a restart: process groups this service started and that still run are stopped (a pid is
   * trusted only when its process started within 15 s of the record), environments read as
   * stopped, and the environments of tasks that moved on while Orqestria was down are torn down.
   */
  async recover(): Promise<void> {
    await Promise.all(this.store.liveProcesses().map((process) => this.stopRecorded(process)));
    const rows = this.d.db.prepare("SELECT id FROM launch_environments WHERE state != 'stopped'").all() as Array<{ id: string }>;
    for (const { id } of rows) {
      if (!this.lives.has(id)) this.setState(id, 'stopped', SYSTEM, {});
    }
    const tasks = this.d.db.prepare("SELECT id FROM launch_environments WHERE mode = 'task'").all() as Array<{ id: string }>;
    for (const { id } of tasks) {
      // One environment that cannot be cleaned up does not keep the others from it (M6).
      try {
        const kind = this.leftBehind(this.store.get(id));
        if (kind) await this.teardown(id, kind, SYSTEM);
        // A shutdown cannot wait for files to be removed: the strays of a stopped environment go now.
        else await this.mutex.run(id, () => this.removeStrays(id, SYSTEM));
      } catch (error) {
        console.error(`launch: could not clean up environment ${id} after the restart`, error);
      }
    }
  }

  /** Stop owned services without tearing down their files or database copies. */
  async suspendPower(): Promise<void> {
    const stopping: Promise<void>[] = [];
    for (const live of this.lives.values()) {
      live.controller.abort();
      live.phase = 'idle';
      for (const service of live.services) service.proc?.kill();
      for (const relay of live.relays.values()) relay.close();
      const state = this.store.get(live.envId).state;
      if (state === 'preparing' || state === 'running') this.setState(live.envId, 'stopped', SYSTEM, {});
      stopping.push(this.stopServices(live).finally(() => this.releaseManagedServices(live)));
    }
    await Promise.all(stopping);
  }

  /** Shutdown: signal service groups synchronously before the process exits. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubscribe();
    for (const live of this.lives.values()) {
      live.controller.abort();
      live.phase = 'idle';
      for (const service of live.services) service.proc?.kill();
      for (const relay of live.relays.values()) relay.close();
      try {
        if (!this.d.db.isOpen) continue;
        const state = this.store.get(live.envId).state;
        if (state === 'preparing' || state === 'running') this.setState(live.envId, 'stopped', SYSTEM, {});
      } catch (error) {
        console.error(`launch: could not record that environment ${live.envId} stopped`, error);
      }
    }
  }

  /** Resolves once the background work (starts, stops, teardowns) has finished (tests, shutdown). */
  async idle(): Promise<void> {
    // Lifecycle handlers schedule their cleanup in setImmediate to outlive event transactions.
    await new Promise<void>((resolve) => setImmediate(resolve));
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  // ------------------------------------------------------------------ planning

  private async prepare(projectId: string, target: LaunchTargetRef, choices: Record<string, boolean>, options: { tryout?: boolean; slot?: number; cwd?: string; signIn?: Record<string, string> } = {}): Promise<Prepared> {
    const project = this.d.projects.get(projectId);
    let item: WorkItem | null = null;
    let cwd = options.cwd ?? project.repoPath;
    let branch: string | null = null;
    if (target.kind === 'task') {
      item = this.d.workItems.get(target.workItemId);
      if (item.projectId !== projectId) throw new DomainError('not_found', m.srv_launch_task_not_in_project(), { workItemId: target.workItemId });
      // The Preview phase tries the app out while its run is on; no agent works in the worktree then.
      if (!options.tryout) this.assertFinished(item.id);
      if (options.cwd) {
        // A check run's own temporary worktree, detached at the commit it checks.
        cwd = options.cwd;
      } else {
        const worktree = this.d.worktrees.forWorkItem(item.id);
        if (!worktree || worktree.status !== 'active') throw new DomainError('not_found', m.srv_launch_no_worktree(), { workItemId: item.id });
        cwd = worktree.path;
        branch = worktree.branch;
      }
    }
    const workItemId = item?.id ?? null;
    const slot = options.slot ?? 0;
    let existing = this.store.forTarget(projectId, workItemId, slot);
    if (existing && (existing.state === 'preparing' || existing.state === 'running')) {
      const live = this.lives.get(existing.id);
      if (live?.tryout) {
        await this.release(existing.id, live.token);
        existing = this.store.forTarget(projectId, workItemId, slot);
      } else {
        throw new DomainError('conflict', m.srv_launch_already_running(), { environmentId: existing.id });
      }
    }
    const found = this.resolve(project, cwd, await this.defaultBranchFile(project, cwd));
    if (!found) throw new DomainError('validation_error', m.srv_launch_no_recipe());
    // The port the person chose for their own checkout wins over the recipe's (`setPort`).
    const chosen = personPortOf(project.settings);
    const resolved = chosen !== undefined && target.kind === 'main' && !options.tryout ? { ...found, recipe: withMainPort(found.recipe, chosen) } : found;
    let env = await this.ensureEnvironment(project, target, workItemId, cwd, resolved.recipe, existing, options.tryout, slot);
    const launchDir = this.launchDir(projectId, workItemId, slot);
    const mainEnv = target.kind === 'task' ? readMainEnv(project.repoPath) : null;
    // Start data the recipe makes itself is made anew for every check, inside the check's own folder, and goes with it:
    // what one reviewer tried out must not be what the next check finds.
    let dbDir: string | undefined;
    if (slot > 0 && resolved.recipe.database?.taskStrategy === 'initialize' && readDbConfig(mainEnv ?? new Map(), project.repoPath, resolved.recipe.database)?.connection === 'sqlite') {
      dbDir = join(cwd, `${TRY_DIR}${randomUUID().slice(0, 8)}`);
      // What an earlier check left on record was in a folder that is gone.
      env = this.store.update(env.id, { dbCopy: null, strays: [] });
    }
    // Only read here: what the machine already has and what preparing would add (nothing installs before a start).
    const environment = resolved.recipe.environment && this.d.environment ? await this.d.environment.resolve(resolved.recipe.environment) : undefined;
    const input: Omit<PlanInput, 'facts'> = { project, target, cwd, branch, workItemTitle: item?.title ?? project.name, env, resolved, mainEnv, launchDir, ...(dbDir ? { dbDir } : {}), choices, ...(options.tryout ? { tryout: true } : {}), ...(environment ? { environment } : {}), ...(options.signIn ? { signIn: options.signIn } : {}) };
    let facts: PlanFacts;
    try {
      facts = await gatherFacts(input, this.d.programs, this.d.installedPrograms);
    } catch (error) {
      if (error instanceof LaunchError) throw new DomainError('conflict', error.message);
      throw error;
    }
    const plan = applyChoices(buildPlan({ ...input, facts }), choices);
    return { project, item, env, resolved, plan, mainEnv, launchDir, cwd };
  }

  private detector(dir: string): Recipe | null {
    return (this.d.detect ?? detectRecipe)(dir);
  }

  private resolve(project: Project, dir: string, defaultBranchFile: string | null): ResolvedRecipe | null {
    return resolveRecipe({ dir, settings: project.settings, defaultBranchFile, detect: (folder) => this.detector(folder) });
  }

  /** The default branch's `.orqestria/launch.json`, to badge what a branch changed in it; null when there is none. */
  private async defaultBranchFile(project: Project, dir: string): Promise<string | null> {
    if (!existsSync(join(dir, RECIPE_FILE))) return null;
    const branch = project.defaultBranch;
    if (branch === '' || branch.startsWith('-')) return null;
    const result = await git(project.repoPath, ['show', `${branch}:${RECIPE_FILE}`], { allowFailure: true });
    return result.exitCode === 0 ? result.stdout : null;
  }

  /**
   * The target's environment, made on first use: a free port for every port name of the recipe,
   * except main mode's `app` when the recipe says which port the person's own setup uses
   * (`mainPortOf`, ruling 13). Ports stay with the environment while it is on. Stopped (or failed,
   * with its services stopped), it gives up a port another program took meanwhile for a free one,
   * and a name the recipe gained later gets a port of its own. The person's own main port is never
   * moved: what answers there is their app, opened rather than started.
   */
  private async ensureEnvironment(project: Project, target: LaunchTargetRef, workItemId: string | null, cwd: string, recipe: Recipe, existing: EnvRecord | null, tryout = false, slot = 0): Promise<EnvRecord> {
    const names = portNames(recipe);
    const own = target.kind === 'main' && !tryout ? mainPortOf(recipe) : undefined;
    if (existing) {
      const patch: EnvPatch = {};
      const ports = { ...existing.ports };
      const repick: string[] = [];
      for (const name of names) {
        const port = ports[name];
        if (name === 'app' && own !== undefined) {
          if (port !== own) ports.app = own;
        } else if (port === undefined || !(await isPortFree(port))) {
          repick.push(name);
        }
      }
      Object.assign(ports, await this.freePorts(repick));
      if (JSON.stringify(ports) !== JSON.stringify(existing.ports)) patch.ports = ports;
      if (existing.cwd !== cwd) {
        patch.cwd = cwd;
        // Install receipts describe files in one checkout, not the task identity.
        // A new review snapshot has fresh outputs even when its manifests are identical.
        patch.installStamps = {};
      }
      return Object.keys(patch).length > 0 ? this.store.update(existing.id, patch) : existing;
    }
    const ports = own !== undefined
      ? { app: own, ...(await this.freePorts(names.filter((name) => name !== 'app'))) }
      : await this.freePorts(names);
    try {
      return this.store.create({ projectId: project.id, workItemId, mode: target.kind, slot, cwd, ports });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      return this.store.forTarget(project.id, workItemId, slot)!;
    }
  }

  /** A free port per name, none of them one that another environment already holds. */
  private async freePorts(names: string[]): Promise<Record<string, number>> {
    const rows = this.d.db.prepare('SELECT ports FROM launch_environments').all() as Array<{ ports: string }>;
    const taken = new Set(rows.flatMap((row) => Object.values(JSON.parse(row.ports) as Record<string, number>)));
    const ports: Array<[string, number]> = [];
    for (const name of names) {
      let port = await freePort();
      for (let tries = 0; taken.has(port) && tries < 20; tries++) port = await freePort();
      taken.add(port);
      ports.push([name, port]);
    }
    return Object.fromEntries(ports);
  }

  private launchDir(projectId: string, workItemId: string | null, slot = 0): string {
    return join(this.d.config.home, 'launch', projectId, `${workItemId ?? 'main'}${slot === 0 ? '' : `-${slot}`}`);
  }

  /** Finished tasks that are not merged yet and still have their worktree, newest first. */
  private finishedTasks(projectId: string): Array<{ workItemId: string; title: string; state: 'waiting_approval' | 'done'; finishedAt: string }> {
    return this.d.db.prepare(`
      SELECT w.id AS workItemId, w.title, w.state, w.updated_at AS finishedAt FROM work_items w
      WHERE w.project_id = ? AND ${FINISHED_TASK}
        AND EXISTS (SELECT 1 FROM worktrees t WHERE t.work_item_id = w.id AND t.status = 'active')
      ORDER BY w.updated_at DESC, w.rowid DESC
    `).all(projectId) as Array<{ workItemId: string; title: string; state: 'waiting_approval' | 'done'; finishedAt: string }>;
  }

  /**
   * Task mode runs only for a finished task that is not merged yet: anything else is a folder the
   * agents may be working in, where a review environment would revert their edits.
   */
  private assertFinished(workItemId: string): void {
    if (this.d.db.prepare(`SELECT 1 FROM work_items w WHERE w.id = ? AND ${FINISHED_TASK}`).get(workItemId)) return;
    const item = this.d.workItems.get(workItemId);
    throw new DomainError('conflict', m.srv_launch_task_not_finished(), { workItemId, state: item.state });
  }

  /** At most three task environments preparing or running; the details name the oldest, so the person can stop it. */
  private assertCapacity(environmentId: string): void {
    const busy = this.d.db.prepare(`
      SELECT id, project_id AS projectId, work_item_id AS workItemId, updated_at AS updatedAt FROM launch_environments
      WHERE mode = 'task' AND slot = 0 AND state IN ('preparing', 'running') AND id != ?
    `).all(environmentId) as Array<{ id: string; projectId: string; workItemId: string; updatedAt: string }>;
    if (busy.length < MAX_TASK_ENVIRONMENTS) return;
    const started = busy
      .map((row) => ({ ...row, startedAt: this.lives.get(row.id)?.startedAt ?? row.updatedAt }))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const oldest = started[0]!;
    let title: string | null = null;
    try {
      title = this.d.workItems.get(oldest.workItemId).title;
    } catch {
      title = null;
    }
    const message = title
      ? m.srv_launch_capacity_oldest({ count: MAX_TASK_ENVIRONMENTS, title })
      : m.srv_launch_capacity({ count: MAX_TASK_ENVIRONMENTS });
    throw new DomainError('conflict', message, {
      limit: MAX_TASK_ENVIRONMENTS,
      oldest: { environmentId: oldest.id, projectId: oldest.projectId, workItemId: oldest.workItemId, title, startedAt: oldest.startedAt },
    });
  }

  // ------------------------------------------------------------------ the run

  private newLive(prepared: Prepared, actor: string, choices: Record<string, boolean>, commitMessage: string | undefined, tryout = false): Live {
    const { env, plan } = prepared;
    const base = programAccess(prepared.cwd, plan.ports, prepared.resolved.recipe.database, {
      env: prepared.mainEnv ?? projectEnvironment(prepared.project.repoPath), repoPath: prepared.project.repoPath,
      ...(plan.database.mode === 'copy' && plan.database.copyName ? { copyName: plan.database.copyName, copyRoot: this.d.config.home } : {}),
    });
    // A mobile app's build steps read the Android SDK and Java.
    const android = prepared.resolved.recipe.services.some((service) => service.device) ? androidBuild(process.env, homedir(), process.platform).readPaths : [];
    // An app the person installed inside their home folder (~/Applications) is hidden from the sandbox otherwise.
    const extra = [...android, ...(this.d.installedPrograms?.readable() ?? [])];
    const access = extra.length > 0 ? { ...base, readPaths: [...(base.readPaths ?? []), ...extra] } : base;
    return {
      envId: env.id,
      projectId: env.projectId,
      workItemId: env.workItemId,
      mode: env.mode,
      cwd: prepared.cwd,
      repoPath: prepared.project.repoPath,
      launchDir: prepared.launchDir,
      actor,
      choices: { ...choices },
      commitMessage,
      plan,
      resolved: prepared.resolved,
      mainEnv: prepared.mainEnv,
      programAccess: access,
      reporterEnv: { ORQESTRIA_ENVIRONMENT: env.mode === 'task' ? 'task' : 'local' },
      steps: plan.steps.filter((step) => step.on).map((step) => ({ plan: step, view: { id: step.id, label: step.label, status: 'pending', durationMs: null } })),
      services: plan.services.filter((service) => service.on).map((service) => ({
        plan: service,
        view: { id: service.id, label: service.label, status: 'pending', pid: null, url: null, ...(service.kind === 'app' ? { window: true as const } : {}) },
        proc: null,
        processId: null,
        skipped: false,
        output: [],
      })),
      logs: new Map(),
      relays: new Map(),
      controller: new AbortController(),
      failure: null,
      sendBackable: false,
      locale: getLocale(),
      handedTo: null,
      releaseServices: null,
      token: randomUUID(),
      startedAt: new Date().toISOString(),
      baselineTaken: false,
      handedOver: false,
      phase: 'steps',
      tryout,
      stepOutput: [],
      failureExited: false,
    };
  }

  /**
   * Runs `fn` under the environment's lock, in the background; a failure it does not handle is logged.
   * It outlives the request that started it, so its log lines and the failure it stores are in
   * English (locale.ts), whichever language that request asked for.
   */
  private work(live: Live, fn: () => Promise<void>): void {
    this.track(this.mutex.run(live.envId, () => withBaseLocale(async () => {
      try {
        await fn();
      } catch (error) {
        if (!this.gone(live)) console.error(`launch: environment ${live.envId} failed unexpectedly`, error);
      }
    })));
  }

  private track(promise: Promise<void>): void {
    const tracked = promise.catch((error: unknown) => console.error('launch: background work failed', error)).finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
  }

  /** This start no longer matters: stopped, shut down, or replaced by a newer start. */
  private gone(live: Live): boolean {
    return this.stopped || live.controller.signal.aborted || !this.d.db.isOpen || this.lives.get(live.envId) !== live;
  }

  private tools(live: Live): StepTools {
    return {
      store: this.store,
      signal: live.controller.signal,
      ...(this.d.programs ? { programs: this.d.programs } : {}),
      log: (line) => this.write(live, SETUP_TAB, line),
      output: (line) => {
        live.stepOutput.push(line);
        if (live.stepOutput.length > TRYOUT_LOG_LINES) live.stepOutput.shift();
      },
    };
  }

  /** The steps from `from` on, in plan order, then the services. */
  private async runSteps(live: Live, from: number): Promise<void> {
    live.phase = 'steps';
    if (from === 0 && !(await this.prepareEnvironment(live))) return;
    for (let index = from; index < live.steps.length; index++) {
      const step = live.steps[index]!;
      if (this.gone(live)) return;
      step.view.status = 'running';
      live.stepOutput = [];
      this.publish(live.envId);
      const began = Date.now();
      let failed = false;
      let error: unknown;
      try {
        if (live.mode === 'task' && !live.baselineTaken) {
          // What git shows before the first step; everything a step adds on top is put back or taken back.
          this.store.update(live.envId, { baseline: await snapshot(live.cwd) });
          live.baselineTaken = true;
        }
        await runPlanStep(live, step.plan, this.tools(live));
      } catch (caught) {
        failed = true;
        error = caught;
      }
      // Done, failed or stopped: what the step changed in the task folder is put back or recorded (I2).
      const unclean = await this.cleanAfter(live);
      if (this.gone(live)) return;
      if (failed || unclean !== null) {
        step.view.status = 'failed';
        step.view.durationMs = Date.now() - began;
        if (failed && unclean !== null) this.write(live, SETUP_TAB, `✗ ${unclean}`);
        this.fail(live, { kind: 'step', index }, failed ? error : new LaunchError(unclean!, 'environment'), failed ? unclean : null);
        return;
      }
      step.view.status = 'done';
      step.view.durationMs = Date.now() - began;
      this.write(live, SETUP_TAB, `✓ ${step.plan.label} (${m.srv_launch_log_seconds({ seconds: seconds(step.view.durationMs) })})`);
      this.publish(live.envId);
    }
    await this.startServices(live);
  }

  /**
   * Before the first step: the recipe's declared environment, with only its gap installed (spec
   * section 6.0), and its bin folder first on PATH for every step and service. False when it failed.
   */
  private async prepareEnvironment(live: Live): Promise<boolean> {
    const needs = live.resolved.recipe.environment;
    if (!needs || !this.d.environment) return true;
    this.write(live, SETUP_TAB, m.srv_launch_log_environment());
    try {
      const owner = live.workItemId ? `task:${live.workItemId}` : `project:${live.projectId}`;
      const { bin } = await this.d.environment.prepare(owner, needs, { cwd: live.cwd, log: (line) => this.write(live, SETUP_TAB, line), signal: live.controller.signal });
      live.programAccess = { ...(live.programAccess ?? { allowedLoopbackPorts: Object.values(live.plan.ports) }), pathPrefix: bin };
      this.write(live, SETUP_TAB, `✓ ${m.srv_launch_log_environment_ready()}`);
      await this.startManagedServices(live, owner, needs.services, bin);
      return !this.gone(live);
    } catch (error) {
      if (this.gone(live)) return false;
      this.fail(live, { kind: 'environment' }, error);
      return false;
    }
  }

  /**
   * The environment's own services (spec section 7), before the steps that may need them: started or
   * joined for the environment's owner, reached through their connection variables and ports, and
   * kept until the environment stops. A project whose `.env` points Redis somewhere that is not this
   * computer keeps that address: its target is not rewritten, and the log says so.
   */
  private async startManagedServices(live: Live, owner: string, needs: ServiceRequirement[], bin: string): Promise<void> {
    if (!needs.length || !this.d.services || live.releaseServices) return;
    const external = externalRedisHost(live.mainEnv ?? projectEnvironment(live.cwd));
    if (external !== null) {
      for (const need of needs) this.write(live, SETUP_TAB, m.srv_launch_log_managed_external({ id: need.id, host: external }));
      return;
    }
    const { connections, release } = await this.d.services.acquire(owner, needs, bin, { log: (line) => this.write(live, SETUP_TAB, line) });
    if (this.gone(live)) {
      await release();
      return;
    }
    live.releaseServices = release;
    live.serviceEnv = Object.assign({}, ...connections.map((connection) => connection.env)) as Record<string, string>;
    const access = live.programAccess ?? { allowedLoopbackPorts: Object.values(live.plan.ports) };
    live.programAccess = {
      ...access,
      allowedLoopbackPorts: [...new Set([...(access.allowedLoopbackPorts ?? []), ...connections.map((connection) => connection.port)])],
      applicationEnv: { ...access.applicationEnv, ...live.serviceEnv },
    };
    for (const connection of connections) this.write(live, SETUP_TAB, `✓ ${m.srv_launch_log_managed_ready({ id: connection.id, port: String(connection.port) })}`);
  }

  /** Lets the managed services of this start go; the last user stops them, their data stays. */
  private async releaseManagedServices(live: Live): Promise<void> {
    const release = live.releaseServices;
    live.releaseServices = null;
    live.serviceEnv = undefined;
    await release?.().catch((error: unknown) => console.error(`launch: could not stop the services of environment ${live.envId}`, error));
  }

  /** Starts every service that is on and not skipped, and waits until each is ready; the first that fails stops the others. */
  private async startServices(live: Live): Promise<void> {
    if (this.gone(live)) return;
    live.phase = 'services';
    const services = live.services.filter((service) => !service.skipped);
    // The commit the app runs: its error reports name it, so a fixed error is told from an old one.
    const head = await git(live.cwd, ['rev-parse', 'HEAD'], { allowFailure: true, timeoutMs: 10_000 });
    const release = head.exitCode === 0 ? head.stdout.trim() : '';
    const env = { ...processEnv(live), ...live.reporterEnv, ...(release ? { ORQESTRIA_RELEASE: release } : {}) };
    const app = this.appService(live);
    let spawning: ServiceEntry | null = null;
    try {
      for (const service of services) {
        spawning = service;
        service.output = [];
        if (destructiveDatabaseCommand(service.plan.argv)) throw new LaunchError(m.execution_policy_launch_unsafe(), 'environment');
        // A phone is Orqestria's own program, outside the sandbox: the project's code runs inside the phone. An agent's has no window.
        const phone = service.plan.device ? await this.devices().command({ window: !live.tryout }) : null;
        service.device = phone?.serial;
        // An agent's or a check's start opens an app window only where the person lets the project's code do that.
        if (service.plan.kind === 'app' && !phone && live.tryout && !this.d.desktopApps?.(live.projectId)) {
          throw new LaunchError(m.srv_launch_app_windows_off({ setting: m.system_board_desktop_apps_label() }), 'environment');
        }
        // A native app runs as its own owner for macOS privacy: it may ask about itself, never with Orqestria's permissions.
        const own = service.plan.kind === 'app' && !phone ? await this.d.nativeApps?.ownLauncher().catch(() => null) ?? null : null;
        // On Linux a window needs a display: the person's for their Open, a virtual one for a start no person watches.
        const display = service.plan.kind === 'app' && !phone ? await this.d.nativeApps?.display(!live.tryout) ?? null : null;
        const proc = await ServiceProcess.start({
          id: service.plan.id,
          argv: phone ? phone.argv : own ? [...own, ...service.plan.argv] : service.plan.argv,
          cwd: live.cwd,
          env,
          ...(phone ? {} : { expectedPort: service.plan.id === app ? (live.plan.ports.app ?? null) : (live.plan.ports[service.plan.id] ?? null) }),
          ...(this.d.programs && !phone ? { programs: this.d.programs } : {}),
          access: service.plan.kind !== 'app' ? live.programAccess
            : { ...live.programAccess, desktopApps: true, ...(display ? { display } : {}), ...(own ? { ownPermissions: true, readPaths: [...(live.programAccess?.readPaths ?? []), own[0]!] } : {}) },
          onLine: (line) => {
            service.output.push(line);
            if (service.output.length > TRYOUT_LOG_LINES) service.output.shift();
            this.write(live, service.plan.id, line);
            this.d.onAppLine?.(live.projectId, line);
          },
          onExit: (code, signal) => this.onServiceExit(live, service, proc, code, signal),
        });
        service.proc = proc;
        service.view.status = 'starting';
        service.view.pid = proc.pid;
        service.view.url = null;
        service.processId = proc.pid === null ? null : this.store.addProcess(live.envId, service.plan.id, proc.pid, proc.startedAt).id;
      }
    } catch (error) {
      // A service that cannot even be spawned (spawn throws at once, ENOTDIR for example) fails the
      // start like one that exits at once: the ones already started stop, nothing stays `preparing` (M2).
      const failed = spawning!;
      failed.view.status = 'failed';
      failed.view.pid = null;
      await this.stopServices(live);
      if (this.gone(live)) return;
      this.write(live, failed.plan.id, `✗ ${messageOf(error)}`);
      this.fail(live, { kind: 'service', index: live.services.indexOf(failed) }, error);
      return;
    }
    this.publish(live.envId);

    const timeoutMs = (live.resolved.recipe.readyTimeoutSeconds ?? DEFAULT_READY_SECONDS) * 1000;
    const waits = new AbortController();
    const abort = () => waits.abort();
    live.controller.signal.addEventListener('abort', abort, { once: true });
    let first: { service: ServiceEntry; error: unknown } | null = null;
    const answered = new Map<ServiceEntry, string | null>();
    try {
      await Promise.all(services.map(async (service) => {
        try {
          const url = await service.proc!.waitReady(service.plan.ready, {
            url: service.device ? null : service.plan.id === app ? live.plan.url : null,
            port: service.device ? null : service.plan.id === app ? (live.plan.ports.app ?? null) : (live.plan.ports[service.plan.id] ?? null),
            timeoutMs,
            signal: waits.signal,
            ...(this.d.nativeApps ? { windows: (pid: number) => this.d.nativeApps!.windows(pid) } : {}),
            ...(service.device && service.plan.device ? { device: this.devices().readiness(service.device, service.plan.device, live.cwd) } : {}),
          });
          answered.set(service, url);
          service.view.status = 'ready';
          this.publish(live.envId);
        } catch (error) {
          if (first === null && !live.controller.signal.aborted) {
            first = { service, error };
            waits.abort();
          }
        }
      }));
    } finally {
      live.controller.signal.removeEventListener('abort', abort);
    }
    if (this.gone(live)) return;
    const failed = first as { service: ServiceEntry; error: unknown } | null;
    if (failed) {
      failed.service.view.status = 'failed';
      await this.stopServices(live);
      if (this.gone(live)) return;
      this.write(live, failed.service.plan.id, `✗ ${messageOf(failed.error)}`);
      this.fail(live, { kind: 'service', index: live.services.indexOf(failed.service) }, failed.error);
      return;
    }
    const appEntry = services.find((service) => service.plan.id === app);
    const url = live.plan.url ?? appEntry?.proc?.printedUrl ?? [...answered.values()].find((value) => value !== null) ?? null;
    for (const service of services) service.view.url = service === appEntry ? url : (service.proc?.printedUrl ?? null);
    live.phase = 'running';
    live.serviceRevision = release;
    this.setState(live.envId, 'running', live.actor, { url, error: null });
    this.publish(live.envId);
    if (!live.tryout) this.saveDetected(live);
    if (!live.tryout && live.mode === 'main') this.d.onMainRunning?.(live.projectId);
  }

  /** The service the app's url and port belong to: the first web service of the plan, else the first native app, else the first plain one. */
  private appService(live: Live): string | null {
    const services = live.plan.services;
    return (services.find((service) => service.kind === 'web') ?? services.find((service) => service.kind === 'app') ?? services.find((service) => service.kind === 'other'))?.id ?? null;
  }

  private devices(): AndroidDevices {
    if (!this.d.devices) throw new LaunchError(m.srv_launch_device_no_sdk(), 'environment');
    return this.d.devices;
  }

  /** The window of the running native app service (kind `app`) and its process group, or null. */
  private async appWindow(live: Live): Promise<{ window: AppWindow; pgid: number } | null> {
    const app = live.services.find((service) => service.plan.kind === 'app' && !service.skipped && service.proc?.pid);
    const pgid = app?.proc?.pid;
    if (!pgid || !this.d.nativeApps) return null;
    const [window] = await this.d.nativeApps.windows(pgid).catch(() => []);
    return window ? { window, pgid } : null;
  }

  /** A service stopped on its own while the environment ran: the environment fails with its log. */
  private onServiceExit(live: Live, service: ServiceEntry, proc: ServiceProcess, code: number | null, signal: string | null): void {
    if (this.stopped || !this.d.db.isOpen) return;
    if (service.processId && (proc.pid === null || !groupAlive(proc.pid))) this.store.markStopped(service.processId);
    if (service.proc !== proc || live.phase !== 'running' || this.lives.get(live.envId) !== live) return;
    const how = exitHow(code, signal);
    this.write(live, service.plan.id, m.srv_launch_log_service_stopped({ id: service.plan.id, how }));
    this.work(live, async () => {
      if (service.proc !== proc || live.phase !== 'running' || this.gone(live)) return;
      service.view.status = 'failed';
      await this.stopServices(live);
      if (this.gone(live)) return;
      this.fail(live, { kind: 'service', index: live.services.indexOf(service) }, new LaunchError(m.srv_launch_service_stopped_running({ id: service.plan.id, how }), 'environment'));
    });
  }

  /**
   * Stops every service group of the start and marks it stopped (a failed one keeps its status).
   * The handle is dropped first, so the exit that follows is not taken for a crash.
   */
  private async stopServices(live: Live): Promise<void> {
    await Promise.all(live.services.map(async (service) => {
      const proc = service.proc;
      if (!proc) return;
      service.proc = null;
      await proc.stop();
      if (service.processId && this.d.db.isOpen) this.store.markStopped(service.processId);
      service.processId = null;
      service.view.pid = null;
      service.view.url = null;
      if (service.view.status !== 'failed') service.view.status = 'stopped';
    }));
  }

  /** The start stops at a failure; `also` is a second problem that goes into the error with it. */
  private fail(live: Live, failure: Failure, error: unknown, also: string | null = null): void {
    const message = also === null ? messageOf(error) : `${messageOf(error)} ${also}`;
    live.failure = failure;
    live.phase = 'idle';
    live.sendBackable = this.sendBackable(live, failure, error);
    live.failureExited = error instanceof LaunchError && error.exited;
    this.write(live, SETUP_TAB, `✗ ${messageOf(error)}`);
    this.flushLogs(live);
    this.setState(live.envId, 'failed', live.actor, { error: message });
    live.handedTo = this.handOver(live, failure, error);
    this.publish(live.envId);
  }

  /**
   * A main start that failed in what the recipe itself runs (its environment, its own commands, its
   * services) goes to the task that makes the project openable, by itself (spec 4.2): the person
   * cannot fix a recipe. What is the person's or the machine's to settle (a declined approval, no
   * network, a full disk, git, the database copy) stays with Retry. A task's own environment goes
   * back through send-back instead. The opening is in the person's language, the report in English.
   */
  private handOver(live: Live, failure: Failure, error: unknown): LaunchSetupTask | null {
    if (live.mode !== 'main' || live.tryout || !agentCanFix(live, failure, error)) return null;
    const setup = this.d.setup?.();
    if (!setup) return null;
    try {
      const env = this.store.get(live.envId);
      const report = withBaseLocale(() => this.failureReport(live, env));
      const fingerprint = createHash('sha256').update(canonicalJson({ environmentId: live.envId,
        plan: planDigest(live.plan, live.resolved.recipe.env), kind: failure.kind, target: this.failedId(live), error: env.error,
        output: failure.kind === 'step' ? live.stepOutput : failure.kind === 'service' ? live.services[failure.index]!.output : [],
      })).digest('hex');
      const task = withLocale(live.locale, () => setup.start(live.projectId, { failure: report, failureSource: { environmentId: live.envId, fingerprint } }, SYSTEM));
      this.write(live, SETUP_TAB, m.srv_launch_log_handed_to_agent());
      return { taskId: task.taskId, conversationId: task.conversationId };
    } catch (cause) {
      console.error(`launch: could not hand the failure of environment ${live.envId} to an agent`, cause);
      return null;
    }
  }

  private sendBackable(live: Live, failure: Failure, error: unknown): boolean {
    if (live.mode !== 'task' || live.workItemId === null || failure.kind === 'environment') return false;
    if (failure.kind === 'service') return live.services[failure.index]!.plan.changedByTask;
    const step = live.steps[failure.index]!.plan;
    const fault = error instanceof LaunchError ? error.fault : 'environment';
    if (fault !== 'task') return false;
    return step.action.type === 'run' ? traceable(live, step) : step.changedByTask;
  }

  private failedLive(environmentId: string, what: 'retried' | 'skipped'): Live {
    const env = this.store.get(environmentId);
    const live = this.lives.get(environmentId);
    if (env.state !== 'failed' || !live?.failure) {
      throw new DomainError('conflict', what === 'retried' ? m.srv_launch_retry_not_failed() : m.srv_launch_skip_not_failed());
    }
    if (live.mode === 'task') this.assertCapacity(environmentId);
    if (this.stopped) throw new DomainError('conflict', m.srv_launch_shutting_down());
    return live;
  }

  /** Why the failure cannot be skipped, or null when it can. */
  private skipRefusal(live: Live, failure: Failure): LocalizedString | null {
    // Without its environment no step can run as the recipe asks: there is nothing to skip to.
    if (failure.kind === 'environment') return m.srv_launch_environment_not_skippable();
    if (failure.kind === 'step' && live.steps[failure.index]!.plan.action.type === 'copy-db') {
      return m.execution_policy_database_incomplete({ name: this.store.get(live.envId).dbCopy?.name ?? live.envId });
    }
    // Without the service the app is, nothing answers at its address: the start would say "running" for nothing.
    const service = failure.kind === 'service' ? live.services[failure.index]! : null;
    if (service && service.plan.id === this.appService(live)) return m.srv_launch_app_service_not_skippable({ id: service.plan.id });
    return null;
  }

  /** A failed start goes on: preparing again, with a fresh signal. */
  private reopen(live: Live, actor: string): void {
    live.failure = null;
    live.sendBackable = false;
    live.handedTo = null;
    live.actor = actor;
    live.controller = new AbortController();
    for (const service of live.services) {
      if (!service.skipped) service.view.status = 'pending';
    }
    this.setState(live.envId, 'preparing', actor, { error: null });
  }

  /**
   * A detected recipe becomes `settings.launch` after its first successful start (spec "The
   * recipe"). It is what the main checkout gives, detected again there: a task's branch may have
   * changed the files detection reads (I5). When the main checkout gives none, or not a valid one,
   * nothing is saved.
   */
  private saveDetected(live: Live): void {
    if (live.resolved.source !== 'detected') return;
    try {
      const project = this.d.projects.get(live.projectId);
      if (project.settings.launch !== undefined && project.settings.launch !== null) return;
      const detected = this.detector(project.repoPath);
      if (!detected) return;
      this.d.projects.update(project.id, { settings: { ...project.settings, launch: parseRecipe(detected) } }, live.actor);
    } catch (error) {
      console.error('launch: could not save the detected recipe', error);
    }
  }

  /**
   * In a task's worktree, after a step (done, failed or stopped) and after the services stop: what
   * changed there is put back or recorded as strays (`keepClean`, I2). Returns why that could not
   * be done, or null. Nothing to do before the first step took the baseline, or on shutdown. Never
   * once the agents picked the task up again: what changes there now is their work, which a
   * `git checkout` or a removed stray would destroy (Ruling 35). And nothing, quietly, when the
   * worktree is gone (removed with the task).
   */
  private async cleanAfter(live: Live): Promise<LocalizedString | null> {
    if (live.mode !== 'task' || !live.baselineTaken || live.handedOver || this.stopped || !this.d.db.isOpen) return null;
    if (!existsSync(live.cwd)) return null;
    try {
      await keepClean(live, this.tools(live));
      return null;
    } catch (error) {
      return error instanceof LaunchError ? error.message : verbatim(messageOf(error));
    }
  }

  // ------------------------------------------------------------------ stopping and teardown

  /**
   * Stops what the environment runs and marks it stopped. In a task's worktree, what the steps and
   * the services changed is then put back or recorded, before the strays are removed (I2); a
   * tracked file that could not be put back stays, and the setup log, the error and a
   * `launch.cleanup_failed` say so. Runs under the environment's lock.
   */
  private async halt(environmentId: string, actor: string): Promise<void> {
    const live = this.lives.get(environmentId);
    let unclean: LocalizedString | null = null;
    if (live) {
      await this.stopServices(live);
      // The app first, then what it used (spec section 7: shut down in the reverse order).
      await this.releaseManagedServices(live);
      live.phase = 'idle';
      for (const step of live.steps) {
        if (step.view.status === 'running') step.view.status = 'pending';
      }
      unclean = await this.cleanAfter(live);
      if (unclean !== null) this.write(live, SETUP_TAB, `✗ ${unclean}`);
      this.flushLogs(live);
    }
    // Groups recorded without a handle here (left from before a restart) are stopped too.
    await Promise.all(this.store.liveProcesses(environmentId).map((process) => this.stopRecorded(process)));
    if (!this.d.db.isOpen) return;
    const patch: EnvPatch = unclean === null ? {} : { error: unclean };
    if (this.store.get(environmentId).state !== 'stopped') this.setState(environmentId, 'stopped', actor, patch);
    else if (unclean !== null) this.store.update(environmentId, patch);
    if (unclean !== null) this.cleanupFailed(this.store.get(environmentId), unclean, actor);
    await this.removeStrays(environmentId, actor);
    this.publish(environmentId);
  }

  /** The untracked files steps left in a task's worktree go when the environment stops (a merge refuses them). */
  private async removeStrays(environmentId: string, actor: string): Promise<void> {
    if (this.stopped || !this.d.db.isOpen) return;
    const env = this.store.get(environmentId);
    if (env.mode !== 'task' || env.strays.length === 0) return;
    try {
      await removePlaced(env.cwd, env.strays);
      this.store.update(environmentId, { strays: [] });
      const live = this.lives.get(environmentId);
      if (live) this.write(live, SETUP_TAB, m.srv_launch_log_strays_removed({ files: env.strays.join(', ') }));
    } catch (error) {
      const message = m.srv_launch_cleanup_strays_failed({ reason: messageOf(error) });
      this.store.update(environmentId, { error: message });
      this.cleanupFailed(env, message, actor);
    }
  }

  /** Stops a recorded group if it is still the one that was started, and closes its record either way. */
  private async stopRecorded(process: ProcessRecord): Promise<void> {
    if (groupAlive(process.pgid)) {
      const started = processStartTime(process.pgid);
      if (started && Math.abs(started.getTime() - Date.parse(process.startedAt)) <= START_TOLERANCE_MS) await stopGroup(process.pgid);
    }
    if (this.d.db.isOpen) this.store.markStopped(process.id);
  }

  private onEvent(event: StoredEvent): void {
    if (event.type === 'integration.completed') this.refreshIntegratedMain(event);
    const rule = teardownFor(event);
    const projectId = event.projectId;
    if (!rule || projectId === null) return;
    const ids = Array.isArray(event.payload.workItemIds)
      ? event.payload.workItemIds.filter((id): id is string => typeof id === 'string')
      : typeof event.payload.workItemId === 'string' ? [event.payload.workItemId] : [];
    if (ids.length === 0) return;
    // An old lifecycle event only owns environments that existed when it happened. A Roadmap
    // check may intentionally create a new environment under an already archived helper task.
    const targets = ids.flatMap((workItemId) => {
      return this.store.allOf(projectId, workItemId).map((env) => ({ workItemId, environmentId: env.id }));
    });
    if (targets.length === 0) return;
    // The teardown outlives the request behind the event, so what it records is in English (locale.ts).
    setImmediate(() => withBaseLocale(() => {
      if (this.stopped || !this.d.db.isOpen) return;
      for (const { workItemId, environmentId } of targets) {
        try {
          const env = this.store.allOf(projectId, workItemId).find((e) => e.id === environmentId);
          if (!env) continue;
          if (rule === 'resume') {
            // Still (or again) finished, as after approving the final review: the environment stays for the merge.
            if (FINISHED_STATES.has(this.d.workItems.get(workItemId).state)) continue;
          }
          this.track(this.teardown(env.id, rule === 'resume' ? 'handover' : rule, event.actor));
        } catch (error) {
          console.error(`launch: could not clean up after ${event.type}`, error);
        }
      }
    }));
  }

  /** A verified local integration also reaches services already running in its default checkout. */
  private refreshIntegratedMain(event: StoredEvent): void {
    const { projectId } = event;
    const { integrationId, mergeSha, targetBranch } = event.payload;
    if (this.stopped || !this.d.db.isOpen || !projectId || typeof integrationId !== 'string' || typeof mergeSha !== 'string') return;
    const project = this.d.projects.get(projectId);
    if (targetBranch !== project.defaultBranch) return;
    const env = this.store.forTarget(projectId, null);
    const live = env && this.lives.get(env.id);
    if (!live || live.tryout || this.gone(live)) return;
    // An event alone is not delivery proof. A replay predating this start cannot own its processes.
    const receipt = this.d.db.prepare(`SELECT created_at FROM integrations WHERE id = ? AND project_id = ?
      AND state = 'completed' AND target_branch = ? AND merge_sha = ?`).get(integrationId, projectId, targetBranch, mergeSha) as { created_at: string } | undefined;
    if (!receipt || receipt.created_at < live.startedAt) return;
    // Queue even while an earlier refresh is preparing. The same lock serializes both merges,
    // while a person's Stop aborts immediately and always wins over queued refreshes.
    this.work(live, async () => {
      if (this.gone(live) || live.phase !== 'running' || this.store.get(live.envId).state !== 'running') return;
      const branch = await git(live.cwd, ['branch', '--show-current'], { allowFailure: true, timeoutMs: 10_000 });
      const head = await git(live.cwd, ['rev-parse', 'HEAD'], { allowFailure: true, timeoutMs: 10_000 });
      if (this.gone(live) || branch.exitCode !== 0 || branch.stdout.trim() !== targetBranch
        || head.exitCode !== 0 || head.stdout.trim() !== mergeSha || live.serviceRevision === mergeSha) return;
      live.actor = event.actor;
      live.phase = 'idle';
      this.setState(live.envId, 'preparing', event.actor, { error: null, url: null });
      this.publish(live.envId);
      const payload = { environmentId: live.envId, integrationId, mergeSha };
      this.d.events.append({ projectId, type: 'launch.integration_refresh_started', payload, actor: event.actor, causationId: event.id });
      // A listener can stop the environment in response to its state change.
      if (this.gone(live)) return;
      await this.restartServices(live);
      if (this.gone(live)) return;
      this.d.events.append({ projectId, type: 'launch.integration_refresh_finished',
        payload: { ...payload, state: this.store.get(live.envId).state, serviceRevision: live.serviceRevision ?? null },
        actor: event.actor, causationId: event.id });
    });
  }

  /** How a task environment found after a restart should be cleaned up, if its task moved on meanwhile. */
  private leftBehind(env: EnvRecord): Teardown | null {
    if (env.workItemId === null) return null;
    const integrated = this.d.db.prepare("SELECT 1 FROM integrations WHERE work_item_id = ? AND state = 'completed' LIMIT 1").get(env.workItemId);
    const worktree = this.d.worktrees.forWorkItem(env.workItemId);
    if (integrated || !this.d.workItems.onBoard(env.workItemId) || !worktree || worktree.status !== 'active') return 'full';
    const state = this.d.workItems.get(env.workItemId).state;
    // Not finished any more: the agents have it again.
    return env.placed.length + env.strays.length > 0 && !FINISHED_STATES.has(state) ? 'handover' : null;
  }

  /**
   * `clear`: stop, take back what was placed in the worktree and put back its own `.env`; the
   * database copy stays. `handover`: the same, but what else changed in the worktree is neither put
   * back nor recorded first (Ruling 35). `full`: as `clear`, then remove an empty environment.
   * Database copies and failed cleanup stay recorded and intact for explicit maintenance.
   */
  private async teardown(environmentId: string, kind: Teardown, actor: string): Promise<void> {
    const live = this.lives.get(environmentId);
    // Before the abort: the step it stops checks this before it would clean up after itself.
    if (live && kind === 'handover') live.handedOver = true;
    live?.controller.abort();
    await this.mutex.run(environmentId, async () => {
      if (this.stopped || !this.d.db.isOpen) return;
      try {
        this.store.get(environmentId);
      } catch {
        return; // already forgotten
      }
      await this.halt(environmentId, actor);
      const env = this.store.get(environmentId);
      if (env.mode === 'task') {
        const launchDir = this.launchDir(env.projectId, env.workItemId, env.slot);
        try {
          await removePlaced(env.cwd, [...env.placed, ...env.strays]);
          // A check's own start data goes with the check's folder: there is no copy to keep on record.
          if (env.dbCopy?.connection === 'sqlite' && env.dbCopy.name.startsWith(join(env.cwd, TRY_DIR))) env.dbCopy = null;
          this.store.update(environmentId, { placed: [], strays: [], dbCopy: env.dbCopy });
          await restoreEnvBackup(env.cwd, launchDir);
        } catch (error) {
          const message = m.srv_launch_cleanup_placed_failed({ reason: messageOf(error) });
          this.store.update(environmentId, { error: message });
          this.cleanupFailed(env, message, actor);
          return;
        }
        if (kind === 'full') {
          if (env.dbCopy && env.workItemId !== null) {
            try {
              await dropDatabaseCopy(env.dbCopy, this.sharedDbConfig(env.projectId), { workItemId: copyKey(env.workItemId, env.slot), launchDir });
            } catch (error) {
              const message = m.srv_launch_cleanup_drop_failed({ name: env.dbCopy.name, reason: messageOf(error) });
              // Keep both the durable copy record and its folder; retry/startup grants no authority.
              this.store.update(environmentId, { error: message });
              if (env.error !== message) this.cleanupFailed(env, message, actor);
              this.forget(environmentId);
              return;
            }
          }
          try {
            // Applications may keep databases here even without a managed dbCopy record.
            // Only an empty folder is safe to remove automatically.
            await rmdir(launchDir);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
              const message = m.execution_policy_launch_data_retained({ path: launchDir });
              this.store.update(environmentId, { error: message });
              if (env.error !== message) this.cleanupFailed(env, message, actor);
              this.forget(environmentId);
              return;
            }
          }
        }
      }
      if (kind === 'full') {
        this.forget(environmentId);
        this.store.delete(environmentId);
      }
    });
  }

  /** The shared database the application uses: what a copy was made from, and what the tests may never reset (boardSettings.ts); null when the project's settings name none. */
  sharedDbConfig(projectId: string): DbConfig | null {
    const project = this.d.projects.get(projectId);
    const mainEnv = readMainEnv(project.repoPath);
    if (!mainEnv) return null;
    let recipe: Recipe | undefined;
    try {
      recipe = this.resolve(project, project.repoPath, null)?.recipe;
    } catch {
      recipe = undefined;
    }
    return readDbConfig(mainEnv, project.repoPath, recipe?.database);
  }

  /** A cleanup that could not be done is kept on record; the person may have to finish it by hand. */
  private cleanupFailed(env: EnvRecord, message: LocalizedString, actor: string): void {
    console.error(`launch: ${message}`);
    this.d.events.append({ projectId: env.projectId, type: 'launch.cleanup_failed', payload: { environmentId: env.id, workItemId: env.workItemId, error: message }, actor });
  }

  /** Drops the in-memory state of an environment (its services are already stopped). */
  private forget(environmentId: string): void {
    const live = this.lives.get(environmentId);
    if (!live) return;
    for (const relay of live.relays.values()) relay.close();
    this.lives.delete(environmentId);
    void this.releaseManagedServices(live);
  }

  // ------------------------------------------------------------------ state, views and logs

  /** The row update and, when the state changes, the durable `launch.state_changed`, in one transaction. */
  private setState(environmentId: string, state: EnvState, actor: string, patch: EnvPatch): void {
    transaction(this.d.db, () => {
      const before = this.store.get(environmentId);
      const env = this.store.update(environmentId, { ...patch, state });
      if (before.state !== state) {
        this.d.events.append({ projectId: env.projectId, type: 'launch.state_changed', payload: { environmentId, workItemId: env.workItemId, state }, actor });
      }
    });
  }

  private publish(environmentId: string): void {
    if (!this.d.db.isOpen) return;
    let env: EnvRecord;
    try {
      env = this.store.get(environmentId);
    } catch {
      return;
    }
    // A preview beside the target's own is not in the person's list (LaunchStore.list).
    if (env.slot) return;
    this.d.events.publishEphemeral({ projectId: env.projectId, type: 'launch.progress', payload: { environment: this.view(env) } });
  }

  private view(env: EnvRecord): EnvironmentView {
    const live = this.lives.get(env.id);
    const failed = env.state === 'failed' && live?.failure ? live.failure : null;
    let failedStep: string | null = null;
    if (failed && live) failedStep = failed.kind === 'environment' ? 'environment' : failed.kind === 'step' ? live.steps[failed.index]!.plan.id : live.services[failed.index]!.plan.id;
    const sendBack = failed && live?.sendBackable && env.workItemId !== null ? (this.hasOpenRun(env.workItemId) ? 'request_changes' : 'note') : null;
    return {
      id: env.id,
      projectId: env.projectId,
      workItemId: env.workItemId,
      mode: env.mode,
      state: env.state,
      url: env.url,
      ports: { ...(live?.plan.ports ?? env.ports) },
      steps: live ? live.steps.map((step) => ({ ...step.view })) : [],
      services: live ? live.services.map((service) => ({ ...service.view })) : [],
      failedStep,
      error: env.error,
      sendBack,
      skippable: failed !== null && live !== undefined && this.skipRefusal(live, failed) === null,
      handedTo: failed ? live?.handedTo ?? null : null,
      database: env.dbCopy ? { name: env.dbCopy.name } : null,
      startedAt: live?.startedAt ?? null,
    };
  }

  private hasOpenRun(workItemId: string): boolean {
    return Boolean(this.d.db.prepare(`SELECT 1 FROM runs WHERE work_item_id = ? AND state IN ${OPEN_RUN_STATES} LIMIT 1`).get(workItemId));
  }

  /** One line into a log tab: kept in its ring buffer and relayed live as `launch.log`. */
  private write(live: Live, tab: string, line: string): void {
    let buffer = live.logs.get(tab);
    if (!buffer) {
      buffer = new LogBuffer();
      live.logs.set(tab, buffer);
    }
    buffer.push(line);
    let relay = live.relays.get(tab);
    if (!relay) {
      relay = new LogRelay((lines) => this.d.events.publishEphemeral({ projectId: live.projectId, type: 'launch.log', payload: { environmentId: live.envId, tab, lines } }));
      live.relays.set(tab, relay);
    }
    relay.push(line);
  }

  private flushLogs(live: Live): void {
    for (const relay of live.relays.values()) relay.flush();
  }

  /** What the failed step's command or service printed, without Orqestria's own lines (a failure line starts with ✗). */
  private failureLog(live: Live): string {
    const failure = live.failure;
    if (!failure) return '';
    if (failure.kind === 'step') return live.stepOutput.join('\n');
    if (failure.kind === 'environment') return (live.logs.get(SETUP_TAB)?.text() ?? '').split('\n').slice(-TRYOUT_LOG_LINES).join('\n');
    const lines = (live.logs.get(live.services[failure.index]!.plan.id)?.text() ?? '').split('\n').filter((line) => !line.startsWith('✗ '));
    return lines.slice(-TRYOUT_LOG_LINES).join('\n');
  }

  /** The id of the failed step or service. */
  private failedId(live: Live): string {
    const failure = live.failure!;
    if (failure.kind === 'environment') return 'environment';
    return failure.kind === 'step' ? live.steps[failure.index]!.plan.id : live.services[failure.index]!.plan.id;
  }

  /** The change request: what failed, the command, the error and the end of its log, within the board's comment length. */
  private failureReport(live: Live, env: EnvRecord): string {
    const failure = live.failure!;
    const step = failure.kind === 'step' ? live.steps[failure.index]!.plan : null;
    const service = failure.kind === 'service' ? live.services[failure.index]!.plan : null;
    const id = step?.id ?? service?.id ?? 'environment';
    const argv = step ? (step.action.type === 'run' ? step.action.argv : null) : service?.argv ?? null;
    const header = [
      step ? m.srv_launch_send_back_step_failed({ id }) : m.srv_launch_send_back_service_failed({ id }),
      argv ? m.srv_launch_send_back_command({ command: shown(argv) }) : null,
      env.error ? m.srv_launch_send_back_error({ error: env.error }) : null,
      '',
      m.srv_launch_send_back_log(),
    ].filter((line): line is string => line !== null).join('\n');
    const max = boardThreshold(this.d.db, env.projectId, 'maxCommentLength');
    const lines = (live.logs.get(step ? SETUP_TAB : id)?.text() ?? '').split('\n').slice(-SEND_BACK_TAIL_LINES);
    let body = `${header}\n${lines.join('\n')}`;
    while (body.length > max && lines.length > 1) {
      lines.shift();
      body = `${header}\n${lines.join('\n')}`;
    }
    return body.length > max ? body.slice(0, max) : body;
  }
}

// --------------------------------------------------------------------- helpers

/** Ruling 20: SHA-256 (hex) of the canonical JSON of what the plan runs. */
function planDigest(plan: LaunchPlan, env: Recipe['env']): string {
  const subject = {
    env,
    url: plan.url,
    steps: plan.steps.map((step) => ({ id: step.id, on: step.on, action: step.action })),
    services: plan.services.map((service) => ({ id: service.id, on: service.on, argv: service.argv })),
  };
  return createHash('sha256').update(canonicalJson(subject)).digest('hex');
}

/** JSON with the keys of every object sorted, so the same content always gives the same text. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item
  ));
}

/** The main checkout's `.env`, parsed; null when it has none or it cannot be read. */
function readMainEnv(repoPath: string): Map<string, string> | null {
  let text: string;
  try { text = readFileSync(join(repoPath, '.env'), 'utf8'); } catch { return null; }
  return resolveDotenv(text);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A duration in seconds with one decimal, written as the reader's language writes numbers. */
function seconds(ms: number): string {
  return new Intl.NumberFormat(getLocale(), { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false }).format(ms / 1000);
}

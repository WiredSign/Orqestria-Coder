import type { runProcess } from '@orqestria/providers';
import { DigitalOceanAdapter } from './adapters/digitalOcean.ts';
import { DigitalOceanSetup } from './digitalOcean/setup.ts';
import { createDoApi } from './digitalOcean/client.ts';
import { createDoOAuthService } from './digitalOcean/oauth.ts';
import { NativeDoImageBuilder } from './digitalOcean/build.ts';
import type { DoApi, DoImageBuilder, DoOAuthService, DoSetupAction } from './digitalOcean/types.ts';
/**
 * PublishService: everything Publish does, behind one object the HTTP routes (publish/http.ts) and
 * the runtime use. It builds the parts (store, run logs, engine, CLI runner, sign-ins, adapters) and
 * keeps what lives under `<home>/publish` (all folders owner-only):
 *
 * - `tools`: the CLIs Orqestria installs (D3);
 * - `cli`: their private sign-ins;
 * - `work`: the runs' folders;
 * - `logs`: the run logs.
 *
 * No agent run may read `<home>/publish` (the backend denies it, D28). The folders the agent passes
 * work in, which they must read, are therefore beside it: `<home>/agent-work` holds the analysis
 * exports and the empty folders of the failure explanations.
 *
 * Its parts: the wizard (service/drafts.ts) and the analysis (service/analysis.ts); runs, plans,
 * rules, the CLI and its sign-in are thin over the engine and the stores, and are here. Every write
 * goes through the engine or a store in one transaction with its event; every event carries the
 * target's project, so the project stream delivers it (D27).
 *
 * - The overview never writes; opening a draft does (drafts.ts).
 * - A run's log is read from its file; a value the run used is masked there already (logs.ts).
 * - `explain` hands the failed step's redacted log tail to one read-only agent run (explain.ts) and
 *   returns its answer, or `{ text: null }`.
 * - Domain bindings (M2, service/domains.ts): made for a Live target, connected, pointed, redirected and
 *   disconnected by `dns` plans, whose outcome reaches the binding from the engine's settle hook, and watched
 *   by a check loop the server starts (`watchDomains`) until the domain works.
 * - `recover()` is for startup (main.ts): the runs a stopped process left go on (engine.recover).
 *   `close()` is for shutdown: sign-ins still going are stopped, no loop or analysis starts or
 *   writes any more (the domain check loop stops), and a run in progress is left for the next start to recover.
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { domainToUnicode } from 'node:url';
import { m } from '@orqestria/i18n';
import { transaction, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import type { KeyedMutex } from '../locks.ts';
import type { ProjectRegistry } from '../projects.ts';
import type { SecretStore } from '../secrets.ts';
import type { AdapterRegistry, ConnectionCheck } from './adapters/contract.ts';
import { VercelAdapter } from './adapters/vercel.ts';
import { SshDockerAdapter, validMaintenance } from './adapters/sshDocker.ts';
import { FileHostingAdapter } from './adapters/fileHosting.ts';
import { FileHostingSetup } from './fileHosting/setup.ts';
import { NodeFileTransport } from './fileHosting/transport.ts';
import type { FileSetupAction, FileTransport } from './fileHosting/types.ts';
import { SshSetup, type SshSetupAction } from './ssh/setup.ts';
import { NodeSshTransport, type SshTransport } from './ssh/transport.ts';
import { parseSshInspection } from './ssh/connection.ts';
import { productionServers, type ProductionServer } from './production.ts';
import { createHostCollector } from '../projectStatus/collectors.ts';
import { DeploymentMonitoring } from '../projectStatus/deployment.ts';
import { SshAgentBroker } from './ssh/agent.ts';
import { PublishAgentBroker } from './agent.ts';
import { PublishAgentAuthority } from './agentAuthority.ts';
import { PublishSetupRequests } from './setupRequests.ts';
import { McpSetupRequests } from './mcpSetupRequests.ts';
import { managedSshAgentGate } from '../execution/sshIsolation.ts';
import type { AgentPassDeps } from './analysis/agent.ts';
import { dnsSubjectOf, PublishEngine } from './engine.ts';
import { explainFailure } from './explain.ts';
import { LoginSessions, type LoginSession } from './login.ts';
import { RunLogs } from './logs.ts';
import type { StepDecision } from './recovery.ts';
import { canonicalJson, type RuleRefusal } from './approvals.ts';
import { takeDownRefusal, type Offline, type TakeDownRefusal } from './takeDown.ts';
import { analysisOf, assertNoRunUses, isObject, notFound, PUBLISH_ACTOR, PUBLISH_RUN_KINDS, targetChanged, valueList, type PublishCore } from './service/core.ts';
import { Analyses } from './service/analysis.ts';
import { Domains, type DomainBindingView, type DomainChecks } from './service/domains.ts';
import { Drafts, type DraftView } from './service/drafts.ts';
import { limitVercelMcp, type PublishMcp } from './service/mcpGuard.ts';
import { PublishStore, type AnalysisRecord, type TargetPatch } from './store.ts';
import { assertTool, PublishTools, TOOL_VERSIONS, type InstallJob, type ToolId, type ToolStatus } from './tools.ts';
import {
  ACTIVE_RUN_STATES,
  type DeploymentApproval,
  type DeploymentPlan,
  type DeploymentRelease,
  type DeploymentRule,
  type DeploymentRun,
  type DeploymentStep,
  type DeploymentTarget,
  type DnsAction,
  type Environment,
  type Json,
  type PlanKind,
  type ProviderKind,
  type RunState,
  type TargetState,
  type WwwMode,
} from './types.ts';

export type { DraftView, PlanApproval } from './service/drafts.ts';
export type { DomainBindingView, DomainChecks } from './service/domains.ts';

export interface PublishServiceDeps {
  enabled?: () => boolean;
  runProcess?: typeof runProcess;
  db: Db;
  events: EventStore;
  projects: ProjectRegistry;
  secrets: SecretStore;
  /** The runtime's shared mutex: steps, drafts and analyses take turns on it. */
  locks: KeyedMutex;
  /** Orqestria's data folder (`config.home`); Publish keeps its folders under `<home>/publish`. */
  home: string;
  /** What the agent passes run with; `cwd` is filled in here. */
  agent: Omit<AgentPassDeps, 'cwd'>;
  /** The MCP servers Orqestria knows and their tool policies (service/mcpGuard.ts). Without it no policy is changed. */
  mcp?: PublishMcp;
  /** The CLI runner (tests: the fake CLI). Default: the real one with its folders under `<home>/publish`. */
  tools?: PublishTools;
  /** The hosts (tests: FakeAdapter). Default: Vercel through `tools`. */
  adapters?: AdapterRegistry;
  sshTransport?: SshTransport;
  fileTransport?: FileTransport;
  fileFetch?: typeof fetch;
  doApi?: DoApi;
  doImages?: DoImageBuilder;
  doOAuth?: DoOAuthService;
  doFetch?: typeof fetch;
  /** Rotate owner authority after OS confinement activates, before the first managed key exists. */
  enableManagedSsh?: () => Promise<boolean>;
  /** How domain bindings are looked up and checked (tests: their own). Default: real DNS, RDAP and TLS. */
  domainChecks?: Partial<DomainChecks>;
  now?: () => Date;
}

export interface TargetView {
  id: string;
  environment: Environment;
  component: string;
  provider: ProviderKind;
  state: TargetState;
  account: { name: string } | null;
  secrets: Array<{ name: string; set: boolean }>;
  liveRelease: DeploymentRelease | null;
  /** The publish, rollback or take-down run that holds the target, if any (`kind` says it is a take-down): a domain run is never it (Ruling 13). */
  activeRun: (DeploymentRun & { kind?: 'take_down' }) | null;
  /** The publish or rollback run that started last. */
  lastRun: DeploymentRun | null;
  /** The domain run of the target that is active, else the one that started last, with the binding and what it does; null before any. */
  domainRun: DomainRunView | null;
  rollback: 'code' | 'files_limited' | 'none';
  rules: DeploymentRule[];
  /** Where the host runs the app, when the target names a region (a host that picks its own, such as Vercel, has none). */
  region: string | null;
  /**
   * The publish that put the live version up, as the overview card says it: when, the commit (its
   * subject from the plan), and who approved it, a person (`plan`) or a standing rule (`rule`). Null
   * before the first release.
   */
  lastPublish: LastPublish | null;
  /** Why the site is not online any more and since when; null while it is, and before the first publish. */
  offline: Offline | null;
  /** What stands in the way of taking the live site offline from here; null when nothing does. */
  takeDownRefusal: TakeDownRefusal | null;
  /**
   * The domain the Live wizard was given (`domain.choice` "A domain I already have", then `domain.name`), shown
   * in Unicode, or null. The page offers to connect it once the app is online (M2-3); it is not a binding.
   */
  domainName: string | null;
}

export interface LastPublish { runId: string; at: string; sha: string; subject: string | null; approval: 'plan' | 'rule' | null }

/** A run of a `dns` plan, with the binding it is about and what it does to it. */
export interface DomainRunView extends DeploymentRun { bindingId: string; action: DnsAction }

export interface PublishOverview {
  projectId: string;
  targets: TargetView[];
  /** The domain bindings of those targets that are not detached, each target's oldest first. */
  domains: DomainBindingView[];
}

/**
 * A run with its steps, in plan order, and who approved its plan: a person (`plan`) or a standing rule (`rule`,
 * Ruling 95). `kind` is its plan's; a domain run (`dns`) names its binding and what it does (`subject`), so the
 * page can title it and Try Again can make the same kind of plan (Ruling 13).
 */
export interface RunView extends DeploymentRun {
  steps: DeploymentStep[];
  approval: 'plan' | 'rule' | null;
  kind: PlanKind;
  /** `wwwMode`: the address a connect or a redirect of an apex asked for (its redirect step's input), so Try Again asks it again. */
  subject: { bindingId: string; action: DnsAction; wwwMode?: 'to_apex' | 'to_www' } | null;
}

/** A plan as the page gets it: with the standing rule that starts it without a click, if one does (Ruling 95). */
export interface PlanView extends DeploymentPlan {
  coveredByRule: string | null;
  sshOperation?: { operation: string; payload: Record<string, Json> };
}

export interface RuleInput {
  targetId: string;
  costLimit: DeploymentRule['costLimit'];
  requireTestFirst?: boolean;
  expiresAt?: string | null;
}

const ACTIVE: ReadonlySet<RunState> = new Set(ACTIVE_RUN_STATES);
/** The configuration a Test target that follows Live shares with it (followLive). */
const SHARED_WITH_LIVE = ['projectName', 'business'] as const;
/** How many lines of a run's log a failure explanation reads when the step kept none. */
const EXPLAIN_TAIL_LINES = 40;

function privateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

export class PublishService {
  readonly agent: SshAgentBroker;
  readonly hostingAgent: PublishAgentBroker;
  readonly monitoring: DeploymentMonitoring;
  readonly setupRequests: PublishSetupRequests;
  readonly mcpSetupRequests: McpSetupRequests;
  readonly store: PublishStore;
  readonly engine: PublishEngine;
  readonly logins: LoginSessions;
  /** The CLI runner (tools.ts): the one place a provider CLI is started. */
  private readonly cli: PublishTools;
  private readonly core: PublishCore;
  private readonly analyses: Analyses;
  private readonly drafts: Drafts;
  private readonly domains: Domains;
  private readonly ssh: SshSetup;
  private readonly files: FileHostingSetup;
  private readonly digitalOcean: DigitalOceanSetup;
  private readonly home: string;
  private readonly adapters: AdapterRegistry;
  readonly collectStatus: ReturnType<typeof createHostCollector>;
  ownerTokenVersion = 0;

  constructor(deps: PublishServiceDeps) {
    this.home = deps.home;
    const root = privateDir(join(deps.home, 'publish'));
    const dirs = {
      tools: privateDir(join(root, 'tools')), cli: privateDir(join(root, 'cli')), work: privateDir(join(root, 'work')),
      logs: privateDir(join(root, 'logs')),
    };
    // Not under `root`: the agent passes read what they work in, and agent runs may not read `root` (D28).
    const agentWork = privateDir(join(deps.home, 'agent-work'));
    this.store = new PublishStore(deps.db);
    this.monitoring = new DeploymentMonitoring({store:this.store,secrets:deps.secrets,projects:deps.projects,events:deps.events,
      analyse:(target,revision)=>this.analyses.forPlan(target,revision)});
    this.cli = deps.tools ?? new PublishTools({ toolsDir: dirs.tools, cliDir: dirs.cli, run: deps.runProcess });
    this.logins = new LoginSessions({ tools: this.cli });
    const sshTransport = deps.sshTransport ?? new NodeSshTransport();
    const doApi = deps.doApi ?? createDoApi();
    const doImages = deps.doImages ?? new NativeDoImageBuilder();
    const fileTransport = deps.fileTransport ?? new NodeFileTransport();
    this.collectStatus = createHostCollector({sshTransport,fileTransport,secrets:deps.secrets});
    const adapters: AdapterRegistry = deps.adapters ?? { vercel: new VercelAdapter({ tools: this.cli }),
      do_app: new DigitalOceanAdapter({ api: doApi, images: doImages, home: deps.home, token: target => this.digitalOcean.token(target), fetch: deps.doFetch }),
      sftp: new FileHostingAdapter({ transport: fileTransport, home: deps.home, fetch: deps.fileFetch, credential: ref => {
        const value = deps.secrets.get(ref);
        if (value === null) throw new DomainError('not_found', m.srv_files_credential_required());
        return value;
      } }),
      ssh_docker: new SshDockerAdapter({ transport: sshTransport, credential: (ref) => {
        const key = deps.secrets.get(ref);
        if (key === null) throw new DomainError('not_found', m.srv_ssh_key_required());
        return key;
      } }) };
    this.adapters = adapters;
    const logs = new RunLogs({ dir: dirs.logs, events: deps.events });
    const now = deps.now ?? (() => new Date());
    this.engine = new PublishEngine({
      enabled: deps.enabled,
      monitoring: this.monitoring,
      db: deps.db, events: deps.events, store: this.store, adapters, secrets: deps.secrets, logs, workRoot: dirs.work, locks: deps.locks, now,
      // A publish plan is made from the analysis of the commit it publishes (Ruling 71); a rollback
      // from the target's own, so a newer commit never blocks, delays or changes it (Ruling 73), and so is
      // a domain plan, which publishes nothing.
      analysisFor: (target, revision, kind) => {
        if (kind === 'publish') return this.analyses.forPlan(target, revision);
        const analysis = analysisOf(this.core, target);
        if (analysis === null) throw notFound({ targetId: target.id, analysisId: target.analysisId });
        return analysis;
      },
      projectRepo: (projectId) => {
        const project = deps.projects.get(projectId);
        return { repoPath: project.repoPath, defaultBranch: project.defaultBranch };
      },
      // Every run of a Vercel target, whoever starts it: a Vercel MCP server added since the connection is limited first (D2, D28).
      beforeRun: (target) => {
        if (deps.mcp && target.provider === 'vercel') limitVercelMcp(deps.mcp, PUBLISH_ACTOR);
      },
      beforePlan: (target) => this.followLive(target),
      bindingFor: (id) => this.store.binding(id),
      // What a dns run did reaches its binding in the transaction that ends the run.
      onSettled: (run, plan) => this.domains.settled(run, plan),
    });
    this.core = {
      db: deps.db, events: deps.events, store: this.store, engine: this.engine, secrets: deps.secrets, projects: deps.projects, locks: deps.locks,
      tools: this.cli, logins: this.logins, adapters, logs, agent: { ...deps.agent, cwd: agentWork }, exportRoot: agentWork,
      lastLogin: new Map(), mcp: deps.mcp, now,
    };
    this.analyses = new Analyses(this.core);
    this.drafts = new Drafts(this.core, this.analyses);
    this.domains = new Domains(this.core, deps.domainChecks);
    this.ssh = new SshSetup(this.core, sshTransport, async () => {
      if (!deps.enableManagedSsh) throw new DomainError('forbidden', m.srv_ssh_isolation_required());
      const changed = await deps.enableManagedSsh();
      if (changed) this.ownerTokenVersion += 1;
      return changed;
    });
    this.files = new FileHostingSetup(this.core, fileTransport, async () => {
      if (!deps.enableManagedSsh) throw new DomainError('forbidden', m.srv_ssh_isolation_required());
      const changed = await deps.enableManagedSsh();
      if (changed) this.ownerTokenVersion += 1;
      return changed;
    }, deps.fileFetch);
    this.digitalOcean = new DigitalOceanSetup(this.core, doApi, doImages, deps.doOAuth ?? createDoOAuthService(), async () => {
      if (!deps.enableManagedSsh) throw new DomainError('forbidden', m.srv_ssh_isolation_required());
      const changed = await deps.enableManagedSsh();
      if (changed) this.ownerTokenVersion += 1;
      return changed;
    });
    this.agent = new SshAgentBroker({ publish: this, events: deps.events });
    this.setupRequests = new PublishSetupRequests({core:this.core,
      sshAction:(...args)=>this.ssh.action(...args),fileAction:(...args)=>this.files.action(...args),digitalOceanAction:(...args)=>this.digitalOcean.action(...args)});
    this.mcpSetupRequests = new McpSetupRequests(this.core);
    this.hostingAgent = new PublishAgentBroker({publish:this,monitoring:this.monitoring,events:deps.events,authority:new PublishAgentAuthority(deps.db),requests:this.setupRequests,integrations:this.mcpSetupRequests});
  }

  get managedSsh(): boolean { return managedSshAgentGate(this.home).isManaged(); }
  sshSetup(targetId: string) { return this.ssh.view(targetId); }
  sshAction(targetId: string, action: SshSetupAction, actor: string) { return this.ssh.action(targetId, action, actor); }
  digitalOceanSetup(targetId: string) { return this.digitalOcean.view(targetId); }
  digitalOceanAction(targetId: string, action: DoSetupAction, actor: string) { return this.digitalOcean.action(targetId, action, actor); }
  fileSetup(targetId: string) { return this.files.view(targetId); }
  fileAction(targetId: string, action: FileSetupAction, actor: string) { return this.files.action(targetId, action, actor); }
  async sshOperationPlan(targetId: string, operation: { operation: string; payload: Record<string, Json> }, actor: string): Promise<PlanView> {
    const target = this.target(targetId);
    if (target.provider !== 'ssh_docker') throw new DomainError('validation_error', m.srv_ssh_configuration_invalid());
    return this.planView(await this.engine.createPlan(targetId, 'settings', actor, undefined, undefined, operation));
  }

  // ------------------------------------------------------------ overview

  /** Every target of the project that is not archived, as its card shows it. Writes nothing. */
  async overview(projectId: string): Promise<PublishOverview> {
    this.core.projects.get(projectId);
    const targets = this.store.targetsOf(projectId).filter((target) => target.state !== 'archived');
    return {
      projectId,
      targets: await Promise.all(targets.map((target) => this.targetView(target))),
      domains: this.domains.activeOf(targets).map((binding) => this.domains.view(binding)),
    };
  }

  // ------------------------------------------------------------ the wizard

  draft(projectId: string, env: Environment, component: string, actor = 'user'): Promise<DraftView> {
    return this.drafts.draft(projectId, env, component, actor);
  }

  renewPlan(projectId: string, env: Environment, component: string, actor: string): Promise<DraftView> {
    return this.drafts.renewPlan(projectId, env, component, actor);
  }

  answer(projectId: string, env: Environment, component: string, questionId: string, value: unknown, version: number, actor: string): Promise<DraftView> {
    return this.drafts.answer(projectId, env, component, questionId, value, version, actor);
  }

  back(projectId: string, env: Environment, component: string, version: number, actor: string): Promise<DraftView> {
    return this.drafts.back(projectId, env, component, version, actor);
  }

  setSecret(projectId: string, env: Environment, component: string, name: string, value: string, actor: string): Promise<{ set: string[] }> {
    return this.drafts.setSecret(projectId, env, component, name, value, actor);
  }

  valuesFromLocalEnv(projectId: string, env: Environment, component: string, actor: string): Promise<{ set: string[] }> {
    return this.drafts.valuesFromLocalEnv(projectId, env, component, actor);
  }

  // ------------------------------------------------------------ analysis

  /** Starts (or reuses) the analysis of a commit, the tip of the default branch unless `sha` names one. */
  startAnalysis(projectId: string, sha?: string): Promise<AnalysisRecord> {
    return this.analyses.start(projectId, sha === undefined ? {} : { sha });
  }

  /** The analysis a release to an Orqestria server is made from (service/analysis.ts forRelease). */
  releaseAnalysis(projectId: string): Promise<AnalysisRecord> {
    return this.analyses.forRelease(projectId);
  }

  analysis(projectId: string, analysisId: string): AnalysisRecord {
    return this.analyses.get(projectId, analysisId);
  }

  // ------------------------------------------------------------ the CLI and its sign-in

  /** Each CLI Publish uses: whether it is there, its version, and whether that is new enough. */
  async tools(): Promise<Record<ToolId, ToolStatus>> {
    const ids = Object.keys(TOOL_VERSIONS) as ToolId[];
    const statuses = await Promise.all(ids.map((tool) => this.cli.status(tool)));
    return Object.fromEntries(ids.map((tool, index) => [tool, statuses[index]!])) as Record<ToolId, ToolStatus>;
  }

  installTool(tool: string): InstallJob {
    assertTool(tool);
    this.drafts.forgetTool(tool);
    return this.cli.install(tool);
  }

  installJob(id: string): InstallJob {
    const job = this.cli.job(id);
    if (!job) throw notFound({ jobId: id });
    return job;
  }

  /**
   * Starts a sign-in to the CLI (or returns the one still going); the wizard follows it. Refused
   * (`run_active`) while an active run publishes through that CLI: a sign-in rewrites its folder.
   */
  startLogin(tool: string): LoginSession {
    assertTool(tool);
    assertNoRunUses(this.core, tool);
    const session = this.logins.start(tool);
    this.drafts.followSignIn(tool, session.id);
    return session;
  }

  login(id: string): LoginSession {
    const session = this.logins.get(id);
    if (!session) throw notFound({ loginId: id });
    return session;
  }

  /**
   * Get a New Code (Ruling 110): the sign-in is cancelled (its CLI stopped) and a new one starts for
   * the same CLI, which the wizard follows from now on. Refused (`run_active`) as a start is.
   */
  async restartLogin(id: string): Promise<LoginSession> {
    const { tool } = this.login(id);
    assertNoRunUses(this.core, tool);
    const session = await this.logins.restart(id);
    if (!session) throw notFound({ loginId: id });
    this.drafts.followSignIn(tool, session.id);
    return session;
  }

  // ------------------------------------------------------------ targets and plans

  async validate(targetId: string): Promise<ConnectionCheck> {
    const target = this.target(targetId);
    const adapter = this.core.adapters[target.provider];
    if (!adapter) throw new DomainError('validation_error', m.srv_publish_provider_unavailable(), { reason: 'provider_unavailable', provider: target.provider });
    return adapter.validateConnection(structuredClone(target));
  }

  /** Whether the live site is still at the provider; the page asks in the background. */
  async presence(targetId: string): Promise<{ offline: Offline | null }> {
    return { offline: await this.engine.checkPresence(this.target(targetId).id) };
  }

  async createPlan(targetId: string, kind: PlanKind, actor: string, sha?: string): Promise<PlanView> {
    return this.planView(await this.engine.createPlan(this.target(targetId).id, kind, actor, sha));
  }

  plan(id: string): PlanView {
    const plan = this.store.plan(id);
    if (!plan) throw new DomainError('not_found', m.srv_publish_plan_not_found(), { planId: id });
    return this.planView(plan);
  }

  approve(planId: string, hash: string, actor: string): DeploymentApproval {
    return this.engine.approve(planId, hash, actor);
  }

  /** Why no standing rule starts the plan without a click, or null when one does (engine.whyNotCovered). */
  whyNotCovered(planId: string): RuleRefusal | null {
    return this.engine.whyNotCovered(planId);
  }

  // ------------------------------------------------------------ runs

  startRun(planId: string, hash: string, actor: string): DeploymentRun {
    return this.engine.start(planId, hash, actor);
  }

  run(id: string): RunView {
    const run = this.runOf(id);
    const plan = this.store.plan(run.planId);
    const subject = plan?.kind === 'dns' ? dnsSubjectOf(plan.steps) : null;
    return {
      ...run, steps: this.store.steps(id), approval: this.store.approvalsFor(run.planId).at(-1)?.scope ?? null,
      kind: plan?.kind ?? 'publish', subject: subject && { bindingId: subject.bindingId, action: subject.action, ...wwwModeOf(plan!.steps, subject.host) },
    };
  }

  /** The run's log lines after the first `after` ones (redacted and masked when they were written). */
  runLog(id: string, after: number): { lines: string[]; next: number } {
    const run = this.runOf(id);
    return this.withLog(run, (log) => log.read(after));
  }

  cancel(id: string, actor: string): DeploymentRun {
    return this.engine.cancel(this.runOf(id).id, actor);
  }

  /** Continues the step that waits for the person (Try Again / Continue on a waiting step). */
  async resume(id: string, actor: string): Promise<DeploymentRun> {
    const run = this.runOf(id);
    const waiting = this.store.steps(run.id).find((step) => step.state === 'waiting_user');
    if (!waiting) throw new DomainError('conflict', m.srv_publish_decision_not_open(), { reason: 'decision_not_open' });
    return this.engine.decide(run.id, waiting.key, 'continue', actor);
  }

  decide(id: string, stepKey: string, action: StepDecision, actor: string): Promise<DeploymentRun> {
    return this.engine.decide(this.runOf(id).id, stepKey, action, actor);
  }

  /** A plan that rolls the run's target back (approved and run like any other plan; a rule never covers one). */
  async rollbackPlan(runId: string, actor: string): Promise<PlanView> {
    return this.planView(await this.engine.createPlan(this.runOf(runId).targetId, 'rollback', actor));
  }

  /**
   * The agent's reading of a failed step (D24): the step's redacted log tail and reason go to one
   * read-only run (explain.ts); `{ text: null }` when the step did not fail or no answer came.
   */
  async explain(runId: string, stepKey: string): Promise<{ text: string | null }> {
    const run = this.runOf(runId);
    const step = this.store.steps(run.id).find((candidate) => candidate.key === stepKey);
    if (!step) throw new DomainError('not_found', m.srv_publish_step_not_found(), { runId, key: stepKey });
    if (step.state !== 'failed' && step.state !== 'outcome_unknown') return { text: null };
    const logTail = step.error?.logTail || this.withLog(run, (log) => log.tail(EXPLAIN_TAIL_LINES));
    const explained = await explainFailure(this.core.agent, { reason: step.error?.reason ?? 'unknown', logTail });
    return explained ?? { text: null };
  }

  // ------------------------------------------------------------ domains (M2)

  /** A binding of `domain` for the Live target, at once and without facts: the detection runs in the background. */
  async createBinding(targetId: string, domain: string, actor: string): Promise<DomainBindingView> {
    return this.domains.view(await this.domains.create(targetId, domain, actor));
  }

  binding(id: string): DomainBindingView {
    return this.domains.view(this.domains.get(id));
  }

  /** A dns plan of the binding (approved and started as any plan). */
  async bindingPlan(id: string, action: DnsAction, wwwMode: Exclude<WwwMode, 'none'> | undefined, actor: string): Promise<PlanView> {
    return this.planView(await this.domains.plan(id, action, wwwMode, actor));
  }

  /** Check Again: the watch starts over (also after it ended), and the facts are looked up again. */
  checkBinding(id: string, actor: string): DomainBindingView {
    return this.domains.view(this.domains.checkAgain(id, actor));
  }

  /**
   * Make Primary: the binding becomes the target's primary, with its apex or its www as the address (`primary`;
   * without it, as it is). Asking twice is asking once: the redirect plan an apex needs once it is connected is
   * the one still waiting, when there is one.
   */
  async makePrimary(id: string, primary: 'apex' | 'www' | undefined, actor: string): Promise<{ binding: DomainBindingView; plan: PlanView | null }> {
    const { binding, plan } = await this.domains.makePrimary(id, primary, actor);
    return { binding: this.domains.view(binding), plan: plan === null ? null : this.planView(plan) };
  }

  /** For the server, at startup: the check loop's timer starts, and what is due is checked now. */
  watchDomains(): void {
    this.domains.start();
  }

  /** One round of the check loop now (the timer's; tests drive it). */
  checkDomains(): Promise<void> {
    return this.domains.tick();
  }

  // ------------------------------------------------------------ standing rules

  createRule(input: RuleInput, actor: string): DeploymentRule {
    const target = this.target(input.targetId);
    const rule: DeploymentRule = {
      id: randomUUID(), projectId: target.projectId, targetId: target.id, environment: target.environment, allowed: ['new_release'],
      costLimit: input.costLimit, requireTestFirst: input.requireTestFirst ?? false, createdBy: actor, expiresAt: input.expiresAt ?? null, revokedAt: null,
    };
    transaction(this.core.db, () => {
      this.store.insertRule(rule);
      this.core.events.append({ projectId: target.projectId, type: 'publish.rule_changed', payload: { ruleId: rule.id, targetId: target.id, change: 'created' }, actor });
    });
    return rule;
  }

  revokeRule(id: string, actor: string): DeploymentRule {
    const rule = this.store.rule(id);
    if (!rule) throw notFound({ ruleId: id });
    return transaction(this.core.db, () => {
      const revoked = this.store.revokeRule(id, this.core.now().toISOString());
      this.core.events.append({ projectId: rule.projectId, type: 'publish.rule_changed', payload: { ruleId: id, targetId: rule.targetId, change: 'revoked' }, actor });
      return revoked;
    });
  }

  // ------------------------------------------------------------ the runtime

  /** At startup: the runs a stopped process left go on, or wait for a decision (design §5.4). */
  recover(): Promise<{ resumed: number; needsDecision: number }> {
    return this.engine.recover();
  }

  /**
   * Resolves once no analysis is queued or running in this process (an export is not interrupted), and no
   * domain lookup or check runs in the background: for tests, after close().
   */
  async idle(): Promise<void> {
    await Promise.all([this.analyses.idle(), this.domains.idle()]);
  }

  /** At shutdown: sign-ins still going are stopped; runs and analyses write nothing more and are picked up at the next start. */
  /** The project's live SSH servers and the security facts their runner reports. */
  productionServers(projectId: string): Promise<ProductionServer[]> {
    const adapter = this.adapters.ssh_docker;
    return productionServers(this.store.targetsOf(projectId), async (target) =>
      adapter ? parseSshInspection(await adapter.inspectTarget(target), target.id) : null);
  }

  resumePower(): void { this.domains.resumePower(); }

  async suspendPower(): Promise<void> {
    this.domains.stop();
    await Promise.all([this.engine.suspendPower(), this.logins.close()]);
  }

  close(): void {
    this.monitoring.close();
    this.digitalOcean.close();
    this.hostingAgent.close();
    this.engine.stop();
    this.analyses.stop();
    this.domains.stop();
    void this.logins.close().catch((error: unknown) => console.error('publish: sign-ins did not stop', error)); // i18n-ignore: a log line for the developer
  }

  // ------------------------------------------------------------ lookups

  /**
   * The Test target Vercel brings with Live (`configuration.followsLive`, D29) publishes into Live's
   * project with Live's account: right before it is planned it takes what it shares with Live as Live
   * has it now (the project name, business use, the account and team, the project id), not a copy taken
   * once (Ruling 99, M7). Its own fields (its values, the bypass choice) stay.
   */
  private followLive(test: DeploymentTarget): void {
    const own = isObject(test.configuration) ? test.configuration : {};
    if (test.environment !== 'test' || own['followsLive'] !== true) return;
    const live = this.store.targetFor(test.projectId, 'live', test.component);
    if (!live || live.provider !== test.provider) return;
    const shared = isObject(live.configuration) ? live.configuration : {};
    const configuration: Record<string, Json> = { ...own };
    for (const key of SHARED_WITH_LIVE) {
      if (Object.hasOwn(shared, key)) configuration[key] = shared[key]!;
      else delete configuration[key];
    }
    const patch: TargetPatch = {};
    if (canonicalJson(configuration) !== canonicalJson(own)) patch.configuration = configuration;
    if (canonicalJson(live.accountRef) !== canonicalJson(test.accountRef)) patch.accountRef = live.accountRef;
    if (live.remoteResourceId !== test.remoteResourceId) patch.remoteResourceId = live.remoteResourceId;
    if (Object.keys(patch).length === 0) return;
    transaction(this.core.db, () => {
      this.store.updateTarget(test.id, patch);
      targetChanged(this.core, test, { change: 'from_live', fields: Object.keys(patch) }, PUBLISH_ACTOR);
    });
  }

  /** The target's active domain run, else its last one, with what it is about. */
  private domainRunOf(target: DeploymentTarget): DomainRunView | null {
    const run = this.store.activeRunFor(target.id, ['dns']) ?? this.store.latestRun(target.id, ['dns']);
    const plan = run === null ? null : this.store.plan(run.planId);
    const subject = plan === null ? null : dnsSubjectOf(plan.steps);
    return run === null || subject === null ? null : { ...run, bindingId: subject.bindingId, action: subject.action };
  }

  private planView(plan: DeploymentPlan): PlanView {
    let sshOperation: PlanView['sshOperation'];
    if (plan.kind === 'settings' && this.target(plan.targetId).provider === 'ssh_docker') {
      const step = plan.steps.find((step) => step.key === 'ssh.operation');
      const input = step && isObject(step.input) ? step.input : {};
      const payload = isObject(input.payload) ? { ...input.payload } : {};
      delete payload.backupRequired; delete payload.backupId;
      if (typeof input.operation === 'string' && validMaintenance(input.operation, payload)) sshOperation = { operation: input.operation, payload };
    }
    return { ...plan, coveredByRule: this.engine.coveringRuleOf(plan.id), ...(sshOperation ? { sshOperation } : {}) };
  }

  private target(id: string): DeploymentTarget {
    const target = this.store.target(id);
    if (!target) throw new DomainError('not_found', m.srv_publish_target_not_found(), { targetId: id });
    return target;
  }

  private runOf(id: string): DeploymentRun {
    const run = this.store.run(id);
    if (!run) throw new DomainError('not_found', m.srv_publish_run_not_found(), { runId: id });
    return run;
  }

  /** Reads a run's log. A run that has ended has no handle to keep: it is let go again after the read. */
  private withLog<T>(run: DeploymentRun, read: (log: ReturnType<RunLogs['open']>) => T): T {
    const target = this.target(run.targetId);
    const log = this.core.logs.open(run.id, target.projectId);
    try {
      return read(log);
    } finally {
      if (!ACTIVE.has(run.state)) this.core.logs.close(run.id);
    }
  }

  private async targetView(target: DeploymentTarget): Promise<TargetView> {
    const adapter = this.core.adapters[target.provider];
    let rollback: TargetView['rollback'] = 'none';
    if (adapter) rollback = await adapter.rollbackCapabilities(structuredClone(target)).catch((): TargetView['rollback'] => 'none');
    // A team the person chose is what the card names; else the account.
    const team = isObject(target.accountRef) ? target.accountRef['teamName'] : undefined;
    const name = typeof team === 'string' ? team : isObject(target.accountRef) ? target.accountRef['name'] : undefined;
    const liveRelease = this.store.liveRelease(target.id);
    const takingDown = this.store.activeRunFor(target.id, ['take_down']);
    return {
      id: target.id,
      environment: target.environment,
      component: target.component,
      provider: target.provider,
      state: target.state,
      account: typeof name === 'string' ? { name } : null,
      secrets: valueList(target, analysisOf(this.core, target)),
      liveRelease,
      activeRun: this.store.activeRunFor(target.id, PUBLISH_RUN_KINDS) ?? (takingDown && { ...takingDown, kind: 'take_down' }),
      lastRun: this.store.latestRun(target.id, PUBLISH_RUN_KINDS),
      domainRun: this.domainRunOf(target),
      rollback,
      rules: this.store.rulesFor(target.id),
      region: target.region,
      lastPublish: liveRelease === null ? null : this.lastPublish(liveRelease),
      domainName: domainNameOf(target),
      offline: this.engine.offlineOf(target.id),
      takeDownRefusal: takeDownRefusal(this.store, adapter, target),
    };
  }

  /**
   * The run that put the live release up: the publish that made it, or a rollback that put it back
   * later (Ruling 93), which the card then names, with its time. Its plan names the commit (an empty
   * sha for a version Orqestria did not make: "an earlier version"), the plan's last approval who
   * approved it.
   */
  private lastPublish(release: DeploymentRelease): LastPublish {
    const run = this.store.latestRunWithRelease(release.id) ?? this.store.run(release.runId);
    const plan = run === null ? null : this.store.plan(run.planId);
    const approval = plan === null ? undefined : this.store.approvalsFor(plan.id).at(-1);
    const rolledBack = run !== null && run.id !== release.runId;
    return {
      runId: run?.id ?? release.runId, at: rolledBack ? (run.finishedAt ?? run.startedAt) : release.createdAt, sha: release.revision,
      subject: release.revision !== '' && plan?.sourceRevision.sha === release.revision ? plan.sourceRevision.subject : null,
      approval: approval?.scope ?? null,
    };
  }
}

/** The domain the Live wizard stored for an existing domain, shown in Unicode; null for the test address, and on Test. */
function domainNameOf(target: DeploymentTarget): string | null {
  const answers = target.wizard.answers;
  const name = answers['domain.name'];
  if (target.environment !== 'live' || answers['domain.choice'] !== 'have_domain' || typeof name !== 'string') return null;
  return domainToUnicode(name) || name;
}

/**
 * The address a domain plan's redirect step ends in: the host that redirects nowhere is the address, the
 * apex (`to_apex`) or its www (`to_www`). Nothing for a plan without one (a subdomain, records, disconnect).
 */
function wwwModeOf(steps: ReadonlyArray<{ key: string; input: Json }>, apex: string): { wwwMode?: 'to_apex' | 'to_www' } {
  for (const step of steps) {
    const redirects = isObject(step.input) ? step.input['redirects'] : undefined;
    if (!Array.isArray(redirects)) continue;
    const address = redirects.find((entry) => isObject(entry) && entry['to'] === null);
    const host = isObject(address) ? address['host'] : undefined;
    if (typeof host === 'string') return { wwwMode: host === apex ? 'to_apex' : 'to_www' };
  }
  return {};
}

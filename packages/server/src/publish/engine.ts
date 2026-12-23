import { validateApplicationToken } from '../projectStatus/application.ts';
import { DO_STEP_OPERATIONS, doIdentity, doPolicyDecision, doSettings, parseDoPolicy } from './digitalOcean/permissions.ts';
/**
 * PublishEngine: a plan of a target is approved, started as a run, and the run's steps are driven
 * one at a time through the target's adapter (design §5.2–§5.3, §6). After a restart `recover()`
 * picks up the runs a stopped process left (§5.4), and `decide()` takes the person's decision about
 * a step; their rules are in recovery.ts.
 *
 * - Durable first. Every transition is written with its event in one transaction; the events go
 *   out after the commit. Before an adapter is called its step is `running`, with the attempt and
 *   the idempotency key `runId:key:attempt`; an operation id (with the attempt that recorded it,
 *   `operationAttempt`) and a checkpoint (a plain object; anything else throws) are written the
 *   moment the adapter reports them, and a failure keeps whether it was transient. A process that
 *   dies anywhere leaves what recovery needs. The `crash` hook lets a test die right before and
 *   right after an adapter call.
 * - One step at a time per target, under the KeyedMutex key `publish:<targetId>` (the runtime's
 *   shared mutex when one is given). Each step reads its row and the run's state again under the
 *   lock, so a stop that came while it waited is seen.
 * - A failure the adapter marks transient is handled by the step's retry class (design §5.2), with
 *   withRetry's backoff between attempts (each a new attempt and key):
 *   - `safe`: a new attempt;
 *   - `never` (a purchase): no new attempt, ever. The purchase may have gone through, so the step is
 *     `outcome_unknown` and the run waits in `needs_decision`; a permanent failure stands;
 *   - `reconcile`: the provider is asked about the attempt first, by the operation id the attempt
 *     recorded, else by its idempotency key: still running is polled, succeeded is collected (with
 *     no id of the attempt's own there is nothing to collect, and the step is done), only a failure
 *     the provider confirms gets a new attempt, and an answer it cannot give is `outcome_unknown`.
 *   A step gets one attempt more than there are retry waits, counted over all its attempts, the ones
 *   before a restart included. The operation id of an earlier attempt stays on the row until a new
 *   one is recorded, but it is not the current attempt's: the attempt's `ctx.step` has none (it has
 *   started nothing yet), and the provider is asked about the attempt by its idempotency key
 *   (recovery.ts, asAttempt). Anything else that does not succeed stops the run: `succeeded` when
 *   every step did, `partially_succeeded` when a release went live first, `failed` otherwise.
 * - `waiting_provider`: the engine asks `inspectOperation` again after `pollAfterMs` until the
 *   provider answers succeeded or failed. A confirmed `safe` or `reconcile` step whose attempt
 *   recorded its operation id is called once more, with the same attempt and that id, to collect its
 *   result (a release, its URL): contract.ts says such a call starts nothing new. A `never` step, or
 *   one with no operation id of its attempt, is marked succeeded without a call. An answer the
 *   provider cannot give (`unknown`, or a throw) makes the step `outcome_unknown` and the run waits
 *   in `needs_decision`; so does a collect that fails transiently, which could not read back what the
 *   provider says it did (Ruling 96). A step that waits for the provider, succeeds or has an unknown
 *   outcome has its earlier error cleared.
 * - `waiting_user`: after a release the run ends `partially_succeeded`. Before one the run stays
 *   `running` (it holds the target) and its loop stops until the person continues or cancels it.
 * - Cancel sets `cancel_requested`. The loop stops at the next step boundary or retry wait, and a
 *   running step is interrupted (its `ctx.signal`) only when it is `abortable`. A run that no loop
 *   drives (waiting for a decision or for the person) is cancelled at once. What the plan would
 *   create stays listed in `leftBehind` once a step that changes something has started. A step the
 *   plan marks `continueOnCancel` (a Live upload goes live by itself) is one unit with the next one:
 *   the loop does not stop between them, and once a step that changes production has finished (that
 *   upload, a release, a rollback) the stop came too late (Rulings 98, 101): the run goes on to its end
 *   and, when such a step finished after the stop, says so in words of what happened (Ruling 102:
 *   `notices: [{ code: 'stop_too_late' | 'stop_too_late_test' | 'stop_too_late_rollback' }]`). Such a step
 *   whose outcome nobody can tell makes the run wait for a decision, never end `cancelled`; the stop is
 *   still told from the event log when the decision lets the run succeed.
 * - Recovery (`recover()`, design §5.4) first stops the CLI process groups the run's steps recorded
 *   (`ctx.recordProcess`) that are still alive, and waits for them, so no lookup races a deploy a
 *   stopped process left going; one that will not stop makes its step `outcome_unknown`. Then it
 *   looks at each unfinished run's first step that has not succeeded, and never repeats what the
 *   provider may have done: a `never` step is not called
 *   again, a `reconcile` step is asked about before anything else, and a permanent failure is not
 *   retried. The loop it starts again
 *   resumes that step first (it was under way, so a stop that was asked for lets it finish as a
 *   running step would), then goes on as usual.
 * - Decisions (`decide()`) are written with the person as the actor, in one transaction with their
 *   events; what follows runs in the run's loop. A run cancelled while a decision (or recovery) asks
 *   the provider stays cancelled.
 * - An adapter that throws fails its step: the reason comes from a DomainError's `details.reason`
 *   (else `unknown`) and the message goes to the run log. Anything else that throws in the loop is
 *   taken as a crash: the rows stay as they are for recovery, and `settled()` rejects.
 * - Plans with a blocker or without steps are neither approved nor started.
 * - A `dns` plan is about one domain binding of the target (its subject, DnsSubject): the adapter drafts
 *   it from the binding as it is now, and the engine writes the subject (`bindingId`, the binding's
 *   `host`, `action`) into every step's input, so the plan hash binds it and a run's binding is found from
 *   its plan's steps (dnsSubjectOf). No standing rule starts one (ruleCovers takes publish plans only).
 * - A run whose every step succeeded, but whose app check could only read the provider's own state
 *   (a `verify_app` step that checkpointed `verifiedBy: 'provider'`, D29 option 3), ends
 *   `partially_succeeded`: an unverified publish never ends `succeeded`.
 * - `stop()` is for the runtime's shutdown: no loop starts any more, a wait ends at once, an
 *   abortable step is interrupted, and a loop leaves its run as it is at the next step boundary
 *   (nothing is concluded), so the next start recovers it as after a crash.
 * - Source: `ctx.source()` exports the planned commit into `<workDir>/src` on its first call and
 *   gives every later call of the run the same folder; adapters never get the repository path. The
 *   folder is removed once the run settles (a run waiting for a decision keeps it, for recovery).
 * - Earlier steps: `ctx.earlier(key)` gives a step before this one as its row is now (a copy), so a
 *   step can go on from what an earlier one saved (a deployment id in its checkpoint).
 * - Secrets: `ctx.secret` reads the target's ref through SecretStore and masks the value on the run
 *   log before handing it out. No event payload holds a value, an error text or a log tail. When a
 *   run settles, its log handle and the values masked on it are let go.
 */
import { randomUUID } from 'node:crypto';
import type { DeploymentMonitoring } from '../projectStatus/deployment.ts';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { m, type LocalizedString } from '@orqestria/i18n';
import { groupAlive, processStartTime, stopGroup } from '@orqestria/providers';
import { isUniqueViolation, savepoint, transaction, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import { KeyedMutex } from '../locks.ts';
import type { SecretStore } from '../secrets.ts';
import type { AdapterRegistry, DeployAdapter, StepContext, StepOutcome } from './adapters/contract.ts';
import type { ProjectAnalysis } from './analysis/types.ts';
import { canonicalJson, checkApproval, planExpiry, planHash, ruleCovers, ruleRefusal, type RuleCheck, type RuleRefusal } from './approvals.ts';
import { connectionOf, sshConfiguration } from './ssh/connection.ts';
import { checkSshIdentity, evaluateSshPolicy, parseSshPolicy, sshIdentityOf, type SshPolicyDecision } from './ssh/permissions.ts';
import { fileIdentity, filePolicyDecision, parseFilePolicy, type FilePolicyDecision } from './fileHosting/permissions.ts';
import { fileSettings } from './fileHosting/connection.ts';
import { FILE_STEP_OPERATIONS } from './adapters/fileHosting.ts';
import type { RunLog, RunLogs } from './logs.ts';
import {
  asAttempt,
  decisionFits,
  DRIVEN,
  isJsonObject,
  OPERATION_ANSWERS,
  ownsOperation,
  RECOVERABLE,
  recoveryOf,
  type OperationAnswer,
  type StepDecision,
} from './recovery.ts';
import { DEFAULT_DELAYS_MS, pause, withRetry } from './retry.ts';
import { exportRevision, hasUncommittedChanges, resolveRevision } from './source.ts';
import type { PublishStore, StepPatch } from './store.ts';
import { isOffline, offlineOf, retire, sharingResource, takeDownRefusal, takeDownWarnings, type Offline } from './takeDown.ts';
import {
  ACTIVE_RUN_STATES,
  type CostLine,
  type DeploymentApproval,
  type DeploymentPlan,
  type DeploymentRelease,
  type DeploymentRule,
  type DeploymentRun,
  type DeploymentStep,
  type DeploymentTarget,
  type DnsSubject,
  type DomainBinding,
  type ErrorReason,
  type Json,
  type PlanDraft,
  type PlanKind,
  type PlannedStep,
  type PlanNotice,
  type RunState,
  type SourceRevision,
  type StepState,
} from './types.ts';

export interface PublishEngineDeps {
  enabled?: () => boolean;
  monitoring?: Pick<DeploymentMonitoring, 'forPlan' | 'assertPlan'>;
  db: Db;
  events: EventStore;
  store: PublishStore;
  adapters: AdapterRegistry;
  secrets: SecretStore;
  logs: RunLogs;
  /** Each run works in `<workRoot>/<runId>/`, owner-only. */
  workRoot: string;
  /**
   * The analysis a plan of `kind` is made from: for a publish, that of the commit it publishes (it may
   * analyse the commit first, and may change the target: the analysis it follows, values it makes; the
   * engine reads the target again after it); for a rollback, the target's own.
   */
  analysisFor: (target: DeploymentTarget, revision: SourceRevision, kind: PlanKind) => ProjectAnalysis | Promise<ProjectAnalysis>;
  projectRepo: (projectId: string) => { repoPath: string; defaultBranch: string };
  now?: () => Date;
  /** The waits before each retry of a transient failure (retry.ts has the default). */
  delaysMs?: number[];
  /** The wait between two asks about an operation whose adapter named none (default 5 s). */
  pollMs?: number;
  /** Tests only: throws to stop the process at a point, as a crash would. */
  crash?: (point: 'before_apply' | 'after_apply', stepKey: string) => void;
  /**
   * Called with the target right before a run of it is written and started, whoever starts it (the wizard's
   * approval, the API, a standing rule). What it throws refuses the start; nothing has been written then.
   */
  beforeRun?: (target: DeploymentTarget) => void;
  /**
   * Called with the target before a plan of it is made, to bring it up to date (the engine reads it
   * again after): the Test target Vercel brings with Live takes what it shares with Live then (Ruling 99, M7).
   */
  beforePlan?: (target: DeploymentTarget) => void;
  /** The runtime's shared mutex, so other Publish operations on a target wait for its steps (default: one of its own). */
  locks?: KeyedMutex;
  /** The domain binding a `dns` plan names, or null when there is none (default: the store's). */
  bindingFor?: (id: string) => DomainBinding | null;
  /**
   * Called once a run has ended (succeeded, partially succeeded, failed or cancelled), with the run and its
   * plan, inside the transaction that ends it and after its `publish.run_state_changed`: what follows from
   * the run (a dns run's binding) is written with it. A run that only waits for a decision has not ended.
   * It runs in a savepoint: when it throws, what it wrote (its events too) is undone and the run still ends.
   */
  onSettled?: (run: DeploymentRun, plan: DeploymentPlan) => void;
}

/** The actor of what the engine does on its own. */
const ACTOR = 'publish';
const ACTIVE: ReadonlySet<RunState> = new Set(ACTIVE_RUN_STATES);
/** The step states a loop goes past. */
const DONE: ReadonlySet<StepState> = new Set<StepState>(['succeeded', 'skipped']);
const OUTCOMES: ReadonlySet<string> = new Set<StepOutcome['state']>(['succeeded', 'failed', 'waiting_user', 'waiting_provider', 'outcome_unknown']);
const POLL_MS = 5000;
/** How far the OS's start time of a recorded pid may be from when the step recorded it (as the orchestrator allows). */
const ORPHAN_START_SLACK_MS = 15_000;
/** How many lines of the run log a failed step keeps as its `logTail`. */
const TAIL_LINES = 20;
/** The revision of a version whose commit Orqestria does not know: a release it did not make, put back by a rollback. */
const UNKNOWN_REVISION: SourceRevision = { sha: '', subject: '', date: '', treeHash: '' };

/** Every ErrorReason, so a reason in a thrown DomainError can be told apart from any other text. */
const ERROR_REASONS = {
  login_expired: true, not_signed_in: true, permission_denied: true, network: true, provider_unavailable: true,
  rate_limited: true, build_failed: true, health_check_failed: true, version_mismatch: true, plan_changed: true,
  plan_expired: true, quote_expired: true, price_increased: true, missing_secret: true, tool_missing: true,
  name_taken: true, domain_in_other_account: true, subdomain_needs_project: true, invalid_domain: true, unknown: true,
} satisfies Record<ErrorReason, true>;

type Refusal = 'plan_changed' | 'plan_expired' | 'not_approved' | 'plan_used' | 'plan_blocked' | 'plan_empty' | 'run_active'
  | 'decision_not_open' | 'not_verifiable';
const REFUSALS: Record<Refusal, () => LocalizedString> = {
  plan_changed: () => m.srv_publish_plan_changed(),
  plan_blocked: () => m.srv_publish_plan_blocked(),
  plan_empty: () => m.srv_publish_plan_empty(),
  plan_expired: () => m.srv_publish_plan_expired(),
  not_approved: () => m.srv_publish_not_approved(),
  plan_used: () => m.srv_publish_plan_used(),
  run_active: () => m.srv_publish_run_active(),
  decision_not_open: () => m.srv_publish_decision_not_open(),
  not_verifiable: () => m.srv_publish_not_verifiable(),
};

/** A loop that drives one run in this process. */
interface Loop {
  done: Promise<DeploymentRun>;
  cancel: AbortController;
}

/** The run a write is about: its target (events carry its project) and its plan (a release names its commit). */
interface Scope {
  runId: string;
  target: DeploymentTarget;
  plan: DeploymentPlan;
}

/** What a loop holds while it drives a run. */
interface Drive extends Scope {
  adapter: DeployAdapter;
  log: RunLog;
  workDir: string;
  loop: Loop;
  /** The project's checkout, for `ctx.source()` only. */
  repoPath: string;
  /** The export of the planned commit, once a step asked for it. */
  source?: Promise<string>;
}

/** Where one attempt of a step ended, and whether a new attempt may follow. */
interface Attempt {
  state: StepState;
  again: boolean;
}

/** How follow() asks the provider: the first wait, the wait between asks, and what a confirmed failure means. */
interface Follow {
  wait: number;
  every: number;
  /** A failure the provider confirms lets a new attempt follow (a `reconcile` step), instead of failing the step. */
  failedMeansAgain: boolean;
  /** What the provider answered already: taken as the first answer, without asking again. */
  answer?: OperationAnswer;
}

/** What a loop does first with the step it resumes, in place of a new attempt of it. */
type First = { key: string } & (
  | { how: 'continue' } // the person continued a step that waited for them: call it again, in the same attempt
  | ({ how: 'follow' } & Pick<Follow, 'failedMeansAgain' | 'answer'>) // follow the provider (at once), then as it says
);

type Recorded = StepOutcome | { state: 'outcome_unknown' };

export class PublishEngine {
  private readonly enabled: () => boolean;
  private readonly db: Db;
  private readonly events: EventStore;
  private readonly store: PublishStore;
  private readonly adapters: AdapterRegistry;
  private readonly secrets: SecretStore;
  private readonly logs: RunLogs;
  private readonly workRoot: string;
  private readonly analysisFor: PublishEngineDeps['analysisFor'];
  private readonly projectRepo: PublishEngineDeps['projectRepo'];
  private readonly now: () => Date;
  private readonly delaysMs: number[] | undefined;
  private readonly pollMs: number;
  private readonly crash: PublishEngineDeps['crash'];
  private readonly beforeRun: PublishEngineDeps['beforeRun'];
  private readonly beforePlan: PublishEngineDeps['beforePlan'];
  private readonly monitoring: PublishEngineDeps['monitoring'];
  private readonly locks: KeyedMutex;
  private readonly bindingFor: (id: string) => DomainBinding | null;
  private readonly onSettled: PublishEngineDeps['onSettled'];
  /** Set by stop(): the process is shutting down. */
  private stopped = false;
  /** Aborted by stop(): ends every wait and interrupts every abortable step. */
  private readonly halt = new AbortController();
  private readonly loops = new Map<string, Loop>();
  /** Runs whose loop the crash hook stopped: nothing to report, that was the point. */
  private readonly crashed = new Set<string>();

  constructor(deps: PublishEngineDeps) {
    this.enabled = deps.enabled ?? (() => true);
    this.db = deps.db;
    this.events = deps.events;
    this.store = deps.store;
    this.adapters = deps.adapters;
    this.secrets = deps.secrets;
    this.logs = deps.logs;
    this.workRoot = deps.workRoot;
    this.analysisFor = deps.analysisFor;
    this.projectRepo = deps.projectRepo;
    this.now = deps.now ?? (() => new Date());
    this.delaysMs = deps.delaysMs;
    this.pollMs = deps.pollMs ?? POLL_MS;
    this.crash = deps.crash;
    this.beforeRun = deps.beforeRun;
    this.beforePlan = deps.beforePlan;
    this.monitoring = deps.monitoring;
    this.locks = deps.locks ?? new KeyedMutex();
    this.bindingFor = deps.bindingFor ?? ((id) => this.store.binding(id));
    this.onSettled = deps.onSettled;
  }

  /**
   * For the runtime's shutdown (see the header): starts no loop any more, ends every wait, interrupts
   * abortable steps, and lets each loop leave its run as it is for recovery at the next start.
   */
  async suspendPower(): Promise<void> {
    const runs = this.store.runsIn([...ACTIVE]);
    for (const run of runs) this.cancel(run.id, 'user');
    await Promise.all(runs.map(run => this.settled(run.id)));
  }

  stop(): void {
    this.stopped = true;
    this.halt.abort();
  }

  // Plans and approvals

  /**
   * Drafts a plan of the commit `sha` (default: the tip of the project's default branch) through
   * the target's adapter, from that commit's analysis, and puts it up for approval in place of the
   * target's earlier plans of the same kind that were still waiting, and for a `dns` plan only those of
   * its binding (Ruling 10): a domain plan never replaces a publish plan the person is reviewing, nor the
   * reverse, nor one domain's plan another's. A working tree with changes that are not
   * committed adds the warning `uncommitted_changes`: they are not published. In a publish plan, a
   * `person` value the commit's analysis says is required and the target has no value for is the
   * blocker `missing_secret` (`params.name`): the app would run without it. A rollback puts an
   * earlier release back and is never blocked by a value a newer commit asks for; its revision is
   * that release's commit (restoredRevision), not the tip.
   *
   * A `dns` plan names its `subject`: a binding of this target (else `not_found`,
   * srv_publish_binding_not_found), which the adapter drafts the plan from. It publishes nothing, so a
   * working tree with changes is no warning there, and git is not asked: its revision is the target's
   * analysed commit (m3). A `take_down` plan is the same there. It is blocked, before the host is asked,
   * for a target that cannot be taken offline from here (takeDown.ts).
   */
  async createPlan(targetId: string, kind: PlanKind, actor: string, sha?: string, subject?: DnsSubject, sshOperation?: { operation: string; payload: Record<string, Json> }): Promise<DeploymentPlan> {
    // A caller's bug, never a person's text.
    if (subject !== undefined && kind !== 'dns') throw new TypeError('Only a dns plan has a subject.'); // i18n-ignore
    this.adapterOf(this.target(targetId));
    if (kind === 'dns') this.bindingOf(targetId, subject);
    this.beforePlan?.(structuredClone(this.target(targetId)));
    const before = this.target(targetId);
    this.managedDecision({ targetId, steps: [] }, before);
    const repo = this.projectRepo(before.projectId);
    // A domain plan publishes nothing: it is made from the target's analysed commit, without asking git (m3), so a
    // repository that moved, or a renamed branch, never stops a Disconnect.
    const publishes = kind !== 'dns' && kind !== 'take_down';
    const revision = !publishes ? this.analysedRevision(before) : await resolveRevision(repo.repoPath, repo.defaultBranch, sha);
    const dirty = publishes && (await hasUncommittedChanges(repo.repoPath));
    const analysis = await this.analysisFor(structuredClone(before), revision, kind);
    const monitoring = kind === 'publish' && this.monitoring
      ? await this.monitoring.forPlan(this.target(targetId), analysis, revision, actor) : { binding: null, warnings: [] };
    // As the analysis left it: the analysis it follows now, and any value it made.
    const target = this.target(targetId);
    const adapter = this.adapterOf(target);
    this.managedDecision({ targetId, steps: [] }, target);
    // The binding as it is now, after the waits above.
    const dns = kind === 'dns' ? { subject: subject!, binding: this.bindingOf(targetId, subject) } : null;
    const down = kind === 'take_down' ? takeDownRefusal(this.store, adapter, target) : null;
    const drafted = down ? blockedDraft(down) : await adapter.plan({ target: structuredClone(target), analysis, revision, kind, ...(kind === 'take_down' && { release: this.store.liveRelease(targetId)! }), ...(sshOperation && { sshOperation }), ...(dns && { subject: { ...dns.subject }, binding: structuredClone(dns.binding) }) });
    const withMonitoring = monitoring.binding ? { ...drafted, steps: drafted.steps.map(step => ({ ...step,
      input: { ...(isJsonObject(step.input) ? step.input : {}), applicationMonitoring: { ...monitoring.binding! } },
    })) } : drafted;
    const draft = dns ? { ...withMonitoring, steps: withMonitoring.steps.map((step) => withSubject(step, dns.subject, dns.binding)) } : withMonitoring;
    const missing = (kind === 'publish' ? analysis.envNames : [])
      .filter((env) => !['ORQESTRIA_METRICS_TOKEN','ORQESTRIA_RELEASE_ID','ORQESTRIA_RELEASE'].includes(env.name) && env.class === 'person' && env.required && !Object.hasOwn(target.secretRefs, env.name))
      .map((env) => ({ code: 'missing_secret', params: { name: env.name } }));
    // A rollback names the version it puts back, never the tip (Ruling 93).
    const planned = kind === 'rollback' ? await this.restoredRevision(target.id, repo, draft.rollbackPlan.previousReleaseId) : revision;
    const createdAt = this.now();
    // Field by field, so the hash covers exactly what the store keeps and reads back.
    const body: Omit<DeploymentPlan, 'id' | 'planHash' | 'state' | 'expiresAt' | 'createdAt'> = {
      targetId, kind, sourceRevision: planned, artifactHash: planned.treeHash,
      steps: draft.steps, resourceDiff: draft.resourceDiff, dnsDiff: draft.dnsDiff, cost: draft.cost, quoteRefs: draft.quoteRefs,
      migrationPlan: draft.migrationPlan, rollbackPlan: draft.rollbackPlan, downtime: draft.downtime,
      warnings: [...draft.warnings, ...monitoring.warnings, ...(dirty ? [{ code: 'uncommitted_changes' }] : []), ...(kind === 'take_down' && !down ? takeDownWarnings(this.store, target) : [])], blockers: [...draft.blockers, ...missing],
    };
    if (body.steps.length) this.managedDecision(body, this.target(targetId));
    const plan: DeploymentPlan = {
      ...body, id: randomUUID(), planHash: planHash(body, target), state: 'awaiting_approval',
      expiresAt: planExpiry(createdAt, []).toISOString(), createdAt: createdAt.toISOString(),
    };
    transaction(this.db, () => {
      for (const earlier of this.store.plansFor(targetId, ['awaiting_approval'])) {
        if (replaces(plan, earlier, subject)) this.store.setPlanState(earlier.id, 'superseded');
      }
      this.store.insertPlan(plan);
      this.events.append({
        projectId: target.projectId, type: 'publish.plan_created', payload: { planId: plan.id, targetId, kind, revision: planned.sha }, actor,
      });
    });
    return plan;
  }

  /** The commit the target's analysis is of, known by its sha only (a domain plan shows no version); none without an analysis. */
  private analysedRevision(target: DeploymentTarget): SourceRevision {
    const analysis = target.analysisId === null ? null : this.store.analysis(target.analysisId);
    return { ...UNKNOWN_REVISION, sha: analysis?.commitSha ?? '' };
  }

  /**
   * The version a rollback puts back (Ruling 93): the commit of the target's release the provider knows
   * as `providerReleaseId`. A release Orqestria did not make has no commit it knows of: the revision is
   * then UNKNOWN_REVISION, which the page says as "an earlier version". A commit that is gone from the
   * repository keeps its sha, without a subject.
   */
  private async restoredRevision(targetId: string, repo: { repoPath: string; defaultBranch: string }, providerReleaseId: string | null): Promise<SourceRevision> {
    const release = providerReleaseId === null ? undefined : this.store.releases(targetId).find((candidate) => candidate.providerReleaseId === providerReleaseId);
    if (!release || release.revision === '') return { ...UNKNOWN_REVISION };
    try {
      return await resolveRevision(repo.repoPath, repo.defaultBranch, release.revision);
    } catch {
      return { ...UNKNOWN_REVISION, sha: release.revision };
    }
  }

  /** Approves the plan as `planHash` says it is, and as it still is now: plan, target and expiry. */
  approve(planId: string, hash: string, actor: string): DeploymentApproval {
    const plan = this.plan(planId);
    const target = this.target(plan.targetId);
    this.assertOpen(plan);
    this.managedDecision(plan, target);
    this.monitoring?.assertPlan(plan, target);
    const current = planHash(plan, target);
    if (hash !== current || plan.planHash !== current) throw refused('plan_changed');
    const at = this.now();
    if (isPast(plan.expiresAt, at)) throw refused('plan_expired');
    const approval: DeploymentApproval = {
      id: randomUUID(), planId, planHash: current, actor, scope: 'plan', ruleId: null, approvedAt: at.toISOString(), expiresAt: plan.expiresAt,
    };
    transaction(this.db, () => {
      this.store.insertApproval(approval);
      if (plan.state === 'awaiting_approval') this.store.setPlanState(planId, 'approved');
      this.approvedEvent(target, approval, actor);
    });
    return approval;
  }

  /**
   * The standing rule that starts this plan without a click (design §6.3, Ruling 95), by its id, or
   * null. Only a plan that could start now can be covered: open, with steps and no blocker, not
   * expired, and current (its hash as the target is now); and ruleCovers never covers a first Live
   * run, a step that is paid, changes DNS or destroys something, or a plan with a warning the person
   * has not seen (Rulings 104, 108). start() records such a start as an approval of scope `rule`.
   */
  coveringRuleOf(planId: string): string | null {
    const plan = this.store.plan(planId);
    const target = plan === null ? null : this.store.target(plan.targetId);
    if (plan === null || target === null) return null;
    if ((plan.state !== 'awaiting_approval' && plan.state !== 'approved') || plan.blockers.length > 0 || plan.steps.length === 0) return null;
    const at = this.now();
    if (isPast(plan.expiresAt, at) || plan.planHash !== planHash(plan, target)) return null;
    if (this.personOnly(plan)) return null;
    if (target.provider === 'ssh_docker') {
      try { return this.managedDecision(plan, target)?.decision === 'allow' ? `ssh-policy:${parseSshPolicy(sshConfiguration(target)['policy'])!.version}` : null; } catch { return null; }
    }
    if (target.provider === 'do_app') {
      try { return this.managedDecision(plan, target)?.decision === 'allow' ? `do-policy:${doSettings(target).policy.version}` : null; } catch { return null; }
    }
    if (target.provider === 'sftp') {
      try { return this.managedDecision(plan, target)?.decision === 'allow' ? `files-policy:${fileSettings(target).policy.version}` : null; } catch { return null; }
    }
    return this.coveringRule(plan, target, at)?.id ?? null;
  }

  // Runs

  /**
   * Starts a run of the plan. It needs a standing approval of the plan as it is now (design §6.2),
   * or a standing rule that covers it (§6.3), which is then recorded as an approval of scope `rule`.
   * The plan becomes `used`, the run and its steps are written, and the loop starts in the
   * background: `settled()` tells when it stops. A second active run of the target is refused with
   * `run_active`, by the partial unique index.
   */
  start(planId: string, hash: string, actor: string): DeploymentRun {
    if (!this.enabled()) throw new DomainError('conflict', m.srv_core_power_blocked());
    const plan = this.plan(planId);
    const target = this.target(plan.targetId);
    this.assertOpen(plan);
    this.adapterOf(target);
    const ssh = this.managedDecision(plan, target);
    this.monitoring?.assertPlan(plan, target);
    const at = this.now();
    const current = planHash(plan, target);
    if (hash !== current) throw refused('plan_changed');
    const check = checkApproval({ plan, target, approval: this.store.approvalsFor(planId).at(-1) ?? null, now: at, recomputedHash: current });
    let byRule: DeploymentApproval | null = null;
    if (!check.ok) {
      if (check.reason !== 'not_approved') throw refused(check.reason);
      // A rule stands in for a click, never for a plan that is no longer current.
      if (plan.planHash !== current) throw refused('plan_changed');
      if (isPast(plan.expiresAt, at)) throw refused('plan_expired');
      if (this.personOnly(plan)) throw refused('not_approved');
      const rule = ['ssh_docker', 'sftp', 'do_app'].includes(target.provider) ? null : this.coveringRule(plan, target, at);
      if (!rule && ssh?.decision !== 'allow') throw refused('not_approved');
      byRule = { id: randomUUID(), planId, planHash: current, actor, scope: 'rule', ruleId: rule?.id ?? null, approvedAt: at.toISOString(), expiresAt: plan.expiresAt };
    }
    // A take-down reaches every target of the resource, so none of them may be in the middle of a run (nor start one beside it).
    if (sharingResource(this.store, target).some((other) => {
      const active = other.id === target.id ? null : this.store.activeRunFor(other.id);
      return active !== null && (plan.kind === 'take_down' || this.store.plan(active.planId)?.kind === 'take_down');
    })) throw refused('run_active');
    // Everything that can refuse the start has; nothing is written yet.
    this.beforeRun?.(target);
    const run: DeploymentRun = {
      id: randomUUID(), planId, targetId: target.id, state: 'running', currentStep: null, providerOperationIds: {},
      previousReleaseId: this.store.liveRelease(target.id)?.id ?? null, releaseId: null, verification: null, leftBehind: [], notices: [],
      startedAt: at.toISOString(), finishedAt: null,
    };
    const steps: DeploymentStep[] = plan.steps.map((step, position) => ({
      key: step.key, kind: step.kind, effect: step.effect, retry: step.retry, abortable: step.abortable, input: step.input,
      runId: run.id, position, state: 'pending', attempt: 0, idempotencyKey: null, providerOperationId: null, operationAttempt: null,
      checkpoint: null, error: null, startedAt: null, finishedAt: null,
    }));
    try {
      transaction(this.db, () => {
        if (byRule) {
          this.store.insertApproval(byRule);
          this.approvedEvent(target, byRule, actor);
        }
        this.store.setPlanState(planId, 'used');
        this.store.insertRun(run, steps);
        this.runEvent(target, run.id, 'running', actor);
      });
    } catch (error) {
      // The partial unique index; any other unique key (a step key a plan repeats) is not a run that holds the target.
      const holding = isUniqueViolation(error) ? this.store.activeRunFor(target.id) : null;
      if (holding) {
        // A short change to a domain holds the target too (M2-2): the words say which it is (Ruling 13).
        if (this.store.plan(holding.planId)?.kind === 'dns') {
          throw new DomainError('conflict', m.srv_publish_domain_change_running(), { reason: 'run_active', kind: 'dns' });
        }
        throw refused('run_active');
      }
      throw error;
    }
    this.launch(run.id);
    return run;
  }

  /**
   * Asks a run to stop. A loop that drives it stops at the next step boundary (or retry wait) and
   * interrupts the running step only when that step is abortable. A run no loop drives is cancelled
   * at once. A run that has ended, or was asked already, is returned as it is.
   */
  cancel(runId: string, actor: string): DeploymentRun {
    const run = this.run(runId);
    if (!ACTIVE.has(run.state) || run.state === 'cancel_requested') return run;
    const loop = this.loops.get(runId);
    if (!loop) return this.finish(runId, 'cancelled', actor);
    const target = this.target(run.targetId);
    const asked = transaction(this.db, () => {
      const updated = this.store.updateRun(runId, { state: 'cancel_requested' });
      this.runEvent(target, runId, 'cancel_requested', actor);
      return updated;
    });
    loop.cancel.abort();
    return asked;
  }

  /** The run once its loop has stopped (at once when none drives it). Rejects when the loop crashed. */
  settled(runId: string): Promise<DeploymentRun> {
    const loop = this.loops.get(runId);
    if (loop) return loop.done;
    try {
      return Promise.resolve(this.run(runId));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  // Recovery and decisions

  /**
   * Picks up the runs a stopped process left unfinished (design §5.4), once at startup: each run in
   * `running`, `verifying`, `cancel_requested` or `rolling_back` that no loop drives, by its first
   * step that has not succeeded (recovery.ts, recoveryOf). Nothing the provider may have done is
   * done again: a `never` step is not called, and a `reconcile` step is asked about first. Returns
   * how many runs go on in a loop again (`settled()` tells when each stops) and how many now wait
   * for a decision; a run that waits for the person, or only had to be ended, is in neither.
   */
  async recover(): Promise<{ resumed: number; needsDecision: number }> {
    const counts = { resumed: 0, needsDecision: 0 };
    if (this.stopped || !this.enabled()) return counts;
    for (const { id, targetId } of this.store.runsIn(RECOVERABLE)) {
      try {
        const verdict = await this.locks.run(`publish:${targetId}`, () => this.recoverRun(id));
        if (verdict === 'resumed') counts.resumed += 1;
        if (verdict === 'needs_decision') counts.needsDecision += 1;
      } catch (error) {
        console.error(`publish: run ${id} could not be recovered`, error); // i18n-ignore: a log line for the developer
      }
    }
    return counts;
  }

  /**
   * The person's decision about a step (design §5.4). For a step whose outcome is unknown, in a run
   * that waits for a decision: `check_again` asks the provider again and goes on from its answer;
   * `treat_done` takes the step as done, only when the provider confirms it (else `conflict`,
   * `not_verifiable`); `treat_failed` fails the step and ends the run, its later steps pending. For
   * a step that waits for the person: `continue` calls it again, in the same attempt. Any other is
   * `conflict`, `decision_not_open`. A run cancelled while the provider is asked is returned as it
   * is. The decision's changes and their events, with the actor, are written in one transaction;
   * what follows (a collect, polling, the next steps) runs in the run's loop, and `settled()` tells
   * when it stops.
   */
  async decide(runId: string, stepKey: string, action: StepDecision, actor: string): Promise<DeploymentRun> {
    const target = this.target(this.run(runId).targetId);
    return this.locks.run(`publish:${target.id}`, async () => {
      const run = this.run(runId);
      const step = this.store.steps(runId).find((candidate) => candidate.key === stepKey);
      if (!step) throw new DomainError('not_found', m.srv_publish_step_not_found(), { runId, key: stepKey });
      if (this.loops.has(runId) || !decisionFits(action, run.state, step.state)) throw refused('decision_not_open');
      const scope = this.scopeOf(run, target);
      if (action === 'continue') {
        this.assertManagedStep(scope, step);
        transaction(this.db, () => {
          this.stepEvent(scope, this.store.updateStep(runId, stepKey, { state: 'running', error: null, finishedAt: null }), undefined, actor);
        });
        this.launch(runId, { key: stepKey, how: 'continue' });
        return this.run(runId);
      }
      if (action === 'treat_failed') return this.failedByDecision(scope, stepKey, actor);
      const answer = await this.ask(target, this.adapterOf(target), this.logs.open(runId, target.projectId), step);
      // Cancelled while the provider was asked (cancel takes no lock; with no loop it ended the run): it stays so.
      const now = this.run(runId);
      if (now.state !== 'needs_decision') return now;
      if (action === 'treat_done' && answer !== 'succeeded') throw refused('not_verifiable');
      if (answer === 'failed') return this.failedByDecision(scope, stepKey, actor);
      if (answer === 'unknown') {
        // Nobody can tell yet: the decision stays open, and the event says who asked.
        transaction(this.db, () => this.stepEvent(scope, step, undefined, actor));
        return this.run(runId);
      }
      // The run goes on. A step still running at the provider, or one whose result the adapter can collect, is followed.
      const follow = answer === 'running' || (ownsOperation(step) && step.retry !== 'never');
      const at = this.stamp();
      transaction(this.db, () => {
        const patch: StepPatch = follow ? { state: 'waiting_provider', error: null } : { state: 'succeeded', error: null, finishedAt: at };
        this.stepEvent(scope, this.store.updateStep(runId, stepKey, patch), undefined, actor);
        if (!follow) this.takenDown(scope.plan, step);
        this.transition(now, target, 'running', actor);
      });
      this.launch(runId, follow ? { key: stepKey, how: 'follow', answer, failedMeansAgain: false } : undefined);
      return this.run(runId);
    });
  }

  /** One run of recover(), under its target's lock. */
  private async recoverRun(runId: string): Promise<'resumed' | 'needs_decision' | 'left'> {
    if (!RECOVERABLE.includes(this.run(runId).state) || this.loops.has(runId)) return 'left';
    // A CLI the stopped process left running could still act at the provider: it goes first.
    const orphansGone = await this.stopOrphans(runId);
    const run = this.run(runId);
    if (!RECOVERABLE.includes(run.state)) return 'left';
    const target = this.target(run.targetId);
    const step = this.store.steps(runId).find((candidate) => !DONE.has(candidate.state));
    const recovery = recoveryOf(step);
    if (!step || recovery === 'conclude') return verdictOf(this.conclude(runId, target, step?.state ?? null));
    const scope = this.scopeOf(run, target);
    // One that would not stop may still be acting: nobody can tell how its step ends.
    if (!orphansGone) return this.unknownOutcome(scope, step.key);
    if (recovery === 'drive') return this.relaunch(runId);
    if (recovery === 'poll') return this.relaunch(runId, { key: step.key, how: 'follow', failedMeansAgain: false });
    if (recovery === 'unknown') return this.unknownOutcome(scope, step.key);
    const answer = await this.ask(target, this.adapterOf(target), this.logs.open(runId, target.projectId), step);
    // Cancelled while the provider was asked: with no loop, that ended the run.
    if (!RECOVERABLE.includes(this.run(runId).state)) return 'left';
    if (answer === 'unknown') return this.unknownOutcome(scope, step.key);
    // Running, succeeded or failed at the provider: polled, collected, or a new attempt (a confirmed failure).
    return this.relaunch(runId, { key: step.key, how: 'follow', answer, failedMeansAgain: true });
  }

  /**
   * Stops, and waits for, the CLI process groups the run's steps recorded that are still alive, as
   * the orchestrator's recover() does for agent CLIs: a pid counts only when the OS says that process
   * started within ORPHAN_START_SLACK_MS of when the step recorded it (a pid used again is another
   * program's). False when one would not stop.
   */
  private async stopOrphans(runId: string): Promise<boolean> {
    let gone = true;
    for (const { pgid, startedAt } of this.store.processes(runId)) {
      if (!groupAlive(pgid)) continue;
      const started = processStartTime(pgid);
      if (!started || !(Math.abs(started.getTime() - Date.parse(startedAt)) <= ORPHAN_START_SLACK_MS)) continue;
      if (!(await stopGroup(pgid))) gone = false;
    }
    return gone;
  }

  private relaunch(runId: string, first?: First): 'resumed' {
    this.launch(runId, first);
    return 'resumed';
  }

  /** The step's outcome cannot be told: the run waits for a decision (or ends, when a stop was asked for). */
  private unknownOutcome(scope: Scope, key: string): 'needs_decision' | 'left' {
    this.record(scope, key, { state: 'outcome_unknown' });
    return verdictOf(this.conclude(scope.runId, scope.target, 'outcome_unknown'));
  }

  /** The step failed, as the person or the provider says: it fails, and the run ends as the loop would end it. */
  private failedByDecision(scope: Scope, key: string, actor: string): DeploymentRun {
    const at = this.stamp();
    return transaction(this.db, () => {
      const step = this.store.updateStep(scope.runId, key, { state: 'failed', error: { reason: 'unknown', transient: false }, finishedAt: at });
      this.stepEvent(scope, step, undefined, actor);
      return this.conclude(scope.runId, scope.target, 'failed', actor);
    });
  }

  // The loop

  /** Starts a loop that drives the run, unless one does. `first` is what it does first with the step it resumes. */
  private launch(runId: string, first?: First): void {
    if (this.loops.has(runId) || this.stopped) return;
    // In the map before the loop starts, so the loop's own cleanup always finds it; `done` is set right below.
    const loop = { cancel: new AbortController() } as Loop;
    // A recovered run that was asked to stop: the loop stops where a cancel would have stopped it.
    if (this.run(runId).state === 'cancel_requested') loop.cancel.abort();
    this.loops.set(runId, loop);
    loop.done = this.drive(runId, loop, first);
    loop.done.catch((error: unknown) => {
      // A crash the test hook made, or a write after the shutdown closed the database: recovery takes it from here.
      if (this.crashed.delete(runId) || this.stopped) return;
      console.error(`publish: run ${runId} stopped unexpectedly`, error); // i18n-ignore: a log line for the developer
    });
  }

  /** Runs every step that has not succeeded, in order, then settles the run. */
  private async drive(runId: string, loop: Loop, first?: First): Promise<DeploymentRun> {
    try {
      const run = this.run(runId);
      const target = this.target(run.targetId);
      const drive: Drive = {
        runId, target, plan: this.plan(run.planId), adapter: this.adapterOf(target), log: this.logs.open(runId, target.projectId),
        workDir: join(this.workRoot, runId), loop, repoPath: this.projectRepo(target.projectId).repoPath,
      };
      mkdirSync(drive.workDir, { recursive: true, mode: 0o700 });
      chmodSync(drive.workDir, 0o700);
      let stopped: StepState | null = null;
      for (const { key } of this.store.steps(runId)) {
        // Shutting down: the run stays as it is, for recovery at the next start.
        if (this.stopped) return this.run(runId);
        const resumed = first?.key === key ? first : undefined;
        const state = await this.locks.run(`publish:${target.id}`, async () => {
          const step = this.step(runId, key);
          if (DONE.has(step.state)) return step.state;
          // A resumed step was under way already: like a running step, it goes on when a stop comes.
          if (!resumed && !this.goesOn(drive, key)) return null;
          // Past a stop that came too late (Ruling 98): the step runs as it would have without it, uninterrupted.
          if (!resumed && loop.cancel.signal.aborted && this.run(runId).state === 'cancel_requested') loop.cancel = new AbortController();
          return this.runStep(drive, key, resumed);
        });
        if (state === null) break;
        if (!DONE.has(state)) {
          stopped = state;
          break;
        }
      }
      if (this.stopped) return this.run(runId);
      return this.conclude(runId, target, stopped);
    } finally {
      if (this.loops.get(runId) === loop) this.loops.delete(runId);
    }
  }

  /**
   * Whether the loop takes the step `key` now. A run that is driven does. One asked to stop does only
   * where the stop came too late (Rulings 98, 101): right after a step the plan marks `continueOnCancel`
   * (what it did goes live by itself), and once a step that changes production has finished.
   */
  private goesOn(drive: Drive, key: string): boolean {
    const run = this.run(drive.runId);
    if (DRIVEN.has(run.state)) return true;
    if (run.state !== 'cancel_requested') return false;
    const steps = this.store.steps(drive.runId);
    const at = steps.findIndex((step) => step.key === key);
    const before = at > 0 ? steps[at - 1] : undefined;
    return (before !== undefined && unitWithNext(drive.plan, before)) || changedProduction(drive.plan, steps.slice(0, Math.max(0, at)));
  }

  /** The state a stopped loop (or a decision, or recovery) leaves the run in. */
  private conclude(runId: string, target: DeploymentTarget, stopped: StepState | null, actor = ACTOR): DeploymentRun {
    const steps = this.store.steps(runId);
    const run = this.run(runId);
    if (steps.every((step) => DONE.has(step.state))) return this.finish(runId, checkedThroughProvider(steps) ? 'partially_succeeded' : 'succeeded', actor);
    // Once a step that changes production has finished, or may have, a stop came too late and the run is not "cancelled"
    // (Rulings 98, 101): an outcome nobody can tell waits for a decision, the rest ends as it would have without the stop.
    if (run.state === 'cancel_requested' && !changedProduction(this.plan(run.planId), steps)) return this.finish(runId, 'cancelled', actor);
    if (stopped === 'outcome_unknown') return this.transition(run, target, 'needs_decision', actor);
    const compensated = steps.find((step) => step.state === 'failed' && isJsonObject(step.checkpoint) && step.checkpoint['compensated'] === true);
    if (compensated) return this.finish(runId, isJsonObject(compensated.checkpoint) && compensated.checkpoint['compensatedReleaseId'] !== null ? 'rolled_back' : 'failed', actor);
    const released = run.releaseId !== null || steps.some((step) => step.kind === 'release' && step.state === 'succeeded');
    // Waiting for the person before anything went live: the run keeps the target and waits.
    if (stopped === 'waiting_user' && !released) return run;
    return this.finish(runId, released ? 'partially_succeeded' : 'failed', actor);
  }

  /**
   * One step, with a new attempt while its retry class allows one; a resumed step does `first`
   * before any new attempt. A step gets one attempt more than there are retry delays, counted over
   * all its attempts, the ones before a restart included; the wait before attempt n + 1 is delay n.
   */
  private async runStep(drive: Drive, key: string, first?: First): Promise<StepState> {
    const step = this.step(drive.runId, key);
    const delays = this.delaysMs ?? DEFAULT_DELAYS_MS;
    const base = step.attempt;
    if (!first && base > delays.length) return step.state; // every attempt the budget allows was made
    const next = (n: number): Promise<Attempt> => {
      if (!first) return this.attempt(drive, key, base + n);
      return n === 1 ? this.resume(drive, key, first) : this.attempt(drive, key, base + n - 1);
    };
    // A new attempt right away (after a restart), else after the delay that follows the resumed attempt.
    const left = first ? delays.slice(Math.max(0, base - 1)) : delays.slice(base);
    const last = await withRetry(next, (result) => result.again, { delaysMs: left, signal: AbortSignal.any([drive.loop.cancel.signal, this.halt.signal]) });
    return last.state;
  }

  private resume(drive: Drive, key: string, first: First): Promise<Attempt> {
    if (first.how === 'continue') return this.perform(drive, key);
    return this.follow(drive, key, { wait: 0, every: this.pollMs, failedMeansAgain: first.failedMeansAgain, answer: first.answer });
  }

  /** A new attempt: the step is `running`, with the attempt and its idempotency key, before the adapter is called. */
  private async attempt(drive: Drive, key: string, attempt: number): Promise<Attempt> {
    const { runId } = drive;
    const before = this.step(runId, key);
    const at = this.stamp();
    transaction(this.db, () => {
      const step = this.store.updateStep(runId, key, {
        state: 'running', attempt, idempotencyKey: `${runId}:${key}:${attempt}`, error: null,
        startedAt: before.startedAt ?? at, finishedAt: null,
      });
      this.store.updateRun(runId, { currentStep: key });
      this.stepEvent(drive, step);
    });
    return this.perform(drive, key);
  }

  /** Calls the adapter for the step's current attempt, and goes on from its outcome by the step's retry class. */
  private async perform(drive: Drive, key: string): Promise<Attempt> {
    const { runId } = drive;
    const current = this.step(runId, key);
    this.crashAt(runId, 'before_apply', key);
    // An operation id an earlier attempt recorded is not this one's: then the adapter must start, not collect.
    const outcome = await this.apply(drive, asAttempt(current));
    const transient = outcome.state === 'failed' && outcome.transient === true;
    // A `never` step that failed transiently may still have happened at the provider: nobody can tell.
    const step = this.record(drive, key, transient && current.retry === 'never' ? { state: 'outcome_unknown' } : outcome);
    this.crashAt(runId, 'after_apply', key);
    if (outcome.state === 'waiting_provider') {
      const wait = waitOf(outcome.pollAfterMs);
      return this.follow(drive, key, { wait, every: wait, failedMeansAgain: false });
    }
    if (!transient || step.retry === 'never') return { state: step.state, again: false };
    if (step.retry === 'safe') return { state: step.state, again: true };
    // reconcile: the provider may have the action already. Ask it about the attempt (its own operation id, else its key) first.
    return this.follow(drive, key, { wait: 0, every: this.pollMs, failedMeansAgain: true });
  }

  /** Calls the adapter. Whatever it throws or returns that is not an outcome becomes a failure. */
  private async apply(drive: Drive, step: DeploymentStep): Promise<StepOutcome> {
    const live = { open: true };
    try {
      const fresh = this.assertManagedStep(drive, step);
      if (fresh) drive.target = fresh;
      const outcome: unknown = await drive.adapter.applyStep(this.context(drive, step, live));
      return isOutcome(outcome) ? outcome : failure(drive, 'unknown');
    } catch (error) {
      drive.log.line(messageOf(error));
      return failure(drive, reasonOf(error));
    } finally {
      // An adapter that reports after it returned would overwrite a later attempt's operation id.
      live.open = false;
    }
  }

  private context(drive: Drive, step: DeploymentStep, live: { open: boolean }): StepContext {
    return {
      authorize: () => {
        if (!live.open) throw sshChanged();
        const fresh = this.assertManagedStep(drive, this.step(drive.runId, step.key));
        if (fresh) drive.target = fresh;
      },
      runId: drive.runId, step: structuredClone(step), target: structuredClone(drive.target), plan: structuredClone(drive.plan),
      workDir: drive.workDir,
      log: (line) => drive.log.line(line),
      secret: (name) => this.secret(drive, name),
      checkpoint: (data) => {
        // An adapter's bug, never a person's text.
        if (!isJsonObject(data)) throw new TypeError('A step checkpoint must be a plain JSON object.'); // i18n-ignore
        if (live.open) this.store.updateStep(drive.runId, step.key, { checkpoint: data });
      },
      recordOperation: (id) => {
        if (!live.open) return;
        transaction(this.db, () => {
          this.store.updateStep(drive.runId, step.key, { providerOperationId: id, operationAttempt: step.attempt });
          const run = this.run(drive.runId);
          this.store.updateRun(drive.runId, { providerOperationIds: { ...run.providerOperationIds, [step.key]: id } });
        });
      },
      recordProcess: (pgid) => {
        // The wall clock, not `now`: recovery compares it with the start time the OS reports for the pid.
        if (live.open) this.store.recordProcess(drive.runId, step.key, pgid, new Date().toISOString());
      },
      signal: step.abortable ? AbortSignal.any([drive.loop.cancel.signal, this.halt.signal]) : new AbortController().signal,
      source: () => this.source(drive),
      earlier: (key) => {
        const row = this.store.steps(drive.runId).find((candidate) => candidate.key === key);
        return row && row.position < step.position ? structuredClone(row) : null;
      },
    };
  }

  /** The planned commit in `<workDir>/src`, exported by the first call of the run; a failed export is tried again by the next. */
  private source(drive: Drive): Promise<string> {
    if (!drive.source) {
      const dir = join(drive.workDir, 'src');
      const pending = exportRevision(drive.repoPath, drive.plan.sourceRevision.sha, dir).then(() => dir);
      drive.source = pending;
      pending.catch(() => {
        if (drive.source === pending) drive.source = undefined;
      });
    }
    return drive.source;
  }

  /** A value of the target, masked on the run log before anyone can print it. */
  private secret(drive: Drive, name: string): string {
    const ref = Object.hasOwn(drive.target.secretRefs, name) ? drive.target.secretRefs[name] : undefined;
    const value = this.secrets.get(ref);
    if (value === null) throw new DomainError('validation_error', m.srv_publish_missing_secret({ name }), { reason: 'missing_secret', name });
    drive.log.mask(value);
    return value;
  }

  /**
   * Asks the provider how the step's current attempt is going until it can tell, `wait` before the
   * first ask (none when its `answer` is given) and `every` between the others. Running: ask again.
   * Succeeded: collect the result (see the header). Failed: with `failedMeansAgain` (a reconcile
   * step) a new attempt may follow; else the step failed. Unknown: `outcome_unknown`.
   */
  private async follow(drive: Drive, key: string, how: Follow): Promise<Attempt> {
    // A stop the person asked for ends the wait only for an abortable step; a shutdown ends it always.
    const signal = this.step(drive.runId, key).abortable ? AbortSignal.any([drive.loop.cancel.signal, this.halt.signal]) : this.halt.signal;
    const { failedMeansAgain } = how;
    let { wait, every, answer: given } = how;
    for (;;) {
      let answer = given;
      given = undefined;
      if (answer === undefined) {
        // Cancelled while waiting: the provider goes on, and the step stays as it is.
        if (!(await pause(wait, signal))) return { state: this.step(drive.runId, key).state, again: false };
        answer = await this.ask(drive.target, drive.adapter, drive.log, this.step(drive.runId, key));
      }
      wait = every;
      if (answer === 'running') {
        if (this.step(drive.runId, key).state !== 'waiting_provider') this.record(drive, key, { state: 'waiting_provider', pollAfterMs: every });
        continue;
      }
      if (answer === 'failed') {
        const step = this.step(drive.runId, key);
        if (!failedMeansAgain) return { state: this.record(drive, key, failure(drive, 'unknown')).state, again: false };
        // A new attempt follows: the failure is recorded as transient, so a restart retries it too.
        if (step.state !== 'failed') this.record(drive, key, failure(drive, 'unknown', true));
        return { state: 'failed', again: true };
      }
      if (answer !== 'succeeded') return { state: this.record(drive, key, { state: 'outcome_unknown' }).state, again: false };
      const step = this.step(drive.runId, key);
      if (!ownsOperation(step) || step.retry === 'never') {
        return { state: this.record(drive, key, { state: 'succeeded' }).state, again: false };
      }
      // Collect the result: the same attempt, with its operation id, so the adapter starts nothing new.
      const collected = await this.apply(drive, step);
      if (collected.state === 'waiting_provider') {
        every = waitOf(collected.pollAfterMs);
        wait = every;
        if (this.step(drive.runId, key).state !== 'waiting_provider') this.record(drive, key, collected);
        continue;
      }
      // A collect that fails gets no new attempt: that would start the provider action again. One that
      // fails transiently could not read back what the provider says it did: nobody can tell (Ruling 96).
      if (collected.state === 'failed' && collected.transient) return { state: this.record(drive, key, { state: 'outcome_unknown' }).state, again: false };
      return { state: this.record(drive, key, collected).state, again: false };
    }
  }

  /** What the provider says about the step's current attempt (recovery.ts, asAttempt); one it cannot give, or a throw, is `unknown`. */
  private async ask(target: DeploymentTarget, adapter: DeployAdapter, log: RunLog, step: DeploymentStep): Promise<OperationAnswer> {
    try {
      const fresh = this.target(target.id);
      const plan = this.plan(this.run(step.runId).planId);
      this.assertManagedStep({ runId: step.runId, target: fresh, plan }, step, true);
      const answer: unknown = await adapter.inspectOperation(structuredClone(fresh), asAttempt(step));
      return OPERATION_ANSWERS.has(String(answer)) ? (answer as OperationAnswer) : 'unknown';
    } catch (error) {
      log.line(messageOf(error));
      return 'unknown';
    }
  }

  /**
   * Writes where an attempt ended, with its event, and the release it put live. A failure keeps
   * whether it was transient; waiting for the provider, done or of unknown outcome, the step has no
   * error.
   */
  private record(scope: Scope, key: string, outcome: Recorded): DeploymentStep {
    const at = this.stamp();
    return transaction(this.db, () => {
      let patch: StepPatch;
      if (outcome.state === 'failed') {
        patch = { state: 'failed', error: { ...(outcome.error ?? { reason: 'unknown' }), transient: outcome.transient === true }, finishedAt: at };
      } else if (outcome.state === 'succeeded') patch = { state: 'succeeded', error: null, finishedAt: at };
      else if (outcome.state === 'waiting_provider' || outcome.state === 'outcome_unknown') patch = { state: outcome.state, error: null };
      else patch = { state: outcome.state };
      const step = this.store.updateStep(scope.runId, key, patch);
      this.stepEvent(scope, step, outcome.state === 'waiting_user' ? outcome.reason : undefined);
      if (outcome.state === 'succeeded' && outcome.release) this.release(scope, outcome.release, at);
      if (outcome.state === 'failed' && outcome.compensatedRelease) {
        const input = isJsonObject(step.input) ? step.input : {};
        const payload = isJsonObject(input['payload']) ? input['payload'] : {};
        const restored = outcome.compensatedRelease;
        if (scope.target.provider !== 'ssh_docker' || !['publish', 'rollback'].includes(scope.plan.kind) || payload['compensateTo'] !== restored.providerReleaseId) throw sshChanged();
        const current = this.store.liveRelease(scope.target.id);
        if (current) this.store.setReleaseState(current.id, 'failed');
        const previous = restored.providerReleaseId === null ? undefined : this.store.releases(scope.target.id).find((release) => release.providerReleaseId === restored.providerReleaseId);
        if (previous) this.store.setReleaseState(previous.id, 'live');
        this.store.updateRun(scope.runId, { releaseId: previous?.id ?? null });
        this.store.updateStep(scope.runId, key, { checkpoint: { ...(isJsonObject(step.checkpoint) ? step.checkpoint : {}), compensated: true, compensatedReleaseId: restored.providerReleaseId } });
        this.events.append({ projectId: scope.target.projectId, type: 'publish.target_changed', payload: { targetId: scope.target.id, change: 'compensated', providerReleaseId: restored.providerReleaseId }, actor: ACTOR });
      }
      if (outcome.state === 'succeeded' && typeof outcome.remoteResourceId === 'string' && outcome.remoteResourceId !== '') {
        this.resource(scope, outcome.remoteResourceId);
        this.store.updateStep(scope.runId, key, { checkpoint: { ...(isJsonObject(step.checkpoint) ? step.checkpoint : {}), remoteResourceId: outcome.remoteResourceId } });
      }
      if (outcome.state === 'succeeded') this.takenDown(scope.plan, step);
      // The checks of the app (Ruling 85): the run keeps what its verify step found, passed or failed.
      if (step.kind === 'verify_app' && (outcome.state === 'succeeded' || outcome.state === 'failed')) {
        const verification = verificationOf(outcome, step);
        if (verification !== null) this.store.updateRun(scope.runId, { verification });
      }
      return step;
    });
  }

  /**
   * The release goes live, and the one that was live before becomes `previous`. A rollback that puts
   * back a release of the target the provider knows by the same id makes that row live again (Ruling
   * 93): no new row, and its commit stays the one it was published from. A later step of the run that
   * reports the run's own release again gives it its address (the stable Test alias, Ruling 99 M3).
   */
  private release(scope: Scope, release: { providerReleaseId: string | null; url: string | null }, at: string): void {
    const providerId = release.providerReleaseId ?? null;
    // The run's own release again (a later step gives it its stable address, the Test alias): its address changes, nothing else.
    const own = this.run(scope.runId).releaseId;
    const made = own === null ? null : this.store.release(own);
    if (made !== null && providerId !== null && made.providerReleaseId === providerId) {
      if (release.url && release.url !== made.url) {
        const moved = this.store.setReleaseUrl(made.id, release.url);
        this.events.append({
          projectId: scope.target.projectId, type: 'publish.release_live',
          payload: { targetId: scope.target.id, releaseId: moved.id, revision: moved.revision, url: moved.url }, actor: ACTOR,
        });
      }
      return;
    }
    const previous = this.store.liveRelease(scope.target.id);
    const earlier = scope.plan.kind === 'rollback' && providerId !== null
      ? this.store.releases(scope.target.id).find((candidate) => candidate.providerReleaseId === providerId)
      : undefined;
    if (previous && previous.id !== earlier?.id) this.store.setReleaseState(previous.id, 'previous');
    let live: DeploymentRelease;
    if (earlier) {
      live = earlier.state === 'live' ? earlier : this.store.setReleaseState(earlier.id, 'live');
    } else {
      live = {
        id: randomUUID(), targetId: scope.target.id, runId: scope.runId, revision: scope.plan.sourceRevision.sha,
        providerReleaseId: providerId, url: release.url ?? null, state: 'live', createdAt: at,
      };
      this.store.insertRelease(live);
    }
    this.store.updateRun(scope.runId, { releaseId: live.id });
    this.events.append({
      projectId: scope.target.projectId, type: 'publish.release_live',
      payload: { targetId: scope.target.id, releaseId: live.id, revision: live.revision, url: live.url }, actor: ACTOR,
    });
  }

  /**
   * The provider's id of the target's resource, once a step confirmed it (Ruling 99, M5): kept on a
   * target that has none, so a plan can tell when the resource was replaced since. A target that has
   * one keeps it (a plan whose resource is another is blocked before it runs).
   */
  private resource(scope: Scope, id: string): void {
    const target = this.store.target(scope.target.id);
    if (target === null || target.remoteResourceId !== null) return;
    this.store.updateTarget(target.id, { remoteResourceId: id });
    this.events.append({ projectId: target.projectId, type: 'publish.target_changed', payload: { targetId: target.id, change: 'resource' }, actor: ACTOR });
  }

  /**
   * Ends a run with its event, and lets go of its log and the values masked on it. A run with a version up
   * that was asked to stop while a step that changes production was still to finish says so (`stopNotice`).
   */
  private finish(runId: string, state: RunState, actor = ACTOR): DeploymentRun {
    const ended = transaction(this.db, () => {
      const run = this.run(runId);
      if (!ACTIVE.has(run.state)) return run;
      const leftBehind = state === 'cancelled' ? this.leftBehind(run) : run.leftBehind;
      const told = state === 'succeeded' || state === 'partially_succeeded' ? this.stopNotice(run) : null;
      const notices = [...run.notices, ...(told ? [told] : []), ...this.addressNotice(run)];
      const updated = this.store.updateRun(runId, { state, finishedAt: this.stamp(), leftBehind, notices });
      this.runEvent(this.target(run.targetId), runId, state, actor);
      this.settledHook(updated);
      return updated;
    });
    this.logs.close(runId);
    // The export of the commit is for the run's steps and its recovery only: once it settled, it goes (Ruling 99, M4).
    if (!ACTIVE.has(ended.state)) rmSync(join(this.workRoot, runId, 'src'), { recursive: true, force: true });
    return ended;
  }

  /** A take-down whose old address still answered when its step looked: said, since the site is gone all the same. */
  private addressNotice(run: DeploymentRun): PlanNotice[] {
    const answers = this.plan(run.planId).kind === 'take_down'
      && this.store.steps(run.id).some((step) => step.state === 'succeeded' && isJsonObject(step.checkpoint) && step.checkpoint['addressAnswers'] === true);
    return answers ? [{ code: 'take_down_address_answers' }] : [];
  }

  /** onSettled, in a savepoint: a hook that throws is logged and undone, and never keeps the run from ending. */
  private settledHook(run: DeploymentRun): void {
    const hook = this.onSettled;
    if (!hook) return;
    try {
      savepoint(this.db, () => hook(run, this.plan(run.planId)));
    } catch (error) {
      console.error(`publish: what follows from run ${run.id} could not be written`, error); // i18n-ignore: a log line for the developer
    }
  }

  private transition(run: DeploymentRun, target: DeploymentTarget, state: RunState, actor = ACTOR): DeploymentRun {
    return transaction(this.db, () => {
      const updated = this.store.updateRun(run.id, { state });
      this.runEvent(target, run.id, state, actor);
      return updated;
    });
  }

  /**
   * What a stop the run was asked for says once the run ends with a version up (Rulings 98, 102): that it
   * came too late, only where a step that changes production finished after it was asked (a step that
   * only reads, such as the check, does not make it late for anything), in words of what happened: the
   * new version went live (`stop_too_late`), the Test address shows it (`stop_too_late_test`) or the
   * earlier version was put back anyway (`stop_too_late_rollback`). The stop outlives the state
   * `cancel_requested`, which a wait for a decision replaces (Ruling 101), in the event log: `cancel()`
   * writes its event with the state, and the events' ids say what finished after it.
   */
  private stopNotice(run: DeploymentRun): PlanNotice | null {
    const target = this.target(run.targetId);
    const stop = this.events.matching(target.projectId, 'publish.run_state_changed', 'runId', run.id).find((event) => event.payload['state'] === 'cancel_requested');
    if (!stop) return null;
    const after = new Set(this.events.matching(target.projectId, 'publish.step_state_changed', 'runId', run.id)
      .filter((event) => event.id > stop.id && event.payload['state'] === 'succeeded')
      .map((event) => event.payload['key']));
    const plan = this.plan(run.planId);
    if (!this.store.steps(run.id).some((step) => after.has(step.key) && changesProduction(plan, step))) return null;
    if (plan.kind === 'rollback') return { code: 'stop_too_late_rollback' };
    if (plan.kind === 'take_down') return { code: 'stop_too_late_take_down' };
    if (target.environment === 'test') return { code: 'stop_too_late_test' };
    return { code: 'stop_too_late' };
  }

  /**
   * What the plan would create or change, once a step that changes something at the provider has
   * started. The plan does not say which step makes which resource, so a started run lists them all.
   */
  private leftBehind(run: DeploymentRun): DeploymentRun['leftBehind'] {
    const touched = this.store.steps(run.id).some((step) => step.effect !== 'none' && step.attempt > 0);
    return touched ? this.plan(run.planId).resourceDiff.filter((change) => change.action !== 'remove') : [];
  }

  private crashAt(runId: string, point: 'before_apply' | 'after_apply', key: string): void {
    if (!this.crash) return;
    try {
      this.crash(point, key);
    } catch (error) {
      this.crashed.add(runId);
      throw error;
    }
  }

  /** Every managed-host entry point reads current persisted authority; plan text cannot confer permissions. */
  private managedDecision(plan: Pick<DeploymentPlan, 'targetId' | 'steps'>, target: DeploymentTarget): SshPolicyDecision | FilePolicyDecision | ReturnType<typeof doPolicyDecision> | null {
    if (target.provider === 'do_app') {
      const settings = doSettings(target);
      if (!settings.ready || !settings.auth || !settings.account || !settings.policyConfirmed || !parseDoPolicy(settings.policy) || plan.targetId !== target.id) throw refused('plan_changed');
      const identity = doIdentity(target), operations: string[] = [];
      for (const step of plan.steps) {
        const expected = DO_STEP_OPERATIONS[step.key];
        if (!expected || !isJsonObject(step.input) || step.input['doIdentity'] !== identity || canonicalJson(step.input['operations']) !== canonicalJson(expected)) throw refused('plan_changed');
        operations.push(...expected);
      }
      const decision = doPolicyDecision(target, operations);
      if (decision.decision === 'deny') throw new DomainError('forbidden', m.srv_do_setup_policy_denied({ operation: [...decision.denied, ...decision.unknown].join(', ') }), { reason: 'permission_denied' });
      return decision;
    }
    if (target.provider === 'sftp') {
      const settings = fileSettings(target);
      if (!settings.ready || !settings.folderVerified || !settings.policyConfirmed || !parseFilePolicy(settings.policy) || plan.targetId !== target.id) throw refused('plan_changed');
      let identity: string;
      try { identity = fileIdentity(target); } catch { throw refused('plan_changed'); }
      const operations: string[] = [];
      for (const step of plan.steps) {
        const expected = FILE_STEP_OPERATIONS[step.key];
        if (!expected || !isJsonObject(step.input) || step.input['fileIdentity'] !== identity || canonicalJson(step.input['operations']) !== canonicalJson(expected)) throw refused('plan_changed');
        operations.push(...expected);
      }
      const decision = filePolicyDecision(target, operations);
      if (decision.decision === 'deny') throw new DomainError('forbidden', m.srv_files_policy_denied({ operation: [...decision.denied, ...decision.unknown].join(', ') }), { reason: 'permission_denied' });
      return decision;
    }
    if (target.provider !== 'ssh_docker') return null;
    const policy = parseSshPolicy(sshConfiguration(target)['policy']);
    if (sshConfiguration(target)['policyConfirmed'] !== true || !policy || plan.targetId !== target.id) throw sshChanged();
    let identity;
    try { identity = sshIdentityOf(target, connectionOf(target), policy); } catch { throw sshChanged(); }
    const operations: string[] = [];
    for (const [index, step] of plan.steps.entries()) {
      if (!isJsonObject(step.input) || !checkSshIdentity(step.input['sshIdentity'], identity)) throw sshChanged();
      const requested = step.input['operations'];
      if (!Array.isArray(requested) || !requested.length || !requested.every((operation) => typeof operation === 'string')) throw sshChanged();
      const decision = evaluateSshPolicy(policy, requested as string[]);
      if (decision.decision === 'deny') throw new DomainError('forbidden', m.srv_ssh_policy_denied({ operation: [...decision.denied, ...decision.unknown].join(', ') }), { reason: 'permission_denied' });
      if (decision.requiresBackup && !initialDatabase(step) && !plan.steps.slice(0, index).some((earlier) => earlier.kind === 'backup' && isJsonObject(earlier.input) && Array.isArray(earlier.input['operations']) && earlier.input['operations'].includes('db.backup'))) {
        throw new DomainError('requires_approval', m.srv_ssh_backup_required(), { reason: 'permission_denied' });
      }
      operations.push(...requested as string[]);
    }
    return evaluateSshPolicy(policy, operations);
  }

  /** Executing and collecting cannot reuse stale policy/identity, source, step input or approval. */
  private assertManagedStep(scope: Scope, step: DeploymentStep, reconcile = false): DeploymentTarget | null {
    const target = this.target(scope.target.id);
    const digitalOcean = target.provider === 'do_app' || scope.target.provider === 'do_app' || (isJsonObject(step.input) && Object.hasOwn(step.input, 'doIdentity'));
    const files = target.provider === 'sftp' || scope.target.provider === 'sftp' || (isJsonObject(step.input) && Object.hasOwn(step.input, 'fileIdentity'));
    if (!digitalOcean && !files && target.provider !== 'ssh_docker' && scope.target.provider !== 'ssh_docker' && !(isJsonObject(step.input) && Object.hasOwn(step.input, 'sshIdentity'))) return null;
    if (target.provider !== scope.target.provider || (digitalOcean ? target.provider !== 'do_app' : files ? target.provider !== 'sftp' : target.provider !== 'ssh_docker')) throw refused('plan_changed');
    const plan = this.plan(scope.plan.id);
    this.monitoring?.assertPlan(plan, target);
    if (plan.planHash !== scope.plan.planHash || canonicalJson(plan) !== canonicalJson(scope.plan)) throw sshChanged();
    if (plan.planHash !== planHash(plan, target)) throw sshChanged();
    const planned = plan.steps.find((candidate) => candidate.key === step.key);
    if (!planned || canonicalJson(planned.input) !== canonicalJson(step.input) || planned.kind !== step.kind || planned.effect !== step.effect) throw sshChanged();
    const decision = this.managedDecision(plan, target)!;
    if (isPast(plan.expiresAt, this.now())) throw refused('plan_expired');
    if (decision.decision === 'ask') {
      const approval = this.store.approvalsFor(plan.id).at(-1);
      if (!approval || approval.planHash !== plan.planHash || isPast(approval.expiresAt, this.now())) throw refused('not_approved');
    }
    if (files || digitalOcean) return target;
    const policy = parseSshPolicy(sshConfiguration(target)['policy'])!;
    const operations = isJsonObject(step.input) ? step.input['operations'] as string[] : [];
    if (!reconcile && evaluateSshPolicy(policy, operations).requiresBackup && !initialDatabase(step)) {
      const backedUp = this.store.steps(scope.runId).some((earlier) => earlier.position < step.position && earlier.kind === 'backup' && earlier.state === 'succeeded' && isJsonObject(earlier.checkpoint) && typeof earlier.checkpoint['backupId'] === 'string' && earlier.checkpoint['backupId'].length > 0);
      if (!backedUp) throw new DomainError('requires_approval', m.srv_ssh_backup_required(), { reason: 'permission_denied' });
    }
    return target;
  }

  // Offline

  /** No rule, host policy or autonomous mode starts these: taking a site down, and putting one back that is down. */
  private personOnly(plan: DeploymentPlan): boolean {
    return plan.kind === 'take_down' || isOffline(this.store, plan.targetId);
  }

  /** A take-down's deleting step is done: the site is down from here on, whatever the rest of the run does. In the step's transaction. */
  private takenDown(plan: DeploymentPlan, step: DeploymentStep): void {
    if (plan.kind === 'take_down' && step.effect === 'destructive') retire(this.store, this.events, this.target(plan.targetId), 'taken_down', true, ACTOR);
  }

  /** Why the target's site is offline and since when, or null: it is live, or never was. */
  offlineOf(targetId: string): Offline | null {
    return offlineOf(this.store, this.events, this.target(targetId));
  }

  /**
   * Asks the host whether the live release is still there, and keeps what it said: a site deleted at the
   * provider is no longer live here either. Anything but a definite answer changes nothing.
   */
  async checkPresence(targetId: string): Promise<Offline | null> {
    const asked = this.target(targetId);
    const release = this.store.liveRelease(targetId);
    const idle = () => sharingResource(this.store, this.target(targetId)).every((each) => this.store.activeRunFor(each.id) === null);
    const presence = this.adapterOf(asked).presence?.bind(this.adapterOf(asked));
    if (!release || !presence || !idle()) return this.offlineOf(targetId);
    const found = await presence(structuredClone(asked), { ...release });
    if (found === 'gone' || found === 'version_gone') {
      transaction(this.db, () => {
        const target = this.target(targetId);
        // What was asked about is still what is live: a run may have come in between.
        if (this.store.liveRelease(targetId)?.id !== release.id || target.remoteResourceId !== asked.remoteResourceId || !idle()) return;
        retire(this.store, this.events, target, 'gone', found === 'gone', ACTOR);
      });
    }
    return this.offlineOf(targetId);
  }

  // Rules

  /** The first standing rule of the target that covers the plan, if any (design §6.3). */
  private coveringRule(plan: DeploymentPlan, target: DeploymentTarget, at: Date): DeploymentRule | null {
    if (['ssh_docker', 'sftp', 'do_app'].includes(target.provider)) return null; // Generic rules never grant server or file operations.
    const rules = this.store.rulesFor(target.id);
    if (!rules.length) return null;
    const check = this.ruleCheckOf(plan, target, at);
    return rules.find((rule) => ruleCovers({ ...check, rule })) ?? null;
  }

  /**
   * Why no standing rule starts this plan without a click (go-live design §5.2), or null when one
   * does: `blocked` for a plan with a blocker, `no_rule` when the target has no rule that stands, else
   * the reason the target's newest standing rule gives (ruleRefusal). Plans that cannot start for
   * another reason (used, expired, changed) are coveringRuleOf's to tell.
   */
  whyNotCovered(planId: string): RuleRefusal | null {
    const plan = this.plan(planId);
    const target = this.target(plan.targetId);
    if (plan.blockers.length > 0) return 'blocked';
    if (this.personOnly(plan)) return plan.kind === 'take_down' ? 'destructive' : 'offline';
    if (['ssh_docker', 'sftp', 'do_app'].includes(target.provider)) {
      try { return this.managedDecision(plan, target)?.decision === 'allow' ? null : 'no_rule'; } catch { return 'blocked'; }
    }
    const at = this.now();
    const standing = this.store.rulesFor(target.id).filter((rule) => rule.revokedAt === null && (rule.expiresAt === null || !isPast(rule.expiresAt, at)));
    if (!standing.length) return 'no_rule';
    const check = this.ruleCheckOf(plan, target, at);
    if (standing.some((rule) => ruleRefusal({ ...check, rule }) === null)) return null;
    return ruleRefusal({ ...check, rule: standing.at(-1)! });
  }

  /** What ruleCovers needs besides the rule: the target's releases, its last publish and Test's results. */
  private ruleCheckOf(plan: DeploymentPlan, target: DeploymentTarget, at: Date): Omit<RuleCheck, 'rule'> {
    const isFirstLiveRun = target.environment === 'live' && this.store.releases(target.id).length === 0;
    // The last publish that ran: a domain or rollback plan in between says nothing about what a publish costs or warns of (Ruling 12).
    // A target that never published is measured against what the person approved on the project's other environment
    // of the same component and host: a Vercel Test prices its usage as Live does, which the first Live publish approved.
    const lastUsed = this.lastPublishOf(target) ?? this.store.targetsOf(target.projectId)
      .filter((other) => other.id !== target.id && other.component === target.component && other.provider === target.provider && other.state !== 'archived')
      .map((other) => this.lastPublishOf(other)).find((used) => used !== undefined);
    const costDelta = costIncrease(plan.cost, lastUsed?.cost ?? []);
    const succeededOnTest = (sha: string): boolean => this.succeededOnTest(target, sha);
    return { plan, isFirstLiveRun, succeededOnTest, costDelta, seenWarnings: lastUsed?.warnings ?? [], now: at };
  }

  /** The target's last publish plan that ran, if any. */
  private lastPublishOf(target: DeploymentTarget): DeploymentPlan | undefined {
    return this.store.plansFor(target.id, ['used']).find((used) => used.kind === 'publish');
  }

  /** Whether a Test target of the same project and component has a release of `sha` from a run that succeeded. */
  private succeededOnTest(target: DeploymentTarget, sha: string): boolean {
    return this.store.targetsOf(target.projectId)
      .filter((other) => other.environment === 'test' && other.component === target.component)
      .some((other) => this.store.releases(other.id).some((release) => release.revision === sha && this.store.run(release.runId)?.state === 'succeeded'));
  }

  // Lookups and events

  private target(id: string): DeploymentTarget {
    const target = this.store.target(id);
    if (!target) throw new DomainError('not_found', m.srv_publish_target_not_found(), { targetId: id });
    // This optional reserved credential must not turn an ordinary deployment into a missing-secret failure.
    // Preserve its stored reference; a promised monitoring binding still fails assertPlan if unusable.
    const ref=target.secretRefs['ORQESTRIA_METRICS_TOKEN'];
    if(ref){
      try{validateApplicationToken(this.secrets.get(ref)??'');}
      catch{const secretRefs={...target.secretRefs};delete secretRefs['ORQESTRIA_METRICS_TOKEN'];return {...target,secretRefs};}
    }
    return target;
  }

  private plan(id: string): DeploymentPlan {
    const plan = this.store.plan(id);
    if (!plan) throw new DomainError('not_found', m.srv_publish_plan_not_found(), { planId: id });
    return plan;
  }

  private run(id: string): DeploymentRun {
    const run = this.store.run(id);
    if (!run) throw new DomainError('not_found', m.srv_publish_run_not_found(), { runId: id });
    return run;
  }

  private step(runId: string, key: string): DeploymentStep {
    const step = this.store.steps(runId).find((candidate) => candidate.key === key);
    if (!step) throw new Error(`deployment step ${runId}/${key} does not exist`); // i18n-ignore: the loop's own bug
    return step;
  }

  private scopeOf(run: DeploymentRun, target: DeploymentTarget): Scope {
    return { runId: run.id, target, plan: this.plan(run.planId) };
  }

  /** The binding a dns plan of the target names; one that does not exist, or is another target's, is not found. */
  private bindingOf(targetId: string, subject: DnsSubject | undefined): DomainBinding {
    const binding = subject === undefined ? null : this.bindingFor(subject.bindingId);
    if (!binding || binding.targetId !== targetId) {
      throw new DomainError('not_found', m.srv_publish_binding_not_found(), { targetId, bindingId: subject?.bindingId ?? null });
    }
    return binding;
  }

  private adapterOf(target: DeploymentTarget): DeployAdapter {
    const adapter = this.adapters[target.provider];
    if (!adapter) throw new DomainError('validation_error', m.srv_publish_provider_unavailable(), { reason: 'provider_unavailable', provider: target.provider });
    return adapter;
  }

  /** A plan that ran, was replaced, ran out, is blocked or has nothing to do cannot be approved or started. */
  private assertOpen(plan: DeploymentPlan): void {
    if (plan.state === 'used') throw refused('plan_used');
    if (plan.state === 'superseded') throw refused('plan_changed');
    if (plan.state === 'expired') throw refused('plan_expired');
    if (plan.blockers.length > 0) throw refused('plan_blocked');
    if (plan.steps.length === 0) throw refused('plan_empty');
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  private approvedEvent(target: DeploymentTarget, approval: DeploymentApproval, actor: string): void {
    this.events.append({
      projectId: target.projectId, type: 'publish.plan_approved',
      payload: { planId: approval.planId, targetId: target.id, approvalId: approval.id, scope: approval.scope, ruleId: approval.ruleId }, actor,
    });
  }

  private runEvent(target: DeploymentTarget, runId: string, state: RunState, actor: string): void {
    this.events.append({ projectId: target.projectId, type: 'publish.run_state_changed', payload: { runId, targetId: target.id, state }, actor });
  }

  /** The step's state change; `reason` is the waiting reason, else the typed reason of its error. */
  private stepEvent(scope: Scope, step: DeploymentStep, reason?: string, actor = ACTOR): void {
    const why = reason ?? step.error?.reason;
    this.events.append({
      projectId: scope.target.projectId, type: 'publish.step_state_changed',
      payload: { runId: scope.runId, key: step.key, state: step.state, attempt: step.attempt, ...(why ? { reason: why } : {}) }, actor,
    });
  }
}

/** The draft of a plan that is refused before the host is asked. */
function blockedDraft(code: string): PlanDraft {
  return {
    steps: [], resourceDiff: [], dnsDiff: [], cost: [], quoteRefs: [], migrationPlan: null,
    rollbackPlan: { capability: 'none', previousReleaseId: null }, downtime: 'none', warnings: [], blockers: [{ code }],
  };
}

/** A dns plan's step with its subject in its input (`bindingId`, `host`, `action`), so the plan hash binds it. */
function withSubject<T extends { key: string; input: Json }>(step: T, subject: DnsSubject, binding: DomainBinding): T {
  // An adapter's bug, never a person's text.
  if (!isJsonObject(step.input)) throw new TypeError(`The input of dns step ${step.key} must be a plain JSON object.`); // i18n-ignore
  return { ...step, input: { ...step.input, bindingId: subject.bindingId, host: binding.host, action: subject.action } };
}

/**
 * Whether a new plan replaces an earlier one still waiting (Ruling 10): of the same kind, and for a dns plan,
 * of the same binding. The new plan's binding is its `subject`, so a blocked one (no steps) replaces too
 * (Ruling 12); an earlier one's is read from its steps, so an earlier blocked plan names none and is left to expire.
 */
function replaces(plan: DeploymentPlan, earlier: DeploymentPlan, subject: DnsSubject | undefined): boolean {
  if (earlier.kind !== plan.kind) return false;
  if (plan.kind !== 'dns') return true;
  const binding = subject?.bindingId;
  return binding !== undefined && binding === dnsSubjectOf(earlier.steps)?.bindingId;
}

/**
 * The binding a dns plan (or its run) is about, from its steps: the subject the engine wrote into their
 * input (createPlan), or null for a plan of another kind.
 */
export function dnsSubjectOf(steps: ReadonlyArray<{ input: Json }>): { bindingId: string; host: string; action: DnsSubject['action'] } | null {
  const input = steps[0]?.input;
  if (!isJsonObject(input)) return null;
  const { bindingId, host, action } = input;
  if (typeof bindingId !== 'string' || typeof host !== 'string') return null;
  if (action !== 'connect' && action !== 'records' && action !== 'redirect' && action !== 'disconnect') return null;
  return { bindingId, host, action };
}

function refused(reason: Refusal): DomainError {
  return new DomainError('conflict', REFUSALS[reason](), { reason });
}

/**
 * What a `verify_app` step found, for `run.verification`: the checks it reported in its output (when
 * it succeeded) or its checkpoint (adapters/vercel.ts verifyStep keeps them there either way), whether
 * they passed, and `verifiedBy` (`app`, or `provider` when only the provider's state was read). Null
 * when the step reported no checks.
 */
function verificationOf(outcome: StepOutcome, step: DeploymentStep): Json | null {
  const withChecks = (value: Json | undefined | null): { [key: string]: Json } | null =>
    isJsonObject(value) && Array.isArray(value['checks']) ? value : null;
  const found = (outcome.state === 'succeeded' ? withChecks(outcome.output) : null) ?? withChecks(step.checkpoint);
  if (found === null) return null;
  const result: { [key: string]: Json } = { ok: typeof found['ok'] === 'boolean' ? found['ok'] : outcome.state === 'succeeded' };
  if (typeof found['verifiedBy'] === 'string') result['verifiedBy'] = found['verifiedBy'];
  result['checks'] = found['checks'] ?? [];
  return result;
}

/** A `verify_app` step succeeded, but only the provider's own state was read (its checkpoint says `verifiedBy: 'provider'`). */
function checkedThroughProvider(steps: DeploymentStep[]): boolean {
  return steps.some((step) => step.kind === 'verify_app' && step.state === 'succeeded' && isJsonObject(step.checkpoint) && step.checkpoint['verifiedBy'] === 'provider');
}

/** The step is done and the plan marks it as one unit with the next step (`continueOnCancel`, Ruling 98). */
function unitWithNext(plan: DeploymentPlan, step: DeploymentStep): boolean {
  return DONE.has(step.state) && plan.steps.find((planned) => planned.key === step.key)?.continueOnCancel === true;
}

/**
 * A step that changes what people see (Ruling 101): a release that changes something at the provider
 * (a Live release, the Test address, a rollback), or one the plan marks `continueOnCancel` (what it
 * did goes live by itself).
 */
function changesProduction(plan: DeploymentPlan, step: DeploymentStep): boolean {
  return (step.kind === 'release' && step.effect !== 'none') || (plan.kind === 'take_down' && step.effect === 'destructive') || plan.steps.find((planned) => planned.key === step.key)?.continueOnCancel === true;
}

/**
 * A step that changes production has finished, or may have (its outcome is unknown): a stop came too
 * late, and the run is no longer one that can be called "cancelled" (Ruling 101).
 */
function changedProduction(plan: DeploymentPlan, steps: DeploymentStep[]): boolean {
  return steps.some((step) => (step.state === 'succeeded' || step.state === 'outcome_unknown') && changesProduction(plan, step));
}

/** Whether a run recovery looked at now waits for a decision. */
function verdictOf(run: DeploymentRun): 'needs_decision' | 'left' {
  return run.state === 'needs_decision' ? 'needs_decision' : 'left';
}

/** True at the instant and after it, and for a text that is not a date (as approvals.ts reads times). */
function isPast(iso: string, now: Date): boolean {
  return !(now.getTime() < Date.parse(iso));
}

/** A wait an adapter named, or none when it named nonsense. */
function waitOf(ms: number): number {
  return Number.isFinite(ms) ? ms : 0;
}

function isOutcome(value: unknown): value is StepOutcome {
  return typeof value === 'object' && value !== null && OUTCOMES.has(String((value as { state?: unknown }).state));
}

function failure(drive: Drive, reason: ErrorReason, transient = false): StepOutcome {
  return { state: 'failed', error: { reason, logTail: drive.log.tail(TAIL_LINES) }, transient };
}

function reasonOf(error: unknown): ErrorReason {
  const reason = error instanceof DomainError ? error.details?.['reason'] : undefined;
  return typeof reason === 'string' && Object.hasOwn(ERROR_REASONS, reason) ? (reason as ErrorReason) : 'unknown';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The cost lines of `next` that are new or higher than in `before` (the target's last used plan),
 * each with its full amount: a line priced the same again (same kind, item, amount, currency and
 * period; source and fetch time aside), or lower, is not a cost the plan adds.
 */
function costIncrease(next: CostLine[], before: CostLine[]): CostLine[] {
  const covered = (line: CostLine, old: CostLine): boolean => {
    if (line.kind !== old.kind || line.item !== old.item) return false;
    if (line.kind !== 'fixed' || old.kind !== 'fixed') return true;
    return line.currency === old.currency && line.period === old.period && line.amount <= old.amount;
  };
  return next.filter((line) => !before.some((old) => covered(line, old)));
}

function sshChanged(): DomainError { return new DomainError('conflict', m.srv_ssh_policy_changed(), { reason: 'plan_changed' }); }
function initialDatabase(step: PlannedStep): boolean { return isJsonObject(step.input) && step.input['operation'] === 'db.prepare' && step.input['backupExempt'] === 'initial_database'; }

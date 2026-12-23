/**
 * The vocabulary of Publish (the deployment wizard and what it runs): states, plans, runs, steps,
 * releases and domain bindings. Types only, plus the one list the database and the code must agree on
 * (ACTIVE_RUN_STATES). Every other publish module imports its names from here.
 */
import type { WantedRecord } from './domains/checks.ts';
import type { DomainFacts } from './domains/detect.ts';

export type Environment = 'test' | 'live';
export type ProviderKind = 'vercel' | 'do_app' | 'ssh_docker' | 'sftp';
export type TargetState = 'draft' | 'analyzing' | 'needs_input' | 'ready' | 'archived';
export type PlanKind = 'publish' | 'rollback' | 'bootstrap' | 'dns' | 'settings' | 'take_down';
export type PlanState = 'awaiting_approval' | 'approved' | 'used' | 'superseded' | 'expired';
export type RunState = 'running' | 'verifying' | 'needs_decision' | 'succeeded' | 'partially_succeeded'
  | 'failed' | 'cancel_requested' | 'cancelled' | 'rolling_back' | 'rolled_back';
/** The run states that hold a target: at most one run per target is in one of these (a unique index says so). */
export const ACTIVE_RUN_STATES = ['running', 'verifying', 'needs_decision', 'cancel_requested', 'rolling_back'] as const;
export type StepState = 'pending' | 'running' | 'waiting_user' | 'waiting_provider' | 'succeeded' | 'failed' | 'skipped' | 'outcome_unknown';
export type StepKind = 'preflight' | 'build' | 'prepare_resources' | 'backup' | 'upload' | 'push' | 'settings'
  | 'migrate' | 'release' | 'verify_app' | 'domain_dns' | 'verify_https';
export type StepEffect = 'none' | 'remote' | 'paid' | 'dns' | 'destructive';
export type StepRetry = 'safe' | 'reconcile' | 'never';
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type ErrorReason = 'login_expired' | 'not_signed_in' | 'permission_denied' | 'network' | 'provider_unavailable'
  | 'rate_limited' | 'build_failed' | 'health_check_failed' | 'version_mismatch' | 'plan_changed' | 'plan_expired'
  | 'quote_expired' | 'price_increased' | 'missing_secret' | 'tool_missing' | 'name_taken'
  | 'domain_in_other_account' | 'subdomain_needs_project' | 'invalid_domain' | 'unknown';
/** `transient` is set by the engine on a failed step: whether the adapter called the failure transient (a retry may follow). */
export interface SanitizedError { reason: ErrorReason; params?: Record<string, string | number>; logTail?: string; transient?: boolean }
export interface SourceRevision { sha: string; subject: string; date: string; treeHash: string }
/**
 * `continueOnCancel`: a stop asked during this step (or after it) does not stop the run before the next
 * one: the two are one unit, because what this step did goes live by itself (a Live upload on Vercel).
 * A stop takes effect once the next step settled; with a release live by then it came too late (Ruling 98).
 */
export interface PlannedStep { key: string; kind: StepKind; effect: StepEffect; retry: StepRetry; abortable: boolean; input: Json; continueOnCancel?: true }
export type CostLine =
  | { kind: 'fixed'; item: string; amount: number; currency: string; period: 'month' | 'year' | 'once'; source: string; fetchedAt: string }
  | { kind: 'usage_based' | 'unknown' | 'billed_elsewhere'; item: string };
export interface PlanNotice { code: string; params?: Record<string, string | number> } // warnings and blockers, typed, localized by the UI
export interface ResourceChange { action: 'create' | 'change' | 'remove'; item: string; name: string; paid: boolean }
export interface PlanDraft {
  steps: PlannedStep[]; resourceDiff: ResourceChange[]; dnsDiff: Json[]; cost: CostLine[]; quoteRefs: string[];
  migrationPlan: { command: string[]; position: 'before_switch' | 'after_switch'; class: 'none' | 'backward_compatible' | 'destructive' } | null;
  rollbackPlan: { capability: 'code' | 'files_limited' | 'none'; previousReleaseId: string | null };
  downtime: 'none' | 'brief' | 'unknown'; warnings: PlanNotice[]; blockers: PlanNotice[];
}
export interface DeploymentTarget { id: string; projectId: string; environment: Environment; component: string; provider: ProviderKind;
  state: TargetState; accountRef: Json; remoteResourceId: string | null; region: string | null; configuration: Json;
  secretRefs: Record<string, string>; capabilitySnapshot: Json; wizard: WizardDraft; analysisId: string | null; createdAt: string; updatedAt: string }
export interface DeploymentPlan extends PlanDraft { id: string; targetId: string; kind: PlanKind; sourceRevision: SourceRevision;
  artifactHash: string; planHash: string; state: PlanState; expiresAt: string; createdAt: string }
export interface DeploymentApproval { id: string; planId: string; planHash: string; actor: string; scope: 'plan' | 'rule'; ruleId: string | null; approvedAt: string; expiresAt: string }
export interface DeploymentRule { id: string; projectId: string; targetId: string; environment: Environment; allowed: ['new_release'];
  costLimit: { amount: number; currency: string; period: 'month' } ; requireTestFirst: boolean; createdBy: string; expiresAt: string | null; revokedAt: string | null }
/** `notices`: what the run says beside its state, as typed notices the page words (`stop_too_late`, `stop_too_late_test`, `stop_too_late_rollback`; Rulings 98, 102). */
export interface DeploymentRun { id: string; planId: string; targetId: string; state: RunState; currentStep: string | null;
  providerOperationIds: Record<string, string>; previousReleaseId: string | null; releaseId: string | null;
  verification: Json; leftBehind: ResourceChange[]; notices: PlanNotice[]; startedAt: string; finishedAt: string | null }
/** `operationAttempt` is the attempt that recorded `providerOperationId` (an earlier attempt's id stays until a new one is recorded). */
export interface DeploymentStep extends PlannedStep { runId: string; position: number; state: StepState; attempt: number;
  idempotencyKey: string | null; providerOperationId: string | null; operationAttempt: number | null; checkpoint: Json;
  error: SanitizedError | null; startedAt: string | null; finishedAt: string | null }
export interface DeploymentRelease { id: string; targetId: string; runId: string; revision: string; providerReleaseId: string | null;
  url: string | null; state: 'live' | 'previous' | 'failed' | 'retired'; createdAt: string }
export interface WizardDraft { version: number; answers: Record<string, Json>; history: string[]; current: string | null }

/** What a `dns` plan does to its domain binding: attach it, set its records, turn its www redirect, or detach it. */
export type DnsAction = 'connect' | 'records' | 'redirect' | 'disconnect';
/**
 * The binding a `dns` plan is about, and what it does to it. The engine writes it, with the binding's host,
 * into every step's `input` (`bindingId`, `host`, `action`), so the plan hash binds it and a run's binding is
 * found from its plan's steps (engine.ts, dnsSubjectOf). `wwwMode` is the way an apex and its www should
 * redirect once the plan ran (Make Primary asks for the other way round); without it, the binding's own. The
 * redirect step's input names it, so the hash binds it too.
 */
export interface DnsSubject { bindingId: string; action: DnsAction; wwwMode?: Exclude<WwwMode, 'none'> }

export type DomainKind = 'apex' | 'subdomain';
export type WwwMode = 'none' | 'to_apex' | 'to_www';
/** Whether the host is added to the provider's project: `failed` is an attach that was refused. */
export type AttachState = 'not_attached' | 'attached' | 'failed';
/** What the DNS check last saw: `unknown` until it has run. */
export type DnsState = 'unknown' | 'missing' | 'wrong' | 'propagating' | 'ok';
/** What the HTTPS check last saw: `unknown` until it has run, `pending` while the certificate is on its way. */
export type TlsState = 'unknown' | 'pending' | 'ok' | 'failed';
/**
 * A domain name of a Live target and how far it is from working. `host` and `zone` are ASCII (punycode),
 * lower case, without a trailing dot. `facts` is what detection found, null until it ran; `wanted` and
 * `ownership` are the records the provider asked for, empty and null until it said. `primary` is the one
 * binding of the target its address is shown as (at most one per target that is not detached). The check
 * loop reads and writes `lastCheck`, `lastCheckedAt`, `nextCheckAt` (null when nothing is due) and `watchingSince`;
 * `detachedAt` is when the person disconnected the domain (a detached binding is history, and its host may be bound again).
 */
export interface DomainBinding { id: string; projectId: string; targetId: string; host: string; zone: string; kind: DomainKind;
  wwwMode: WwwMode; primary: boolean; facts: DomainFacts | null; wanted: WantedRecord[];
  ownership: { type: 'TXT'; name: string; value: string } | null;
  attachState: AttachState; dnsState: DnsState; tlsState: TlsState; lastCheck: Json | null; lastCheckedAt: string | null;
  nextCheckAt: string | null; watchingSince: string | null; detachedAt: string | null; createdAt: string; updatedAt: string }

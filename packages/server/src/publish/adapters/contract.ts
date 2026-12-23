/**
 * The contract every deployment provider (Vercel, App Platform, SSH + Docker, SFTP) implements: what
 * the engine may ask of it, and what it answers. Types only, plus nothing that runs. The shared
 * test suite in test/publish/adapterContract.ts holds each adapter to the parts a type cannot say.
 */
import type { ProjectAnalysis } from '../analysis/types.ts';
import type {
  DeploymentPlan,
  DeploymentRelease,
  DeploymentStep,
  DeploymentTarget,
  DnsSubject,
  DomainBinding,
  Environment,
  Json,
  PlanDraft,
  PlanKind,
  ProviderKind,
  SanitizedError,
  SourceRevision,
} from '../types.ts';

export interface StepContext {
  /** Rechecks persisted authority immediately before another remote effect within the same step. */
  authorize?(): void;
  runId: string; step: DeploymentStep; target: DeploymentTarget; plan: DeploymentPlan;
  workDir: string;                                  // ~/.orqestria/publish/work/<runId>
  log(line: string): void; secret(name: string): string; // throws DomainError('validation_error', srv_publish_missing_secret) when absent
  /**
   * `checkpoint` saves `data`, a plain JSON object (anything else throws), at once; `ctx.step.checkpoint`
   * gives it back on a later call. `recordOperation` saves the provider's id of the action this
   * attempt started, at once, together with the attempt (the step's `operationAttempt`).
   */
  checkpoint(data: { [key: string]: Json }): void; recordOperation(providerOperationId: string): void; signal: AbortSignal;
  /**
   * Saves the process group of a CLI child the step started (PublishTools' `onSpawn`), at once. The
   * child has a group of its own and can outlive a stopped Orqestria; recovery stops it before it
   * asks the provider about the step, so a lookup never races a deploy that is still going.
   */
  recordProcess(pgid: number): void;
  /** The planned commit exported into `<workDir>/src` (once per run; later calls return the same folder). Adapters never see the repository. */
  source(): Promise<string>;
  /**
   * A step that comes before this one in the same run, as its row is now (a copy), or null for any
   * other key. How a step goes on from what an earlier one saved: its checkpoint, its operation id
   * and the attempt that recorded it, its idempotency key.
   */
  earlier(key: string): DeploymentStep | null;
}
/**
 * `release`: what the step put live (a second one of the same run, by the same provider id, gives it
 * its stable address). `remoteResourceId`: the provider's id of the target's resource (a Vercel
 * project), once the step confirmed it; the engine keeps it on a target that has none yet (Ruling 99, M5).
 */
export type StepOutcome =
  | { state: 'succeeded'; output?: Json; release?: { providerReleaseId: string | null; url: string | null }; remoteResourceId?: string }
  | { state: 'waiting_user'; reason: string; params?: Record<string, string> }
  | { state: 'waiting_provider'; pollAfterMs: number }
  | { state: 'outcome_unknown' }
  | { state: 'failed'; error: SanitizedError; transient: boolean; compensatedRelease?: { providerReleaseId: string | null; url: string | null } };
export interface Capabilities { runtimes: string[]; features: Record<string, boolean>; rollback: 'code' | 'files_limited' | 'none';
  environments: Environment[]; dns: boolean; purchase: boolean }
/** `scopes`: the teams the account can publish to; `slug` is the name the provider's CLI takes for one (`--scope`). */
export interface ConnectionCheck { ok: boolean; account?: { id: string; name: string; plan?: string }; scopes?: Array<{ id: string; name: string; slug?: string }>; error?: SanitizedError }
export interface VerificationResult { ok: boolean; checks: Array<{ code: string; ok: boolean; params?: Record<string, string | number> }> }
export interface PlanInput { target: DeploymentTarget; analysis: ProjectAnalysis; revision: SourceRevision; kind: PlanKind; subject?: DnsSubject; binding?: DomainBinding; sshOperation?: { operation: string; payload: Record<string, Json> };
  /** A `take_down` plan's: the version that is live now. */
  release?: DeploymentRelease }
/** What the provider has of a live release: `gone` (the resource itself), `version_gone` (only this version), or no clear answer. */
export type Presence = 'present' | 'version_gone' | 'gone' | 'unknown';
export interface DeployAdapter {
  readonly id: ProviderKind;
  /**
   * Whether it plans `take_down`: a preflight and one `destructive` step that deletes the target's resource
   * by its stored id, never a database or stored files. The engine plans it only for a resource a run of
   * Orqestria made, and retires the release once that step succeeded.
   */
  readonly takesDown?: boolean;
  /** Whether the live release is still at the provider. Only a definite answer from the target's own account is `gone`. */
  presence?(target: DeploymentTarget, release: DeploymentRelease): Promise<Presence>;
  capabilities(target?: DeploymentTarget): Promise<Capabilities>;
  validateConnection(target: DeploymentTarget): Promise<ConnectionCheck>;
  inspectTarget(target: DeploymentTarget): Promise<Json>;
  /**
   * Drafts a plan of `kind`. A `dns` plan comes with its `subject` and the binding it names, as it is now
   * (the engine refuses a binding that is not the target's); every other kind with neither.
   */
  plan(input: PlanInput): Promise<PlanDraft>;
  /**
   * Does one step. If `ctx.step.providerOperationId` is set, the provider action was already
   * started: do not start a new one, only collect its result (or go on with it). The field is set
   * only when the step's current attempt recorded that id, and the engine makes such a call only:
   * - for a `safe` or `reconcile` step whose operation `inspectOperation` then confirmed, for its
   *   release and output: after `waiting_provider`, after a transient failure of a `reconcile`
   *   step, after a restart (recovery), or when the person checks again or treats it as done;
   *   never for a `never` step;
   * - when the person continues a step that waited for them (`waiting_user`), in the same attempt.
   * On every other call the field is null: the attempt has recorded no operation (a new attempt has
   * started nothing yet).
   */
  applyStep(ctx: StepContext): Promise<StepOutcome>;
  /**
   * How the step's operation is going: look it up by `step.providerOperationId` when it is set (the
   * current attempt recorded it), else by `step.idempotencyKey`; `unknown` when neither tells.
   */
  inspectOperation(target: DeploymentTarget, step: DeploymentStep): Promise<'succeeded' | 'failed' | 'running' | 'unknown'>;
  verify(target: DeploymentTarget, release: DeploymentRelease): Promise<VerificationResult>;
  rollbackCapabilities(target: DeploymentTarget): Promise<'code' | 'files_limited' | 'none'>;
  rollback(ctx: StepContext): Promise<StepOutcome>;
}
export type AdapterRegistry = Partial<Record<ProviderKind, DeployAdapter>>;

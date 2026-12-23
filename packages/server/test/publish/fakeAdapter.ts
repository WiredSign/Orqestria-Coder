/**
 * A scripted DeployAdapter for the engine, recovery and wizard tests: no network, no CLI. What a step
 * does is decided by the test, one outcome per call, and a call the test did not plan for throws, so
 * a missing line in a script shows up as a failure and never as a quiet success.
 */
import type {
  Capabilities,
  ConnectionCheck,
  DeployAdapter,
  Presence,
  StepContext,
  StepOutcome,
  VerificationResult,
} from '../../src/publish/adapters/contract.ts';
import type { ProjectAnalysis } from '../../src/publish/analysis/types.ts';
import type {
  DeploymentRelease,
  DeploymentStep,
  DeploymentTarget,
  Json,
  PlanDraft,
  PlanKind,
  PlannedStep,
  ProviderKind,
  ResourceChange,
  SourceRevision,
} from '../../src/publish/types.ts';

type OperationState = 'succeeded' | 'failed' | 'running' | 'unknown';

/**
 * One scripted call: an outcome to return, an Error to throw (the adapter crashed), or a function
 * that plays the step with the context it is given (logs, records an operation, waits on
 * `ctx.signal` or on a promise of the test's) and returns its outcome.
 */
export type ScriptEntry = StepOutcome | Error | ((ctx: StepContext) => StepOutcome | Promise<StepOutcome>);

/** A plan that satisfies the adapter contract: check, build, release, then verify. */
function defaultPlanSteps(): PlannedStep[] {
  return [
    { key: 'fake.preflight', kind: 'preflight', effect: 'none', retry: 'safe', abortable: true, input: {} },
    { key: 'fake.build', kind: 'build', effect: 'none', retry: 'safe', abortable: true, input: {} },
    { key: 'fake.release', kind: 'release', effect: 'remote', retry: 'reconcile', abortable: false, input: {} },
    { key: 'fake.verify', kind: 'verify_app', effect: 'none', retry: 'safe', abortable: true, input: {} },
  ];
}

export class FakeAdapter implements DeployAdapter {
  readonly id: ProviderKind;

  /**
   * What applyStep (and rollback) do, per step key. Each call takes the next entry (see ScriptEntry).
   * Past the end, or for a key with no entry, the call throws. The nth call is the nth entry; it
   * does not look at `step.attempt`. The call that collects a polled step's result (contract.ts,
   * applyStep) is a call like any other and takes the next entry.
   */
  script: Record<string, ScriptEntry[]> = {};
  /** Every applyStep and rollback call, in order, with the attempt number the engine put on the step. */
  applied: Array<{ key: string; attempt: number }> = [];
  /**
   * What inspectOperation answers, by the step's providerOperationId, or its idempotencyKey when the
   * engine passes no operation id (the current attempt recorded none; design §5.4). There is no
   * other fallback.
   */
  operations: Record<string, OperationState> = {};
  /** Every inspectOperation call, in order: the step's key and the id it was looked up by. */
  inspected: Array<{ key: string; by: string }> = [];
  /** The steps plan() drafts. Each paid one also gets a paid entry in the draft's resourceDiff. */
  planSteps: PlannedStep[] = defaultPlanSteps();

  /** What capabilities() and rollbackCapabilities() say. */
  caps: Capabilities = { runtimes: ['static', 'node'], features: {}, rollback: 'code', environments: ['test', 'live'], dns: false, purchase: false };
  /** What validateConnection() answers. */
  connection: ConnectionCheck = { ok: true, account: { id: 'acct_fake', name: 'Fake Account' } };
  /** What verify() answers. */
  verification: VerificationResult = { ok: true, checks: [{ code: 'app_reachable', ok: true }] };

  /** Whether the host can take a site offline, and what presence() finds there. */
  takesDown = false;
  found: Presence = 'present';

  constructor(id: ProviderKind = 'vercel') {
    this.id = id;
  }

  async capabilities(_target?: DeploymentTarget): Promise<Capabilities> {
    return structuredClone(this.caps);
  }

  async validateConnection(_target: DeploymentTarget): Promise<ConnectionCheck> {
    return this.connection;
  }

  async inspectTarget(_target: DeploymentTarget): Promise<Json> {
    return {};
  }

  async plan(_input: { target: DeploymentTarget; analysis: ProjectAnalysis; revision: SourceRevision; kind: PlanKind }): Promise<PlanDraft> {
    const steps = structuredClone(this.planSteps);
    const resourceDiff: ResourceChange[] = steps
      .filter((step) => step.effect === 'paid')
      .map((step) => ({ action: 'create', item: step.kind, name: step.key, paid: true }));
    return {
      steps, resourceDiff, dnsDiff: [], cost: [], quoteRefs: [], migrationPlan: null,
      rollbackPlan: { capability: this.caps.rollback, previousReleaseId: null }, downtime: 'none', warnings: [], blockers: [],
    };
  }

  async applyStep(ctx: StepContext): Promise<StepOutcome> {
    return this.run('applyStep', ctx);
  }

  async inspectOperation(_target: DeploymentTarget, step: DeploymentStep): Promise<OperationState> {
    const by = step.providerOperationId ?? step.idempotencyKey;
    if (by === null) throw new Error(`FakeAdapter: step "${step.key}" has neither a provider operation id nor an idempotency key`);
    this.inspected.push({ key: step.key, by });
    if (!Object.hasOwn(this.operations, by)) throw new Error(`FakeAdapter: no operation scripted for step "${step.key}" (looked for "${by}")`);
    return this.operations[by]!;
  }

  async verify(_target: DeploymentTarget, _release: DeploymentRelease): Promise<VerificationResult> {
    return structuredClone(this.verification);
  }

  async presence(_target: DeploymentTarget, _release: DeploymentRelease): Promise<Presence> {
    return this.found;
  }

  async rollbackCapabilities(_target: DeploymentTarget): Promise<'code' | 'files_limited' | 'none'> {
    return this.caps.rollback;
  }

  async rollback(ctx: StepContext): Promise<StepOutcome> {
    return this.run('rollback', ctx);
  }

  private async run(method: 'applyStep' | 'rollback', ctx: StepContext): Promise<StepOutcome> {
    const { key, attempt } = ctx.step;
    this.applied.push({ key, attempt });
    const entry = Object.hasOwn(this.script, key) ? this.script[key]?.shift() : undefined;
    if (entry === undefined) {
      throw new Error(`FakeAdapter.${method}: no scripted outcome left for step "${key}" (attempt ${attempt}); add one to fake.script["${key}"]`);
    }
    if (entry instanceof Error) throw entry;
    if (typeof entry === 'function') return entry(ctx);
    return entry;
  }
}

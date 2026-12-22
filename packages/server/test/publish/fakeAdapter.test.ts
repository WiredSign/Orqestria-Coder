import { describe, expect, it } from 'vitest';
import type { ProjectAnalysis } from '../../src/publish/analysis/types.ts';
import type { Capabilities, StepContext, StepOutcome } from '../../src/publish/adapters/contract.ts';
import type {
  DeploymentPlan,
  DeploymentStep,
  DeploymentTarget,
  Environment,
  PlanDraft,
  PlannedStep,
  SourceRevision,
  StepEffect,
  StepKind,
} from '../../src/publish/types.ts';
import { adapterContract, contractChecks } from './adapterContract.ts';
import { FakeAdapter } from './fakeAdapter.ts';

const AT = '2026-10-21T10:00:00.000Z';

const REVISION: SourceRevision = { sha: 'a'.repeat(40), subject: 'Ship it', date: AT, treeHash: 'b'.repeat(40) };

function aTarget(over: Partial<DeploymentTarget> = {}): DeploymentTarget {
  return {
    id: 'target-1', projectId: 'project-1', environment: 'live', component: 'web', provider: 'vercel', state: 'ready',
    accountRef: { teamId: 'team_1', teamName: 'Acme' }, remoteResourceId: 'prj_1', region: 'fra1', configuration: {},
    secretRefs: {}, capabilitySnapshot: {},
    wizard: { version: 1, answers: {}, history: [], current: null }, analysisId: null, createdAt: AT, updatedAt: AT,
    ...over,
  };
}

function aField<T>(value: T | null, certainty: 'sure' | 'guess' | 'unknown' = 'sure') {
  return { value, source: 'detected' as const, certainty, evidence: [] as string[] };
}

function anAnalysis(): ProjectAnalysis {
  return {
    commitSha: REVISION.sha, runtime: aField('static'), runtimeVersion: aField<string>(null, 'unknown'),
    framework: aField('vite'), packageManager: aField('npm'), root: aField('.'), packages: [],
    build: aField(['npm', 'run', 'build']), start: aField<string[]>(null, 'unknown'), port: aField<number>(null, 'unknown'),
    outputDir: aField('dist'), needsServerProcess: aField(false), workers: aField<string[]>([]), cron: aField<string[]>([]),
    persistentFiles: aField<string[]>([]), database: aField<{ kind: 'postgres' | 'mysql' | 'sqlite' | 'other'; envNames: string[] }>(null, 'unknown'),
    websockets: aField(false), envNames: [], healthPath: aField<string>(null, 'unknown'), existingConfig: [],
  };
}

function aStep(key: string, over: Partial<DeploymentStep> = {}): DeploymentStep {
  return {
    key, kind: 'release', effect: 'remote', retry: 'reconcile', abortable: false, input: {},
    runId: 'run-1', position: 0, state: 'running', attempt: 1, idempotencyKey: null, providerOperationId: null, operationAttempt: null,
    checkpoint: null, error: null, startedAt: AT, finishedAt: null,
    ...over,
  };
}

function planned(key: string, kind: StepKind, effect: StepEffect = 'none'): PlannedStep {
  return { key, kind, effect, retry: 'safe', abortable: true, input: {} };
}

function aDraft(over: Partial<PlanDraft> = {}): PlanDraft {
  return {
    steps: [planned('build', 'build'), planned('release', 'release', 'remote'), planned('verify', 'verify_app')],
    resourceDiff: [], dnsDiff: [], cost: [], quoteRefs: [], migrationPlan: null,
    rollbackPlan: { capability: 'code', previousReleaseId: null }, downtime: 'none', warnings: [], blockers: [],
    ...over,
  };
}

function aPlan(draft: PlanDraft): DeploymentPlan {
  return {
    ...draft, id: 'plan-1', targetId: 'target-1', kind: 'publish', sourceRevision: REVISION, artifactHash: REVISION.treeHash,
    planHash: 'placeholder', state: 'approved', expiresAt: '2026-10-22T10:00:00.000Z', createdAt: AT,
  };
}

function contextFor(step: DeploymentStep): StepContext {
  return {
    runId: step.runId, step, target: aTarget(), plan: aPlan(aDraft()), workDir: '/scratch/publish/work/run-1',
    log: () => {}, secret: () => { throw new Error('this test holds no secrets'); },
    checkpoint: () => {}, recordOperation: () => {}, recordProcess: () => {}, source: async () => { throw new Error('this test exports no source'); }, earlier: () => null,
    signal: new AbortController().signal,
  };
}

const failed = (transient: boolean): StepOutcome => ({ state: 'failed', error: { reason: 'network' }, transient });
const succeeded: StepOutcome = { state: 'succeeded' };

adapterContract('fake', async () => ({ adapter: new FakeAdapter(), target: aTarget(), analysis: anAnalysis(), revision: REVISION }));

describe('FakeAdapter scripting', () => {
  it('scripted outcomes are returned in order per step', async () => {
    const fake = new FakeAdapter();
    fake.script['a'] = [failed(true), succeeded];
    fake.script['b'] = [{ state: 'waiting_provider', pollAfterMs: 1000 }, { state: 'waiting_user', reason: 'dns_record' }, succeeded];

    expect(await fake.applyStep(contextFor(aStep('a', { attempt: 1 })))).toEqual(failed(true));
    expect(await fake.applyStep(contextFor(aStep('b', { attempt: 1 })))).toEqual({ state: 'waiting_provider', pollAfterMs: 1000 });
    expect(await fake.applyStep(contextFor(aStep('a', { attempt: 2 })))).toEqual(succeeded);
    expect(await fake.applyStep(contextFor(aStep('b', { attempt: 2 })))).toEqual({ state: 'waiting_user', reason: 'dns_record' });
    expect(await fake.applyStep(contextFor(aStep('b', { attempt: 3 })))).toEqual(succeeded);

    expect(fake.applied).toEqual([
      { key: 'a', attempt: 1 }, { key: 'b', attempt: 1 }, { key: 'a', attempt: 2 }, { key: 'b', attempt: 2 }, { key: 'b', attempt: 3 },
    ]);
  });

  it('a scripted error is thrown by applyStep, and the next attempt gets the next entry', async () => {
    const fake = new FakeAdapter();
    fake.script['a'] = [new Error('the adapter crashed'), succeeded];

    await expect(fake.applyStep(contextFor(aStep('a')))).rejects.toThrow('the adapter crashed');
    expect(await fake.applyStep(contextFor(aStep('a', { attempt: 2 })))).toEqual(succeeded);
  });

  it('a call nobody scripted fails loudly, and so does one past the end of the script', async () => {
    const fake = new FakeAdapter();
    fake.script['a'] = [succeeded];

    await expect(fake.applyStep(contextFor(aStep('never-scripted')))).rejects.toThrow(/never-scripted/);
    expect(await fake.applyStep(contextFor(aStep('a')))).toEqual(succeeded);
    await expect(fake.applyStep(contextFor(aStep('a', { attempt: 2 })))).rejects.toThrow(/"a".*attempt 2/);
    // The failed calls are calls too.
    expect(fake.applied).toEqual([{ key: 'never-scripted', attempt: 1 }, { key: 'a', attempt: 1 }, { key: 'a', attempt: 2 }]);
  });

  it('rollback runs a rollback step from the same script', async () => {
    const fake = new FakeAdapter();
    fake.script['rollback.release'] = [succeeded];

    expect(await fake.rollback(contextFor(aStep('rollback.release')))).toEqual(succeeded);
    expect(fake.applied).toEqual([{ key: 'rollback.release', attempt: 1 }]);
    await expect(fake.rollback(contextFor(aStep('rollback.release', { attempt: 2 })))).rejects.toThrow(/rollback\.release/);
  });

  it('operations answer inspectOperation by provider operation id, else by idempotency key, and every call is recorded', async () => {
    const fake = new FakeAdapter();
    fake.operations['op-1'] = 'running';
    fake.operations['run-1:deploy:1'] = 'failed';
    fake.operations['deploy'] = 'succeeded';
    const target = aTarget();

    expect(await fake.inspectOperation(target, aStep('deploy', { providerOperationId: 'op-1', idempotencyKey: 'run-1:deploy:1' }))).toBe('running');
    expect(await fake.inspectOperation(target, aStep('deploy', { idempotencyKey: 'run-1:deploy:1' }))).toBe('failed');
    // A recorded operation id is the only one looked up, and the step key never is.
    await expect(fake.inspectOperation(target, aStep('deploy', { providerOperationId: 'op-2', idempotencyKey: 'run-1:deploy:1' }))).rejects.toThrow(/"op-2"/);
    await expect(fake.inspectOperation(target, aStep('deploy'))).rejects.toThrow(/deploy/);

    expect(fake.inspected).toEqual([
      { key: 'deploy', by: 'op-1' }, { key: 'deploy', by: 'run-1:deploy:1' }, { key: 'deploy', by: 'op-2' },
    ]);
  });

  it('a script entry may be a function that plays the step with its context', async () => {
    const fake = new FakeAdapter();
    const lines: string[] = [];
    const ctx = { ...contextFor(aStep('a', { attempt: 3 })), log: (line: string) => lines.push(line) };
    fake.script['a'] = [
      (context) => {
        context.log(`attempt ${context.step.attempt}`);
        return failed(true);
      },
      async () => succeeded,
    ];

    expect(await fake.applyStep(ctx)).toEqual(failed(true));
    expect(await fake.applyStep(ctx)).toEqual(succeeded);
    expect(lines).toEqual(['attempt 3']);
    expect(fake.applied).toEqual([{ key: 'a', attempt: 3 }, { key: 'a', attempt: 3 }]);
  });

  it('capabilities and verify hand out copies too', async () => {
    const fake = new FakeAdapter();
    const caps = await fake.capabilities();
    caps.runtimes.push('php');
    const result = await fake.verify(aTarget(), { id: 'r', targetId: 'target-1', runId: 'run-1', revision: REVISION.sha, providerReleaseId: null, url: null, state: 'live', createdAt: AT });
    result.checks[0]!.ok = false;

    expect(fake.caps.runtimes).toEqual(['static', 'node']);
    expect(fake.verification.checks[0]?.ok).toBe(true);
  });

  it('plan returns planSteps as steps, and lists every paid one in the resourceDiff', async () => {
    const fake = new FakeAdapter();
    fake.planSteps = [planned('db', 'prepare_resources', 'paid'), planned('go', 'release', 'remote'), planned('check', 'verify_app')];

    const draft = await fake.plan({ target: aTarget(), analysis: anAnalysis(), revision: REVISION, kind: 'publish' });

    expect(draft.steps.map((s) => s.key)).toEqual(['db', 'go', 'check']);
    expect(draft.resourceDiff).toEqual([{ action: 'create', item: 'prepare_resources', name: 'db', paid: true }]);
    expect(contractChecks.paidStepsListed(draft)).toEqual([]);
  });

  it('plan hands out copies, so changing a drafted step leaves planSteps alone', async () => {
    const fake = new FakeAdapter();
    const before = structuredClone(fake.planSteps);
    const draft = await fake.plan({ target: aTarget(), analysis: anAnalysis(), revision: REVISION, kind: 'publish' });
    draft.steps[0]!.key = 'renamed';
    draft.steps.pop();

    expect(fake.planSteps).toEqual(before);
  });
});

describe('the contract checks', () => {
  it('step vocabulary: flags a repeated key and a kind outside StepKind', () => {
    expect(contractChecks.stepVocabulary(aDraft())).toEqual([]);

    const repeated = aDraft({ steps: [planned('x', 'build'), planned('x', 'release')] });
    expect(contractChecks.stepVocabulary(repeated)).toEqual([expect.stringContaining('"x"')]);

    const unknownKind = aDraft({ steps: [{ ...planned('x', 'build'), kind: 'deploy' as StepKind }] });
    expect(contractChecks.stepVocabulary(unknownKind)).toEqual([expect.stringContaining('"deploy"')]);
  });

  it('verify after release: the last upload, push or release step needs a verify_app step after it', () => {
    expect(contractChecks.verifyAfterRelease(aDraft())).toEqual([]);

    const none = aDraft({ steps: [planned('build', 'build'), planned('release', 'release', 'remote')] });
    expect(contractChecks.verifyAfterRelease(none)).toEqual([expect.stringContaining('"release"')]);

    const before = aDraft({ steps: [planned('verify', 'verify_app'), planned('release', 'release', 'remote')] });
    expect(contractChecks.verifyAfterRelease(before)).toEqual([expect.stringContaining('"release"')]);

    const secondUpload = aDraft({
      steps: [planned('up1', 'upload', 'remote'), planned('verify', 'verify_app'), planned('up2', 'upload', 'remote')],
    });
    expect(contractChecks.verifyAfterRelease(secondUpload)).toEqual([expect.stringContaining('"up2"')]);

    const dnsLater = aDraft({ steps: [...aDraft().steps, planned('dns', 'domain_dns', 'dns'), planned('https', 'verify_https')] });
    expect(contractChecks.verifyAfterRelease(dnsLater)).toEqual([]);
  });

  it('verify after release: a plan that is not blocked must contain a step that puts a release live', () => {
    const empty = aDraft({ steps: [planned('build', 'build')] });
    expect(contractChecks.verifyAfterRelease(empty)).toEqual([expect.stringContaining('release')]);

    const blocked = aDraft({ steps: [], blockers: [{ code: 'no_start_command' }] });
    expect(contractChecks.verifyAfterRelease(blocked)).toEqual([]);
  });

  it('paid steps: each one needs its own paid resourceDiff entry', () => {
    const steps = [planned('db', 'prepare_resources', 'paid'), planned('cache', 'prepare_resources', 'paid'), ...aDraft().steps];
    const paidFree = { action: 'create', item: 'project', name: 'web', paid: false } as const;
    const paidDb = { action: 'create', item: 'database', name: 'db', paid: true } as const;
    const paidCache = { action: 'create', item: 'cache', name: 'cache', paid: true } as const;

    expect(contractChecks.paidStepsListed(aDraft({ steps, resourceDiff: [paidDb, paidCache] }))).toEqual([]);
    expect(contractChecks.paidStepsListed(aDraft({ steps, resourceDiff: [paidDb, paidFree] }))).toEqual([expect.stringContaining('db')]);
    expect(contractChecks.paidStepsListed(aDraft({ steps, resourceDiff: [] }))).toEqual([expect.stringContaining('cache')]);
    // Removing a paid resource is not what a paid step does.
    expect(contractChecks.paidStepsListed(aDraft({ steps, resourceDiff: [paidDb, { ...paidCache, action: 'remove' }] }))).toHaveLength(1);
    expect(contractChecks.paidStepsListed(aDraft())).toEqual([]);
  });

  it('purchase: capabilities must not claim it', () => {
    const caps: Capabilities = { runtimes: ['node'], features: {}, rollback: 'code', environments: ['test'] as Environment[], dns: false, purchase: false };

    expect(contractChecks.noPurchaseClaim(caps)).toEqual([]);
    expect(contractChecks.noPurchaseClaim({ ...caps, purchase: true })).toEqual([expect.stringContaining('purchase')]);
  });
});

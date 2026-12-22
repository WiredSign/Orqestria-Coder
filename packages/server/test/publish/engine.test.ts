import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StepContext, StepOutcome } from '../../src/publish/adapters/contract.ts';
import type { ProjectAnalysis } from '../../src/publish/analysis/types.ts';
import { defaultSshPolicy, sshIdentityOf, type SshOperationPolicy } from '../../src/publish/ssh/permissions.ts';
import { sshPrincipal } from '../../src/publish/ssh/connection.ts';
import { planHash } from '../../src/publish/approvals.ts';
import { dnsSubjectOf, PublishEngine } from '../../src/publish/engine.ts';
import { RunLogs } from '../../src/publish/logs.ts';
import { PublishStore } from '../../src/publish/store.ts';
import type {
  CostLine, DeploymentPlan, DeploymentRule, DeploymentTarget, DomainBinding, Environment, ErrorReason, Json, PlannedStep,
} from '../../src/publish/types.ts';
import { git, gitText } from '../../src/git.ts';
import { KeyedMutex } from '../../src/locks.ts';
import type { Runtime } from '../../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../helpers.ts';
import { FakeAdapter, type ScriptEntry } from './fakeAdapter.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const ok: StepOutcome = { state: 'succeeded' };
const released = (n = 1): StepOutcome => ({ state: 'succeeded', release: { providerReleaseId: `dpl_${n}`, url: `https://shop-${n}.vercel.app` } });
const failed = (reason: ErrorReason, transient: boolean): StepOutcome => ({ state: 'failed', error: { reason }, transient });

let dir: string;
let rt: Runtime;
let repo: string;
let projectId: string;
let store: PublishStore;
let fake: FakeAdapter;
let logs: RunLogs;
let workRoot: string;
let target: DeploymentTarget;
let engine: PublishEngine;

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  repo = await makeRepo(dir);
  projectId = (await rt.projects.register({ repoPath: repo }, 'person')).id;
  store = new PublishStore(rt.db);
  fake = new FakeAdapter('vercel');
  logs = new RunLogs({ dir: join(dir, 'logs'), events: rt.events });
  workRoot = join(dir, 'work');
  target = aTarget('test');
  engine = makeEngine();
});

afterEach(() => {
  rt.close();
  cleanup(dir);
});

function makeEngine(over: Partial<ConstructorParameters<typeof PublishEngine>[0]> = {}): PublishEngine {
  return new PublishEngine({
    db: rt.db, events: rt.events, store, adapters: { vercel: fake }, secrets: rt.secrets, logs, workRoot,
    analysisFor: () => anAnalysis(),
    projectRepo: (id) => {
      const project = rt.projects.get(id);
      return { repoPath: project.repoPath, defaultBranch: project.defaultBranch };
    },
    delaysMs: [1, 1, 1],
    pollMs: 1,
    ...over,
  });
}

function aTarget(environment: Environment, component = 'app'): DeploymentTarget {
  return store.createTarget({
    projectId, environment, component, provider: 'vercel', state: 'ready',
    accountRef: { teamId: 'team_1', teamName: 'Acme' }, remoteResourceId: 'prj_1', region: 'fra1',
  });
}

function aField<T>(value: T | null) {
  return { value, source: 'detected' as const, certainty: value === null ? 'unknown' as const : 'sure' as const, evidence: [] as string[] };
}

function anAnalysis(): ProjectAnalysis {
  return {
    commitSha: '', runtime: aField('static'), runtimeVersion: aField<string>(null), framework: aField('vite'),
    packageManager: aField('npm'), root: aField('.'), packages: [], build: aField(['npm', 'run', 'build']),
    start: aField<string[]>(null), port: aField<number>(null), outputDir: aField('dist'), needsServerProcess: aField(false),
    workers: aField<string[]>([]), cron: aField<string[]>([]), persistentFiles: aField<string[]>([]),
    database: aField<{ kind: 'postgres' | 'mysql' | 'sqlite' | 'other'; envNames: string[] }>(null), websockets: aField(false),
    envNames: [], healthPath: aField<string>(null), existingConfig: [],
  };
}

/** One full run's outcomes, appended to what is scripted already; `over` replaces a step's entries. */
function script(over: Record<string, ScriptEntry[]> = {}): void {
  const run: Record<string, ScriptEntry[]> = { 'fake.preflight': [ok], 'fake.build': [ok], 'fake.release': [released()], 'fake.verify': [ok], ...over };
  for (const [key, entries] of Object.entries(run)) (fake.script[key] ??= []).push(...entries);
}

async function approvedPlan(of: DeploymentTarget = target): Promise<DeploymentPlan> {
  const plan = await engine.createPlan(of.id, 'publish', 'person');
  engine.approve(plan.id, plan.planHash, 'person');
  return plan;
}

async function publish(of: DeploymentTarget = target) {
  const plan = await approvedPlan(of);
  const run = engine.start(plan.id, plan.planHash, 'person');
  return { plan, run, done: await engine.settled(run.id) };
}

function refusal(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A step that tells the test it started, then waits for the test to let it finish. */
function held(): { entry: ScriptEntry; started: Promise<StepContext>; finish: (outcome: StepOutcome) => void } {
  const started = deferred<StepContext>();
  const gate = deferred<StepOutcome>();
  return {
    entry: (ctx) => {
      started.resolve(ctx);
      return gate.promise;
    },
    started: started.promise,
    finish: gate.resolve,
  };
}

function publishEvents() {
  return rt.events.readAfter({ limit: 5000 }).filter((event) => event.type.startsWith('publish.'));
}

function stepStates(runId: string): Array<[string, string, number]> {
  return store.steps(runId).map((step) => [step.key, step.state, step.attempt]);
}

function aRule(of: DeploymentTarget, over: Partial<DeploymentRule> = {}): DeploymentRule {
  const rule: DeploymentRule = {
    id: randomUUID(), projectId, targetId: of.id, environment: of.environment, allowed: ['new_release'],
    costLimit: { amount: 0, currency: 'USD', period: 'month' }, requireTestFirst: false, createdBy: 'person', expiresAt: null, revokedAt: null,
    ...over,
  };
  store.insertRule(rule);
  return rule;
}

/** The fake drafts these cost lines from now on. */
function costs(lines: CostLine[]): void {
  const draft = fake.plan.bind(fake);
  fake.plan = async (input) => ({ ...(await draft(input)), cost: structuredClone(lines) });
}

describe('plans', () => {
  it('a plan names the commit, binds the target in its hash and lives a day', async () => {
    const plan = await engine.createPlan(target.id, 'publish', 'person');

    expect(plan).toMatchObject({
      targetId: target.id, kind: 'publish', state: 'awaiting_approval', warnings: [],
      sourceRevision: { sha: await gitText(repo, ['rev-parse', 'HEAD']), subject: 'init', treeHash: await gitText(repo, ['rev-parse', 'HEAD^{tree}']) },
      artifactHash: await gitText(repo, ['rev-parse', 'HEAD^{tree}']),
    });
    expect(plan.steps.map((step) => step.key)).toEqual(['fake.preflight', 'fake.build', 'fake.release', 'fake.verify']);
    expect(plan.planHash).toBe(planHash(plan, target));
    expect(Date.parse(plan.expiresAt) - Date.parse(plan.createdAt)).toBe(DAY_MS);
    expect(store.plan(plan.id)).toEqual(plan);
    expect(publishEvents()).toEqual([
      expect.objectContaining({ projectId, type: 'publish.plan_created', payload: { planId: plan.id, targetId: target.id, kind: 'publish', revision: plan.sourceRevision.sha } }),
    ]);
  });

  it('the plan warns about uncommitted changes', async () => {
    writeFileSync(join(repo, 'README.md'), '# not committed yet\n');

    const plan = await engine.createPlan(target.id, 'publish', 'person');

    expect(plan.warnings).toContainEqual({ code: 'uncommitted_changes' });
  });

  it('a new plan supersedes the plans of the target still waiting for approval', async () => {
    const waiting = await engine.createPlan(target.id, 'publish', 'person');
    const other = await engine.createPlan(aTarget('live').id, 'publish', 'person');

    const newer = await engine.createPlan(target.id, 'publish', 'person');

    expect(store.plan(waiting.id)?.state).toBe('superseded');
    expect(store.plan(other.id)?.state).toBe('awaiting_approval');
    expect(store.plan(newer.id)?.state).toBe('awaiting_approval');
    expect(refusal(() => engine.approve(waiting.id, waiting.planHash, 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'plan_changed' } });
  });

  it('approve refuses a hash that is not the plan as it is now', async () => {
    const plan = await engine.createPlan(target.id, 'publish', 'person');

    expect(refusal(() => engine.approve(plan.id, 'f'.repeat(64), 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'plan_changed' } });
    store.updateTarget(target.id, { remoteResourceId: 'prj_other' });
    expect(refusal(() => engine.approve(plan.id, plan.planHash, 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'plan_changed' } });
    expect(store.approvalsFor(plan.id)).toEqual([]);
  });

  it('approve refuses an expired plan', async () => {
    const plan = await engine.createPlan(target.id, 'publish', 'person');
    const later = makeEngine({ now: () => new Date(Date.parse(plan.expiresAt)) });

    expect(refusal(() => later.approve(plan.id, plan.planHash, 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'plan_expired' } });
  });

  it('approve refuses a plan with a blocker', async () => {
    const draft = fake.plan.bind(fake);
    fake.plan = async (input) => ({ ...(await draft(input)), blockers: [{ code: 'no_start_command' }] });
    const plan = await engine.createPlan(target.id, 'publish', 'person');
    aRule(target);

    expect(refusal(() => engine.approve(plan.id, plan.planHash, 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'plan_blocked' } });
    // Not by a rule either.
    expect(refusal(() => engine.start(plan.id, plan.planHash, 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'plan_blocked' } });
    expect(store.approvalsFor(plan.id)).toEqual([]);
  });

  it('start refuses a plan with no steps', async () => {
    fake.planSteps = [];
    const plan = await engine.createPlan(target.id, 'publish', 'person');
    aRule(target);

    expect(refusal(() => engine.start(plan.id, plan.planHash, 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'plan_empty' } });
    expect(refusal(() => engine.approve(plan.id, plan.planHash, 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'plan_empty' } });
    expect(store.activeRunFor(target.id)).toBeNull();
  });

  it('approve records who approved which hash, until the plan expires', async () => {
    const plan = await engine.createPlan(target.id, 'publish', 'person');

    const approval = engine.approve(plan.id, plan.planHash, 'person');

    expect(approval).toMatchObject({ planId: plan.id, planHash: plan.planHash, actor: 'person', scope: 'plan', ruleId: null, expiresAt: plan.expiresAt });
    expect(store.approvalsFor(plan.id)).toEqual([approval]);
    expect(store.plan(plan.id)?.state).toBe('approved');
    expect(publishEvents().at(-1)).toMatchObject({
      projectId, type: 'publish.plan_approved', actor: 'person',
      payload: { planId: plan.id, targetId: target.id, approvalId: approval.id, scope: 'plan', ruleId: null },
    });
  });
});

describe('runs', () => {
  it('runs every step and ends succeeded with a live release', async () => {
    script();
    const close = vi.spyOn(logs, 'close');
    const plan = await approvedPlan();

    const run = engine.start(plan.id, plan.planHash, 'person');
    expect(run).toMatchObject({ planId: plan.id, targetId: target.id, state: 'running', releaseId: null, previousReleaseId: null });
    expect(store.plan(plan.id)?.state).toBe('used');
    const done = await engine.settled(run.id);

    expect(done.state).toBe('succeeded');
    expect(done.finishedAt).not.toBeNull();
    expect(stepStates(run.id)).toEqual([
      ['fake.preflight', 'succeeded', 1], ['fake.build', 'succeeded', 1], ['fake.release', 'succeeded', 1], ['fake.verify', 'succeeded', 1],
    ]);
    expect(store.steps(run.id).map((step) => step.idempotencyKey)).toEqual(
      ['fake.preflight', 'fake.build', 'fake.release', 'fake.verify'].map((key) => `${run.id}:${key}:1`),
    );
    const live = store.liveRelease(target.id);
    expect(live).toMatchObject({ runId: run.id, revision: plan.sourceRevision.sha, providerReleaseId: 'dpl_1', url: 'https://shop-1.vercel.app', state: 'live' });
    expect(done.releaseId).toBe(live?.id);
    expect(statSync(join(workRoot, run.id)).mode & 0o777).toBe(0o700);
    expect(close).toHaveBeenCalledWith(run.id);

    const events = publishEvents().slice(2); // after plan_created and plan_approved
    expect(events.every((event) => event.projectId === projectId)).toBe(true);
    expect(events.map((event) => [event.type, event.payload['key'] ?? event.payload['state']])).toEqual([
      ['publish.run_state_changed', 'running'],
      ['publish.step_state_changed', 'fake.preflight'], ['publish.step_state_changed', 'fake.preflight'],
      ['publish.step_state_changed', 'fake.build'], ['publish.step_state_changed', 'fake.build'],
      ['publish.step_state_changed', 'fake.release'], ['publish.step_state_changed', 'fake.release'],
      ['publish.release_live', undefined],
      ['publish.step_state_changed', 'fake.verify'], ['publish.step_state_changed', 'fake.verify'],
      ['publish.run_state_changed', 'succeeded'],
    ]);
    expect(events[0]?.payload).toEqual({ runId: run.id, targetId: target.id, state: 'running' });
    expect(events[2]?.payload).toEqual({ runId: run.id, key: 'fake.preflight', state: 'succeeded', attempt: 1 });
    expect(events[7]?.payload).toEqual({ targetId: target.id, releaseId: live?.id, revision: plan.sourceRevision.sha, url: 'https://shop-1.vercel.app' });
  });

  it('a new release moves the one before it to previous', async () => {
    script();
    script({ 'fake.release': [released(2)] });

    const first = await publish();
    const second = await publish();

    expect(second.run.previousReleaseId).toBe(first.done.releaseId);
    expect(store.releases(target.id).map((release) => [release.providerReleaseId, release.state])).toEqual([['dpl_2', 'live'], ['dpl_1', 'previous']]);
  });

  it('retries a transient failure and then succeeds', async () => {
    script({ 'fake.build': [failed('network', true), ok] });

    const { run, done } = await publish();

    expect(done.state).toBe('succeeded');
    expect(fake.applied.filter((call) => call.key === 'fake.build')).toEqual([{ key: 'fake.build', attempt: 1 }, { key: 'fake.build', attempt: 2 }]);
    expect(store.steps(run.id)[1]).toMatchObject({ state: 'succeeded', attempt: 2, idempotencyKey: `${run.id}:fake.build:2`, error: null });
    expect(publishEvents().filter((event) => event.payload['key'] === 'fake.build').map((event) => event.payload)).toEqual([
      { runId: run.id, key: 'fake.build', state: 'running', attempt: 1 },
      { runId: run.id, key: 'fake.build', state: 'failed', attempt: 1, reason: 'network' },
      { runId: run.id, key: 'fake.build', state: 'running', attempt: 2 },
      { runId: run.id, key: 'fake.build', state: 'succeeded', attempt: 2 },
    ]);
  });

  it('a transient failure of a safe step is retried', async () => {
    script({
      'fake.build': [
        (ctx) => {
          ctx.recordOperation('build-1');
          return failed('network', true);
        },
        ok,
      ],
    });

    const { run, done } = await publish();

    expect(done.state).toBe('succeeded');
    // Repeated freely: a new attempt, and nobody asks the provider about the first one.
    expect(fake.applied.filter((call) => call.key === 'fake.build').map((call) => call.attempt)).toEqual([1, 2]);
    expect(fake.inspected).toEqual([]);
    expect(store.steps(run.id)[1]).toMatchObject({ state: 'succeeded', attempt: 2 });
  });

  it('the recorded operation id survives a retry until a new one is recorded', async () => {
    const seen: Array<{ row: string | null; ctx: string | null }> = [];
    const row = (runId: string): string | null => store.steps(runId).find((step) => step.key === 'fake.build')?.providerOperationId ?? null;
    script({
      'fake.build': [
        (ctx) => {
          ctx.recordOperation('build-1');
          return failed('network', true);
        },
        (ctx) => {
          seen.push({ row: row(ctx.runId), ctx: ctx.step.providerOperationId });
          ctx.recordOperation('build-2');
          seen.push({ row: row(ctx.runId), ctx: ctx.step.providerOperationId });
          return ok;
        },
      ],
    });

    const { run } = await publish();

    // The row keeps attempt 1's operation for recovery; the new attempt itself has started nothing.
    expect(seen).toEqual([{ row: 'build-1', ctx: null }, { row: 'build-2', ctx: null }]);
    expect(store.steps(run.id)[1]?.providerOperationId).toBe('build-2');
  });

  it('a transient failure of a reconcile step with a recorded operation asks the provider instead of applying again', async () => {
    let asks = 0;
    Object.defineProperty(fake.operations, 'dpl_1', { enumerable: true, get: () => (++asks < 2 ? 'running' : 'succeeded') });
    let collected: StepContext | undefined;
    script({
      'fake.release': [
        (ctx) => {
          ctx.recordOperation('dpl_1');
          return failed('network', true); // the connection dropped after the provider took the deploy
        },
        (ctx) => {
          collected = ctx;
          return released(1);
        },
      ],
    });

    const { run, done } = await publish();

    expect(done.state).toBe('succeeded');
    expect(fake.inspected).toEqual([{ key: 'fake.release', by: 'dpl_1' }, { key: 'fake.release', by: 'dpl_1' }]);
    expect(fake.applied.filter((call) => call.key === 'fake.release')).toEqual([{ key: 'fake.release', attempt: 1 }, { key: 'fake.release', attempt: 1 }]);
    expect(collected?.step).toMatchObject({ attempt: 1, providerOperationId: 'dpl_1' });
    expect(store.liveRelease(target.id)?.providerReleaseId).toBe('dpl_1');
    const releaseEvents = publishEvents().filter((event) => event.payload['key'] === 'fake.release');
    expect(releaseEvents.map((event) => event.payload['state'])).toEqual(['running', 'failed', 'waiting_provider', 'succeeded']);
    // The network failure is over once the provider confirmed the deploy: no stale reason.
    expect(store.steps(run.id)[2]?.error).toBeNull();
    expect(releaseEvents.slice(2).map((event) => event.payload)).toEqual([
      { runId: run.id, key: 'fake.release', state: 'waiting_provider', attempt: 1 },
      { runId: run.id, key: 'fake.release', state: 'succeeded', attempt: 1 },
    ]);
  });

  it('a reconcile step is applied again only when the provider confirms the attempt failed', async () => {
    fake.operations['dpl_2'] = 'failed';
    script({
      'fake.release': [
        failed('network', true), // nothing recorded: the provider is asked by the attempt's key
        (ctx) => {
          ctx.recordOperation('dpl_2');
          return failed('network', true);
        },
        released(3),
      ],
    });
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    fake.operations[`${run.id}:fake.release:1`] = 'failed';

    const done = await engine.settled(run.id);

    expect(done.state).toBe('succeeded');
    expect(fake.applied.filter((call) => call.key === 'fake.release').map((call) => call.attempt)).toEqual([1, 2, 3]);
    expect(fake.inspected).toEqual([{ key: 'fake.release', by: `${run.id}:fake.release:1` }, { key: 'fake.release', by: 'dpl_2' }]);
    expect(store.steps(run.id)[2]).toMatchObject({ state: 'succeeded', attempt: 3 });
  });

  it('a reconcile attempt that recorded no operation and fails transiently waits for a decision when the provider cannot tell', async () => {
    script({ 'fake.release': [failed('network', true), released()] });
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    fake.operations[`${run.id}:fake.release:1`] = 'unknown';

    const done = await engine.settled(run.id);

    expect(done.state).toBe('needs_decision');
    expect(fake.applied.filter((call) => call.key === 'fake.release')).toEqual([{ key: 'fake.release', attempt: 1 }]);
    expect(fake.inspected).toEqual([{ key: 'fake.release', by: `${run.id}:fake.release:1` }]);
    // The network failure is not why the outcome is unknown any more: no stale reason.
    expect(store.steps(run.id)[2]).toMatchObject({ state: 'outcome_unknown', attempt: 1, error: null });
    expect(publishEvents().filter((event) => event.payload['key'] === 'fake.release').at(-1)?.payload).toEqual(
      { runId: run.id, key: 'fake.release', state: 'outcome_unknown', attempt: 1 },
    );
    expect(engine.cancel(run.id, 'person').state).toBe('cancelled');
  });

  it('a reconcile attempt the provider confirms by its key is done without a new attempt', async () => {
    script({ 'fake.release': [failed('network', true)] });
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    fake.operations[`${run.id}:fake.release:1`] = 'succeeded';

    const done = await engine.settled(run.id);

    expect(done.state).toBe('succeeded');
    // No operation id of the attempt, so nothing to collect with: no second call.
    expect(fake.applied.filter((call) => call.key === 'fake.release')).toEqual([{ key: 'fake.release', attempt: 1 }]);
    expect(store.steps(run.id)[2]).toMatchObject({ state: 'succeeded', attempt: 1, error: null });
  });

  it('an operation id an earlier attempt recorded is not asked about for a later attempt', async () => {
    fake.operations['dpl_1'] = 'failed';
    script({
      'fake.release': [
        (ctx) => {
          ctx.recordOperation('dpl_1');
          return failed('network', true);
        },
        failed('network', true), // attempt 2 records nothing
        () => ({ state: 'waiting_provider', pollAfterMs: 1 }), // attempt 3 records nothing either
      ],
    });
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    fake.operations[`${run.id}:fake.release:2`] = 'failed';
    fake.operations[`${run.id}:fake.release:3`] = 'succeeded';

    const done = await engine.settled(run.id);

    expect(done.state).toBe('succeeded');
    // dpl_1 is attempt 1's: attempts 2 and 3 are asked about by their own keys.
    expect(fake.inspected).toEqual([
      { key: 'fake.release', by: 'dpl_1' }, { key: 'fake.release', by: `${run.id}:fake.release:2` }, { key: 'fake.release', by: `${run.id}:fake.release:3` },
    ]);
    // No collect call: attempt 3 named no operation of its own.
    expect(fake.applied.filter((call) => call.key === 'fake.release').map((call) => call.attempt)).toEqual([1, 2, 3]);
    expect(store.steps(run.id)[2]).toMatchObject({ state: 'succeeded', attempt: 3, providerOperationId: 'dpl_1' });
  });

  it('a transient failure of a never step is not retried, and the run waits for a decision', async () => {
    const purchase: PlannedStep = { key: 'fake.purchase', kind: 'prepare_resources', effect: 'paid', retry: 'never', abortable: false, input: {} };
    fake.planSteps = [purchase, ...fake.planSteps];
    script({
      'fake.purchase': [
        (ctx) => {
          ctx.recordOperation('order-1');
          return failed('network', true); // the order may have gone through
        },
        ok,
      ],
    });

    const { run, done } = await publish();

    expect(done.state).toBe('needs_decision');
    expect(fake.applied.map((call) => call.key)).toEqual(['fake.purchase']);
    expect(fake.inspected).toEqual([]);
    expect(store.steps(run.id)[0]).toMatchObject({ state: 'outcome_unknown', attempt: 1, providerOperationId: 'order-1', error: null });
    expect(engine.cancel(run.id, 'person').state).toBe('cancelled');
  });

  it('a permanent failure of a never step stands', async () => {
    const purchase: PlannedStep = { key: 'fake.purchase', kind: 'prepare_resources', effect: 'paid', retry: 'never', abortable: false, input: {} };
    fake.planSteps = [purchase, ...fake.planSteps];
    script({ 'fake.purchase': [failed('price_increased', false)] });

    const { run, done } = await publish();

    expect(done.state).toBe('failed');
    expect(store.steps(run.id)[0]).toMatchObject({ state: 'failed', attempt: 1, error: { reason: 'price_increased', transient: false } });
  });

  it('a polled step is collected only with a recorded operation, and a never step never', async () => {
    const purchase: PlannedStep = { key: 'fake.purchase', kind: 'prepare_resources', effect: 'paid', retry: 'never', abortable: false, input: {} };
    fake.planSteps = [purchase, ...fake.planSteps];
    fake.operations['order-1'] = 'succeeded';
    script({
      'fake.purchase': [(ctx) => {
        ctx.recordOperation('order-1');
        return { state: 'waiting_provider', pollAfterMs: 1 };
      }],
      'fake.release': [() => ({ state: 'waiting_provider', pollAfterMs: 1 })],
    });
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    fake.operations[`${run.id}:fake.release:1`] = 'succeeded';

    const done = await engine.settled(run.id);

    expect(done.state).toBe('succeeded');
    expect(fake.applied.filter((call) => call.key === 'fake.purchase' || call.key === 'fake.release')).toHaveLength(2);
    expect(fake.inspected.map((call) => call.by)).toEqual(['order-1', `${run.id}:fake.release:1`]);
    expect(stepStates(run.id).slice(0, 4).map(([, state]) => state)).toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded']);
  });

  it('a transient failure is tried four times at most', async () => {
    script({ 'fake.build': [failed('rate_limited', true), failed('rate_limited', true), failed('rate_limited', true), failed('rate_limited', true)] });

    const { run, done } = await publish();

    expect(done.state).toBe('failed');
    expect(fake.applied.filter((call) => call.key === 'fake.build').map((call) => call.attempt)).toEqual([1, 2, 3, 4]);
    expect(store.steps(run.id)[1]).toMatchObject({ state: 'failed', attempt: 4, error: { reason: 'rate_limited', transient: true } });
  });

  it('does not retry a permanent failure', async () => {
    script({ 'fake.build': [failed('permission_denied', false)] });

    const { run, done } = await publish();

    expect(done.state).toBe('failed');
    expect(stepStates(run.id)).toEqual([
      ['fake.preflight', 'succeeded', 1], ['fake.build', 'failed', 1], ['fake.release', 'pending', 0], ['fake.verify', 'pending', 0],
    ]);
    expect(store.steps(run.id)[1]?.error).toEqual({ reason: 'permission_denied', transient: false });
    expect(fake.applied.map((call) => call.key)).toEqual(['fake.preflight', 'fake.build']);
    expect(store.liveRelease(target.id)).toBeNull();
  });

  it('ends partially_succeeded when a step after release fails', async () => {
    script({ 'fake.verify': [failed('health_check_failed', false)] });

    const { run, done } = await publish();

    expect(done.state).toBe('partially_succeeded');
    expect(store.liveRelease(target.id)?.runId).toBe(run.id);
    expect(store.steps(run.id)[3]).toMatchObject({ state: 'failed', error: { reason: 'health_check_failed' } });
  });

  it('an adapter that throws fails the step, with the error in the run log', async () => {
    script({ 'fake.build': [new Error('the build tool crashed')] });

    const { run, done } = await publish();

    expect(done.state).toBe('failed');
    expect(store.steps(run.id)[1]).toMatchObject({ state: 'failed', attempt: 1, error: { reason: 'unknown', logTail: 'the build tool crashed' } });
    expect(logs.open(run.id, projectId).read(0).lines).toEqual(['the build tool crashed']);
  });

  it('a step waiting for the person after the release ends the run partially_succeeded', async () => {
    script({ 'fake.verify': [{ state: 'waiting_user', reason: 'dns_record' }] });

    const { run, done } = await publish();

    expect(done.state).toBe('partially_succeeded');
    expect(store.steps(run.id)[3]?.state).toBe('waiting_user');
    expect(publishEvents().filter((event) => event.payload['key'] === 'fake.verify').at(-1)?.payload).toEqual({
      runId: run.id, key: 'fake.verify', state: 'waiting_user', attempt: 1, reason: 'dns_record',
    });
  });

  it('a step waiting for the person before the release keeps the run, and cancel then ends it', async () => {
    script({ 'fake.build': [{ state: 'waiting_user', reason: 'add_value' }] });

    const { run, done } = await publish();

    expect(done.state).toBe('running');
    expect(stepStates(run.id).map(([, state]) => state)).toEqual(['succeeded', 'waiting_user', 'pending', 'pending']);
    expect(store.activeRunFor(target.id)?.id).toBe(run.id);
    expect(engine.cancel(run.id, 'person').state).toBe('cancelled');
    expect(store.activeRunFor(target.id)).toBeNull();
  });

  it('a waiting_provider step is polled until the provider says it is done', async () => {
    let polls = 0;
    Object.defineProperty(fake.operations, 'dpl_op', { enumerable: true, get: () => (++polls < 3 ? 'running' : 'succeeded') });
    script({
      'fake.release': [
        (ctx) => {
          ctx.recordOperation('dpl_op');
          return { state: 'waiting_provider', pollAfterMs: 1 };
        },
        ok, // the call that collects the result once the provider confirmed it
      ],
    });

    const { run, done } = await publish();

    expect(done.state).toBe('succeeded');
    expect(fake.inspected).toEqual([{ key: 'fake.release', by: 'dpl_op' }, { key: 'fake.release', by: 'dpl_op' }, { key: 'fake.release', by: 'dpl_op' }]);
    expect(fake.applied.filter((call) => call.key === 'fake.release')).toEqual([{ key: 'fake.release', attempt: 1 }, { key: 'fake.release', attempt: 1 }]);
    expect(store.steps(run.id)[2]).toMatchObject({ state: 'succeeded', providerOperationId: 'dpl_op' });
    expect(done.providerOperationIds).toEqual({ 'fake.release': 'dpl_op' });
    expect(publishEvents().filter((event) => event.payload['key'] === 'fake.release').map((event) => event.payload['state'])).toEqual(['running', 'waiting_provider', 'succeeded']);
  });

  it('a release confirmed by polling records the release and its URL', async () => {
    fake.operations['dpl_7'] = 'succeeded';
    let collected: StepContext | undefined;
    script({
      'fake.release': [
        (ctx) => {
          ctx.recordOperation('dpl_7');
          return { state: 'waiting_provider', pollAfterMs: 1 };
        },
        (ctx) => {
          collected = ctx;
          return released(7);
        },
      ],
    });

    const { run, done } = await publish();

    expect(done.state).toBe('succeeded');
    // The second call knows the action was started: same attempt and key, and the operation id.
    expect(collected?.step).toMatchObject({ state: 'waiting_provider', attempt: 1, idempotencyKey: `${run.id}:fake.release:1`, providerOperationId: 'dpl_7' });
    const live = store.liveRelease(target.id);
    expect(live).toMatchObject({ runId: run.id, providerReleaseId: 'dpl_7', url: 'https://shop-7.vercel.app', state: 'live' });
    expect(done.releaseId).toBe(live?.id);
    expect(store.steps(run.id)[2]).toMatchObject({ state: 'succeeded', attempt: 1 });
    expect(publishEvents().filter((event) => event.payload['key'] === 'fake.release' || event.type === 'publish.release_live').map((event) => event.payload['state'] ?? event.type)).toEqual(
      ['running', 'waiting_provider', 'succeeded', 'publish.release_live'],
    );
  });

  it('source exports the planned commit once', async () => {
    const plan = await approvedPlan();
    writeFileSync(join(repo, 'later.txt'), 'committed after the plan\n');
    await git(repo, ['add', 'later.txt']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'later']);
    const folders: string[] = [];
    script({
      'fake.preflight': [async (ctx) => {
        const [first, second] = await Promise.all([ctx.source(), ctx.source()]);
        folders.push(first, second);
        writeFileSync(join(first, 'built.txt'), 'made by a step\n');
        return ok;
      }],
      'fake.build': [async (ctx) => {
        const again = await ctx.source();
        folders.push(again);
        exported.push(...readdirSync(again).sort());
        return existsSync(join(again, 'built.txt')) ? ok : failed('build_failed', false);
      }],
    });
    const exported: string[] = [];

    const run = engine.start(plan.id, plan.planHash, 'person');
    const done = await engine.settled(run.id);

    expect(done.state).toBe('succeeded');
    expect(folders).toEqual([0, 1, 2].map(() => join(workRoot, run.id, 'src')));
    expect(exported).toEqual(['README.md', 'built.txt']);
  });

  it('the export of the commit is removed once the run settles, and kept while it waits for a decision (Ruling 99, M4)', async () => {
    const used = (ctx: StepContext) => ctx.source().then(() => ok);
    script({ 'fake.preflight': [used] });
    const { run, done } = await publish();
    expect(done.state).toBe('succeeded');
    expect(existsSync(join(workRoot, run.id, 'src'))).toBe(false);
    expect(existsSync(join(workRoot, run.id))).toBe(true);

    fake.operations['dpl_9'] = 'unknown';
    script({
      'fake.preflight': [used],
      'fake.release': [(ctx) => {
        ctx.recordOperation('dpl_9');
        return failed('network', true);
      }],
    });
    const waiting = await publish();
    expect(waiting.done.state).toBe('needs_decision');
    // Recovery may need it, and Check Again may collect what it made.
    expect(existsSync(join(workRoot, waiting.run.id, 'src'))).toBe(true);
    engine.cancel(waiting.run.id, 'person');
    expect(existsSync(join(workRoot, waiting.run.id, 'src'))).toBe(false);
  });

  it('a provider that cannot tell how an operation ended leaves the run needing a decision', async () => {
    script({ 'fake.release': [() => ({ state: 'waiting_provider', pollAfterMs: 1 })] });
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    fake.operations[`${run.id}:fake.release:1`] = 'unknown';

    const done = await engine.settled(run.id);

    expect(done.state).toBe('needs_decision');
    expect(store.steps(run.id)[2]?.state).toBe('outcome_unknown');
    expect(fake.inspected).toEqual([{ key: 'fake.release', by: `${run.id}:fake.release:1` }]);
    expect(engine.cancel(run.id, 'person').state).toBe('cancelled');
  });

  it('an operation id and a checkpoint are saved the moment the adapter reports them', async () => {
    let seen: unknown;
    script({
      'fake.release': [(ctx) => {
        ctx.recordOperation('dpl_9');
        ctx.checkpoint({ uploaded: 12 });
        seen = store.steps(ctx.runId).find((step) => step.key === 'fake.release');
        return released();
      }],
    });

    await publish();

    expect(seen).toMatchObject({ state: 'running', attempt: 1, providerOperationId: 'dpl_9', operationAttempt: 1, checkpoint: { uploaded: 12 } });
  });

  it('a step reads what an earlier step of the run saved, and nothing of a later one', async () => {
    let earlier: Record<string, unknown> = {};
    script({
      'fake.build': [(ctx) => {
        ctx.recordOperation('op_build');
        ctx.checkpoint({ artifact: 'a1' });
        return ok;
      }],
      'fake.release': [(ctx) => {
        earlier = {
          preflight: ctx.earlier('fake.preflight'), build: ctx.earlier('fake.build'), itself: ctx.earlier('fake.release'),
          later: ctx.earlier('fake.verify'), missing: ctx.earlier('fake.nope'),
        };
        // A copy: a change made to it is not the run's.
        (ctx.earlier('fake.build') as { checkpoint: unknown }).checkpoint = { artifact: 'changed' };
        return released();
      }],
    });

    const { run } = await publish();

    expect(earlier['preflight']).toMatchObject({ key: 'fake.preflight', state: 'succeeded', attempt: 1 });
    expect(earlier['build']).toMatchObject({
      key: 'fake.build', state: 'succeeded', attempt: 1, idempotencyKey: `${run.id}:fake.build:1`,
      providerOperationId: 'op_build', operationAttempt: 1, checkpoint: { artifact: 'a1' },
    });
    expect(earlier['itself']).toBeNull();
    expect(earlier['later']).toBeNull();
    expect(earlier['missing']).toBeNull();
    expect(store.steps(run.id)[1]?.checkpoint).toEqual({ artifact: 'a1' });
  });

  it('a checkpoint that is not a plain object is refused, and the attempt keeps its operation', async () => {
    let asks = 0;
    Object.defineProperty(fake.operations, 'dpl_1', { enumerable: true, get: () => (++asks < 2 ? 'running' : 'succeeded') });
    const refusals: unknown[] = [];
    script({
      'fake.release': [
        (ctx) => {
          for (const data of ['uploaded', ['a'], 12, null]) {
            try {
              ctx.checkpoint(data as unknown as Record<string, never>);
            } catch (error) {
              refusals.push(error);
            }
          }
          ctx.recordOperation('dpl_1');
          ctx.checkpoint({ uploaded: 3 });
          return failed('network', true);
        },
        released(1), // the collect call
      ],
    });

    const { run, done } = await publish();

    expect(refusals).toHaveLength(4);
    expect(refusals.every((error) => error instanceof TypeError)).toBe(true);
    expect(done.state).toBe('succeeded');
    // The recorded id stays the attempt's: the provider is asked by it, and the deploy is collected, not started again.
    expect(fake.inspected).toEqual([{ key: 'fake.release', by: 'dpl_1' }, { key: 'fake.release', by: 'dpl_1' }]);
    expect(fake.applied.filter((call) => call.key === 'fake.release')).toEqual([{ key: 'fake.release', attempt: 1 }, { key: 'fake.release', attempt: 1 }]);
    expect(store.steps(run.id)[2]).toMatchObject({ checkpoint: { uploaded: 3 }, providerOperationId: 'dpl_1', operationAttempt: 1 });
    expect(store.liveRelease(target.id)).toMatchObject({ providerReleaseId: 'dpl_1', url: 'https://shop-1.vercel.app' });
  });

  it('a crash before apply leaves the step running with its attempt and key saved', async () => {
    script();
    const crashing = makeEngine({
      crash: (point, key) => {
        if (point === 'before_apply' && key === 'fake.build') throw new Error('power cut');
      },
    });
    const plan = await crashing.createPlan(target.id, 'publish', 'person');
    crashing.approve(plan.id, plan.planHash, 'person');
    const run = crashing.start(plan.id, plan.planHash, 'person');

    await expect(crashing.settled(run.id)).rejects.toThrow('power cut');

    expect(store.run(run.id)?.state).toBe('running');
    expect(store.steps(run.id)[1]).toMatchObject({ state: 'running', attempt: 1, idempotencyKey: `${run.id}:fake.build:1` });
    expect(fake.applied.map((call) => call.key)).toEqual(['fake.preflight']);
  });

  it('a second start for the same target is refused with run_active', async () => {
    const first = held();
    script({ 'fake.preflight': [first.entry] });
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    await first.started;
    const second = await approvedPlan();

    expect(refusal(() => engine.start(second.id, second.planHash, 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'run_active' } });
    expect(store.plan(second.id)?.state).toBe('approved');

    first.finish(ok);
    expect((await engine.settled(run.id)).state).toBe('succeeded');
  });

  it('a used plan does not start again', async () => {
    script();
    const { plan } = await publish();

    expect(refusal(() => engine.start(plan.id, plan.planHash, 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'plan_used' } });
  });
});

describe('cancel', () => {
  it('cancel stops at the next step boundary', async () => {
    const step = held();
    script({ 'fake.preflight': [step.entry] });
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    const ctx = await step.started;

    expect(engine.cancel(run.id, 'person').state).toBe('cancel_requested');
    step.finish(ok);
    const done = await engine.settled(run.id);

    expect(done.state).toBe('cancelled');
    expect(fake.applied.map((call) => call.key)).toEqual(['fake.preflight']);
    expect(stepStates(run.id).map(([, state]) => state)).toEqual(['succeeded', 'pending', 'pending', 'pending']);
    expect(ctx.signal.aborted).toBe(true); // the preflight may be interrupted
    expect(done.leftBehind).toEqual([]);
    expect(publishEvents().filter((event) => event.type === 'publish.run_state_changed').map((event) => [event.payload['state'], event.actor])).toEqual([
      ['running', 'person'], ['cancel_requested', 'person'], ['cancelled', 'publish'],
    ]);
  });

  it('cancel aborts a running step that may be interrupted', async () => {
    script({
      'fake.preflight': [(ctx) => new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => resolve(failed('unknown', false)));
      })],
    });
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    await vi.waitFor(() => expect(fake.applied).toHaveLength(1));

    engine.cancel(run.id, 'person');
    const done = await engine.settled(run.id);

    expect(done.state).toBe('cancelled');
    expect(stepStates(run.id).map(([, state]) => state)).toEqual(['failed', 'pending', 'pending', 'pending']);
  });

  it('cancel waits for a step that may not be interrupted, and lists what was left behind', async () => {
    const paid: PlannedStep = { key: 'fake.database', kind: 'prepare_resources', effect: 'paid', retry: 'reconcile', abortable: false, input: {} };
    fake.planSteps = [paid, ...fake.planSteps];
    const step = held();
    script({ 'fake.database': [step.entry] });
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    const ctx = await step.started;

    engine.cancel(run.id, 'person');
    expect(ctx.signal.aborted).toBe(false);
    step.finish(ok);
    const done = await engine.settled(run.id);

    expect(done.state).toBe('cancelled');
    expect(store.steps(run.id)[0]?.state).toBe('succeeded');
    expect(done.leftBehind).toEqual([{ action: 'create', item: 'prepare_resources', name: 'fake.database', paid: true }]);
  });

  it('cancel during the wait before a retry stops the retries', async () => {
    script({ 'fake.build': [failed('network', true), ok] });
    const slow = makeEngine({ delaysMs: [60_000] });
    const plan = await slow.createPlan(target.id, 'publish', 'person');
    slow.approve(plan.id, plan.planHash, 'person');
    const run = slow.start(plan.id, plan.planHash, 'person');
    await vi.waitFor(() => expect(store.steps(run.id)[1]?.state).toBe('failed'));

    slow.cancel(run.id, 'person');
    const done = await slow.settled(run.id);

    expect(done.state).toBe('cancelled');
    expect(fake.applied.filter((call) => call.key === 'fake.build')).toHaveLength(1);
  });

  it('a finished run stays as it ended', async () => {
    script();
    const { run } = await publish();

    expect(engine.cancel(run.id, 'person').state).toBe('succeeded');
  });
});

describe('approval at start', () => {
  it('start refuses a plan whose target changed after approval', async () => {
    const plan = await approvedPlan();
    store.updateTarget(target.id, { region: 'iad1' });

    expect(refusal(() => engine.start(plan.id, plan.planHash, 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'plan_changed' } });
    expect(store.activeRunFor(target.id)).toBeNull();
    expect(store.plan(plan.id)?.state).toBe('approved');
  });

  it('start refuses a plan nobody approved', async () => {
    const plan = await engine.createPlan(target.id, 'publish', 'person');

    expect(refusal(() => engine.start(plan.id, plan.planHash, 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'not_approved' } });
  });

  it('start refuses an approval that has expired', async () => {
    const plan = await approvedPlan();
    const later = makeEngine({ now: () => new Date(Date.parse(plan.expiresAt) + 1) });

    expect(refusal(() => later.start(plan.id, plan.planHash, 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'plan_expired' } });
  });

  it('a covering rule starts the run and records scope rule', async () => {
    script();
    const plan = await engine.createPlan(target.id, 'publish', 'person');
    const rule = aRule(target);

    const run = engine.start(plan.id, plan.planHash, 'person');

    expect(store.approvalsFor(plan.id)).toEqual([expect.objectContaining({ planHash: plan.planHash, scope: 'rule', ruleId: rule.id, actor: 'person' })]);
    expect(publishEvents().find((event) => event.type === 'publish.plan_approved')?.payload).toMatchObject({ planId: plan.id, scope: 'rule', ruleId: rule.id });
    expect((await engine.settled(run.id)).state).toBe('succeeded');
  });

  it('a revoked rule covers nothing', async () => {
    const plan = await engine.createPlan(target.id, 'publish', 'person');
    aRule(target, { revokedAt: new Date().toISOString() });

    expect(refusal(() => engine.start(plan.id, plan.planHash, 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'not_approved' } });
  });

  it('a rule never covers the first Live run', async () => {
    const live = aTarget('live');
    aRule(live);
    const plan = await engine.createPlan(live.id, 'publish', 'person');

    expect(refusal(() => engine.start(plan.id, plan.planHash, 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'not_approved' } });
  });

  it('a rule weighs only the cost lines that are new or higher than in the last used plan', async () => {
    const pro: CostLine = { kind: 'fixed', item: 'pro_plan', amount: 20, currency: 'USD', period: 'month', source: 'vercel.com/pricing', fetchedAt: '2026-10-01T00:00:00.000Z' };
    const usage: CostLine = { kind: 'usage_based', item: 'vercel_usage' };
    costs([pro, usage]);
    script();
    script();
    await publish(); // approved by hand; the lines are now what the target pays
    aRule(target);

    // The same lines, priced again later: nothing new, so the rule covers it.
    costs([{ ...pro, fetchedAt: '2026-10-21T00:00:00.000Z' }, usage]);
    const same = await engine.createPlan(target.id, 'publish', 'person');
    const run = engine.start(same.id, same.planHash, 'person');
    expect(store.approvalsFor(same.id)[0]?.scope).toBe('rule');
    await engine.settled(run.id);

    // A higher price is over the limit of 0.
    costs([{ ...pro, amount: 25 }, usage]);
    const higher = await engine.createPlan(target.id, 'publish', 'person');
    expect(refusal(() => engine.start(higher.id, higher.planHash, 'person'))).toMatchObject({ details: { reason: 'not_approved' } });

    // And so is a line that was not there before.
    costs([pro, usage, { kind: 'unknown', item: 'database' }]);
    const added = await engine.createPlan(target.id, 'publish', 'person');
    expect(refusal(() => engine.start(added.id, added.planHash, 'person'))).toMatchObject({ details: { reason: 'not_approved' } });
  });

  it('a Test-first rule covers a Live plan only after the commit succeeded on Test', async () => {
    const live = aTarget('live');
    script();
    await publish(live); // the first Live run, approved by hand
    aRule(live, { requireTestFirst: true });

    const before = await engine.createPlan(live.id, 'publish', 'person');
    expect(refusal(() => engine.start(before.id, before.planHash, 'person'))).toMatchObject({ details: { reason: 'not_approved' } });

    script();
    expect((await publish(target)).done.state).toBe('succeeded'); // the same commit on Test
    script();
    const after = await engine.createPlan(live.id, 'publish', 'person');
    const run = engine.start(after.id, after.planHash, 'person');
    expect((await engine.settled(run.id)).state).toBe('succeeded');
  });
});

describe('secrets', () => {
  it('no event payload contains a secret value', async () => {
    const value = 'tok-4f9c1e7a2b8d6035';
    store.updateTarget(target.id, { secretRefs: { API_TOKEN: rt.secrets.put(value) } });
    const ephemeral: unknown[] = [];
    rt.events.subscribeEphemeral((event) => ephemeral.push(event));
    script({
      'fake.build': [
        (ctx) => {
          ctx.log(`using API_TOKEN=${ctx.secret('API_TOKEN')}`);
          return failed('network', true);
        },
        (ctx) => {
          ctx.log(`still ${ctx.secret('API_TOKEN')}`);
          return ok;
        },
      ],
    });

    const { run, done } = await publish();

    expect(done.state).toBe('succeeded');
    expect(JSON.stringify(rt.events.readAfter({ limit: 5000 }))).not.toContain(value);
    expect(JSON.stringify(ephemeral)).not.toContain(value);
    expect(JSON.stringify(ephemeral)).toContain('using API_TOKEN=••••');
    expect(readFileSync(join(dir, 'logs', `${run.id}.log`), 'utf8')).not.toContain(value);
    expect(JSON.stringify(store.steps(run.id))).not.toContain(value);
  });

  it('a missing secret fails the step with missing_secret', async () => {
    script({ 'fake.build': [(ctx) => ({ state: 'succeeded', output: ctx.secret('DATABASE_URL') })] });

    const { run, done } = await publish();

    expect(done.state).toBe('failed');
    expect(store.steps(run.id)[1]).toMatchObject({ state: 'failed', attempt: 1, error: { reason: 'missing_secret' } });
    expect(logs.open(run.id, projectId).read(0).lines).toEqual(['The value DATABASE_URL is missing.']);
  });
});

describe('verification through the provider (D29)', () => {
  it('a run checked only through the provider ends partially_succeeded, never succeeded', async () => {
    script({
      'fake.verify': [(ctx) => {
        ctx.checkpoint({ verifiedBy: 'provider', ok: true });
        return { state: 'succeeded', output: { verifiedBy: 'provider' } };
      }],
    });

    const { run, done } = await publish();

    expect(done.state).toBe('partially_succeeded');
    expect(stepStates(run.id).map(([, state]) => state)).toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded']);
    expect(store.liveRelease(target.id)?.runId).toBe(run.id);
    expect(publishEvents().filter((event) => event.type === 'publish.run_state_changed').at(-1)?.payload).toEqual({ runId: run.id, targetId: target.id, state: 'partially_succeeded' });
  });

  it('a run whose app answered the check ends succeeded', async () => {
    script({
      'fake.verify': [(ctx) => {
        ctx.checkpoint({ verifiedBy: 'app', ok: true });
        return ok;
      }],
    });

    expect((await publish()).done.state).toBe('succeeded');
  });
});

describe('the checks of a run (Ruling 85)', () => {
  const checks: Json = [{ code: 'status_ok', ok: true, params: { status: 200 } }, { code: 'version_unchecked', ok: true }];

  it('keeps the checks of the verify step on the run when it succeeds', async () => {
    script({
      'fake.verify': [(ctx) => {
        ctx.checkpoint({ verifiedBy: 'app', ok: true, checks });
        return { state: 'succeeded', output: { verifiedBy: 'app', checks } };
      }],
    });

    const { run, done } = await publish();

    expect(done.state).toBe('succeeded');
    expect(store.run(run.id)?.verification).toEqual({ ok: true, verifiedBy: 'app', checks });
    expect(done.verification).toEqual({ ok: true, verifiedBy: 'app', checks });
  });

  it('keeps them when it fails, from the checkpoint', async () => {
    const failing: Json = [{ code: 'status_ok', ok: false, params: { status: 500 } }];
    script({
      'fake.verify': [(ctx) => {
        ctx.checkpoint({ verifiedBy: 'app', ok: false, checks: failing });
        return { state: 'failed', error: { reason: 'health_check_failed', params: { check: 'status_ok', status: 500 } }, transient: false };
      }],
    });

    const { run, done } = await publish();

    expect(done.state).toBe('partially_succeeded');
    expect(store.run(run.id)?.verification).toEqual({ ok: false, verifiedBy: 'app', checks: failing });
  });

  it('a check only through the provider says so', async () => {
    const provider: Json = [{ code: 'checked_through_provider', ok: true }];
    script({
      'fake.verify': [(ctx) => {
        ctx.checkpoint({ verifiedBy: 'provider', ok: true, checks: provider });
        return { state: 'succeeded', output: { verifiedBy: 'provider', checks: provider } };
      }],
    });

    const { run } = await publish();

    expect(store.run(run.id)?.verification).toEqual({ ok: true, verifiedBy: 'provider', checks: provider });
  });

  it('a verify step that reported no checks leaves the run without any', async () => {
    script();

    const { run } = await publish();

    expect(store.run(run.id)?.verification).toBeNull();
  });
});

describe('the runtime around the engine', () => {
  it('steps wait for the shared lock of their target', async () => {
    const locks = new KeyedMutex();
    engine = makeEngine({ locks });
    script();
    let release!: () => void;
    const holding = locks.run(`publish:${target.id}`, () => new Promise<void>((resolve) => {
      release = resolve;
    }));
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(fake.applied).toEqual([]);
    release();
    await holding;
    expect((await engine.settled(run.id)).state).toBe('succeeded');
  });

  it('stop leaves an unfinished run as it is, for recovery after the restart, and starts nothing new', async () => {
    const step = held();
    script({ 'fake.build': [step.entry] });
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    await step.started;

    engine.stop();
    step.finish(ok);
    const after = await engine.settled(run.id);

    expect(after.state).toBe('running');
    expect(stepStates(run.id).map(([, state]) => state)).toEqual(['succeeded', 'succeeded', 'pending', 'pending']);
    expect(fake.applied.map((call) => call.key)).toEqual(['fake.preflight', 'fake.build']);
    expect(await engine.recover()).toEqual({ resumed: 0, needsDecision: 0 });
    expect(fake.applied).toHaveLength(2);
  });

  it('stop ends a wait for the provider at once', async () => {
    script({ 'fake.release': [{ state: 'waiting_provider', pollAfterMs: 60_000 }] });
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    await vi.waitFor(() => expect(store.steps(run.id)[2]?.state).toBe('waiting_provider'));

    engine.stop();
    const after = await engine.settled(run.id);

    expect(after.state).toBe('running');
    expect(store.steps(run.id)[2]?.state).toBe('waiting_provider');
  });
});

describe('the analysis a plan is made from (Ruling 71)', () => {
  it('asks for the analysis of the commit it plans, and plans the target as that left it', async () => {
    const asked: string[] = [];
    engine = makeEngine({
      analysisFor: (of, revision) => {
        asked.push(revision.sha);
        store.updateTarget(of.id, { configuration: { analysedFor: revision.sha } });
        return anAnalysis();
      },
    });
    const draft = fake.plan.bind(fake);
    const seen: Json[] = [];
    fake.plan = async (input) => {
      seen.push(input.target.configuration);
      return draft(input);
    };

    const plan = await engine.createPlan(target.id, 'publish', 'person');

    expect(asked).toEqual([plan.sourceRevision.sha]);
    expect(seen).toEqual([{ analysedFor: plan.sourceRevision.sha }]);
  });

  it('a required value of the person that the target has no value for blocks the plan', async () => {
    engine = makeEngine({
      analysisFor: () => ({
        ...anAnalysis(),
        envNames: [
          { name: 'API_KEY', required: true, class: 'person' }, { name: 'OPTIONAL_KEY', required: false, class: 'person' },
          { name: 'SESSION_SECRET', required: true, class: 'generated', format: 'hex32' }, { name: 'DATABASE_URL', required: true, class: 'derived' },
        ],
      }),
    });

    const blocked = await engine.createPlan(target.id, 'publish', 'person');
    expect(blocked.blockers).toEqual([{ code: 'missing_secret', params: { name: 'API_KEY' } }]);
    expect(refusal(() => engine.approve(blocked.id, blocked.planHash, 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'plan_blocked' } });

    store.updateTarget(target.id, { secretRefs: { API_KEY: rt.secrets.put('key-1') } });
    expect((await engine.createPlan(target.id, 'publish', 'person')).blockers).toEqual([]);
  });

  it('a rollback plan says it is one, and a missing value never blocks it (Ruling 73)', async () => {
    const kinds: string[] = [];
    engine = makeEngine({
      analysisFor: (_of, _revision, kind) => {
        kinds.push(kind);
        return { ...anAnalysis(), envNames: [{ name: 'API_KEY', required: true, class: 'person' }] };
      },
    });

    const rollback = await engine.createPlan(target.id, 'rollback', 'person');

    expect(kinds).toEqual(['rollback']);
    expect(rollback.blockers).toEqual([]);
    expect((await engine.createPlan(target.id, 'publish', 'person')).blockers).toEqual([{ code: 'missing_secret', params: { name: 'API_KEY' } }]);
  });
});

describe('a rollback names the version it puts back (Ruling 93)', () => {
  /** From now on the fake plans a rollback to the provider's release `to`. */
  function rollsBackTo(to: string): void {
    const draft = fake.plan.bind(fake);
    fake.plan = async (input) => {
      const made = await draft(input);
      return input.kind === 'rollback' ? { ...made, rollbackPlan: { capability: 'code', previousReleaseId: to } } : made;
    };
  }

  async function commitFile(name: string, message: string): Promise<string> {
    writeFileSync(join(repo, name), `${message}\n`);
    await git(repo, ['add', name]);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
    return gitText(repo, ['rev-parse', 'HEAD']);
  }

  async function rollBack(release: StepOutcome): Promise<{ plan: DeploymentPlan; done: Awaited<ReturnType<PublishEngine['settled']>> }> {
    const plan = await engine.createPlan(target.id, 'rollback', 'person');
    engine.approve(plan.id, plan.planHash, 'person');
    script({ 'fake.release': [release] });
    const run = engine.start(plan.id, plan.planHash, 'person');
    return { plan, done: await engine.settled(run.id) };
  }

  it('carries the commit of the release it puts back, never the tip, and makes that release live again', async () => {
    script({ 'fake.release': [released(1)] });
    const first = await publish();
    const a = first.plan.sourceRevision.sha;
    await commitFile('two.txt', 'two');
    script({ 'fake.release': [released(2)] });
    await publish();
    const b = await commitFile('three.txt', 'a later commit, never published');
    rollsBackTo('dpl_1');

    const { plan, done } = await rollBack(released(1));

    expect(plan.sourceRevision).toMatchObject({ sha: a, subject: 'init' });
    expect(plan.sourceRevision.sha).not.toBe(b);
    expect(done.state).toBe('succeeded');
    const releases = store.releases(target.id);
    expect(releases).toHaveLength(2);
    expect(store.liveRelease(target.id)).toMatchObject({ id: first.done.releaseId, revision: a, providerReleaseId: 'dpl_1', state: 'live' });
    expect(done.releaseId).toBe(first.done.releaseId);
    expect(releases.find((release) => release.providerReleaseId === 'dpl_2')?.state).toBe('previous');
    expect(publishEvents().filter((event) => event.type === 'publish.release_live').at(-1)?.payload).toMatchObject({ releaseId: first.done.releaseId, revision: a });
  });

  it('a release Orqestria did not make is put back as an earlier version whose commit is not known', async () => {
    script();
    await publish();
    rollsBackTo('dpl_0');

    const { plan, done } = await rollBack({ state: 'succeeded', release: { providerReleaseId: 'dpl_0', url: 'https://shop.vercel.app' } });

    expect(plan.sourceRevision).toEqual({ sha: '', subject: '', date: '', treeHash: '' });
    expect(done.state).toBe('succeeded');
    expect(store.liveRelease(target.id)).toMatchObject({ revision: '', providerReleaseId: 'dpl_0', runId: done.id });
  });
});

describe('why no rule covers a plan', () => {
  it('null when the rule covers it', async () => {
    aRule(target);
    const plan = await engine.createPlan(target.id, 'publish', 'person');
    expect(engine.whyNotCovered(plan.id)).toBeNull();
  });

  it('no_rule without a rule that stands, and the newest rule says why after that', async () => {
    const plan = await engine.createPlan(target.id, 'publish', 'person');
    expect(engine.whyNotCovered(plan.id)).toBe('no_rule');
    aRule(target, { revokedAt: '2026-10-21T10:00:00.000Z' });
    expect(engine.whyNotCovered(plan.id)).toBe('no_rule');
    const live = aTarget('live');
    aRule(live);
    expect(engine.whyNotCovered((await engine.createPlan(live.id, 'publish', 'person')).id)).toBe('first_live');
  });

  it('whyNotCovered names the missing secret as blocked', async () => {
    aRule(target);
    engine = makeEngine({ analysisFor: () => ({ ...anAnalysis(), envNames: [{ name: 'API_KEY', required: true, class: 'person' }] }) });
    const blocked = await engine.createPlan(target.id, 'publish', 'person');
    expect(engine.whyNotCovered(blocked.id)).toBe('blocked');
  });
});

describe('the first publish of a target, measured by a rule', () => {
  it("a target's first publish is measured against the publish the person approved on the other environment", async () => {
    // Vercel prices every plan as usage, which the person approved with the first Live publish.
    costs([{ kind: 'usage_based', item: 'vercel_usage' }]);
    const live = aTarget('live');
    script();
    await publish(live);
    const rule = aRule(target);
    const first = await engine.createPlan(target.id, 'publish', 'person');
    expect(engine.whyNotCovered(first.id)).toBeNull();
    expect(engine.coveringRuleOf(first.id)).toBe(rule.id);
  });

  it('with nothing approved anywhere, a usage cost still needs a click', async () => {
    costs([{ kind: 'usage_based', item: 'vercel_usage' }]);
    aRule(target);
    expect(engine.whyNotCovered((await engine.createPlan(target.id, 'publish', 'person')).id)).toBe('cost');
  });
});

describe('which rule covers a plan, for the page (Ruling 95)', () => {
  it('names the rule that would start the plan, and none for a first Live run, a blocked, a used or a changed plan', async () => {
    const plan = await engine.createPlan(target.id, 'publish', 'person');
    expect(engine.coveringRuleOf(plan.id)).toBeNull();
    const rule = aRule(target);
    expect(engine.coveringRuleOf(plan.id)).toBe(rule.id);

    const live = aTarget('live');
    aRule(live);
    expect(engine.coveringRuleOf((await engine.createPlan(live.id, 'publish', 'person')).id)).toBeNull();

    fake.planSteps = [{ key: 'fake.dns', kind: 'domain_dns', effect: 'dns', retry: 'reconcile', abortable: false, input: {} }, ...fake.planSteps];
    expect(engine.coveringRuleOf((await engine.createPlan(target.id, 'publish', 'person')).id)).toBeNull();
    fake.planSteps = fake.planSteps.slice(1);

    const blocking = fake.plan.bind(fake);
    fake.plan = async (input) => ({ ...(await blocking(input)), blockers: [{ code: 'vercel_signed_out' }] });
    expect(engine.coveringRuleOf((await engine.createPlan(target.id, 'publish', 'person')).id)).toBeNull();
    fake.plan = blocking;

    // A warning outside the short list the person may not have seen (Ruling 104): the rule does not start it, a click does.
    const warning = fake.plan.bind(fake);
    fake.plan = async (input) => ({ ...(await warning(input)), warnings: [{ code: 'vercel_project_exists', params: { name: 'shop' } }] });
    const warned = await engine.createPlan(target.id, 'publish', 'person');
    expect(engine.coveringRuleOf(warned.id)).toBeNull();
    expect(refusal(() => engine.start(warned.id, warned.planHash, 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'not_approved' } });
    fake.plan = warning;

    const current = await engine.createPlan(target.id, 'publish', 'person');
    store.updateTarget(target.id, { region: 'iad1' });
    expect(engine.coveringRuleOf(current.id)).toBeNull();
    store.updateTarget(target.id, { region: 'fra1' });
    script();
    const run = engine.start(current.id, current.planHash, 'person');
    await engine.settled(run.id);
    expect(engine.coveringRuleOf(current.id)).toBeNull();
  });
});

describe('a collect that cannot read back what the provider did (Ruling 96)', () => {
  it('a transient failure of the collect leaves the step for a decision, never failed', async () => {
    fake.operations['dpl_1'] = 'succeeded';
    script({
      'fake.release': [
        (ctx) => {
          ctx.recordOperation('dpl_1');
          return failed('permission_denied', true);
        },
        failed('permission_denied', true),
      ],
    });

    const { run, done } = await publish();

    expect(done.state).toBe('needs_decision');
    expect(store.steps(run.id)[2]).toMatchObject({ state: 'outcome_unknown', error: null, attempt: 1 });
    expect(fake.applied.filter((call) => call.key === 'fake.release')).toHaveLength(2);
  });
});

const upload = (continueOnCancel: boolean): PlannedStep => ({
  key: 'fake.upload', kind: 'upload', effect: 'remote', retry: 'reconcile', abortable: false, input: {}, ...(continueOnCancel ? { continueOnCancel: true } : {}),
});
/** The plan is preflight, an upload (one unit with the release when `continueOnCancel`), the release and the check. */
function withUpload(continueOnCancel: boolean): void {
  const [preflight, , release, verify] = fake.planSteps;
  fake.planSteps = [preflight!, upload(continueOnCancel), release!, verify!];
}

describe('Stop Safely does not split an upload from its release (Ruling 98)', () => {
  it('a stop asked during a marked upload takes effect after the release: the run publishes, and says the stop came too late', async () => {
    const live = aTarget('live'); // the mark is a Live upload's
    withUpload(true);
    const step = held();
    const signals: boolean[] = [];
    script({
      'fake.upload': [step.entry],
      'fake.release': [(ctx) => {
        signals.push(ctx.signal.aborted);
        return released(1);
      }],
      'fake.verify': [(ctx) => {
        signals.push(ctx.signal.aborted);
        return ok;
      }],
    });
    const plan = await approvedPlan(live);
    const run = engine.start(plan.id, plan.planHash, 'person');
    await step.started;

    expect(engine.cancel(run.id, 'person').state).toBe('cancel_requested');
    step.finish(ok);
    const done = await engine.settled(run.id);

    expect(done.state).toBe('succeeded');
    expect(done.notices).toEqual([{ code: 'stop_too_late' }]);
    // The steps after it run as they would have without the stop: nothing interrupts them.
    expect(signals).toEqual([false, false]);
    expect(stepStates(run.id).map(([key, state]) => [key, state])).toEqual([
      ['fake.preflight', 'succeeded'], ['fake.upload', 'succeeded'], ['fake.release', 'succeeded'], ['fake.verify', 'succeeded'],
    ]);
    expect(store.liveRelease(live.id)).toMatchObject({ providerReleaseId: 'dpl_1', runId: run.id });
  });

  it('a stop asked during an upload that is not marked still cancels before the release', async () => {
    withUpload(false);
    const step = held();
    script({ 'fake.upload': [step.entry] });
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    await step.started;

    engine.cancel(run.id, 'person');
    step.finish(ok);
    const done = await engine.settled(run.id);

    expect(done.state).toBe('cancelled');
    expect(done.notices).toEqual([]);
    expect(fake.applied.map((call) => call.key)).toEqual(['fake.preflight', 'fake.upload']);
  });

  it('a stop asked before a marked upload stops before it', async () => {
    withUpload(true);
    const step = held();
    script({ 'fake.preflight': [step.entry] });
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    await step.started;

    engine.cancel(run.id, 'person');
    step.finish(ok);

    expect((await engine.settled(run.id)).state).toBe('cancelled');
    expect(fake.applied.map((call) => call.key)).toEqual(['fake.preflight']);
  });

  it('the mark is part of what is approved', async () => {
    withUpload(true);
    const marked = await engine.createPlan(target.id, 'publish', 'person');
    const unmarked = { ...marked, steps: marked.steps.map((step) => ({ ...step, continueOnCancel: undefined })) };

    expect(planHash(unmarked, target)).not.toBe(marked.planHash);
    expect(store.plan(marked.id)?.steps[1]).toMatchObject({ key: 'fake.upload', continueOnCancel: true });
  });
});

describe('once production changed, a stop never ends "cancelled" (Ruling 101)', () => {
  /** A release whose read-back fails, then a collect that fails too: its outcome cannot be told (Ruling 96), then it can. */
  const unreadableThenReleased = (): ScriptEntry[] => [
    (ctx) => {
      ctx.recordOperation('dpl_1');
      return failed('permission_denied', true);
    },
    failed('permission_denied', true),
    released(1),
  ];

  it('a stop during a marked upload whose release cannot be read back waits for a decision; Check Again ends it succeeded and says the stop came too late', async () => {
    const live = aTarget('live');
    withUpload(true);
    fake.operations['dpl_1'] = 'succeeded';
    const step = held();
    script({ 'fake.upload': [step.entry], 'fake.release': unreadableThenReleased() });
    const plan = await approvedPlan(live);
    const run = engine.start(plan.id, plan.planHash, 'person');
    await step.started;

    expect(engine.cancel(run.id, 'person').state).toBe('cancel_requested');
    step.finish(ok);
    const waiting = await engine.settled(run.id);

    expect(waiting.state).toBe('needs_decision');
    expect(waiting.notices).toEqual([]);
    expect(stepStates(run.id).map(([key, state]) => [key, state])).toEqual([
      ['fake.preflight', 'succeeded'], ['fake.upload', 'succeeded'], ['fake.release', 'outcome_unknown'], ['fake.verify', 'pending'],
    ]);

    await engine.decide(run.id, 'fake.release', 'check_again', 'person');
    const done = await engine.settled(run.id);

    expect(done.state).toBe('succeeded');
    expect(done.notices).toEqual([{ code: 'stop_too_late' }]);
    expect(store.liveRelease(live.id)).toMatchObject({ providerReleaseId: 'dpl_1', runId: run.id });
  });

  it('a marked upload that itself ends with an unknown outcome under a stop waits for a decision too', async () => {
    const live = aTarget('live');
    withUpload(true);
    const step = held();
    script({ 'fake.upload': [step.entry] });
    const plan = await approvedPlan(live);
    const run = engine.start(plan.id, plan.planHash, 'person');
    await step.started;

    engine.cancel(run.id, 'person');
    step.finish(failed('network', true));
    const done = await engine.settled(run.id);

    expect(done.state).toBe('needs_decision');
    expect(stepStates(run.id).map(([key, state]) => [key, state])).toEqual([
      ['fake.preflight', 'succeeded'], ['fake.upload', 'outcome_unknown'], ['fake.release', 'pending'], ['fake.verify', 'pending'],
    ]);
  });

  it('a stop during a release step goes on after it: the release is recorded, the check runs, and the run ends succeeded', async () => {
    const step = held();
    const signals: boolean[] = [];
    script({
      'fake.release': [step.entry],
      'fake.verify': [(ctx) => {
        signals.push(ctx.signal.aborted);
        return ok;
      }],
    });
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    await step.started;

    expect(engine.cancel(run.id, 'person').state).toBe('cancel_requested');
    step.finish(released(1));
    const done = await engine.settled(run.id);

    expect(done.state).toBe('succeeded');
    expect(signals).toEqual([false]);
    expect(stepStates(run.id).map(([key, state]) => [key, state])).toEqual([
      ['fake.preflight', 'succeeded'], ['fake.build', 'succeeded'], ['fake.release', 'succeeded'], ['fake.verify', 'succeeded'],
    ]);
    expect(store.liveRelease(target.id)).toMatchObject({ providerReleaseId: 'dpl_1', runId: run.id });
  });

  it('a stop during a release step that then ends with an unknown outcome waits for a decision, never "cancelled"', async () => {
    const step = held();
    script({ 'fake.release': [step.entry] });
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    await step.started;

    engine.cancel(run.id, 'person');
    step.finish(failed('network', true));
    const done = await engine.settled(run.id);

    expect(done.state).toBe('needs_decision');
    expect(store.steps(run.id)[2]).toMatchObject({ key: 'fake.release', state: 'outcome_unknown' });
  });

  it('a step that changes nothing at the provider still lets a stop cancel the run', async () => {
    const step = held();
    script({ 'fake.build': [step.entry] });
    const plan = await approvedPlan();
    const run = engine.start(plan.id, plan.planHash, 'person');
    await step.started;

    engine.cancel(run.id, 'person');
    step.finish(failed('network', true));

    expect((await engine.settled(run.id)).state).toBe('cancelled');
  });
});

describe('the notice that a stop came too late says what happened (Ruling 102)', () => {
  /** A run stopped while `key` runs, which then ends with `outcome`: the run once its loop has ended. */
  async function stoppedDuring(key: string, outcome: StepOutcome, of: DeploymentTarget = target, kind: 'publish' | 'rollback' = 'publish') {
    const step = held();
    script({ [key]: [step.entry] });
    const plan = await engine.createPlan(of.id, kind, 'person');
    engine.approve(plan.id, plan.planHash, 'person');
    const run = engine.start(plan.id, plan.planHash, 'person');
    await step.started;
    engine.cancel(run.id, 'person');
    step.finish(outcome);
    return engine.settled(run.id);
  }

  it('a Live publish stopped during the check, after the version went live, says nothing: the stop was not late for anything', async () => {
    withUpload(true);
    fake.script['fake.upload'] = [ok];

    const done = await stoppedDuring('fake.verify', ok, aTarget('live'));

    expect(done.state).toBe('succeeded');
    expect(done.notices).toEqual([]);
  });

  it('a Test publish stopped during the check says nothing either', async () => {
    const done = await stoppedDuring('fake.verify', ok);

    expect(done.state).toBe('succeeded');
    expect(done.notices).toEqual([]);
  });

  it('a Test publish stopped during its release says the Test address shows the new version, and nothing about Roll Back', async () => {
    const done = await stoppedDuring('fake.release', released(1));

    expect(done.state).toBe('succeeded');
    expect(done.notices).toEqual([{ code: 'stop_too_late_test' }]);
  });

  it('a Live publish stopped during its release says the new version went live', async () => {
    const done = await stoppedDuring('fake.release', released(1), aTarget('live'));

    expect(done.state).toBe('succeeded');
    expect(done.notices).toEqual([{ code: 'stop_too_late' }]);
  });

  it('a rollback stopped during the step that puts the earlier version back says it was put back anyway', async () => {
    const draft = fake.plan.bind(fake);
    fake.plan = async (input) => {
      const made = await draft(input);
      return input.kind === 'rollback' ? { ...made, rollbackPlan: { capability: 'code', previousReleaseId: 'dpl_1' } } : made;
    };

    const done = await stoppedDuring('fake.release', released(1), aTarget('live'), 'rollback');

    expect(done.state).toBe('succeeded');
    expect(done.notices).toEqual([{ code: 'stop_too_late_rollback' }]);
  });

  it('a rollback stopped during its check says nothing', async () => {
    const draft = fake.plan.bind(fake);
    fake.plan = async (input) => {
      const made = await draft(input);
      return input.kind === 'rollback' ? { ...made, rollbackPlan: { capability: 'code', previousReleaseId: 'dpl_1' } } : made;
    };

    const done = await stoppedDuring('fake.verify', ok, aTarget('live'), 'rollback');

    expect(done.state).toBe('succeeded');
    expect(done.notices).toEqual([]);
  });
});

describe('a later step gives the release its stable address (Ruling 99, M3)', () => {
  it('the same release of the run again updates its address; no second release is written', async () => {
    const alias: PlannedStep = { key: 'fake.alias', kind: 'release', effect: 'remote', retry: 'safe', abortable: false, input: {} };
    const [preflight, build, release, verify] = fake.planSteps;
    fake.planSteps = [preflight!, build!, release!, alias, verify!];
    script({ 'fake.alias': [{ state: 'succeeded', release: { providerReleaseId: 'dpl_1', url: 'https://shop-test.vercel.app' } }] });

    const { run, done } = await publish();

    expect(done.state).toBe('succeeded');
    expect(store.releases(target.id)).toEqual([expect.objectContaining({ id: done.releaseId, providerReleaseId: 'dpl_1', url: 'https://shop-test.vercel.app', runId: run.id })]);
    expect(publishEvents().filter((event) => event.type === 'publish.release_live').map((event) => event.payload['url'])).toEqual(['https://shop-1.vercel.app', 'https://shop-test.vercel.app']);
  });
});

describe('dns plans of a domain binding (M2)', () => {
  /** The steps a provider drafts for a domain: what changes there, no release. */
  const DNS_STEPS: PlannedStep[] = [
    { key: 'fake.domain_add', kind: 'domain_dns', effect: 'remote', retry: 'reconcile', abortable: false, input: { zone: 'example.com' } },
    { key: 'fake.domain_records', kind: 'domain_dns', effect: 'none', retry: 'safe', abortable: true, input: {} },
  ];

  function aBinding(over: Partial<DomainBinding> = {}): DomainBinding {
    return store.insertBinding({ projectId, targetId: target.id, host: 'shop.example.com', zone: 'example.com', kind: 'subdomain', ...over });
  }

  /** The fake drafts the domain steps for a dns plan, and keeps what plan() was given. */
  function draftsDomainSteps(): Array<Parameters<FakeAdapter['plan']>[0]> {
    const given: Array<Parameters<FakeAdapter['plan']>[0]> = [];
    const draft = fake.plan.bind(fake);
    fake.plan = async (input) => {
      given.push(structuredClone(input));
      const made = await draft(input);
      return input.kind === 'dns' ? { ...made, steps: structuredClone(DNS_STEPS) } : made;
    };
    return given;
  }

  it('passes the subject and the binding to the adapter, and every step carries the subject, so the hash binds it', async () => {
    const given = draftsDomainSteps();
    const binding = aBinding();
    writeFileSync(join(repo, 'README.md'), '# not committed yet\n');

    const plan = await engine.createPlan(target.id, 'dns', 'person', undefined, { bindingId: binding.id, action: 'connect' });

    expect(given.at(-1)).toMatchObject({ kind: 'dns', subject: { bindingId: binding.id, action: 'connect' }, binding });
    const subject = { bindingId: binding.id, host: 'shop.example.com', action: 'connect' };
    expect(plan.steps.map((step) => step.input)).toEqual([{ zone: 'example.com', ...subject }, subject]);
    expect(plan).toMatchObject({ kind: 'dns', state: 'awaiting_approval' });
    // Nothing is published, so a working tree with changes is no warning here.
    expect(plan.warnings).toEqual([]);
    expect(plan.planHash).toBe(planHash(plan, target));
    const otherAction = { ...plan, steps: plan.steps.map((step) => ({ ...step, input: { ...(step.input as Record<string, Json>), action: 'disconnect' } })) };
    expect(planHash(otherAction, target)).not.toBe(plan.planHash);
    // The service finds a run's binding from its plan's steps.
    expect(dnsSubjectOf(plan.steps)).toEqual(subject);
    expect(dnsSubjectOf(store.plan(plan.id)!.steps)).toEqual(subject);
    expect(dnsSubjectOf((await engine.createPlan(target.id, 'publish', 'person')).steps)).toBeNull();
  });

  it('a binding that does not exist, or is of another target, is not_found, and no plan is written', async () => {
    draftsDomainSteps();
    const other = aBinding({ targetId: aTarget('live').id, host: 'other.example.com' });
    const events = publishEvents().length;

    for (const bindingId of ['no-such-binding', other.id]) {
      await expect(engine.createPlan(target.id, 'dns', 'person', undefined, { bindingId, action: 'connect' }))
        .rejects.toMatchObject({ code: 'not_found', message: m.srv_publish_binding_not_found(), details: { bindingId } });
    }
    // A dns plan names its binding.
    await expect(engine.createPlan(target.id, 'dns', 'person')).rejects.toMatchObject({ code: 'not_found' });
    expect(store.plansFor(target.id, ['awaiting_approval'])).toEqual([]);
    expect(publishEvents()).toHaveLength(events);
  });

  it('a binding the store does not have may come from bindingFor, the dependency the service wires', async () => {
    draftsDomainSteps();
    const binding = aBinding();
    const asked: string[] = [];
    const wired = makeEngine({ bindingFor: (id) => (asked.push(id), id === 'given' ? { ...binding, id: 'given' } : null) });

    const plan = await wired.createPlan(target.id, 'dns', 'person', undefined, { bindingId: 'given', action: 'records' });

    // Asked before the plan is made, and again for the binding as it is once the analysis is in.
    expect(new Set(asked)).toEqual(new Set(['given']));
    expect(dnsSubjectOf(plan.steps)).toEqual({ bindingId: 'given', host: 'shop.example.com', action: 'records' });
  });

  it('a new plan supersedes only the waiting plans of its kind, and a dns plan only those of its binding (Ruling 10)', async () => {
    draftsDomainSteps();
    const shop = aBinding();
    const blog = aBinding({ host: 'blog.example.com' });
    const stateOf = (plan: DeploymentPlan) => store.plan(plan.id)?.state;
    const dnsPlan = (binding: DomainBinding, action: 'connect' | 'records' = 'connect') =>
      engine.createPlan(target.id, 'dns', 'person', undefined, { bindingId: binding.id, action });

    const publishPlan = await engine.createPlan(target.id, 'publish', 'person');
    const shopConnect = await dnsPlan(shop);
    const blogConnect = await dnsPlan(blog);

    // A domain plan never replaces the publish plan the person may be reviewing, nor one of another domain.
    expect([stateOf(publishPlan), stateOf(shopConnect), stateOf(blogConnect)]).toEqual(['awaiting_approval', 'awaiting_approval', 'awaiting_approval']);

    const shopRecords = await dnsPlan(shop, 'records');
    expect([stateOf(shopConnect), stateOf(shopRecords), stateOf(blogConnect)]).toEqual(['superseded', 'awaiting_approval', 'awaiting_approval']);

    // Nor does a publish plan replace a domain's, or a rollback plan a publish plan.
    const newerPublish = await engine.createPlan(target.id, 'publish', 'person');
    expect([stateOf(publishPlan), stateOf(newerPublish), stateOf(shopRecords), stateOf(blogConnect)])
      .toEqual(['superseded', 'awaiting_approval', 'awaiting_approval', 'awaiting_approval']);
    const rollbackPlan = await engine.createPlan(target.id, 'rollback', 'person');
    expect([stateOf(newerPublish), stateOf(rollbackPlan)]).toEqual(['awaiting_approval', 'awaiting_approval']);
    expect(refusal(() => engine.approve(shopConnect.id, shopConnect.planHash, 'person'))).toMatchObject({ details: { reason: 'plan_changed' } });
  });

  it('a blocked dns plan, which has no steps, still replaces the older waiting plans of its binding, and only those (Ruling 12)', async () => {
    draftsDomainSteps();
    const shop = aBinding();
    const blog = aBinding({ host: 'blog.example.com' });
    const stateOf = (plan: DeploymentPlan) => store.plan(plan.id)?.state;
    const publishPlan = await engine.createPlan(target.id, 'publish', 'person');
    const shopConnect = await engine.createPlan(target.id, 'dns', 'person', undefined, { bindingId: shop.id, action: 'connect' });
    const blogConnect = await engine.createPlan(target.id, 'dns', 'person', undefined, { bindingId: blog.id, action: 'connect' });
    const drafting = fake.plan.bind(fake);
    fake.plan = async (input) => ({ ...(await drafting(input)), steps: [], blockers: [{ code: 'vercel_signed_out' }] });

    const blocked = await engine.createPlan(target.id, 'dns', 'person', undefined, { bindingId: shop.id, action: 'records' });

    expect(blocked.steps).toEqual([]);
    expect([stateOf(publishPlan), stateOf(shopConnect), stateOf(blocked), stateOf(blogConnect)])
      .toEqual(['awaiting_approval', 'superseded', 'awaiting_approval', 'awaiting_approval']);
  });

  it('a rule weighs a publish plan against the last publish plan that ran: a dns run in between changes nothing (Ruling 12)', async () => {
    const price: CostLine = { kind: 'fixed', item: 'vercel_pro', amount: 20, currency: 'USD', period: 'month', source: 'test', fetchedAt: '2026-10-22T10:00:00.000Z' };
    const warned = { code: 'vercel_project_exists', params: { name: 'shop' } };
    const drafting = fake.plan.bind(fake);
    fake.plan = async (input) => {
      const made = await drafting(input);
      return input.kind === 'dns' ? { ...made, steps: structuredClone(DNS_STEPS) } : { ...made, cost: [price], warnings: [warned] };
    };
    const binding = aBinding();
    // The person approved and ran a publish that costs 20 USD a month and showed the warning.
    script();
    await publish();
    const rule = aRule(target);
    expect(engine.coveringRuleOf((await engine.createPlan(target.id, 'publish', 'person')).id)).toBe(rule.id);

    // A domain plan runs: no cost, no warning.
    const dnsPlan = await engine.createPlan(target.id, 'dns', 'person', undefined, { bindingId: binding.id, action: 'connect' });
    engine.approve(dnsPlan.id, dnsPlan.planHash, 'person');
    fake.script['fake.domain_add'] = [ok];
    fake.script['fake.domain_records'] = [ok];
    expect((await engine.settled(engine.start(dnsPlan.id, dnsPlan.planHash, 'person').id)).state).toBe('succeeded');

    // The next publish costs what the last publish did, and its warning was seen: the rule still covers it.
    expect(engine.coveringRuleOf((await engine.createPlan(target.id, 'publish', 'person')).id)).toBe(rule.id);
  });

  it('tells onSettled about each run that ends, with its plan, inside the transaction that ends it', async () => {
    draftsDomainSteps();
    const binding = aBinding();
    const seen: Array<{ state: string; kind: string; inTransaction: boolean; stored: string | undefined; event: unknown }> = [];
    const wired = makeEngine({
      onSettled: (run, plan) => seen.push({
        state: run.state, kind: plan.kind, inTransaction: rt.db.isTransaction, stored: store.run(run.id)?.state,
        event: publishEvents().at(-1)?.payload,
      }),
    });
    const plan = await wired.createPlan(target.id, 'dns', 'person', undefined, { bindingId: binding.id, action: 'connect' });
    wired.approve(plan.id, plan.planHash, 'person');
    fake.script['fake.domain_add'] = [ok];
    fake.script['fake.domain_records'] = [failed('provider_unavailable', false)];

    const run = wired.start(plan.id, plan.planHash, 'person');
    await wired.settled(run.id);

    expect(seen).toEqual([{ state: 'failed', kind: 'dns', inTransaction: true, stored: 'failed', event: { runId: run.id, targetId: target.id, state: 'failed' } }]);
  });

  it('a settle hook that throws is undone with what it wrote, and the run still ends', async () => {
    draftsDomainSteps();
    const binding = aBinding();
    const live: string[] = [];
    const off = rt.events.subscribe((event) => live.push(event.type));
    const wired = makeEngine({
      onSettled: () => {
        rt.events.append({ projectId, type: 'hook.wrote', payload: {}, actor: 'x' });
        throw new Error('the hook broke');
      },
    });
    const plan = await wired.createPlan(target.id, 'dns', 'person', undefined, { bindingId: binding.id, action: 'connect' });
    wired.approve(plan.id, plan.planHash, 'person');
    fake.script['fake.domain_add'] = [ok];
    fake.script['fake.domain_records'] = [ok];

    const run = wired.start(plan.id, plan.planHash, 'person');
    const done = await wired.settled(run.id);
    off();

    expect(done.state).toBe('succeeded');
    expect(store.run(run.id)?.state).toBe('succeeded');
    expect(store.activeRunFor(target.id)).toBeNull();
    expect(rt.events.readAfter({ limit: 5000 }).map((event) => event.type)).not.toContain('hook.wrote');
    expect(live).not.toContain('hook.wrote');
    expect(live).toContain('publish.run_state_changed');
  });

  it('a start while a domain change runs is refused with words about the domain; while a publish runs, about the publish (Ruling 13)', async () => {
    draftsDomainSteps();
    const binding = aBinding();
    const dnsPlan = await engine.createPlan(target.id, 'dns', 'person', undefined, { bindingId: binding.id, action: 'connect' });
    engine.approve(dnsPlan.id, dnsPlan.planHash, 'person');
    const hold = held();
    fake.script['fake.domain_add'] = [hold.entry];
    fake.script['fake.domain_records'] = [ok];
    const domainRun = engine.start(dnsPlan.id, dnsPlan.planHash, 'person');
    await hold.started;
    const publishPlan = await approvedPlan();

    expect(refusal(() => engine.start(publishPlan.id, publishPlan.planHash, 'person')))
      .toMatchObject({ code: 'conflict', message: m.srv_publish_domain_change_running(), details: { reason: 'run_active', kind: 'dns' } });

    hold.finish(ok);
    await engine.settled(domainRun.id);
    const release = held();
    script({ 'fake.release': [release.entry] });
    const publishRun = engine.start(publishPlan.id, publishPlan.planHash, 'person');
    await release.started;
    const second = await engine.createPlan(target.id, 'dns', 'person', undefined, { bindingId: binding.id, action: 'disconnect' });
    engine.approve(second.id, second.planHash, 'person');
    const busy = refusal(() => engine.start(second.id, second.planHash, 'person'));
    expect(busy).toMatchObject({ code: 'conflict', message: m.srv_publish_run_active(), details: { reason: 'run_active' } });
    expect((busy as { details: Record<string, unknown> }).details['kind']).toBeUndefined();
    release.finish(released());
    expect((await engine.settled(publishRun.id)).state).toBe('succeeded');
  });

  it('no standing rule starts a dns plan, even one that changes nothing in DNS: ruleCovers takes publish plans only', async () => {
    draftsDomainSteps();
    const binding = aBinding();
    const rule = aRule(target);
    const publishPlan = await engine.createPlan(target.id, 'publish', 'person');
    expect(engine.coveringRuleOf(publishPlan.id)).toBe(rule.id);

    const plan = await engine.createPlan(target.id, 'dns', 'person', undefined, { bindingId: binding.id, action: 'connect' });

    expect(plan.dnsDiff).toEqual([]);
    expect(plan.steps.every((step) => step.effect !== 'dns')).toBe(true);
    expect(engine.coveringRuleOf(plan.id)).toBeNull();
    expect(refusal(() => engine.start(plan.id, plan.planHash, 'person'))).toMatchObject({ code: 'conflict', details: { reason: 'not_approved' } });
    expect(store.activeRunFor(target.id)).toBeNull();

    // The person's approval starts it.
    engine.approve(plan.id, plan.planHash, 'person');
    fake.script['fake.domain_add'] = [{ state: 'succeeded', output: { attached: ['shop.example.com'], ownership: null } }];
    fake.script['fake.domain_records'] = [ok];
    const run = engine.start(plan.id, plan.planHash, 'person');
    expect((await engine.settled(run.id)).state).toBe('succeeded');
    expect(store.approvalsFor(plan.id).map((approval) => approval.scope)).toEqual(['plan']);
  });
});


describe('SSH operation-policy enforcement through the durable engine', () => {
  it('records verified compensation as rollback and keeps the prior release identity', async () => {
    sshTarget();
    fake.script['ssh.change'] = [released()];
    const first = await approvedPlan();
    expect((await engine.settled(engine.start(first.id, first.planHash, 'owner').id)).state).toBe('succeeded');
    const original = store.liveRelease(target.id)!;
    const input = structuredClone(fake.planSteps[1]!.input) as Record<string, Json>;
    input['payload'] = { compensateTo: 'dpl_1' };
    fake.planSteps.push({ key: 'ssh.verify', kind: 'verify_app', effect: 'remote', retry: 'reconcile', abortable: false, input });
    fake.script = { 'ssh.inspect': [ok], 'ssh.change': [released(2)], 'ssh.verify': [{ state: 'failed', transient: false,
      error: { reason: 'health_check_failed' }, compensatedRelease: { providerReleaseId: 'dpl_1', url: original.url } }] };
    const next = await approvedPlan(); const run = engine.start(next.id, next.planHash, 'owner');
    expect((await engine.settled(run.id)).state).toBe('rolled_back');
    expect(store.liveRelease(target.id)?.id).toBe(original.id);
    expect(store.releases(target.id).find(release => release.providerReleaseId === 'dpl_2')?.state).toBe('failed');
    expect(store.steps(run.id).at(-1)?.checkpoint).toMatchObject({ compensated: true, compensatedReleaseId: 'dpl_1' });
  });

  it('rechecks authority inside a multi-effect step before a second remote mutation', async () => {
    const policy = defaultSshPolicy(); sshTarget(policy);
    fake.script['ssh.change'] = [async ctx => {
      policy.operations['app.publish'] = 'deny'; policy.version += 1; changePolicy(policy);
      ctx.authorize!();
      throw new Error('A revoked step must not reach a second remote effect');
    }];
    const plan = await approvedPlan(); const run = engine.start(plan.id, plan.planHash, 'owner');
    expect((await engine.settled(run.id)).state).toBe('failed');
    expect(store.steps(run.id).at(-1)?.error?.reason).toBe('plan_changed');
  });

  it('keeps an explicit uncertain outcome open for reconciliation even after a release', async () => {
    sshTarget();
    fake.script['ssh.change'] = [released()];
    const input = structuredClone(fake.planSteps[1]!.input);
    fake.planSteps.push({ key: 'ssh.verify', kind: 'verify_app', effect: 'remote', retry: 'reconcile', abortable: false, input });
    fake.script['ssh.verify'] = [{ state: 'outcome_unknown' }];
    const plan = await approvedPlan(); const run = engine.start(plan.id, plan.planHash, 'owner');
    expect((await engine.settled(run.id)).state).toBe('needs_decision');
    expect(store.steps(run.id).at(-1)).toMatchObject({ state: 'outcome_unknown', attempt: 1 });
    expect(fake.applied.filter(step => step.key === 'ssh.verify')).toHaveLength(1);
    expect(store.liveRelease(target.id)?.providerReleaseId).toBe('dpl_1');
  });

  function sshTarget(policy: SshOperationPolicy = defaultSshPolicy(), operations = ['app.publish']): DeploymentTarget {
    target = store.createTarget({ projectId, environment: 'test', component: 'ssh-app', provider: 'ssh_docker', state: 'ready' });
    const connection = { host: 'server.example.test', port: 22, username: sshPrincipal(target.id), fingerprint: `SHA256:${'A'.repeat(43)}`, keyRef: 'ssh-key', targetId: target.id };
    target = store.updateTarget(target.id, { configuration: { ssh: { connection, policy: JSON.parse(JSON.stringify(policy)) as Json, policyConfirmed: true } } });
    fake = new FakeAdapter('ssh_docker');
    const identity = JSON.parse(JSON.stringify(sshIdentityOf(target, connection, policy))) as Json;
    fake.planSteps = [
      { key: 'ssh.inspect', kind: 'preflight', effect: 'none', retry: 'safe', abortable: true, input: { operation: 'server.inspect', operations: ['server.inspect'], sshIdentity: identity, payload: {} } },
      { key: 'ssh.change', kind: 'release', effect: 'remote', retry: 'reconcile', abortable: false, input: { operation: operations[0]!, operations, sshIdentity: identity, payload: {} } },
    ];
    fake.script = { 'ssh.inspect': [ok], 'ssh.change': [ok] };
    engine = makeEngine({ adapters: { ssh_docker: fake } });
    return target;
  }
  function changePolicy(policy: SshOperationPolicy): void {
    const current = store.target(target.id)!;
    const config = current.configuration as Record<string, Json>;
    store.updateTarget(target.id, { configuration: { ...config, ssh: { ...(config['ssh'] as Record<string, Json>), policy: JSON.parse(JSON.stringify(policy)) as Json } } });
  }

  it('rejects unconfirmed permissions before approval or execution even for allow policy', async () => {
    const policy = defaultSshPolicy(); policy.operations['app.publish'] = 'allow';
    sshTarget(policy);
    const plan = await engine.createPlan(target.id, 'publish', 'agent');
    const current = store.target(target.id)!;
    const configuration = current.configuration as Record<string, Json>;
    store.updateTarget(target.id, { configuration: { ...configuration, ssh: { ...(configuration['ssh'] as Record<string, Json>), policyConfirmed: false } } });
    expect(engine.coveringRuleOf(plan.id)).toBeNull();
    expect(refusal(() => engine.approve(plan.id, plan.planHash, 'owner'))).toMatchObject({ details: { reason: 'plan_changed' } });
    expect(refusal(() => engine.start(plan.id, plan.planHash, 'agent'))).toMatchObject({ details: { reason: 'plan_changed' } });
    fake.plan = async () => { throw new Error('unconfirmed planning must not reach the remote adapter'); };
    await expect(engine.createPlan(target.id, 'publish', 'agent')).rejects.toMatchObject({ details: { reason: 'plan_changed' } });
    expect(fake.applied).toHaveLength(0);
  });

  it('requires one plan approval for ask and never treats a generic legacy rule as SSH authority', async () => {
    sshTarget();
    const plan = await engine.createPlan(target.id, 'publish', 'person');
    aRule(target);
    expect(engine.coveringRuleOf(plan.id)).toBeNull();
    expect(refusal(() => engine.start(plan.id, plan.planHash, 'agent'))).toMatchObject({ details: { reason: 'not_approved' } });
    engine.approve(plan.id, plan.planHash, 'person');
    const run = engine.start(plan.id, plan.planHash, 'agent');
    expect((await engine.settled(run.id)).state).toBe('succeeded');
  });

  it('requires exact plan approval and recovery even when destructive permission says allow', async () => {
    const policy = defaultSshPolicy(); policy.operations['db.delete'] = 'allow'; policy.backupBeforeMutation = false;
    sshTarget(policy, ['db.delete']);
    fake.planSteps[1]!.effect = 'destructive';
    await expect(engine.createPlan(target.id, 'settings', 'agent')).rejects.toMatchObject({ code: 'requires_approval' });
    const identity = (fake.planSteps[0]!.input as Record<string, Json>)['sshIdentity']!;
    fake.planSteps.splice(1, 0, { key: 'ssh.backup', kind: 'backup', effect: 'remote', retry: 'reconcile', abortable: false, input: { operation: 'db.backup', operations: ['db.backup'], sshIdentity: identity, payload: {} } });
    fake.script['ssh.backup'] = [(ctx) => { ctx.checkpoint({ backupId: 'verified-backup' }); return ok; }];
    const plan = await engine.createPlan(target.id, 'settings', 'agent');
    expect(engine.coveringRuleOf(plan.id)).toBeNull();
    expect(refusal(() => engine.start(plan.id, plan.planHash, 'agent'))).toMatchObject({ details: { reason: 'not_approved' } });
    expect(refusal(() => engine.approve(plan.id, 'another-plan-hash', 'person'))).toBeDefined();
    expect(fake.applied).toEqual([]);
    engine.approve(plan.id, plan.planHash, 'person');
    const run = engine.start(plan.id, plan.planHash, 'agent');
    expect((await engine.settled(run.id)).state).toBe('succeeded');
    expect(fake.applied.map(step => step.key)).toEqual(['ssh.inspect', 'ssh.backup', 'ssh.change']);
    expect(store.approvalsFor(plan.id)).toMatchObject([{ scope: 'plan', planHash: plan.planHash }]);
  });

  it('refuses denied and undeclared operations before creating any executable plan', async () => {
    sshTarget(defaultSshPolicy(), ['db.drop']);
    await expect(engine.createPlan(target.id, 'settings', 'person')).rejects.toMatchObject({ code: 'forbidden', details: { reason: 'permission_denied' } });
    expect(store.plansFor(target.id)).toEqual([]);
    const input = fake.planSteps[1]!.input as Record<string, Json>; input['operations'] = ['shell.exec'];
    await expect(engine.createPlan(target.id, 'settings', 'person')).rejects.toMatchObject({ code: 'forbidden' });
    expect(fake.applied).toEqual([]);
  });

  it('invalidates an old approval even when permissions were loosened', async () => {
    const policy = defaultSshPolicy(); sshTarget(policy);
    const plan = await approvedPlan();
    policy.version += 1; policy.operations['app.publish'] = 'allow'; changePolicy(policy);
    expect(refusal(() => engine.start(plan.id, plan.planHash, 'agent'))).toMatchObject({ details: { reason: 'plan_changed' } });
    expect(fake.applied).toEqual([]);
  });

  it('re-reads policy before every step and stops the next mutation after revocation', async () => {
    const policy = defaultSshPolicy(); policy.operations['app.publish'] = 'allow'; sshTarget(policy);
    const hold = held(); fake.script['ssh.inspect'] = [hold.entry];
    const plan = await engine.createPlan(target.id, 'publish', 'agent'); const run = engine.start(plan.id, plan.planHash, 'agent');
    await hold.started; policy.version += 1; policy.operations['app.publish'] = 'deny'; changePolicy(policy); hold.finish(ok);
    expect((await engine.settled(run.id)).state).toBe('failed');
    expect(fake.applied.map((step) => step.key)).toEqual(['ssh.inspect']);
    expect(store.steps(run.id)[1]!.error?.reason).toBe('plan_changed');
  });

  it('does not repeat or collect a pending operation using a stale policy', async () => {
    const policy = defaultSshPolicy(); policy.operations['app.publish'] = 'allow'; sshTarget(policy);
    fake.script['ssh.change'] = [(ctx) => { ctx.recordOperation('remote-operation'); return { state: 'waiting_user', reason: 'ssh_outcome_unknown' }; }];
    const plan = await engine.createPlan(target.id, 'publish', 'agent'); const run = engine.start(plan.id, plan.planHash, 'agent');
    await engine.settled(run.id); policy.version += 1; changePolicy(policy);
    await expect(engine.decide(run.id, 'ssh.change', 'continue', 'person')).rejects.toMatchObject({ details: { reason: 'plan_changed' } });
    expect(fake.applied.filter((step) => step.key === 'ssh.change')).toHaveLength(1);
  });

  it('requires a planned backup and its verified receipt even for automatic DB mutation', async () => {
    const policy = defaultSshPolicy(); policy.operations['db.delete'] = 'allow'; sshTarget(policy, ['db.delete']);
    await expect(engine.createPlan(target.id, 'settings', 'agent')).rejects.toMatchObject({ code: 'requires_approval' });
    const identity = (fake.planSteps[0]!.input as Record<string, Json>)['sshIdentity']!;
    fake.planSteps.splice(1, 0, { key: 'ssh.backup', kind: 'backup', effect: 'remote', retry: 'reconcile', abortable: false, input: { operation: 'db.backup', operations: ['db.backup'], sshIdentity: identity, payload: {} } });
    fake.script['ssh.backup'] = [ok];
    const plan = await engine.createPlan(target.id, 'settings', 'agent'); engine.approve(plan.id, plan.planHash, 'person'); const run = engine.start(plan.id, plan.planHash, 'agent');
    expect((await engine.settled(run.id)).state).toBe('failed');
    expect(fake.applied.map((step) => step.key)).toEqual(['ssh.inspect', 'ssh.backup']);
    expect(store.steps(run.id).at(-1)!.error?.reason).toBe('permission_denied');
  });

  it('binds the full source hash across crash recovery and the first remote-resource record', async () => {
    const policy = defaultSshPolicy(); policy.operations['app.publish'] = 'allow'; sshTarget(policy);
    fake.script['ssh.inspect'] = [{ state: 'succeeded', remoteResourceId: target.id }];
    const plan = await engine.createPlan(target.id, 'publish', 'agent'); const run = engine.start(plan.id, plan.planHash, 'agent');
    expect((await engine.settled(run.id)).state).toBe('succeeded');
    expect(planHash(plan, store.target(target.id)!)).toBe(plan.planHash);
    const altered = { ...plan, artifactHash: 'changed-artifact' };
    expect(planHash(altered, store.target(target.id)!)).not.toBe(plan.planHash);
  });
});

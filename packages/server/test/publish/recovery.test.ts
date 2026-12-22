import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { groupAlive, runProcess, stopGroup, type RunResult } from '@orqestria/providers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StepContext, StepOutcome } from '../../src/publish/adapters/contract.ts';
import type { ProjectAnalysis } from '../../src/publish/analysis/types.ts';
import { PublishEngine, type PublishEngineDeps } from '../../src/publish/engine.ts';
import { RunLogs } from '../../src/publish/logs.ts';
import { recoveryOf } from '../../src/publish/recovery.ts';
import { PublishStore } from '../../src/publish/store.ts';
import type { DeploymentStep, DeploymentTarget, ErrorReason, PlannedStep } from '../../src/publish/types.ts';
import type { Runtime } from '../../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../helpers.ts';
import { FakeAdapter, type ScriptEntry } from './fakeAdapter.ts';
import { FAKE_CLI, FakeCliKit } from './fakeCli.ts';

/**
 * Runtime A drives a run until its crash hook stops it, as a power cut would. Runtime B then opens
 * the same scratch home with a fresh FakeAdapter, as Orqestria does after a restart, and recovers.
 */

const ok: StepOutcome = { state: 'succeeded' };
const released = (n = 1): StepOutcome => ({ state: 'succeeded', release: { providerReleaseId: `dpl_${n}`, url: `https://shop-${n}.vercel.app` } });
const failed = (reason: ErrorReason, transient: boolean): StepOutcome => ({ state: 'failed', error: { reason }, transient });
const purchase: PlannedStep = { key: 'fake.purchase', kind: 'prepare_resources', effect: 'paid', retry: 'never', abortable: false, input: {} };

let dir: string;
/** The runtime that is open now: A until restart(), then B. */
let rt: Runtime;
let projectId: string;
let target: DeploymentTarget;

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  const repo = await makeRepo(dir);
  projectId = (await rt.projects.register({ repoPath: repo }, 'person')).id;
  target = new PublishStore(rt.db).createTarget({
    projectId, environment: 'test', component: 'app', provider: 'vercel', state: 'ready',
    accountRef: { teamId: 'team_1', teamName: 'Acme' }, remoteResourceId: 'prj_1', region: 'fra1',
  });
});

afterEach(() => {
  rt.close();
  cleanup(dir);
});

interface Side {
  engine: PublishEngine;
  fake: FakeAdapter;
  store: PublishStore;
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

/** An engine on the open runtime, with a FakeAdapter of its own. */
function side(crash?: PublishEngineDeps['crash']): Side {
  const store = new PublishStore(rt.db);
  const fake = new FakeAdapter('vercel');
  const engine = new PublishEngine({
    db: rt.db, events: rt.events, store, adapters: { vercel: fake }, secrets: rt.secrets,
    logs: new RunLogs({ dir: join(dir, 'logs'), events: rt.events }), workRoot: join(dir, 'work'),
    analysisFor: () => anAnalysis(),
    projectRepo: (id) => {
      const project = rt.projects.get(id);
      return { repoPath: project.repoPath, defaultBranch: project.defaultBranch };
    },
    delaysMs: [1, 1, 1],
    pollMs: 1,
    ...(crash ? { crash } : {}),
  });
  return { engine, fake, store };
}

/**
 * Runtime A: starts a run of an approved plan and lets it go until the crash hook stops it the
 * `nth` time it reaches `point` of step `key`.
 */
async function crashAt(
  point: 'before_apply' | 'after_apply', key: string, script: Record<string, ScriptEntry[]>, prepare?: (fake: FakeAdapter) => void, nth = 1,
): Promise<string> {
  let reached = 0;
  const a = side((at, step) => {
    if (at === point && step === key && ++reached === nth) throw new Error('power cut');
  });
  prepare?.(a.fake);
  a.fake.script = script;
  const plan = await a.engine.createPlan(target.id, 'publish', 'person');
  a.engine.approve(plan.id, plan.planHash, 'person');
  const run = a.engine.start(plan.id, plan.planHash, 'person');
  await expect(a.engine.settled(run.id)).rejects.toThrow('power cut');
  return run.id;
}

/** Runtime B on the same scratch home, as after a restart, with a fresh FakeAdapter. */
function restart(): Side {
  rt.close();
  rt = makeRuntime(dir);
  return side();
}

/** Runtime A runs a plan to where its loop stops by itself (no crash). */
async function runUntilItStops(script: Record<string, ScriptEntry[]>): Promise<string> {
  const a = side();
  a.fake.script = script;
  const plan = await a.engine.createPlan(target.id, 'publish', 'person');
  a.engine.approve(plan.id, plan.planHash, 'person');
  const run = a.engine.start(plan.id, plan.planHash, 'person');
  await a.engine.settled(run.id);
  return run.id;
}

function stepStates(store: PublishStore, runId: string): Array<[string, string, number]> {
  return store.steps(runId).map((step) => [step.key, step.state, step.attempt]);
}

function publishEvents() {
  return rt.events.readAfter({ limit: 5000 }).filter((event) => event.type.startsWith('publish.'));
}

describe('recover', () => {
  it('a safe step interrupted before apply runs again', async () => {
    const runId = await crashAt('before_apply', 'fake.build', { 'fake.preflight': [ok] });
    const b = restart();
    expect(b.store.steps(runId)[1]).toMatchObject({ state: 'running', attempt: 1 });
    b.fake.script = { 'fake.build': [ok], 'fake.release': [released()], 'fake.verify': [ok] };

    expect(await b.engine.recover()).toEqual({ resumed: 1, needsDecision: 0 });
    const done = await b.engine.settled(runId);

    expect(done.state).toBe('succeeded');
    expect(b.fake.applied).toEqual([{ key: 'fake.build', attempt: 2 }, { key: 'fake.release', attempt: 1 }, { key: 'fake.verify', attempt: 1 }]);
    expect(b.store.steps(runId)[1]).toMatchObject({ state: 'succeeded', attempt: 2, idempotencyKey: `${runId}:fake.build:2` });
  });

  it('a safe step that failed while its run still ran gets a new attempt', async () => {
    // A transient failure, recorded; the wait before the retry was cut short.
    const runId = await crashAt('after_apply', 'fake.build', { 'fake.preflight': [ok], 'fake.build': [failed('network', true)] });
    const b = restart();
    expect(b.store.steps(runId)[1]).toMatchObject({ state: 'failed', attempt: 1 });
    b.fake.script = { 'fake.build': [ok], 'fake.release': [released()], 'fake.verify': [ok] };

    expect(await b.engine.recover()).toEqual({ resumed: 1, needsDecision: 0 });

    expect((await b.engine.settled(runId)).state).toBe('succeeded');
    expect(b.fake.applied.filter((call) => call.key === 'fake.build')).toEqual([{ key: 'fake.build', attempt: 2 }]);
    expect(b.store.steps(runId)[1]).toMatchObject({ state: 'succeeded', attempt: 2, error: null });
  });

  it('a safe step that failed permanently is not tried again after a restart', async () => {
    const runId = await crashAt('after_apply', 'fake.build', { 'fake.preflight': [ok], 'fake.build': [failed('permission_denied', false)] });
    const b = restart();

    expect(await b.engine.recover()).toEqual({ resumed: 0, needsDecision: 0 });

    expect(b.fake.applied).toEqual([]);
    expect(b.store.steps(runId)[1]).toMatchObject({ state: 'failed', attempt: 1, error: { reason: 'permission_denied', transient: false } });
    expect(b.store.run(runId)?.state).toBe('failed');
  });

  it('the attempt budget counts the attempts made before the restart', async () => {
    const runId = await crashAt('after_apply', 'fake.build', {
      'fake.preflight': [ok],
      'fake.build': [failed('network', true), failed('network', true), failed('network', true)],
    }, undefined, 3);
    const b = restart();
    expect(b.store.steps(runId)[1]).toMatchObject({ state: 'failed', attempt: 3 });
    b.fake.script = { 'fake.build': [failed('network', true), ok] };

    expect(await b.engine.recover()).toEqual({ resumed: 1, needsDecision: 0 });

    // Four attempts in all (one more than the three retry waits): only attempt 4 is left after the restart.
    expect((await b.engine.settled(runId)).state).toBe('failed');
    expect(b.fake.applied).toEqual([{ key: 'fake.build', attempt: 4 }]);
    expect(b.store.steps(runId)[1]).toMatchObject({ state: 'failed', attempt: 4, error: { reason: 'network', transient: true } });
  });

  it('a reconcile step interrupted after the provider accepted it is not applied again', async () => {
    const runId = await crashAt('after_apply', 'fake.release', {
      'fake.preflight': [ok],
      'fake.build': [ok],
      'fake.release': [(ctx) => {
        ctx.recordOperation('dpl_1');
        return failed('network', true); // the connection dropped after the provider took the deploy
      }],
    });
    const b = restart();
    // The attempt that recorded the id is kept with it, so runtime B knows the id is the attempt's own.
    expect(b.store.steps(runId)[2]).toMatchObject({ state: 'failed', attempt: 1, providerOperationId: 'dpl_1', operationAttempt: 1, error: { transient: true } });
    b.fake.operations['dpl_1'] = 'succeeded';
    let collected: StepContext | undefined;
    b.fake.script = {
      'fake.release': [(ctx) => {
        collected = ctx;
        return released(1);
      }],
      'fake.verify': [ok],
    };

    expect(await b.engine.recover()).toEqual({ resumed: 1, needsDecision: 0 });
    const done = await b.engine.settled(runId);

    expect(done.state).toBe('succeeded');
    expect(b.fake.inspected).toEqual([{ key: 'fake.release', by: 'dpl_1' }]);
    // No new attempt and no new provider action: the one call collects the deploy the provider has.
    expect(b.fake.applied.filter((call) => call.key === 'fake.release')).toEqual([{ key: 'fake.release', attempt: 1 }]);
    expect(collected?.step).toMatchObject({ attempt: 1, idempotencyKey: `${runId}:fake.release:1`, providerOperationId: 'dpl_1' });
    expect(b.store.steps(runId)[2]).toMatchObject({ state: 'succeeded', attempt: 1, error: null });
    expect(b.store.liveRelease(target.id)).toMatchObject({ runId, providerReleaseId: 'dpl_1', url: 'https://shop-1.vercel.app', state: 'live' });
    expect(done.releaseId).toBe(b.store.liveRelease(target.id)?.id);
  });

  it('a CLI a stopped process left running is stopped before the provider is asked', async () => {
    // The fake CLI with a sleep: a `deploy` that keeps running in its own process group after the server died.
    const kit = new FakeCliKit(join(dir, 'fake-cli'), [{ argv: ['deploy'], stdoutText: 'uploading\n', hang: true }]);
    let child: Promise<RunResult> | undefined;
    let pgid = 0;
    const runId = await crashAt('after_apply', 'fake.release', {
      'fake.preflight': [ok],
      'fake.build': [ok],
      'fake.release': [async (ctx) => {
        pgid = await new Promise<number>((spawned) => {
          child = runProcess(process.execPath, [FAKE_CLI, 'deploy'], {
            cwd: dir, timeoutMs: 60_000, env: kit.env(),
            onSpawn: (id) => {
              ctx.recordProcess(id);
              spawned(id);
            },
          });
        });
        return failed('network', true); // the server lost the CLI before it printed an id
      }],
    });
    expect(groupAlive(pgid)).toBe(true);
    const b = restart();
    const aliveWhenAsked: boolean[] = [];
    Object.defineProperty(b.fake.operations, `${runId}:fake.release:1`, {
      enumerable: true,
      get: () => {
        aliveWhenAsked.push(groupAlive(pgid));
        return 'succeeded';
      },
    });
    b.fake.script = { 'fake.verify': [ok] };

    expect(await b.engine.recover()).toEqual({ resumed: 1, needsDecision: 0 });
    expect((await b.engine.settled(runId)).state).toBe('succeeded');

    // The orphan was gone before Vercel was asked: it could not create a deployment after the lookup.
    expect(aliveWhenAsked).toEqual([false]);
    expect(groupAlive(pgid)).toBe(false);
    expect((await child)?.signal).not.toBeNull();
  });

  it('a recorded process id that now belongs to another process is left alone', async () => {
    const kit = new FakeCliKit(join(dir, 'fake-cli'), [{ argv: ['deploy'], stdoutText: 'uploading\n', hang: true }]);
    let child: Promise<RunResult> | undefined;
    let pgid = 0;
    const runId = await crashAt('after_apply', 'fake.release', {
      'fake.preflight': [ok],
      'fake.build': [ok],
      'fake.release': [async (ctx) => {
        pgid = await new Promise<number>((spawned) => {
          child = runProcess(process.execPath, [FAKE_CLI, 'deploy'], { cwd: dir, timeoutMs: 60_000, env: kit.env(), onSpawn: spawned });
        });
        return failed('network', true);
      }],
    });
    // The id was recorded a minute before this process started: a pid used again is not the step's CLI.
    new PublishStore(rt.db).recordProcess(runId, 'fake.release', pgid, new Date(Date.now() - 60_000).toISOString());
    const b = restart();
    b.fake.operations[`${runId}:fake.release:1`] = 'succeeded';
    b.fake.script = { 'fake.verify': [ok] };

    await b.engine.recover();
    await b.engine.settled(runId);

    expect(groupAlive(pgid)).toBe(true);
    expect(await stopGroup(pgid)).toBe(true);
    await child;
  });

  it('a reconcile step whose operation the provider says failed gets a new attempt', async () => {
    const runId = await crashAt('after_apply', 'fake.release', {
      'fake.preflight': [ok],
      'fake.build': [ok],
      'fake.release': [(ctx) => {
        ctx.recordOperation('dpl_1');
        return failed('network', true);
      }],
    });
    const b = restart();
    b.fake.operations['dpl_1'] = 'failed'; // nothing was created: acting again creates nothing twice
    b.fake.script = { 'fake.release': [released(2)], 'fake.verify': [ok] };

    expect(await b.engine.recover()).toEqual({ resumed: 1, needsDecision: 0 });

    expect((await b.engine.settled(runId)).state).toBe('succeeded');
    expect(b.fake.inspected).toEqual([{ key: 'fake.release', by: 'dpl_1' }]);
    expect(b.fake.applied.filter((call) => call.key === 'fake.release')).toEqual([{ key: 'fake.release', attempt: 2 }]);
    expect(b.store.liveRelease(target.id)?.providerReleaseId).toBe('dpl_2');
  });

  it('a reconcile step still running at the provider is polled by its key, never restarted', async () => {
    const runId = await crashAt('before_apply', 'fake.release', { 'fake.preflight': [ok], 'fake.build': [ok] });
    const b = restart();
    let asks = 0;
    Object.defineProperty(b.fake.operations, `${runId}:fake.release:1`, { enumerable: true, get: () => (++asks < 2 ? 'running' : 'succeeded') });
    b.fake.script = { 'fake.verify': [ok] };

    expect(await b.engine.recover()).toEqual({ resumed: 1, needsDecision: 0 });

    expect((await b.engine.settled(runId)).state).toBe('succeeded');
    expect(b.fake.inspected).toEqual([1, 2].map(() => ({ key: 'fake.release', by: `${runId}:fake.release:1` })));
    // No operation id of the attempt, so nothing to collect: the step is done without a call.
    expect(b.fake.applied).toEqual([{ key: 'fake.verify', attempt: 1 }]);
    expect(publishEvents().filter((event) => event.payload['key'] === 'fake.release').map((event) => event.payload['state'])).toEqual(
      ['running', 'waiting_provider', 'succeeded'],
    );
  });

  it('a run cancelled while recovery asks the provider is not driven', async () => {
    const runId = await crashAt('before_apply', 'fake.release', { 'fake.preflight': [ok], 'fake.build': [ok] });
    const b = restart();
    Object.defineProperty(b.fake.operations, `${runId}:fake.release:1`, {
      enumerable: true,
      get: () => {
        b.engine.cancel(runId, 'person'); // the person stops it while the provider is asked
        return 'succeeded';
      },
    });

    expect(await b.engine.recover()).toEqual({ resumed: 0, needsDecision: 0 });

    expect(b.store.run(runId)?.state).toBe('cancelled');
    expect(b.fake.applied).toEqual([]);
    expect(await b.engine.settled(runId)).toMatchObject({ state: 'cancelled' });
  });

  it('a reconcile step with an unknown outcome waits for a decision', async () => {
    const runId = await crashAt('before_apply', 'fake.release', { 'fake.preflight': [ok], 'fake.build': [ok] });
    const b = restart();
    b.fake.operations[`${runId}:fake.release:1`] = 'unknown';

    expect(await b.engine.recover()).toEqual({ resumed: 0, needsDecision: 1 });

    expect(b.store.run(runId)?.state).toBe('needs_decision');
    expect(stepStates(b.store, runId)).toEqual([
      ['fake.preflight', 'succeeded', 1], ['fake.build', 'succeeded', 1], ['fake.release', 'outcome_unknown', 1], ['fake.verify', 'pending', 0],
    ]);
    // Nothing recorded an operation, so the provider was asked by the attempt's idempotency key.
    expect(b.fake.inspected).toEqual([{ key: 'fake.release', by: `${runId}:fake.release:1` }]);
    expect(b.fake.applied).toEqual([]);
    expect(publishEvents().slice(-2).map((event) => [event.type, event.payload['state']])).toEqual([
      ['publish.step_state_changed', 'outcome_unknown'], ['publish.run_state_changed', 'needs_decision'],
    ]);
  });

  it('an operation id an earlier attempt recorded is not looked up for the attempt that was cut off', async () => {
    const runId = await crashAt('before_apply', 'fake.release', {
      'fake.preflight': [ok],
      'fake.build': [ok],
      'fake.release': [(ctx) => {
        ctx.recordOperation('dpl_1');
        return failed('network', true);
      }],
    }, (fake) => {
      fake.operations['dpl_1'] = 'failed'; // so attempt 2 starts, and the crash hits before its apply
    }, 2);
    const b = restart();
    expect(b.store.steps(runId)[2]).toMatchObject({ state: 'running', attempt: 2, providerOperationId: 'dpl_1' });
    b.fake.operations['dpl_1'] = 'succeeded'; // attempt 1's deploy; it says nothing about attempt 2
    b.fake.operations[`${runId}:fake.release:2`] = 'unknown';

    expect(await b.engine.recover()).toEqual({ resumed: 0, needsDecision: 1 });

    expect(b.fake.inspected).toEqual([{ key: 'fake.release', by: `${runId}:fake.release:2` }]);
    expect(b.fake.applied).toEqual([]);
    expect(b.store.steps(runId)[2]).toMatchObject({ state: 'outcome_unknown', attempt: 2 });
  });

  it('a never step is never called again', async () => {
    const runId = await crashAt('before_apply', 'fake.purchase', {}, (fake) => {
      fake.planSteps = [purchase, ...fake.planSteps];
    });
    const b = restart();
    expect(b.store.steps(runId)[0]).toMatchObject({ key: 'fake.purchase', state: 'running', attempt: 1 });

    expect(await b.engine.recover()).toEqual({ resumed: 0, needsDecision: 1 });

    expect(b.fake.applied).toEqual([]);
    expect(b.fake.inspected).toEqual([]);
    expect(b.store.steps(runId)[0]?.state).toBe('outcome_unknown');
    expect(b.store.run(runId)?.state).toBe('needs_decision');
  });

  it('a never step that failed transiently waits for a decision after a restart', async () => {
    const runId = await crashAt('after_apply', 'fake.purchase', {
      'fake.purchase': [(ctx) => {
        ctx.recordOperation('order-1');
        return failed('network', true); // the order may have gone through
      }],
    }, (fake) => {
      fake.planSteps = [purchase, ...fake.planSteps];
    });
    const b = restart();
    expect(b.store.steps(runId)[0]).toMatchObject({ state: 'outcome_unknown', error: null });
    expect(b.store.run(runId)?.state).toBe('running'); // the crash came before the run was told

    expect(await b.engine.recover()).toEqual({ resumed: 0, needsDecision: 1 });

    expect(b.fake.applied).toEqual([]);
    expect(b.fake.inspected).toEqual([]);
    expect(b.store.run(runId)?.state).toBe('needs_decision');
  });

  it('a never step that failed permanently stays failed, and its run ends', async () => {
    const runId = await crashAt('after_apply', 'fake.purchase', { 'fake.purchase': [failed('price_increased', false)] }, (fake) => {
      fake.planSteps = [purchase, ...fake.planSteps];
    });
    const b = restart();

    expect(await b.engine.recover()).toEqual({ resumed: 0, needsDecision: 0 });

    expect(b.fake.applied).toEqual([]);
    expect(b.fake.inspected).toEqual([]);
    expect(b.store.steps(runId)[0]).toMatchObject({ state: 'failed', error: { reason: 'price_increased', transient: false } });
    expect(b.store.run(runId)?.state).toBe('failed');
  });

  it('a waiting_provider step resumes polling', async () => {
    const runId = await crashAt('after_apply', 'fake.release', {
      'fake.preflight': [ok],
      'fake.build': [ok],
      'fake.release': [(ctx) => {
        ctx.recordOperation('dpl_1');
        return { state: 'waiting_provider', pollAfterMs: 60_000 };
      }],
    });
    const b = restart();
    expect(b.store.steps(runId)[2]?.state).toBe('waiting_provider');
    let asks = 0;
    Object.defineProperty(b.fake.operations, 'dpl_1', { enumerable: true, get: () => (++asks < 2 ? 'running' : 'succeeded') });
    b.fake.script = { 'fake.release': [released(1)], 'fake.verify': [ok] };

    expect(await b.engine.recover()).toEqual({ resumed: 1, needsDecision: 0 });
    const done = await b.engine.settled(runId);

    expect(done.state).toBe('succeeded');
    expect(b.fake.inspected).toEqual([{ key: 'fake.release', by: 'dpl_1' }, { key: 'fake.release', by: 'dpl_1' }]);
    expect(b.fake.applied.filter((call) => call.key === 'fake.release')).toEqual([{ key: 'fake.release', attempt: 1 }]);
    expect(b.store.liveRelease(target.id)?.providerReleaseId).toBe('dpl_1');
  });

  it('a step waiting for the person stays as it is', async () => {
    const runId = await runUntilItStops({ 'fake.preflight': [ok], 'fake.build': [{ state: 'waiting_user', reason: 'add_value' }] });
    const b = restart();

    expect(await b.engine.recover()).toEqual({ resumed: 0, needsDecision: 0 });

    expect(b.store.run(runId)?.state).toBe('running');
    expect(b.store.steps(runId)[1]?.state).toBe('waiting_user');
    expect(b.fake.applied).toEqual([]);
  });

  it('a run asked to stop before the restart is cancelled without a new attempt', async () => {
    const a = side((point, key) => {
      if (point === 'after_apply' && key === 'fake.preflight') throw new Error('power cut');
    });
    a.fake.script = {
      'fake.preflight': [(ctx) => {
        a.engine.cancel(ctx.runId, 'person');
        return ok;
      }],
    };
    const plan = await a.engine.createPlan(target.id, 'publish', 'person');
    a.engine.approve(plan.id, plan.planHash, 'person');
    const run = a.engine.start(plan.id, plan.planHash, 'person');
    await expect(a.engine.settled(run.id)).rejects.toThrow('power cut');
    const b = restart();
    expect(b.store.run(run.id)?.state).toBe('cancel_requested');

    expect(await b.engine.recover()).toEqual({ resumed: 1, needsDecision: 0 });

    expect((await b.engine.settled(run.id)).state).toBe('cancelled');
    expect(b.fake.applied).toEqual([]);
  });
});

describe('decide', () => {
  it('treat_done is refused when the provider cannot confirm it', async () => {
    const runId = await crashAt('before_apply', 'fake.release', { 'fake.preflight': [ok], 'fake.build': [ok] });
    const b = restart();
    const key = `${runId}:fake.release:1`;
    b.fake.operations[key] = 'unknown';
    await b.engine.recover();
    const events = publishEvents().length;

    await expect(b.engine.decide(runId, 'fake.release', 'treat_done', 'person')).rejects.toMatchObject({
      code: 'conflict', message: m.srv_publish_not_verifiable(), details: { reason: 'not_verifiable' },
    });
    b.fake.operations[key] = 'running';
    await expect(b.engine.decide(runId, 'fake.release', 'treat_done', 'person')).rejects.toMatchObject({ details: { reason: 'not_verifiable' } });

    expect(b.store.steps(runId)[2]?.state).toBe('outcome_unknown');
    expect(b.store.run(runId)?.state).toBe('needs_decision');
    expect(b.fake.applied).toEqual([]);
    expect(publishEvents()).toHaveLength(events);
  });

  it('a run cancelled while a decision asks the provider stays cancelled', async () => {
    const runId = await crashAt('before_apply', 'fake.release', { 'fake.preflight': [ok], 'fake.build': [ok] });
    const b = restart();
    const key = `${runId}:fake.release:1`;
    b.fake.operations[key] = 'unknown';
    await b.engine.recover();
    Object.defineProperty(b.fake.operations, key, {
      enumerable: true,
      get: () => {
        b.engine.cancel(runId, 'person'); // the person stops it while the provider is asked
        return 'succeeded';
      },
    });
    b.fake.script = { 'fake.verify': [ok] };

    const decided = await b.engine.decide(runId, 'fake.release', 'treat_done', 'person');

    expect(decided.state).toBe('cancelled');
    expect((await b.engine.settled(runId)).state).toBe('cancelled');
    expect(b.fake.applied).toEqual([]);
    expect(b.store.steps(runId)[2]?.state).toBe('outcome_unknown');
    expect(publishEvents().filter((event) => event.type === 'publish.run_state_changed').map((event) => event.payload['state']).slice(-2)).toEqual(
      ['needs_decision', 'cancelled'],
    );
  });

  it('treat_done on an operation the provider confirms goes on without calling the step again', async () => {
    const runId = await crashAt('before_apply', 'fake.purchase', {}, (fake) => {
      fake.planSteps = [purchase, ...fake.planSteps];
    });
    const b = restart();
    await b.engine.recover();
    b.fake.operations[`${runId}:fake.purchase:1`] = 'succeeded';
    b.fake.script = { 'fake.preflight': [ok], 'fake.build': [ok], 'fake.release': [released()], 'fake.verify': [ok] };

    const decided = await b.engine.decide(runId, 'fake.purchase', 'treat_done', 'person');

    expect(decided.state).toBe('running');
    expect((await b.engine.settled(runId)).state).toBe('succeeded');
    expect(b.fake.applied.map((call) => call.key)).toEqual(['fake.preflight', 'fake.build', 'fake.release', 'fake.verify']);
    const stateChanges = publishEvents().filter((event) => event.type === 'publish.step_state_changed' || event.type === 'publish.run_state_changed');
    expect(stateChanges.filter((event) => event.actor === 'person').map((event) => [event.type, event.payload['key'] ?? null, event.payload['state']])).toEqual([
      ['publish.run_state_changed', null, 'running'], // the start, in runtime A
      ['publish.step_state_changed', 'fake.purchase', 'succeeded'],
      ['publish.run_state_changed', null, 'running'],
    ]);
  });

  it('check_again continues the run once the provider confirms it, and collects the release', async () => {
    const runId = await crashAt('after_apply', 'fake.release', {
      'fake.preflight': [ok],
      'fake.build': [ok],
      'fake.release': [(ctx) => {
        ctx.recordOperation('dpl_1');
        return { state: 'waiting_provider', pollAfterMs: 1 };
      }],
    });
    const b = restart();
    b.fake.operations['dpl_1'] = 'unknown';
    await b.engine.recover();
    expect((await b.engine.settled(runId)).state).toBe('needs_decision');
    b.fake.operations['dpl_1'] = 'succeeded';
    let collected: StepContext | undefined;
    b.fake.script = {
      'fake.release': [(ctx) => {
        collected = ctx;
        return released(1);
      }],
      'fake.verify': [ok],
    };

    expect((await b.engine.decide(runId, 'fake.release', 'check_again', 'person')).state).toBe('running');
    const done = await b.engine.settled(runId);

    expect(done.state).toBe('succeeded');
    expect(collected?.step).toMatchObject({ attempt: 1, providerOperationId: 'dpl_1' });
    expect(b.store.liveRelease(target.id)).toMatchObject({ providerReleaseId: 'dpl_1', url: 'https://shop-1.vercel.app' });
    expect(publishEvents().filter((event) => event.payload['key'] === 'fake.release').map((event) => [event.payload['state'], event.actor])).toEqual([
      ['running', 'publish'], ['waiting_provider', 'publish'], // runtime A
      ['outcome_unknown', 'publish'], // runtime B's poll
      ['waiting_provider', 'person'], // the decision: confirmed, its result is being collected
      ['succeeded', 'publish'],
    ]);
  });

  it('check_again leaves the decision open while the provider still cannot tell', async () => {
    const runId = await crashAt('before_apply', 'fake.release', { 'fake.preflight': [ok], 'fake.build': [ok] });
    const b = restart();
    b.fake.operations[`${runId}:fake.release:1`] = 'unknown';
    await b.engine.recover();

    const decided = await b.engine.decide(runId, 'fake.release', 'check_again', 'person');

    expect(decided.state).toBe('needs_decision');
    expect(b.store.steps(runId)[2]?.state).toBe('outcome_unknown');
    expect(publishEvents().at(-1)).toMatchObject({ type: 'publish.step_state_changed', actor: 'person', payload: { key: 'fake.release', state: 'outcome_unknown' } });
  });

  it('treat_failed fails the step and the run, and the later steps stay pending', async () => {
    const runId = await crashAt('before_apply', 'fake.purchase', {}, (fake) => {
      fake.planSteps = [purchase, ...fake.planSteps];
    });
    const b = restart();
    await b.engine.recover();

    const decided = await b.engine.decide(runId, 'fake.purchase', 'treat_failed', 'person');

    expect(decided.state).toBe('failed');
    expect(decided.finishedAt).not.toBeNull();
    expect(stepStates(b.store, runId).map(([, state]) => state)).toEqual(['failed', 'pending', 'pending', 'pending', 'pending']);
    expect(b.store.activeRunFor(target.id)).toBeNull();
    expect(b.fake.applied).toEqual([]);
    expect(b.fake.inspected).toEqual([]);
    expect(publishEvents().slice(-2).map((event) => [event.type, event.payload['state'], event.actor])).toEqual([
      ['publish.step_state_changed', 'failed', 'person'], ['publish.run_state_changed', 'failed', 'person'],
    ]);
  });

  it('continue calls a step that waited for the person again, in the same attempt', async () => {
    const runId = await runUntilItStops({ 'fake.preflight': [ok], 'fake.build': [{ state: 'waiting_user', reason: 'add_value' }] });
    const b = restart();
    await b.engine.recover();
    b.fake.script = { 'fake.build': [ok], 'fake.release': [released()], 'fake.verify': [ok] };

    const decided = await b.engine.decide(runId, 'fake.build', 'continue', 'person');

    expect(decided.state).toBe('running');
    expect((await b.engine.settled(runId)).state).toBe('succeeded');
    expect(b.fake.applied.filter((call) => call.key === 'fake.build')).toEqual([{ key: 'fake.build', attempt: 1 }]);
    expect(b.store.steps(runId)[1]).toMatchObject({ state: 'succeeded', attempt: 1, idempotencyKey: `${runId}:fake.build:1` });
    expect(publishEvents().filter((event) => event.payload['key'] === 'fake.build').map((event) => [event.payload['state'], event.actor])).toEqual([
      ['running', 'publish'], ['waiting_user', 'publish'], ['running', 'person'], ['succeeded', 'publish'],
    ]);
  });

  it('a decision that does not fit the step is refused', async () => {
    const runId = await runUntilItStops({ 'fake.preflight': [ok], 'fake.build': [{ state: 'waiting_user', reason: 'add_value' }] });
    const b = restart();

    await expect(b.engine.decide(runId, 'fake.build', 'treat_done', 'person')).rejects.toMatchObject({ code: 'conflict', details: { reason: 'decision_not_open' } });
    await expect(b.engine.decide(runId, 'fake.preflight', 'continue', 'person')).rejects.toMatchObject({ code: 'conflict', details: { reason: 'decision_not_open' } });
    await expect(b.engine.decide(runId, 'fake.nothing', 'continue', 'person')).rejects.toMatchObject({ code: 'not_found' });
    expect(b.fake.applied).toEqual([]);
    expect(b.fake.inspected).toEqual([]);
    expect(b.store.steps(runId)[1]?.state).toBe('waiting_user');
  });
});

describe('recoveryOf', () => {
  const step = (over: Partial<DeploymentStep>): DeploymentStep => ({
    key: 'k', kind: 'release', effect: 'remote', retry: 'reconcile', abortable: false, input: {}, runId: 'run', position: 0,
    state: 'running', attempt: 1, idempotencyKey: 'run:k:1', providerOperationId: null, operationAttempt: null, checkpoint: null,
    error: null, startedAt: null, finishedAt: null, ...over,
  });

  it('a step that failed is in flight only when its failure was transient', () => {
    const transient = { reason: 'network' as const, transient: true };
    const permanent = { reason: 'permission_denied' as const, transient: false };
    expect([
      recoveryOf(step({ state: 'failed', retry: 'never', error: transient })),
      recoveryOf(step({ state: 'failed', retry: 'never', error: permanent })),
      recoveryOf(step({ state: 'failed', retry: 'safe', error: transient })),
      recoveryOf(step({ state: 'failed', retry: 'safe', error: permanent })),
      recoveryOf(step({ state: 'failed', retry: 'reconcile', error: transient })),
      recoveryOf(step({ state: 'failed', retry: 'reconcile', error: { reason: 'plan_changed' } })), // written before transient was kept
    ]).toEqual(['unknown', 'conclude', 'drive', 'conclude', 'ask', 'conclude']);
  });
});

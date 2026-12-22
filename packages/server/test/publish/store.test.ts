import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isUniqueViolation, migrate, openDatabase, type Db } from '../../src/db.ts';
import { migrations } from '../../src/migrations.ts';
import type { DomainFacts } from '../../src/publish/domains/detect.ts';
import { PublishStore, type NewBinding } from '../../src/publish/store.ts';
import {
  ACTIVE_RUN_STATES,
  type DeploymentApproval,
  type DeploymentPlan,
  type DeploymentRelease,
  type DeploymentRule,
  type DeploymentRun,
  type DeploymentStep,
  type DomainBinding,
  type Environment,
  type PlanState,
  type RunState,
  type StepState,
} from '../../src/publish/types.ts';

const AT = '2026-10-21T10:00:00.000Z';
const LATER = '2026-10-21T11:00:00.000Z';
const ALL_RUN_STATES: RunState[] = [
  'running', 'verifying', 'needs_decision', 'succeeded', 'partially_succeeded', 'failed',
  'cancel_requested', 'cancelled', 'rolling_back', 'rolled_back',
];

let db: Db;
let store: PublishStore;
let projectId: string;

beforeEach(() => {
  db = openDatabase(':memory:');
  store = new PublishStore(db);
  projectId = addProject('orqestria');
});

afterEach(() => {
  db.close();
});

function addProject(name: string): string {
  const id = randomUUID();
  db.prepare("INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES (?, ?, ?, 'main', ?, ?)")
    .run(id, name, `/repos/${name}`, AT, AT);
  return id;
}

function aPlan(targetId: string, over: Partial<DeploymentPlan> = {}): DeploymentPlan {
  return {
    id: randomUUID(),
    targetId,
    kind: 'publish',
    sourceRevision: { sha: 'a'.repeat(40), subject: 'Ship it', date: AT, treeHash: 'b'.repeat(40) },
    artifactHash: 'sha256:artifact',
    planHash: 'sha256:plan',
    state: 'awaiting_approval',
    expiresAt: LATER,
    createdAt: AT,
    steps: [
      { key: 'build', kind: 'build', effect: 'none', retry: 'safe', abortable: true, input: { command: ['npm', 'run', 'build'] } },
      { key: 'release', kind: 'release', effect: 'remote', retry: 'reconcile', abortable: false, input: null },
    ],
    resourceDiff: [{ action: 'create', item: 'project', name: 'shop', paid: false }],
    dnsDiff: [{ type: 'CNAME', name: 'www', value: 'cname.vercel-dns.com' }],
    cost: [
      { kind: 'fixed', item: 'Pro plan', amount: 20, currency: 'USD', period: 'month', source: 'vercel.com/pricing', fetchedAt: AT },
      { kind: 'usage_based', item: 'Bandwidth' },
    ],
    quoteRefs: ['quote-1'],
    migrationPlan: { command: ['php', 'artisan', 'migrate'], position: 'before_switch', class: 'backward_compatible' },
    rollbackPlan: { capability: 'code', previousReleaseId: null },
    downtime: 'brief',
    warnings: [{ code: 'free_tier_limit', params: { limit: 100 } }],
    blockers: [],
    ...over,
  };
}

function aRun(planId: string, targetId: string, over: Partial<DeploymentRun> = {}): DeploymentRun {
  return {
    id: randomUUID(),
    planId,
    targetId,
    state: 'running',
    currentStep: null,
    providerOperationIds: {},
    previousReleaseId: null,
    releaseId: null,
    verification: null,
    leftBehind: [],
    notices: [],
    startedAt: AT,
    finishedAt: null,
    ...over,
  };
}

function aStep(runId: string, key: string, position: number, over: Partial<DeploymentStep> = {}): DeploymentStep {
  return {
    runId,
    position,
    key,
    kind: 'build',
    effect: 'none',
    retry: 'safe',
    abortable: true,
    input: null,
    state: 'pending',
    attempt: 0,
    idempotencyKey: null,
    providerOperationId: null,
    operationAttempt: null,
    checkpoint: null,
    error: null,
    startedAt: null,
    finishedAt: null,
    ...over,
  };
}

function aRelease(targetId: string, runId: string, over: Partial<DeploymentRelease> = {}): DeploymentRelease {
  return { id: randomUUID(), targetId, runId, revision: 'a'.repeat(40), providerReleaseId: null, url: null, state: 'live', createdAt: AT, ...over };
}

/** A target with a plan to hang runs on. */
function seed(component = 'app', environment: Environment = 'test') {
  const target = store.createTarget({ projectId, environment, component, provider: 'vercel' });
  const plan = aPlan(target.id);
  store.insertPlan(plan);
  return { target, plan };
}

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('targets', () => {
  it('a second non-archived target for the same project, environment and component is refused', () => {
    const first = store.createTarget({ projectId, environment: 'test', component: 'app', provider: 'vercel' });
    const same = { projectId, environment: 'test', component: 'app', provider: 'sftp' } as const;

    expect(isUniqueViolation(thrown(() => store.createTarget(same)))).toBe(true);
    // Another environment, another component and another project each have their own slot.
    expect(() => store.createTarget({ ...same, environment: 'live' })).not.toThrow();
    expect(() => store.createTarget({ ...same, component: 'api' })).not.toThrow();
    expect(() => store.createTarget({ ...same, projectId: addProject('other') })).not.toThrow();

    store.updateTarget(first.id, { state: 'archived' });
    const second = store.createTarget(same);
    expect(store.targetFor(projectId, 'test', 'app')?.id).toBe(second.id);

    // Archived targets pile up without blocking anything, and one that comes back to life still counts.
    store.updateTarget(second.id, { state: 'archived' });
    const third = store.createTarget(same);
    expect(store.targetFor(projectId, 'test', 'app')?.id).toBe(third.id);
    expect(isUniqueViolation(thrown(() => store.updateTarget(first.id, { state: 'draft' })))).toBe(true);
  });

  it('finds a target by id, by slot and by project', () => {
    const app = store.createTarget({ projectId, environment: 'test', component: 'app', provider: 'vercel' });
    const live = store.createTarget({ projectId, environment: 'live', component: 'app', provider: 'ssh_docker' });
    const foreign = store.createTarget({ projectId: addProject('other'), environment: 'test', component: 'app', provider: 'vercel' });

    expect(store.target(app.id)).toEqual(app);
    expect(store.target('missing')).toBeNull();
    expect(store.targetFor(projectId, 'live', 'app')).toEqual(live);
    expect(store.targetFor(projectId, 'live', 'api')).toBeNull();
    expect(store.targetsOf(projectId).map((t) => t.id)).toEqual([app.id, live.id]);
    expect(store.targetsOf(foreign.projectId).map((t) => t.id)).toEqual([foreign.id]);
  });

  it('starts a target as an empty draft and changes only the fields a patch names', () => {
    const created = store.createTarget({ projectId, environment: 'test', component: 'app', provider: 'vercel' });
    expect(created).toMatchObject({
      state: 'draft', accountRef: null, remoteResourceId: null, region: null, configuration: {}, secretRefs: {},
      capabilitySnapshot: null, wizard: { version: 1, answers: {}, history: [], current: null }, analysisId: null,
    });

    const updated = store.updateTarget(created.id, { state: 'ready', region: 'fra1', remoteResourceId: 'prj_1' });
    expect(updated).toMatchObject({ state: 'ready', region: 'fra1', remoteResourceId: 'prj_1', provider: 'vercel' });
    expect(updated.createdAt).toBe(created.createdAt);
    expect(updated.updatedAt >= created.updatedAt).toBe(true);

    // null clears a nullable column, undefined leaves it alone.
    expect(store.updateTarget(created.id, { region: null, state: undefined })).toMatchObject({ region: null, state: 'ready', remoteResourceId: 'prj_1' });
    expect(() => store.updateTarget('missing', { state: 'ready' })).toThrow();
  });

  it('round-trips JSON columns', () => {
    const analysis = store.saveAnalysis({ projectId, commitSha: 'c'.repeat(40), state: 'done', result: { framework: 'next' } });
    const configuration = { build: { command: ['npm', 'run', 'build'], env: { NODE_ENV: 'production' } }, regions: ['fra1', 'ams1'], port: 3000, flag: false, nothing: null };
    const secretRefs = { STRIPE_KEY: 'file:secrets/test/STRIPE_KEY', DATABASE_URL: 'file:secrets/test/DATABASE_URL' };
    const wizard = { version: 3, answers: { provider: 'vercel', domain: { name: 'shop.example', www: true }, tags: ['a', 'b'] }, history: ['provider', 'domain'], current: 'review' };
    const accountRef = { id: 'team_1', kind: 'team', scopes: ['deploy'] };
    const capabilitySnapshot = { rollback: 'code', maxUploadMb: 100, notes: [null, 'x'] };

    const created = store.createTarget({
      projectId, environment: 'live', component: 'app', provider: 'do_app', state: 'needs_input',
      accountRef, remoteResourceId: 'app-1', region: 'fra', configuration, secretRefs, capabilitySnapshot, wizard, analysisId: analysis.id,
    });

    expect(created).toMatchObject({ configuration, secretRefs, wizard, accountRef, capabilitySnapshot, analysisId: analysis.id });
    expect(store.target(created.id)).toEqual(created);
    expect(store.targetFor(projectId, 'live', 'app')).toEqual(created);
    expect(store.targetsOf(projectId)).toEqual([created]);

    const nextWizard = { ...wizard, version: 4, current: null };
    const patched = store.updateTarget(created.id, { configuration: {}, secretRefs: {}, wizard: nextWizard, accountRef: null });
    expect(patched).toMatchObject({ configuration: {}, secretRefs: {}, wizard: nextWizard, accountRef: null, capabilitySnapshot });
    expect(store.target(created.id)).toEqual(patched);
  });

  it('refuses a target for a project that does not exist', () => {
    const error = thrown(() => store.createTarget({ projectId: 'nope', environment: 'test', component: 'app', provider: 'vercel' }));
    expect(String(error)).toMatch(/FOREIGN KEY/);
  });
});

describe('analyses', () => {
  it('keeps one analysis per project and commit and updates it in place', () => {
    const sha = 'd'.repeat(40);
    const running = store.saveAnalysis({ projectId, commitSha: sha, state: 'running', result: null });
    expect(running).toMatchObject({ projectId, commitSha: sha, state: 'running', result: null });

    const done = store.saveAnalysis({ projectId, commitSha: sha, state: 'done', result: { kind: 'static', files: ['index.html'] } });
    expect(done.id).toBe(running.id);
    expect(done).toMatchObject({ state: 'done', result: { kind: 'static', files: ['index.html'] }, createdAt: running.createdAt });

    expect(store.analysis(done.id)).toEqual(done);
    expect(store.analysisFor(projectId, sha)).toEqual(done);
    expect(store.analysisFor(projectId, 'e'.repeat(40))).toBeNull();
    expect(store.analysisFor(addProject('other'), sha)).toBeNull();
    expect(store.analysis('missing')).toBeNull();
  });
});

describe('plans and approvals', () => {
  it('round-trips a plan with every field and changes its state', () => {
    const { target } = seed();
    const plan = aPlan(target.id, { kind: 'dns', migrationPlan: null, rollbackPlan: { capability: 'files_limited', previousReleaseId: 'rel-1' }, downtime: 'unknown', blockers: [{ code: 'missing_secret', params: { name: 'KEY' } }] });
    store.insertPlan(plan);

    expect(store.plan(plan.id)).toEqual(plan);
    expect(store.plan('missing')).toBeNull();

    const states: PlanState[] = ['approved', 'used', 'superseded', 'expired'];
    for (const state of states) expect(store.setPlanState(plan.id, state)).toEqual({ ...plan, state });
    expect(() => store.setPlanState('missing', 'used')).toThrow();
  });

  it('lists the plans of a target newest first, all of them or those in the states asked for', () => {
    const { target, plan: oldest } = seed();
    const used = aPlan(target.id, { state: 'used', createdAt: LATER });
    const newest = aPlan(target.id, { createdAt: '2026-10-21T12:00:00.000Z' });
    const otherTarget = store.createTarget({ projectId, environment: 'live', component: 'app', provider: 'vercel' });
    store.insertPlan(newest);
    store.insertPlan(used);
    store.insertPlan(aPlan(otherTarget.id));

    expect(store.plansFor(target.id).map((plan) => plan.id)).toEqual([newest.id, used.id, oldest.id]);
    expect(store.plansFor(target.id, ['awaiting_approval']).map((plan) => plan.id)).toEqual([newest.id, oldest.id]);
    expect(store.plansFor(target.id, ['used'])).toEqual([used]);
    expect(store.plansFor('missing')).toEqual([]);
  });

  it('keeps the approvals of a plan in the order they were given', () => {
    const { target, plan } = seed();
    const rule: DeploymentRule = {
      id: randomUUID(), projectId, targetId: target.id, environment: 'test', allowed: ['new_release'],
      costLimit: { amount: 10, currency: 'EUR', period: 'month' }, requireTestFirst: true, createdBy: 'person', expiresAt: null, revokedAt: null,
    };
    store.insertRule(rule);
    const byPlan: DeploymentApproval = { id: randomUUID(), planId: plan.id, planHash: plan.planHash, actor: 'person', scope: 'plan', ruleId: null, approvedAt: AT, expiresAt: LATER };
    const byRule: DeploymentApproval = { id: randomUUID(), planId: plan.id, planHash: plan.planHash, actor: 'rule', scope: 'rule', ruleId: rule.id, approvedAt: LATER, expiresAt: LATER };
    store.insertApproval(byRule);
    store.insertApproval(byPlan);

    expect(store.approvalsFor(plan.id)).toEqual([byPlan, byRule]);
    expect(store.approvalsFor('other')).toEqual([]);
    expect(String(thrown(() => store.insertApproval({ ...byPlan, id: randomUUID(), scope: 'everyone' as 'plan' })))).toMatch(/CHECK/);
  });
});

describe('rules', () => {
  it('stores a rule per target, shows revoked ones and revokes once', () => {
    const { target } = seed();
    const other = seed('api').target;
    const rule: DeploymentRule = {
      id: randomUUID(), projectId, targetId: target.id, environment: 'test', allowed: ['new_release'],
      costLimit: { amount: 25.5, currency: 'USD', period: 'month' }, requireTestFirst: false, createdBy: 'person', expiresAt: LATER, revokedAt: null,
    };
    const second = { ...rule, id: randomUUID(), requireTestFirst: true, expiresAt: null };
    store.insertRule(rule);
    store.insertRule(second);
    store.insertRule({ ...rule, id: randomUUID(), targetId: other.id });

    expect(store.rulesFor(target.id)).toEqual([rule, second]);

    expect(store.revokeRule(rule.id, LATER)).toEqual({ ...rule, revokedAt: LATER });
    // A rule that is revoked already keeps its first revocation time.
    expect(store.revokeRule(rule.id, '2030-01-01T00:00:00.000Z').revokedAt).toBe(LATER);
    expect(store.rulesFor(target.id)).toEqual([{ ...rule, revokedAt: LATER }, second]);
    expect(() => store.revokeRule('missing', LATER)).toThrow();
  });

  it('finds a rule by id, revoked or not', () => {
    const { target } = seed();
    const rule: DeploymentRule = {
      id: randomUUID(), projectId, targetId: target.id, environment: 'test', allowed: ['new_release'],
      costLimit: { amount: 0, currency: 'USD', period: 'month' }, requireTestFirst: false, createdBy: 'person', expiresAt: null, revokedAt: null,
    };
    store.insertRule(rule);

    expect(store.rule(rule.id)).toEqual(rule);
    store.revokeRule(rule.id, LATER);
    expect(store.rule(rule.id)).toEqual({ ...rule, revokedAt: LATER });
    expect(store.rule('missing')).toBeNull();
  });
});

describe('runs', () => {
  it('finds the latest run of a target, whatever its state', () => {
    const { target, plan } = seed();
    const other = seed('api');
    expect(store.latestRun(target.id)).toBeNull();

    const first = aRun(plan.id, target.id, { state: 'succeeded', startedAt: AT, finishedAt: AT });
    const second = aRun(plan.id, target.id, { state: 'failed', startedAt: LATER, finishedAt: LATER });
    store.insertRun(second, []);
    store.insertRun(first, []);
    store.insertRun(aRun(other.plan.id, other.target.id, { startedAt: '2030-01-01T00:00:00.000Z' }), []);

    expect(store.latestRun(target.id)).toEqual(second);
    expect(store.latestRun('missing')).toBeNull();
  });

  it('finds the exact plan’s run after a newer plan ran on the same target', () => {
    const target = store.createTarget({ projectId, environment: 'test', provider: 'ssh_docker' });
    const firstPlan = aPlan(target.id);
    const secondPlan = aPlan(target.id);
    store.insertPlan(firstPlan); store.insertPlan(secondPlan);
    const first = aRun(firstPlan.id, target.id, { state: 'succeeded' });
    const second = aRun(secondPlan.id, target.id, { state: 'succeeded', startedAt: LATER });
    store.insertRun(first, []); store.insertRun(second, []);
    expect(store.latestRun(target.id)).toEqual(second);
    expect(store.runForPlan(firstPlan.id)).toEqual(first);
    expect(store.runForPlan(secondPlan.id)).toEqual(second);
    expect(store.runForPlan('missing')).toBeNull();
  });

  it('finds the active and the latest run of the plan kinds asked for, so a domain run is not the publish run (Ruling 13)', () => {
    const { target, plan } = seed();
    const dns = aPlan(target.id, { kind: 'dns' });
    store.insertPlan(dns);
    const published = aRun(plan.id, target.id, { state: 'succeeded', startedAt: AT, finishedAt: AT });
    const domainRun = aRun(dns.id, target.id, { state: 'running', startedAt: LATER });
    store.insertRun(published, []);
    store.insertRun(domainRun, []);

    expect(store.latestRun(target.id)?.id).toBe(domainRun.id);
    expect(store.activeRunFor(target.id)?.id).toBe(domainRun.id);
    expect(store.latestRun(target.id, ['publish', 'rollback'])?.id).toBe(published.id);
    expect(store.activeRunFor(target.id, ['publish', 'rollback'])).toBeNull();
    expect(store.activeRunFor(target.id, ['dns'])?.id).toBe(domainRun.id);
    expect(store.latestRun(target.id, ['dns'])?.id).toBe(domainRun.id);
    expect(store.latestRun(target.id, ['rollback'])).toBeNull();
  });

  it('a second active run for one target is refused', () => {
    for (const state of ACTIVE_RUN_STATES) {
      const { target, plan } = seed(`app-${state}`);
      store.insertRun(aRun(plan.id, target.id, { state }), []);

      for (const second of ACTIVE_RUN_STATES) {
        const error = thrown(() => store.insertRun(aRun(plan.id, target.id, { state: second }), []));
        expect(isUniqueViolation(error), `${state} then ${second}`).toBe(true);
      }
      // Nothing of the refused runs was kept, and an active run of another target is no obstacle.
      expect(store.runsIn(ALL_RUN_STATES).filter((r) => r.targetId === target.id)).toHaveLength(1);
      const { target: elsewhere, plan: elsewherePlan } = seed(`elsewhere-${state}`);
      expect(() => store.insertRun(aRun(elsewherePlan.id, elsewhere.id, { state }), [])).not.toThrow();
    }
  });

  it('a run that is over does not block a new one', () => {
    const over = ALL_RUN_STATES.filter((state) => !(ACTIVE_RUN_STATES as readonly string[]).includes(state));
    expect(over).toEqual(['succeeded', 'partially_succeeded', 'failed', 'cancelled', 'rolled_back']);

    for (const state of over) {
      const { target, plan } = seed(`app-${state}`);
      store.insertRun(aRun(plan.id, target.id, { state }), []);
      store.insertRun(aRun(plan.id, target.id, { state }), []);
      expect(() => store.insertRun(aRun(plan.id, target.id, { state: 'running' }), []), state).not.toThrow();
    }

    // Finishing the active run frees the target; going active again is refused while another is.
    const { target, plan } = seed('finishing');
    const active = aRun(plan.id, target.id);
    store.insertRun(active, []);
    const finished = store.updateRun(active.id, { state: 'succeeded', finishedAt: LATER });
    expect(finished).toMatchObject({ state: 'succeeded', finishedAt: LATER });
    const next = aRun(plan.id, target.id);
    store.insertRun(next, []);
    expect(isUniqueViolation(thrown(() => store.updateRun(finished.id, { state: 'running' })))).toBe(true);
    expect(store.activeRunFor(target.id)?.id).toBe(next.id);
  });

  it('writes a run with its steps in one go or not at all', () => {
    const { target, plan } = seed();
    const run = aRun(plan.id, target.id);
    const steps = [aStep(run.id, 'build', 0), aStep(run.id, 'build', 1)];

    // Two steps with the same key clash on the primary key, so the run goes with them.
    expect(String(thrown(() => store.insertRun(run, steps)))).toMatch(/UNIQUE|PRIMARY/);
    expect(store.run(run.id)).toBeNull();
    expect(store.steps(run.id)).toEqual([]);
    expect(store.activeRunFor(target.id)).toBeNull();
  });

  it('round-trips a run, finds it by state and patches only what is named', () => {
    const { target, plan } = seed();
    const run = aRun(plan.id, target.id, {
      state: 'verifying', currentStep: 'verify_app', providerOperationIds: { release: 'dpl_1', upload: 'up_9' },
      previousReleaseId: 'rel-0', verification: { status: 200, checks: [{ url: 'https://x.example', ok: true }] },
      leftBehind: [{ action: 'create', item: 'project', name: 'shop', paid: true }],
    });
    store.insertRun(run, []);

    expect(store.run(run.id)).toEqual(run);
    expect(store.run('missing')).toBeNull();
    expect(store.activeRunFor(target.id)).toEqual(run);
    expect(store.activeRunFor('missing')).toBeNull();
    expect(store.runsIn(['verifying']).map((r) => r.id)).toEqual([run.id]);
    expect(store.runsIn(['running', 'needs_decision'])).toEqual([]);
    expect(store.runsIn([])).toEqual([]);

    const patched = store.updateRun(run.id, { state: 'needs_decision', currentStep: null, releaseId: 'rel-1', verification: null, leftBehind: [], providerOperationIds: { release: 'dpl_2' } });
    expect(patched).toEqual({ ...run, state: 'needs_decision', currentStep: null, releaseId: 'rel-1', verification: null, leftBehind: [], providerOperationIds: { release: 'dpl_2' } });
    expect(store.run(run.id)).toEqual(patched);
    expect(() => store.updateRun('missing', { state: 'failed' })).toThrow();
  });

  it('keeps the steps of a run in position order and patches one step', () => {
    const { target, plan } = seed();
    const run = aRun(plan.id, target.id);
    const otherRun = aRun(plan.id, seed('api').target.id);
    const release = aStep(run.id, 'release', 2, { kind: 'release', effect: 'remote', retry: 'reconcile', abortable: false, input: { alias: 'prod' } });
    const preflight = aStep(run.id, 'preflight', 0, { kind: 'preflight' });
    const build = aStep(run.id, 'build', 1, { input: { command: ['npm', 'run', 'build'] } });
    store.insertRun(run, [release, preflight, build]);
    store.insertRun(otherRun, [aStep(otherRun.id, 'build', 0)]);

    expect(store.steps(run.id)).toEqual([preflight, build, release]);
    expect(store.steps('missing')).toEqual([]);

    const failed = store.updateStep(run.id, 'build', {
      state: 'failed', attempt: 2, idempotencyKey: 'idem-1', providerOperationId: 'op-1', operationAttempt: 2, checkpoint: { uploaded: ['a', 'b'] },
      error: { reason: 'build_failed', params: { code: 1 }, logTail: 'boom' }, startedAt: AT, finishedAt: LATER,
    });
    expect(failed).toEqual({
      ...build, state: 'failed', attempt: 2, idempotencyKey: 'idem-1', providerOperationId: 'op-1', operationAttempt: 2, checkpoint: { uploaded: ['a', 'b'] },
      error: { reason: 'build_failed', params: { code: 1 }, logTail: 'boom' }, startedAt: AT, finishedAt: LATER,
    });
    expect(store.steps(run.id)[1]).toEqual(failed);
    expect(store.steps(otherRun.id)[0]?.state).toBe('pending');

    // null clears the error, and the fields a patch leaves out stay as they were.
    const retried = store.updateStep(run.id, 'build', { state: 'running', error: null, finishedAt: null });
    expect(retried).toMatchObject({ state: 'running', error: null, finishedAt: null, attempt: 2, idempotencyKey: 'idem-1', input: build.input });
    expect(() => store.updateStep(run.id, 'nope', { state: 'running' })).toThrow();
  });

  it('state columns refuse values outside their lists', () => {
    const { target, plan } = seed();
    const insertRun = (state: string) => db.prepare(`
      INSERT INTO deployment_runs (id, plan_id, target_id, state, provider_operation_ids, verification, left_behind, started_at)
      VALUES (?, ?, ?, ?, '{}', 'null', '[]', ?)
    `).run(randomUUID(), plan.id, target.id, state, AT);

    expect(String(thrown(() => insertRun('deployed')))).toMatch(/CHECK constraint failed/);
    expect(() => insertRun('succeeded')).not.toThrow();

    const refused = (fn: () => unknown) => expect(String(thrown(fn))).toMatch(/CHECK constraint failed/);
    refused(() => store.createTarget({ projectId, environment: 'test', component: 'x', provider: 'vercel', state: 'deployed' as 'draft' }));
    refused(() => store.createTarget({ projectId, environment: 'staging' as 'test', component: 'y', provider: 'vercel' }));
    refused(() => store.createTarget({ projectId, environment: 'test', component: 'z', provider: 'heroku' as 'vercel' }));
    refused(() => store.updateTarget(target.id, { state: 'deployed' as 'ready' }));
    refused(() => store.saveAnalysis({ projectId, commitSha: 'f'.repeat(40), state: 'finished' as 'done', result: null }));
    refused(() => store.insertPlan(aPlan(target.id, { state: 'deployed' as 'used' })));
    refused(() => store.insertPlan(aPlan(target.id, { kind: 'deploy' as 'publish' })));
    refused(() => store.setPlanState(plan.id, 'deployed' as 'used'));
    refused(() => store.updateRun(store.runsIn(['succeeded'])[0]!.id, { state: 'deployed' as RunState }));

    const run = aRun(plan.id, target.id, { state: 'failed' });
    refused(() => store.insertRun(run, [aStep(run.id, 'build', 0, { state: 'done' as StepState })]));
    store.insertRun(run, [aStep(run.id, 'build', 0)]);
    refused(() => store.updateStep(run.id, 'build', { state: 'done' as StepState }));
    refused(() => store.insertRelease(aRelease(target.id, run.id, { state: 'deployed' as 'live' })));
    store.insertRelease(aRelease(target.id, run.id, { state: 'previous' }));
    refused(() => store.setReleaseState(store.releases(target.id)[0]!.id, 'deployed' as 'live'));
  });
});

function aFacts(host = 'shop.example.com'): DomainFacts {
  return {
    host,
    zone: 'example.com',
    kind: 'subdomain',
    nameservers: ['ns1.vercel-dns.com', 'ns2.vercel-dns.com'],
    dnsHost: { name: 'Vercel', vercel: true },
    registrar: { name: 'Example Registrar', expiresAt: '2027-03-01T00:00:00.000Z', source: 'rdap' },
    web: { a: [], aaaa: [], cname: null },
    email: { mx: ['10 mail.example.com'], spf: 'v=spf1 include:_spf.example.com ~all', dmarc: null },
  };
}

function aBinding(targetId: string, over: Partial<NewBinding> = {}): NewBinding {
  return { projectId, targetId, host: 'shop.example.com', zone: 'example.com', kind: 'subdomain', ...over };
}

/** A Live target to bind domains to; `component` makes a second one. */
function liveTarget(component = 'app') {
  return store.createTarget({ projectId, environment: 'live', component, provider: 'vercel' });
}

// The CHECK lists of domain_bindings must be the unions of types.ts: a Record over a union has to name every
// value (the typecheck says when a value is added to the union and not here), and the tests below insert each.
const KINDS: Record<DomainBinding['kind'], true> = { apex: true, subdomain: true };
const WWW_MODES: Record<DomainBinding['wwwMode'], true> = { none: true, to_apex: true, to_www: true };
const ATTACH_STATES: Record<DomainBinding['attachState'], true> = { not_attached: true, attached: true, failed: true };
const DNS_STATES: Record<DomainBinding['dnsState'], true> = { unknown: true, missing: true, wrong: true, propagating: true, ok: true };
const TLS_STATES: Record<DomainBinding['tlsState'], true> = { unknown: true, pending: true, ok: true, failed: true };

describe('domain bindings', () => {
  it('starts a binding as not yet attached, with nothing known, and reads it back by id, host and target', () => {
    const target = liveTarget();
    const binding = store.insertBinding(aBinding(target.id));
    expect(binding).toEqual({
      id: expect.any(String),
      projectId,
      targetId: target.id,
      host: 'shop.example.com',
      zone: 'example.com',
      kind: 'subdomain',
      wwwMode: 'none',
      primary: false,
      facts: null,
      wanted: [],
      ownership: null,
      attachState: 'not_attached',
      dnsState: 'unknown',
      tlsState: 'unknown',
      lastCheck: null,
      lastCheckedAt: null,
      nextCheckAt: null,
      watchingSince: null,
      detachedAt: null,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    expect(binding.createdAt).toBe(binding.updatedAt);
    expect(store.binding(binding.id)).toEqual(binding);
    expect(store.bindingByHost('shop.example.com')).toEqual(binding);
    expect(store.bindingsFor(target.id)).toEqual([binding]);
    expect(store.binding('missing')).toBeNull();
    expect(store.bindingByHost('nobody.example.com')).toBeNull();
    expect(store.bindingsFor('missing')).toEqual([]);
  });

  it('round-trips every field, JSON columns included', () => {
    const target = liveTarget();
    const facts = aFacts('example.com');
    const wanted = [
      { type: 'A' as const, name: '@', values: ['216.198.79.1'] },
      { type: 'CNAME' as const, name: 'www', values: ['1234abcd.vercel-dns-017.com.'] },
    ];
    const ownership = { type: 'TXT' as const, name: '_vercel', value: 'vc-domain-verify=example.com,abc123' };
    const lastCheck = { dns: { state: 'propagating', records: [{ name: '@', ok: false }] }, https: null };
    const input = aBinding(target.id, {
      host: 'example.com',
      kind: 'apex',
      wwwMode: 'to_apex',
      primary: true,
      facts,
      wanted,
      ownership,
      attachState: 'attached',
      dnsState: 'propagating',
      tlsState: 'pending',
      lastCheck,
      lastCheckedAt: AT,
      nextCheckAt: LATER,
      watchingSince: AT,
    });
    const binding = store.insertBinding(input);
    expect(binding).toMatchObject({ ...input, detachedAt: null });
    expect(store.binding(binding.id)).toEqual(binding);
    expect(store.binding(binding.id)!.facts).toEqual(facts);
    expect(store.binding(binding.id)!.wanted).toEqual(wanted);
    expect(store.binding(binding.id)!.ownership).toEqual(ownership);
    expect(store.binding(binding.id)!.lastCheck).toEqual(lastCheck);
  });

  it('lists every binding of a target, detached ones too, oldest first, and none of another target', () => {
    const target = liveTarget();
    const other = liveTarget('api');
    const first = store.insertBinding(aBinding(target.id, { host: 'a.example.com' }));
    const second = store.insertBinding(aBinding(target.id, { host: 'b.example.com' }));
    const detached = store.updateBinding(first.id, { detachedAt: LATER });
    const third = store.insertBinding(aBinding(target.id, { host: 'a.example.com' }));
    store.insertBinding(aBinding(other.id, { host: 'api.example.com' }));
    expect(store.bindingsFor(target.id).map((b) => b.id)).toEqual([first.id, second.id, third.id]);
    expect(store.bindingsFor(target.id)[0]).toEqual(detached);
  });

  it('refuses a second active binding of one host, whichever target or project, and lets a detached host come back', () => {
    const target = liveTarget();
    const other = liveTarget('api');
    const first = store.insertBinding(aBinding(target.id));
    expect(isUniqueViolation(thrown(() => store.insertBinding(aBinding(target.id))))).toBe(true);
    expect(isUniqueViolation(thrown(() => store.insertBinding(aBinding(other.id))))).toBe(true);
    const elsewhere = addProject('elsewhere');
    const foreign = store.createTarget({ projectId: elsewhere, environment: 'live', component: 'app', provider: 'vercel' });
    expect(isUniqueViolation(thrown(() => store.insertBinding({ ...aBinding(foreign.id), projectId: elsewhere })))).toBe(true);
    // Another host is no clash.
    expect(() => store.insertBinding(aBinding(target.id, { host: 'www.shop.example.com' }))).not.toThrow();

    // Detached, the host is free again; the old row stays as it was, and the host answers with the new one.
    const detached = store.updateBinding(first.id, { detachedAt: LATER });
    const again = store.insertBinding(aBinding(other.id));
    expect(store.bindingByHost('shop.example.com')).toEqual(again);
    expect(store.binding(first.id)).toEqual(detached);
    // Only one active again: the detached row cannot be revived beside it.
    expect(isUniqueViolation(thrown(() => store.updateBinding(first.id, { detachedAt: null })))).toBe(true);
    // A host with nothing but a detached binding answers null.
    store.updateBinding(again.id, { detachedAt: LATER });
    expect(store.bindingByHost('shop.example.com')).toBeNull();
  });

  it('allows one primary binding per target, not counting a detached one', () => {
    const target = liveTarget();
    const other = liveTarget('api');
    const first = store.insertBinding(aBinding(target.id, { host: 'example.com', kind: 'apex', primary: true }));
    expect(isUniqueViolation(thrown(() => store.insertBinding(aBinding(target.id, { host: 'shop.example.com', primary: true }))))).toBe(true);
    // Not primary, a second binding is fine; another target has its own primary.
    const second = store.insertBinding(aBinding(target.id, { host: 'shop.example.com' }));
    expect(() => store.insertBinding(aBinding(other.id, { host: 'api.example.com', primary: true }))).not.toThrow();
    // Making it primary needs the old one to let go first (the service does both in one transaction).
    expect(isUniqueViolation(thrown(() => store.updateBinding(second.id, { primary: true })))).toBe(true);
    store.updateBinding(first.id, { primary: false });
    expect(store.updateBinding(second.id, { primary: true }).primary).toBe(true);
    expect(store.binding(first.id)!.primary).toBe(false);
    // A detached primary no longer holds the place.
    store.updateBinding(second.id, { detachedAt: LATER });
    expect(store.updateBinding(first.id, { primary: true }).primary).toBe(true);
    expect(store.bindingsFor(target.id).filter((b) => b.primary && !b.detachedAt).map((b) => b.id)).toEqual([first.id]);
  });

  it('changes only the fields a patch names, clears with null, and stamps the update', () => {
    const target = liveTarget();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(AT));
      const binding = store.insertBinding(aBinding(target.id, { facts: aFacts(), wanted: [{ type: 'CNAME', name: 'shop', values: ['x.vercel-dns-017.com.'] }] }));
      expect(binding.createdAt).toBe(AT);
      vi.setSystemTime(new Date(LATER));

      const wanted = [{ type: 'A' as const, name: '@', values: ['216.198.79.1'] }];
      const ownership = { type: 'TXT' as const, name: '_vercel', value: 'vc-domain-verify=shop.example.com,abc' };
      const patched = store.updateBinding(binding.id, {
        wwwMode: 'to_www',
        wanted,
        ownership,
        attachState: 'attached',
        dnsState: 'wrong',
        tlsState: 'failed',
        lastCheck: { dns: 'wrong' },
        lastCheckedAt: LATER,
        nextCheckAt: '2026-10-21T11:01:00.000Z',
        watchingSince: LATER,
      });
      expect(patched).toEqual({
        ...binding,
        wwwMode: 'to_www',
        wanted,
        ownership,
        attachState: 'attached',
        dnsState: 'wrong',
        tlsState: 'failed',
        lastCheck: { dns: 'wrong' },
        lastCheckedAt: LATER,
        nextCheckAt: '2026-10-21T11:01:00.000Z',
        watchingSince: LATER,
        updatedAt: LATER,
      });
      // The facts the patch left out stay, the host and the creation time never change.
      expect(patched.facts).toEqual(aFacts());
      expect(patched).toMatchObject({ host: 'shop.example.com', zone: 'example.com', kind: 'subdomain', createdAt: AT });

      // null clears what can be cleared; undefined leaves a field alone.
      const cleared = store.updateBinding(binding.id, { facts: null, ownership: null, lastCheck: null, nextCheckAt: null, watchingSince: null, dnsState: undefined });
      expect(cleared).toMatchObject({
        facts: null, ownership: null, lastCheck: null, nextCheckAt: null, watchingSince: null, dnsState: 'wrong', wanted, lastCheckedAt: LATER,
      });
      // An empty patch changes no field, only the stamp.
      vi.setSystemTime(new Date('2026-10-21T12:00:00.000Z'));
      expect(store.updateBinding(binding.id, {})).toEqual({ ...cleared, updatedAt: '2026-10-21T12:00:00.000Z' });
      // The zone and kind a detection found replace a guess made when the zone could not be asked; the host stays.
      expect(store.updateBinding(binding.id, { zone: 'shop.example.com', kind: 'apex' })).toMatchObject({ host: 'shop.example.com', zone: 'shop.example.com', kind: 'apex' });
    } finally {
      vi.useRealTimers();
    }
    expect(() => store.updateBinding('missing', { dnsState: 'ok' })).toThrow();
  });

  it('finds the bindings that have no facts yet, and not the detached ones', () => {
    const target = liveTarget();
    const without = store.insertBinding(aBinding(target.id));
    store.insertBinding(aBinding(target.id, { host: 'blog.example.com', facts: aFacts() }));
    const detached = store.insertBinding(aBinding(target.id, { host: 'old.example.com' }));
    store.updateBinding(detached.id, { detachedAt: LATER });

    expect(store.bindingsWithoutFacts().map((binding) => binding.id)).toEqual([without.id]);
  });

  it('finds the bindings whose next check has come, earliest first, and not the others', () => {
    const target = liveTarget();
    const make = (host: string, nextCheckAt: string | null, over: Partial<NewBinding> = {}) =>
      store.insertBinding(aBinding(target.id, { host, nextCheckAt, ...over }));
    const late = make('late.example.com', '2026-10-21T10:03:00.000Z');
    const early = make('early.example.com', '2026-10-21T10:01:00.000Z');
    const exact = make('exact.example.com', '2026-10-21T10:05:00.000Z');
    const later = make('later.example.com', '2026-10-21T10:05:00.001Z');
    make('stopped.example.com', null);
    make('gone.example.com', '2026-10-21T10:00:00.000Z', { detachedAt: AT });

    expect(store.dueBindings('2026-10-21T10:04:00.000Z').map((b) => b.id)).toEqual([early.id, late.id]);
    // The check that is due this very moment is due, one a millisecond later is not.
    expect(store.dueBindings('2026-10-21T10:05:00.000Z').map((b) => b.id)).toEqual([early.id, late.id, exact.id]);
    expect(store.dueBindings('2026-10-21T10:05:00.001Z').map((b) => b.id)).toEqual([early.id, late.id, exact.id, later.id]);
    expect(store.dueBindings('2026-10-21T09:00:00.000Z')).toEqual([]);
    // Once checked and planned for later, a binding is not due.
    store.updateBinding(early.id, { nextCheckAt: '2026-10-21T10:30:00.000Z' });
    expect(store.dueBindings('2026-10-21T10:05:00.000Z').map((b) => b.id)).toEqual([late.id, exact.id]);
    expect(store.dueBindings('2026-10-21T10:30:00.000Z').map((b) => b.id)).toEqual([late.id, exact.id, later.id, early.id]);
  });

  it('refuses a binding for a project or a target that does not exist', () => {
    const target = liveTarget();
    expect(String(thrown(() => store.insertBinding(aBinding('missing'))))).toMatch(/FOREIGN KEY constraint failed/);
    expect(String(thrown(() => store.insertBinding({ ...aBinding(target.id), projectId: 'missing' })))).toMatch(/FOREIGN KEY constraint failed/);
  });

  it('every CHECK list is its union: each value is taken, anything else is refused', () => {
    const target = liveTarget();
    const refused = (fn: () => unknown) => expect(String(thrown(fn))).toMatch(/CHECK constraint failed/);
    let n = 0;
    const host = () => `h${n++}.example.com`;
    const probe = store.insertBinding(aBinding(target.id, { host: host() }));
    // kind belongs to the name, so it is inserted only; the other lists are also changed by a patch.
    const lists: Array<{ column: string; union: Record<string, true>; insert: (value: string) => unknown; update?: (value: string) => unknown; other: string }> = [
      { column: 'kind', union: KINDS, other: 'www', insert: (value) => store.insertBinding(aBinding(target.id, { host: host(), kind: value as DomainBinding['kind'] })) },
      {
        column: 'www_mode', union: WWW_MODES, other: 'attached',
        insert: (value) => store.insertBinding(aBinding(target.id, { host: host(), wwwMode: value as DomainBinding['wwwMode'] })),
        update: (value) => store.updateBinding(probe.id, { wwwMode: value as DomainBinding['wwwMode'] }),
      },
      {
        column: 'attach_state', union: ATTACH_STATES, other: 'ok',
        insert: (value) => store.insertBinding(aBinding(target.id, { host: host(), attachState: value as DomainBinding['attachState'] })),
        update: (value) => store.updateBinding(probe.id, { attachState: value as DomainBinding['attachState'] }),
      },
      {
        column: 'dns_state', union: DNS_STATES, other: 'attached',
        insert: (value) => store.insertBinding(aBinding(target.id, { host: host(), dnsState: value as DomainBinding['dnsState'] })),
        update: (value) => store.updateBinding(probe.id, { dnsState: value as DomainBinding['dnsState'] }),
      },
      {
        column: 'tls_state', union: TLS_STATES, other: 'attached',
        insert: (value) => store.insertBinding(aBinding(target.id, { host: host(), tlsState: value as DomainBinding['tlsState'] })),
        update: (value) => store.updateBinding(probe.id, { tlsState: value as DomainBinding['tlsState'] }),
      },
    ];
    // The list written in the migration, column by column.
    const ddl = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'domain_bindings'").get() as { sql: string }).sql;
    const checkList = (column: string): string[] => {
      const match = new RegExp(`CHECK \\(${column} IN \\(([^)]*)\\)\\)`).exec(ddl);
      expect(match, `a CHECK list on ${column}`).not.toBeNull();
      return match![1]!.split(',').map((value) => value.trim().replace(/^'|'$/g, ''));
    };

    for (const { column, union, insert, update, other } of lists) {
      const values = Object.keys(union);
      expect(checkList(column).sort(), column).toEqual([...values].sort());
      for (const value of values) {
        expect(() => insert(value), `${column} takes ${value}`).not.toThrow();
        if (update) expect(() => update(value), `${column} is changed to ${value}`).not.toThrow();
      }
      refused(() => insert('nonsense'));
      refused(() => insert(other));
      if (update) {
        refused(() => update('nonsense'));
        refused(() => update(other));
      }
    }

    // The flag is a flag: the column takes 0 and 1 only.
    expect(checkList('is_primary')).toEqual(['0', '1']);
    const raw = (primary: number) => db.prepare(`
      INSERT INTO domain_bindings (id, project_id, target_id, host, zone, kind, www_mode, is_primary, wanted, attach_state, dns_state, tls_state, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'example.com', 'subdomain', 'none', ?, '[]', 'not_attached', 'unknown', 'unknown', ?, ?)
    `).run(randomUUID(), projectId, target.id, host(), primary, AT, AT);
    refused(() => raw(2));
    expect(() => raw(0)).not.toThrow();
  });
});

describe('releases', () => {
  it('only one live release per target', () => {
    const { target, plan } = seed();
    const { target: other, plan: otherPlan } = seed('api');
    const run = aRun(plan.id, target.id, { state: 'succeeded' });
    const otherRun = aRun(otherPlan.id, other.id, { state: 'succeeded' });
    store.insertRun(run, []);
    store.insertRun(otherRun, []);

    const first = aRelease(target.id, run.id, { providerReleaseId: 'dpl_1', url: 'https://one.example', createdAt: AT });
    store.insertRelease(first);
    expect(isUniqueViolation(thrown(() => store.insertRelease(aRelease(target.id, run.id, { createdAt: LATER }))))).toBe(true);
    expect(() => store.insertRelease(aRelease(other.id, otherRun.id))).not.toThrow();
    // Releases that are not live pile up freely.
    expect(() => store.insertRelease(aRelease(target.id, run.id, { state: 'failed' }))).not.toThrow();
    expect(() => store.insertRelease(aRelease(target.id, run.id, { state: 'failed' }))).not.toThrow();

    expect(store.liveRelease(target.id)).toEqual(first);
    expect(store.liveRelease('missing')).toBeNull();

    expect(store.setReleaseState(first.id, 'previous')).toEqual({ ...first, state: 'previous' });
    expect(store.liveRelease(target.id)).toBeNull();
    const second = aRelease(target.id, run.id, { revision: 'f'.repeat(40), createdAt: LATER });
    store.insertRelease(second);
    expect(store.liveRelease(target.id)).toEqual(second);
    expect(isUniqueViolation(thrown(() => store.setReleaseState(first.id, 'live')))).toBe(true);

    // Newest first.
    const listed = store.releases(target.id);
    expect(listed).toHaveLength(4);
    expect(listed[0]).toEqual(second);
    expect(listed.at(-1)).toEqual({ ...first, state: 'previous' });
    expect(store.releases('missing')).toEqual([]);
    expect(() => store.setReleaseState('missing', 'retired')).toThrow();
  });
});

describe('the publish_core migration', () => {
  it('is recorded under its new id without building the tables again, for a database that ran it as 0033_publish_core', () => {
    const publish = migrations.find((x) => x.id === '0041_publish_core')!;
    expect(publish.replaces).toEqual(['0033_publish_core']);
    expect(migrations.map((x) => x.id)).not.toContain('0033_publish_core');
    // A scratch home of this branch before main took 0033: the migrations up to 0032, then the tables as 0033_publish_core.
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    const record = db.prepare('INSERT INTO schema_migrations VALUES (?, ?)');
    for (const x of migrations.slice(0, migrations.findIndex((x) => x.id === '0033_agent_engines'))) {
      db.exec(x.sql);
      record.run(x.id, 'then');
    }
    db.exec(publish.sql);
    record.run('0033_publish_core', 'then');

    const ran = migrate(db);
    expect(ran).not.toContain('0041_publish_core');
    // 0041 is only recorded; everything after it runs, so the domain tables come to a database of this branch too.
    expect(ran.slice(ran.indexOf('0040_images_state'), ran.indexOf('0042_publish_domains') + 1)).toEqual(['0040_images_state', '0042_publish_domains']);
    const recorded = (db.prepare('SELECT id FROM schema_migrations').all() as Array<{ id: string }>).map((r) => r.id);
    expect(recorded).toEqual(expect.arrayContaining(['0033_publish_core', '0041_publish_core', '0042_publish_domains']));
    expect(migrate(db)).toEqual([]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'deployment_targets'").all()).toEqual([{ name: 'deployment_targets' }]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'domain_bindings'").all()).toEqual([{ name: 'domain_bindings' }]);
  });
});

describe('the publish_domains migration', () => {
  it('comes right after publish_core and builds the table on a database that has the core tables', () => {
    const ids = migrations.map((x) => x.id);
    expect(ids.indexOf('0042_publish_domains')).toBe(ids.indexOf('0041_publish_core') + 1);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'domain_bindings'").all()).toEqual([{ name: 'domain_bindings' }]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'domain_bindings_%' ORDER BY name").all())
      .toEqual([
        { name: 'domain_bindings_due' }, { name: 'domain_bindings_one_active_per_host' }, { name: 'domain_bindings_one_primary_per_target' },
        { name: 'domain_bindings_target' },
      ]);
  });
});

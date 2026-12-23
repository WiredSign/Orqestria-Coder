/** Taking a published site offline: who may start it, what it may touch, and what is true afterwards. */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StepOutcome } from '../../src/publish/adapters/contract.ts';
import type { ProjectAnalysis } from '../../src/publish/analysis/types.ts';
import { PublishEngine } from '../../src/publish/engine.ts';
import { RunLogs } from '../../src/publish/logs.ts';
import { sshPrincipal } from '../../src/publish/ssh/connection.ts';
import { defaultSshPolicy, sshIdentityOf } from '../../src/publish/ssh/permissions.ts';
import { PublishStore } from '../../src/publish/store.ts';
import type { DeploymentTarget, Environment, Json, PlannedStep, ProviderKind } from '../../src/publish/types.ts';
import { migrate, openDatabase } from '../../src/db.ts';
import { migrations } from '../../src/migrations.ts';
import type { Runtime } from '../../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../helpers.ts';
import { FakeAdapter } from './fakeAdapter.ts';

const ok: StepOutcome = { state: 'succeeded' };
const TAKE_DOWN: PlannedStep[] = [
  { key: 'fake.preflight', kind: 'preflight', effect: 'none', retry: 'safe', abortable: true, input: {} },
  { key: 'fake.take_down', kind: 'settings', effect: 'destructive', retry: 'reconcile', abortable: false, input: {} },
];

let dir: string;
let rt: Runtime;
let projectId: string;
let repo: string;
let store: PublishStore;
let fake: FakeAdapter;
let engine: PublishEngine;

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  repo = await makeRepo(dir);
  projectId = (await rt.projects.register({ repoPath: repo }, 'person')).id;
  store = new PublishStore(rt.db);
  useAdapter(new FakeAdapter('vercel'));
});

afterEach(() => {
  rt.close();
  cleanup(dir);
});

function useAdapter(adapter: FakeAdapter): void {
  fake = adapter;
  fake.takesDown = true;
  engine = new PublishEngine({
    db: rt.db, events: rt.events, store, adapters: { [adapter.id]: adapter }, secrets: rt.secrets,
    logs: new RunLogs({ dir: join(dir, 'logs'), events: rt.events }), workRoot: join(dir, 'work'),
    analysisFor: () => ({ envNames: [] }) as unknown as ProjectAnalysis,
    projectRepo: () => ({ repoPath: repo, defaultBranch: rt.projects.get(projectId).defaultBranch }),
    delaysMs: [1], pollMs: 1,
  });
}

function aTarget(environment: Environment = 'live', provider: ProviderKind = 'vercel'): DeploymentTarget {
  return store.createTarget({ projectId, environment, component: 'app', provider, state: 'ready', accountRef: { id: 'team_1' } });
}

/** Publishes with a release step that confirms the provider's resource; `made` false: the resource was there before. */
async function publish(target: DeploymentTarget, { made = true, n = 1 } = {}): Promise<void> {
  fake.planSteps = [
    { key: 'fake.preflight', kind: 'preflight', effect: 'none', retry: 'safe', abortable: true, input: {} },
    { key: 'fake.release', kind: 'release', effect: 'remote', retry: 'reconcile', abortable: false, input: {} },
  ];
  const resource = { remoteResourceId: 'prj_1' };
  fake.script = {
    'fake.preflight': [made ? ok : { state: 'succeeded', ...resource }],
    'fake.release': [{ state: 'succeeded', release: { providerReleaseId: `dpl_${n}`, url: `https://shop-${n}.example.test` }, ...(made ? resource : {}) }],
  };
  const plan = await engine.createPlan(target.id, 'publish', 'person');
  engine.approve(plan.id, plan.planHash, 'person');
  expect((await engine.settled(engine.start(plan.id, plan.planHash, 'person').id)).state).toBe('succeeded');
}

async function takeDownPlan(target: DeploymentTarget) {
  fake.planSteps = structuredClone(TAKE_DOWN);
  fake.script = { 'fake.preflight': [ok], 'fake.take_down': [ok] };
  return engine.createPlan(target.id, 'take_down', 'person');
}

async function takeDown(target: DeploymentTarget) {
  const plan = await takeDownPlan(target);
  engine.approve(plan.id, plan.planHash, 'person');
  return engine.settled(engine.start(plan.id, plan.planHash, 'person').id);
}

function refusal(fn: () => unknown): unknown {
  try { fn(); } catch (error) { return error; }
  throw new Error('expected a refusal');
}

const live = (target: DeploymentTarget) => store.liveRelease(target.id);
const rule = (target: DeploymentTarget) => store.insertRule({
  id: randomUUID(), projectId, targetId: target.id, environment: target.environment, allowed: ['new_release'],
  costLimit: { amount: 1000, currency: 'USD', period: 'month' }, requireTestFirst: false, createdBy: 'person', expiresAt: null, revokedAt: null,
});

describe('the plan kinds in the database', () => {
  it('the upgrade keeps every plan made before it, and what refers to it', () => {
    const db = openDatabase(':memory:', { migrations: migrations.filter((migration) => migration.id !== '0101_take_down_plans') });
    db.prepare("INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES ('p', 'P', '/p', 'main', 't', 't')").run();
    const old = new PublishStore(db);
    const target = old.createTarget({ projectId: 'p', environment: 'live', component: 'app', provider: 'sftp', state: 'ready' });
    db.prepare(`INSERT INTO deployment_plans VALUES ('plan-1', ?, 'publish', '{}', 'a', '[]', '[]', '[]', '[]', NULL, '{}', '[]', '{}', 'h', 'used', 't1', 't0')`).run(target.id);
    db.prepare("INSERT INTO deployment_approvals (id, plan_id, scope, plan_hash, actor, approved_at, expires_at) VALUES ('a1', 'plan-1', 'plan', 'h', 'person', 't', 't')").run();
    const before = db.prepare('SELECT * FROM deployment_plans').all();
    expect(migrate(db)).toEqual(['0101_take_down_plans']);
    expect(db.prepare('SELECT * FROM deployment_plans').all()).toEqual(before);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    db.close();
  });
});

describe('a take-down plan', () => {
  it('says it cannot be undone and is never started by a standing rule', async () => {
    const target = aTarget();
    await publish(target);
    rule(target);
    const plan = await takeDownPlan(target);

    expect(plan).toMatchObject({ kind: 'take_down', blockers: [] });
    expect(plan.warnings).toContainEqual({ code: 'take_down_permanent' });
    expect(engine.coveringRuleOf(plan.id)).toBeNull();
    expect(engine.whyNotCovered(plan.id)).toBe('destructive');
    expect(refusal(() => engine.start(plan.id, plan.planHash, 'autopilot'))).toMatchObject({ details: { reason: 'not_approved' } });
    expect(live(target)).not.toBeNull();
  });

  it('is never started by an own server policy that allows everything', async () => {
    const target = aTarget('live', 'ssh_docker');
    const policy = defaultSshPolicy();
    for (const key of Object.keys(policy.operations)) policy.operations[key as keyof typeof policy.operations] = 'allow';
    const connection = { host: 'server.example.test', port: 22, username: sshPrincipal(target.id), fingerprint: `SHA256:${'A'.repeat(43)}`, keyRef: 'ssh-key', targetId: target.id };
    const configured = store.updateTarget(target.id, { remoteResourceId: target.id, configuration: { ssh: { connection, policy: JSON.parse(JSON.stringify(policy)) as Json, policyConfirmed: true } } });
    const sshIdentity = JSON.parse(JSON.stringify(sshIdentityOf(configured, connection, policy))) as Json;
    const input = (operation: string) => ({ operation, operations: [operation], sshIdentity, payload: {} });
    useAdapter(new FakeAdapter('ssh_docker'));
    fake.planSteps = [
      { key: 'fake.preflight', kind: 'preflight', effect: 'none', retry: 'safe', abortable: true, input: input('server.inspect') },
      { key: 'fake.release', kind: 'release', effect: 'remote', retry: 'reconcile', abortable: false, input: input('app.publish') },
    ];
    const release: StepOutcome = { state: 'succeeded', release: { providerReleaseId: 'r1', url: 'https://app.example.test' }, remoteResourceId: target.id };
    fake.script = { 'fake.preflight': [ok, ok, ok], 'fake.release': [release], 'fake.take_down': [{ state: 'succeeded', remoteResourceId: target.id }] };
    const publishing = await engine.createPlan(target.id, 'publish', 'agent');
    await engine.settled(engine.start(publishing.id, publishing.planHash, 'agent').id);
    const publishSteps = fake.planSteps;

    fake.planSteps = [publishSteps[0]!, { ...TAKE_DOWN[1]!, input: input('app.remove') }];
    const plan = await engine.createPlan(target.id, 'take_down', 'agent');
    expect(plan.blockers).toEqual([]);
    expect(engine.coveringRuleOf(plan.id)).toBeNull();
    expect(engine.whyNotCovered(plan.id)).toBe('destructive');
    expect(refusal(() => engine.start(plan.id, plan.planHash, 'agent'))).toMatchObject({ details: { reason: 'not_approved' } });
    engine.approve(plan.id, plan.planHash, 'person');
    expect((await engine.settled(engine.start(plan.id, plan.planHash, 'person').id)).state).toBe('succeeded');
    expect(live(target)).toBeNull();

    // The same policy does not put back what a person took down.
    fake.planSteps = publishSteps;
    const again = await engine.createPlan(target.id, 'publish', 'agent');
    expect(engine.coveringRuleOf(again.id)).toBeNull();
    expect(engine.whyNotCovered(again.id)).toBe('offline');
    expect(refusal(() => engine.start(again.id, again.planHash, 'agent'))).toMatchObject({ details: { reason: 'not_approved' } });
  });

  it('is blocked for what Orqestria did not create, a host that cannot, and an unpublished target', async () => {
    const target = aTarget();
    expect((await takeDownPlan(target)).blockers).toEqual([{ code: 'take_down_nothing_live' }]);
    await publish(target, { made: false });
    expect(await takeDownPlan(target)).toMatchObject({ steps: [], blockers: [{ code: 'take_down_not_created' }] });
    fake.takesDown = false;
    expect((await takeDownPlan(target)).blockers).toEqual([{ code: 'take_down_unsupported' }]);
  });

  it('takes Test down only together with the Live that shares its resource', async () => {
    const [main, test] = [aTarget(), aTarget('test')];
    await publish(main);
    await publish(test, { made: false, n: 2 });
    expect((await takeDownPlan(test)).blockers).toEqual([{ code: 'take_down_with_live' }]);

    expect((await takeDownPlan(main)).warnings).toContainEqual({ code: 'take_down_test_too' });
    await takeDown(main);
    expect([live(main), live(test)]).toEqual([null, null]);
    expect(store.target(test.id)?.remoteResourceId).toBeNull();
    expect(engine.offlineOf(test.id)).toMatchObject({ reason: 'taken_down' });
  });

  it('does not run beside another run on the shared resource', async () => {
    const [main, test] = [aTarget(), aTarget('test')];
    await publish(main);
    await publish(test, { made: false, n: 2 });
    fake.planSteps = structuredClone(TAKE_DOWN);
    const down = await takeDownPlan(main);
    engine.approve(down.id, down.planHash, 'person');
    let release!: (outcome: StepOutcome) => void;
    const held = new Promise<StepOutcome>((resolve) => { release = resolve; });
    fake.script = { 'fake.preflight': [() => held] };
    fake.planSteps = [TAKE_DOWN[0]!];
    const other = await engine.createPlan(test.id, 'publish', 'person');
    engine.approve(other.id, other.planHash, 'person');
    const running = engine.start(other.id, other.planHash, 'person');
    expect(refusal(() => engine.start(down.id, down.planHash, 'person'))).toMatchObject({ details: { reason: 'run_active' } });
    release(ok);
    await engine.settled(running.id);
  });
});

describe('after a take-down', () => {
  it('no release is live, the resource and its domains are let go, and publishing again is a person\'s', async () => {
    const target = aTarget();
    await publish(target);
    await publish(target, { n: 2 });
    rule(target);
    const binding = store.insertBinding({ projectId, targetId: target.id, host: 'shop.example.test', zone: 'example.test', kind: 'subdomain', attachState: 'attached', dnsState: 'ok', tlsState: 'ok', primary: true });
    fake.planSteps = [TAKE_DOWN[0]!];
    const waiting = await engine.createPlan(target.id, 'publish', 'person');
    expect((await takeDownPlan(target)).warnings).toContainEqual({ code: 'take_down_domains', params: { names: 'shop.example.test' } });

    expect((await takeDown(target)).state).toBe('succeeded');
    expect(store.releases(target.id).map((release) => release.state)).toEqual(['retired', 'retired']);
    expect(store.target(target.id)).toMatchObject({ remoteResourceId: null, state: 'ready' });
    expect(store.binding(binding.id)).toMatchObject({ attachState: 'not_attached', dnsState: 'unknown', tlsState: 'unknown', detachedAt: null });
    expect(store.plan(waiting.id)?.state).toBe('superseded');
    expect(engine.offlineOf(target.id)).toMatchObject({ reason: 'taken_down', at: expect.any(String) });

    fake.planSteps = [TAKE_DOWN[0]!];
    const again = await engine.createPlan(target.id, 'publish', 'autopilot');
    expect(again.blockers).toEqual([]);
    expect(engine.coveringRuleOf(again.id)).toBeNull();
    expect(engine.whyNotCovered(again.id)).toBe('offline');
    expect(refusal(() => engine.start(again.id, again.planHash, 'autopilot'))).toMatchObject({ details: { reason: 'not_approved' } });
    await publish(target, { n: 3 });
    expect(live(target)?.providerReleaseId).toBe('dpl_3');
    expect(engine.offlineOf(target.id)).toBeNull();
  });

  it('a failed take-down leaves the site live', async () => {
    const target = aTarget();
    await publish(target);
    const plan = await takeDownPlan(target);
    fake.script['fake.take_down'] = [{ state: 'failed', transient: false, error: { reason: 'permission_denied' } }];
    engine.approve(plan.id, plan.planHash, 'person');
    expect((await engine.settled(engine.start(plan.id, plan.planHash, 'person').id)).state).toBe('failed');
    expect(live(target)).not.toBeNull();
    expect(store.target(target.id)?.remoteResourceId).toBe('prj_1');
  });

  it('is down too when nobody saw the step end and the provider confirms it later', async () => {
    const target = aTarget();
    await publish(target);
    const plan = await takeDownPlan(target);
    fake.script['fake.take_down'] = [{ state: 'outcome_unknown' }];
    engine.approve(plan.id, plan.planHash, 'person');
    const { id } = await engine.settled(engine.start(plan.id, plan.planHash, 'person').id);
    expect(live(target)).not.toBeNull();
    fake.operations[store.steps(id).at(-1)!.idempotencyKey!] = 'succeeded';
    await engine.decide(id, 'fake.take_down', 'treat_done', 'person');
    expect((await engine.settled(id)).state).toBe('succeeded');
    expect(live(target)).toBeNull();
    expect(engine.offlineOf(target.id)).toMatchObject({ reason: 'taken_down' });
  });

  it('says when the address still answered, and when a stop came too late', async () => {
    const target = aTarget();
    await publish(target);
    const plan = await takeDownPlan(target);
    let runId = '';
    fake.script['fake.take_down'] = [(ctx) => {
      ctx.checkpoint({ addressAnswers: true });
      engine.cancel(runId, 'person');
      return ok;
    }];
    engine.approve(plan.id, plan.planHash, 'person');
    runId = engine.start(plan.id, plan.planHash, 'person').id;
    expect(await engine.settled(runId)).toMatchObject({ state: 'succeeded', notices: [{ code: 'stop_too_late_take_down' }, { code: 'take_down_address_answers' }] });
  });
});

describe('a site that is gone at the provider', () => {
  it('is no longer live, with its resource let go when the whole project is gone', async () => {
    const target = aTarget();
    await publish(target);
    fake.found = 'gone';
    expect(await engine.checkPresence(target.id)).toMatchObject({ reason: 'gone' });
    expect(live(target)).toBeNull();
    expect(store.target(target.id)?.remoteResourceId).toBeNull();
    expect(engine.offlineOf(target.id)).toMatchObject({ reason: 'gone' });
  });

  it('keeps the project and its earlier versions when only the live version is gone', async () => {
    const target = aTarget();
    await publish(target);
    await publish(target, { n: 2 });
    fake.found = 'version_gone';
    await engine.checkPresence(target.id);
    expect(store.releases(target.id).map((release) => release.state)).toEqual(['retired', 'previous']);
    expect(store.target(target.id)?.remoteResourceId).toBe('prj_1');
    expect(engine.offlineOf(target.id)).toMatchObject({ reason: 'gone' });
  });

  it.each(['present', 'unknown'] as const)('changes nothing on "%s"', async (found) => {
    const target = aTarget();
    await publish(target);
    fake.found = found;
    expect(await engine.checkPresence(target.id)).toBeNull();
    expect(live(target)).not.toBeNull();
  });
});

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PublishEngine } from '../../../src/publish/engine.ts';
import { RunLogs } from '../../../src/publish/logs.ts';
import { defaultDoPolicy, doIdentity, doSettings } from '../../../src/publish/digitalOcean/permissions.ts';
import type { DoPolicy, DoSettings } from '../../../src/publish/digitalOcean/types.ts';
import type { ProjectAnalysis } from '../../../src/publish/analysis/types.ts';
import type { DeploymentTarget, Json } from '../../../src/publish/types.ts';
import type { Runtime } from '../../../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../../helpers.ts';
import { FakeAdapter } from '../fakeAdapter.ts';

let dir: string, rt: Runtime, fake: FakeAdapter, target: DeploymentTarget, engine: PublishEngine;
const f = <T>(value: T | null) => ({ value, source: 'detected' as const, certainty: 'sure' as const, evidence: [] });
const analysis = (): ProjectAnalysis => ({ commitSha: '', runtime: f('static'), runtimeVersion: f(null), framework: f(null), packageManager: f(null), root: f('.'), packages: [], build: f(null), start: f(null), port: f(null), outputDir: f('.'), needsServerProcess: f(false), workers: f([]), cron: f([]), persistentFiles: f([]), database: f(null), websockets: f(false), envNames: [], healthPath: f('/'), existingConfig: [] });
function update(settings: DoSettings): void { target = rt.publish.store.updateTarget(target.id, { configuration: { digitalOcean: JSON.parse(JSON.stringify(settings)) as Json } }); }
function configure(policy: DoPolicy = defaultDoPolicy()): void {
  update({ auth: { ref: 'file:credential', grantId: 'grant-one' }, account: { id: 'account-one', name: 'My account' }, policy, policyConfirmed: true, ready: true });
  const input = (operations: string[]) => ({ doIdentity: doIdentity(target), operations });
  fake.planSteps = [{ key: 'do.build', kind: 'build', effect: 'none', retry: 'safe', abortable: true, input: input(['do.publish']) },
    { key: 'do.create', kind: 'release', effect: 'remote', retry: 'reconcile', abortable: false, input: input(['do.publish', 'do.create_resources']) },
    { key: 'do.verify', kind: 'verify_app', effect: 'none', retry: 'safe', abortable: true, input: input(['do.inspect']) }];
  fake.script = Object.fromEntries(fake.planSteps.map(step => [step.key, [{ state: 'succeeded' as const }]]));
}
beforeEach(async () => {
  dir = scratchDir(); rt = makeRuntime(dir); const repo = await makeRepo(dir); const project = await rt.projects.register({ repoPath: repo }, 'owner');
  target = rt.publish.store.createTarget({ projectId: project.id, environment: 'test', provider: 'do_app', state: 'ready' });
  fake = new FakeAdapter('do_app'); configure();
  engine = new PublishEngine({ db: rt.db, events: rt.events, store: rt.publish.store, adapters: { do_app: fake }, secrets: rt.secrets,
    logs: new RunLogs({ dir: join(dir, 'logs'), events: rt.events }), workRoot: join(dir, 'work'), analysisFor: analysis,
    projectRepo: id => { const p = rt.projects.get(id); return { repoPath: p.repoPath, defaultBranch: p.defaultBranch }; }, delaysMs: [1, 1], pollMs: 1 });
});
afterEach(() => { rt.close(); cleanup(dir); });
async function approved() { const plan = await engine.createPlan(target.id, 'publish', 'owner'); engine.approve(plan.id, plan.planHash, 'owner'); return plan; }
describe('DigitalOcean durable engine authority', () => {
  it('cannot use a generic rule to bypass resource approval', async () => {
    const plan = await engine.createPlan(target.id, 'publish', 'agent');
    rt.publish.store.insertRule({ id: randomUUID(), projectId: target.projectId, targetId: target.id, environment: 'test', allowed: ['new_release'], costLimit: { amount: 100, currency: 'USD', period: 'month' }, requireTestFirst: false, createdBy: 'owner', expiresAt: null, revokedAt: null });
    expect(engine.coveringRuleOf(plan.id)).toBeNull(); expect(() => engine.start(plan.id, plan.planHash, 'agent')).toThrow();
    engine.approve(plan.id, plan.planHash, 'owner'); expect((await engine.settled(engine.start(plan.id, plan.planHash, 'agent').id)).state).toBe('succeeded');
  });
  it('honors explicit automatic permission but still rejects denied resource creation', async () => {
    configure({ ...defaultDoPolicy(), publish: 'allow', createResources: 'allow' });
    const plan = await engine.createPlan(target.id, 'publish', 'agent'); expect(engine.coveringRuleOf(plan.id)).toBe('do-policy:1');
    expect((await engine.settled(engine.start(plan.id, plan.planHash, 'agent').id)).state).toBe('succeeded');
    configure({ ...defaultDoPolicy(), publish: 'allow', createResources: 'deny' });
    await expect(engine.createPlan(target.id, 'publish', 'agent')).rejects.toMatchObject({ code: 'forbidden' });
  });
  it.each([[], ['do.inspect'], ['do.publish'], ['do.publish', 'do.create_resources', 'do.delete']])('refuses understated or invented creation operations %j', async (...ops) => {
    (fake.planSteps[1]!.input as Record<string, Json>).operations = ops as unknown as Json;
    await expect(engine.createPlan(target.id, 'publish', 'owner')).rejects.toMatchObject({ details: { reason: 'plan_changed' } });
  });
  it('keeps authority across refresh and first app ID assignment, but rejects a changed grant', async () => {
    const plan = await approved(); const settings = doSettings(target); settings.auth!.ref = 'file:refreshed'; update(settings);
    target = rt.publish.store.updateTarget(target.id, { remoteResourceId: 'new-owned-app' });
    expect((await engine.settled(engine.start(plan.id, plan.planHash, 'owner').id)).state).toBe('succeeded');
    configure(); const second = await approved(); const changed = doSettings(target); changed.auth!.grantId = 'different-grant'; update(changed);
    expect(() => engine.start(second.id, second.planHash, 'owner')).toThrow();
  });
  it('requires a new approval when a runtime secret with the same name changes', async () => {
    target = rt.publish.store.updateTarget(target.id, { secretRefs: { APP_KEY: 'file:before' } }); configure();
    const plan = await approved(); target = rt.publish.store.updateTarget(target.id, { secretRefs: { APP_KEY: 'file:after' } });
    expect(() => engine.start(plan.id, plan.planHash, 'owner')).toThrow(); expect(fake.applied).toEqual([]);
    configure(); const next = await approved(); expect((await engine.settled(engine.start(next.id, next.planHash, 'owner').id)).state).toBe('succeeded');
  });
  it('stops the next remote effect after a policy change within a step', async () => {
    let applied = false;
    fake.script['do.create'] = [ctx => { const settings = doSettings(target); settings.policy.version++; settings.policy.createResources = 'deny'; update(settings); ctx.authorize!(); applied = true; return { state: 'succeeded' }; }];
    const plan = await approved(); expect((await engine.settled(engine.start(plan.id, plan.planHash, 'owner').id)).state).toBe('failed'); expect(applied).toBe(false);
  });
});

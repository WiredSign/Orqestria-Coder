/**
 * GoLiveService (golive/service.ts): the one-time switch after the first Live publish, and the job that
 * carries merged work to Test, then Live, by the project's rules. A real runtime with FakeAdapter as
 * the host, a real repository, merges recorded as the integration service records them, and the
 * decision answered by a scripted backend: nothing reaches the network.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { m } from '@orqestria/i18n';
import { boardSnapshot } from '../../src/board.ts';
import { boardOptions } from '../../src/boardSettings.ts';
import { transaction } from '../../src/db.ts';
import { ScriptedBackend } from '../../src/execution/backend.ts';
import { git, gitText } from '../../src/git.ts';
import { ensureRulesDocument } from '../../src/golive/rules.ts';
import { GoLiveService } from '../../src/golive/service.ts';
import { DomainError } from '../../src/errors.ts';
import { OPERATIONS_KEY } from '../../src/knowledge.ts';
import type { StepOutcome } from '../../src/publish/adapters/contract.ts';
import type { DeploymentTarget } from '../../src/publish/types.ts';
import type { Runtime } from '../../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../helpers.ts';
import { FakeAdapter, type ScriptEntry } from '../publish/fakeAdapter.ts';

const ok: StepOutcome = { state: 'succeeded' };
let releases = 0;
const released = (): StepOutcome => ({ state: 'succeeded', release: { providerReleaseId: `dpl_${++releases}`, url: 'https://shop.vercel.app' } });
const STARTER_LINE = 'Finished work goes live on its own once it has passed review and tests.';
const PUBLISH = { action: 'publish', reason: 'It passed review and tests.', quote: STARTER_LINE };
const WAIT = { action: 'wait_for_person', reason: 'It changes the database.', quote: 'Work that changes the database waits for me before it goes live.' };

let dir: string | undefined;
let rt: Runtime;
let fake: FakeAdapter;
let repo: string;
let projectId: string;
let live: DeploymentTarget;
let test: DeploymentTarget | null;
let decisions: string[];
let answer: unknown;

afterEach(async () => {
  await rt?.goLive.idle();
  rt?.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

function aTarget(environment: 'test' | 'live', configuration: Record<string, unknown> = {}): DeploymentTarget {
  return rt.publish.store.createTarget({
    projectId, environment, component: 'app', provider: 'vercel', state: 'ready',
    accountRef: { teamId: 'team_1', teamName: 'Acme' }, remoteResourceId: 'prj_1', region: null, configuration: configuration as never,
  });
}

/** One full run's outcomes on the fake host; `over` replaces a step's entry. */
function script(over: Record<string, ScriptEntry> = {}): void {
  const run: Record<string, ScriptEntry> = { 'fake.preflight': ok, 'fake.build': ok, 'fake.release': released(), 'fake.verify': ok, ...over };
  for (const [key, entry] of Object.entries(run)) (fake.script[key] ??= []).push(entry);
}

/** A publish the person approves by hand. */
async function publishByHand(target: DeploymentTarget) {
  script();
  const plan = await rt.publish.createPlan(target.id, 'publish', 'person');
  rt.publish.approve(plan.id, plan.planHash, 'person');
  const run = rt.publish.startRun(plan.id, plan.planHash, 'person');
  return rt.publish.engine.settled(run.id);
}

async function setup(options: { test?: boolean; firstRelease?: boolean; testConfig?: Record<string, unknown>; quietMs?: number } = {}) {
  dir = scratchDir();
  decisions = [];
  answer = PUBLISH;
  fake = new FakeAdapter();
  const backend = new ScriptedBackend({
    script: (req) => {
      decisions.push(req.prompt);
      return { answer: typeof answer === 'string' ? answer : JSON.stringify(answer) };
    },
  });
  rt = makeRuntime(dir, {}, { backend, publishAdapters: { vercel: fake }, goLiveQuietMs: options.quietMs ?? 20 });
  repo = await makeRepo(dir);
  projectId = (await rt.projects.register({ repoPath: repo }, 't')).id;
  live = aTarget('live');
  test = options.test === false ? null : aTarget('test', options.testConfig);
  if (options.firstRelease !== false) expect((await publishByHand(live)).state).toBe('succeeded');
  rt.goLive.start();
}

/** A done work item merged into `branch`, recorded as the integration service records it. */
async function merge(title: string, options: { branch?: string; files?: Record<string, string>; id?: string } = {}): Promise<{ id: string; sha: string }> {
  for (const [path, text] of Object.entries(options.files ?? { [`${title.replace(/\W/g, '_')}.txt`]: title })) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  await git(repo, ['add', '-A']);
  await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', title]);
  const sha = await gitText(repo, ['rev-parse', 'HEAD']);
  const item = options.id ? rt.workItems.get(options.id) : rt.workItems.create({ projectId, type: 'task', title, description: `${title}, as asked.` }, 't');
  rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(item.id);
  const branch = options.branch ?? 'main';
  transaction(rt.db, () => {
    const integrationId = randomUUID();
    rt.db.prepare("INSERT INTO integrations (id, project_id, work_item_id, state, target_branch, base_sha, branch_sha, merge_sha, details, created_at) VALUES (?, ?, ?, 'completed', ?, ?, ?, ?, '{}', ?)")
      .run(integrationId, projectId, item.id, branch, sha, sha, sha, new Date().toISOString());
    rt.events.append({ projectId, type: 'integration.completed', payload: { integrationId, workItemId: item.id, targetBranch: branch, mergeSha: sha }, actor: 't' });
  });
  return { id: item.id, sha };
}

/**
 * A work item whose merge is still running (the integration runs the project's tests): it lands, with
 * its commit and its integration.completed event, when the test calls land().
 */
async function mergeLater(title: string): Promise<{ id: string; land: () => Promise<{ id: string; sha: string }> }> {
  const item = rt.workItems.create({ projectId, type: 'task', title, description: `${title}, as asked.` }, 't');
  rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(item.id);
  return { id: item.id, land: () => merge(title, { id: item.id }) };
}

/** An integration of the item that did not complete, as the integration service records it. */
function failedMerge(workItemId: string, state: 'tests_failed' | 'conflict' = 'tests_failed'): void {
  transaction(rt.db, () => {
    const integrationId = randomUUID();
    rt.db.prepare("INSERT INTO integrations (id, project_id, work_item_id, state, target_branch, base_sha, branch_sha, merge_sha, details, created_at) VALUES (?, ?, ?, ?, 'main', 'a', 'b', NULL, '{}', ?)")
      .run(integrationId, projectId, workItemId, state, new Date().toISOString());
    rt.events.append({ projectId, type: `integration.${state}`, payload: { integrationId, workItemId, targetBranch: 'main', mergeSha: null }, actor: 't' });
  });
}

/** The plans that ran on a target, oldest first, with the commit each published. */
function ran(target: DeploymentTarget): string[] {
  return rt.publish.store.plansFor(target.id, ['used']).filter((plan) => plan.kind === 'publish').map((plan) => plan.sourceRevision.sha).reverse();
}

const settled = () => rt.goLive.idle();

describe('the switch', () => {
  it('status is unavailable before the first Live release, unanswered after it', async () => {
    await setup({ firstRelease: false });
    expect(rt.goLive.status(projectId).state).toBe('unavailable');
    expect(() => rt.goLive.turnOn(projectId, 'gabor')).toThrow();
    await publishByHand(live);
    expect(rt.goLive.status(projectId)).toMatchObject({ state: 'unanswered', documentId: null, testAccessKey: true });
  });

  it('turnOn creates rules on Live and Test, the document, and the Live column', async () => {
    await setup();
    const status = rt.goLive.turnOn(projectId, 'gabor');
    expect(status.state).toBe('on');
    const doc = rt.knowledge.list(projectId).find((d) => d.canonicalKey === OPERATIONS_KEY)!;
    expect(status.documentId).toBe(doc.id);
    const liveRules = rt.publish.store.rulesFor(live.id);
    const testRules = rt.publish.store.rulesFor(test!.id);
    expect(liveRules).toEqual([expect.objectContaining({ allowed: ['new_release'], costLimit: { amount: 0, currency: 'USD', period: 'month' }, requireTestFirst: true, createdBy: 'gabor', expiresAt: null, revokedAt: null })]);
    expect(testRules).toEqual([expect.objectContaining({ requireTestFirst: false, createdBy: 'gabor', expiresAt: null })]);
    expect(boardOptions(rt.db, projectId).deployColumn).toBe(true);
    expect(rt.projects.get(projectId).settings['goLive']).toMatchObject({ state: 'on', ruleIds: [liveRules[0]!.id, testRules[0]!.id], by: 'gabor' });
    // Twice is once.
    rt.goLive.turnOn(projectId, 'gabor');
    expect(rt.publish.store.rulesFor(live.id)).toHaveLength(1);
  });

  it('Live does not need Test first when Test can only be checked through Vercel', async () => {
    await setup({ testConfig: { automationBypass: false } });
    expect(rt.goLive.status(projectId).testAccessKey).toBe(false);
    rt.goLive.turnOn(projectId, 'gabor');
    expect(rt.publish.store.rulesFor(live.id)[0]!.requireTestFirst).toBe(false);
  });

  it('turnOff revokes exactly the switch rules', async () => {
    await setup();
    const own = rt.publish.createRule({ targetId: live.id, costLimit: { amount: 5, currency: 'USD', period: 'month' } }, 'gabor');
    rt.goLive.turnOn(projectId, 'gabor');
    expect(rt.goLive.turnOff(projectId, 'gabor').state).toBe('off');
    const rules = rt.publish.store.rulesFor(live.id);
    expect(rules.find((r) => r.id === own.id)!.revokedAt).toBeNull();
    expect(rules.filter((r) => r.id !== own.id).every((r) => r.revokedAt !== null)).toBe(true);
    expect(rt.publish.store.rulesFor(test!.id).every((r) => r.revokedAt !== null)).toBe(true);
  });
});

describe('the job', () => {
  it('publishes completed merges when Deploy is disabled without enabling the column', async () => {
    await setup();
    script();
    script();
    const a = await merge('Automatic board delivery');
    await settled();
    expect(ran(live).at(-1)).toBe(a.sha);
    expect(ran(test!)).toEqual([a.sha]);
    expect(boardOptions(rt.db, projectId).deployColumn).toBe(false);
  });

  it('publishes a merge that landed while Orqestria was off once it is on again', async () => {
    await setup();
    script();
    script();
    await rt.power.set(false);
    const a = await merge('Merged while off');
    await settled();
    expect(ran(live)).not.toContain(a.sha);
    await rt.power.set(true);
    await settled();
    expect(ran(live).at(-1)).toBe(a.sha);
  });

  it('publishes a merge whose job was still waiting when Orqestria stopped, at the next start', async () => {
    await setup({ quietMs: 60_000 });
    script();
    script();
    const a = await merge('Merged before a restart');
    rt.goLive.stop();
    const again = new GoLiveService({
      db: rt.db, events: rt.events, projects: rt.projects, knowledge: rt.knowledge, publish: rt.publish, boardSettings: rt.boardSettings,
      agent: { backend: new ScriptedBackend({ script: () => ({ answer: JSON.stringify(PUBLISH) }) }), providers: rt.providers, home: dir!, cwd: join(dir!, 'agent-work') },
      locale: () => 'en', quietMs: 20,
    });
    again.start();
    await again.idle();
    again.stop();
    expect(ran(live).at(-1)).toBe(a.sha);
  });

  it('publishes nothing while a project run is active (autonomous project run design §4)', async () => {
    await setup();
    rt.db.prepare("UPDATE projects SET settings = json_set(settings, '$.projectRun', json(?)) WHERE id = ?").run(JSON.stringify({ id: 'run', status: 'active' }), projectId);
    rt.goLive.turnOn(projectId, 'gabor');
    await settled();
    const before = { live: [...ran(live)], test: [...ran(test!)] };
    script();
    script();
    const night = await merge('Night slice');
    await settled();
    expect(ran(live)).toEqual(before.live);
    expect(ran(test!)).toEqual(before.test);
    expect([...ran(live), ...ran(test!)]).not.toContain(night.sha);
  });

  it('stops board-triggered automatic publishing when Deploy is enabled again', async () => {
    await setup();
    script();
    script();
    const first = await merge('First automatic delivery');
    await settled();
    expect(ran(live).at(-1)).toBe(first.sha);
    rt.boardSettings.save(projectId, { deployColumn: true }, 'person');
    expect(rt.publish.store.rulesFor(live.id).filter(rule => rule.createdBy === 'orqestria:board').every(rule => rule.revokedAt !== null)).toBe(true);
    await merge('Wait in Deploy');
    await settled();
    expect(decisions).toHaveLength(1);
    expect(ran(live).at(-1)).toBe(first.sha);
  });

  it('rechecks the Deploy gate after Test before publishing to production', async () => {
    await setup();
    script({ 'fake.verify': () => {
      rt.boardSettings.save(projectId, { deployColumn: true }, 'person');
      return ok;
    } });
    script();
    const before = rt.publish.store.liveRelease(live.id)!.revision;
    const a = await merge('Pause before production');
    await settled();
    expect(ran(test!)).toEqual([a.sha]);
    expect(rt.publish.store.liveRelease(live.id)!.revision).toBe(before);
  });

  it('does not create a deployment when no live workflow exists', async () => {
    await setup({ firstRelease: false });
    await merge('No production target');
    await settled();
    expect(ran(live)).toEqual([]);
    expect(decisions).toEqual([]);
  });

  it('publishes a merge to Test, then Live, when the rules allow it', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    script();
    script();
    const a = await merge('Checkout button');
    await settled();
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toContain('Checkout button');
    expect(ran(test!)).toEqual([a.sha]);
    expect(ran(live).at(-1)).toBe(a.sha);
    expect(rt.publish.store.liveRelease(live.id)!.revision).toBe(a.sha);
  });

  it('holds the publish when the rules say wait', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    answer = WAIT;
    const a = await merge('Order history');
    await settled();
    expect(ran(test!)).toEqual([]);
    expect(rt.goLive.store.item(a.id)).toMatchObject({ state: 'waiting', reason: { code: 'rules', reason: WAIT.reason, quote: WAIT.quote } });
    expect(rt.goLive.store.entriesFor(a.id)).toEqual([expect.objectContaining({ kind: 'waiting', payload: { reason: { code: 'rules', reason: WAIT.reason, quote: WAIT.quote } } })]);
  });

  it('waits when the rules document is missing', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    const doc = rt.knowledge.list(projectId).find((d) => d.canonicalKey === OPERATIONS_KEY)!;
    const latestContent = rt.knowledge.latestContent.bind(rt.knowledge);
    const unavailable = vi.spyOn(rt.knowledge, 'latestContent').mockImplementation(id => id === doc.id ? null : latestContent(id));
    const a = await merge('Checkout button');
    await settled();
    expect(decisions).toEqual([]);
    expect(rt.goLive.store.item(a.id)).toMatchObject({ state: 'waiting', reason: { code: 'no_decision' } });
    unavailable.mockRestore();
  });

  it('an answer that is not a decision waits', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    answer = { ...PUBLISH, quote: 'Always publish everything.' };
    const a = await merge('Checkout button');
    await settled();
    expect(ran(test!)).toEqual([]);
    expect(rt.goLive.store.item(a.id)!.reason).toEqual({ code: 'no_decision' });
  });

  it('a held item stops later merges until a grant', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    const a = await (async () => {
      const merged = await merge('Order history');
      return merged;
    })();
    rt.goLive.hold([a.id], 'gabor');
    await settled();
    const b = await merge('Checkout button');
    await settled();
    expect(rt.goLive.store.item(b.id)).toMatchObject({ state: 'waiting', reason: { code: 'behind', title: 'Order history' } });
    expect(ran(test!)).toEqual([]);
    const before = decisions.length;
    const c0 = await mergeLater('Search');
    rt.goLive.grant(projectId, [c0.id], 'gabor');
    script();
    script();
    const c = await c0.land();
    await settled();
    expect(decisions).toHaveLength(before);
    expect(ran(test!)).toEqual([c.sha]);
    expect(ran(live).at(-1)).toBe(c.sha);
  });

  it('a grant with the switch off uses temporary rules and revokes them after', async () => {
    await setup();
    expect(rt.goLive.status(projectId).state).toBe('unanswered');
    const a0 = await mergeLater('Checkout button');
    const grant = rt.goLive.grant(projectId, [a0.id], 'gabor');
    expect(grant.ruleIds).toHaveLength(2);
    expect(rt.publish.store.rulesFor(live.id)[0]).toMatchObject({ requireTestFirst: false, createdBy: 'gabor' });
    script();
    script();
    const a = await a0.land();
    await settled();
    expect(decisions).toEqual([]);
    expect(ran(live).at(-1)).toBe(a.sha);
    expect(rt.publish.store.rulesFor(live.id).every((r) => r.revokedAt !== null)).toBe(true);
    expect(rt.publish.store.rulesFor(test!.id).every((r) => r.revokedAt !== null)).toBe(true);
    // Without a grant or the switch, a merge goes nowhere.
    await merge('Search');
    await settled();
    expect(ran(live).at(-1)).toBe(a.sha);
  });

  it('a grant waits for the merge it was given for', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    const a0 = await mergeLater('Checkout button');
    rt.goLive.grant(projectId, [a0.id], 'gabor');
    await settled();
    expect(rt.goLive.store.openGrant(projectId, new Date())).not.toBeNull();
    script();
    script();
    await a0.land();
    await settled();
    expect(rt.goLive.store.openGrant(projectId, new Date())).toBeNull();
  });

  it('not covered says why', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    const blocking = fake.plan.bind(fake);
    fake.plan = async (input) => ({ ...(await blocking(input)), blockers: [{ code: 'missing_secret', params: { name: 'API_KEY' } }] });
    const a = await merge('Checkout button');
    await settled();
    expect(rt.goLive.store.item(a.id)!.reason).toEqual({ code: 'not_covered', refusal: 'blocked' });
  });

  it('coalesces merges that come together', async () => {
    // Long enough that both merges land within one quiet moment, however busy the machine is.
    await setup({ quietMs: 1500 });
    rt.goLive.turnOn(projectId, 'gabor');
    script();
    script();
    await merge('Checkout button');
    const b = await merge('Order history');
    await settled();
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toContain('Checkout button');
    expect(decisions[0]).toContain('Order history');
    expect(ran(test!)).toEqual([b.sha]);
    expect(ran(live).at(-1)).toBe(b.sha);
    expect(ran(live)).toHaveLength(2);
  });

  it('waits for a run that holds the target', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    let finish!: (outcome: StepOutcome) => void;
    const gate = new Promise<StepOutcome>((resolve) => {
      finish = resolve;
    });
    script({ 'fake.release': () => gate });
    const plan = await rt.publish.createPlan(live.id, 'publish', 'person');
    rt.publish.approve(plan.id, plan.planHash, 'person');
    const manual = rt.publish.startRun(plan.id, plan.planHash, 'person');
    script();
    script();
    const a = await merge('Checkout button');
    await new Promise((resolve) => setTimeout(resolve, 100));
    finish(released());
    await rt.publish.engine.settled(manual.id);
    await settled();
    expect(ran(live).at(-1)).toBe(a.sha);
  });

  it('a Test that only Vercel checked still goes Live when Live does not need Test first', async () => {
    await setup({ testConfig: { automationBypass: false } });
    rt.goLive.turnOn(projectId, 'gabor');
    script({ 'fake.verify': (ctx) => {
      ctx.checkpoint({ verifiedBy: 'provider', checks: [] });
      return ok;
    } });
    script();
    const a = await merge('Checkout button');
    await settled();
    expect(rt.publish.store.latestRun(test!.id, ['publish'])!.state).toBe('partially_succeeded');
    expect(ran(live).at(-1)).toBe(a.sha);
  });

  it('a failed Test publish waits, and Live is not touched', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    script({ 'fake.build': { state: 'failed', error: { reason: 'build_failed' }, transient: false } });
    const a = await merge('Checkout button');
    await settled();
    expect(rt.goLive.store.item(a.id)!.reason).toMatchObject({ code: 'test_failed' });
    expect(ran(live)).toHaveLength(1);
  });

  it('another branch gives an other_branch entry and no publish', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    const a = await merge('Checkout button', { branch: 'develop' });
    await settled();
    expect(decisions).toEqual([]);
    expect(rt.goLive.store.entriesFor(a.id)).toEqual([expect.objectContaining({ kind: 'other_branch', payload: { branch: 'develop' } })]);
  });

  it('a project with a Deploy column and no automatic go-live is left alone', async () => {
    await setup();
    rt.boardSettings.save(projectId, { deployColumn: true }, 'person');
    await merge('Checkout button');
    await settled();
    expect(decisions).toEqual([]);
    expect(ran(test!)).toEqual([]);
  });

  it('carries a migration as a database change to the decision', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    ensureRulesDocument(rt.knowledge, projectId, 'gabor');
    answer = WAIT;
    await merge('Order history', { files: { 'database/migrations/2026_10_22_orders.php': '<?php' } });
    await settled();
    expect(decisions[0]).toMatch(/Order history[\s\S]*changes the database: yes/);
  });
});

describe('what went live', () => {
  const noticesOf = () => rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === 'notice.posted').map((e) => e.payload['notice'] as { type: string; what?: string });

  it('a Live release marks the items it carries live, and only those', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    const elsewhere = await merge('Elsewhere', { branch: 'develop' });
    script();
    script();
    const a = await merge('Checkout button');
    await settled();
    const release = rt.publish.store.liveRelease(live.id)!;
    expect(rt.goLive.store.item(a.id)).toMatchObject({ state: 'live', releaseId: release.id, reason: null });
    expect(rt.goLive.store.item(elsewhere.id)).toBeNull();
    expect(rt.goLive.store.entriesFor(a.id).map((e) => [e.kind, e.payload['environment'], e.payload['by']])).toEqual([['published', 'test', 'rules'], ['published', 'live', 'rules']]);
    expect(rt.goLive.store.entriesFor(a.id)[1]!.payload).toMatchObject({ sha: a.sha, subject: 'Checkout button', url: 'https://shop.vercel.app', quote: STARTER_LINE });
    expect(noticesOf().filter((n) => n.type === 'golive')).toEqual([expect.objectContaining({ what: 'published' })]);
  });

  it('a manual publish from the Publish page also records entries, by person', async () => {
    await setup();
    rt.boardSettings.save(projectId, { deployColumn: true }, 'person');
    const a = await merge('Checkout button');
    await settled();
    expect(rt.goLive.store.item(a.id)).toBeNull();
    await publishByHand(live);
    await settled();
    expect(rt.goLive.store.item(a.id)).toMatchObject({ state: 'live' });
    expect(rt.goLive.store.entriesFor(a.id)).toEqual([expect.objectContaining({ kind: 'published', payload: expect.objectContaining({ environment: 'live', by: 'person' }) })]);
  });

  it('a grant publishes by person', async () => {
    await setup();
    const a0 = await mergeLater('Checkout button');
    rt.goLive.grant(projectId, [a0.id], 'gabor');
    script();
    script();
    const a = await a0.land();
    await settled();
    expect(rt.goLive.store.entriesFor(a.id).at(-1)!.payload).toMatchObject({ environment: 'live', by: 'person' });
  });

  it('timeline shows go-live entries with their link', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    script();
    script();
    const a = await merge('Checkout button');
    await settled();
    const entries = rt.conversation.timeline(a.id).filter((e) => e.kind === 'golive');
    expect(entries.map((e) => e.title)).toEqual([m.srv_work_timeline_golive_published_test(), m.srv_work_timeline_golive_published_live()]);
    expect(entries[1]!.body).toContain('https://shop.vercel.app');
    expect(entries[1]!.body).toContain(STARTER_LINE);
    expect(entries[1]!.link).toEqual({ kind: 'url', url: 'https://shop.vercel.app' });
  });

  it('a waiting entry says why in plain words and leads to Publish', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    const blocking = fake.plan.bind(fake);
    fake.plan = async (input) => ({ ...(await blocking(input)), blockers: [{ code: 'missing_secret', params: { name: 'API_KEY' } }] });
    const a = await merge('Checkout button');
    await settled();
    const [entry] = rt.conversation.timeline(a.id).filter((e) => e.kind === 'golive');
    expect(entry).toMatchObject({ title: m.srv_work_timeline_golive_waiting(), body: m.srv_work_golive_refusal_blocked(), link: { kind: 'publish' } });
    expect(noticesOf().filter((n) => n.type === 'golive')).toEqual([expect.objectContaining({ what: 'waiting' })]);
  });

  it('a failed publish is an entry and a notice', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    script({ 'fake.build': { state: 'failed', error: { reason: 'build_failed' }, transient: false } });
    const a = await merge('Checkout button');
    await settled();
    expect(rt.goLive.store.entriesFor(a.id).map((e) => e.kind)).toEqual(['failed', 'waiting']);
    expect(noticesOf().filter((n) => n.type === 'golive').map((n) => n.what)).toEqual(['failed', 'waiting']);
  });

  it('board cards are live only after a Live release, and the snapshot says goLive', async () => {
    await setup();
    expect(boardSnapshot(rt, projectId).goLive).toBe(false);
    rt.goLive.turnOn(projectId, 'gabor');
    expect(boardSnapshot(rt, projectId).goLive).toBe(true);
    answer = WAIT;
    const a = await merge('Checkout button');
    await settled();
    expect(boardSnapshot(rt, projectId).cards.find((c) => c.id === a.id)!.live).toBe(false);
    rt.goLive.grant(projectId, [a.id], 'gabor');
    script();
    script();
    await settled();
    expect(boardSnapshot(rt, projectId).cards.find((c) => c.id === a.id)!.live).toBe(true);
  });
});

describe('the review fixes', () => {
  it('a grant waits for the merge it was given for, and does not publish earlier work without it', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    answer = WAIT;
    const a = await merge('Order history');
    await settled();
    expect(rt.goLive.store.item(a.id)!.reason).toMatchObject({ code: 'rules' });
    const b0 = await mergeLater('Checkout button');
    rt.goLive.grant(projectId, [b0.id], 'gabor');
    await settled();
    // b's merge still runs its tests: nothing went out with the grant meanwhile.
    expect(ran(live)).toHaveLength(1);
    expect(rt.goLive.store.openGrant(projectId, new Date())).not.toBeNull();
    script();
    script();
    const b = await b0.land();
    await settled();
    expect(ran(live).at(-1)).toBe(b.sha);
    expect(rt.goLive.store.item(a.id)!.state).toBe('live');
  });

  it('a merge that fails drops its grant and the rules made for it', async () => {
    await setup();
    const x = await mergeLater('Checkout button');
    const grant = rt.goLive.grant(projectId, [x.id], 'gabor');
    failedMerge(x.id);
    await settled();
    expect(rt.goLive.store.openGrant(projectId, new Date())).toBeNull();
    for (const id of grant.ruleIds) expect(rt.publish.store.rule(id)!.revokedAt).not.toBeNull();
  });

  it('a publish that cannot start waits and says why', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    const drafting = fake.plan.bind(fake);
    fake.plan = async () => {
      throw new Error('the host did not answer');
    };
    const a = await merge('Checkout button');
    await settled();
    expect(rt.goLive.store.item(a.id)).toMatchObject({ state: 'waiting', reason: { code: 'publish_error' } });
    expect(rt.goLive.store.entriesFor(a.id).at(-1)).toMatchObject({ kind: 'waiting' });
    fake.plan = drafting;
  });

  it('a publish that another run blocks waits as busy, and its grant stays open', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    const start = rt.publish.startRun.bind(rt.publish);
    rt.publish.startRun = () => {
      throw new DomainError('conflict', m.srv_publish_run_active(), { reason: 'run_active' });
    };
    const a0 = await mergeLater('Checkout button');
    rt.goLive.grant(projectId, [a0.id], 'gabor');
    const a = await a0.land();
    await settled();
    expect(rt.goLive.store.item(a.id)!.reason).toEqual({ code: 'busy' });
    expect(rt.goLive.store.openGrant(projectId, new Date())).not.toBeNull();
    rt.publish.startRun = start;
  });

  it('transient waits do not hold later merges', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    answer = 'not a decision';
    const a = await merge('Checkout button');
    await settled();
    expect(rt.goLive.store.item(a.id)!.reason).toEqual({ code: 'no_decision' });
    answer = PUBLISH;
    script();
    script();
    const b = await merge('Order history');
    await settled();
    expect(ran(live).at(-1)).toBe(b.sha);
    expect(rt.goLive.store.item(a.id)!.state).toBe('live');
  });

  it('work that no rule covered does not hold the next merge: the next publish is checked again', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    const blocking = fake.plan.bind(fake);
    fake.plan = async (input) => ({ ...(await blocking(input)), blockers: [{ code: 'missing_secret', params: { name: 'API_KEY' } }] });
    const a = await merge('Checkout button');
    await settled();
    expect(rt.goLive.store.item(a.id)!.reason).toEqual({ code: 'not_covered', refusal: 'blocked' });
    fake.plan = blocking;
    script();
    script();
    const b = await merge('Order history');
    await settled();
    expect(ran(live).at(-1)).toBe(b.sha);
    expect(rt.goLive.store.item(a.id)!.state).toBe('live');
  });

  it('new items behind held work name what holds them', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    const a = await merge('Order history');
    rt.goLive.hold([a.id], 'gabor');
    await settled();
    const b = await merge('Checkout button');
    await settled();
    expect(rt.goLive.store.item(b.id)!.reason).toEqual({ code: 'behind', title: 'Order history' });
  });

  it('a rollback by hand takes the work back out of Live and holds it', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    script();
    script();
    const a = await merge('Checkout button');
    await settled();
    expect(rt.goLive.store.item(a.id)!.state).toBe('live');
    const lastLive = rt.publish.store.latestRun(live.id, ['publish'])!;
    // Back to the version the setup published by hand, which does not hold the work.
    const before = rt.publish.store.releases(live.id).find((release) => release.revision !== a.sha)!;
    const drafting = fake.plan.bind(fake);
    fake.plan = async (input) => ({ ...(await drafting(input)), rollbackPlan: { capability: 'code', previousReleaseId: before.providerReleaseId } });
    fake.script['fake.rollback'] = [{ state: 'succeeded', release: { providerReleaseId: before.providerReleaseId, url: 'https://shop.vercel.app' } }];
    fake.planSteps = [{ key: 'fake.rollback', kind: 'release', effect: 'remote', retry: 'reconcile', abortable: false, input: {} }];
    const plan = await rt.publish.rollbackPlan(lastLive.id, 'person');
    rt.publish.approve(plan.id, plan.planHash, 'person');
    await rt.publish.engine.settled(rt.publish.startRun(plan.id, plan.planHash, 'person').id);
    await settled();
    expect(rt.goLive.store.item(a.id)).toMatchObject({ state: 'waiting', reason: { code: 'rolled_back' } });
    expect(boardSnapshot(rt, projectId).cards.find((c) => c.id === a.id)!.live).toBe(false);
  });

  it('a restart publishes nothing without a merge or a grant', async () => {
    await setup();
    rt.goLive.turnOn(projectId, 'gabor');
    answer = 'not a decision';
    await merge('Checkout button');
    await settled();
    const asked = decisions.length;
    answer = PUBLISH;
    const again = new GoLiveService({
      db: rt.db, events: rt.events, projects: rt.projects, knowledge: rt.knowledge, publish: rt.publish, boardSettings: rt.boardSettings,
      agent: { backend: new ScriptedBackend({ script: () => ({ answer: JSON.stringify(PUBLISH) }) }), providers: rt.providers, home: dir!, cwd: join(dir!, 'agent-work') },
      locale: () => 'en', quietMs: 20,
    });
    again.start();
    await again.idle();
    again.stop();
    expect(decisions).toHaveLength(asked);
    expect(ran(live)).toHaveLength(1);
  });

  it('a Test set up after the switch is left out until the switch is set again', async () => {
    await setup({ test: false });
    rt.goLive.turnOn(projectId, 'gabor');
    test = aTarget('test');
    script();
    const a = await merge('Checkout button');
    await settled();
    expect(ran(test)).toEqual([]);
    expect(ran(live).at(-1)).toBe(a.sha);
  });
});

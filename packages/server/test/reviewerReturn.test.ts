/** Missing exact reviewer models resume from durable artifacts, never by rebuilding or changing seats. */
import { createHttpServer } from '../src/http.ts';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelList } from '@orqestria/providers';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeListModels, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const opened: Array<{ rt: Runtime; dir: string }> = [];
afterEach(() => { for (const value of opened.splice(0)) { value.rt.close(); cleanup(value.dir); } });
const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'checked', findings: [] });
const writer: ScriptFn = async request => {
  if (request.role === 'reviewer') return { answer: APPROVE };
  if (request.mode === 'workspace_write') writeFileSync(join(request.cwd, 'report.txt'), 'Preserved inventory report\n');
  return { answer: 'Report ready' };
};

async function blocked(two = false, supervised = false) {
  const dir = scratchDir();
  const state = { returned: false, source: 'live' as ModelList['source'], model: 'gpt-6-astra', duplicate: false,
    auth: 'logged_in', reject: false, reviewsBeforeMissing: false, listings: 0, alternative: false };
  const backend = new ScriptedBackend({ script: request => state.reject && request.role === 'reviewer'
    ? { ok: false, errorClass: 'model_unsupported' } : writer(request) });
  const createProviders = () => new ProviderHealthService({ cwd: dir,
    probeFn: async (adapter, cwd) => ({ ...await fakeProbe!(adapter, cwd),
      ...(adapter.id === 'codex' ? { auth: { state: state.auth as 'logged_in', source: 'test' } } : {}) }),
    listModelsFn: async (adapter, cwd) => {
      const list = { ...await fakeListModels!(adapter, cwd), source: 'live' as const };
      if (adapter.id !== 'codex') return list;
      state.listings++;
      const models = state.returned ? [state.model, ...(state.duplicate ? [state.model] : []), ...(state.alternative ? ['gpt-6-sol'] : [])] : [];
      return { ...list, source: state.source, models, options: list.options?.filter(option => models.includes(option.id)) };
    },
  });
  const providers = createProviders();
  const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend, providers });
  opened.push({ rt, dir });
  await providers.get();
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const lead = rt.agents.create({ name: 'Report author', role: 'Lead developer', provider: 'claude-code', preferredModel: 'opus' }, 'test');
  const reviewer = rt.agents.create({ name: 'Inventory verifier', role: 'Code reviewer', provider: 'codex', preferredModel: 'gpt-6-astra' }, 'test');
  const first = two ? rt.agents.create({ name: 'Document verifier', role: 'Code reviewer', provider: 'antigravity', preferredModel: 'gemini-4-argon-high' }, 'test') : null;
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Validate the inventory report',
    acceptance: ['Preserve quantities and obtain every assigned review'],
    runPolicy: { models: { [reviewer.id]: { provider: 'codex', model: 'gpt-6-astra', effort: null },
      ...(first ? { [first.id]: { provider: 'antigravity' as const, model: 'gemini-4-argon-high', effort: null } } : {}) } },
  }, 'test');
  rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: lead.id,
    reviewerAgentIds: [...(first ? [first.id] : []), reviewer.id] } }, 'test');
  let taskId: string | null = null;
  if (supervised) {
    rt.projectLead.initialize(project.id, { agentId: lead.id, autonomy: 'autonomous', instructions: 'Complete the agreed report.' }, 'person');
    const conversationId = randomUUID(), stamp = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(conversationId, project.id, 'Report delivery', 'person', stamp, stamp);
    const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: lead.id, originMessageId: null,
      title: 'Deliver the verified report', summary: 'Preserve the accepted scope', consult: [], path: 'chat', autonomy: 'autonomous', status: 'running',
      settings: { ...HUB_TASK_DEFAULTS, mergeAtEnd: false, restarts: 0, projectLead: { agentId: lead.id, revision: 1 } },
    }, 'person');
    taskId = task.id;
    rt.chat.tasks.update(task.id, { workItemIds: [item.id] }, 'test');
  }
  if (first) {
    const models = providers.models.bind(providers);
    providers.models = async (provider, force) => {
      if (provider === 'codex' && !state.returned) {
        // Controlled provider latency: the already-running independent review becomes durable first.
        for (let i = 0; i < 2000; i++) {
          const run = rt.orchestrator.latestRun(item.id);
          const attempt = run && rt.orchestrator.attempts(run.id).find(value => value.phase === 'implementation');
          if (attempt && rt.orchestrator.reviews(attempt.id).some(value => value.reviewerAgentId === first.id)) {
            state.reviewsBeforeMissing = true;
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 5));
        }
      }
      return models(provider, force);
    };
  }
  await rt.orchestrator.recover().orphansStopped;
  await rt.orchestrator.start(item.id, 'test');
  await rt.orchestrator.waitForIdle();
  const run = rt.orchestrator.latestRun(item.id)!;
  const attempt = rt.orchestrator.attempts(run.id).find(value => value.phase === 'implementation')!;
  expect(run.blockedDetail).toMatchObject({ code: 'no_engine' });
  expect(attempt.artifactId).not.toBeNull();
  expect(attempt.selection.reviewerRouteWaits).toMatchObject([{ agentId: reviewer.id }]);
  return { rt, dir, state, backend, providers, createProviders, project, item, reviewer, first, run, attempt, taskId };
}

const providersSnapshot = (value: Awaited<ReturnType<typeof blocked>>) => value.providers.cachedModels('codex');

const refresh = async (value: Awaited<ReturnType<typeof blocked>>) => {
  await value.providers.models('codex', true);
  await value.rt.orchestrator.waitForIdle();
};

describe('exact reviewer route return checkpoints', () => {
  it('projects only a scheduled and still authorized reviewer wait through HTTP', async () => {
    const value = await blocked();
    const { rt, item, run, attempt, backend, reviewer } = value;
    const savedWait = (attempt.selection.reviewerRouteWaits as Array<{ nextCheckAt: string }>)[0]!;
    const server = createHttpServer(rt, { token: 'fixture-token', allowedOrigins: [] });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const read = async () => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/work-items/${item.id}/run`,
        { headers: { Authorization: 'Bearer fixture-token' } });
      expect(response.status).toBe(200);
      return await response.json() as { state: string; recoveryActivity?: { state: string; condition?: string; until?: string | null } };
    };
    const stopped = async () => expect((await read()).recoveryActivity).toMatchObject({ state: 'stopped' });
    const waiting = async () => expect((await read()).recoveryActivity).toEqual({ state: 'waiting', condition: 'provider',
      until: savedWait.nextCheckAt });
    const selection = (over: object) => rt.db.prepare('UPDATE phase_attempts SET selection = ? WHERE id = ?')
      .run(JSON.stringify({ ...attempt.selection, reviewerRouteWaits: [{ ...savedWait, ...over }] }), attempt.id);
    try {
      await stopped(); // A one-off runtime has no polling loop.
      rt.orchestrator.startFollowups();
      await waiting();
      rt.monitor.setPaused('codex', true, 'person'); await stopped();
      rt.monitor.setPaused('codex', false, 'person'); await waiting();
      rt.settings.update({ 'runtime.enabled': false }, 'person'); await stopped();
      rt.settings.update({ 'runtime.enabled': true }, 'person'); await waiting();
      rt.agents.update(reviewer.id, { active: false }, 'person'); await stopped();
      rt.agents.update(reviewer.id, { active: true }, 'person'); await waiting();
      const licence = vi.spyOn(rt.licence, 'allowsAgents').mockReturnValue(false);
      await stopped(); licence.mockRestore(); await waiting();
      selection({ expiresAt: new Date(0).toISOString() }); await stopped();
      selection({ checks: 6 }); await stopped();
      selection({ binding: 'obsolete-scope' }); await stopped();
      selection({ resumedAt: new Date().toISOString() }); await stopped();
      selection({}); await waiting();
      rt.db.prepare('UPDATE runs SET execution_count = ? WHERE id = ?').run(run.budget.maxExecutions, run.id);
      await stopped();
      rt.db.prepare('UPDATE runs SET execution_count = ? WHERE id = ?').run(run.executionCount, run.id);
      await waiting();
      const finished: unknown[] = [];
      rt.events.subscribe(event => { if (event.type === 'review.route_checked') finished.push(event.payload); });
      const health = await value.providers.get();
      const get = vi.spyOn(value.providers, 'get');
      let release!: () => void;
      get.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(health); }));
      selection({ checks: 5, nextCheckAt: new Date(0).toISOString() });
      rt.orchestrator.resumeFollowups();
      expect((await read()).recoveryActivity).toEqual({ state: 'waiting', condition: 'provider', until: null });
      release(); await rt.orchestrator.waitForIdle(); get.mockRestore();
      await stopped(); // The final probe finished; no seventh check is scheduled.
      expect(finished).toEqual([expect.objectContaining({ workItemId: item.id })]);
      selection({}); await waiting();
      expect(backend.calls.filter(call => call.role === 'lead')).toHaveLength(1);
      expect(backend.calls.filter(call => call.role === 'reviewer')).toHaveLength(0);
      value.state.returned = true;
      await refresh(value);
      const completed = await read();
      expect(completed.state).toBe('completed');
      expect(completed.recoveryActivity).toBeUndefined();
      expect(rt.orchestrator.attempts(run.id).find(a => a.id === attempt.id)!.artifactId).toBe(attempt.artifactId);
      expect(backend.calls.filter(call => call.role === 'lead')).toHaveLength(1);
      expect(backend.calls.filter(call => call.role === 'reviewer')).toHaveLength(1);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it('retains the first review and executes only the second seat once after a duplicate refresh', async () => {
    const value = await blocked(true);
    const { rt, backend, state, attempt, item, reviewer, first } = value;
    expect(state.reviewsBeforeMissing).toBe(true);
    const reviews = rt.orchestrator.reviews(attempt.id);
    expect(reviews).toMatchObject([{ reviewerAgentId: first!.id, verdict: 'approved' }]);
    state.returned = true;
    await Promise.all([refresh(value), refresh(value)]);
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(rt.orchestrator.reviews(attempt.id)).toHaveLength(2);
    expect(rt.orchestrator.reviews(attempt.id).find(review => review.reviewerAgentId === first!.id)).toEqual(reviews[0]);
    expect(backend.calls.filter(call => call.role === 'lead')).toHaveLength(1);
    expect(backend.calls.filter(call => call.role === 'reviewer' && call.agent.id === reviewer.id)).toHaveLength(1);
    expect(backend.calls.filter(call => call.role === 'reviewer' && call.agent.id === first!.id)).toHaveLength(1);
    expect(rt.orchestrator.attempts(value.run.id).filter(value => value.phase === 'implementation')).toHaveLength(1);
  });

  it('recovers the committed queue after stopping between catalog return and reviewer dispatch', async () => {
    const value = await blocked(true);
    let stopped = false;
    value.providers.onModels(catalog => {
      if (catalog.provider === 'codex' && value.state.returned && !stopped) {
        expect(value.rt.orchestrator.latestRun(value.item.id)!.state).toBe('active');
        expect(value.rt.orchestrator.attempts(value.run.id).find(attempt => attempt.id === value.attempt.id)!.selection.reviewerRouteWaits)
          .toMatchObject([{ agentId: value.reviewer.id, resumedAt: expect.any(String) }]);
        stopped = true;
        value.rt.close();
        opened.splice(opened.findIndex(entry => entry.rt === value.rt), 1);
      }
    });
    value.state.returned = true;
    await value.providers.models('codex', true);
    expect(stopped).toBe(true);
    expect(value.backend.calls.filter(call => call.role === 'reviewer' && call.agent.id === value.reviewer.id)).toHaveLength(0);
    const backend = new ScriptedBackend({ script: writer });
    const providers = value.createProviders();
    const rt = makeRuntime(value.dir, {}, { backend, providers });
    opened.push({ rt, dir: value.dir });
    await providers.get();
    await rt.orchestrator.recover().orphansStopped;
    await providers.models('codex', true);
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(value.item.id)!.state).toBe('completed');
    expect(backend.calls.filter(call => call.role === 'lead')).toHaveLength(0);
    expect(backend.calls.filter(call => call.role === 'reviewer').map(call => call.agent.id)).toEqual([value.reviewer.id]);
    expect(rt.orchestrator.reviews(value.attempt.id)).toHaveLength(2);
    expect(rt.orchestrator.attempts(value.run.id).filter(attempt => attempt.phase === 'implementation')).toHaveLength(1);
  });

  it.each(['missing', 'fallback', 'different_model', 'ambiguous', 'signed_out', 'unknown_auth', 'disabled',
    'provider_paused', 'runtime_off', 'stale_snapshot', 'changed_pin', 'changed_scope', 'budget_spent'] as const)
    ('does not wake or change authority when %s', async reason => {
      const value = await blocked();
      const { rt, state, item, reviewer, backend, run, attempt } = value;
      state.returned = reason !== 'missing';
      if (reason === 'fallback') state.source = 'fallback';
      if (reason === 'different_model') state.model = 'gpt-6-sol';
      if (reason === 'ambiguous') state.duplicate = true;
      if (reason === 'signed_out' || reason === 'unknown_auth') {
        state.auth = reason === 'signed_out' ? 'logged_out' : 'unknown';
        await rt.providers.get(true);
      }
      if (reason === 'disabled') rt.agents.update(reviewer.id, { active: false }, 'person');
      if (reason === 'provider_paused') rt.monitor.setPaused('codex', true, 'person');
      if (reason === 'runtime_off') rt.settings.update({ 'runtime.enabled': false }, 'person');
      if (reason === 'stale_snapshot') {
        rt.settings.update({ 'runtime.enabled': false }, 'person');
        await refresh(value);
        state.source = 'fallback';
        await refresh(value);
        expect(providersSnapshot(value)).toMatchObject({ source: 'fallback', models: ['gpt-6-astra'] });
        rt.settings.update({ 'runtime.enabled': true }, 'person');
      }
      if (reason === 'changed_pin') {
        // Simulate a persisted policy revision; WorkItemPatch intentionally exposes no pin setter.
        const policy = { ...rt.workItems.get(item.id).runPolicy, models: { [reviewer.id]: { provider: 'codex', model: 'gpt-6-sol', effort: null } } };
        rt.db.prepare('UPDATE work_items SET run_policy = ? WHERE id = ?').run(JSON.stringify(policy), item.id);
      }
      if (reason === 'changed_scope') rt.workItems.update(item.id, { acceptance: ['A different business result'] }, 'person');
      if (reason === 'budget_spent') rt.db.prepare("UPDATE runs SET execution_count = json_extract(budget, '$.maxExecutions') WHERE id = ?").run(run.id);
      await refresh(value);
      await refresh(value);
      expect(rt.orchestrator.latestRun(item.id)!.state).toBe('blocked');
      expect(backend.calls.filter(call => call.role === 'reviewer')).toHaveLength(0);
      expect(backend.calls.filter(call => call.role === 'lead')).toHaveLength(1);
      expect(rt.orchestrator.reviews(attempt.id)).toEqual([]);
      expect(rt.orchestrator.latestRun(item.id)!.budget).toEqual(run.budget);
      expect(rt.orchestrator.attempts(run.id).filter(value => value.phase === 'implementation')).toHaveLength(1);
    });

  it('discovers the returned route on the existing server heartbeat without an open model picker', async () => {
    const value = await blocked();
    value.state.returned = true;
    value.rt.orchestrator.resumeFollowups(Date.now() + 31_000);
    await value.rt.orchestrator.waitForIdle();
    expect(value.rt.orchestrator.latestRun(value.item.id)!.state).toBe('completed');
    expect(value.backend.calls.filter(call => call.role === 'lead')).toHaveLength(1);
    expect(value.backend.calls.filter(call => call.role === 'reviewer')).toHaveLength(1);
  });

  it('bounds unchanged catalog checks and persists their schedule instead of repeating work', async () => {
    const value = await blocked();
    const before = value.state.listings;
    const at = Date.now();
    for (let i = 0; i < 10; i++) {
      value.rt.orchestrator.resumeFollowups(at + 31_000 + i * 300_001);
      await value.rt.orchestrator.waitForIdle();
    }
    expect(value.state.listings - before).toBe(6);
    const attempt = value.rt.orchestrator.attempts(value.run.id).find(attempt => attempt.id === value.attempt.id)!;
    expect(attempt.selection.reviewerRouteWaits).toMatchObject([{ checks: 6, nextCheckAt: expect.any(String) }]);
    expect(value.backend.calls.filter(call => call.role === 'reviewer')).toHaveLength(0);
    expect(value.rt.orchestrator.latestRun(value.item.id)!.state).toBe('blocked');
  });

  it('retains the probe backoff across a real runtime restart', async () => {
    const value = await blocked();
    const at = Date.now();
    value.rt.orchestrator.resumeFollowups(at + 31_000);
    await value.rt.orchestrator.waitForIdle();
    const saved = value.rt.orchestrator.attempts(value.run.id).find(attempt => attempt.id === value.attempt.id)!.selection.reviewerRouteWaits;
    expect(saved).toMatchObject([{ checks: 1 }]);
    value.rt.close();
    opened.splice(opened.findIndex(entry => entry.rt === value.rt), 1);
    const backend = new ScriptedBackend({ script: writer }), providers = value.createProviders();
    const rt = makeRuntime(value.dir, {}, { backend, providers });
    opened.push({ rt, dir: value.dir });
    await rt.orchestrator.recover().orphansStopped;
    await providers.get();
    await providers.models('codex');
    const before = value.state.listings;
    rt.orchestrator.resumeFollowups(at + 31_001);
    await rt.orchestrator.waitForIdle();
    expect(value.state.listings).toBe(before);
    expect(rt.orchestrator.attempts(value.run.id).find(attempt => attempt.id === value.attempt.id)!.selection.reviewerRouteWaits).toEqual(saved);
    rt.orchestrator.resumeFollowups(at + 91_001);
    await rt.orchestrator.waitForIdle();
    expect(value.state.listings).toBe(before + 1);
    expect(backend.calls).toHaveLength(0);
  });

  it('keeps the supervisor waiting for its exact route instead of requesting a manual reassignment', async () => {
    const value = await blocked(false, true);
    // Run notifications are delivered with setImmediate, after the orchestrator becomes idle.
    await new Promise<void>(resolve => setImmediate(resolve));
    await value.rt.chat.idle();
    expect(value.rt.chat.tasks.get(value.taskId!)).toMatchObject({ status: 'running', question: null });
    expect(value.backend.calls.filter(call => call.phase === 'chat')).toHaveLength(0);
    value.state.returned = true;
    value.rt.orchestrator.resumeFollowups(Date.now() + 31_000);
    await value.rt.orchestrator.waitForIdle();
    await value.rt.chat.idle();
    expect(value.rt.orchestrator.latestRun(value.item.id)!.state).toBe('completed');
    expect(value.backend.calls.filter(call => call.role === 'reviewer' && call.phase !== 'chat')).toHaveLength(1);
  });

  it.each(['pin', 'disabled'])('does not spend an execution when authority changes after the return claim but before dispatch (%s)', async change => {
    const value = await blocked();
    value.state.returned = true;
    value.state.alternative = true;
    value.providers.onModels(catalog => {
      if (catalog.provider !== 'codex' || value.rt.orchestrator.latestRun(value.item.id)!.state !== 'active') return;
      if (change === 'disabled') value.rt.agents.update(value.reviewer.id, { active: false }, 'person');
      else {
        const policy = { ...value.rt.workItems.get(value.item.id).runPolicy, models: {
          [value.reviewer.id]: { provider: 'codex', model: 'gpt-6-sol', effort: null },
        } };
        value.rt.db.prepare('UPDATE work_items SET run_policy = ? WHERE id = ?').run(JSON.stringify(policy), value.item.id);
      }
    });
    await refresh(value);
    expect(value.backend.calls.filter(call => call.role === 'reviewer')).toHaveLength(0);
    expect(value.backend.calls.filter(call => call.role === 'lead')).toHaveLength(1);
    expect(value.rt.orchestrator.latestRun(value.item.id)!.executionCount).toBe(value.run.executionCount);
    expect(value.rt.orchestrator.latestRun(value.item.id)!.state).toBe('blocked');
    expect(value.rt.orchestrator.latestRun(value.item.id)!.blockedDetail).toMatchObject({ code: 'recovery_changed' });
    expect(value.rt.orchestrator.reviews(value.attempt.id)).toEqual([]);
  });

  it('does not retry the same returned route if the provider still refuses it', async () => {
    const value = await blocked();
    value.state.returned = true;
    value.state.reject = true;
    await refresh(value);
    const first = value.backend.calls.filter(call => call.role === 'reviewer').length;
    expect(first).toBe(1);
    expect(value.rt.orchestrator.latestRun(value.item.id)!.blockedDetail).toMatchObject({ code: 'no_engine' });
    await refresh(value);
    await value.rt.orchestrator.recover().orphansStopped;
    await refresh(value);
    expect(value.backend.calls.filter(call => call.role === 'reviewer')).toHaveLength(first);
    expect(value.rt.orchestrator.reviews(value.attempt.id)).toEqual([]);
    value.rt.close();
    opened.splice(opened.findIndex(entry => entry.rt === value.rt), 1);
    const backend = new ScriptedBackend({ script: writer }), providers = value.createProviders();
    const rt = makeRuntime(value.dir, {}, { backend, providers });
    opened.push({ rt, dir: value.dir });
    await rt.orchestrator.recover().orphansStopped;
    await providers.get();
    await providers.models('codex', true);
    rt.orchestrator.resumeFollowups(Date.now() + 31_000);
    await rt.orchestrator.waitForIdle();
    expect(backend.calls).toHaveLength(0);
    expect(rt.orchestrator.latestRun(value.item.id)!.blockedDetail).toMatchObject({ code: 'no_engine' });
  });
});

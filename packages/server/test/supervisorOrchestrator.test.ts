import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import type { CheckDef } from '../src/roadmap/types.ts';
import { TryoutService } from '../src/tryout.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const cooperative: ScriptFn = (request) => {
  if (request.role === 'reviewer') return { answer: APPROVE };
  if (request.mode === 'workspace_write') writeFileSync(join(request.cwd, `${request.phase}.txt`), 'done\n');
  return { answer: `# ${request.phase}\n\nDone.` };
};
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

async function setup(script: ScriptFn = cooperative) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), settings: { autoPullBacklog: false } }, 'test');
  for (const [name, provider] of [['Leo', 'claude-code'], ['Maya', 'codex'], ['Nova', 'antigravity']] as const) {
    rt.agents.create({ name, role: name === 'Leo' ? 'Lead developer' : 'Reviewer', provider }, 'test');
  }
  return { rt, backend, project };
}

describe('Orchestrator supervision reconciliation', () => {
  it('does not schedule Ready items owned by waiting, unstarted or cancelled commitments', async () => {
    const { rt, backend, project } = await setup();
    const conversationId = randomUUID();
    const stamp = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(conversationId, project.id, 'Owner', 'test', stamp, stamp);
    for (const status of ['created', 'awaiting_start', 'awaiting_unblock', 'awaiting_merge', 'cancelled']) {
      const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: status }, 'test');
      rt.db.prepare(`INSERT INTO chat_tasks (id, conversation_id, project_id, title, status, work_item_ids, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), conversationId, project.id, status, status, JSON.stringify([item.id]), stamp, stamp);
      rt.workItems.transition(item.id, 'ready', { actor: 'test' });
    }
    rt.orchestrator.reconcile(project.id);
    rt.orchestrator.reconcile(project.id);
    await rt.orchestrator.waitForIdle();
    expect(backend.calls).toHaveLength(0);
    expect(rt.db.prepare('SELECT count(*) AS n FROM runs WHERE project_id = ?').get(project.id)).toEqual({ n: 0 });
  });

  it.each(['system', 'person'])('rechecks a %s start after async preparation when its commitment was cancelled', async (actor) => {
    const { rt, backend, project } = await setup();
    const conversationId = randomUUID();
    const stamp = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(conversationId, project.id, 'Owner', 'test', stamp, stamp);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Cancelled while preparing' }, 'test');
    const taskId = randomUUID();
    rt.db.prepare(`INSERT INTO chat_tasks (id, conversation_id, project_id, title, status, work_item_ids, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'running', ?, ?, ?)`).run(taskId, conversationId, project.id, item.title, JSON.stringify([item.id]), stamp, stamp);
    let prepared!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { prepared = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const create = rt.worktrees.create.bind(rt.worktrees);
    vi.spyOn(rt.worktrees, 'create').mockImplementation(async (...args) => {
      const worktree = await create(...args);
      prepared();
      await gate;
      return worktree;
    });
    const starting = rt.orchestrator.start(item.id, actor, actor === 'person' ? { commitmentTaskId: taskId } : {});
    const rejected = expect(starting).rejects.toThrow();
    await ready;
    rt.db.prepare("UPDATE chat_tasks SET status = 'cancelled' WHERE id = ?").run(taskId);
    release();
    await rejected;
    expect(rt.orchestrator.latestRun(item.id)).toBeNull();
    expect(backend.calls).toHaveLength(0);
  });

  it('rejects an explicit commitment admission for an unrelated work item', async () => {
    const { rt, backend, project } = await setup();
    const conversationId = randomUUID();
    const stamp = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(conversationId, project.id, 'Owner', 'test', stamp, stamp);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Another commitment' }, 'test');
    const taskId = randomUUID();
    rt.db.prepare(`INSERT INTO chat_tasks (id, conversation_id, project_id, title, status, work_item_ids, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'running', '[]', ?, ?)`).run(taskId, conversationId, project.id, 'Unrelated', stamp, stamp);
    const create = vi.spyOn(rt.worktrees, 'create');
    await expect(rt.orchestrator.startOrQueue(item.id, 'person', { commitmentTaskId: taskId })).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
    expect(rt.orchestrator.latestRun(item.id)).toBeNull();
    expect(backend.calls).toHaveLength(0);
  });

  it('repairs a lost phase continuation once using the persisted successful execution', async () => {
    const { rt, backend, project } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Lost continuation' }, 'test');
    const run = await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const last = rt.orchestrator.attempts(run.id).at(-1)!;
    const calls = backend.calls.length;
    // The durable result survived, but the transition notification was lost.
    rt.db.prepare("UPDATE runs SET state = 'active' WHERE id = ?").run(run.id);
    rt.db.prepare("UPDATE work_items SET state = 'running' WHERE id = ?").run(item.id);
    rt.db.prepare("UPDATE phase_attempts SET state = 'reviewing' WHERE id = ?").run(last.id);
    rt.orchestrator.reconcile(project.id);
    rt.orchestrator.reconcile(project.id);
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
    expect(backend.calls).toHaveLength(calls);
  });

  it('never mistakes a quiet owned operation for lost progress or starts it twice', async () => {
    let started!: () => void;
    const began = new Promise<void>((resolve) => { started = resolve; });
    const { rt, backend, project } = await setup(async (request) => {
      started();
      await new Promise<void>((resolve) => request.signal.addEventListener('abort', () => resolve(), { once: true }));
      return { ok: false, cancelled: true };
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Long operation' }, 'test');
    const run = await rt.orchestrator.start(item.id, 'test');
    await began;
    expect(rt.orchestrator.hasLiveAttempt(run.id)).toBe(true);
    rt.db.prepare("UPDATE runs SET updated_at = '2020-01-01T00:00:00Z' WHERE id = ?").run(run.id);
    for (let i = 0; i < 4; i++) rt.orchestrator.reconcile(project.id);
    expect(rt.orchestrator.recover().requeued).toEqual([]);
    expect(rt.orchestrator.recover().requeued).toEqual([]);
    await settle();
    expect(backend.calls).toHaveLength(1);
    expect(rt.orchestrator.executions(run.id)[0]!.state).toBe('running');
    rt.orchestrator.pause(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    rt.orchestrator.reconcile(project.id);
    await settle();
    expect(backend.calls).toHaveLength(1);
    expect(rt.orchestrator.getRun(run.id).state).toBe('paused');
    rt.orchestrator.cancel(item.id, 'test');
    rt.orchestrator.reconcile(project.id);
    await settle();
    expect(backend.calls).toHaveLength(1);
    expect(rt.orchestrator.getRun(run.id).state).toBe('cancelled');
  });

  it('does not replay a write whose CLI recorded cancellation during runtime shutdown', async () => {
    let started!: () => void;
    const began = new Promise<void>((resolve) => { started = resolve; });
    const { rt, project } = await setup(async (request) => {
      started();
      await new Promise<void>((resolve) => request.signal.addEventListener('abort', () => resolve(), { once: true }));
      return { ok: false, processStarted: true, cancelled: true };
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Shutdown during write' }, 'test');
    const run = await rt.orchestrator.start(item.id, 'test');
    await began;
    rt.orchestrator.stop();
    for (let i = 0; i < 100 && rt.orchestrator.executions(run.id)[0]?.state !== 'cancelled'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(rt.orchestrator.executions(run.id)[0]!.state).toBe('cancelled');
    await rt.orchestrator.waitForIdle();
    const backend = new ScriptedBackend({ script: cooperative });
    const next = makeRuntime(dir!, {}, { backend });
    runtimes.push(next);
    next.orchestrator.recover();
    next.orchestrator.reconcile(project.id);
    await next.orchestrator.waitForIdle();
    expect(next.orchestrator.getRun(run.id).state).toBe('blocked');
    expect(next.orchestrator.attempts(run.id)[0]!.selection.recoveryRequired).toBe(true);
    expect(backend.calls).toHaveLength(0);
  });

  it('recovers an interrupted read-only review while reusing the successful writing step', async () => {
    let reviewing!: () => void;
    const began = new Promise<void>((resolve) => { reviewing = resolve; });
    const { rt, project } = await setup((request) => {
      if (request.role === 'reviewer') {
        reviewing();
        return new Promise(() => {});
      }
      return cooperative(request);
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Read-only recovery' }, 'test');
    const run = await rt.orchestrator.start(item.id, 'test');
    await began;
    const backend = new ScriptedBackend({ script: cooperative });
    const next = makeRuntime(dir!, {}, { backend });
    runtimes.push(next);
    expect(next.orchestrator.recover().requeued).toHaveLength(1);
    expect(next.orchestrator.recover().requeued).toEqual([]);
    await next.orchestrator.waitForIdle();
    expect(next.orchestrator.getRun(run.id).state).toBe('completed');
    expect(backend.calls.filter((call) => call.phase === 'implementation' && call.role === 'lead')).toHaveLength(0);
    expect(next.orchestrator.executions(run.id).filter((execution) => execution.state === 'interrupted').length).toBeGreaterThan(0);
  });

  it.each(['assigned', 'native', 'historic'] as const)('holds an interrupted read-only execution with %s MCP exposure', async (exposure) => {
    let reviewing!: () => void;
    const began = new Promise<void>((resolve) => { reviewing = resolve; });
    const { rt, project } = await setup((request) => {
      if (request.role === 'reviewer') {
        // Its CLI had started (a gone process group): what it did with the outside tools is unknown.
        request.onSpawn?.(2_000_000_000);
        reviewing();
        return new Promise(() => {});
      }
      return cooperative(request);
    });
    vi.spyOn(rt.mcp, 'forRun').mockResolvedValue(exposure === 'native' ? { servers: [], nativeToolsUncertain: true } : {
      servers: [{ name: 'external-service', instruction: 'Use the configured service.' }],
      run: { enabledTools: { 'external-service': ['update_record'] } },
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'External review' }, 'test');
    const run = await rt.orchestrator.start(item.id, 'test');
    await began;
    expect(rt.orchestrator.attempts(run.id)[0]!.selection.externalToolExecutions).toEqual(expect.arrayContaining([
      expect.any(String),
    ]));
    if (exposure === 'historic') rt.db.prepare("UPDATE phase_attempts SET selection = json_remove(selection, '$.externalToolExecutions', '$.localOnlyExecutions') WHERE run_id = ?").run(run.id);
    const backend = new ScriptedBackend({ script: cooperative });
    const next = makeRuntime(dir!, {}, { backend });
    runtimes.push(next);
    expect(next.orchestrator.recover().requeued).toHaveLength(0);
    await next.orchestrator.waitForIdle();
    expect(next.orchestrator.getRun(run.id).state).toBe('blocked');
    expect(next.orchestrator.attempts(run.id)[0]!.selection.recoveryRequired).toBe(true);
    expect(backend.calls).toHaveLength(0);
  });

  it('keeps provider recovery within the original budget and charges owner decisions to it', async () => {
    const { rt, backend, project } = await setup(() => ({ ok: false, processStarted: false, errorClass: 'quota_exhausted' }));
    // The other CLIs are held too, so the lead's run waits instead of falling back to them.
    for (const provider of ['codex', 'antigravity'] as const) rt.monitor.recordOutcome(provider, { ok: false, errorClass: 'rate_limited' }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Bounded recovery' }, 'test');
    const run = await rt.orchestrator.start(item.id, 'test', { maxExecutions: 1 });
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.getRun(run.id).blockedDetail?.code).toBe('waiting_providers');
    expect(rt.orchestrator.attempts(run.id)[0]!.selection.preExecutionRejectedExecutions).toHaveLength(1);
    expect(rt.orchestrator.resumeWaiting()).toEqual([]);
    expect(rt.orchestrator.reserveRecoveryExecution(item.id)).toBe(false);
    rt.orchestrator.reconcile(project.id);
    await settle();
    expect(backend.calls).toHaveLength(1);
    expect(rt.orchestrator.getRun(run.id)).toMatchObject({ state: 'blocked', executionCount: 1, budget: { maxExecutions: 1 } });
    rt.db.prepare('UPDATE runs SET budget = ? WHERE id = ?').run(JSON.stringify({ maxExecutions: 2 }), run.id);
    expect(rt.orchestrator.reserveRecoveryExecution(item.id)).toBe(true);
    expect(rt.orchestrator.reserveRecoveryExecution(item.id)).toBe(false);
    expect(rt.orchestrator.getRun(run.id)).toMatchObject({ executionCount: 2, budget: { maxExecutions: 2 } });
  });

  it.each(['quota_exhausted', 'permission_denied', 'timeout'] as const)('does not repeat a dispatched write after %s', async (errorClass) => {
    const { rt, backend, project } = await setup(() => ({ ok: false, processStarted: true, timedOut: errorClass === 'timeout', errorClass }));
    const lead = rt.agents.list().find((agent) => agent.name === 'Leo')!;
    rt.agents.update(lead.id, { fallbackEngines: [{ provider: 'codex', model: 'gpt-6-sol', effort: null }] }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Uncertain write', runPolicy: { restarts: 2 } }, 'test');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: lead.id, reviewerAgentIds: [] } }, 'test');
    const run = await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    await settle();
    rt.orchestrator.reconcile(project.id);
    await rt.orchestrator.waitForIdle();
    expect(backend.calls).toHaveLength(1);
    expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');
    expect(rt.orchestrator.attempts(run.id)).toHaveLength(1);
    expect(rt.orchestrator.attempts(run.id)[0]!.selection.recoveryRequired).toBe(true);
    expect(rt.orchestrator.executions(run.id)[0]!.state).toBe('failed');
    expect(rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({ code: 'recovery_required', phase: 'implementation', executions: [{ state: 'failed', errorClass }] });

    // Simulate a crash after the failed result persisted but before its hold was completed.
    rt.db.prepare("UPDATE runs SET state = 'active' WHERE id = ?").run(run.id);
    rt.db.prepare("UPDATE phase_attempts SET state = 'executing', selection = json_remove(selection, '$.recoveryRequired') WHERE run_id = ?").run(run.id);
    const nextBackend = new ScriptedBackend({ script: cooperative });
    const next = makeRuntime(dir!, {}, { backend: nextBackend });
    runtimes.push(next);
    expect(next.orchestrator.recover().requeued).toEqual([]);
    await next.orchestrator.waitForIdle();
    expect(next.orchestrator.getRun(run.id).state).toBe('blocked');
    expect(nextBackend.calls).toHaveLength(0);
  });

  it('holds a failed external reviewer before invalid-review revisions can repeat it', async () => {
    const { rt, backend, project } = await setup((request) => request.role === 'reviewer'
      ? { ok: false, processStarted: true, timedOut: true, errorClass: 'timeout' }
      : cooperative(request));
    vi.spyOn(rt.mcp, 'forRun').mockResolvedValue({ servers: [{ name: 'external', instruction: 'Read service state.' }] });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Uncertain external review', runPolicy: { restarts: 2 } }, 'test');
    const run = await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    await settle();
    expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');
    expect(rt.orchestrator.attempts(run.id)).toHaveLength(1);
    expect(rt.orchestrator.attempts(run.id)[0]!.selection.recoveryRequired).toBe(true);
    const calls = backend.calls.length;
    rt.orchestrator.reconcile(project.id);
    await rt.orchestrator.waitForIdle();
    expect(backend.calls).toHaveLength(calls);
    expect(rt.events.readAfter({ after: 0, limit: 10000 }).some((event) => event.type === 'phase_attempt.revision_requested' || event.type === 'run.restarted')).toBe(false);
  });

  it('retains permission fallback for a proven local read-only reviewer', async () => {
    let denied = false;
    const { rt, project } = await setup((request) => {
      if (request.role === 'reviewer' && !denied) {
        denied = true;
        return { ok: false, processStarted: true, errorClass: 'permission_denied' };
      }
      return cooperative(request);
    });
    vi.spyOn(rt.mcp, 'forRun').mockResolvedValue({ servers: [] });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Safe local review' }, 'test');
    const run = await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(denied).toBe(true);
    expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
    expect(rt.orchestrator.attempts(run.id).some((attempt) => attempt.selection.recoveryRequired)).toBe(false);
  });

  it('counts a queued mechanical restart as existing runtime ownership', async () => {
    let revision = 0;
    const { rt, project } = await setup((request) => {
      if (request.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'changes_requested', summary: 'Fix needed', findings: [{ severity: 'major', location: 'file', evidence: 'Not done', fix: 'Finish it' }] }) };
      // Keep changing the output so the rounds run out, rather than the no-progress guard stopping them.
      if (request.mode === 'workspace_write') writeFileSync(join(request.cwd, `${request.phase}.txt`), `revision ${++revision}\n`);
      return { answer: `# ${request.phase}\n\nRevision ${revision}.` };
    });
    const lead = rt.agents.list().find((agent) => agent.name === 'Leo')!;
    const reviewer = rt.agents.list().find((agent) => agent.name === 'Maya')!;
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Mechanical restart', runPolicy: { reviewRounds: 1, restarts: 1 } }, 'test');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: lead.id, reviewerAgentIds: [reviewer.id] } }, 'test');
    const run = await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');
    expect(rt.orchestrator.hasLiveAttempt(run.id)).toBe(true);
    await settle();
    await rt.orchestrator.waitForIdle();
    await settle();
    expect(rt.orchestrator.hasLiveAttempt(run.id)).toBe(false);
    expect(rt.orchestrator.getRun(run.id).budget.restartsUsed).toBe(1);
  });

  it('reserves the final execution atomically after parallel reviewers acquire provider slots', async () => {
    const { rt, backend, project } = await setup();
    const acquire = rt.monitor.acquire.bind(rt.monitor);
    let arrived = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(rt.monitor, 'acquire').mockImplementation(async (provider, signal) => {
      if (provider !== 'claude-code') {
        if (++arrived === 2) release();
        await both;
      }
      return acquire(provider, signal);
    });
    // Two parallel reviewers: the small workflow's seed has one.
    const small = rt.workflows.get('small');
    rt.workflows.save('small', { ...small, steps: small.steps.map((step) => (step.type === 'implementation' ? { ...step, reviewerCount: 2 } : step)) }, small.version, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'One remaining slot' }, 'test');
    const run = await rt.orchestrator.start(item.id, 'test', { maxExecutions: 2 });
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.getRun(run.id)).toMatchObject({ state: 'blocked', executionCount: 2, budget: { maxExecutions: 2 } });
    expect(backend.calls).toHaveLength(2);
  });
});


const CHECK_PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

async function setupPreviewCheck(kind: Exclude<CheckDef['kind'], 'command'> = 'api', gate = false, effect?: 'none' | 'local' | 'external') {
  let check!: CheckDef;
  const env = await setup(async (request) => {
    const result = await cooperative(request);
    if (request.role !== 'lead' || request.phase !== 'implementation') return result;
    return { ...result, answer: `Done.\n\`\`\`orqestria-screens\n[]\n\`\`\`\n\`\`\`orqestria-checks\n${JSON.stringify([check])}\n\`\`\`` };
  });
  const { rt, project } = env;
  vi.spyOn(TryoutService.prototype, 'planFor').mockReturnValue({ via: 'launch', paths: [], mobile: false });
  const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Saved record', committed: true }, 'test');
  const criterion = rt.roadmap.addCriterion(project.id, part.id, 'The saved record is present', 'test');
  check = kind === 'api'
    ? { criterionId: criterion.id, kind, requests: [{ method: 'POST', path: '/api/records', json: { title: 'Saved' }, expectStatus: 201 }] }
    : kind === 'browser'
      ? { criterionId: criterion.id, kind, steps: [{ goto: '/' }, { click: 'Save' }, { expectText: 'Saved' }, { screenshot: 'Saved record' }] }
      : { criterionId: criterion.id, kind, file: 'record.test.ts', name: 'saves record' };
  if (effect && check.kind !== 'test') check = { ...check, effect } as CheckDef;
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Save a record', ...(gate ? { approvalPhases: ['preview'] } : {}) }, 'test');
  rt.roadmap.link(project.id, part.id, item.id, 'test');
  return { ...env, item, check };
}

describe('Roadmap preview recovery integration', () => {
  it('repairs a completed project test failure and repeats verification after later source changes', async () => {
    const { rt, backend, project, item, check } = await setupPreviewCheck('test');
    const small = rt.workflows.get('small');
    rt.workflows.save('small', { ...small, steps: [...small.steps, { type: 'documentation' }] }, small.version, 'test');
    let checks = 0;
    const preview = vi.spyOn(TryoutService.prototype, 'run').mockImplementation(async () => {
      const failed = checks++ === 0;
      return { report: failed ? 'Compiler check: incompatible units' : 'Compiler check passed', shots: [], url: 'http://localhost:1234', verdict: { kind: 'shown' },
        checks: [{ def: check, outcome: { result: failed ? 'failed' : 'passed', log: failed ? ['compiler: incompatible units'] : [], failedStep: failed ? 0 : null,
          reason: failed ? 'Test failed' : null, pictures: [], execution: { runner: 'project_verification', state: 'completed', argv: ['compiler', 'units.test'],
            pgid: 1234, exitCode: failed ? 2 : 0, signal: null, timedOut: false, cancelled: false, durationMs: 15 } } }] };
    });
    const run = await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
    expect(preview).toHaveBeenCalledTimes(3);
    const attempts = rt.orchestrator.attempts(run.id).filter(a => a.phase === 'preview');
    expect(attempts[0]!.selection.roadmapChecksInFlight).toEqual([]);
    expect(attempts[0]!.selection.roadmapCheckResults).toEqual([expect.objectContaining({ result: 'failed', execution: expect.objectContaining({ state: 'completed', exitCode: 2 }) })]);
    expect(attempts.at(-1)!.selection.finalVerification).toBe(true);
    const repair = backend.calls.filter(call => call.phase === 'implementation' && call.role === 'lead')[1];
    expect(repair?.prompt).toContain('compiler: incompatible units');
  });

  it.each(['uncertain', 'unmanaged'] as const)('keeps a %s failed process check behind the recovery fence', async (kind) => {
    const { rt, item, check } = await setupPreviewCheck('test');
    const preview = vi.spyOn(TryoutService.prototype, 'run').mockResolvedValue({ report: 'Test did not settle', shots: [], url: 'http://localhost:1234', verdict: { kind: 'shown' },
      checks: [{ def: check, outcome: { result: 'failed', log: [], failedStep: 0, reason: 'Uncertain result', pictures: [], execution: {
        runner: kind === 'unmanaged' ? 'process' : 'project_verification', state: kind === 'uncertain' ? 'uncertain' : 'completed', argv: ['compiler'],
        pgid: 1234, exitCode: kind === 'uncertain' ? null : 2, signal: null, timedOut: kind === 'uncertain', cancelled: false, durationMs: 15,
      } } }] });
    const run = await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const attempt = rt.orchestrator.attempts(run.id).find(a => a.phase === 'preview')!;
    expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');
    expect(attempt.selection.roadmapChecksInFlight).toHaveLength(1);
    expect(attempt.selection.recoveryRequired).toBe(true);
    expect(preview).toHaveBeenCalledOnce();
  });

  it('blocks source changed during a passing preview and retains settled external effects', async () => {
    const { rt, project, item, check } = await setupPreviewCheck();
    const preview = vi.spyOn(TryoutService.prototype, 'run').mockImplementation(async ({ cwd }) => {
      writeFileSync(join(cwd, 'implementation.txt'), 'changed during preview');
      return { report: 'Check passed', shots: [], url: 'http://localhost:1234', verdict: { kind: 'shown' },
        checks: [{ def: check, outcome: { result: 'passed', log: [], failedStep: null, reason: null, pictures: [] } }] };
    });
    const run = await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');
    expect(rt.orchestrator.getRun(run.id).blockedReason).toMatch(/source.*changed/i);
    const attempt = rt.orchestrator.attempts(run.id).find(a => a.phase === 'preview')!;
    expect(attempt.selection.roadmapChecksInFlight).toEqual([]);
    expect(attempt.selection.roadmapCheckResults).toEqual([expect.objectContaining({ result: 'passed' })]);
    expect(rt.workItems.get(item.id).evidence.filter(e => !e.invalidatedByAttempt && e.runId === run.id && e.kind !== 'person')).toEqual([]);
    expect(rt.roadmapEvidence.verifications(project.id)).toEqual([]);
    expect(preview).toHaveBeenCalledTimes(1);
    rt.orchestrator.resume(item.id, 'person');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');
    expect(preview).toHaveBeenCalledTimes(1);
  });

  it.each(['api', 'browser'] as const)('repeats a %s check its author declared to change only the try-out app, for final verification', async (kind) => {
    const { rt, item, check } = await setupPreviewCheck(kind, false, 'local');
    const small = rt.workflows.get('small');
    rt.workflows.save('small', { ...small, steps: [...small.steps, { type: 'documentation' }] }, small.version, 'test');
    const preview = vi.spyOn(TryoutService.prototype, 'run').mockResolvedValue({ report: 'Check passed', shots: [], url: 'http://localhost:1234', verdict: { kind: 'shown' },
      checks: [{ def: check, outcome: { result: 'passed', log: [], failedStep: null, reason: null, pictures: [] } }] });
    const run = await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.getRun(run.id).blockedReason ?? '').not.toMatch(/repeat/i);
    expect(preview).toHaveBeenCalledTimes(2);
  });

  it('keeps an external check fenced, and a host block that dispatched nothing does not count as a prior effect', async () => {
    const { rt, item, check } = await setupPreviewCheck('api', false, 'external');
    const small = rt.workflows.get('small');
    rt.workflows.save('small', { ...small, steps: [...small.steps, { type: 'documentation' }] }, small.version, 'test');
    vi.spyOn(TryoutService.prototype, 'run').mockResolvedValue({ report: 'Check passed', shots: [], url: 'http://localhost:1234', verdict: { kind: 'shown' },
      checks: [{ def: check, outcome: { result: 'passed', log: [], failedStep: null, reason: null, pictures: [] } }] });
    const run = await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.getRun(run.id).blockedReason).toMatch(/repeat/i);
    const blocked = rt.orchestrator.attempts(run.id).filter(attempt => attempt.phase === 'preview').at(-1)!;
    expect(blocked.selection.notDispatched).toBe(true);
  });

  it.each(['api', 'browser', 'test'] as const)('does not replay an external or unmanaged %s check for final verification', async (kind) => {
    const { rt, project, item, check } = await setupPreviewCheck(kind);
    if (kind === 'test') vi.spyOn(TryoutService.prototype, 'usesProjectVerification').mockReturnValue(false);
    const small = rt.workflows.get('small');
    rt.workflows.save('small', { ...small, steps: [...small.steps, { type: 'documentation' }] }, small.version, 'test');
    const preview = vi.spyOn(TryoutService.prototype, 'run').mockResolvedValue({ report: 'Check passed', shots: [], url: 'http://localhost:1234', verdict: { kind: 'shown' },
      checks: [{ def: check, outcome: { result: 'passed', log: [], failedStep: null, reason: null, pictures: [] } }] });
    const run = await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(preview).toHaveBeenCalledTimes(1);
    expect(rt.orchestrator.getRun(run.id)).toMatchObject({ state: 'blocked' });
    expect(rt.orchestrator.getRun(run.id).blockedReason).toMatch(/repeat|repeated/i);
    const attempts = rt.orchestrator.attempts(run.id).filter(attempt => attempt.phase === 'preview');
    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.selection.roadmapCheckResults).toEqual([expect.objectContaining({ result: 'passed' })]);
    expect(attempts[1]!.selection.finalVerification).toBe(true);
    expect(attempts[1]!.selection.roadmapChecksInFlight).toBeUndefined();
    rt.orchestrator.reconcile(project.id);
    await rt.orchestrator.waitForIdle();
    expect(preview).toHaveBeenCalledTimes(1);
  });

  it.each(['api', 'browser', 'test'] as const)('never replays an interrupted mutating %s check after restart', async (kind) => {
    const { rt, project, item } = await setupPreviewCheck(kind);
    let dispatched!: () => void;
    const began = new Promise<void>((resolve) => { dispatched = resolve; });
    const preview = vi.spyOn(TryoutService.prototype, 'run').mockImplementation(() => {
      dispatched();
      return new Promise(() => {});
    });
    const run = await rt.orchestrator.start(item.id, 'test');
    await began;
    const attempt = rt.orchestrator.attempts(run.id).find((a) => a.phase === 'preview')!;
    expect(attempt.selection.roadmapChecksInFlight).toHaveLength(1);
    const backend = new ScriptedBackend({ script: cooperative });
    const next = makeRuntime(dir!, {}, { backend });
    runtimes.push(next);
    expect(next.orchestrator.recover().requeued).not.toContain(attempt.id);
    next.orchestrator.reconcile(project.id);
    await next.orchestrator.waitForIdle();
    expect(next.orchestrator.getRun(run.id).state).toBe('blocked');
    expect(next.orchestrator.attempts(run.id).find((a) => a.id === attempt.id)!.selection.recoveryRequired).toBe(true);
    expect(preview).toHaveBeenCalledTimes(1);
    expect(backend.calls).toHaveLength(0);
  });

  it.each(['failed', 'missing', 'thrown'] as const)('holds a %s mutating check outcome before revision or automatic restart', async (failure) => {
    const { rt, backend, project, item, check } = await setupPreviewCheck();
    const preview = vi.spyOn(TryoutService.prototype, 'run').mockImplementation(async () => {
      if (failure === 'thrown') throw new Error('Response lost after dispatch');
      return { report: 'Response lost after POST', shots: [], url: 'http://localhost:1234', verdict: { kind: 'shown' },
        checks: failure === 'missing' ? [] : [{ def: check, outcome: { result: 'failed', log: ['POST dispatched'], failedStep: 0, reason: 'Timed out waiting for response', pictures: [] } }] };
    });
    const run = await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const attempt = rt.orchestrator.attempts(run.id).find((a) => a.phase === 'preview')!;
    expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');
    expect(attempt.selection).toMatchObject({ recoveryRequired: true });
    expect(attempt.selection.roadmapChecksInFlight).toHaveLength(1);
    rt.orchestrator.reconcile(project.id);
    await rt.orchestrator.waitForIdle();
    expect(preview).toHaveBeenCalledTimes(1);
    expect(backend.calls.filter((call) => call.phase === 'implementation' && call.role === 'lead')).toHaveLength(1);
    if (failure === 'failed') expect(rt.roadmapEvidence.verifications(project.id).map((v) => v.result)).toEqual(['failed']);
  });

  it('keeps a paused mutating check paused and fences its continuation before redispatch', async () => {
    const { rt, project, item } = await setupPreviewCheck();
    let dispatched!: () => void;
    const began = new Promise<void>((resolve) => { dispatched = resolve; });
    const preview = vi.spyOn(TryoutService.prototype, 'run').mockImplementation(async ({ signal }) => {
      dispatched();
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      throw new Error('Aborted after POST dispatch');
    });
    const run = await rt.orchestrator.start(item.id, 'test');
    await began;
    rt.orchestrator.pause(item.id, 'person');
    await rt.orchestrator.waitForIdle();
    rt.orchestrator.reconcile(project.id);
    expect(rt.orchestrator.getRun(run.id).state).toBe('paused');
    rt.orchestrator.resume(item.id, 'person');
    await expect.poll(() => ({ state: rt.orchestrator.getRun(run.id).state, dispatches: preview.mock.calls.length }), { timeout: 10_000 })
      .toEqual({ state: 'blocked', dispatches: 1 });
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');
    expect(preview).toHaveBeenCalledTimes(1);
  });

  it.each(['passed', 'not_run'] as const)('settles a durable %s check without replay on restart', async (result) => {
    const { rt, project, item, check } = await setupPreviewCheck();
    const preview = vi.spyOn(TryoutService.prototype, 'run').mockResolvedValue({ report: `Check ${result}`, shots: [], url: 'http://localhost:1234', verdict: { kind: 'shown' },
      checks: [{ def: check, outcome: { result, log: [], failedStep: null, reason: result === 'not_run' ? 'App not started' : null, pictures: [] } }] });
    const run = await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const attempt = rt.orchestrator.attempts(run.id).find((a) => a.phase === 'preview')!;
    expect(rt.orchestrator.getRun(run.id).state).toBe(result === 'passed' ? 'completed' : 'blocked');
    expect(attempt.selection.roadmapChecksInFlight).toEqual([]);
    expect(attempt.selection.roadmapCheckResults).toEqual([expect.objectContaining({ result, artifactId: attempt.artifactId })]);
    expect(rt.roadmapEvidence.verifications(project.id).map((v) => v.result)).toEqual(result === 'passed' ? ['passed'] : []);
    const beforeRestart = preview.mock.calls.length;
    expect(beforeRestart).toBe(result === 'passed' ? 1 : 3);
    const next = makeRuntime(dir!, {}, { backend: new ScriptedBackend({ script: cooperative }) });
    runtimes.push(next);
    next.orchestrator.recover();
    await next.orchestrator.waitForIdle();
    expect(next.orchestrator.getRun(run.id).state).toBe(result === 'passed' ? 'completed' : 'blocked');
    expect(preview).toHaveBeenCalledTimes(beforeRestart);
  });

  it('settles undispatched checks when Preview is disabled after phase selection', async () => {
    const { rt, project, item } = await setupPreviewCheck();
    vi.mocked(TryoutService.prototype.planFor)
      .mockReturnValueOnce({ via: 'launch', paths: [], mobile: false })
      .mockReturnValue(null);
    const preview = vi.spyOn(TryoutService.prototype, 'run');
    const run = await rt.orchestrator.start(item.id, 'test');
    expect(run.phases).toContain('preview');
    await rt.orchestrator.waitForIdle();
    const attempt = rt.orchestrator.attempts(run.id).find((a) => a.phase === 'preview')!;
    expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');
    expect(preview).not.toHaveBeenCalled();
    expect(attempt.selection.roadmapChecksInFlight).toEqual([]);
    expect(attempt.selection.roadmapCheckResults).toEqual([expect.objectContaining({ result: 'not_run', artifactId: attempt.artifactId })]);
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).find((e) => e.type === 'preview.finished')!.payload).toMatchObject({ skipped: true });
    expect(rt.roadmapEvidence.verifications(project.id)).toEqual([]);
  });

  it('counts check-only pictures in completion evidence and preserves the Preview approval gate', async () => {
    const { rt, project, item, check } = await setupPreviewCheck('browser', true);
    const preview = vi.spyOn(TryoutService.prototype, 'run').mockResolvedValue({ report: 'Saved record verified', shots: [], url: 'http://localhost:1234', verdict: { kind: 'shown' },
      checks: [{ def: check, outcome: { result: 'passed', log: [], failedStep: null, reason: null, pictures: [{ caption: 'Saved record', png: CHECK_PNG }] } }] });
    const run = await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const attempt = rt.orchestrator.attempts(run.id).find((a) => a.phase === 'preview')!;
    expect(rt.orchestrator.getRun(run.id).state).toBe('waiting_approval');
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).find((e) => e.type === 'preview.finished')!.payload).toMatchObject({ shots: 1, skipped: false });
    expect(rt.attachments.forOwner('preview', attempt.artifactId!)).toHaveLength(1);
    expect(attempt.selection.roadmapChecksInFlight).toEqual([]);
    const approval = rt.orchestrator.approvals(project.id, 'pending').find((a) => a.runId === run.id)!;
    rt.orchestrator.decideApproval(approval.id, 'approve', 'person');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
    expect(preview).toHaveBeenCalledTimes(1);
  });
});

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HUB_TASK_DEFAULTS, type ChatTaskStatus } from '../src/chatTasks.ts';
import { ScriptedBackend, type ExecutionRequest, type ExecutionResult } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: Array<{ rt: Runtime; dir: string; release: () => void }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { rt, dir, release } of fixtures.splice(0)) {
    rt.chat.stop(); rt.orchestrator.stop(); release();
    await rt.chat.idle(); await rt.orchestrator.waitForIdle(); rt.close(); cleanup(dir);
  }
});
async function waitFor(test: () => boolean) {
  for (let i = 0; i < 200 && !test(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(test()).toBe(true);
}
async function fixture() {
  const dir = scratchDir();
  const held: Array<{ request: ExecutionRequest; resolve: (result: Partial<ExecutionResult>) => void }> = [];
  const backend = new ScriptedBackend({ script: (request) => new Promise((resolve) => { held.push({ request, resolve }); }) });
  const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
  fixtures.push({ rt, dir, release: () => held.forEach((call) => call.resolve({ ok: false, cancelled: true })) });
  vi.spyOn(rt.mcp, 'forDecision').mockResolvedValue({ disable: [] });
  const project = await rt.projects.register({ name: 'Ownership fixture', repoPath: await makeRepo(dir) }, 'test');
  // A fallback engine on the same CLI only: Orion waits for Codex instead of falling back to another CLI.
  const orion = rt.agents.create({ name: 'Orion', role: 'Project architect', provider: 'codex', fallbackEngines: [{ provider: 'codex', model: 'astra', effort: 'high' }], persona: { mustDo: 'Keep the Orion responsibility' } }, 'test');
  const specialist = rt.agents.create({ name: 'Maya', role: 'Delivery specialist', provider: 'codex' }, 'test');
  const setLead = (agentId: string | null, instructions = 'MANDATE: validate delivery evidence before closure') => rt.projectLead.update(project.id, {
    agentId, autonomy: 'autonomous', instructions, expectedRevision: rt.projectLead.get(project.id).policy.revision,
  }, 'test');
  const makeTask = (status: ChatTaskStatus = 'specifying') => {
    const conversationId = randomUUID();
    const timestamp = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(conversationId, project.id, 'A commitment', 'test', timestamp, timestamp);
    return rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: specialist.id,
      originMessageId: null, title: 'Deliver the requested change', summary: 'Preserve the agreed scope', consult: [], path: 'chat',
      autonomy: 'autonomous', status, settings: { ...HUB_TASK_DEFAULTS, mergeAtEnd: false } }, 'test');
  };
  return { rt, dir, backend, held, project, orion, specialist, setLead, makeTask };
}

describe('project lead runtime authority', () => {
  it('routes an existing commitment to the designated owner with its durable mandate and role', async () => {
    const { rt, backend, orion, setLead, makeTask } = await fixture();
    setLead(orion.id);
    const task = makeTask();
    rt.chat.recover(); await rt.chat.supervise();
    await waitFor(() => backend.calls.length === 1);
    expect(backend.calls[0]!.agent.id).toBe(orion.id);
    expect(backend.calls[0]!.prompt).toContain('MANDATE: validate delivery evidence before closure');
    expect(backend.calls[0]!.prompt).toContain('Keep the Orion responsibility');
    expect(rt.chat.tasks.get(task.id).speakerAgentId).toBe(orion.id);
    const reads = vi.spyOn(rt.chat, 'messages');
    const events = rt.events.lastId();
    for (let i = 0; i < 3; i++) await rt.chat.supervise();
    expect(backend.calls).toHaveLength(1);
    expect(reads).not.toHaveBeenCalled();
    expect(rt.events.lastId()).toBe(events);
  });

  it('does not start the replacement until the old call settles and discards its late specification', async () => {
    const { rt, backend, held, orion, specialist, setLead, makeTask } = await fixture();
    setLead(orion.id);
    const task = makeTask();
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    setLead(specialist.id, 'NEW MANDATE');
    await rt.chat.supervise();
    expect(held[0]!.request.signal.aborted).toBe(true);
    expect(backend.calls).toHaveLength(1);
    held[0]!.resolve({ answer: '\n```orqestria-task-spec\n' + JSON.stringify({ title: 'STALE PLAN', description: 'Must not execute', acceptance: ['bad'], lead: { agent: 'Orion' }, reviewers: [], subtasks: [], askBeforeStart: false, askBeforeMerge: false, reason: '' }) + '\n```' });
    await waitFor(() => held.length === 2);
    expect(backend.calls[1]!.agent.id).toBe(specialist.id);
    expect(backend.calls[1]!.prompt).toContain('NEW MANDATE');
    expect(rt.chat.tasks.get(task.id).spec).toBeNull();
    expect(rt.workItems.list(task.projectId)).toHaveLength(0);
  });

  it('keeps removal and user waits silent and does not resurrect the removed owner after restart', async () => {
    const { rt, backend, orion, setLead, makeTask } = await fixture();
    setLead(orion.id);
    const ready = makeTask();
    const waiting = makeTask('awaiting_start');
    setLead(null);
    const messages = rt.db.prepare('SELECT count(*) AS n FROM chat_messages').get();
    rt.chat.recover();
    for (let i = 0; i < 3; i++) await rt.chat.supervise();
    expect(backend.calls).toHaveLength(0);
    expect(rt.chat.tasks.get(ready.id).status).toBe('choosing');
    expect(rt.chat.tasks.get(ready.id).autonomy).toBe('approval');
    expect(rt.chat.tasks.get(waiting.id).status).toBe('awaiting_start');
    expect(rt.db.prepare('SELECT count(*) AS n FROM chat_messages').get()).toEqual(messages);
  });

  it('uses the configured autonomy and owner for a Roadmap task without an extra autonomy question', async () => {
    const { rt, backend, project, orion, setLead } = await fixture();
    setLead(orion.id);
    const item = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Delivery', committed: true }, 'test');
    const started = rt.chat.startRoadmapTask(project.id, item.id, {}, 'test');
    expect('started' in started).toBe(true);
    if (!('started' in started)) throw new Error('Expected task');
    await waitFor(() => backend.calls.length === 1);
    const task = rt.chat.tasks.get(started.started.taskId);
    expect(task.speakerAgentId).toBe(orion.id);
    expect(task.autonomy).toBe('autonomous');
    expect(task.status).toBe('specifying');
  });

  it.each([undefined, 'approval'] as const)('routes a Hub task from another speaker to the project owner, preserving explicit %s mode', async (autonomy) => {
    const { rt, backend, held, project, orion, specialist, setLead } = await fixture();
    setLead(orion.id);
    const sent = await rt.chat.send(project.id, { agentId: specialist.id, message: 'Deliver the agreed change', ...(autonomy ? { autonomy } : {}) }, 'person');
    await waitFor(() => held.length === 1);
    held[0]!.resolve({ answer: '\n```orqestria-task\n' + JSON.stringify({ title: 'Deliver the agreed change', summary: 'Keep the requirements', consult: ['Orion'] }) + '\n```' });
    await waitFor(() => held.length === 2);
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    expect(task.speakerAgentId).toBe(orion.id);
    expect(task.autonomy).toBe(autonomy ?? 'autonomous');
    expect(backend.calls.map((call) => call.agent.id)).toEqual([specialist.id, orion.id]);
  });

  it('says when a task\'s turn parked on quota comes back, and nothing for a turn that runs', async () => {
    const { rt, held, orion, setLead, makeTask } = await fixture();
    setLead(orion.id);
    const task = makeTask();
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    expect(rt.chat.quotaWait(task.id)).toBeNull();
    held[0]!.resolve({ ok: false, errorClass: 'quota_exhausted', quota: [{ provider: 'codex', window: 'five_hour', usedPercent: 100, status: 'rate_limited', resetsAt: '2099-01-01T00:00:00.000Z', observedAt: new Date().toISOString(), source: 'test' }] });
    await waitFor(() => Boolean(rt.db.prepare("SELECT id FROM chat_messages WHERE task_id = ? AND status = 'waiting'").get(task.id)));
    expect(rt.chat.quotaWait(task.id)).toEqual({ until: '2099-01-01T00:00:00.000Z' });
  });

  it('keeps an existing provider wait through owner replacement and restart even when the new owner has a ready provider', async () => {
    const { rt, dir, backend, held, project, orion, specialist, setLead, makeTask } = await fixture();
    setLead(orion.id);
    const task = makeTask();
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    held[0]!.resolve({ ok: false, errorClass: 'quota_exhausted', quota: [{ provider: 'codex', window: 'five_hour', usedPercent: 100, status: 'rate_limited', resetsAt: '2099-01-01T00:00:00.000Z', observedAt: new Date().toISOString(), source: 'test' }] });
    await waitFor(() => Boolean(rt.db.prepare("SELECT id FROM chat_messages WHERE task_id = ? AND status = 'waiting'").get(task.id)));
    rt.agents.update(specialist.id, { provider: 'claude-code' }, 'test');
    setLead(specialist.id);
    await rt.chat.supervise();
    expect(backend.calls).toHaveLength(1);
    await rt.chat.idle();
    const index = fixtures.findIndex((entry) => entry.rt === rt);
    const previous = fixtures.splice(index, 1)[0]!;
    rt.close();
    const next = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
    fixtures.push({ ...previous, rt: next });
    next.orchestrator.recover(); next.chat.recover();
    for (let i = 0; i < 3; i++) await next.chat.supervise();
    expect(next.projectLead.get(project.id).policy.agentId).toBe(specialist.id);
    expect(next.db.prepare("SELECT count(*) AS n FROM chat_messages WHERE task_id = ? AND status = 'waiting'").get(task.id)).toEqual({ n: 1 });
    expect(backend.calls).toHaveLength(1);
  });

  it('permits an explicit manual approval task while off, without granting autonomous authority', async () => {
    const { rt, backend, project, setLead } = await fixture();
    setLead(null);
    const item = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Manual delivery', committed: true }, 'test');
    const started = rt.chat.startRoadmapTask(project.id, item.id, {}, 'test');
    if (!('started' in started)) throw new Error('Expected task');
    expect(rt.chat.tasks.get(started.started.taskId).status).toBe('choosing');
    expect(backend.calls).toHaveLength(0);
    expect(() => rt.chat.choose(started.started.taskId, 'autonomous', 'person')).toThrow();
    rt.chat.choose(started.started.taskId, 'approval', 'person');
    await waitFor(() => backend.calls.length === 1);
    expect(rt.chat.tasks.get(started.started.taskId).autonomy).toBe('approval');
    expect(backend.calls[0]!.prompt).toContain('approval');
  });

  it.each(['project', 'global'] as const)('revokes %s-disabled leadership and does not revive it when the agent is enabled', async (scope) => {
    const { rt, backend, held, project, orion, setLead, makeTask } = await fixture();
    setLead(orion.id);
    const task = makeTask();
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    if (scope === 'project') rt.agents.deactivateInProject(project.id, orion.id, 'person');
    else rt.agents.update(orion.id, { active: false }, 'person');
    expect(held[0]!.request.signal.aborted).toBe(true);
    held[0]!.resolve({ answer: 'A late answer' });
    await rt.chat.idle();
    if (scope === 'project') rt.agents.activateInProject(project.id, [orion.id], 'person');
    else rt.agents.update(orion.id, { active: true }, 'person');
    await rt.chat.supervise();
    expect(rt.projectLead.get(project.id).policy.agentId).toBeNull();
    expect(rt.chat.tasks.get(task.id).status).toBe('choosing');
    expect(backend.calls).toHaveLength(1);
  });

  it('preserves the revoked policy and manual wait across an actual runtime restart', async () => {
    const { rt, dir, backend, orion, setLead, makeTask } = await fixture();
    setLead(orion.id);
    const task = makeTask();
    setLead(null);
    rt.close();
    fixtures.splice(fixtures.findIndex((entry) => entry.rt === rt), 1);
    const next = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
    fixtures.push({ rt: next, dir, release: () => undefined });
    next.orchestrator.recover(); next.chat.recover();
    for (let i = 0; i < 3; i++) await next.chat.supervise();
    expect(next.projectLead.get(task.projectId).policy.agentId).toBeNull();
    expect(next.chat.tasks.get(task.id).status).toBe('choosing');
    expect(backend.calls).toHaveLength(0);
  });
});

describe('an autonomous lead keeps the Roadmap moving', () => {
  const roadmapTasks = (rt: Runtime, projectId: string) => (rt.db.prepare("SELECT roadmap_item_id AS itemId, status FROM chat_tasks WHERE project_id = ? AND roadmap_item_id IS NOT NULL ORDER BY rowid").all(projectId) as Array<{ itemId: string; status: string }>);

  it('takes the next committed part by itself when nothing else is open, one at a time, never one it already tried', async () => {
    const { rt, project, orion, setLead } = await fixture();
    setLead(orion.id);
    const first = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Ledger', committed: true }, 'test');
    const second = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Reports', committed: true }, 'test');
    rt.chat.recover(); await rt.chat.supervise();
    expect(roadmapTasks(rt, project.id).map((t) => t.itemId)).toEqual([first.id]);
    await rt.chat.supervise();
    expect(roadmapTasks(rt, project.id)).toHaveLength(1);
    // Once that task is over the next part comes, and the tried one is not started again.
    const [task] = rt.db.prepare('SELECT id FROM chat_tasks WHERE roadmap_item_id = ?').all(first.id) as Array<{ id: string }>;
    rt.chat.cancelTask(task!.id, 'person');
    await rt.chat.supervise();
    expect(roadmapTasks(rt, project.id).map((t) => t.itemId)).toEqual([first.id, second.id]);
  });

  it('commits an idea first only when the lead may decide the direction; a lead that may not leaves ideas alone', async () => {
    const { rt, project, orion, setLead } = await fixture();
    setLead(orion.id);
    const idea = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Relationship graph', committed: false }, 'test');
    rt.chat.recover(); await rt.chat.supervise();
    expect(roadmapTasks(rt, project.id)).toHaveLength(0);
    rt.projectLead.update(project.id, { agentId: orion.id, autonomy: 'autonomous', instructions: '', allowances: ['direction_decisions'], expectedRevision: rt.projectLead.get(project.id).policy.revision }, 'test');
    await rt.chat.supervise();
    expect(rt.roadmap.item(project.id, idea.id).committed).toBe(true);
    expect(roadmapTasks(rt, project.id).map((t) => t.itemId)).toEqual([idea.id]);
  });

  it('waits while agents work, and leaves the Roadmap to the person under a lead that is not autonomous', async () => {
    const { rt, project, orion, setLead, makeTask } = await fixture();
    setLead(orion.id);
    rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Ledger', committed: true }, 'test');
    makeTask('specifying');
    rt.chat.recover(); await rt.chat.supervise();
    expect(roadmapTasks(rt, project.id)).toHaveLength(0);
    rt.db.prepare("UPDATE chat_tasks SET status = 'cancelled' WHERE project_id = ?").run(project.id);
    rt.projectLead.update(project.id, { agentId: orion.id, autonomy: 'auto', instructions: '', expectedRevision: rt.projectLead.get(project.id).policy.revision }, 'test');
    await rt.chat.supervise();
    expect(roadmapTasks(rt, project.id)).toHaveLength(0);
  });

  it.each(['awaiting_unblock', 'awaiting_merge', 'awaiting_start', 'choosing'] as const)('goes on beside work that waits for the person (%s)', async (status) => {
    const { rt, project, orion, setLead, makeTask } = await fixture();
    setLead(orion.id);
    const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Ledger', committed: true }, 'test');
    makeTask(status);
    rt.chat.recover(); await rt.chat.supervise();
    expect(roadmapTasks(rt, project.id).map((t) => t.itemId)).toEqual([part.id]);
  });

  it('goes on beside a Board card kept for a later date', async () => {
    const { rt, project, orion, setLead } = await fixture();
    setLead(orion.id);
    const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Ledger', committed: true }, 'test');
    rt.workItems.create({ projectId: project.id, type: 'task', title: 'Measure in January', source: 'agent' }, 'test');
    rt.chat.recover(); await rt.chat.supervise();
    expect(roadmapTasks(rt, project.id).map((t) => t.itemId)).toEqual([part.id]);
  });

  it('stops at three things that wait for the person, and says so', async () => {
    const { rt, project, orion, setLead, makeTask } = await fixture();
    setLead(orion.id);
    rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Ledger', committed: true }, 'test');
    for (let i = 0; i < 3; i++) makeTask('awaiting_start');
    rt.chat.recover(); await rt.chat.supervise();
    expect(roadmapTasks(rt, project.id)).toHaveLength(0);
    expect(rt.projectReview.view(project.id).hold).toEqual({ reason: 'waiting_limit', count: 3 });
  });

  it('says how many parts are unproven when it tried every one', async () => {
    const { rt, project, orion, setLead } = await fixture();
    setLead(orion.id);
    const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Ledger', committed: true }, 'test');
    expect(rt.projectReview.view(project.id).hold).toBeNull();
    rt.chat.recover(); await rt.chat.supervise();
    expect(rt.projectReview.view(project.id).hold).toBeNull();
    const [task] = rt.db.prepare('SELECT id FROM chat_tasks WHERE roadmap_item_id = ?').all(part.id) as Array<{ id: string }>;
    rt.chat.cancelTask(task!.id, 'person');
    await rt.chat.supervise();
    expect(rt.projectReview.view(project.id).hold).toEqual({ reason: 'nothing_left', count: 1 });
  });
});

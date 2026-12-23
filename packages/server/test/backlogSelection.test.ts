import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend, type ExecutionRequest, type ExecutionResult } from '../src/execution/backend.ts';
import { GOALS_KEY } from '../src/knowledge.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: Array<{ rt: Runtime; dir: string; release: () => void }> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const { rt, dir, release } of fixtures.splice(0)) {
    rt.chat.stop(); rt.orchestrator.stop(); release();
    await rt.chat.idle(); await rt.orchestrator.waitForIdle(); rt.close(); cleanup(dir);
  }
});
async function waitFor(check: () => boolean) {
  for (let i = 0; i < 300 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  expect(check()).toBe(true);
}
const started = (result: ReturnType<Runtime['chat']['startRoadmapTask']>) => ('started' in result ? result.started.taskId : '');
async function fixture(interval = 0, honorAbort = true, limit = 40, cortex = false, openPart = false) {
  const dir = scratchDir();
  const held: Array<{ request: ExecutionRequest; resolve: (result: Partial<ExecutionResult>) => void }> = [];
  const backend = new ScriptedBackend({ script: request => new Promise(resolve => {
    held.push({ request, resolve });
    if (honorAbort) {
      if (request.signal.aborted) resolve({ ok: false, cancelled: true });
      else request.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true });
    }
  }) });
  const rt = makeRuntime(dir, { supervisionIntervalMs: interval }, { backend });
  fixtures.push({ rt, dir, release: () => held.forEach(call => call.resolve({ ok: false, cancelled: true })) });
  const project = await rt.projects.register({ name: 'Checkout', repoPath: await makeRepo(dir), settings: { maxExecutionsPerRun: limit } }, 'test');
  const owner = rt.agents.create({ name: 'PO', role: 'Product owner', provider: 'claude-code' }, 'test');
  rt.projectLead.initialize(project.id, { agentId: cortex ? null : owner.id, autonomy: 'autonomous', instructions: 'Prioritize reliable checkout over appearance.' }, 'test');
  rt.boardSettings.save(project.id, { maxActiveRuns: 1 }, 'test');
  rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: GOALS_KEY, docType: 'spec', title: 'Goals', content: 'Customers must be able to finish checkout.', provenance: { source: 'agent_draft' }, actor: 'test' });
  const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Reliable checkout', committed: true }, 'test');
  // Already tried once, so these tests see the Backlog alone: the lead starts no Roadmap part beside it.
  if (!openPart) rt.chat.cancelTask(started(rt.chat.startRoadmapTask(project.id, part.id, {}, 'test')), 'test');
  await rt.chat.idle(); held.length = 0; backend.calls.length = 0;
  const create = (title: string, priority: 'low' | 'urgent' = 'low') => rt.workItems.create({ projectId: project.id, type: 'task', title, priority, description: title, acceptance: ['The agreed behavior works'] }, 'test');
  const choose = (workItemId: string | null, reason = 'This advances checkout reliability.') => '```orqestria-backlog-selection\n' + JSON.stringify({ workItemId, reason }) + '\n```';
  return { rt, dir, backend, held, project, owner, part, create, choose };
}

describe('autonomous project owner backlog selection', () => {
  it('starts the owner-selected goal-serving item while idle, rather than blindly taking the highest priority', async () => {
    const { rt, held, project, owner, part, create, choose } = await fixture();
    const cosmetic = create('Recolor the dashboard', 'urgent');
    const checkout = create('Repair checkout');
    rt.roadmap.link(project.id, part.id, checkout.id, 'test');
    rt.chat.recover(); await rt.chat.supervise();
    await waitFor(() => held.length === 1);
    expect(held[0]!.request.agent.id).toBe(owner.id);
    expect(held[0]!.request.mode).toBe('read_only');
    expect(held[0]!.request.webSearch).toBe(false);
    expect(held[0]!.request.mcp).toMatchObject({ allow: [] });
    expect(held[0]!.request.prompt).toContain('Customers must be able to finish checkout.');
    expect(held[0]!.request.prompt).toContain('Reliable checkout');
    expect(held[0]!.request.prompt).toContain(cosmetic.id);
    expect(held[0]!.request.prompt).toContain(checkout.id);
    expect(held[0]!.request.prompt).toContain('"roadmapItemIds":["' + part.id + '"]');
    await Promise.all([rt.chat.supervise(), rt.chat.supervise()]);
    expect(held).toHaveLength(1);
    held[0]!.resolve({ answer: choose(checkout.id) });
    await waitFor(() => rt.orchestrator.latestRun(checkout.id) !== null);
    expect(rt.orchestrator.latestRun(cosmetic.id)).toBeNull();
    const pulled = rt.events.matching(project.id, 'run.pulled_from_backlog', 'workItemId', checkout.id);
    expect(pulled).toHaveLength(1);
    expect(pulled[0]!.payload).toMatchObject({ reason: 'This advances checkout reliability.', agentId: owner.id });
  });

  it('looks at the Backlog first, and takes the next Roadmap part when it chooses nothing there', async () => {
    const { rt, held, project, part, create, choose } = await fixture(0, true, 40, false, true);
    create('Recolor the dashboard');
    const partTasks = () => rt.db.prepare('SELECT 1 FROM chat_tasks WHERE project_id = ? AND roadmap_item_id = ?').all(project.id, part.id).length;
    rt.chat.recover(); await rt.chat.supervise();
    await waitFor(() => held.length === 1);
    expect(partTasks()).toBe(0);
    held[0]!.resolve({ answer: choose(null, 'Nothing here serves the goal.') });
    await waitFor(() => rt.events.matching(project.id, 'backlog.selection_decided', 'status', 'deferred').length === 1);
    await rt.chat.supervise();
    expect(partTasks()).toBe(1);
  });

  it.each(['auto', 'approval', 'disabled', 'revoked', 'power-off'] as const)('does not select backlog work with %s authority', async mode => {
    const { rt, held, project, owner, create } = await fixture();
    const item = create('Repair checkout');
    if (mode === 'disabled') rt.boardSettings.save(project.id, { autoPullBacklog: false }, 'test');
    else if (mode === 'power-off') rt.settings.update({ 'runtime.enabled': false }, 'test');
    else rt.projectLead.update(project.id, { agentId: mode === 'revoked' ? null : owner.id, autonomy: mode === 'revoked' ? 'autonomous' : mode, instructions: '', expectedRevision: 1 }, 'test');
    rt.chat.recover(); await rt.chat.supervise(); await rt.chat.idle();
    expect(held).toHaveLength(0);
    expect(rt.orchestrator.latestRun(item.id)).toBeNull();
  });

  it('the heartbeat finds eligible backlog even without a new event or a completed run', async () => {
    const { rt, held, create, choose } = await fixture(15);
    const item = create('Repair checkout');
    rt.workItems.transition(item.id, 'blocked', { actor: 'test' });
    rt.chat.recover(); await rt.chat.supervise();
    expect(held).toHaveLength(0);
    rt.db.prepare("UPDATE work_items SET state = 'backlog' WHERE id = ?").run(item.id);
    await waitFor(() => held.length === 1);
    held[0]!.resolve({ answer: choose(item.id) });
    await waitFor(() => rt.orchestrator.latestRun(item.id) !== null);
  });

  it('does not re-ask an unchanged deferred backlog, but reassesses when the goals change', async () => {
    const { rt, held, project, create, choose } = await fixture();
    const item = create('Repair checkout');
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    held[0]!.resolve({ answer: choose(null, 'The current goal needs an owner decision first.') });
    await rt.chat.idle();
    for (let i = 0; i < 3; i++) { await rt.chat.supervise(); await rt.chat.idle(); }
    expect(held).toHaveLength(1);
    expect(rt.orchestrator.latestRun(item.id)).toBeNull();
    rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: GOALS_KEY, docType: 'spec', title: 'Goals', content: 'Repair checkout before any design work.', provenance: { source: 'agent_draft' }, actor: 'test' });
    await rt.chat.supervise(); await waitFor(() => held.length === 2);
    expect(held[1]!.request.prompt).toContain('Repair checkout before any design work.');
  });

  it.each(['revoked', 'disabled', 'edited', 'goals', 'manual-start'] as const)('discards a selection after %s changes while the owner is thinking', async change => {
    const { rt, held, project, create, choose } = await fixture(0, false);
    const item = create('Repair checkout');
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    if (change === 'revoked') rt.projectLead.update(project.id, { agentId: null, autonomy: 'autonomous', instructions: '', expectedRevision: 1 }, 'test');
    else if (change === 'disabled') rt.boardSettings.save(project.id, { autoPullBacklog: false }, 'test');
    else if (change === 'edited') rt.workItems.update(item.id, { title: 'Different scope', expectedVersion: item.version }, 'test');
    else if (change === 'goals') rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: GOALS_KEY, docType: 'spec', title: 'Goals', content: 'Pause checkout delivery.', provenance: { source: 'agent_draft' }, actor: 'test' });
    else await rt.orchestrator.start(item.id, 'test');
    held[0]!.resolve({ answer: choose(item.id) });
    await rt.chat.idle();
    expect(rt.events.matching(project.id, 'run.pulled_from_backlog', 'workItemId', item.id)).toHaveLength(0);
    if (change !== 'manual-start') expect(rt.orchestrator.latestRun(item.id)).toBeNull();
    else expect(rt.db.prepare('SELECT count(*) AS n FROM runs WHERE work_item_id = ?').get(item.id)).toEqual({ n: 1 });
  });

  it.each(['invalid', 'foreign', 'failure'] as const)('keeps work in the backlog after a %s answer and does not loop on every heartbeat', async outcome => {
    const { rt, held, create, choose } = await fixture();
    const item = create('Repair checkout');
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    held[0]!.resolve(outcome === 'failure' ? { ok: false, errorClass: 'unknown' } : { answer: outcome === 'invalid' ? 'I chose something.' : choose('outside-the-candidate-set') });
    await rt.chat.idle();
    for (let i = 0; i < 3; i++) { await rt.chat.supervise(); await rt.chat.idle(); }
    expect(held).toHaveLength(1);
    expect(rt.workItems.get(item.id).state).toBe('backlog');
    expect(rt.orchestrator.latestRun(item.id)).toBeNull();
  });

  it('keeps completed dependencies eligible for owner selection rather than automatically starting that backlog item', async () => {
    const { rt, held, create } = await fixture();
    const prerequisite = create('Prerequisite');
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(prerequisite.id);
    const item = create('Repair checkout');
    rt.workItems.addDependency(item.id, prerequisite.id);
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length > 0);
    expect(rt.orchestrator.latestRun(item.id)).toBeNull();
    expect(held[0]!.request.prompt).toContain('AUTONOMOUS BACKLOG SELECTION');
    expect(held[0]!.request.prompt).toContain(item.id);
  });

  it('preserves Ready precedence and capacity, and never falls back to blind priority pulling for an autonomous owner', async () => {
    const { rt, held, project, create } = await fixture();
    const backlog = create('Repair checkout', 'urgent');
    rt.orchestrator.fillSlots(project.id, { pullBacklog: true });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(rt.orchestrator.latestRun(backlog.id)).toBeNull();
    const ready = create('Already commissioned');
    rt.workItems.transition(ready.id, 'ready', { actor: 'test' });
    rt.chat.recover(); await rt.chat.supervise();
    await waitFor(() => rt.orchestrator.latestRun(ready.id) !== null);
    await rt.chat.supervise(); await rt.chat.idle();
    expect(rt.orchestrator.latestRun(backlog.id)).toBeNull();
    expect(held.every(call => !call.request.prompt.includes('AUTONOMOUS BACKLOG SELECTION'))).toBe(true);
  });

  it('offers only executable work, excluding unresolved dependencies, held chat work, monitoring bugs and archived work', async () => {
    const { rt, held, project, create } = await fixture();
    const available = create('Repair checkout');
    const blocked = create('Waiting on owner');
    rt.workItems.transition(blocked.id, 'blocked', { actor: 'test' });
    const dependent = create('Depends on owner decision');
    rt.workItems.addDependency(dependent.id, blocked.id);
    const archived = create('Archived'); rt.workItems.archive(archived.id, 'test');
    const sentry = rt.workItems.create({ projectId: project.id, type: 'bug', title: 'Monitor only', source: 'sentry' }, 'test');
    const errors = rt.workItems.create({ projectId: project.id, type: 'bug', title: 'Error ticket', source: 'errors' }, 'test');
    const agent = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Unreleased plan', source: 'agent' }, 'test');
    const chat = create('Awaiting chat approval');
    rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('held-conversation', project.id, 'Held', 'test', new Date().toISOString(), new Date().toISOString());
    rt.db.prepare('UPDATE work_items SET chat_conversation_id = ? WHERE id = ?').run('held-conversation', chat.id);
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    const candidates = held[0]!.request.prompt.match(/<<<ELIGIBLE BACKLOG[^\n]*\n([\s\S]*?)>>>END/)![1]!;
    expect(candidates).toContain(available.id);
    for (const item of [blocked, dependent, archived, sentry, errors, agent, chat]) expect(candidates).not.toContain(item.id);
    expect(rt.workItems.list(project.id).filter(item => item.state === 'running')).toHaveLength(0);
  });

  it('preserves a deferred decision over a runtime restart', async () => {
    const { rt, dir, backend, held, create, choose } = await fixture();
    const item = create('Repair checkout');
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    held[0]!.resolve({ answer: choose(null, 'Wait for a clarified outcome.') });
    await rt.chat.idle(); rt.close();
    const next = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
    fixtures.find(entry => entry.rt === rt)!.rt = next;
    next.orchestrator.recover(); next.chat.recover();
    await next.chat.supervise(); await next.chat.idle();
    expect(held).toHaveLength(1);
    expect(next.orchestrator.latestRun(item.id)).toBeNull();
  });

  it('bounds failed assessment retries with a persistent cooldown instead of retrying forever', async () => {
    const { rt, held, create } = await fixture();
    create('Repair checkout');
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    rt.chat.recover(); await rt.chat.supervise();
    for (let attempt = 0; attempt < 3; attempt++) {
      await waitFor(() => held.length === attempt + 1);
      held[attempt]!.resolve({ ok: false, errorClass: 'unknown' });
      await rt.chat.idle();
      vi.setSystemTime(start + (attempt + 1) * 6 * 60_000);
      await rt.chat.supervise();
    }
    await rt.chat.idle();
    expect(held).toHaveLength(3);
  });
});


describe('durable Board backlog coordination allowance', () => {
  const episode = (rt: Runtime, projectId: string) => {
    const row = rt.db.prepare("SELECT id FROM chat_tasks WHERE project_id=? AND json_extract(settings,'$.backlogCoordination.version')=1 ORDER BY rowid DESC LIMIT 1").get(projectId) as {id:string}|undefined;
    return row ? rt.chat.tasks.get(row.id) : null;
  };
  it('reserves before selection and shares that ledger with the selected actual execution', async () => {
    const { rt, held, project, create, choose } = await fixture();
    const item = create('Repair checkout');
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    const task = episode(rt, project.id);
    expect(task).toMatchObject({ path: 'board', originMessageId: null, settings: { leadBudget: { originalLimit: 40, spent: 1 }, backlogCoordination: { authority: 'board_auto_pull' } } });
    expect(rt.chat.messages(task!.conversationId).filter(m => m.role === 'user')).toHaveLength(0);
    expect(held[0]!.request.prompt).toContain('Project lead operating mandate v1');
    expect(held[0]!.request.prompt).toContain('"spent":1');
    held[0]!.resolve({ answer: choose(item.id) });
    await waitFor(() => held.length >= 2);
    const { leadTaskForWorkItem, taskBudget } = await import('../src/projectLeadResources.ts');
    expect(leadTaskForWorkItem(rt.db, item.id)).toBe(task!.id);
    expect(taskBudget(rt.db, task!.id)).toMatchObject({ originalLimit: 40, spent: 2 });
    expect(rt.chat.tasks.get(task!.id).workItemIds).toEqual([item.id]);
    expect(rt.chat.tasks.get(task!.id).spec).toMatchObject({ title: item.title, acceptance: item.acceptance, askBeforeStart: false });
    expect(rt.chat.tasks.get(task!.id).settings.backlogCoordination?.selected).toMatchObject({ workItemId: item.id, version: item.version });
  });

  it('does not refill on changed goals or restart, and human more_runs resumes only selection', async () => {
    const { rt, dir, held, project, create, choose } = await fixture(0, true, 1);
    create('Repair checkout');
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    held[0]!.resolve({ answer: choose(null) }); await rt.chat.idle();
    const original = episode(rt, project.id);
    expect(original?.settings.leadBudget).toMatchObject({ originalLimit: 1, spent: 1 });
    rt.chat.stop(); rt.orchestrator.stop(); await rt.orchestrator.waitForIdle(); rt.close();
    fixtures.splice(fixtures.findIndex(f => f.rt === rt), 1);
    const backend = new ScriptedBackend({ script: () => ({ answer: choose(null) }) });
    const reopened = makeRuntime(dir, {}, { backend });
    fixtures.push({ rt: reopened, dir, release: () => {} });
    reopened.knowledge.writeRevision({ projectId: project.id, canonicalKey: GOALS_KEY, docType: 'spec', title: 'Goals', content: 'Repair checkout before design changes.', provenance: { source: 'agent_draft' }, actor: 'test' });
    reopened.chat.recover(); await reopened.chat.supervise(); await reopened.chat.idle();
    const waiting = episode(reopened, project.id)!;
    expect(waiting.id).toBe(original!.id);
    expect(waiting).toMatchObject({ status: 'awaiting_unblock', question: { kind: 'unblock', workItemId: null, machineReason: { kind: 'budget_used', max: 1 } }, settings: { leadBudget: { spent: 1 } } });
    expect(backend.calls).toHaveLength(0);
    reopened.chat.unblock(waiting.id, 'more_runs', 'person'); await reopened.chat.idle();
    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0]!.prompt).toContain('AUTONOMOUS BACKLOG SELECTION');
    expect(episode(reopened, project.id)?.settings.leadBudget).toMatchObject({ originalLimit: 1, spent: 2 });
    expect(episode(reopened, project.id)?.workItemIds).toEqual([]);
  });

  it.each(['missing', 'malformed'] as const)('holds a %s episode ledger without new calls or resetting its allowance', async invalid => {
    const { rt, held, project, create, choose } = await fixture();
    create('Repair checkout');
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    held[0]!.resolve({ answer: choose(null) }); await rt.chat.idle();
    const task = episode(rt, project.id)!;
    if (invalid === 'missing') rt.db.prepare("UPDATE chat_tasks SET settings=json_remove(settings,'$.leadBudget') WHERE id=?").run(task.id);
    else rt.db.prepare("UPDATE chat_tasks SET settings=json_set(settings,'$.leadBudget.spent',0) WHERE id=?").run(task.id);
    rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: GOALS_KEY, docType: 'spec', title: 'Goals', content: 'New prioritization evidence.', provenance: { source: 'agent_draft' }, actor: 'test' });
    await rt.chat.supervise(); await rt.chat.idle();
    expect(episode(rt, project.id)).toMatchObject({ id: task.id, status: 'awaiting_unblock', question: { workItemId: null, machineReason: { kind: 'planning_unknown' } } });
    for (let i = 0; i < 3; i++) { await rt.chat.supervise(); await rt.chat.idle(); }
    expect(held).toHaveLength(1);
    expect(() => rt.chat.unblock(task.id, 'more_runs', 'person')).toThrow();
  });

  it('funds an explicitly configured initial Cortex owner without inventing a human request', async () => {
    const { rt, held, project, create } = await fixture(0, true, 40, true);
    create('Repair checkout');
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    expect(held[0]!.request.agent.name).toBe('Cortex');
    expect(held[0]!.request.prompt).toContain('Project lead operating mandate v1');
    expect(episode(rt, project.id)).toMatchObject({ originMessageId: null, speakerAgentId: null, settings: { leadBudget: { spent: 1 }, projectLead: { cortexFallback: true } } });
  });

  it('retains spent allowance after pending owner revocation and rebinds the same episode to a new authorized owner', async () => {
    const { rt, held, project, create, choose } = await fixture(0, false);
    const item = create('Repair checkout');
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    const task = episode(rt, project.id)!;
    rt.projectLead.update(project.id, { agentId: null, autonomy: 'autonomous', instructions: '', expectedRevision: 1 }, 'person');
    held[0]!.resolve({ answer: choose(item.id) }); await rt.chat.idle();
    expect(rt.orchestrator.latestRun(item.id)).toBeNull();
    expect(episode(rt, project.id)?.settings.leadBudget?.spent).toBe(1);
    const replacement = rt.agents.create({ name: 'Replacement PO', role: 'Product owner', provider: 'claude-code' }, 'person');
    rt.projectLead.update(project.id, { agentId: replacement.id, autonomy: 'autonomous', instructions: 'Deliver checkout.', expectedRevision: 2 }, 'person');
    await rt.chat.supervise(); await waitFor(() => held.length === 2);
    expect(episode(rt, project.id)).toMatchObject({ id: task.id, speakerAgentId: replacement.id, settings: { leadBudget: { spent: 2 }, projectLead: { revision: 3 } } });
    expect(held[1]!.request.agent.id).toBe(replacement.id);
  });

  it('keeps a person-cancelled pending episode cancelled without starting late results or minting another allowance', async () => {
    const { rt, held, project, create, choose } = await fixture(0, false);
    const item = create('Repair checkout');
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    const task = episode(rt, project.id)!;
    rt.chat.suspendPower();
    held[0]!.resolve({ answer: choose(item.id) }); await rt.chat.idle();
    await rt.chat.supervise(); await rt.chat.idle();
    expect(rt.orchestrator.latestRun(item.id)).toBeNull();
    expect(held).toHaveLength(1);
    expect(episode(rt, project.id)).toMatchObject({ id: task.id, status: 'cancelled', settings: { leadBudget: { spent: 1 } } });
  });

  it('does not charge or dispatch a coordination decision held before provider slot admission', async () => {
    const { rt, held, project, create } = await fixture();
    create('Repair checkout');
    const release = await rt.monitor.acquire('claude-code', new AbortController().signal);
    rt.chat.recover(); await rt.chat.supervise();
    await waitFor(() => rt.monitor.agentSlots().waiting === 1);
    for (const provider of ['claude-code', 'codex', 'antigravity']) rt.monitor.recordOutcome(provider, { ok: false, errorClass: 'quota_exhausted' }, 'test');
    release(); await rt.chat.idle();
    expect(held).toHaveLength(0);
    expect(rt.monitor.agentSlots()).toMatchObject({ waiting: 0, running: 0 });
    expect(episode(rt, project.id)?.settings.leadBudget?.spent).toBe(0);
  });


  it('keeps an authorized planning epic running before its plan has produced leaves', async () => {
    const { rt, held, project, choose } = await fixture();
    const epic = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Checkout delivery', description: 'Plan checkout delivery', acceptance: ['Customers can complete checkout'] }, 'person');
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    held[0]!.resolve({ answer: choose(epic.id) });
    await waitFor(() => held.length >= 2);
    await rt.chat.supervise();
    expect(episode(rt, project.id)).toMatchObject({ status: 'running', question: null, workItemIds: [epic.id], spec: { title: epic.title, acceptance: epic.acceptance } });
  });


  it('carries an actual reviewed epic plan through child execution and evidence-backed task completion on one ledger', async () => {
    const { rt, held, project, owner, choose, backend } = await fixture();
    rt.projects.update(project.id, { settings: { ...project.settings, testCommand: ['node', '-e', "require('node:assert').equal(require('node:fs').readFileSync('saved.txt','utf8'),'durable checkout')"] } }, 'person');
    rt.agents.create({ name: 'Builder', role: 'Developer and code reviewer', provider: 'codex' }, 'person');
    rt.agents.create({ name: 'Verifier', role: 'QA reviewer', provider: 'antigravity' }, 'person');
    const criterion = 'Saved value survives reload';
    const epic = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Checkout delivery', description: 'Save and verify checkout', acceptance: [criterion], preferredLeadAgentId: owner.id }, 'person');
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    const task = episode(rt, project.id)!;
    held[0]!.resolve({ answer: choose(epic.id) });
    let settled = 1;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && rt.chat.tasks.get(task.id).status !== 'done' && held.length < 30) {
      for (const call of held.slice(settled)) {
        settled++;
        const req = call.request;
        if (req.role === 'reviewer') call.resolve({ answer: JSON.stringify({ verdict:'approved',summary:'Verified criterion 1 against the saved artifact.',findings:[],verified:[1] }) });
        else if (req.phase === 'planning') call.resolve({ answer: JSON.stringify({ items:[{ key:'save',title:'Save checkout',type:'subtask',workflow:'small',description:'Save durable checkout in saved.txt',acceptance:[criterion],dependsOn:[] }] }) });
        else if (req.mode === 'workspace_write') { writeFileSync(join(req.cwd,'saved.txt'),'durable checkout'); call.resolve({answer:'Saved checkout with testable persistence.'}); }
        else call.resolve({answer:'Reviewed the existing checkout requirements.'});
      }
      await new Promise(resolve=>setTimeout(resolve,10));
      if (rt.chat.tasks.get(task.id).status === 'awaiting_unblock') break;
    }
    const completed = rt.chat.tasks.get(task.id);
    expect({status:completed.status,question:completed.question}).toEqual({status:'done',question:null});
    const children = rt.workItems.children(epic.id);
    expect(children).toHaveLength(1);
    expect(completed.workItemIds).toEqual([epic.id,children[0]!.id]);
    expect(completed.spec?.subtasks[0]?.acceptance).toEqual([criterion]);
    expect(readFileSync(join(project.repoPath,'saved.txt'),'utf8')).toBe('durable checkout');
    const {leadTaskForWorkItem,taskBudget}=await import('../src/projectLeadResources.ts');
    expect(leadTaskForWorkItem(rt.db,children[0]!.id)).toBe(task.id);
    expect(taskBudget(rt.db,task.id)?.spent).toBe(backend.calls.length);
    expect(rt.db.prepare("SELECT count(*) AS n FROM chat_tasks WHERE project_id=? AND json_extract(settings,'$.backlogCoordination.version')=1").get(project.id)).toEqual({n:1});
    expect(rt.orchestrator.latestRun(children[0]!.id)?.state).toBe('completed');
  });


  it('bounds failed preparation before dispatch without charging or repeating on unchanged heartbeats', async () => {
    const { rt, held, project, create } = await fixture();
    create('Repair checkout');
    vi.spyOn(rt.mcp, 'forDecision').mockRejectedValue(new Error('Synthetic unavailable decision isolation'));
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    rt.chat.recover(); await rt.chat.supervise(); await rt.chat.idle();
    for (let attempt = 0; attempt < 4; attempt++) {
      vi.setSystemTime(start + (attempt + 1) * 6 * 60_000);
      await rt.chat.supervise(); await rt.chat.idle();
    }
    expect(rt.events.readAfter({ projectId:project.id,limit:1000 }).filter(event=>event.type==='backlog.selection_decided' && event.payload.status==='failed')).toHaveLength(3);
    expect(held).toHaveLength(0);
    expect(episode(rt, project.id)?.settings.leadBudget?.spent).toBe(0);
  });


  it('rejects a missing selected Board ledger before later execution, recovery and descendant dispatch', async () => {
    const { rt, held, project, create, choose, backend } = await fixture();
    const item = create('Repair checkout');
    rt.chat.recover(); await rt.chat.supervise(); await waitFor(() => held.length === 1);
    held[0]!.resolve({ answer: choose(item.id) });
    await waitFor(() => held.length === 2);
    const task = episode(rt, project.id)!;
    const before = backend.calls.length;
    const run = rt.orchestrator.latestRun(item.id)!;
    const child = rt.workItems.create({ projectId: project.id, parentId: item.id, type:'subtask', title:'Verify checkout', description:'Verify the selected checkout scope', acceptance:['Checkout is verified'] }, 'person');
    const { leadTaskForWorkItem, reserveLeadExecution, grantLeadExecutions } = await import('../src/projectLeadResources.ts');
    expect(leadTaskForWorkItem(rt.db, child.id)).toBe(task.id);
    // Corruption after selection must not turn this task into an unmetered legacy record.
    rt.db.prepare("UPDATE chat_tasks SET settings=json_remove(settings,'$.leadBudget') WHERE id=?").run(task.id);
    expect(() => rt.orchestrator.reserveRecoveryExecution(item.id,'missing-ledger-recovery')).toThrow(/accounting/i);
    expect(rt.orchestrator.latestRun(item.id)?.executionCount).toBe(run.executionCount);
    expect(() => reserveLeadExecution(rt.db,leadTaskForWorkItem(rt.db,child.id),'missing-ledger-child')).toThrow(/accounting/i);
    expect(() => grantLeadExecutions(rt.db,rt.events,task.id,10,'person')).toThrow(/accounting/i);
    // The running call may finish, but its engine fallback must never enter the backend.
    held[1]!.resolve({ ok:false,errorClass:'quota_exhausted' });
    await rt.orchestrator.waitForIdle(); await rt.chat.idle();
    expect(backend.calls).toHaveLength(before);
    expect(rt.orchestrator.latestRun(item.id)?.state).toBe('blocked');
    expect(episode(rt,project.id)?.settings.leadBudget).toBeUndefined();
  });

});

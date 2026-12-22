import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runtime } from '../src/runtime.ts';
import { TRANSITIONS } from '../src/workItems.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let projectId: string;

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  projectId = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 't')).id;
});

afterEach(() => {
  rt.close();
  cleanup(dir);
});

describe('WorkItemStore', () => {
  it('creates items in backlog with an event', () => {
    const item = rt.workItems.create({ projectId, type: 'task', title: '  Fix login  ' }, 'gabor');
    expect(item).toMatchObject({ title: 'Fix login', state: 'backlog', version: 1, priority: 'medium' });
    expect(rt.events.readAfter({ projectId }).at(-1)).toMatchObject({ type: 'work_item.created', actor: 'gabor' });
  });

  it('walks the happy path and records every transition', () => {
    const item = rt.workItems.create({ projectId, type: 'bug', title: 'Crash' }, 't');
    for (const to of ['ready', 'running', 'validating', 'done'] as const) rt.workItems.transition(item.id, to, { actor: 'orchestrator' });
    const final = rt.workItems.get(item.id);
    expect(final).toMatchObject({ state: 'done', version: 5 });
    const changes = rt.events.readAfter({ projectId }).filter((e) => e.type === 'work_item.state_changed').map((e) => `${e.payload.from}->${e.payload.to}`);
    expect(changes).toEqual(['backlog->ready', 'ready->running', 'running->validating', 'validating->done']);
  });

  it('rejects transitions the state machine does not allow', () => {
    const item = rt.workItems.create({ projectId, type: 'task', title: 'x' }, 't');
    expect(() => rt.workItems.transition(item.id, 'done', { actor: 't' })).toThrowError(expect.objectContaining({ code: 'invalid_transition' }));
    expect(TRANSITIONS.done).toEqual([]);
    expect(TRANSITIONS.cancelled).toEqual([]);
  });

  it('uses optimistic locking', () => {
    const item = rt.workItems.create({ projectId, type: 'task', title: 'x' }, 't');
    rt.workItems.transition(item.id, 'ready', { actor: 't', expectedVersion: 1 });
    expect(() => rt.workItems.transition(item.id, 'running', { actor: 't', expectedVersion: 1 }))
      .toThrowError(expect.objectContaining({ code: 'version_conflict' }));
  });

  it('applies an idempotent transition only once', () => {
    const item = rt.workItems.create({ projectId, type: 'task', title: 'x' }, 't');
    rt.workItems.transition(item.id, 'ready', { actor: 't', idempotencyKey: 'start-1' });
    const again = rt.workItems.transition(item.id, 'ready', { actor: 't', idempotencyKey: 'start-1' });
    expect(again).toMatchObject({ state: 'ready', version: 2 });
    expect(rt.events.readAfter({ projectId }).filter((e) => e.type === 'work_item.state_changed')).toHaveLength(1);
  });

  it('changes the weight through update and says so in the event', () => {
    const item = rt.workItems.create({ projectId, type: 'task', title: 'Charge the card' }, 'person');
    const updated = rt.workItems.update(item.id, { weight: { weight: 'heavy', reason: 'Payments' } }, 'person');
    expect(updated.runPolicy).toMatchObject({ weight: 'heavy', weightReason: 'Payments' });
    expect(updated.runPolicy).not.toHaveProperty('weightRaise');
    expect(rt.workItems.get(item.id).runPolicy).toMatchObject({ weight: 'heavy', weightReason: 'Payments' });
    const event = rt.events.readAfter({ limit: 10_000 }).filter((e) => e.type === 'work_item.updated').at(-1)!;
    expect(event.payload.changes).toEqual(['weight']);
  });

  it('refuses new items in archived projects and parents from other projects', async () => {
    const other = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 't')).id;
    const foreign = rt.workItems.create({ projectId: other, type: 'epic', title: 'e' }, 't');
    expect(() => rt.workItems.create({ projectId, type: 'subtask', title: 's', parentId: foreign.id }, 't'))
      .toThrowError(expect.objectContaining({ code: 'validation_error' }));
    rt.projects.archive(projectId, 't');
    expect(() => rt.workItems.create({ projectId, type: 'task', title: 'x' }, 't')).toThrowError(expect.objectContaining({ code: 'conflict' }));
  });
});

// Orqestria Finance 2026-12-16: an item finished with open points at Autonomous passed completion without its named
// reviewer, then the merge asked for that reviewer and the task ended failed. Both gates follow one rule now.
describe('named final reviews and open points', () => {
  function finished(openPoints: unknown[]) {
    const lead = rt.agents.create({ name: 'Ada', role: 'Lead developer', provider: 'claude-code' } as never, 't');
    const reviewer = rt.agents.create({ name: 'Maya', role: 'Reviewer', provider: 'codex' } as never, 't');
    const item = rt.workItems.create({ projectId, type: 'task', title: 'Tidy the old branches', template: 'dynamic' } as never, 't');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: lead.id, reviewerAgentIds: [reviewer.id] } }, 't');
    const at = new Date().toISOString();
    rt.db.prepare("INSERT INTO runs (id, project_id, work_item_id, template, phases, state, created_at, updated_at, recovery_state) VALUES ('run-1', ?, ?, 'dynamic', '[]', 'completed', ?, ?, ?)")
      .run(projectId, item.id, at, at, JSON.stringify({ schemaVersion: 1, openPoints }));
    return rt.workItems.get(item.id);
  }

  it('lets work that ended with open points merge without the review it never reached, as it let it finish', () => {
    const item = finished([{ phase: 'testing', gate: 'tests', lines: [], at: new Date().toISOString() }]);
    expect(() => rt.workItems.requireNamedReviews(item)).not.toThrow();
  });

  it('still asks the named reviewer of work that ended without open points', () => {
    const item = finished([]);
    expect(() => rt.workItems.requireNamedReviews(item)).toThrow(/Maya/);
  });
});

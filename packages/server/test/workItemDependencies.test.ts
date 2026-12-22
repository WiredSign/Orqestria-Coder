import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { extractSpec } from '../src/chatTasks.ts';
import { parsePlan } from '../src/workflow/planning.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  // Preserve fixture databases, including evidence of failed runs.
});

async function setup(plan?: () => unknown) {
  const dir = scratchDir();
  let dependentSawFoundation = false;
  const backend = new ScriptedBackend({ script: async request => {
    if (request.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) };
    if (request.phase === 'planning') return { answer: JSON.stringify(plan?.() ?? { items: [{ key: 'foundation', title: 'Build foundation', type: 'subtask' }] }) };
    if (request.mode === 'workspace_write') {
      const title = /Work item \([^)]*\): (.+)/.exec(request.prompt)?.[1];
      if (title === 'Use foundation') {
        dependentSawFoundation = existsSync(join(request.cwd, 'foundation.txt'));
        writeFileSync(join(request.cwd, 'product.txt'), 'fixture\n');
      } else writeFileSync(join(request.cwd, 'foundation.txt'), 'fixture\n');
    }
    return { answer: 'done' };
  } });
  const rt = makeRuntime(dir, {}, { backend, maxConcurrency: 4 });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  for (const [name, provider] of [['Leo', 'claude-code'], ['Maya', 'codex'], ['Nova', 'antigravity']] as const) {
    rt.agents.create({ name, role: name === 'Leo' ? 'Lead developer' : 'Reviewer', provider }, 'test');
  }
  return { rt, project, dir, dependentSawFoundation: () => dependentSawFoundation };
}

describe('Work item dependencies across task hierarchies', () => {
  it('rejects a child waiting for its own parent without persisting the edge', async () => {
    const { rt, project } = await setup();
    const parent = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Parent' }, 'test');
    const child = rt.workItems.create({ projectId: project.id, parentId: parent.id, type: 'subtask', title: 'Child' }, 'test');
    expect(() => rt.workItems.addDependency(child.id, parent.id)).toThrow(/cycle/i);
    expect(rt.workItems.dependencies(child.id)).toEqual([]);
  });

  it('rejects cycles that pass through children of different parents', async () => {
    const { rt, project } = await setup();
    const a = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'A' }, 'test');
    const b = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'B' }, 'test');
    const aChild = rt.workItems.create({ projectId: project.id, parentId: a.id, type: 'subtask', title: 'A child', dependsOn: [b.id] }, 'test');
    const bChild = rt.workItems.create({ projectId: project.id, parentId: b.id, type: 'subtask', title: 'B child' }, 'test');
    expect(() => rt.workItems.addDependency(bChild.id, a.id)).toThrow(/cycle/i);
    expect(rt.workItems.dependencies(aChild.id).map(item => item.id)).toEqual([b.id]);
    expect(rt.workItems.dependencies(bChild.id)).toEqual([]);
  });

  it('reconciles a dependency completion whose wake-up was interrupted', async () => {
    const { rt, project } = await setup();
    const prerequisite = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Prerequisite' }, 'test');
    const parent = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Dependent parent' }, 'test');
    const child = rt.workItems.create({ projectId: project.id, parentId: parent.id, source: 'agent', type: 'subtask', title: 'Dependent child', dependsOn: [prerequisite.id] }, 'test');
    rt.roadmapClassification.classifyWorkItem(parent.id, { kind: 'not_product', reason: 'Synthetic dependency fixture.' }, 'test');
    for (const state of ['ready', 'running', 'validating', 'done'] as const) rt.workItems.transition(prerequisite.id, state, { actor: 'test' });
    rt.orchestrator.reconcile(project.id);
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(child.id).state).toBe('done');
  });

  it('preserves existing work-item references in both agent planning formats', () => {
    const existingId = 'f821c155-e16a-49f5-923b-0e794660c806';
    const parsed = parsePlan(JSON.stringify({ items: [{ key: 'new', title: 'Use existing API', dependsOnWorkItemIds: [existingId] }] }));
    expect(parsed).toMatchObject({ plan: { items: [{ dependsOnWorkItemIds: [existingId] }] } });
    const { spec } = extractSpec('```orqestria-task-spec\n' + JSON.stringify({ title: 'Use existing API', dependsOnWorkItemIds: [existingId] }) + '\n```');
    expect(spec).toMatchObject({ dependsOnWorkItemIds: [existingId] });
  });

  it.each(['inline', 'shared'] as const)('preserves %s contract dependencies in the plan consumed by scheduling', contractLocation => {
    const contract = { contractId: 'client', subsystem: 'client', inputs: [
      { name: 'schema', type: 'Schema', sourceTaskKey: 'schema' },
      { name: 'examples', type: 'Examples', sourceTaskKey: 'schema' },
    ] };
    const parsed = parsePlan(JSON.stringify({ items: [
      { key: 'client', title: 'Use the schema', dependsOn: ['reference'], ...(contractLocation === 'inline' ? { contract } : {}) },
      { key: 'schema', title: 'Publish the schema' },
      { key: 'reference', title: 'Document existing conventions' },
    ], ...(contractLocation === 'shared' ? { contracts: [contract] } : {}) }));
    if ('error' in parsed) throw new Error(parsed.error);
    expect(parsed.plan.items.find(item => item.key === 'client')?.dependsOn).toEqual(['reference', 'schema']);
    expect(parsed.order).toEqual(['schema', 'reference', 'client']);
  });

  it.each(['inline', 'shared'] as const)('keeps the %s-contract report waiting for its data producer, then starts it after completion', async contractLocation => {
    let sourceId: string;
    const contract = { contractId: 'report', subsystem: 'reporting', inputs: [
      { name: 'observations', type: 'Observation[]', sourceTaskKey: 'data' },
    ] };
    const { rt, project } = await setup(() => ({ items: [
      { key: 'report', title: 'Publish survey report', type: 'subtask', ...(contractLocation === 'inline' ? { contract } : {}) },
      { key: 'data', title: 'Prepare survey observations', type: 'subtask', dependsOnWorkItemIds: [sourceId] },
      { key: 'independent', title: 'Document survey methodology', type: 'subtask' },
    ], ...(contractLocation === 'shared' ? { contracts: [contract] } : {}) }));
    sourceId = rt.workItems.create({ projectId: project.id, title: 'Collect source observations', type: 'task' }, 'test').id;
    const epic = rt.workItems.create({ projectId: project.id, title: 'Survey analysis', description: 'Prepare the observations before publishing the report.', type: 'epic' }, 'test');
    await rt.orchestrator.start(epic.id, 'test');
    await rt.orchestrator.waitForIdle();
    const children = rt.workItems.children(epic.id);
    const producer = children.find(item => item.title === 'Prepare survey observations')!;
    const consumer = children.find(item => item.title === 'Publish survey report')!;
    expect(children.find(item => item.title === 'Document survey methodology')?.state).toBe('done');
    expect(producer.state).toBe('backlog');
    expect(consumer.state).toBe('backlog');
    expect(rt.workItems.dependencies(consumer.id).map(item => item.id)).toEqual([producer.id]);
    expect(rt.orchestrator.latestRun(consumer.id)).toBeNull();

    for (const state of ['ready', 'running', 'validating', 'done'] as const) rt.workItems.transition(sourceId, state, { actor: 'test' });
    rt.orchestrator.itemFinished(sourceId);
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(producer.id).state).toBe('done');
    expect(rt.workItems.get(consumer.id).state).toBe('done');
    expect(rt.workItems.get(epic.id).state).toBe('done');
    const events = rt.events.readAfter({ projectId: project.id, limit: 10_000 });
    const producerDone = events.find(event => event.type === 'work_item.state_changed' && event.payload.workItemId === producer.id && event.payload.to === 'done')!;
    const consumerStarts = events.filter(event => event.type === 'run.started' && event.payload.workItemId === consumer.id);
    expect(consumerStarts).toHaveLength(1);
    expect(consumerStarts[0]!.id).toBeGreaterThan(producerDone.id);
  });

  it('rejects invalid sibling references instead of silently starting dependent work', () => {
    for (const dependsOn of [[0], [1], [7], [-1], ['0']]) {
      const parsed = extractSpec('```orqestria-task-spec\n' + JSON.stringify({ title: 'Root', subtasks: [{ title: 'Child', dependsOn }] }) + '\n```');
      expect(parsed.spec).toBeNull();
      expect(parsed.problem).toContain('dependsOn');
    }
    expect(extractSpec('```orqestria-task-spec\n' + JSON.stringify({ title: 'Root', subtasks: [{}, { title: 'Second', dependsOn: [0] }] }) + '\n```').spec).toBeNull();
  });

  it('plans a fan-in across parents while an independent sibling can finish', async () => {
    let dependencyIds: string[] = [];
    const { rt, project } = await setup(() => ({ items: [
      { key: 'dependent', title: 'Dependent work', type: 'subtask', dependsOnWorkItemIds: dependencyIds },
      { key: 'independent', title: 'Independent work', type: 'subtask' },
    ] }));
    const first = rt.workItems.create({ projectId: project.id, title: 'First prerequisite', type: 'task' }, 'test');
    const second = rt.workItems.create({ projectId: project.id, title: 'Second prerequisite', type: 'task' }, 'test');
    dependencyIds = [first.id, second.id];
    const epic = rt.workItems.create({ projectId: project.id, title: 'Fan-in', type: 'epic', description: 'Plan dependent and independent work.' }, 'test');
    await rt.orchestrator.start(epic.id, 'test'); await rt.orchestrator.waitForIdle();
    const children = rt.workItems.children(epic.id);
    const dependent = children.find(child => child.title === 'Dependent work')!;
    expect(children.find(child => child.title === 'Independent work')?.state).toBe('done');
    expect(dependent.state).toBe('backlog');
    expect(rt.workItems.dependencies(dependent.id).map(dep => dep.id).sort()).toEqual([...dependencyIds].sort());
    for (const state of ['ready', 'running', 'validating', 'done'] as const) rt.workItems.transition(first.id, state, { actor: 'test' });
    rt.orchestrator.itemFinished(first.id); await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(dependent.id).state).toBe('backlog');
    for (const state of ['ready', 'running', 'validating', 'done'] as const) rt.workItems.transition(second.id, state, { actor: 'test' });
    rt.orchestrator.itemFinished(second.id); await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(dependent.id).state).toBe('done');
    expect(rt.workItems.get(epic.id).state).toBe('done');
  });

  it('carries explicit skill IDs from the planner to the persisted child', async () => {
    let skillIds: string[] = [];
    const { rt, project } = await setup(() => ({ items: [
      { key: 'migration', title: 'Migrate safely', type: 'subtask', skillIds },
    ] }));
    const skill = rt.skills.create({ name: 'Schema migration', description: '', body: 'Back up affected data.', projectId: project.id }, 'test');
    skillIds = [skill.id];
    const epic = rt.workItems.create({ projectId: project.id, title: 'Data change', description: 'Plan and deliver a safe migration.', type: 'epic' }, 'test');
    await rt.orchestrator.start(epic.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.children(epic.id)).toMatchObject([{ runPolicy: { skillIds }, pinnedSkillIds: [] }]);
    expect(() => rt.workItems.create({ projectId: project.id, title: 'Duplicate IDs', type: 'task', runPolicy: { skillIds: [skill.id, skill.id] } }, 'test')).toThrow();
  });

  it('rolls back the whole plan when an existing prerequisite belongs to another project', async () => {
    let foreignId: string;
    const { rt, project, dir } = await setup(() => ({ items: [
      { key: 'first', title: 'First child', type: 'subtask' },
      { key: 'second', title: 'Second child', type: 'subtask', dependsOnWorkItemIds: [foreignId] },
    ] }));
    const other = await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 'test');
    foreignId = rt.workItems.create({ projectId: other.id, title: 'Private prerequisite', type: 'task' }, 'test').id;
    const epic = rt.workItems.create({ projectId: project.id, title: 'Invalid external reference', type: 'epic', description: 'Create a plan with an invalid cross-project reference.' }, 'test');
    await rt.orchestrator.start(epic.id, 'test'); await rt.orchestrator.waitForIdle();
    expect(rt.workItems.children(epic.id)).toEqual([]);
    expect(rt.orchestrator.latestRun(epic.id)?.state).toBe('blocked');
    expect(rt.events.readAfter({ projectId: project.id, limit: 1000 }).filter(event => event.type === 'run.started')).toHaveLength(1);
  });

  it('starts a different epic child when its prerequisite epic closes automatically', async () => {
    const { rt, project, dependentSawFoundation } = await setup();
    const prerequisite = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Foundation', description: 'Build the foundation before the downstream product.' }, 'test');
    const downstream = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Product' }, 'test');
    const dependent = rt.workItems.create({ projectId: project.id, parentId: downstream.id, type: 'subtask', title: 'Use foundation', source: 'agent', dependsOn: [prerequisite.id] }, 'test');
    rt.roadmapClassification.classifyWorkItem(downstream.id, { kind: 'not_product', reason: 'Synthetic dependency fixture.' }, 'test');

    await rt.orchestrator.start(prerequisite.id, 'test');
    await rt.orchestrator.waitForIdle();

    expect(rt.workItems.get(prerequisite.id).state, rt.orchestrator.latestRun(prerequisite.id)?.blockedReason ?? '').toBe('done');
    expect(rt.workItems.get(dependent.id).state).toBe('done');
    expect(rt.workItems.get(downstream.id).state).toBe('done');
    expect(dependentSawFoundation()).toBe(true);
    const events = rt.events.readAfter({ projectId: project.id, limit: 10_000 });
    const prerequisiteDone = events.find(e => e.type === 'work_item.state_changed' && e.payload.workItemId === prerequisite.id && e.payload.to === 'done')!;
    const starts = events.filter(e => e.type === 'run.started' && e.payload.workItemId === dependent.id);
    expect(starts).toHaveLength(1);
    expect(starts[0]!.id).toBeGreaterThan(prerequisiteDone.id);
  });
});

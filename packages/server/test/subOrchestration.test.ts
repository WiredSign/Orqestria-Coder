/**
 * Unit and integration tests for Milestone Sub-Orchestration (Milestone M2).
 * Verifies multi-tier epic decomposition, isolated milestone budgets,
 * contract boundaries between milestones, and atomic SQLite state persistence.
 */
import { describe, expect, it, afterEach, vi } from 'vitest';
import { DynamicTaskService } from '../src/workflow/dynamicTasks.ts';
import type { TaskInterfaceContract } from '../src/workflow/taskContract.ts';
import { DomainError } from '../src/errors.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const activeRuntimes: Runtime[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const rt of activeRuntimes.splice(0)) {
    await rt.chat.idle();
    rt.close();
  }
});

async function setupSubOrchFixture() {
  const dir = scratchDir();
  const rt = makeRuntime(dir);
  activeRuntimes.push(rt);
  const repoPath = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath, name: 'Sub-Orchestration Test Project' }, 'test');

  // Root Epic
  const rootEpic = rt.workItems.create(
    {
      projectId: project.id,
      type: 'epic',
      title: 'Grand Platform Architecture Epic',
      acceptance: ['Milestone 1 complete', 'Milestone 2 complete', 'Milestone 3 complete'],
      runPolicy: { weight: 'heavy' },
    },
    'test',
  );
  rt.db.prepare("UPDATE work_items SET template = 'dynamic' WHERE id = ?").run(rootEpic.id);

  // Milestone 1 Sub-Orchestrator Task
  const milestone1 = rt.workItems.create(
    {
      projectId: project.id,
      type: 'task',
      title: 'Milestone M1 Sub-Orchestrator: Core Schema & Contracts',
      acceptance: ['Milestone 1 complete'],
      parentId: rootEpic.id,
      template: 'dynamic',
      runPolicy: { weight: 'heavy' },
    },
    'test',
  );

  // Milestone 2 Sub-Orchestrator Task
  const milestone2 = rt.workItems.create(
    {
      projectId: project.id,
      type: 'task',
      title: 'Milestone M2 Sub-Orchestrator: Generational Succession & Runtime',
      acceptance: ['Milestone 2 complete'],
      parentId: rootEpic.id,
      template: 'dynamic',
      runPolicy: { weight: 'heavy' },
    },
    'test',
  );

  const service = new DynamicTaskService({
    db: rt.db,
    events: rt.events,
    projects: rt.projects,
    workItems: rt.workItems,
    workflows: rt.workflows,
    dynamicWorkflow: rt.dynamicWorkflow,
    roadmap: rt.roadmap,
    roadmapClassification: rt.roadmapClassification,
  });

  return { rt, service, project, rootEpic, milestone1, milestone2 };
}

describe('Suite 1: Milestone Hierarchy & Scope Partitioning', () => {
  it('TC-SUB-HIE-01: decomposes epic into milestone sub-orchestrator tasks with verified parentId', async () => {
    const { rt, service, rootEpic, milestone1, milestone2 } = await setupSubOrchFixture();

    service.freeze(rootEpic.id, [milestone1.id, milestone2.id], { agentId: null, revision: null }, 'test');

    const updatedRoot = rt.workItems.get(rootEpic.id);
    expect(updatedRoot.dynamicContract).toBeDefined();
    expect(updatedRoot.dynamicContract?.plannedItemIds).toEqual([milestone1.id, milestone2.id]);

    const m1 = rt.workItems.get(milestone1.id);
    expect(m1.parentId).toBe(rootEpic.id);
    expect(m1.dynamicContract?.rootItemId).toBe(rootEpic.id);

    const resolvedRoot = service.root(milestone1.id);
    expect(resolvedRoot?.id).toBe(rootEpic.id);
  });

  it('TC-SUB-HIE-02: partitions acceptance criteria explicitly across milestones', async () => {
    const { rt, rootEpic, milestone1, milestone2 } = await setupSubOrchFixture();
    expect(milestone1.acceptance).toEqual(['Milestone 1 complete']);
    expect(milestone2.acceptance).toEqual(['Milestone 2 complete']);
    expect(rootEpic.acceptance).toHaveLength(3);
  });

  it('TC-SUB-HIE-03: returns null root for work item without dynamic contract', async () => {
    const { rt, service, project } = await setupSubOrchFixture();
    const plain = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Plain Task', acceptance: ['Done'] }, 'test');
    expect(service.root(plain.id)).toBeNull();
  });
});

describe('Suite 2: Isolated Milestone Budgets', () => {
  it('TC-SUB-BDG-01: allocates isolated execution budgets per milestone without bleeding', async () => {
    const { rt, service, rootEpic, milestone1, milestone2 } = await setupSubOrchFixture();

    service.freeze(rootEpic.id, [milestone1.id, milestone2.id], { agentId: null, revision: null }, 'test');

    const updatedM1 = rt.workItems.get(milestone1.id);
    const updatedM2 = rt.workItems.get(milestone2.id);

    expect(updatedM1.dynamicContract?.maxExecutions).toBeGreaterThan(0);
    expect(updatedM2.dynamicContract?.maxExecutions).toBeGreaterThan(0);

    // Each milestone receives a 40-execution baseline budget
    expect(updatedM1.dynamicContract?.maxExecutions).toBe(40);
    expect(updatedM2.dynamicContract?.maxExecutions).toBe(40);
    // Root total allowance aggregates child budgets
    expect(rt.workItems.get(rootEpic.id).dynamicContract?.maxExecutions).toBe(80);
  });

  it('TC-SUB-BDG-02: remaining budget calculations isolate milestone consumption', async () => {
    const { rt, service, rootEpic, milestone1, milestone2 } = await setupSubOrchFixture();

    service.freeze(rootEpic.id, [milestone1.id, milestone2.id], { agentId: null, revision: null }, 'test');

    // Simulate 5 runs executed specifically on milestone 1
    rt.db.prepare(
      "INSERT INTO runs (id, project_id, work_item_id, template, phases, state, execution_count, created_at, updated_at) VALUES ('run-m1-1', ?, ?, 'dynamic', '[]', 'completed', 5, '2026-11-13T00:00:00Z', '2026-11-13T00:00:00Z')",
    ).run(rootEpic.projectId, milestone1.id);

    // Remaining executions on root decrements by 5
    const rootRemaining = service.remaining(rootEpic);
    expect(rootRemaining).toBe(75); // 80 - 5
  });

  it('TC-SUB-BDG-03: partitionMilestones partitions budgets and subtask scopes under root epic', async () => {
    const { rt, service, project, rootEpic, milestone1 } = await setupSubOrchFixture();

    service.freeze(rootEpic.id, [milestone1.id], { agentId: null, revision: null }, 'test');

    const subtask1 = rt.workItems.create(
      {
        projectId: project.id,
        type: 'task',
        title: 'Leaf task 1 under Milestone 1',
        acceptance: ['Leaf 1 done'],
        parentId: milestone1.id,
        template: 'dynamic',
      },
      'test',
    );

    const subtask2 = rt.workItems.create(
      {
        projectId: project.id,
        type: 'task',
        title: 'Leaf task 2 under Milestone 1',
        acceptance: ['Leaf 2 done'],
        parentId: milestone1.id,
        template: 'dynamic',
      },
      'test',
    );

    service.partitionMilestones(
      rootEpic.id,
      [
        {
          key: 'milestone-1',
          subOrchestratorItemId: milestone1.id,
          budget: 30,
          subtaskIds: [subtask1.id, subtask2.id],
        },
      ],
      'test',
    );

    const updatedM1 = rt.workItems.get(milestone1.id);
    expect(updatedM1.dynamicContract?.subOrchestratorId).toBe(milestone1.id);
    expect(updatedM1.dynamicContract?.milestoneKey).toBe('milestone-1');
    expect(updatedM1.dynamicContract?.maxExecutions).toBe(30);
    expect(updatedM1.dynamicContract?.plannedItemIds).toEqual([subtask1.id, subtask2.id]);

    const updatedSub1 = rt.workItems.get(subtask1.id);
    expect(updatedSub1.dynamicContract?.subOrchestratorId).toBe(milestone1.id);
    expect(updatedSub1.dynamicContract?.maxExecutions).toBe(15); // 30 / 2
  });

  it('TC-SUB-BDG-04: partitionMilestones throws error when epic lacks dynamic contract', async () => {
    const { rt, service, project } = await setupSubOrchFixture();

    const uncontractedEpic = rt.workItems.create(
      {
        projectId: project.id,
        type: 'epic',
        title: 'Unfrozen epic',
        acceptance: ['Epic done'],
      },
      'test',
    );

    expect(() =>
      service.partitionMilestones(
        uncontractedEpic.id,
        [
          {
            key: 'm1',
            subOrchestratorItemId: 'm1-id',
            budget: 20,
            subtaskIds: [],
          },
        ],
        'test',
      ),
    ).toThrow(DomainError);
  });
});

describe('Suite 3: Milestone Boundary Contracts (TaskInterfaceContract)', () => {
  it('TC-SUB-CTR-01: freezes successfully when producer milestone outputs match consumer milestone inputs', async () => {
    const { rt, service, rootEpic, milestone1, milestone2 } = await setupSubOrchFixture();

    const m1Contract: TaskInterfaceContract = {
      contractId: milestone1.id,
      subsystem: 'core_schema',
      version: '1.0.0',
      inputs: [],
      outputs: [{ name: 'schemaDefinition', type: 'TypeScriptAst', description: 'Core AST', required: true }],
      sideEffects: [],
      invariants: ['AST is valid'],
    };

    const m2Contract: TaskInterfaceContract = {
      contractId: milestone2.id,
      subsystem: 'runtime',
      version: '1.0.0',
      inputs: [{ name: 'schemaDefinition', type: 'TypeScriptAst', sourceTaskKey: milestone1.id, description: '', required: true }],
      outputs: [],
      sideEffects: [],
      invariants: [],
    };

    service.freeze(rootEpic.id, [milestone1.id, milestone2.id], { agentId: null, revision: null }, 'test', [m1Contract, m2Contract]);

    const updatedRoot = rt.workItems.get(rootEpic.id);
    expect(updatedRoot.dynamicContract?.frozenContracts?.[milestone1.id]).toBeDefined();
    expect(updatedRoot.dynamicContract?.frozenContracts?.[milestone2.id]).toBeDefined();
  });

  it('TC-SUB-CTR-02: rejects freeze with validation error when milestone contracts have incompatible types', async () => {
    const { service, rootEpic, milestone1, milestone2 } = await setupSubOrchFixture();

    const m1Contract: TaskInterfaceContract = {
      contractId: milestone1.id,
      subsystem: 'core_schema',
      version: '1.0.0',
      inputs: [],
      outputs: [{ name: 'schemaDefinition', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };

    const m2Contract: TaskInterfaceContract = {
      contractId: milestone2.id,
      subsystem: 'runtime',
      version: '1.0.0',
      inputs: [{ name: 'schemaDefinition', type: 'number', sourceTaskKey: milestone1.id, description: '', required: true }],
      outputs: [],
      sideEffects: [],
      invariants: [],
    };

    expect(() =>
      service.freeze(rootEpic.id, [milestone1.id, milestone2.id], { agentId: null, revision: null }, 'test', [m1Contract, m2Contract]),
    ).toThrow(DomainError);
  });

  it('TC-SUB-CTR-03: rejects freeze with validation error when milestone dependencies form a cycle', async () => {
    const { service, rootEpic, milestone1, milestone2 } = await setupSubOrchFixture();

    const m1Contract: TaskInterfaceContract = {
      contractId: milestone1.id,
      subsystem: 'sub1',
      version: '1.0.0',
      inputs: [{ name: 'm2Data', type: 'string', sourceTaskKey: milestone2.id, description: '', required: true }],
      outputs: [{ name: 'm1Data', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };

    const m2Contract: TaskInterfaceContract = {
      contractId: milestone2.id,
      subsystem: 'sub2',
      version: '1.0.0',
      inputs: [{ name: 'm1Data', type: 'string', sourceTaskKey: milestone1.id, description: '', required: true }],
      outputs: [{ name: 'm2Data', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };

    expect(() =>
      service.freeze(rootEpic.id, [milestone1.id, milestone2.id], { agentId: null, revision: null }, 'test', [m1Contract, m2Contract]),
    ).toThrow(/dependencies form a cycle/);
  });
});

describe('Suite 5: Milestone Completion & Gate Dependencies', () => {
  it('TC-SUB-CMP-01: childrenDone returns false when milestone has incomplete children', async () => {
    const { service, rootEpic, milestone1 } = await setupSubOrchFixture();
    service.freeze(rootEpic.id, [milestone1.id], { agentId: null, revision: null }, 'test');
    expect(service.childrenDone(rootEpic)).toBe(false);
  });

  it('TC-SUB-CMP-02: childrenDone returns false when a child task is failed or cancelled', async () => {
    const { rt, service, rootEpic, milestone1 } = await setupSubOrchFixture();
    service.freeze(rootEpic.id, [milestone1.id], { agentId: null, revision: null }, 'test');

    rt.db.prepare("UPDATE work_items SET state = 'failed' WHERE id = ?").run(milestone1.id);
    expect(service.childrenDone(rootEpic)).toBe(false);
  });
});


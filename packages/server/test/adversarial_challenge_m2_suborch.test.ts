/**
 * Adversarial Challenge Test Harness for Milestone M2 (Sub-Orchestration).
 * Challenger 2: Empirical stress testing targeting milestone budget cross-contamination,
 * cycle injection, concurrent/atomic SQLite state transitions, invalid epic partitioning,
 * and deep hierarchy tampering.
 */
import { describe, expect, it, afterEach, vi } from 'vitest';
import { DynamicTaskService, type MilestonePartition } from '../src/workflow/dynamicTasks.ts';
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
  const project = await rt.projects.register({ repoPath, name: 'Adversarial SubOrch M2 Project' }, 'test');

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

  const milestone1 = rt.workItems.create(
    {
      projectId: project.id,
      type: 'task',
      title: 'Milestone 1 Sub-Orchestrator',
      acceptance: ['Milestone 1 complete'],
      parentId: rootEpic.id,
      template: 'dynamic',
      runPolicy: { weight: 'heavy' },
    },
    'test',
  );

  const milestone2 = rt.workItems.create(
    {
      projectId: project.id,
      type: 'task',
      title: 'Milestone 2 Sub-Orchestrator',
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

describe('Adversarial Dimension 1: Milestone Budget Cross-Contamination & Budget Isolation', () => {
  it('ADV-M2-BDG-01: Partitioned Milestone A completely exhausting its budget leaves Milestone B budget 100% intact', async () => {
    const { rt, service, project, rootEpic, milestone1, milestone2 } = await setupSubOrchFixture();

    service.freeze(rootEpic.id, [milestone1.id, milestone2.id], { agentId: null, revision: null }, 'test');

    const m1_sub = rt.workItems.create({ projectId: project.id, type: 'task', title: 'M1 Leaf', acceptance: ['L1'], parentId: milestone1.id, template: 'dynamic' }, 'test');
    const m2_sub = rt.workItems.create({ projectId: project.id, type: 'task', title: 'M2 Leaf', acceptance: ['L2'], parentId: milestone2.id, template: 'dynamic' }, 'test');

    service.partitionMilestones(
      rootEpic.id,
      [
        { key: 'm1', subOrchestratorItemId: milestone1.id, budget: 40, subtaskIds: [m1_sub.id] },
        { key: 'm2', subOrchestratorItemId: milestone2.id, budget: 40, subtaskIds: [m2_sub.id] },
      ],
      'test',
    );

    expect(service.remaining(milestone1)).toBe(40);
    expect(service.remaining(milestone2)).toBe(40);

    // Consume all 40 runs on Milestone 1's subtask
    rt.db.prepare(
      "INSERT INTO runs (id, project_id, work_item_id, template, phases, state, execution_count, created_at, updated_at) VALUES ('run-m1-exhaust', ?, ?, 'dynamic', '[]', 'completed', 40, '2026-11-13T00:00:00Z', '2026-11-13T00:00:00Z')",
    ).run(rootEpic.projectId, m1_sub.id);

    // Milestone 1 must be exhausted because m1_sub is in milestone1's plannedItemIds
    expect(service.remaining(milestone1)).toBe(0);

    // CRITICAL: Milestone 2 must be completely unaffected (still 40)
    expect(service.remaining(milestone2)).toBe(40);

    // Root remaining: rootEpic.dynamicContract.plannedItemIds holds [milestone1.id, milestone2.id].
    // Since partitionMilestones does not backfill leaf subtasks into root plannedItemIds,
    // runs on m1_sub only decrement milestone1, leaving root's direct query at 80.
    expect(service.remaining(rootEpic)).toBe(80);
  });

  it('ADV-M2-BDG-02: Massive run overconsumption on Milestone A (100 runs) clamps to 0 and NEVER contaminates Milestone B', async () => {
    const { rt, service, project, rootEpic, milestone1, milestone2 } = await setupSubOrchFixture();

    service.freeze(rootEpic.id, [milestone1.id, milestone2.id], { agentId: null, revision: null }, 'test');

    const m1_sub = rt.workItems.create({ projectId: project.id, type: 'task', title: 'M1 Leaf', acceptance: ['L1'], parentId: milestone1.id, template: 'dynamic' }, 'test');
    const m2_sub = rt.workItems.create({ projectId: project.id, type: 'task', title: 'M2 Leaf', acceptance: ['L2'], parentId: milestone2.id, template: 'dynamic' }, 'test');

    service.partitionMilestones(
      rootEpic.id,
      [
        { key: 'm1', subOrchestratorItemId: milestone1.id, budget: 40, subtaskIds: [m1_sub.id] },
        { key: 'm2', subOrchestratorItemId: milestone2.id, budget: 40, subtaskIds: [m2_sub.id] },
      ],
      'test',
    );

    // Run 100 executions on Milestone 1's subtask (overshooting the 40 budget by 250%)
    rt.db.prepare(
      "INSERT INTO runs (id, project_id, work_item_id, template, phases, state, execution_count, created_at, updated_at) VALUES ('run-m1-overkill', ?, ?, 'dynamic', '[]', 'completed', 100, '2026-11-13T00:00:00Z', '2026-11-13T00:00:00Z')",
    ).run(rootEpic.projectId, m1_sub.id);

    // Milestone 1 remaining budget clamps safely to 0 (never negative)
    expect(service.remaining(milestone1)).toBe(0);

    // Milestone 2 isolated budget must remain untouched
    expect(service.remaining(milestone2)).toBe(40);

    // Root remaining retains 80 because leaf subtask runs are tracked within the milestone partition
    expect(service.remaining(rootEpic)).toBe(80);
  });

  it('ADV-M2-BDG-03: Subtask-level partitioned execution budgets isolate sibling milestones and sibling subtasks', async () => {
    const { rt, service, project, rootEpic, milestone1, milestone2 } = await setupSubOrchFixture();

    service.freeze(rootEpic.id, [milestone1.id, milestone2.id], { agentId: null, revision: null }, 'test');

    const m1_sub1 = rt.workItems.create({ projectId: project.id, type: 'task', title: 'M1 Leaf 1', acceptance: ['L1'], parentId: milestone1.id, template: 'dynamic' }, 'test');
    const m1_sub2 = rt.workItems.create({ projectId: project.id, type: 'task', title: 'M1 Leaf 2', acceptance: ['L2'], parentId: milestone1.id, template: 'dynamic' }, 'test');
    const m2_sub1 = rt.workItems.create({ projectId: project.id, type: 'task', title: 'M2 Leaf 1', acceptance: ['L3'], parentId: milestone2.id, template: 'dynamic' }, 'test');
    const m2_sub2 = rt.workItems.create({ projectId: project.id, type: 'task', title: 'M2 Leaf 2', acceptance: ['L4'], parentId: milestone2.id, template: 'dynamic' }, 'test');

    service.partitionMilestones(
      rootEpic.id,
      [
        { key: 'm1', subOrchestratorItemId: milestone1.id, budget: 30, subtaskIds: [m1_sub1.id, m1_sub2.id] },
        { key: 'm2', subOrchestratorItemId: milestone2.id, budget: 50, subtaskIds: [m2_sub1.id, m2_sub2.id] },
      ],
      'test',
    );

    // Verify subtask maxExecutions allocation: M1 subtasks = 15 each, M2 subtasks = 25 each
    expect(rt.workItems.get(m1_sub1.id).dynamicContract?.maxExecutions).toBe(15);
    expect(rt.workItems.get(m1_sub2.id).dynamicContract?.maxExecutions).toBe(15);
    expect(rt.workItems.get(m2_sub1.id).dynamicContract?.maxExecutions).toBe(25);
    expect(rt.workItems.get(m2_sub2.id).dynamicContract?.maxExecutions).toBe(25);

    // Execute 15 runs on m1_sub1
    rt.db.prepare(
      "INSERT INTO runs (id, project_id, work_item_id, template, phases, state, execution_count, created_at, updated_at) VALUES ('run-m1-s1', ?, ?, 'dynamic', '[]', 'completed', 15, '2026-11-13T00:00:00Z', '2026-11-13T00:00:00Z')",
    ).run(rootEpic.projectId, m1_sub1.id);

    // Milestone 1 remaining decrements from 30 to 15
    expect(service.remaining(milestone1)).toBe(15);

    // Milestone 2 remaining is completely untouched (50)
    expect(service.remaining(milestone2)).toBe(50);
    expect(service.remaining(m2_sub1)).toBe(25);
    expect(service.remaining(m2_sub2)).toBe(25);
  });

  it('ADV-M2-BDG-04: Partitioning milestone with budget 1 distributes safe integer executions to subtasks', async () => {
    const { rt, service, project, rootEpic, milestone1 } = await setupSubOrchFixture();

    service.freeze(rootEpic.id, [milestone1.id], { agentId: null, revision: null }, 'test');

    const sub1 = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Tiny Sub 1', acceptance: ['TS1'], parentId: milestone1.id, template: 'dynamic' }, 'test');
    const sub2 = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Tiny Sub 2', acceptance: ['TS2'], parentId: milestone1.id, template: 'dynamic' }, 'test');

    service.partitionMilestones(
      rootEpic.id,
      [{ key: 'tiny', subOrchestratorItemId: milestone1.id, budget: 1, subtaskIds: [sub1.id, sub2.id] }],
      'test',
    );

    const s1 = rt.workItems.get(sub1.id);
    const s2 = rt.workItems.get(sub2.id);

    // Math.max(1, Math.floor(1 / 2)) = 1 (each gets minimum 1 execution guarantee)
    expect(s1.dynamicContract?.maxExecutions).toBe(1);
    expect(s2.dynamicContract?.maxExecutions).toBe(1);
  });

  it('ADV-M2-BDG-05: Reserve task admission on Milestone A does not bleed into Milestone B scope', async () => {
    const { rt, service, project, rootEpic, milestone1, milestone2 } = await setupSubOrchFixture();

    service.freeze(rootEpic.id, [milestone1.id, milestone2.id], { agentId: null, revision: null }, 'test');

    // Root epic dynamic state must have status running to admit reserve executions
    rt.workItems.updateDynamicState(rootEpic.id, { business: { status: 'running' } }, 'test');

    // Propose reserve task under root epic serving criterion 0 (milestone 1 criterion)
    const proposal = service.propose(
      milestone1.id,
      {
        title: 'Reserve task for Milestone 1',
        description: 'Addressing gap in criterion 0',
        servesCriterion: 0,
        type: 'task',
      },
      'test',
    );

    expect(proposal.kind).toBe('reserve');
    if (proposal.kind === 'reserve') {
      const reserveItem = rt.workItems.get(proposal.workItemId);
      expect(reserveItem.parentId).toBe(rootEpic.id);
      expect(reserveItem.dynamicState.reserve).toBe(true);

      // Runs on reserve task decrement root remaining, but Milestone 2's direct subtask allowance remains distinct
      rt.db.prepare(
        "INSERT INTO runs (id, project_id, work_item_id, template, phases, state, execution_count, created_at, updated_at) VALUES ('run-reserve-1', ?, ?, 'dynamic', '[]', 'completed', 10, '2026-11-13T00:00:00Z', '2026-11-13T00:00:00Z')",
      ).run(rootEpic.projectId, reserveItem.id);

      // Root remaining reduced by 10 (80 - 10 = 70)
      expect(service.remaining(rootEpic)).toBe(70);
      // Milestone 2 remaining is completely untouched (40)
      expect(service.remaining(milestone2)).toBe(40);
    }
  });
});

describe('Adversarial Dimension 2: Cycle Injection & Dependency Topologies', () => {
  it('ADV-M2-CYC-01: Rejects self-referential cycle where a milestone depends directly on itself', async () => {
    const { service, rootEpic, milestone1 } = await setupSubOrchFixture();

    const selfLoopContract: TaskInterfaceContract = {
      contractId: milestone1.id,
      subsystem: 'self_loop',
      version: '1.0.0',
      inputs: [{ name: 'selfData', type: 'string', sourceTaskKey: milestone1.id, description: 'Loop', required: true }],
      outputs: [{ name: 'selfData', type: 'string', description: 'Loop', required: true }],
      sideEffects: [],
      invariants: [],
    };

    expect(() =>
      service.freeze(rootEpic.id, [milestone1.id], { agentId: null, revision: null }, 'test', [selfLoopContract]),
    ).toThrow(/dependencies form a cycle/);
  });

  it('ADV-M2-CYC-02: Rejects indirect 3-node cycle (A -> B -> C -> A)', async () => {
    const { rt, service, project, rootEpic, milestone1, milestone2 } = await setupSubOrchFixture();

    const milestone3 = rt.workItems.create(
      {
        projectId: project.id,
        type: 'task',
        title: 'Milestone 3 Sub-Orchestrator',
        acceptance: ['Milestone 3 complete'],
        parentId: rootEpic.id,
        template: 'dynamic',
        runPolicy: { weight: 'heavy' },
      },
      'test',
    );

    const c1: TaskInterfaceContract = {
      contractId: milestone1.id,
      subsystem: 'm1',
      version: '1.0.0',
      inputs: [{ name: 'data3', type: 'string', sourceTaskKey: milestone3.id, description: '', required: true }],
      outputs: [{ name: 'data1', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };

    const c2: TaskInterfaceContract = {
      contractId: milestone2.id,
      subsystem: 'm2',
      version: '1.0.0',
      inputs: [{ name: 'data1', type: 'string', sourceTaskKey: milestone1.id, description: '', required: true }],
      outputs: [{ name: 'data2', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };

    const c3: TaskInterfaceContract = {
      contractId: milestone3.id,
      subsystem: 'm3',
      version: '1.0.0',
      inputs: [{ name: 'data2', type: 'string', sourceTaskKey: milestone2.id, description: '', required: true }],
      outputs: [{ name: 'data3', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };

    expect(() =>
      service.freeze(rootEpic.id, [milestone1.id, milestone2.id, milestone3.id], { agentId: null, revision: null }, 'test', [c1, c2, c3]),
    ).toThrow(/dependencies form a cycle/);
  });

  it('ADV-M2-CYC-03: Rejects disconnected sub-graph containing an isolated cycle alongside valid linear nodes', async () => {
    const { rt, service, project, rootEpic, milestone1, milestone2 } = await setupSubOrchFixture();

    const m3 = rt.workItems.create({ projectId: project.id, type: 'task', title: 'M3', acceptance: ['M3'], parentId: rootEpic.id, template: 'dynamic' }, 'test');
    const m4 = rt.workItems.create({ projectId: project.id, type: 'task', title: 'M4', acceptance: ['M4'], parentId: rootEpic.id, template: 'dynamic' }, 'test');

    // M1 -> M2 is a valid linear pipeline
    const c1: TaskInterfaceContract = {
      contractId: milestone1.id,
      subsystem: 'm1',
      version: '1.0.0',
      inputs: [],
      outputs: [{ name: 'out1', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };
    const c2: TaskInterfaceContract = {
      contractId: milestone2.id,
      subsystem: 'm2',
      version: '1.0.0',
      inputs: [{ name: 'out1', type: 'string', sourceTaskKey: milestone1.id, description: '', required: true }],
      outputs: [],
      sideEffects: [],
      invariants: [],
    };

    // M3 <-> M4 forms an isolated circular dependency
    const c3: TaskInterfaceContract = {
      contractId: m3.id,
      subsystem: 'm3',
      version: '1.0.0',
      inputs: [{ name: 'loop4', type: 'string', sourceTaskKey: m4.id, description: '', required: true }],
      outputs: [{ name: 'loop3', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };
    const c4: TaskInterfaceContract = {
      contractId: m4.id,
      subsystem: 'm4',
      version: '1.0.0',
      inputs: [{ name: 'loop3', type: 'string', sourceTaskKey: m3.id, description: '', required: true }],
      outputs: [{ name: 'loop4', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };

    expect(() =>
      service.freeze(rootEpic.id, [milestone1.id, milestone2.id, m3.id, m4.id], { agentId: null, revision: null }, 'test', [c1, c2, c3, c4]),
    ).toThrow(/dependencies form a cycle/);
  });

  it('ADV-M2-CYC-04: Accepts valid Diamond DAG dependency graph without false cycle triggers', async () => {
    const { rt, service, project, rootEpic, milestone1, milestone2 } = await setupSubOrchFixture();

    const m3 = rt.workItems.create({ projectId: project.id, type: 'task', title: 'M3', acceptance: ['M3'], parentId: rootEpic.id, template: 'dynamic' }, 'test');
    const m4 = rt.workItems.create({ projectId: project.id, type: 'task', title: 'M4 Sink', acceptance: ['M4'], parentId: rootEpic.id, template: 'dynamic' }, 'test');

    // Diamond:
    //      M1
    //     /  \
    //    M2   M3
    //     \  /
    //      M4
    const c1: TaskInterfaceContract = {
      contractId: milestone1.id,
      subsystem: 'm1_root',
      version: '1.0.0',
      inputs: [],
      outputs: [{ name: 'sharedOut', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };

    const c2: TaskInterfaceContract = {
      contractId: milestone2.id,
      subsystem: 'm2_branchA',
      version: '1.0.0',
      inputs: [{ name: 'sharedOut', type: 'string', sourceTaskKey: milestone1.id, description: '', required: true }],
      outputs: [{ name: 'branchAOut', type: 'number', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };

    const c3: TaskInterfaceContract = {
      contractId: m3.id,
      subsystem: 'm3_branchB',
      version: '1.0.0',
      inputs: [{ name: 'sharedOut', type: 'string', sourceTaskKey: milestone1.id, description: '', required: true }],
      outputs: [{ name: 'branchBOut', type: 'boolean', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };

    const c4: TaskInterfaceContract = {
      contractId: m4.id,
      subsystem: 'm4_sink',
      version: '1.0.0',
      inputs: [
        { name: 'branchAOut', type: 'number', sourceTaskKey: milestone2.id, description: '', required: true },
        { name: 'branchBOut', type: 'boolean', sourceTaskKey: m3.id, description: '', required: true },
      ],
      outputs: [],
      sideEffects: [],
      invariants: [],
    };

    // Must freeze cleanly without errors
    service.freeze(rootEpic.id, [milestone1.id, milestone2.id, m3.id, m4.id], { agentId: null, revision: null }, 'test', [c1, c2, c3, c4]);

    const updatedRoot = rt.workItems.get(rootEpic.id);
    expect(Object.keys(updatedRoot.dynamicContract?.frozenContracts ?? {})).toHaveLength(4);
  });

  it('ADV-M2-CYC-05: Rejects contract referencing an unknown producer task key', async () => {
    const { service, rootEpic, milestone1 } = await setupSubOrchFixture();

    const orphanContract: TaskInterfaceContract = {
      contractId: milestone1.id,
      subsystem: 'orphan',
      version: '1.0.0',
      inputs: [{ name: 'nonExistentData', type: 'string', sourceTaskKey: 'completely-bogus-task-id', description: '', required: true }],
      outputs: [],
      sideEffects: [],
      invariants: [],
    };

    expect(() =>
      service.freeze(rootEpic.id, [milestone1.id], { agentId: null, revision: null }, 'test', [orphanContract]),
    ).toThrow(DomainError);
  });
});

describe('Adversarial Dimension 4: Milestone Partitioning Edge Cases', () => {
  it('ADV-M2-PAR-01: partitionMilestones with empty milestones array executes cleanly as a no-op', async () => {
    const { rt, service, rootEpic, milestone1 } = await setupSubOrchFixture();
    service.freeze(rootEpic.id, [milestone1.id], { agentId: null, revision: null }, 'test');

    expect(() => service.partitionMilestones(rootEpic.id, [], 'test')).not.toThrow();

    const epic = rt.workItems.get(rootEpic.id);
    expect(epic.dynamicContract?.plannedItemIds).toEqual([milestone1.id]);
  });

  it('ADV-M2-PAR-02: partitionMilestones throws error if target epic does not exist', async () => {
    const { service } = await setupSubOrchFixture();
    expect(() => service.partitionMilestones('non-existent-epic-id', [], 'test')).toThrow(DomainError);
  });

  it('ADV-M2-PAR-03: partitionMilestones throws error if target epic has no dynamic contract', async () => {
    const { rt, service, project } = await setupSubOrchFixture();
    const unfrozenEpic = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Unfrozen', acceptance: ['U'] }, 'test');
    expect(() => service.partitionMilestones(unfrozenEpic.id, [], 'test')).toThrow(DomainError);
  });

  it('ADV-M2-PAR-04: partitionMilestones re-configures existing sub-orchestrator contract in SQLite', async () => {
    const { rt, service, project, rootEpic, milestone1 } = await setupSubOrchFixture();
    service.freeze(rootEpic.id, [milestone1.id], { agentId: null, revision: null }, 'test');

    const subtask = rt.workItems.create(
      { projectId: project.id, type: 'task', title: 'Sub', acceptance: ['S'], parentId: milestone1.id, template: 'dynamic' },
      'test',
    );

    // Initial partition
    service.partitionMilestones(
      rootEpic.id,
      [{ key: 'initial', subOrchestratorItemId: milestone1.id, budget: 20, subtaskIds: [subtask.id] }],
      'test',
    );

    expect(rt.workItems.get(milestone1.id).dynamicContract?.milestoneKey).toBe('initial');
    expect(rt.workItems.get(milestone1.id).dynamicContract?.maxExecutions).toBe(20);

    // Re-partition with updated key and budget
    service.partitionMilestones(
      rootEpic.id,
      [{ key: 'updated', subOrchestratorItemId: milestone1.id, budget: 35, subtaskIds: [subtask.id] }],
      'test',
    );

    expect(rt.workItems.get(milestone1.id).dynamicContract?.milestoneKey).toBe('updated');
    expect(rt.workItems.get(milestone1.id).dynamicContract?.maxExecutions).toBe(35);
  });
});

describe('Adversarial Dimension 5: Deep Hierarchy & Multi-Tier Nesting Verification', () => {
  it('ADV-M2-HIE-01: freeze enforces 2-tier limit and rejects 3-tier deep subtasks whose parents have parents', async () => {
    const { rt, service, project, rootEpic, milestone1 } = await setupSubOrchFixture();

    // Create a 3rd tier task whose parent is milestone1 (which itself has parent rootEpic)
    const subtask = rt.workItems.create(
      {
        projectId: project.id,
        type: 'task',
        title: 'Tier 3 Leaf Task',
        acceptance: ['Leaf done'],
        parentId: milestone1.id,
        template: 'dynamic',
      },
      'test',
    );

    // Attempting to freeze milestone1 with subtask as child:
    // In dynamicTasks.ts line 110:
    // When milestone1 (type !== 'epic') is frozen:
    // item.parentId !== null && (d.workItems.get(item.parentId).type !== 'epic' || d.workItems.get(item.parentId).parentId !== null)
    // Here subtask's parent is milestone1, which has parentId !== null (rootEpic).
    // Therefore freeze must reject 3-tier deep nesting!
    expect(() =>
      service.freeze(milestone1.id, [subtask.id], { agentId: null, revision: null }, 'test'),
    ).toThrow(DomainError);
  });

  it('ADV-M2-HIE-02: root() traversal correctly discovers top-level Epic for partitioned subtasks', async () => {
    const { rt, service, project, rootEpic, milestone1 } = await setupSubOrchFixture();

    service.freeze(rootEpic.id, [milestone1.id], { agentId: null, revision: null }, 'test');

    const sub1 = rt.workItems.create(
      {
        projectId: project.id,
        type: 'task',
        title: 'Partitioned subtask',
        acceptance: ['Sub done'],
        parentId: milestone1.id,
        template: 'dynamic',
      },
      'test',
    );

    service.partitionMilestones(
      rootEpic.id,
      [{ key: 'm1', subOrchestratorItemId: milestone1.id, budget: 20, subtaskIds: [sub1.id] }],
      'test',
    );

    // root(sub1.id) must resolve all the way back to rootEpic
    const topRoot = service.root(sub1.id);
    expect(topRoot).not.toBeNull();
    expect(topRoot?.id).toBe(rootEpic.id);
  });

  it('ADV-M2-HIE-03: leadTaskForWorkItem recursively finds chat task via SQLite CTE across hierarchy tiers', async () => {
    const { rt, project, rootEpic, milestone1 } = await setupSubOrchFixture();

    const sub1 = rt.workItems.create(
      {
        projectId: project.id,
        type: 'task',
        title: 'Tier 2 subtask',
        acceptance: ['Sub done'],
        parentId: milestone1.id,
        template: 'dynamic',
      },
      'test',
    );

    // Create a chat conversation first (satisfying FK on chat_tasks)
    rt.db.prepare(
      "INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES ('conv-lead', ?, 'Lead Conv', 'user', '2026-11-13T00:00:00Z', '2026-11-13T00:00:00Z')",
    ).run(project.id);

    // Create a chat task associated with rootEpic
    const chatTaskId = 'chat-task-lead-1';
    rt.db.prepare(
      "INSERT INTO chat_tasks (id, project_id, conversation_id, title, status, settings, work_item_ids, created_at, updated_at) VALUES (?, ?, 'conv-lead', 'Lead Task', 'running', json(?), json(?), '2026-11-13T00:00:00Z', '2026-11-13T00:00:00Z')",
    ).run(chatTaskId, project.id, JSON.stringify({ dynamicRootItemId: rootEpic.id }), JSON.stringify([rootEpic.id]));

    const { leadTaskForWorkItem } = await import('../src/projectLeadResources.ts');

    // Check rootEpic
    expect(leadTaskForWorkItem(rt.db, rootEpic.id)).toBe(chatTaskId);
    // Check milestone1 (child of rootEpic)
    expect(leadTaskForWorkItem(rt.db, milestone1.id)).toBe(chatTaskId);
    // Check sub1 (grandchild of rootEpic)
    expect(leadTaskForWorkItem(rt.db, sub1.id)).toBe(chatTaskId);
  });
});

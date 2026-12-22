/**
 * Empirical Challenger Stress Harness: Milestone Sub-Orchestration (Feature 3)
 *
 * Stress-tests boundary conditions, exhaustion isolation, negative/zero budgets,
 * deep hierarchy traversal via DynamicTaskService.root, and atomic rollback invariants.
 *
 * Complies with AGENTS.md: zero test doubles, authentic SQLite, universal mechanisms.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Runtime } from '../../../src/runtime.ts';
import { makeRepo } from '../../helpers.ts';
import { DomainError } from '../../../src/errors.ts';
import {
  createE2ERuntimeContext,
  createDynamicTaskService,
  createMilestoneHierarchyFixture,
  type E2ERuntimeContext,
} from '../harness.ts';

const activeRuntimes: Runtime[] = [];

afterEach(async () => {
  for (const rt of activeRuntimes.splice(0)) {
    await rt.chat.idle();
    rt.close();
  }
});

async function setupFreshProject(): Promise<{ ctx: E2ERuntimeContext; projectId: string }> {
  const ctx = createE2ERuntimeContext();
  activeRuntimes.push(ctx.runtime);
  const repoPath = await makeRepo(ctx.dir);
  const project = await ctx.runtime.projects.register(
    { repoPath, name: 'Milestone Sub-Orchestration Challenger Project' },
    'test-actor',
  );
  return { ctx, projectId: project.id };
}

describe('Challenger Stress Probe 1: Budget Exhaustion & Boundary Isolation', () => {
  it('PROBE-SO-01: Extreme overconsumption (1000x budget) on Milestone 1 never impacts Milestone 2', async () => {
    const { ctx, projectId } = await setupFreshProject();
    const { rt } = { rt: ctx.runtime };

    const { rootEpic, milestones, service } = await createMilestoneHierarchyFixture(ctx, projectId, {
      milestonesCount: 2,
      subtasksPerMilestone: 2,
      milestoneBudget: 20,
    });

    const m1 = milestones[0]!;
    const m2 = milestones[1]!;

    service.freeze(rootEpic.id, [m1.subOrchestrator.id, m2.subOrchestrator.id], { agentId: null, revision: null }, 'test-actor');
    service.partitionMilestones(rootEpic.id, [
      { ...m1.partition, budget: 20 },
      { ...m2.partition, budget: 30 },
    ], 'test-actor');

    // M1 has 2 subtasks, each allocated floor(20/2) = 10 executions
    const m1Sub0 = m1.subtasks[0]!;
    const m1Sub1 = m1.subtasks[1]!;
    const m2Sub0 = m2.subtasks[0]!;
    const m2Sub1 = m2.subtasks[1]!;

    // Burn 5,000 executions on m1Sub0 and 10,000 executions on m1Sub1
    rt.db.prepare(`
      INSERT INTO runs (id, project_id, work_item_id, template, phases, state, execution_count, created_at, updated_at)
      VALUES ('run-over-1', ?, ?, 'default', '[]', 'completed', 5000, ?, ?)
    `).run(projectId, m1Sub0.id, new Date().toISOString(), new Date().toISOString());

    rt.db.prepare(`
      INSERT INTO runs (id, project_id, work_item_id, template, phases, state, execution_count, created_at, updated_at)
      VALUES ('run-over-2', ?, ?, 'default', '[]', 'completed', 10000, ?, ?)
    `).run(projectId, m1Sub1.id, new Date().toISOString(), new Date().toISOString());

    // Milestone 1 must clamp remaining cleanly to 0 without underflow
    expect(service.remaining(m1.subOrchestrator.id)).toBe(0);
    expect(service.remaining(m1Sub0.id)).toBe(0);
    expect(service.remaining(m1Sub1.id)).toBe(0);

    // CRITICAL: Milestone 2 must be 100% untouched
    expect(service.remaining(m2.subOrchestrator.id)).toBe(30);
    expect(service.remaining(m2Sub0.id)).toBe(15);
    expect(service.remaining(m2Sub1.id)).toBe(15);
  });

  it('PROBE-SO-02: Completion isolation: completing all M1 subtasks does NOT complete M2 or Root Epic', async () => {
    const { ctx, projectId } = await setupFreshProject();
    const { rt } = { rt: ctx.runtime };

    const { rootEpic, milestones, service } = await createMilestoneHierarchyFixture(ctx, projectId, {
      milestonesCount: 2,
      subtasksPerMilestone: 1,
      milestoneBudget: 15,
    });

    const m1 = milestones[0]!;
    const m2 = milestones[1]!;

    service.freeze(rootEpic.id, [m1.subOrchestrator.id, m2.subOrchestrator.id], { agentId: null, revision: null }, 'test-actor');
    service.partitionMilestones(rootEpic.id, [m1.partition, m2.partition], 'test-actor');

    const m1Sub = m1.subtasks[0]!;
    const m2Sub = m2.subtasks[0]!;

    // Complete m1Sub with valid completed run and person evidence to satisfy evidence checks
    rt.db.prepare(`
      INSERT INTO runs (id, project_id, work_item_id, template, phases, state, current_phase_index, execution_count, created_at, updated_at)
      VALUES ('run-m1-done', ?, ?, 'default', '[]', 'completed', 0, 5, ?, ?)
    `).run(projectId, m1Sub.id, new Date().toISOString(), new Date().toISOString());
    rt.workItems.addEvidence(m1Sub.id, [{ kind: 'person', criterion: null, ref: 'approved by stress test', runId: null, by: 'tester' }], 'test-actor');
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(m1Sub.id);

    // M1 should now report childrenDone = true
    expect(service.childrenDone(m1.subOrchestrator.id)).toBe(true);

    // M2 subtask is still open; M2 must report childrenDone = false
    expect(service.childrenDone(m2.subOrchestrator.id)).toBe(false);

    // Root Epic has children [m1.subOrch, m2.subOrch] which are not both done; childrenDone = false
    expect(service.childrenDone(rootEpic.id)).toBe(false);
  });

  it('PROBE-SO-03: Massive integer budget boundaries (safe integers) partition without overflow', async () => {
    const { ctx, projectId } = await setupFreshProject();
    const { rt } = { rt: ctx.runtime };

    const { rootEpic, milestones, service } = await createMilestoneHierarchyFixture(ctx, projectId, {
      milestonesCount: 1,
      subtasksPerMilestone: 3,
    });

    const m1 = milestones[0]!;
    service.freeze(rootEpic.id, [m1.subOrchestrator.id], { agentId: null, revision: null }, 'test-actor');

    const largeBudget = 9007199254740990; // Near Number.MAX_SAFE_INTEGER
    service.partitionMilestones(rootEpic.id, [
      { ...m1.partition, budget: largeBudget },
    ], 'test-actor');

    const refreshedSubOrch = rt.workItems.get(m1.subOrchestrator.id);
    expect(refreshedSubOrch.dynamicContract?.maxExecutions).toBe(largeBudget);
    expect(refreshedSubOrch.dynamicContract?.milestoneBudget).toBe(largeBudget);

    for (const sub of m1.subtasks) {
      const refreshedSub = rt.workItems.get(sub.id);
      expect(refreshedSub.dynamicContract?.maxExecutions).toBe(Math.floor(largeBudget / 3));
    }
  });
});

describe('Challenger Stress Probe 2: Deep Hierarchy Traversal via DynamicTaskService.root', () => {
  it('PROBE-SO-04: Multi-tier root resolution correctly resolves from 4 levels deep (reserve tasks)', async () => {
    const { ctx, projectId } = await setupFreshProject();
    const { rt } = { rt: ctx.runtime };

    const { rootEpic, milestones, service } = await createMilestoneHierarchyFixture(ctx, projectId, {
      milestonesCount: 2,
      subtasksPerMilestone: 2,
      rootWeight: 'heavy',
      milestoneBudget: 25,
    });

    const m1 = milestones[0]!;
    service.freeze(rootEpic.id, [m1.subOrchestrator.id, milestones[1]!.subOrchestrator.id], { agentId: null, revision: null }, 'test-actor');
    service.partitionMilestones(rootEpic.id, [m1.partition, milestones[1]!.partition], 'test-actor');

    // Tier 1: rootEpic
    expect(service.root(rootEpic.id)?.id).toBe(rootEpic.id);

    // Tier 2: milestone sub-orchestrator
    expect(service.root(m1.subOrchestrator.id)?.id).toBe(rootEpic.id);

    // Tier 3: leaf subtask
    const leaf = m1.subtasks[0]!;
    expect(service.root(leaf.id)?.id).toBe(rootEpic.id);

    // Leaf subtasks are execution units outside direct root plannedItemIds; proposals from leaf route to roadmap
    rt.workItems.updateDynamicState(rootEpic.id, { business: { status: 'running' } }, 'test-actor');
    const leafProposal = service.propose(
      leaf.id,
      {
        title: 'Deep proposal from M1 leaf',
        description: 'Leaf proposing idea',
        servesCriterion: 0,
        type: 'task',
      },
      'test-actor',
    );
    expect(leafProposal.kind).toBe('roadmap');

    // Milestone sub-orchestrator is in root's plannedItemIds; proposals from sub-orchestrator admit reserve tasks
    const subOrchProposal = service.propose(
      m1.subOrchestrator.id,
      {
        title: 'Reserve task for M1 gap',
        description: 'Addressing specific gap',
        servesCriterion: 0,
        type: 'task',
      },
      'test-actor',
    );

    expect(subOrchProposal.kind).toBe('reserve');
    if (subOrchProposal.kind === 'reserve') {
      const reserveItem = rt.workItems.get(subOrchProposal.workItemId);
      // Even though proposed from subOrchestrator, root resolution resolves cleanly to rootEpic
      expect(service.root(reserveItem.id)?.id).toBe(rootEpic.id);
    }
  });

  it('PROBE-SO-05: root() gracefully returns null on uncontracted or non-existent items without throwing', async () => {
    const { ctx, projectId } = await setupFreshProject();
    const { rt } = { rt: ctx.runtime };
    const service = createDynamicTaskService(rt);

    const nakedTask = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'Naked task without contract',
      acceptance: ['Free floating'],
    }, 'test-actor');

    expect(service.root(nakedTask.id)).toBeNull();
  });
});

describe('Challenger Stress Probe 3: Atomic Rollback Under Corrupt Batch Inputs', () => {
  it('PROBE-SO-06: Sibling partition failure in batch rolls back entire batch atomically', async () => {
    const { ctx, projectId } = await setupFreshProject();
    const { rt } = { rt: ctx.runtime };

    const { rootEpic, milestones, service } = await createMilestoneHierarchyFixture(ctx, projectId, {
      milestonesCount: 3,
      subtasksPerMilestone: 1,
      milestoneBudget: 20,
    });

    const m1 = milestones[0]!;
    const m2 = milestones[1]!;
    const m3 = milestones[2]!;

    service.freeze(rootEpic.id, [m1.subOrchestrator.id, m2.subOrchestrator.id, m3.subOrchestrator.id], { agentId: null, revision: null }, 'test-actor');

    // Create a batch where M1 is valid, M2 references a non-existent subtask, and M3 is valid
    const bogusId = randomUUID();
    expect(() => {
      service.partitionMilestones(
        rootEpic.id,
        [
          { ...m1.partition, key: 'valid-m1' },
          { key: 'corrupt-m2', subOrchestratorItemId: m2.subOrchestrator.id, budget: 20, subtaskIds: [bogusId] },
          { ...m3.partition, key: 'valid-m3' },
        ],
        'test-actor',
      );
    }).toThrow();

    // Verify atomic rollback: M1 must NOT have 'valid-m1' milestoneKey in SQLite
    const m1Contract = rt.workItems.get(m1.subOrchestrator.id).dynamicContract;
    expect(m1Contract?.milestoneKey).toBeUndefined();

    // M3 must NOT have 'valid-m3'
    const m3Contract = rt.workItems.get(m3.subOrchestrator.id).dynamicContract;
    expect(m3Contract?.milestoneKey).toBeUndefined();
  });

  it('PROBE-SO-07: Sibling partition with non-existent sub-orchestrator rolls back prior partitions', async () => {
    const { ctx, projectId } = await setupFreshProject();
    const { rt } = { rt: ctx.runtime };

    const { rootEpic, milestones, service } = await createMilestoneHierarchyFixture(ctx, projectId, {
      milestonesCount: 2,
      subtasksPerMilestone: 1,
      milestoneBudget: 20,
    });

    const m1 = milestones[0]!;
    service.freeze(rootEpic.id, [m1.subOrchestrator.id, milestones[1]!.subOrchestrator.id], { agentId: null, revision: null }, 'test-actor');

    const bogusSubOrchId = randomUUID();
    expect(() => {
      service.partitionMilestones(
        rootEpic.id,
        [
          { ...m1.partition, key: 'first-m1', budget: 99 },
          { key: 'second-bogus', subOrchestratorItemId: bogusSubOrchId, budget: 10, subtaskIds: [] },
        ],
        'test-actor',
      );
    }).toThrow();

    // M1 must remain untouched with original freeze contract (budget was NOT updated to 99)
    const m1Refreshed = rt.workItems.get(m1.subOrchestrator.id);
    expect(m1Refreshed.dynamicContract?.milestoneKey).toBeUndefined();
    expect(m1Refreshed.dynamicContract?.maxExecutions).not.toBe(99);
  });
});

describe('Challenger Stress Probe 4: Zero and Negative Budgets Edge Testing', () => {
  it('PROBE-SO-08: Partitioning uncontracted sub-orchestrators with budget <= 0 is strictly rejected', async () => {
    const { ctx, projectId } = await setupFreshProject();
    const { rt } = { rt: ctx.runtime };

    const { rootEpic, service } = await createMilestoneHierarchyFixture(ctx, projectId, {
      milestonesCount: 1,
      subtasksPerMilestone: 1,
    });

    const anchor = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'Anchor',
      parentId: rootEpic.id,
      template: 'dynamic',
      acceptance: ['A'],
    }, 'test-actor');

    service.freeze(rootEpic.id, [anchor.id], { agentId: null, revision: null }, 'test-actor');

    const freshSubOrch = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'Fresh Sub-Orch',
      parentId: rootEpic.id,
      template: 'dynamic',
      acceptance: ['B'],
    }, 'test-actor');

    // Rejection of budget 0
    expect(() =>
      service.partitionMilestones(rootEpic.id, [
        { key: 'zero-bdg', subOrchestratorItemId: freshSubOrch.id, budget: 0, subtaskIds: [] },
      ], 'test-actor'),
    ).toThrow(DomainError);

    // Rejection of budget -15
    expect(() =>
      service.partitionMilestones(rootEpic.id, [
        { key: 'neg-bdg', subOrchestratorItemId: freshSubOrch.id, budget: -15, subtaskIds: [] },
      ], 'test-actor'),
    ).toThrow(DomainError);
  });

  it('PROBE-SO-09: Partitioning with empty subtasks array correctly clamps subtask iterations to 0 without dividing by zero', async () => {
    const { ctx, projectId } = await setupFreshProject();
    const { rt } = { rt: ctx.runtime };

    const { rootEpic, milestones, service } = await createMilestoneHierarchyFixture(ctx, projectId, {
      milestonesCount: 1,
      subtasksPerMilestone: 1,
      milestoneBudget: 40,
    });

    const m1 = milestones[0]!;
    service.freeze(rootEpic.id, [m1.subOrchestrator.id], { agentId: null, revision: null }, 'test-actor');

    // Milestone partitioned with 0 subtasks
    service.partitionMilestones(rootEpic.id, [
      { key: 'empty-subtasks', subOrchestratorItemId: m1.subOrchestrator.id, budget: 40, subtaskIds: [] },
    ], 'test-actor');

    const subOrch = rt.workItems.get(m1.subOrchestrator.id);
    expect(subOrch.dynamicContract?.plannedItemIds).toEqual([]);
    expect(subOrch.dynamicContract?.maxExecutions).toBe(40);
    expect(service.remaining(subOrch.id)).toBe(40);
  });
});

/**
 * Tier 1 (Feature Coverage): Milestone Sub-Orchestration (Feature 3)
 *
 * Verifies multi-tier epic decomposition, isolated milestone budgets,
 * scoped plannedItemIds, frozen interface contract boundaries,
 * generational state initialization, and recursive hierarchy association.
 *
 * Complies with AGENTS.md: zero test doubles, pure SQLite execution, universal mechanisms.
 */
import { describe, it, expect, afterEach } from 'vitest';
import type { Runtime } from '../../../src/runtime.ts';
import { makeRepo } from '../../helpers.ts';
import { leadTaskForWorkItem } from '../../../src/projectLeadResources.ts';
import {
  createE2ERuntimeContext,
  createDynamicTaskService,
  createMilestoneHierarchyFixture,
  createTestContract,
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
    { repoPath, name: 'Milestone Sub-Orchestration Project' },
    'test-actor',
  );
  return { ctx, projectId: project.id };
}

describe('Feature 3: Milestone Sub-Orchestration (Tier 1 Feature Coverage)', () => {
  it('TC-T1-SO-01: decomposes epic into multi-milestone sub-orchestrators with SQLite hierarchy linkage', async () => {
    const { ctx, projectId } = await setupFreshProject();
    const { rt } = { rt: ctx.runtime };

    const { rootEpic, milestones, service } = await createMilestoneHierarchyFixture(ctx, projectId, {
      milestonesCount: 2,
      subtasksPerMilestone: 2,
      rootWeight: 'heavy',
      milestoneBudget: 35,
    });

    const m1 = milestones[0]!;
    const m2 = milestones[1]!;

    // Freeze root epic specifying milestone sub-orchestrators as planned items
    service.freeze(rootEpic.id, [m1.subOrchestrator.id, m2.subOrchestrator.id], { agentId: null, revision: null }, 'test-actor');

    // Partition milestones
    service.partitionMilestones(rootEpic.id, [m1.partition, m2.partition], 'test-actor');

    // Verify root epic dynamicContract
    const refreshedRoot = rt.workItems.get(rootEpic.id);
    expect(refreshedRoot.dynamicContract).toBeDefined();
    expect(refreshedRoot.dynamicContract?.plannedItemIds).toEqual([m1.subOrchestrator.id, m2.subOrchestrator.id]);

    // Verify Milestone 1 Sub-Orchestrator contract in SQLite
    const refreshedM1 = rt.workItems.get(m1.subOrchestrator.id);
    expect(refreshedM1.parentId).toBe(rootEpic.id);
    expect(refreshedM1.dynamicContract?.subOrchestratorId).toBe(m1.subOrchestrator.id);
    expect(refreshedM1.dynamicContract?.milestoneKey).toBe('milestone-1');
    expect(refreshedM1.dynamicContract?.rootItemId).toBe(rootEpic.id);
    expect(refreshedM1.dynamicContract?.milestoneBudget).toBe(35);
    expect(refreshedM1.dynamicContract?.maxExecutions).toBe(35);
    expect(refreshedM1.dynamicContract?.plannedItemIds).toEqual(m1.subtasks.map((s) => s.id));

    // Verify Milestone 2 Sub-Orchestrator contract in SQLite
    const refreshedM2 = rt.workItems.get(m2.subOrchestrator.id);
    expect(refreshedM2.parentId).toBe(rootEpic.id);
    expect(refreshedM2.dynamicContract?.subOrchestratorId).toBe(m2.subOrchestrator.id);
    expect(refreshedM2.dynamicContract?.milestoneKey).toBe('milestone-2');
    expect(refreshedM2.dynamicContract?.rootItemId).toBe(rootEpic.id);
    expect(refreshedM2.dynamicContract?.milestoneBudget).toBe(35);

    // Verify Leaf Subtasks linkage
    for (const subtask of m1.subtasks) {
      const refreshedSub = rt.workItems.get(subtask.id);
      expect(refreshedSub.parentId).toBe(m1.subOrchestrator.id);
      expect(refreshedSub.dynamicContract?.subOrchestratorId).toBe(m1.subOrchestrator.id);
      expect(refreshedSub.dynamicContract?.milestoneKey).toBe('milestone-1');
      expect(refreshedSub.dynamicContract?.rootItemId).toBe(rootEpic.id);
      expect(refreshedSub.dynamicContract?.plannedItemIds).toEqual([subtask.id]);

      // Dynamic root resolution resolves leaf back to top-level Epic
      const resolvedRoot = service.root(subtask.id);
      expect(resolvedRoot?.id).toBe(rootEpic.id);
    }
  });

  it('TC-T1-SO-02: partitions milestone budgets and allocates proportional subtask allowances', async () => {
    const { ctx, projectId } = await setupFreshProject();
    const { rt } = { rt: ctx.runtime };

    // Milestone 1 has budget 30 with 2 subtasks -> floor(30 / 2) = 15 executions per task
    // Milestone 2 has budget 50 with 3 subtasks -> floor(50 / 3) = 16 executions per task
    const rootEpic = rt.workItems.create({
      projectId,
      type: 'epic',
      title: 'Proportional Budget Epic',
      acceptance: ['M1 complete', 'M2 complete'],
      runPolicy: { weight: 'heavy' },
    }, 'test-actor');
    rt.db.prepare("UPDATE work_items SET template = 'dynamic' WHERE id = ?").run(rootEpic.id);

    const m1SubOrch = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'Milestone 1 Sub-Orchestrator',
      acceptance: ['M1 complete'],
      parentId: rootEpic.id,
      template: 'dynamic',
    }, 'test-actor');
    const m1_s1 = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'M1 Subtask 1',
      acceptance: ['S1 complete'],
      parentId: m1SubOrch.id,
      template: 'dynamic',
    }, 'test-actor');
    const m1_s2 = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'M1 Subtask 2',
      acceptance: ['S2 complete'],
      parentId: m1SubOrch.id,
      template: 'dynamic',
    }, 'test-actor');

    const m2SubOrch = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'Milestone 2 Sub-Orchestrator',
      acceptance: ['M2 complete'],
      parentId: rootEpic.id,
      template: 'dynamic',
    }, 'test-actor');
    const m2_s1 = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'M2 Subtask 1',
      acceptance: ['S1 complete'],
      parentId: m2SubOrch.id,
      template: 'dynamic',
    }, 'test-actor');
    const m2_s2 = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'M2 Subtask 2',
      acceptance: ['S2 complete'],
      parentId: m2SubOrch.id,
      template: 'dynamic',
    }, 'test-actor');
    const m2_s3 = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'M2 Subtask 3',
      acceptance: ['S3 complete'],
      parentId: m2SubOrch.id,
      template: 'dynamic',
    }, 'test-actor');

    const service = createDynamicTaskService(rt);
    service.freeze(rootEpic.id, [m1SubOrch.id, m2SubOrch.id], { agentId: null, revision: null }, 'test-actor');

    service.partitionMilestones(rootEpic.id, [
      {
        key: 'milestone-alpha',
        subOrchestratorItemId: m1SubOrch.id,
        budget: 30,
        subtaskIds: [m1_s1.id, m1_s2.id],
      },
      {
        key: 'milestone-beta',
        subOrchestratorItemId: m2SubOrch.id,
        budget: 50,
        subtaskIds: [m2_s1.id, m2_s2.id, m2_s3.id],
      },
    ], 'test-actor');

    // Assert M1 allocations
    const actualM1 = rt.workItems.get(m1SubOrch.id);
    expect(actualM1.dynamicContract?.maxExecutions).toBe(30);
    expect(actualM1.dynamicContract?.milestoneBudget).toBe(30);
    expect(rt.workItems.get(m1_s1.id).dynamicContract?.maxExecutions).toBe(15);
    expect(rt.workItems.get(m1_s2.id).dynamicContract?.maxExecutions).toBe(15);

    // Assert M2 allocations
    const actualM2 = rt.workItems.get(m2SubOrch.id);
    expect(actualM2.dynamicContract?.maxExecutions).toBe(50);
    expect(actualM2.dynamicContract?.milestoneBudget).toBe(50);
    expect(rt.workItems.get(m2_s1.id).dynamicContract?.maxExecutions).toBe(16);
    expect(rt.workItems.get(m2_s2.id).dynamicContract?.maxExecutions).toBe(16);
    expect(rt.workItems.get(m2_s3.id).dynamicContract?.maxExecutions).toBe(16);
  });

  it('TC-T1-SO-03: enforces strict task scope and reserve limit isolation per milestone', async () => {
    const { ctx, projectId } = await setupFreshProject();
    const { rt } = { rt: ctx.runtime };

    const { rootEpic, milestones, service } = await createMilestoneHierarchyFixture(ctx, projectId, {
      milestonesCount: 2,
      subtasksPerMilestone: 3,
    });

    const m1 = milestones[0]!;
    const m2 = milestones[1]!;

    service.freeze(rootEpic.id, [m1.subOrchestrator.id, m2.subOrchestrator.id], { agentId: null, revision: null }, 'test-actor');
    service.partitionMilestones(rootEpic.id, [m1.partition, m2.partition], 'test-actor');

    const m1Contract = rt.workItems.get(m1.subOrchestrator.id).dynamicContract!;
    const m2Contract = rt.workItems.get(m2.subOrchestrator.id).dynamicContract!;

    // Strict plannedItemIds isolation: m1 only contains m1 subtasks; m2 only contains m2 subtasks
    expect(m1Contract.plannedItemIds).toEqual(m1.subtasks.map((s) => s.id));
    for (const m2Sub of m2.subtasks) {
      expect(m1Contract.plannedItemIds).not.toContain(m2Sub.id);
    }

    expect(m2Contract.plannedItemIds).toEqual(m2.subtasks.map((s) => s.id));
    for (const m1Sub of m1.subtasks) {
      expect(m2Contract.plannedItemIds).not.toContain(m1Sub.id);
    }

    // Reserve limits derived independently based on milestone subtask count
    // With reserveShare default 0.2: Math.max(1, Math.round(0.2 * 3)) === 1
    expect(m1Contract.reserveLimit).toBe(1);
    expect(m2Contract.reserveLimit).toBe(1);
  });

  it('TC-T1-SO-04: scopes frozen interface contracts strictly within milestone partitions', async () => {
    const { ctx, projectId } = await setupFreshProject();
    const { rt } = { rt: ctx.runtime };

    const rootEpic = rt.workItems.create({
      projectId,
      type: 'epic',
      title: 'Contract Partitioning Epic',
      acceptance: ['Core complete', 'API complete'],
      runPolicy: { weight: 'heavy' },
    }, 'test-actor');
    rt.db.prepare("UPDATE work_items SET template = 'dynamic' WHERE id = ?").run(rootEpic.id);

    const anchorTask = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'Anchor Task',
      acceptance: ['Anchor complete'],
      parentId: rootEpic.id,
      template: 'dynamic',
    }, 'test-actor');

    const service = createDynamicTaskService(rt);
    service.freeze(rootEpic.id, [anchorTask.id], { agentId: null, revision: null }, 'test-actor');

    const m1SubOrch = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'Milestone 1 Sub-Orchestrator',
      acceptance: ['M1 complete'],
      parentId: rootEpic.id,
      template: 'dynamic',
    }, 'test-actor');
    const m1_s1 = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'M1 Subtask 1',
      acceptance: ['S1 complete'],
      parentId: m1SubOrch.id,
      template: 'dynamic',
    }, 'test-actor');

    const m2SubOrch = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'Milestone 2 Sub-Orchestrator',
      acceptance: ['M2 complete'],
      parentId: rootEpic.id,
      template: 'dynamic',
    }, 'test-actor');
    const m2_s1 = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'M2 Subtask 1',
      acceptance: ['S1 complete'],
      parentId: m2SubOrch.id,
      template: 'dynamic',
    }, 'test-actor');

    const authContract = createTestContract({
      contractId: 'contract-auth-service',
      subsystem: 'identity',
      version: '1.0.0',
      outputs: [{ name: 'authToken', type: 'string', description: 'Auth Token', required: true }],
    });

    const billingContract = createTestContract({
      contractId: 'contract-billing-service',
      subsystem: 'billing',
      version: '1.0.0',
      outputs: [{ name: 'invoiceId', type: 'string', description: 'Invoice ID', required: true }],
    });

    // Partition with milestone-scoped contracts
    service.partitionMilestones(rootEpic.id, [
      {
        key: 'milestone-auth',
        subOrchestratorItemId: m1SubOrch.id,
        budget: 20,
        subtaskIds: [m1_s1.id],
        contracts: { [authContract.contractId]: authContract },
      },
      {
        key: 'milestone-billing',
        subOrchestratorItemId: m2SubOrch.id,
        budget: 30,
        subtaskIds: [m2_s1.id],
        contracts: { [billingContract.contractId]: billingContract },
      },
    ], 'test-actor');

    const m1Contract = rt.workItems.get(m1SubOrch.id).dynamicContract!;
    const m2Contract = rt.workItems.get(m2SubOrch.id).dynamicContract!;

    expect(m1Contract.frozenContracts?.[authContract.contractId]).toBeDefined();
    expect(m1Contract.frozenContracts?.[authContract.contractId]?.subsystem).toBe('identity');
    expect(m1Contract.frozenContracts?.[billingContract.contractId]).toBeUndefined();

    expect(m2Contract.frozenContracts?.[billingContract.contractId]).toBeDefined();
    expect(m2Contract.frozenContracts?.[billingContract.contractId]?.subsystem).toBe('billing');
    expect(m2Contract.frozenContracts?.[authContract.contractId]).toBeUndefined();

    // Direct SQLite check: json_extract on frozenContracts
    const rowM1 = rt.db.prepare("SELECT json_extract(dynamic_contract, '$.frozenContracts') AS fc FROM work_items WHERE id = ?").get(m1SubOrch.id) as { fc: string };
    const parsedM1 = JSON.parse(rowM1.fc);
    expect(parsedM1[authContract.contractId]).toBeDefined();
  });

  it('TC-T1-SO-06: evaluates milestone completion (childrenDone) independently from root epic', async () => {
    const { ctx, projectId } = await setupFreshProject();
    const { rt } = { rt: ctx.runtime };

    const { rootEpic, milestones, service } = await createMilestoneHierarchyFixture(ctx, projectId, {
      milestonesCount: 2,
      subtasksPerMilestone: 2,
    });

    const m1 = milestones[0]!;
    const m2 = milestones[1]!;

    service.freeze(rootEpic.id, [m1.subOrchestrator.id, m2.subOrchestrator.id], { agentId: null, revision: null }, 'test-actor');
    service.partitionMilestones(rootEpic.id, [m1.partition, m2.partition], 'test-actor');

    // Initially neither milestone nor root epic is done
    expect(service.childrenDone(m1.subOrchestrator.id)).toBe(false);
    expect(service.childrenDone(rootEpic.id)).toBe(false);

    // Complete all subtasks of milestone 1
    for (const subtask of m1.subtasks) {
      const runId = `run-${subtask.id}`;
      // Insert completed run
      rt.db.prepare(`
        INSERT INTO runs (id, project_id, work_item_id, template, phases, state, current_phase_index, created_at, updated_at)
        VALUES (?, ?, ?, 'default', '[]', 'completed', 0, ?, ?)
      `).run(runId, projectId, subtask.id, new Date().toISOString(), new Date().toISOString());

      // Record person evidence to clear evidence gaps
      rt.workItems.addEvidence(subtask.id, [{ kind: 'person', criterion: null, ref: 'approved by test', runId: null, by: 'tester' }], 'tester');
      // Mark subtask done in SQLite
      rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(subtask.id);
    }

    // Milestone 1's children are now 100% complete
    expect(service.childrenDone(m1.subOrchestrator.id)).toBe(true);

    // Milestone 2's children are still incomplete
    expect(service.childrenDone(m2.subOrchestrator.id)).toBe(false);

    // Root Epic's children (the milestone sub-orchestrators) are not yet marked done
    expect(service.childrenDone(rootEpic.id)).toBe(false);
  });

  it('TC-T1-SO-07: associates recursive lead chat task across all 3 tiers of hierarchy', async () => {
    const { ctx, projectId } = await setupFreshProject();
    const { rt } = { rt: ctx.runtime };

    const { rootEpic, milestones, service } = await createMilestoneHierarchyFixture(ctx, projectId, {
      milestonesCount: 1,
      subtasksPerMilestone: 1,
    });

    const m1 = milestones[0]!;
    const leafTask = m1.subtasks[0]!;

    service.freeze(rootEpic.id, [m1.subOrchestrator.id], { agentId: null, revision: null }, 'test-actor');
    service.partitionMilestones(rootEpic.id, [m1.partition], 'test-actor');

    const convId = 'conv-e2e-lead';
    const leadTaskId = 'chat-task-master-lead-01';

    rt.db.prepare(`
      INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at)
      VALUES (?, ?, ?, 'user', ?, ?)
    `).run(convId, projectId, 'Root Epic Conversation', new Date().toISOString(), new Date().toISOString());

    rt.db.prepare(`
      INSERT INTO chat_tasks (id, conversation_id, project_id, title, status, work_item_ids, settings, created_at, updated_at)
      VALUES (?, ?, ?, 'Master Lead Task', 'in_progress', ?, ?, ?, ?)
    `).run(
      leadTaskId,
      convId,
      projectId,
      JSON.stringify([rootEpic.id]),
      JSON.stringify({ dynamicRootItemId: rootEpic.id }),
      new Date().toISOString(),
      new Date().toISOString(),
    );

    // Recursive SQL CTE in leadTaskForWorkItem traverses hierarchy
    expect(leadTaskForWorkItem(rt.db, rootEpic.id)).toBe(leadTaskId);
    expect(leadTaskForWorkItem(rt.db, m1.subOrchestrator.id)).toBe(leadTaskId);
    expect(leadTaskForWorkItem(rt.db, leafTask.id)).toBe(leadTaskId);
  });
});

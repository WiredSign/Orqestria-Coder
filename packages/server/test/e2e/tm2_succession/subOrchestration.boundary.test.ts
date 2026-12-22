/**
 * Tier 2 (Boundary & Corner Cases): Milestone Sub-Orchestration (Feature 3)
 *
 * Verifies uncontracted target rejections, zero/negative budget clamping,
 * empty subtask arrays, uneven division without fractional numbers,
 * atomic rollback on non-existent references, Unicode/long milestone keys,
 * and sibling budget exhaustion isolation.
 *
 * Complies with AGENTS.md: zero test doubles, pure SQLite execution, universal mechanisms.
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
    { repoPath, name: 'Milestone Sub-Orchestration Boundary Project' },
    'test-actor',
  );
  return { ctx, projectId: project.id };
}

describe('Feature 3: Milestone Sub-Orchestration (Tier 2 Boundary & Corner Cases)', () => {
  it('TC-T2-SO-01: rejects milestone partitioning on uncontracted or unfrozen epic with validation_error', async () => {
    const { ctx, projectId } = await setupFreshProject();
    const { rt } = { rt: ctx.runtime };
    const service = createDynamicTaskService(rt);

    const unfrozenEpic = rt.workItems.create({
      projectId,
      type: 'epic',
      title: 'Unfrozen Epic',
      acceptance: ['Some acceptance'],
      runPolicy: { weight: 'heavy' },
    }, 'test-actor');

    const subOrch = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'Sub-Orchestrator',
      parentId: unfrozenEpic.id,
      acceptance: ['Milestone complete'],
      template: 'dynamic',
    }, 'test-actor');

    expect(() =>
      service.partitionMilestones(
        unfrozenEpic.id,
        [{ key: 'm1', subOrchestratorItemId: subOrch.id, budget: 20, subtaskIds: [] }],
        'test-actor',
      ),
    ).toThrow(DomainError);

    try {
      service.partitionMilestones(
        unfrozenEpic.id,
        [{ key: 'm1', subOrchestratorItemId: subOrch.id, budget: 20, subtaskIds: [] }],
        'test-actor',
      );
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe('validation_error');
    }

    // Verify subOrch remains untouched in SQLite
    const refreshed = rt.workItems.get(subOrch.id);
    expect(refreshed.dynamicContract).toBeNull();
  });

  it('TC-T2-SO-02: rejects non-positive milestone budget and clamps sub-unit leaf allocation to 1', async () => {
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
      acceptance: ['Anchor complete'],
    }, 'test-actor');

    service.freeze(rootEpic.id, [anchor.id], { agentId: null, revision: null }, 'test-actor');

    const subOrchZero = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'Sub-Orch Zero Budget',
      parentId: rootEpic.id,
      template: 'dynamic',
      acceptance: ['Done'],
    }, 'test-actor');
    const childZero = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'Child Zero',
      parentId: subOrchZero.id,
      template: 'dynamic',
      acceptance: ['Child done'],
    }, 'test-actor');

    // 1. Boundary: budget <= 0 is rejected by setDynamicContract validation (maxExecutions < 1)
    expect(() =>
      service.partitionMilestones(rootEpic.id, [
        { key: 'm-zero', subOrchestratorItemId: subOrchZero.id, budget: 0, subtaskIds: [childZero.id] },
      ], 'test-actor'),
    ).toThrow(DomainError);

    expect(() =>
      service.partitionMilestones(rootEpic.id, [
        { key: 'm-neg', subOrchestratorItemId: subOrchZero.id, budget: -10, subtaskIds: [childZero.id] },
      ], 'test-actor'),
    ).toThrow(DomainError);

    // 2. Boundary: minimum valid budget: 1 with 3 subtasks (1 / 3 = 0.333...)
    // Child tasks must be clamped to minimum 1 execution via Math.max(1, Math.floor(1 / 3))
    const subOrchOne = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'Sub-Orch Budget 1',
      parentId: rootEpic.id,
      template: 'dynamic',
      acceptance: ['Done'],
    }, 'test-actor');
    const c1 = rt.workItems.create({ projectId, type: 'task', title: 'C1', parentId: subOrchOne.id, template: 'dynamic', acceptance: ['D1'] }, 'test-actor');
    const c2 = rt.workItems.create({ projectId, type: 'task', title: 'C2', parentId: subOrchOne.id, template: 'dynamic', acceptance: ['D2'] }, 'test-actor');
    const c3 = rt.workItems.create({ projectId, type: 'task', title: 'C3', parentId: subOrchOne.id, template: 'dynamic', acceptance: ['D3'] }, 'test-actor');

    service.partitionMilestones(rootEpic.id, [
      { key: 'm-one', subOrchestratorItemId: subOrchOne.id, budget: 1, subtaskIds: [c1.id, c2.id, c3.id] },
    ], 'test-actor');

    expect(rt.workItems.get(subOrchOne.id).dynamicContract?.maxExecutions).toBe(1);
    expect(rt.workItems.get(c1.id).dynamicContract?.maxExecutions).toBe(1);
    expect(rt.workItems.get(c2.id).dynamicContract?.maxExecutions).toBe(1);
    expect(rt.workItems.get(c3.id).dynamicContract?.maxExecutions).toBe(1);
  });

  it('TC-T2-SO-03: supports empty subtask array without division-by-zero or failure', async () => {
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
      acceptance: ['Done'],
    }, 'test-actor');

    service.freeze(rootEpic.id, [anchor.id], { agentId: null, revision: null }, 'test-actor');

    const subOrchEmpty = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'Sub-Orch Empty Subtasks',
      parentId: rootEpic.id,
      template: 'dynamic',
      acceptance: ['Done'],
    }, 'test-actor');

    expect(() =>
      service.partitionMilestones(
        rootEpic.id,
        [{ key: 'm-empty', subOrchestratorItemId: subOrchEmpty.id, budget: 25, subtaskIds: [] }],
        'test-actor',
      ),
    ).not.toThrow();

    const refreshed = rt.workItems.get(subOrchEmpty.id);
    expect(refreshed.dynamicContract?.plannedItemIds).toEqual([]);
    expect(refreshed.dynamicContract?.milestoneBudget).toBe(25);
    expect(refreshed.dynamicContract?.reserveLimit).toBe(1); // Math.max(1, Math.round(0.2 * 0)) = 1
  });

  it('TC-T2-SO-04: performs integer floor division on uneven milestone budget without fractions', async () => {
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
      acceptance: ['Done'],
    }, 'test-actor');

    service.freeze(rootEpic.id, [anchor.id], { agentId: null, revision: null }, 'test-actor');

    const subOrch = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'Sub-Orch Uneven',
      parentId: rootEpic.id,
      template: 'dynamic',
      acceptance: ['Done'],
    }, 'test-actor');

    // Create 3 subtasks
    const s1 = rt.workItems.create({ projectId, type: 'task', title: 'S1', parentId: subOrch.id, template: 'dynamic', acceptance: ['D1'] }, 'test-actor');
    const s2 = rt.workItems.create({ projectId, type: 'task', title: 'S2', parentId: subOrch.id, template: 'dynamic', acceptance: ['D2'] }, 'test-actor');
    const s3 = rt.workItems.create({ projectId, type: 'task', title: 'S3', parentId: subOrch.id, template: 'dynamic', acceptance: ['D3'] }, 'test-actor');

    // Budget = 10, subtasks = 3 -> Math.floor(10 / 3) = 3
    service.partitionMilestones(rootEpic.id, [{
      key: 'm-uneven',
      subOrchestratorItemId: subOrch.id,
      budget: 10,
      subtaskIds: [s1.id, s2.id, s3.id],
    }], 'test-actor');

    for (const sub of [s1, s2, s3]) {
      const contract = rt.workItems.get(sub.id).dynamicContract!;
      expect(contract.maxExecutions).toBe(3);
      expect(Number.isInteger(contract.maxExecutions)).toBe(true);

      // Verify raw SQLite column contains integer, not float
      const row = rt.db.prepare("SELECT json_extract(dynamic_contract, '$.maxExecutions') AS me FROM work_items WHERE id = ?").get(sub.id) as { me: number };
      expect(row.me).toBe(3);
    }
  });

  it('TC-T2-SO-05: rolls back entire partition transaction atomically when referencing non-existent IDs', async () => {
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
      acceptance: ['Done'],
    }, 'test-actor');

    service.freeze(rootEpic.id, [anchor.id], { agentId: null, revision: null }, 'test-actor');

    const validSubOrch = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'Valid Sub-Orch',
      parentId: rootEpic.id,
      template: 'dynamic',
      acceptance: ['Done'],
    }, 'test-actor');
    const validChild = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'Valid Child',
      parentId: validSubOrch.id,
      template: 'dynamic',
      acceptance: ['Done'],
    }, 'test-actor');

    const ghostId = randomUUID();

    // Passing validSubOrch and non-existent ghostId in the same partition transaction
    expect(() =>
      service.partitionMilestones(rootEpic.id, [
        {
          key: 'm-corrupt',
          subOrchestratorItemId: validSubOrch.id,
          budget: 20,
          subtaskIds: [validChild.id, ghostId],
        },
      ], 'test-actor'),
    ).toThrow();

    // Verify atomic rollback: validSubOrch and validChild were NOT partially mutated
    const subOrchAfter = rt.workItems.get(validSubOrch.id);
    expect(subOrchAfter.dynamicContract).toBeNull();

    const childAfter = rt.workItems.get(validChild.id);
    expect(childAfter.dynamicContract).toBeNull();
  });

  it('TC-T2-SO-06: roundtrips complex Unicode, slashes, and extended milestone keys with fidelity', async () => {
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
      acceptance: ['Done'],
    }, 'test-actor');

    service.freeze(rootEpic.id, [anchor.id], { agentId: null, revision: null }, 'test-actor');

    const subOrch = rt.workItems.create({
      projectId,
      type: 'task',
      title: 'Unicode Milestone Coordinator',
      parentId: rootEpic.id,
      template: 'dynamic',
      acceptance: ['Done'],
    }, 'test-actor');

    const complexKey = 'milestone/v2.1:számvitel_2000_c:főkönyvi_kivonat:会計基準_2026';

    service.partitionMilestones(rootEpic.id, [
      {
        key: complexKey,
        subOrchestratorItemId: subOrch.id,
        budget: 42,
        subtaskIds: [],
      },
    ], 'test-actor');

    const refreshed = rt.workItems.get(subOrch.id);
    expect(refreshed.dynamicContract?.milestoneKey).toBe(complexKey);

    // Direct SQLite json_extract verification
    const row = rt.db.prepare("SELECT json_extract(dynamic_contract, '$.milestoneKey') AS mk FROM work_items WHERE id = ?").get(subOrch.id) as { mk: string };
    expect(row.mk).toBe(complexKey);
  });

  it('TC-T2-SO-07: enforces budget exhaustion isolation across sibling milestones', async () => {
    const { ctx, projectId } = await setupFreshProject();
    const { rt } = { rt: ctx.runtime };

    const { rootEpic, milestones, service } = await createMilestoneHierarchyFixture(ctx, projectId, {
      milestonesCount: 2,
      subtasksPerMilestone: 1,
      milestoneBudget: 30,
    });

    const m1 = milestones[0]!;
    const m2 = milestones[1]!;

    service.freeze(rootEpic.id, [m1.subOrchestrator.id, m2.subOrchestrator.id], { agentId: null, revision: null }, 'test-actor');
    service.partitionMilestones(rootEpic.id, [
      { ...m1.partition, budget: 30 },
      { ...m2.partition, budget: 50 },
    ], 'test-actor');

    const m1Sub = m1.subtasks[0]!;

    // Consume executions exclusively under Milestone 1 by inserting runs totalling 30 executions
    for (let i = 0; i < 3; i++) {
      const runId = `run-m1-consume-${i}`;
      rt.db.prepare(`
        INSERT INTO runs (id, project_id, work_item_id, template, phases, state, current_phase_index, execution_count, created_at, updated_at)
        VALUES (?, ?, ?, 'default', '[]', 'completed', 0, 10, ?, ?)
      `).run(runId, projectId, m1Sub.id, new Date().toISOString(), new Date().toISOString());
    }

    // Milestone 1 has spent 3 * 10 = 30 executions; its remaining is now 0
    const m1Remaining = service.remaining(m1.subOrchestrator.id);
    expect(m1Remaining).toBe(0);

    // Milestone 2's budget remains completely isolated and untouched at 50
    const m2SubOrch = rt.workItems.get(m2.subOrchestrator.id);
    expect(m2SubOrch.dynamicContract?.maxExecutions).toBe(50);
    const m2Remaining = service.remaining(m2.subOrchestrator.id);
    expect(m2Remaining).toBe(50);
  });
});

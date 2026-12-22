/**
 * Whole scenarios on an isolated runtime: an API contract migrated from v1 to v2, an epic handed over through three
 * generations, and event ingestion that stays idempotent.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { WorkItem } from '../../../src/workItems.ts';
import {
  createE2ERuntimeContext,
  createDynamicTaskService,
  createContractFixture,
  createConsumerBindingFixture,
  validateContractCompatibility,
  createAccountingSampleFixture,
  type E2ERuntimeContext,
  type LadderState,
} from '../harness.ts';
import { makeRepo } from '../../helpers.ts';

describe('Tier 4: Real-World Enterprise Application Scenarios', () => {
  let ctx: E2ERuntimeContext;
  let repoPath: string;
  let projectId: string;

  beforeEach(async () => {
    ctx = createE2ERuntimeContext();
    repoPath = await makeRepo(ctx.dir);
    const project = await ctx.runtime.projects.register(
      { repoPath, name: 'Enterprise Real World Scenarios' },
      'test-actor',
    );
    projectId = project.id;
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  // -------------------------------------------------------------------------
  // Scenario 2: API Contract Versioning & Migration (v1 -> v2)
  // -------------------------------------------------------------------------
  it('TC-T4-SCEN-02: API Contract Versioning & Migration (v1 -> v2)', () => {
    // V1 API Contract
    const v1Contract = createContractFixture({
      contractId: 'api-checkout',
      version: '1.0.0',
      outputs: [
        { name: 'orderId', type: 'string', required: true, description: 'Order identifier' },
        { name: 'totalAmount', type: 'number', required: true, description: 'Order total amount' },
      ],
    });

    // V2 API Contract: backwards compatible extension
    const v2Contract = createContractFixture({
      contractId: 'api-checkout',
      version: '2.0.0',
      outputs: [
        { name: 'orderId', type: 'string', required: true, description: 'Order identifier' },
        { name: 'totalAmount', type: 'number', required: true, description: 'Order total amount' },
        { name: 'idempotencyKey', type: 'string', required: false, description: 'Client idempotency key' },
        { name: 'currencyCode', type: 'string', required: false, description: 'ISO currency code' },
      ],
    });

    const v1Consumer = createConsumerBindingFixture('api-checkout', '^1.0.0', [
      { inputName: 'order', expectedType: 'string', sourceContractId: 'api-checkout', sourceOutputName: 'orderId' },
      { inputName: 'amt', expectedType: 'number', sourceContractId: 'api-checkout', sourceOutputName: 'totalAmount' },
    ]);

    expect(validateContractCompatibility(v1Consumer, v1Contract).compatible).toBe(true);
    expect(validateContractCompatibility(v1Consumer, v2Contract).compatible).toBe(true);

    // Breaking V3 contract (deleted totalAmount)
    const breakingV3Contract = createContractFixture({
      contractId: 'api-checkout',
      version: '3.0.0',
      outputs: [{ name: 'orderId', type: 'string', required: true, description: 'Order identifier' }],
    });

    const breakingResult = validateContractCompatibility(v1Consumer, breakingV3Contract);
    expect(breakingResult.compatible).toBe(false);
    expect(breakingResult.mismatches.some((m) => m.includes('totalAmount'))).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Scenario 3: Multi-Generational Enterprise Refactoring Epic
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Scenario 7: Microservices Event-Driven Ingestion (SQLite Idempotency)
  // -------------------------------------------------------------------------
  it('TC-T4-SCEN-07: Microservices Event-Driven Ingestion', async () => {
    const service = createDynamicTaskService(ctx.runtime);

    // 1. Create root epic in SQLite
    const rootEpic = ctx.runtime.workItems.create({
      projectId,
      type: 'epic',
      title: 'Microservices Event Ingestion Epic',
      acceptance: [
        'Ingest user signup events idempotently',
        'Ingest order placement events idempotently',
      ],
      runPolicy: { weight: 'heavy' },
    }, 'system-lead');

    ctx.runtime.db.prepare("UPDATE work_items SET template = 'dynamic' WHERE id = ?").run(rootEpic.id);

    // 2. Create planned partition subtask and freeze contract
    const partitionTask = ctx.runtime.workItems.create({
      projectId,
      type: 'task',
      title: 'Partition 0 - Event Ingestion Consumer',
      acceptance: ['Ingest user signup events idempotently'],
      parentId: rootEpic.id,
      template: 'dynamic',
    }, 'system-lead');

    service.freeze(rootEpic.id, [partitionTask.id], { agentId: null, revision: null }, 'system-lead');
    ctx.runtime.db.prepare("UPDATE work_items SET dynamic_contract = json_set(dynamic_contract, '$.reserveLimit', 5) WHERE id = ?").run(rootEpic.id);

    // 3. Ingest Event 1 (EVT-USER-101) -> Creates new reserve task
    const proposal1 = {
      title: 'Event EVT-USER-101: User Signup',
      description: 'Process user signup for user_id=usr_9912',
      servesCriterion: 0,
      weight: 'normal' as const,
    };
    const res1 = service.propose(partitionTask.id, proposal1, 'event-consumer');
    expect(res1.kind).toBe('reserve');
    expect((res1 as any).duplicate).toBeUndefined();

    // 4. Ingest Event 2 (EVT-ORDER-201) -> Creates new reserve task
    const proposal2 = {
      title: 'Event EVT-ORDER-201: Order Placed',
      description: 'Process order placement for order_id=ord_5510',
      servesCriterion: 1,
      weight: 'normal' as const,
    };
    const res2 = service.propose(partitionTask.id, proposal2, 'event-consumer');
    expect(res2.kind).toBe('reserve');

    // 5. Ingest Duplicate Event 1 (EVT-USER-101 retry) -> Deduplicated atomically in SQLite
    const duplicateProposal1 = {
      title: 'Event EVT-USER-101 (Retry): User Signup',
      description: 'Process user signup for user_id=usr_9912',
      servesCriterion: 0,
      weight: 'normal' as const,
    };
    const res1Retry = service.propose(partitionTask.id, duplicateProposal1, 'event-consumer');
    expect(res1Retry.kind).toBe('reserve');
    expect((res1Retry as any).duplicate).toBe(true);
    expect((res1Retry as any).workItemId).toBe((res1 as any).workItemId);

    // 6. Direct SQLite Database Invariant Verification
    // Exactly 3 work items exist under rootEpic (1 planned + 2 unique events; duplicate created no row)
    const childrenInDb = ctx.runtime.workItems.children(rootEpic.id);
    expect(childrenInDb).toHaveLength(3);

    // Verify dynamic state admissions stored in SQLite
    const savedRoot = ctx.runtime.workItems.get(rootEpic.id);
    expect(savedRoot.dynamicState.reserveItemIds).toHaveLength(2);

    // Verify authoritative event log query in SQLite (2 unique proposals resolved)
    const loggedEvents = ctx.runtime.events
      .readAfter({ projectId })
      .filter((e) => e.type === 'dynamic.proposal_resolved');
    expect(loggedEvents.length).toBeGreaterThanOrEqual(2);

    // 7. Test SQLite child duplicate title constraint rejection
    expect(() => {
      ctx.runtime.workItems.create({
        projectId,
        parentId: rootEpic.id,
        type: 'task',
        title: partitionTask.title,
        acceptance: ['Duplicate task title attempt'],
        source: 'agent',
      }, 'agent');
    }).toThrowError(/duplicate|already exists/i);
  });

});

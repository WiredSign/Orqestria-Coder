/**
 * Tier 1 (Feature Coverage): Frozen Interface Contracts (Feature 2)
 * Verifies contract parsing, type normalization, consumer-producer binding, and DAG validation.
 * Complies with AGENTS.md: zero mock noise, pure contract tests, universal mechanisms.
 */
import { describe, it, expect } from 'vitest';
import {
  taskInterfaceContractSchema,
  validateContractCompatibility,
  createTestContract,
  createContractPair,
  createE2ERuntimeContext,
} from '../harness.ts';
import { parsePlan } from '../../../src/workflow/planning.ts';
import { DynamicTaskService } from '../../../src/workflow/dynamicTasks.ts';
import { makeRepo } from '../../helpers.ts';

describe('Feature 2: Frozen Interface Contracts (Tier 1 Feature Coverage)', () => {
  it('TC-T1-F02-01: parses a valid TaskInterfaceContract fixture', () => {
    // Invariant 2.4: Valid contract structure conforming to taskInterfaceContractSchema
    const contract = createTestContract({
      contractId: 'persistence-m1',
      subsystem: 'database',
      version: '1.0.0',
      inputs: [
        {
          name: 'connectionString',
          type: 'string',
          description: 'Database connection URI',
          required: true,
        },
      ],
      outputs: [
        {
          name: 'poolHandle',
          type: 'DbPool',
          description: 'Active database connection pool',
          required: true,
        },
      ],
      sideEffects: ['opens TCP connection to database'],
      invariants: ['poolHandle is connected and verified healthy'],
    });

    const result = taskInterfaceContractSchema.safeParse(contract);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.contractId).toBe('persistence-m1');
      expect(result.data.inputs[0]?.name).toBe('connectionString');
      expect(result.data.outputs[0]?.type).toBe('DbPool');
    }
  });

  it('TC-T1-F02-02: verifies compatibility when producer outputs match consumer inputs exactly', () => {
    // Invariant 2.3: Type soundness on exact match
    const { producer, consumer } = createContractPair({
      producerOutputs: [{ name: 'companyId', type: 'string', description: 'Company UUID', required: true }],
      consumerInputs: [
        {
          name: 'companyId',
          type: 'string',
          description: 'Company identifier',
          required: true,
          sourceTaskKey: 'producer-task',
        },
      ],
    });

    const result = validateContractCompatibility(consumer, producer);
    expect(result.compatible).toBe(true);
    expect(result.mismatches).toEqual([]);
  });

  it('TC-T1-F02-03: binds consumer input to producer output via explicit sourceOutputName', () => {
    // Sourced output mapping when property names differ
    const producer = createTestContract({
      contractId: 'auth-service',
      subsystem: 'auth',
      outputs: [{ name: 'tenant_uuid', type: 'string', description: 'Internal UUID', required: true }],
    });

    const consumer = createTestContract({
      contractId: 'billing-service',
      subsystem: 'billing',
      inputs: [
        {
          name: 'tenantId',
          type: 'string',
          description: 'Tenant ID required for billing',
          required: true,
          sourceTaskKey: 'auth-service',
          sourceOutputName: 'tenant_uuid',
        },
      ],
    });

    const result = validateContractCompatibility(consumer, producer);
    expect(result.compatible).toBe(true);
    expect(result.mismatches).toEqual([]);
  });

  it('TC-T1-F02-04: handles type comparison with normalized whitespace and casing', () => {
    // Invariant 2.3: Type string normalization ignores trivial whitespace/case variations
    const producer = createTestContract({
      contractId: 'metrics-source',
      outputs: [{ name: 'count', type: 'number', description: 'Total requests', required: true }],
    });

    const consumer = createTestContract({
      contractId: 'dashboard-widget',
      inputs: [
        {
          name: 'count',
          type: 'Number ',
          description: 'Request count',
          required: true,
          sourceTaskKey: 'metrics-source',
        },
      ],
    });

    const result = validateContractCompatibility(consumer, producer);
    expect(result.compatible).toBe(true);
    expect(result.mismatches).toEqual([]);
  });

  it('TC-T1-F02-05: accepts any producer output type when consumer specifies top type any or unknown', () => {
    // Invariant 2.3: Top types match any producer output type
    const producer = createTestContract({
      contractId: 'data-source',
      outputs: [
        { name: 'payload', type: 'Record<string, unknown>', description: 'Arbitrary json data', required: true },
        { name: 'metadata', type: 'Array<string>', description: 'Tags', required: true },
      ],
    });

    const consumerAny = createTestContract({
      contractId: 'logger-any',
      inputs: [
        { name: 'payload', type: 'any', description: 'Generic payload', required: true, sourceTaskKey: 'data-source' },
      ],
    });

    const consumerUnknown = createTestContract({
      contractId: 'logger-unknown',
      inputs: [
        {
          name: 'metadata',
          type: 'unknown',
          description: 'Generic meta',
          required: true,
          sourceTaskKey: 'data-source',
        },
      ],
    });

    expect(validateContractCompatibility(consumerAny, producer).compatible).toBe(true);
    expect(validateContractCompatibility(consumerUnknown, producer).compatible).toBe(true);
  });

  it('TC-T1-F02-06: successfully resolves contract-driven topological dependencies via parsePlan', () => {
    // Verifies production planning.ts parsePlan automatically infers dependencies from contracts
    const contractA = createTestContract({
      contractId: 'schema-init',
      subsystem: 'database',
      outputs: [{ name: 'tableReady', type: 'boolean', description: 'Table initialized', required: true }],
    });

    const contractB = createTestContract({
      contractId: 'data-seed',
      subsystem: 'database',
      inputs: [
        {
          name: 'tableReady',
          type: 'boolean',
          description: 'Wait for table',
          required: true,
          sourceTaskKey: 'schema-init',
        },
      ],
      outputs: [{ name: 'rowCount', type: 'number', description: 'Rows inserted', required: true }],
    });

    // Notice: data-seed has dependsOn: [] — the dependency is declared purely via contract.inputs
    const planJson = JSON.stringify({
      items: [
        {
          key: 'data-seed',
          title: 'Seed initial records',
          type: 'task',
          description: 'Seeds reference data',
          acceptance: ['data seeded'],
          dependsOn: [],
          contract: contractB,
        },
        {
          key: 'schema-init',
          title: 'Initialize tables',
          type: 'task',
          description: 'Creates tables',
          acceptance: ['tables exist'],
          dependsOn: [],
          contract: contractA,
        },
      ],
    });

    const parsed = parsePlan(planJson);
    expect('order' in parsed).toBe(true);
    if ('order' in parsed) {
      // Producer 'schema-init' must be topologically sorted before consumer 'data-seed'
      expect(parsed.order).toEqual(['schema-init', 'data-seed']);
      expect(parsed.plan.items.length).toBe(2);
      expect(parsed.plan.items.find((i) => i.key === 'schema-init')?.contract?.contractId).toBe('schema-init');
      expect(parsed.plan.items.find((i) => i.key === 'data-seed')?.contract?.contractId).toBe('data-seed');
    }
  });

  it('TC-T1-F02-07: DynamicTaskService.freeze commits contracts to DynamicContract in SQLite', async () => {
    const ctx = createE2ERuntimeContext();
    try {
      const repoPath = await makeRepo(ctx.dir);
      const project = await ctx.runtime.projects.register({ repoPath, name: 'Contracts E2E Project' }, 'test');

      const root = ctx.runtime.workItems.create(
        {
          projectId: project.id,
          type: 'epic',
          title: 'Root Epic for Contract Freeze',
          acceptance: ['Epic deliverable verified'],
        },
        'test',
      );
      ctx.runtime.db.prepare("UPDATE work_items SET template = 'dynamic' WHERE id = ?").run(root.id);

      const childA = ctx.runtime.workItems.create(
        {
          projectId: project.id,
          type: 'task',
          title: 'Child Task A (Producer)',
          acceptance: ['Producer output ready'],
          parentId: root.id,
          template: 'dynamic',
        },
        'test',
      );

      const childB = ctx.runtime.workItems.create(
        {
          projectId: project.id,
          type: 'task',
          title: 'Child Task B (Consumer)',
          acceptance: ['Consumer processed input'],
          parentId: root.id,
          template: 'dynamic',
        },
        'test',
      );

      const contractA = createTestContract({
        contractId: childA.id,
        subsystem: 'producer-sub',
        outputs: [{ name: 'authToken', type: 'string', description: 'Generated auth token', required: true }],
      });

      const contractB = createTestContract({
        contractId: childB.id,
        subsystem: 'consumer-sub',
        inputs: [
          {
            name: 'authToken',
            type: 'string',
            description: 'Token from producer',
            required: true,
            sourceTaskKey: childA.id,
          },
        ],
      });

      const service = new DynamicTaskService({
        db: ctx.runtime.db,
        events: ctx.runtime.events,
        projects: ctx.runtime.projects,
        workItems: ctx.runtime.workItems,
        workflows: ctx.runtime.workflows,
        dynamicWorkflow: ctx.runtime.dynamicWorkflow,
        roadmap: ctx.runtime.roadmap,
        roadmapClassification: ctx.runtime.roadmapClassification,
      });

      service.freeze(
        root.id,
        [childA.id, childB.id],
        { agentId: null, revision: null },
        'test',
        [contractA, contractB],
      );

      const freshRoot = ctx.runtime.workItems.get(root.id);
      expect(freshRoot.dynamicContract).toBeDefined();
      expect(freshRoot.dynamicContract?.frozenContracts).toBeDefined();

      const frozen = freshRoot.dynamicContract!.frozenContracts!;
      expect(Object.keys(frozen)).toHaveLength(2);
      expect(frozen[childA.id]?.contractId).toBe(childA.id);
      expect(frozen[childB.id]?.contractId).toBe(childB.id);

      const freshChildA = ctx.runtime.workItems.get(childA.id);
      const freshChildB = ctx.runtime.workItems.get(childB.id);
      expect(freshChildA.dynamicContract).toBeDefined();
      expect(freshChildB.dynamicContract).toBeDefined();
      expect(freshChildA.dynamicContract?.rootItemId).toBe(root.id);
      expect(freshChildB.dynamicContract?.rootItemId).toBe(root.id);
    } finally {
      ctx.cleanup();
    }
  });
});

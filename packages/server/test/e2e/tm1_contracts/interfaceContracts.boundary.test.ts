/**
 * Tier 2 (Boundary & Corner Cases): Frozen Interface Contracts (Feature 2)
 * Verifies schema boundary limits, type mismatches, missing outputs, circular DAGs, and undeclared dependencies.
 * Complies with AGENTS.md: zero mock noise, pure contract tests, universal mechanisms.
 */
import { describe, it, expect } from 'vitest';
import {
  taskInterfaceContractSchema,
  validateContractCompatibility,
  createTestContract,
  createE2ERuntimeContext,
} from '../harness.ts';
import { parsePlan } from '../../../src/workflow/planning.ts';
import { DynamicTaskService } from '../../../src/workflow/dynamicTasks.ts';
import { DomainError } from '../../../src/errors.ts';
import { makeRepo } from '../../helpers.ts';

describe('Feature 2: Frozen Interface Contracts (Tier 2 Boundary & Corner Cases)', () => {
  it('TC-T2-F02-01: rejects non-semver version strings in TaskInterfaceContract', () => {
    // Invariant 2.4: Version must be strict semantic versioning (X.Y.Z)
    const invalidVersions = ['v1.0.0', '1.0', 'latest', '1.0.0.0', 'beta-1', ''];

    for (const ver of invalidVersions) {
      const contract = createTestContract({ version: ver });
      const result = taskInterfaceContractSchema.safeParse(contract);
      expect(result.success).toBe(false);
    }
  });

  it('TC-T2-F02-02: rejects blank or whitespace-only contractId and subsystem', () => {
    // Identity fields must be non-empty after trim
    const blankId = createTestContract({ contractId: '   ' });
    expect(taskInterfaceContractSchema.safeParse(blankId).success).toBe(false);

    const blankSubsystem = createTestContract({ subsystem: '' });
    expect(taskInterfaceContractSchema.safeParse(blankSubsystem).success).toBe(false);
  });

  it('TC-T2-F02-03: reports incompatibility when consumer requires an output that producer does not declare', () => {
    // Invariant 2.3: Type safety mismatch on missing producer output
    const producer = createTestContract({
      contractId: 'producer-node',
      outputs: [{ name: 'actualOutput', type: 'string', description: 'Provided output', required: true }],
    });

    const consumer = createTestContract({
      contractId: 'consumer-node',
      inputs: [
        {
          name: 'missingOutput',
          type: 'string',
          description: 'Required but not provided',
          required: true,
          sourceTaskKey: 'producer-node',
        },
      ],
    });

    const result = validateContractCompatibility(consumer, producer);
    expect(result.compatible).toBe(false);
    expect(result.mismatches.length).toBeGreaterThan(0);
    expect(result.mismatches[0]).toContain("has no matching output 'missingOutput'");
  });

  it('TC-T2-F02-04: flags incompatible types between consumer input and producer output', () => {
    // Invariant 2.3: Incompatible primitive types (e.g. number vs string)
    const producer = createTestContract({
      contractId: 'producer-node',
      outputs: [{ name: 'userId', type: 'string', description: 'UUID string', required: true }],
    });

    const consumer = createTestContract({
      contractId: 'consumer-node',
      inputs: [
        {
          name: 'userId',
          type: 'number',
          description: 'Integer ID expected',
          required: true,
          sourceTaskKey: 'producer-node',
        },
      ],
    });

    const result = validateContractCompatibility(consumer, producer);
    expect(result.compatible).toBe(false);
    expect(result.mismatches.length).toBeGreaterThan(0);
    expect(result.mismatches[0]).toMatch(/type mismatch/i);
  });

  it('TC-T2-F02-05: accepts missing producer output when consumer input is optional with defaultValue', () => {
    // Robustness: Optional parameters do not break compatibility if output is absent
    const producer = createTestContract({
      contractId: 'service-a',
      outputs: [],
    });

    const consumer = createTestContract({
      contractId: 'service-b',
      inputs: [
        {
          name: 'retryCount',
          type: 'number',
          description: 'Optional retry count',
          required: false,
          defaultValue: '3',
          sourceTaskKey: 'service-a',
        },
      ],
    });

    const result = validateContractCompatibility(consumer, producer);
    expect(result.compatible).toBe(true);
    expect(result.mismatches).toEqual([]);

    // Counter-case: when required is true and defaultValue is omitted, missing output MUST fail
    const consumerRequired = createTestContract({
      contractId: 'service-c',
      inputs: [
        {
          name: 'retryCount',
          type: 'number',
          description: 'Required retry count',
          required: true,
          sourceTaskKey: 'service-a',
        },
      ],
    });
    const resultRequired = validateContractCompatibility(consumerRequired, producer);
    expect(resultRequired.compatible).toBe(false);
    expect(resultRequired.mismatches.length).toBeGreaterThan(0);
    expect(resultRequired.mismatches[0]).toContain("has no matching output 'retryCount'");
  });

  it('TC-T2-F02-06: rejects plan and rolls back transaction when consumer references nonexistent producer', async () => {
    // 1. Production parsePlan rejects unknown sourceTaskKey
    const planJson = JSON.stringify({
      items: [
        {
          key: 'service-api',
          title: 'API Service',
          type: 'task',
          description: 'Consumes missing service',
          acceptance: ['api running'],
          dependsOn: [],
          contract: {
            contractId: 'service-api',
            subsystem: 'api',
            version: '1.0.0',
            inputs: [
              {
                name: 'authToken',
                type: 'string',
                description: 'Auth token from ghost service',
                required: true,
                sourceTaskKey: 'nonexistent-auth-service',
              },
            ],
            outputs: [],
            sideEffects: [],
            invariants: [],
          },
        },
      ],
    });

    const parsed = parsePlan(planJson);
    expect('error' in parsed).toBe(true);
    if ('error' in parsed) {
      expect(parsed.error).toContain('service-api depends on unknown key nonexistent-auth-service');
    }

    // 2. Production DynamicTaskService.freeze rolls back transaction when producer is missing
    const ctx = createE2ERuntimeContext();
    try {
      const repoPath = await makeRepo(ctx.dir);
      const project = await ctx.runtime.projects.register({ repoPath, name: 'Freeze Rollback Project' }, 'test');

      const root = ctx.runtime.workItems.create(
        { projectId: project.id, type: 'epic', title: 'Root Epic', acceptance: ['Done'] },
        'test',
      );
      ctx.runtime.db.prepare("UPDATE work_items SET template = 'dynamic' WHERE id = ?").run(root.id);

      const child = ctx.runtime.workItems.create(
        { projectId: project.id, type: 'task', title: 'Child Task', acceptance: ['Done'], parentId: root.id, template: 'dynamic' },
        'test',
      );

      const consumerContract = createTestContract({
        contractId: child.id,
        inputs: [
          {
            name: 'missingInput',
            type: 'string',
            description: 'Missing input',
            required: true,
            sourceTaskKey: 'unregistered-producer-id',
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

      expect(() =>
        service.freeze(root.id, [child.id], { agentId: null, revision: null }, 'test', [consumerContract]),
      ).toThrow(DomainError);

      // Verify transaction rolled back: root.dynamicContract remains null
      const freshRoot = ctx.runtime.workItems.get(root.id);
      expect(freshRoot.dynamicContract).toBeNull();
    } finally {
      ctx.cleanup();
    }
  });

  it('TC-T2-F02-07: Kahn algorithm detects and rejects circular dependencies created strictly by contract inputs', () => {
    // Invariant 2.5: Acyclic data-flow graph requirement isolated from explicit dependsOn
    const planJson = JSON.stringify({
      items: [
        {
          key: 'task-1',
          title: 'Task 1',
          type: 'task',
          description: 'Requires task-2 via contract',
          acceptance: ['done'],
          dependsOn: [], // Isolated: no explicit dependsOn cycle
          contract: {
            contractId: 'task-1',
            subsystem: 'cycle',
            version: '1.0.0',
            inputs: [
              {
                name: 'dataFrom2',
                type: 'string',
                description: 'Input from 2',
                required: true,
                sourceTaskKey: 'task-2',
              },
            ],
            outputs: [{ name: 'dataFrom1', type: 'string', description: 'Output to 2', required: true }],
            sideEffects: [],
            invariants: [],
          },
        },
        {
          key: 'task-2',
          title: 'Task 2',
          type: 'task',
          description: 'Requires task-1 via contract',
          acceptance: ['done'],
          dependsOn: [], // Isolated: no explicit dependsOn cycle
          contract: {
            contractId: 'task-2',
            subsystem: 'cycle',
            version: '1.0.0',
            inputs: [
              {
                name: 'dataFrom1',
                type: 'string',
                description: 'Input from 1',
                required: true,
                sourceTaskKey: 'task-1',
              },
            ],
            outputs: [{ name: 'dataFrom2', type: 'string', description: 'Output to 1', required: true }],
            sideEffects: [],
            invariants: [],
          },
        },
      ],
    });

    const parsed = parsePlan(planJson);
    expect('error' in parsed).toBe(true);
    if ('error' in parsed) {
      expect(parsed.error).toMatch(/cycle/);
    }
  });

  it('TC-T2-F02-08: rejects contract exceeding upper bound of 50 inputs', () => {
    // Bound check: max 50 inputs
    const inputs = Array.from({ length: 51 }, (_, i) => ({
      name: `param_${i}`,
      type: 'string',
      description: `Input parameter #${i}`,
      required: true,
    }));

    const oversized = createTestContract({ inputs });
    const result = taskInterfaceContractSchema.safeParse(oversized);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.includes('inputs'))).toBe(true);
    }
  });

  it('TC-T2-F02-09: rejects contract exceeding upper bound of 50 outputs', () => {
    // Bound check: max 50 outputs
    const outputs = Array.from({ length: 51 }, (_, i) => ({
      name: `out_${i}`,
      type: 'string',
      description: `Output descriptor #${i}`,
      required: true,
    }));

    const oversized = createTestContract({ outputs });
    const result = taskInterfaceContractSchema.safeParse(oversized);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.includes('outputs'))).toBe(true);
    }
  });

  it('TC-T2-F02-10: rejects contract exceeding upper bound of 20 sideEffects or invariants', () => {
    // Bound check: max 20 sideEffects and max 20 invariants
    const effects = Array.from({ length: 21 }, (_, i) => `side-effect-${i}`);
    const badEffects = createTestContract({ sideEffects: effects });
    expect(taskInterfaceContractSchema.safeParse(badEffects).success).toBe(false);

    const invariants = Array.from({ length: 21 }, (_, i) => `invariant-${i}`);
    const badInvariants = createTestContract({ invariants });
    expect(taskInterfaceContractSchema.safeParse(badInvariants).success).toBe(false);
  });

  it('TC-T2-F02-08: DynamicTaskService.freeze handles prototype pollution injection attempt safely without crashing', async () => {
    const ctx = createE2ERuntimeContext();
    try {
      const repoPath = await makeRepo(ctx.dir);
      const project = await ctx.runtime.projects.register({ repoPath, name: 'Proto Pollution Boundary Project' }, 'test');

      const root = ctx.runtime.workItems.create(
        { projectId: project.id, type: 'epic', title: 'Root Epic', acceptance: ['Done'] },
        'test',
      );
      ctx.runtime.db.prepare("UPDATE work_items SET template = 'dynamic' WHERE id = ?").run(root.id);

      const child = ctx.runtime.workItems.create(
        { projectId: project.id, type: 'task', title: 'Child Task', acceptance: ['Done'], parentId: root.id, template: 'dynamic' },
        'test',
      );

      const validContract = createTestContract({
        contractId: child.id,
        outputs: [{ name: 'outVal', type: 'string', description: 'Sample output', required: true }],
      });

      // Construct a payload containing an own '__proto__' property
      const evilPayload: Record<string, any> = JSON.parse(
        JSON.stringify({
          __proto__: { polluted: 'pwned' },
          [child.id]: validContract,
        }),
      );
      Object.defineProperty(evilPayload, '__proto__', {
        value: { polluted: 'pwned' },
        enumerable: true,
        configurable: true,
        writable: true,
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

      // Must not throw TypeError: consumer.inputs is not iterable or any unhandled crash
      expect(() =>
        service.freeze(root.id, [child.id], { agentId: null, revision: null }, 'test', evilPayload),
      ).not.toThrow();

      // Verify Object.prototype was NOT polluted
      expect((Object.prototype as any).polluted).toBeUndefined();

      // Verify valid contracts were persisted properly and __proto__ was filtered out
      const freshRoot = ctx.runtime.workItems.get(root.id);
      expect(freshRoot.dynamicContract).toBeDefined();
      expect(freshRoot.dynamicContract?.frozenContracts).toBeDefined();
      const frozen = freshRoot.dynamicContract!.frozenContracts!;
      expect(frozen[child.id]?.contractId).toBe(child.id);
      expect(Object.prototype.hasOwnProperty.call(frozen, '__proto__')).toBe(false);
      expect((frozen as any)['__proto__']?.polluted).toBeUndefined();
    } finally {
      delete (Object.prototype as any).polluted;
      ctx.cleanup();
    }
  });
});

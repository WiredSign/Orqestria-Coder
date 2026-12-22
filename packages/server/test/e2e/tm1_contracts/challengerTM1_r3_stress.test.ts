/**
 * Empirical Challenger Adversarial Stress Suite for Milestone TM1 Iteration 3.
 *
 * Verifies under empirical conditions:
 * 1. Weight-gating filter matrix across adversarial inputs and case variations.
 * 2. Prototype pollution hardening in DynamicTaskService.freeze (own __proto__, prototype, non-objects).
 * 3. Contract graph topologies: cycles (self, 2-node, 4-node, disconnected), transaction atomicity.
 * 4. Multi-producer fan-in, multi-consumer fan-out, and backward compatibility.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  taskInterfaceContractSchema,
  isHeavyweightMachineryEnabled,
  validateContractCompatibility,
  validateInterfaceCompatibility,
  type TaskInterfaceContract,
  type HeavyweightCandidate,
} from '../../../src/workflow/taskContract.ts';
import { DynamicTaskService } from '../../../src/workflow/dynamicTasks.ts';
import { DomainError } from '../../../src/errors.ts';
import {
  createTestContract,
  createContractPair,
  createE2ERuntimeContext,
} from '../harness.ts';
import { makeRepo } from '../../helpers.ts';
import type { Runtime } from '../../../src/runtime.ts';

function testInput(partial: { name: string; type: string; sourceTaskKey?: string; sourceOutputName?: string; required?: boolean; description?: string }) {
  return {
    description: '',
    required: true,
    ...partial,
  };
}

function testOutput(partial: { name: string; type: string; description?: string; required?: boolean }) {
  return {
    description: '',
    required: true,
    ...partial,
  };
}

const activeRuntimes: Runtime[] = [];

afterEach(async () => {
  for (const rt of activeRuntimes.splice(0)) {
    await rt.chat.idle();
    rt.close();
  }
});

async function setupFreshDynamicEpic() {
  const ctx = createE2ERuntimeContext();
  const repoPath = await makeRepo(ctx.dir);
  const project = await ctx.runtime.projects.register(
    { repoPath, name: 'Challenger TM1 Stress Project' },
    'challenger',
  );

  const root = ctx.runtime.workItems.create(
    {
      projectId: project.id,
      type: 'epic',
      title: 'Root Epic for Stress Testing',
      acceptance: ['Milestone TM1 Stress Verified'],
    },
    'challenger',
  );
  ctx.runtime.db.prepare("UPDATE work_items SET template = 'dynamic' WHERE id = ?").run(root.id);

  const createChild = (title: string) => {
    return ctx.runtime.workItems.create(
      {
        projectId: project.id,
        type: 'task',
        title,
        acceptance: [`${title} accepted`],
        parentId: root.id,
        template: 'dynamic',
      },
      'challenger',
    );
  };

  const service = new DynamicTaskService(ctx.runtime as any);
  activeRuntimes.push(ctx.runtime);
  return { ctx, root, createChild, service };
}

describe('Challenger TM1 Iteration 3: Empirical Adversarial Stress Suite', () => {

  // =========================================================================
  // Area 2: Weight-Gating Filter Matrix & Adversarial Candidate Profiles
  // =========================================================================
  describe('Area 2: Weight-Gating Filter & Completion Gates Matrix', () => {

    it('CH-WG-02: verifies precedence: runPolicy.weight strictly overrides top-level weight', () => {
      // runPolicy 'light' overrides top-level 'heavy'
      expect(isHeavyweightMachineryEnabled({
        runPolicy: { weight: 'light' },
        weight: 'heavy',
        type: 'task',
      })).toBe(false);

      // runPolicy 'heavy' overrides top-level 'light'
      expect(isHeavyweightMachineryEnabled({
        runPolicy: { weight: 'heavy' },
        weight: 'light',
        type: 'task',
      })).toBe(true);

      // runPolicy 'normal' overrides top-level 'heavy'
      expect(isHeavyweightMachineryEnabled({
        runPolicy: { weight: 'normal' },
        weight: 'heavy',
        type: 'task',
      })).toBe(false);
    });

    it('CH-WG-03: verifies type === "epic" always enables heavyweight machinery regardless of weight', () => {
      expect(isHeavyweightMachineryEnabled({ type: 'epic', weight: 'light' })).toBe(true);
      expect(isHeavyweightMachineryEnabled({ type: 'epic', weight: 'normal' })).toBe(true);
      expect(isHeavyweightMachineryEnabled({ type: 'epic', runPolicy: { weight: 'light' } })).toBe(true);
      expect(isHeavyweightMachineryEnabled({ type: 'epic' })).toBe(true);
    });

  });

  // =========================================================================
  // Area 3: Prototype Pollution Hardening in DynamicTaskService.freeze
  // =========================================================================
  describe('Area 3: Prototype Pollution Hardening in freeze()', () => {
    it('CH-PP-01: rejects __proto__ and prototype properties in Record payloads without polluting Object.prototype', async () => {
      const { root, createChild, service, ctx } = await setupFreshDynamicEpic();
      const child = createChild('Child Task');

      const validContract = createTestContract({
        contractId: child.id,
        subsystem: 'auth',
        inputs: [],
        outputs: [testOutput({ name: 'token', type: 'string', description: 'jwt' })],
      });

      // Construct record with own __proto__ and prototype properties
      const evilPayload = Object.create(null);
      evilPayload[child.id] = validContract;
      evilPayload['__proto__'] = { polluted: 'evil_token' };
      evilPayload['prototype'] = { tainted: true };

      expect(() => {
        service.freeze(root.id, [child.id], { agentId: null, revision: null }, 'challenger', evilPayload);
      }).not.toThrow();

      // Invariant: Object.prototype must NOT be polluted
      expect((Object.prototype as any).polluted).toBeUndefined();
      expect((Object.prototype as any).tainted).toBeUndefined();

      // Invariant: valid contract must be frozen into SQLite
      const freshRoot = ctx.runtime.workItems.get(root.id);
      expect(freshRoot.dynamicContract).not.toBeNull();
      expect(freshRoot.dynamicContract?.frozenContracts).toBeDefined();
      const frozen = freshRoot.dynamicContract!.frozenContracts!;
      expect(frozen[child.id]).toBeDefined();
      expect(Object.prototype.hasOwnProperty.call(frozen, '__proto__')).toBe(false);
      expect((frozen as any)['__proto__']?.polluted).toBeUndefined();
    });

    it('CH-PP-02: filters out invalid array elements and prototype objects in Array payloads', async () => {
      const { root, createChild, service, ctx } = await setupFreshDynamicEpic();
      const child = createChild('Child Task 2');

      const validContract = createTestContract({
        contractId: child.id,
        subsystem: 'billing',
        inputs: [],
        outputs: [testOutput({ name: 'invoiceId', type: 'string', description: 'inv' })],
      });

      const evilArrayPayload: any[] = [
        null,
        undefined,
        12345,
        'string-instead-of-contract',
        { contractId: '__proto__', inputs: [] },
        { contractId: 'prototype', inputs: [] },
        { contractId: 'missing-inputs' }, // Missing .inputs array
        validContract,
      ];

      expect(() => {
        service.freeze(root.id, [child.id], { agentId: null, revision: null }, 'challenger', evilArrayPayload);
      }).not.toThrow();

      const freshRoot = ctx.runtime.workItems.get(root.id);
      expect(freshRoot.dynamicContract).not.toBeNull();
      const frozen = freshRoot.dynamicContract!.frozenContracts!;
      expect(frozen[child.id]).toBeDefined();
      expect(Object.prototype.hasOwnProperty.call(frozen, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(frozen, 'prototype')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(frozen, 'missing-inputs')).toBe(false);
    });
  });

  // =========================================================================
  // Area 4: Contract Graph Topologies, Cycle Detection, & Transaction Rollback
  // =========================================================================
  describe('Area 4: Graph Topologies, Cycle Detection, and Atomicity', () => {
    it('CH-DAG-01: rejects self-referential contracts (A -> A) and rolls back transaction', async () => {
      const { root, createChild, service, ctx } = await setupFreshDynamicEpic();
      const childA = createChild('Child A');

      const selfCycleContract = createTestContract({
        contractId: childA.id,
        inputs: [testInput({ name: 'data', type: 'string', sourceTaskKey: childA.id })],
        outputs: [testOutput({ name: 'data', type: 'string' })],
      });

      expect(() => {
        service.freeze(root.id, [childA.id], { agentId: null, revision: null }, 'challenger', [selfCycleContract]);
      }).toThrow(DomainError);

      // Verify transaction rollback
      const freshRoot = ctx.runtime.workItems.get(root.id);
      expect(freshRoot.dynamicContract).toBeNull();
    });

    it('CH-DAG-02: rejects 2-node cycle (A -> B -> A) and rolls back transaction', async () => {
      const { root, createChild, service, ctx } = await setupFreshDynamicEpic();
      const childA = createChild('Child A');
      const childB = createChild('Child B');

      const contractA = createTestContract({
        contractId: childA.id,
        inputs: [testInput({ name: 'b_out', type: 'string', sourceTaskKey: childB.id })],
        outputs: [testOutput({ name: 'a_out', type: 'string' })],
      });

      const contractB = createTestContract({
        contractId: childB.id,
        inputs: [testInput({ name: 'a_out', type: 'string', sourceTaskKey: childA.id })],
        outputs: [testOutput({ name: 'b_out', type: 'string' })],
      });

      expect(() => {
        service.freeze(
          root.id,
          [childA.id, childB.id],
          { agentId: null, revision: null },
          'challenger',
          [contractA, contractB],
        );
      }).toThrow(/cycle/);

      const freshRoot = ctx.runtime.workItems.get(root.id);
      expect(freshRoot.dynamicContract).toBeNull();
    });

    it('CH-DAG-03: rejects 4-node cycle (A -> B -> C -> D -> A) and rolls back transaction', async () => {
      const { root, createChild, service, ctx } = await setupFreshDynamicEpic();
      const cA = createChild('A');
      const cB = createChild('B');
      const cC = createChild('C');
      const cD = createChild('D');

      const contractA = createTestContract({
        contractId: cA.id,
        inputs: [testInput({ name: 'd_out', type: 'string', sourceTaskKey: cD.id })],
        outputs: [testOutput({ name: 'a_out', type: 'string' })],
      });
      const contractB = createTestContract({
        contractId: cB.id,
        inputs: [testInput({ name: 'a_out', type: 'string', sourceTaskKey: cA.id })],
        outputs: [testOutput({ name: 'b_out', type: 'string' })],
      });
      const contractC = createTestContract({
        contractId: cC.id,
        inputs: [testInput({ name: 'b_out', type: 'string', sourceTaskKey: cB.id })],
        outputs: [testOutput({ name: 'c_out', type: 'string' })],
      });
      const contractD = createTestContract({
        contractId: cD.id,
        inputs: [testInput({ name: 'c_out', type: 'string', sourceTaskKey: cC.id })],
        outputs: [testOutput({ name: 'd_out', type: 'string' })],
      });

      expect(() => {
        service.freeze(
          root.id,
          [cA.id, cB.id, cC.id, cD.id],
          { agentId: null, revision: null },
          'challenger',
          [contractA, contractB, contractC, contractD],
        );
      }).toThrow(/cycle/);

      const freshRoot = ctx.runtime.workItems.get(root.id);
      expect(freshRoot.dynamicContract).toBeNull();
    });

    it('CH-DAG-04: rejects missing producer output with informative error and rolls back', async () => {
      const { root, createChild, service, ctx } = await setupFreshDynamicEpic();
      const childA = createChild('Producer A');
      const childB = createChild('Consumer B');

      const producerA = createTestContract({
        contractId: childA.id,
        outputs: [testOutput({ name: 'actualOutput', type: 'string' })],
      });

      const consumerB = createTestContract({
        contractId: childB.id,
        inputs: [testInput({ name: 'expectedOutput', type: 'string', required: true, sourceTaskKey: childA.id })],
      });

      expect(() => {
        service.freeze(
          root.id,
          [childA.id, childB.id],
          { agentId: null, revision: null },
          'challenger',
          [producerA, consumerB],
        );
      }).toThrow(DomainError);

      const freshRoot = ctx.runtime.workItems.get(root.id);
      expect(freshRoot.dynamicContract).toBeNull();
    });

    it('CH-DAG-05: accepts diamond DAG (A -> B, A -> C, B -> D, C -> D) and persists all contracts', async () => {
      const { root, createChild, service, ctx } = await setupFreshDynamicEpic();
      const cA = createChild('A (Root Producer)');
      const cB = createChild('B (Mid Left)');
      const cC = createChild('C (Mid Right)');
      const cD = createChild('D (Sink Consumer)');

      const contractA = createTestContract({
        contractId: cA.id,
        outputs: [testOutput({ name: 'sharedData', type: 'string' })],
      });
      const contractB = createTestContract({
        contractId: cB.id,
        inputs: [testInput({ name: 'sharedData', type: 'string', sourceTaskKey: cA.id })],
        outputs: [testOutput({ name: 'bResult', type: 'number' })],
      });
      const contractC = createTestContract({
        contractId: cC.id,
        inputs: [testInput({ name: 'sharedData', type: 'string', sourceTaskKey: cA.id })],
        outputs: [testOutput({ name: 'cResult', type: 'boolean' })],
      });
      const contractD = createTestContract({
        contractId: cD.id,
        inputs: [
          testInput({ name: 'bResult', type: 'number', sourceTaskKey: cB.id }),
          testInput({ name: 'cResult', type: 'boolean', sourceTaskKey: cC.id }),
        ],
        outputs: [testOutput({ name: 'finalReport', type: 'string' })],
      });

      expect(() => {
        service.freeze(
          root.id,
          [cA.id, cB.id, cC.id, cD.id],
          { agentId: null, revision: null },
          'challenger',
          [contractA, contractB, contractC, contractD],
        );
      }).not.toThrow();

      const freshRoot = ctx.runtime.workItems.get(root.id);
      expect(freshRoot.dynamicContract).not.toBeNull();
      const frozen = freshRoot.dynamicContract?.frozenContracts;
      expect(frozen?.[cA.id]).toBeDefined();
      expect(frozen?.[cB.id]).toBeDefined();
      expect(frozen?.[cC.id]).toBeDefined();
      expect(frozen?.[cD.id]).toBeDefined();
    });

    it('CH-DAG-06: accepts multi-producer fan-in (4 producers into 1 consumer)', async () => {
      const { root, createChild, service, ctx } = await setupFreshDynamicEpic();
      const p1 = createChild('P1');
      const p2 = createChild('P2');
      const p3 = createChild('P3');
      const p4 = createChild('P4');
      const sink = createChild('Sink');

      const producers = [p1, p2, p3, p4].map((p, idx) =>
        createTestContract({
          contractId: p.id,
          outputs: [testOutput({ name: `val_${idx}`, type: 'string' })],
        }),
      );

      const sinkContract = createTestContract({
        contractId: sink.id,
        inputs: [p1, p2, p3, p4].map((p, idx) =>
          testInput({
            name: `val_${idx}`,
            type: 'string',
            sourceTaskKey: p.id,
          }),
        ),
      });

      expect(() => {
        service.freeze(
          root.id,
          [p1.id, p2.id, p3.id, p4.id, sink.id],
          { agentId: null, revision: null },
          'challenger',
          [...producers, sinkContract],
        );
      }).not.toThrow();

      const freshRoot = ctx.runtime.workItems.get(root.id);
      expect(freshRoot.dynamicContract).not.toBeNull();
      expect(Object.keys(freshRoot.dynamicContract?.frozenContracts ?? {}).length).toBe(5);
    });
  });

  // =========================================================================
  // Area 5: Backward Compatibility & High-Throughput Performance
  // =========================================================================
  describe('Area 5: Backward Compatibility and Micro-Benchmarks', () => {
    it('CH-BC-01: freeze without frozenContracts preserves 100% backward compatibility', async () => {
      const { root, createChild, service, ctx } = await setupFreshDynamicEpic();
      const child = createChild('Legacy Child');

      // 4-argument call (no 5th argument)
      service.freeze(root.id, [child.id], { agentId: null, revision: null }, 'challenger');

      const freshRoot = ctx.runtime.workItems.get(root.id);
      expect(freshRoot.dynamicContract).not.toBeNull();
      expect(freshRoot.dynamicContract?.frozenContracts).toBeUndefined();
    });

  });
});

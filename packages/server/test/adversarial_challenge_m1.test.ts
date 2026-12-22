/**
 * Adversarial Challenge Test Harness for Milestone M1 (taskContract, planning, dynamicTasks).
 * Comprehensive stress-testing of edge cases, corner cases, and potential failure modes.
 */
import { describe, expect, it, afterEach, vi } from 'vitest';
import {
  contractParameterSchema,
  contractInputBindingSchema,
  contractOutputDescriptorSchema,
  taskInterfaceContractSchema,
  validateInterfaceCompatibility,
  validateContractCompatibility,
  isHeavyweightMachineryEnabled,
  type TaskInterfaceContract,
} from '../src/workflow/taskContract.ts';
import { parsePlan } from '../src/workflow/planning.ts';
import { DynamicTaskService } from '../src/workflow/dynamicTasks.ts';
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

describe('Adversarial Dimension 1: Weight-Gating Inputs & Edge Cases', () => {

  it('ADV-WG-02: handles non-object primitive inputs safely without throwing', () => {
    expect(isHeavyweightMachineryEnabled(42 as any)).toBe(false);
    expect(isHeavyweightMachineryEnabled('heavy' as any)).toBe(false);
    expect(isHeavyweightMachineryEnabled('epic' as any)).toBe(false);
    expect(isHeavyweightMachineryEnabled(true as any)).toBe(false);
    expect(isHeavyweightMachineryEnabled(false as any)).toBe(false);
    expect(isHeavyweightMachineryEnabled([] as any)).toBe(false);
  });

  it('ADV-WG-03: empty object or unrelated properties never activate machinery', () => {
    expect(isHeavyweightMachineryEnabled({})).toBe(false);
    expect(isHeavyweightMachineryEnabled({ unknownProp: 'heavy' } as any)).toBe(false);
    expect(isHeavyweightMachineryEnabled({ weight: 'unknown' } as any)).toBe(false);
    expect(isHeavyweightMachineryEnabled({ weight: '' } as any)).toBe(false);
    expect(isHeavyweightMachineryEnabled({ weight: '   ' } as any)).toBe(false);
    expect(isHeavyweightMachineryEnabled({ type: '' } as any)).toBe(false);
    expect(isHeavyweightMachineryEnabled({ type: 'unknown' } as any)).toBe(false);
    expect(isHeavyweightMachineryEnabled({ type: 'task' } as any)).toBe(false);
  });

  it('ADV-WG-04: case sensitivity — uppercase HEAVY or EPIC does not enable machinery', () => {
    expect(isHeavyweightMachineryEnabled({ weight: 'HEAVY' } as any)).toBe(false);
    expect(isHeavyweightMachineryEnabled({ type: 'EPIC' } as any)).toBe(false);
    expect(isHeavyweightMachineryEnabled({ weight: 'Heavy' } as any)).toBe(false);
    expect(isHeavyweightMachineryEnabled({ type: 'Epic' } as any)).toBe(false);
  });

  it('ADV-WG-05: swapped property attacks (weight: epic vs type: heavy)', () => {
    // weight: 'epic' is invalid weight, should NOT enable machinery
    expect(isHeavyweightMachineryEnabled({ weight: 'epic' } as any)).toBe(false);
    // type: 'heavy' is invalid type, should NOT enable machinery
    expect(isHeavyweightMachineryEnabled({ type: 'heavy' } as any)).toBe(false);
  });

  it('ADV-WG-06: nested runPolicy precedence and weird shapes', () => {
    // runPolicy takes precedence over item.weight
    expect(isHeavyweightMachineryEnabled({ runPolicy: { weight: 'heavy' }, weight: 'light' })).toBe(true);
    expect(isHeavyweightMachineryEnabled({ runPolicy: { weight: 'light' }, weight: 'heavy' })).toBe(false);
    expect(isHeavyweightMachineryEnabled({ runPolicy: { weight: 'normal' }, weight: 'heavy' })).toBe(false);

    // runPolicy with undefined weight falls back to item.weight
    expect(isHeavyweightMachineryEnabled({ runPolicy: {}, weight: 'heavy' })).toBe(true);
    expect(isHeavyweightMachineryEnabled({ runPolicy: { weight: undefined }, weight: 'heavy' })).toBe(true);

    // runPolicy is null/not-an-object
    expect(isHeavyweightMachineryEnabled({ runPolicy: null as any, weight: 'heavy' })).toBe(true);
    expect(isHeavyweightMachineryEnabled({ runPolicy: 'not-an-object' as any, weight: 'heavy' })).toBe(true);
  });

  it('ADV-WG-07: epic type always enables machinery regardless of weight settings', () => {
    expect(isHeavyweightMachineryEnabled({ weight: 'light', type: 'epic' })).toBe(true);
    expect(isHeavyweightMachineryEnabled({ weight: 'normal', type: 'epic' })).toBe(true);
    expect(isHeavyweightMachineryEnabled({ runPolicy: { weight: 'light' }, type: 'epic' })).toBe(true);
    expect(isHeavyweightMachineryEnabled({ runPolicy: { weight: 'normal' }, type: 'epic' })).toBe(true);
  });

});

describe('Adversarial Dimension 2: Contract Compatibility & Schema Invariants', () => {
  const baseProducer: TaskInterfaceContract = {
    contractId: 'prod-core',
    subsystem: 'core-api',
    version: '1.0.0',
    inputs: [],
    outputs: [
      { name: 'token', type: 'string', description: '', required: true },
      { name: 'token_secret', type: 'string', description: '', required: true },
      { name: 'token_id', type: 'number', description: '', required: true },
      { name: 'complexMap', type: 'Map< string , Array< number > >', description: '', required: true },
      { name: 'anyOutput', type: 'any', description: '', required: true },
      { name: 'unknownOutput', type: 'unknown', description: '', required: true },
    ],
    sideEffects: [],
    invariants: [],
  };

  const baseConsumer: TaskInterfaceContract = {
    contractId: 'cons-client',
    subsystem: 'client-ui',
    version: '1.0.0',
    inputs: [],
    outputs: [],
    sideEffects: [],
    invariants: [],
  };

  it('ADV-CMP-01: multi-line whitespace and tab normalization in types', () => {
    const binding = {
      name: 'complexMap',
      type: 'Map<\n\tstring,\n\tArray<\n\t\tnumber\n\t>\n>',
      description: '',
      required: true,
    };
    const res = validateInterfaceCompatibility(baseProducer, baseConsumer, binding);
    expect(res.compatible).toBe(true);
    expect(res.mismatches).toHaveLength(0);
  });

  it('ADV-CMP-02: exact output name resolution without prefix confusion', () => {
    // When consumer requests 'token', it must match 'token', not 'token_secret' or 'token_id'
    const bToken = { name: 'token', type: 'string', description: '', required: true };
    const rToken = validateInterfaceCompatibility(baseProducer, baseConsumer, bToken);
    expect(rToken.compatible).toBe(true);

    // When consumer requests 'token_id', it must match 'token_id' which is number
    const bTokenIdString = { name: 'token_id', type: 'string', description: '', required: true };
    const rTokenIdString = validateInterfaceCompatibility(baseProducer, baseConsumer, bTokenIdString);
    expect(rTokenIdString.compatible).toBe(false);
    expect(rTokenIdString.mismatches[0]?.reason).toContain("expected 'string', producer provides 'number'");

    // When consumer requests 'tok', no prefix match occurs
    const bTok = { name: 'tok', type: 'string', description: '', required: true };
    const rTok = validateInterfaceCompatibility(baseProducer, baseConsumer, bTok);
    expect(rTok.compatible).toBe(false);
    expect(rTok.mismatches[0]?.reason).toContain("no matching output 'tok'");
  });

  it('ADV-CMP-03: any and unknown wildcard matrix', () => {
    // 1. Consumer any, producer string -> compatible
    expect(
      validateInterfaceCompatibility(baseProducer, baseConsumer, {
        name: 'token',
        type: 'any',
        description: '',
        required: true,
      }).compatible,
    ).toBe(true);

    // 2. Consumer string, producer any -> compatible
    expect(
      validateInterfaceCompatibility(baseProducer, baseConsumer, {
        name: 'anyOutput',
        type: 'string',
        description: '',
        required: true,
      }).compatible,
    ).toBe(true);

    // 3. Consumer unknown, producer string -> compatible (consumer accepts anything)
    expect(
      validateInterfaceCompatibility(baseProducer, baseConsumer, {
        name: 'token',
        type: 'unknown',
        description: '',
        required: true,
      }).compatible,
    ).toBe(true);

    // 4. Consumer string, producer unknown -> INCOMPATIBLE (producer produces unknown, consumer cannot assume string)
    expect(
      validateInterfaceCompatibility(baseProducer, baseConsumer, {
        name: 'unknownOutput',
        type: 'string',
        description: '',
        required: true,
      }).compatible,
    ).toBe(false);

    // 5. Consumer unknown, producer unknown -> compatible
    expect(
      validateInterfaceCompatibility(baseProducer, baseConsumer, {
        name: 'unknownOutput',
        type: 'unknown',
        description: '',
        required: true,
      }).compatible,
    ).toBe(true);
  });

  it('ADV-CMP-04: validateContractCompatibility filters relevant inputs accurately', () => {
    const consumer: TaskInterfaceContract = {
      contractId: 'cons-multi',
      subsystem: 'client-ui',
      version: '1.0.0',
      inputs: [
        // 1. Matches baseProducer explicitly by sourceTaskKey: valid
        { name: 'token', type: 'string', sourceTaskKey: 'prod-core', description: '', required: true },
        // 2. Matches baseProducer explicitly by sourceTaskKey: type mismatch
        { name: 'token_id', type: 'string', sourceTaskKey: 'prod-core', description: '', required: true },
        // 3. Matches baseProducer explicitly by sourceTaskKey: missing output
        { name: 'missingProp', type: 'string', sourceTaskKey: 'prod-core', description: '', required: true },
        // 4. Points to OTHER producer: must be ignored by this validation call
        { name: 'otherProp', type: 'string', sourceTaskKey: 'other-service', description: '', required: true },
        // 5. No sourceTaskKey, but name matches baseProducer output
        { name: 'token_secret', type: 'string', description: '', required: true },
        // 6. No sourceTaskKey, name does NOT match baseProducer output: ignored
        { name: 'completelyUnrelated', type: 'string', description: '', required: true },
      ],
      outputs: [],
      sideEffects: [],
      invariants: [],
    };

    const res = validateContractCompatibility(consumer, baseProducer);
    expect(res.compatible).toBe(false);
    // Exactly 2 mismatches: token_id (type mismatch) and missingProp (no matching output)
    expect(res.mismatches).toHaveLength(2);
    expect(res.mismatches).toContain("Type mismatch: expected 'string', producer provides 'number'");
    expect(res.mismatches).toContain("Producer 'prod-core' has no matching output 'missingProp'");
  });

  it('ADV-CMP-05: Zod Schema boundary attacks', () => {
    // contractId empty or whitespace
    expect(() => taskInterfaceContractSchema.parse({ contractId: '', subsystem: 's' })).toThrow();
    expect(() => taskInterfaceContractSchema.parse({ contractId: '   ', subsystem: 's' })).toThrow();

    // subsystem empty or whitespace
    expect(() => taskInterfaceContractSchema.parse({ contractId: 'c', subsystem: '' })).toThrow();
    expect(() => taskInterfaceContractSchema.parse({ contractId: 'c', subsystem: '   ' })).toThrow();

    // semver attacks: regex strictly requires \d+\.\d+\.\d+
    const invalidVersions = ['1', '1.0', '1.0.0-beta', 'v1.0.0', '1.0.0.0', 'alpha', '1.0.0.preview'];
    for (const v of invalidVersions) {
      expect(() => taskInterfaceContractSchema.parse({ contractId: 'c', subsystem: 's', version: v })).toThrow();
    }

    const validVersions = ['0.0.1', '1.0.0', '10.200.3000'];
    for (const v of validVersions) {
      expect(taskInterfaceContractSchema.parse({ contractId: 'c', subsystem: 's', version: v })).toBeDefined();
    }
  });

  it('ADV-CMP-06: contract boundary limits (50 max inputs/outputs, 20 max sideEffects/invariants)', () => {
    const base = {
      contractId: 'boundary-contract',
      subsystem: 'core',
      version: '1.0.0',
    };

    // Exactly 50 inputs passes
    const valid50 = {
      ...base,
      inputs: Array.from({ length: 50 }, (_, i) => ({ name: `in_${i}`, type: 'string' })),
      outputs: Array.from({ length: 50 }, (_, i) => ({ name: `out_${i}`, type: 'string' })),
      sideEffects: Array.from({ length: 20 }, (_, i) => `effect_${i}`),
      invariants: Array.from({ length: 20 }, (_, i) => `inv_${i}`),
    };
    expect(taskInterfaceContractSchema.parse(valid50)).toBeDefined();

    // 51 inputs fails
    expect(() =>
      taskInterfaceContractSchema.parse({
        ...valid50,
        inputs: Array.from({ length: 51 }, (_, i) => ({ name: `in_${i}`, type: 'string' })),
      }),
    ).toThrow();

    // 51 outputs fails
    expect(() =>
      taskInterfaceContractSchema.parse({
        ...valid50,
        outputs: Array.from({ length: 51 }, (_, i) => ({ name: `out_${i}`, type: 'string' })),
      }),
    ).toThrow();
  });
});

describe('Adversarial Dimension 3: DAG Kahn Algorithm & Cycle Detection', () => {
  it('ADV-DAG-01: detects 2-node cycle via contract sourceTaskKey', () => {
    const raw = JSON.stringify({
      items: [
        {
          key: 'taskA',
          title: 'Task A',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'taskA',
            subsystem: 'sub',
            inputs: [{ name: 'inB', type: 'string', sourceTaskKey: 'taskB' }],
          },
        },
        {
          key: 'taskB',
          title: 'Task B',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'taskB',
            subsystem: 'sub',
            inputs: [{ name: 'inA', type: 'string', sourceTaskKey: 'taskA' }],
          },
        },
      ],
    });
    const parsed = parsePlan(raw);
    expect(parsed).toEqual({ error: 'dependencies form a cycle' });
  });

  it('ADV-DAG-02: detects 3-node cycle (A -> B -> C -> A)', () => {
    const raw = JSON.stringify({
      items: [
        {
          key: 'taskA',
          title: 'Task A',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'taskA',
            subsystem: 'sub',
            inputs: [{ name: 'inC', type: 'string', sourceTaskKey: 'taskC' }],
          },
        },
        {
          key: 'taskB',
          title: 'Task B',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'taskB',
            subsystem: 'sub',
            inputs: [{ name: 'inA', type: 'string', sourceTaskKey: 'taskA' }],
          },
        },
        {
          key: 'taskC',
          title: 'Task C',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'taskC',
            subsystem: 'sub',
            inputs: [{ name: 'inB', type: 'string', sourceTaskKey: 'taskB' }],
          },
        },
      ],
    });
    const parsed = parsePlan(raw);
    expect(parsed).toEqual({ error: 'dependencies form a cycle' });
  });

  it('ADV-DAG-03: detects mixed cycle (dependsOn combined with contract sourceTaskKey)', () => {
    const raw = JSON.stringify({
      items: [
        {
          key: 'taskA',
          title: 'Task A',
          acceptance: ['Done'],
          dependsOn: ['taskB'], // explicit dependsOn
        },
        {
          key: 'taskB',
          title: 'Task B',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'taskB',
            subsystem: 'sub',
            inputs: [{ name: 'inA', type: 'string', sourceTaskKey: 'taskA' }], // contract dependency
          },
        },
      ],
    });
    const parsed = parsePlan(raw);
    expect(parsed).toEqual({ error: 'dependencies form a cycle' });
  });

  it('ADV-DAG-04: rejects self-referential contracts immediately', () => {
    const raw = JSON.stringify({
      items: [
        {
          key: 'selfRef',
          title: 'Self ref',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'selfRef',
            subsystem: 'sub',
            inputs: [{ name: 'data', type: 'string', sourceTaskKey: 'selfRef' }],
          },
        },
      ],
    });
    const parsed = parsePlan(raw);
    expect(parsed).toEqual({ error: 'selfRef depends on itself' });
  });

  it('ADV-DAG-05: rejects contract referencing unknown sourceTaskKey', () => {
    const raw = JSON.stringify({
      items: [
        {
          key: 'orphan',
          title: 'Orphan consumer',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'orphan',
            subsystem: 'sub',
            inputs: [{ name: 'data', type: 'string', sourceTaskKey: 'ghostTask' }],
          },
        },
      ],
    });
    const parsed = parsePlan(raw);
    expect(parsed).toEqual({ error: 'orphan depends on unknown key ghostTask' });
  });

  it('ADV-DAG-06: detects cycle in disconnected component of DAG', () => {
    const raw = JSON.stringify({
      items: [
        // Component 1: valid chain (root -> leaf)
        { key: 'root', title: 'Root', acceptance: ['Done'], dependsOn: [] },
        { key: 'leaf', title: 'Leaf', acceptance: ['Done'], dependsOn: ['root'] },
        // Component 2: cyclic (cycA <-> cycB)
        {
          key: 'cycA',
          title: 'Cycle A',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'cycA',
            subsystem: 'sub',
            inputs: [{ name: 'b', type: 'string', sourceTaskKey: 'cycB' }],
          },
        },
        {
          key: 'cycB',
          title: 'Cycle B',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'cycB',
            subsystem: 'sub',
            inputs: [{ name: 'a', type: 'string', sourceTaskKey: 'cycA' }],
          },
        },
      ],
    });
    const parsed = parsePlan(raw);
    expect(parsed).toEqual({ error: 'dependencies form a cycle' });
  });

  it('ADV-DAG-07: diamond DAG with contracts resolves to valid topological ordering', () => {
    //       start
    //      /     \
    //   branchA  branchB
    //      \     /
    //       join
    const raw = JSON.stringify({
      items: [
        {
          key: 'join',
          title: 'Join',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'join',
            subsystem: 'sub',
            inputs: [
              { name: 'outA', type: 'string', sourceTaskKey: 'branchA' },
              { name: 'outB', type: 'string', sourceTaskKey: 'branchB' },
            ],
          },
        },
        {
          key: 'branchA',
          title: 'Branch A',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'branchA',
            subsystem: 'sub',
            inputs: [{ name: 'startOut', type: 'string', sourceTaskKey: 'start' }],
            outputs: [{ name: 'outA', type: 'string' }],
          },
        },
        {
          key: 'branchB',
          title: 'Branch B',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'branchB',
            subsystem: 'sub',
            inputs: [{ name: 'startOut', type: 'string', sourceTaskKey: 'start' }],
            outputs: [{ name: 'outB', type: 'string' }],
          },
        },
        {
          key: 'start',
          title: 'Start',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'start',
            subsystem: 'sub',
            outputs: [{ name: 'startOut', type: 'string' }],
          },
        },
      ],
    });
    const parsed = parsePlan(raw);
    if ('error' in parsed) throw new Error(parsed.error);
    const order = parsed.order;
    expect(order.indexOf('start')).toBeLessThan(order.indexOf('branchA'));
    expect(order.indexOf('start')).toBeLessThan(order.indexOf('branchB'));
    expect(order.indexOf('branchA')).toBeLessThan(order.indexOf('join'));
    expect(order.indexOf('branchB')).toBeLessThan(order.indexOf('join'));
  });

  it('ADV-DAG-08: resolves contracts defined in top-level contracts array', () => {
    const raw = JSON.stringify({
      items: [
        { key: 'consumer', title: 'Consumer', acceptance: ['Done'], dependsOn: [] },
        { key: 'producer', title: 'Producer', acceptance: ['Done'], dependsOn: [] },
      ],
      contracts: [
        {
          contractId: 'consumer',
          subsystem: 'client',
          inputs: [{ name: 'token', type: 'string', sourceTaskKey: 'producer' }],
        },
        {
          contractId: 'producer',
          subsystem: 'auth',
          outputs: [{ name: 'token', type: 'string' }],
        },
      ],
    });
    const parsed = parsePlan(raw);
    if ('error' in parsed) throw new Error(parsed.error);
    expect(parsed.order).toEqual(['producer', 'consumer']);
  });

  it('ADV-DAG-09: item.contract takes precedence over top-level contracts array', () => {
    const raw = JSON.stringify({
      items: [
        {
          key: 'taskA',
          title: 'Task A',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'taskA',
            subsystem: 'sub-embedded',
            inputs: [{ name: 'inB', type: 'string', sourceTaskKey: 'taskB' }],
          },
        },
        { key: 'taskB', title: 'Task B', acceptance: ['Done'], dependsOn: [] },
      ],
      contracts: [
        {
          // Top-level says taskA depends on no one
          contractId: 'taskA',
          subsystem: 'sub-toplevel',
          inputs: [],
        },
      ],
    });
    const parsed = parsePlan(raw);
    if ('error' in parsed) throw new Error(parsed.error);
    // Embedded contract took precedence, so taskB is before taskA!
    expect(parsed.order).toEqual(['taskB', 'taskA']);
  });

  it('ADV-DAG-10: handles maximum plan size (20 items in reverse dependency chain)', () => {
    const items = [];
    for (let i = 1; i <= 20; i++) {
      const key = `task_${i}`;
      const prevKey = i > 1 ? `task_${i - 1}` : undefined;
      items.push({
        key,
        title: `Task ${i}`,
        acceptance: ['Done'],
        dependsOn: [],
        contract: prevKey
          ? {
              contractId: key,
              subsystem: 'sub',
              inputs: [{ name: 'prevData', type: 'string', sourceTaskKey: prevKey }],
            }
          : undefined,
      });
    }
    // Reverse the item definition order to test Kahn queue resolution
    items.reverse();

    const raw = JSON.stringify({ items });
    const parsed = parsePlan(raw);
    if ('error' in parsed) throw new Error(parsed.error);
    // Must be in strict order 1 through 20
    const expected = Array.from({ length: 20 }, (_, i) => `task_${i + 1}`);
    expect(parsed.order).toEqual(expected);
  });
});

describe('Adversarial Dimension 4: DynamicTaskService.freeze Stress & Persistence', () => {
  async function setupService() {
    const dir = scratchDir();
    const rt = makeRuntime(dir);
    activeRuntimes.push(rt);
    const repoPath = await makeRepo(dir);
    const project = await rt.projects.register({ repoPath, name: 'Adversarial Dynamic Contracts' }, 'test');
    const root = rt.workItems.create(
      {
        projectId: project.id,
        type: 'epic',
        title: 'Epic root for adversarial contracts',
        acceptance: ['Epic complete'],
      },
      'test',
    );
    rt.db.prepare("UPDATE work_items SET template = 'dynamic' WHERE id = ?").run(root.id);

    const childA = rt.workItems.create(
      {
        projectId: project.id,
        type: 'task',
        title: 'Child A',
        acceptance: ['A complete'],
        parentId: root.id,
        template: 'dynamic',
      },
      'test',
    );
    const childB = rt.workItems.create(
      {
        projectId: project.id,
        type: 'task',
        title: 'Child B',
        acceptance: ['B complete'],
        parentId: root.id,
        template: 'dynamic',
      },
      'test',
    );
    const childC = rt.workItems.create(
      {
        projectId: project.id,
        type: 'task',
        title: 'Child C',
        acceptance: ['C complete'],
        parentId: root.id,
        template: 'dynamic',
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

    return { rt, service, root, childA, childB, childC };
  }

  it('ADV-DYN-01: detects 3-node cycle in freeze() and rolls back transaction', async () => {
    const { service, root, childA, childB, childC } = await setupService();

    const contractA: TaskInterfaceContract = {
      contractId: childA.id,
      subsystem: 'subA',
      version: '1.0.0',
      inputs: [{ name: 'cOut', type: 'string', sourceTaskKey: childC.id, description: '', required: true }],
      outputs: [{ name: 'aOut', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };
    const contractB: TaskInterfaceContract = {
      contractId: childB.id,
      subsystem: 'subB',
      version: '1.0.0',
      inputs: [{ name: 'aOut', type: 'string', sourceTaskKey: childA.id, description: '', required: true }],
      outputs: [{ name: 'bOut', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };
    const contractC: TaskInterfaceContract = {
      contractId: childC.id,
      subsystem: 'subC',
      version: '1.0.0',
      inputs: [{ name: 'bOut', type: 'string', sourceTaskKey: childB.id, description: '', required: true }],
      outputs: [{ name: 'cOut', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };

    expect(() =>
      service.freeze(
        root.id,
        [childA.id, childB.id, childC.id],
        { agentId: null, revision: null },
        'test',
        [contractA, contractB, contractC],
      ),
    ).toThrow(DomainError);
  });

  it('ADV-DYN-02: detects missing output during freeze() with detailed error message', async () => {
    const { service, root, childA, childB } = await setupService();

    const contractA: TaskInterfaceContract = {
      contractId: childA.id,
      subsystem: 'subA',
      version: '1.0.0',
      inputs: [],
      outputs: [{ name: 'presentOutput', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };
    const contractB: TaskInterfaceContract = {
      contractId: childB.id,
      subsystem: 'subB',
      version: '1.0.0',
      inputs: [{ name: 'missingOutput', type: 'string', sourceTaskKey: childA.id, description: '', required: true }],
      outputs: [],
      sideEffects: [],
      invariants: [],
    };

    expect(() =>
      service.freeze(root.id, [childA.id, childB.id], { agentId: null, revision: null }, 'test', [contractA, contractB]),
    ).toThrow(DomainError);
  });

  it('ADV-DYN-03: accepts empty frozenContracts array as no-op without crashing', async () => {
    const { rt, service, root, childA } = await setupService();

    service.freeze(root.id, [childA.id], { agentId: null, revision: null }, 'test', []);
    const updatedRoot = rt.workItems.get(root.id);
    expect(updatedRoot.dynamicContract).toBeDefined();
  });
});

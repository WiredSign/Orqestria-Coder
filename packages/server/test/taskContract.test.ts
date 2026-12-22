/**
 * Unit and integration tests for Frozen Interface Contracts and Weight-Gating (Milestone M1).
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

describe('Suite 1: Zod Contract Schemas & Parameter Descriptors', () => {
  it('TC-SCH-01: parses valid parameter with all fields', () => {
    const raw = {
      name: 'authToken',
      type: 'string',
      description: 'JWT authorization bearer token',
      required: true,
      defaultValue: 'anonymous',
    };
    const parsed = contractParameterSchema.parse(raw);
    expect(parsed).toEqual(raw);
  });

  it('TC-SCH-02: populates defaults for missing description and required', () => {
    const raw = { name: 'userId', type: 'string' };
    const parsed = contractParameterSchema.parse(raw);
    expect(parsed).toEqual({
      name: 'userId',
      type: 'string',
      description: '',
      required: true,
      defaultValue: undefined,
    });
  });

  it('TC-SCH-03: rejects empty parameter name', () => {
    expect(() => contractParameterSchema.parse({ name: '', type: 'string' })).toThrow();
  });

  it('TC-SCH-04: rejects whitespace-only parameter name', () => {
    expect(() => contractParameterSchema.parse({ name: '   ', type: 'string' })).toThrow();
  });

  it('TC-SCH-05: enforces parameter name length boundaries (100 passes, 101 fails)', () => {
    expect(contractParameterSchema.parse({ name: 'a'.repeat(100), type: 'string' })).toBeDefined();
    expect(() => contractParameterSchema.parse({ name: 'a'.repeat(101), type: 'string' })).toThrow();
  });

  it('TC-SCH-06: enforces type length boundaries (empty fails, 500 passes, 501 fails)', () => {
    expect(() => contractParameterSchema.parse({ name: 'param', type: '' })).toThrow();
    expect(contractParameterSchema.parse({ name: 'param', type: 'a'.repeat(500) })).toBeDefined();
    expect(() => contractParameterSchema.parse({ name: 'param', type: 'a'.repeat(501) })).toThrow();
  });

  it('TC-SCH-07: parses valid input binding with sourceTaskKey and sourceOutputName', () => {
    const raw = {
      name: 'token',
      type: 'string',
      sourceTaskKey: 'auth_task',
      sourceOutputName: 'jwt_token',
    };
    const parsed = contractInputBindingSchema.parse(raw);
    expect(parsed.sourceTaskKey).toBe('auth_task');
    expect(parsed.sourceOutputName).toBe('jwt_token');
  });

  it('TC-SCH-08: enforces sourceTaskKey boundary (40 passes, 41 fails)', () => {
    expect(contractInputBindingSchema.parse({ name: 't', type: 's', sourceTaskKey: 'k'.repeat(40) })).toBeDefined();
    expect(() => contractInputBindingSchema.parse({ name: 't', type: 's', sourceTaskKey: 'k'.repeat(41) })).toThrow();
  });

  it('TC-SCH-09: parses valid output descriptor with schemaText', () => {
    const raw = {
      name: 'userProfile',
      type: 'UserProfile',
      schemaText: 'interface UserProfile { id: string; email: string; }',
    };
    const parsed = contractOutputDescriptorSchema.parse(raw);
    expect(parsed.schemaText).toBe(raw.schemaText);
  });

  it('TC-SCH-10: enforces schemaText boundary (4000 passes, 4001 fails)', () => {
    expect(contractOutputDescriptorSchema.parse({ name: 'p', type: 's', schemaText: 'x'.repeat(4000) })).toBeDefined();
    expect(() => contractOutputDescriptorSchema.parse({ name: 'p', type: 's', schemaText: 'x'.repeat(4001) })).toThrow();
  });

  it('TC-SCH-11: parses fully populated taskInterfaceContractSchema', () => {
    const contract = {
      contractId: 'auth-service',
      subsystem: 'identity',
      version: '1.2.3',
      inputs: [{ name: 'credentials', type: 'Credentials' }],
      outputs: [{ name: 'session', type: 'Session', schemaText: 'interface Session { id: string; }' }],
      sideEffects: ['Writes session cookie to client'],
      invariants: ['session expiration is strictly in the future'],
    };
    const parsed = taskInterfaceContractSchema.parse(contract);
    expect(parsed.contractId).toBe('auth-service');
    expect(parsed.version).toBe('1.2.3');
    expect(parsed.inputs).toHaveLength(1);
    expect(parsed.outputs).toHaveLength(1);
    expect(parsed.sideEffects).toEqual(['Writes session cookie to client']);
    expect(parsed.invariants).toEqual(['session expiration is strictly in the future']);
  });

  it('TC-SCH-12: minimal contract populates default version and empty arrays', () => {
    const parsed = taskInterfaceContractSchema.parse({
      contractId: 'minimal',
      subsystem: 'core',
    });
    expect(parsed.version).toBe('1.0.0');
    expect(parsed.inputs).toEqual([]);
    expect(parsed.outputs).toEqual([]);
    expect(parsed.sideEffects).toEqual([]);
    expect(parsed.invariants).toEqual([]);
  });

  it('TC-SCH-13: validates semantic version format (1.0.0 passes, v1.0.0, 1.0, alpha fail)', () => {
    expect(taskInterfaceContractSchema.parse({ contractId: 'c', subsystem: 's', version: '2.14.0' })).toBeDefined();
    expect(() => taskInterfaceContractSchema.parse({ contractId: 'c', subsystem: 's', version: 'v1.0.0' })).toThrow();
    expect(() => taskInterfaceContractSchema.parse({ contractId: 'c', subsystem: 's', version: '1.0' })).toThrow();
    expect(() => taskInterfaceContractSchema.parse({ contractId: 'c', subsystem: 's', version: 'alpha' })).toThrow();
  });

  it('TC-SCH-14: enforces array limits (51 inputs, 51 outputs, 21 sideEffects, 21 invariants fail)', () => {
    const validParam = { name: 'p', type: 'string' };
    expect(() =>
      taskInterfaceContractSchema.parse({
        contractId: 'c',
        subsystem: 's',
        inputs: Array.from({ length: 51 }, () => validParam),
      }),
    ).toThrow();
    expect(() =>
      taskInterfaceContractSchema.parse({
        contractId: 'c',
        subsystem: 's',
        outputs: Array.from({ length: 51 }, () => validParam),
      }),
    ).toThrow();
    expect(() =>
      taskInterfaceContractSchema.parse({
        contractId: 'c',
        subsystem: 's',
        sideEffects: Array.from({ length: 21 }, () => 'effect'),
      }),
    ).toThrow();
    expect(() =>
      taskInterfaceContractSchema.parse({
        contractId: 'c',
        subsystem: 's',
        invariants: Array.from({ length: 21 }, () => 'invariant'),
      }),
    ).toThrow();
  });
});

describe('Suite 2: Interface Compatibility', () => {
  const producer: TaskInterfaceContract = {
    contractId: 'producer_task',
    subsystem: 'storage',
    version: '1.0.0',
    inputs: [],
    outputs: [
      { name: 'token', type: 'string', description: 'auth token', required: true },
      { name: 'jwt', type: 'string', description: 'jwt string', required: true },
      { name: 'id', type: 'string', description: 'identifier', required: true },
      { name: 'cfg', type: 'DatabaseConfig', description: 'db config', required: true },
      { name: 'map', type: 'Record< string , number >', description: 'map', required: true },
      { name: 'data', type: 'string', description: 'data string', required: true },
      { name: 'payload', type: 'CustomType', description: 'custom payload', required: true },
      { name: 'numPayload', type: 'number', description: 'num payload', required: true },
      { name: 'unknownPayload', type: 'unknown', description: 'unknown output', required: true },
    ],
    sideEffects: [],
    invariants: [],
  };

  const dummyConsumer: TaskInterfaceContract = {
    contractId: 'consumer_task',
    subsystem: 'client',
    version: '1.0.0',
    inputs: [],
    outputs: [],
    sideEffects: [],
    invariants: [],
  };

  it('TC-CMP-01: exact match succeeds', () => {
    const binding = { name: 'token', type: 'string', description: '', required: true };
    const result = validateInterfaceCompatibility(producer, dummyConsumer, binding);
    expect(result.compatible).toBe(true);
    expect(result.mismatches).toHaveLength(0);
  });

  it('TC-CMP-02: explicit output alias succeeds', () => {
    const binding = { name: 'authToken', type: 'string', sourceOutputName: 'jwt', description: '', required: true };
    const result = validateInterfaceCompatibility(producer, dummyConsumer, binding);
    expect(result.compatible).toBe(true);
    expect(result.mismatches).toHaveLength(0);
  });

  it('TC-CMP-03: missing producer output fails', () => {
    const binding = { name: 'session', type: 'string', description: '', required: true };
    const result = validateInterfaceCompatibility(producer, dummyConsumer, binding);
    expect(result.compatible).toBe(false);
    expect(result.mismatches[0]?.reason).toContain("no matching output 'session'");
  });

  it('TC-CMP-04: missing aliased producer output fails', () => {
    const binding = { name: 'session', type: 'string', sourceOutputName: 'sess_id', description: '', required: true };
    const result = validateInterfaceCompatibility(producer, dummyConsumer, binding);
    expect(result.compatible).toBe(false);
    expect(result.mismatches[0]?.reason).toContain("no matching output 'sess_id'");
  });

  it('TC-CMP-05: primitive type mismatch fails', () => {
    const binding = { name: 'id', type: 'number', description: '', required: true };
    const result = validateInterfaceCompatibility(producer, dummyConsumer, binding);
    expect(result.compatible).toBe(false);
    expect(result.mismatches[0]?.reason).toContain("expected 'number', producer provides 'string'");
  });

  it('TC-CMP-06: complex type mismatch fails', () => {
    const binding = { name: 'cfg', type: 'AppConfig', description: '', required: true };
    const result = validateInterfaceCompatibility(producer, dummyConsumer, binding);
    expect(result.compatible).toBe(false);
    expect(result.mismatches[0]?.reason).toContain("expected 'AppConfig', producer provides 'DatabaseConfig'");
  });

  it('TC-CMP-07: whitespace normalization succeeds', () => {
    const binding = { name: 'map', type: 'Record<string, number>', description: '', required: true };
    const result = validateInterfaceCompatibility(producer, dummyConsumer, binding);
    expect(result.compatible).toBe(true);
  });

  it('TC-CMP-08: case normalization succeeds', () => {
    const binding = { name: 'data', type: 'STRING', description: '', required: true };
    const result = validateInterfaceCompatibility(producer, dummyConsumer, binding);
    expect(result.compatible).toBe(true);
  });

  it('TC-CMP-09: permissive consumer any succeeds', () => {
    const binding = { name: 'payload', type: 'any', description: '', required: true };
    const result = validateInterfaceCompatibility(producer, dummyConsumer, binding);
    expect(result.compatible).toBe(true);
  });

  it('TC-CMP-10: permissive consumer unknown succeeds', () => {
    const binding = { name: 'numPayload', type: 'unknown', description: '', required: true };
    const result = validateInterfaceCompatibility(producer, dummyConsumer, binding);
    expect(result.compatible).toBe(true);
  });

  it('TC-CMP-11: strict producer unknown fails when consumer expects concrete type', () => {
    const binding = { name: 'unknownPayload', type: 'string', description: '', required: true };
    const result = validateInterfaceCompatibility(producer, dummyConsumer, binding);
    expect(result.compatible).toBe(false);
  });

  it('TC-CMP-12: validateContractCompatibility aggregates all binding mismatches', () => {
    const consumer: TaskInterfaceContract = {
      contractId: 'multi_consumer',
      subsystem: 'client',
      version: '1.0.0',
      inputs: [
        { name: 'token', type: 'string', sourceTaskKey: 'producer_task', description: '', required: true },
        { name: 'id', type: 'number', sourceTaskKey: 'producer_task', description: '', required: true }, // mismatch
        { name: 'nonexistent', type: 'string', sourceTaskKey: 'producer_task', description: '', required: true }, // missing
      ],
      outputs: [],
      sideEffects: [],
      invariants: [],
    };
    const comp = validateContractCompatibility(consumer, producer);
    expect(comp.compatible).toBe(false);
    expect(comp.mismatches).toHaveLength(2);
  });

  it('TC-CMP-13: missing producer output succeeds when consumer input is optional or has defaultValue', () => {
    const bindingOptional = { name: 'missingOpt', type: 'string', description: '', required: false };
    const resOpt = validateInterfaceCompatibility(producer, dummyConsumer, bindingOptional);
    expect(resOpt.compatible).toBe(true);
    expect(resOpt.mismatches).toHaveLength(0);

    const bindingDefault = { name: 'missingDef', type: 'string', description: '', required: true, defaultValue: 'def' };
    const resDef = validateInterfaceCompatibility(producer, dummyConsumer, bindingDefault);
    expect(resDef.compatible).toBe(true);
    expect(resDef.mismatches).toHaveLength(0);
  });
});

describe('Suite 3: Weight-Gating Machinery (All 18 Combinations)', () => {
  const cases: Array<{ weight?: string; type?: string; expected: boolean }> = [
    { weight: 'heavy', type: 'epic', expected: true },
    { weight: 'heavy', type: 'task', expected: true },
    { weight: 'heavy', type: 'subtask', expected: true },
    { weight: 'heavy', type: 'bug', expected: true },
    { weight: 'heavy', type: 'spike', expected: true },
    { weight: 'normal', type: 'epic', expected: true },
    { weight: 'light', type: 'epic', expected: true },
    { weight: undefined, type: 'epic', expected: true },
    { weight: 'normal', type: 'task', expected: false },
    { weight: 'normal', type: 'subtask', expected: false },
    { weight: 'normal', type: 'bug', expected: false },
    { weight: 'normal', type: 'spike', expected: false },
    { weight: 'light', type: 'task', expected: false },
    { weight: 'light', type: 'subtask', expected: false },
    { weight: 'light', type: 'bug', expected: false },
    { weight: 'light', type: 'spike', expected: false },
    { weight: undefined, type: 'task', expected: false },
    { weight: undefined, type: undefined, expected: false },
  ];

  it.each(cases)('case %#: weight=$weight, type=$type -> $expected', ({ weight, type, expected }) => {
    expect(isHeavyweightMachineryEnabled({ weight, type })).toBe(expected);
    expect(isHeavyweightMachineryEnabled({ runPolicy: { weight }, type })).toBe(expected);
  });

  it('handles undefined input gracefully without throwing', () => {
    expect(isHeavyweightMachineryEnabled(undefined)).toBe(false);
  });
});

describe('Suite 5: Integration with planning.ts (parsePlan)', () => {
  it('TC-PLN-01: parses plan with valid embedded contracts', () => {
    const raw = JSON.stringify({
      items: [
        {
          key: 'backend',
          title: 'Implement API backend',
          type: 'task',
          acceptance: ['API answers 200'],
          dependsOn: [],
          contract: {
            contractId: 'backend',
            subsystem: 'api',
            outputs: [{ name: 'authHeader', type: 'string' }],
          },
        },
        {
          key: 'frontend',
          title: 'Implement Frontend UI',
          type: 'task',
          acceptance: ['UI renders'],
          dependsOn: ['backend'],
          contract: {
            contractId: 'frontend',
            subsystem: 'ui',
            inputs: [{ name: 'authHeader', type: 'string', sourceTaskKey: 'backend' }],
          },
        },
      ],
    });
    const parsed = parsePlan(raw);
    if ('error' in parsed) throw new Error(parsed.error);
    expect(parsed.order).toEqual(['backend', 'frontend']);
    expect(parsed.plan.items[0]?.contract?.subsystem).toBe('api');
  });

  it('TC-PLN-02: legacy plan without contracts parses successfully with zero errors', () => {
    const raw = JSON.stringify({
      items: [
        {
          key: 'simple',
          title: 'Simple task',
          type: 'task',
          acceptance: ['Done'],
          dependsOn: [],
        },
      ],
    });
    const parsed = parsePlan(raw);
    if ('error' in parsed) throw new Error(parsed.error);
    expect(parsed.order).toEqual(['simple']);
    expect(parsed.plan.items[0]?.contract).toBeUndefined();
  });

  it('TC-PLN-03: rejects plan with invalid contract semver', () => {
    const raw = JSON.stringify({
      items: [
        {
          key: 'taskA',
          title: 'Task A',
          acceptance: ['A'],
          dependsOn: [],
          contract: {
            contractId: 'taskA',
            subsystem: 'api',
            version: 'invalid-semver',
          },
        },
      ],
    });
    const parsed = parsePlan(raw);
    expect('error' in parsed).toBe(true);
  });

  it('TC-PLN-04: rejects plan with empty parameter name in contract', () => {
    const raw = JSON.stringify({
      items: [
        {
          key: 'taskA',
          title: 'Task A',
          acceptance: ['A'],
          dependsOn: [],
          contract: {
            contractId: 'taskA',
            subsystem: 'api',
            inputs: [{ name: '', type: 'string' }],
          },
        },
      ],
    });
    const parsed = parsePlan(raw);
    expect('error' in parsed).toBe(true);
  });

  it('TC-PLN-05: enforces contract data dependencies in topological ordering', () => {
    const raw = JSON.stringify({
      items: [
        {
          key: 'consumer',
          title: 'Consumer task',
          acceptance: ['Done'],
          dependsOn: [], // no explicit dependsOn, dependency is in contract!
          contract: {
            contractId: 'consumer',
            subsystem: 'client',
            inputs: [{ name: 'token', type: 'string', sourceTaskKey: 'producer' }],
          },
        },
        {
          key: 'producer',
          title: 'Producer task',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'producer',
            subsystem: 'auth',
            outputs: [{ name: 'token', type: 'string' }],
          },
        },
      ],
    });
    const parsed = parsePlan(raw);
    if ('error' in parsed) throw new Error(parsed.error);
    expect(parsed.order).toEqual(['producer', 'consumer']);
  });

  it('TC-PLN-06: detects cycles caused by contract data flow', () => {
    const raw = JSON.stringify({
      items: [
        {
          key: 'A',
          title: 'Task A',
          acceptance: ['A'],
          dependsOn: [],
          contract: {
            contractId: 'A',
            subsystem: 'subA',
            inputs: [{ name: 'bData', type: 'string', sourceTaskKey: 'B' }],
          },
        },
        {
          key: 'B',
          title: 'Task B',
          acceptance: ['B'],
          dependsOn: [],
          contract: {
            contractId: 'B',
            subsystem: 'subB',
            inputs: [{ name: 'aData', type: 'string', sourceTaskKey: 'A' }],
          },
        },
      ],
    });
    const parsed = parsePlan(raw);
    expect(parsed).toEqual({ error: 'dependencies form a cycle' });
  });

  it('TC-PLN-07: rejects contract referencing unknown sourceTaskKey', () => {
    const raw = JSON.stringify({
      items: [
        {
          key: 'consumer',
          title: 'Consumer',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'consumer',
            subsystem: 'client',
            inputs: [{ name: 'data', type: 'string', sourceTaskKey: 'ghost_task' }],
          },
        },
      ],
    });
    const parsed = parsePlan(raw);
    expect(parsed).toEqual({ error: 'consumer depends on unknown key ghost_task' });
  });

  it('TC-PLN-08: rejects contract referencing self as sourceTaskKey', () => {
    const raw = JSON.stringify({
      items: [
        {
          key: 'self_loop',
          title: 'Self loop task',
          acceptance: ['Done'],
          dependsOn: [],
          contract: {
            contractId: 'self_loop',
            subsystem: 'loop',
            inputs: [{ name: 'data', type: 'string', sourceTaskKey: 'self_loop' }],
          },
        },
      ],
    });
    const parsed = parsePlan(raw);
    expect(parsed).toEqual({ error: 'self_loop depends on itself' });
  });
});

describe('Suite 6: Integration with dynamicTasks.ts (DynamicTaskService.freeze)', () => {
  async function setupService() {
    const dir = scratchDir();
    const rt = makeRuntime(dir);
    activeRuntimes.push(rt);
    const repoPath = await makeRepo(dir);
    const project = await rt.projects.register({ repoPath, name: 'Contracts Test Project' }, 'test');
    const root = rt.workItems.create(
      {
        projectId: project.id,
        type: 'epic',
        title: 'Epic root for contracts',
        acceptance: ['Epic complete'],
      },
      'test',
    );
    rt.db.prepare("UPDATE work_items SET template = 'dynamic' WHERE id = ?").run(root.id);

    const childA = rt.workItems.create(
      {
        projectId: project.id,
        type: 'task',
        title: 'Child A producer',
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
        title: 'Child B consumer',
        acceptance: ['B complete'],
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

    return { rt, service, root, childA, childB };
  }

  it('TC-DYN-01: freezes with valid contracts and persists them into SQLite', async () => {
    const { rt, service, root, childA, childB } = await setupService();

    const contractA: TaskInterfaceContract = {
      contractId: childA.id,
      subsystem: 'subA',
      version: '1.0.0',
      inputs: [],
      outputs: [{ name: 'token', type: 'string', description: 'auth token', required: true }],
      sideEffects: [],
      invariants: [],
    };

    const contractB: TaskInterfaceContract = {
      contractId: childB.id,
      subsystem: 'subB',
      version: '1.0.0',
      inputs: [{ name: 'token', type: 'string', sourceTaskKey: childA.id, description: '', required: true }],
      outputs: [],
      sideEffects: [],
      invariants: [],
    };

    service.freeze(root.id, [childA.id, childB.id], { agentId: null, revision: null }, 'test', [contractA, contractB]);

    const updatedRoot = rt.workItems.get(root.id);
    expect(updatedRoot.dynamicContract?.frozenContracts).toBeDefined();
    expect(updatedRoot.dynamicContract?.frozenContracts?.[childA.id]?.contractId).toBe(childA.id);
    expect(updatedRoot.dynamicContract?.frozenContracts?.[childB.id]?.contractId).toBe(childB.id);

    const updatedChild = rt.workItems.get(childB.id);
    expect(updatedChild.dynamicContract?.frozenContracts?.[childA.id]?.outputs[0]?.name).toBe('token');
  });

  it('TC-DYN-02: freezes without contracts maintaining 100% backward compatibility (4 args)', async () => {
    const { rt, service, root, childA } = await setupService();

    service.freeze(root.id, [childA.id], { agentId: null, revision: null }, 'test');

    const updatedRoot = rt.workItems.get(root.id);
    expect(updatedRoot.dynamicContract).toBeDefined();
    expect(updatedRoot.dynamicContract?.frozenContracts).toBeUndefined();
  });

  it('TC-DYN-03: rejects freeze with incompatible contracts (missing producer output)', async () => {
    const { service, root, childA, childB } = await setupService();

    const contractA: TaskInterfaceContract = {
      contractId: childA.id,
      subsystem: 'subA',
      version: '1.0.0',
      inputs: [],
      outputs: [{ name: 'otherThing', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };

    const contractB: TaskInterfaceContract = {
      contractId: childB.id,
      subsystem: 'subB',
      version: '1.0.0',
      inputs: [{ name: 'token', type: 'string', sourceTaskKey: childA.id, description: '', required: true }],
      outputs: [],
      sideEffects: [],
      invariants: [],
    };

    expect(() =>
      service.freeze(root.id, [childA.id, childB.id], { agentId: null, revision: null }, 'test', [contractA, contractB]),
    ).toThrow(DomainError);
  });

  it('TC-DYN-04: rejects freeze with cyclic contract dependencies', async () => {
    const { service, root, childA, childB } = await setupService();

    const contractA: TaskInterfaceContract = {
      contractId: childA.id,
      subsystem: 'subA',
      version: '1.0.0',
      inputs: [{ name: 'bOut', type: 'string', sourceTaskKey: childB.id, description: '', required: true }],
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

    expect(() =>
      service.freeze(root.id, [childA.id, childB.id], { agentId: null, revision: null }, 'test', [contractA, contractB]),
    ).toThrow(DomainError);
  });
});


/**
 * Adversarial Challenger Stress-Test Suite for Milestone M1
 * Covers:
 * 1. Adversarial freeze() calls (empty plannedIds, invalid bindings, incompatible types, transaction safety, multi-consumer, multi-producer)
 * 2. Serialization edge cases (special characters, unicode, quotes, empty arrays, json_set interaction)
 * 3. Backward compatibility (4-arg freeze(), undefined 5th arg, existing methods)
 */
import { describe, expect, it, afterEach, vi } from 'vitest';
import {
  taskInterfaceContractSchema,
  validateInterfaceCompatibility,
  validateContractCompatibility,
  isHeavyweightMachineryEnabled,
  type TaskInterfaceContract,
} from '../src/workflow/taskContract.ts';
import { DynamicTaskService } from '../src/workflow/dynamicTasks.ts';
import { TEMPLATES, PHASES, phaseName } from '../src/workflow/templates.ts';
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

async function setupTestEnvironment() {
  const dir = scratchDir();
  const rt = makeRuntime(dir);
  activeRuntimes.push(rt);
  const repoPath = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath, name: 'Adversarial M1 Project' }, 'test');

  const root = rt.workItems.create(
    {
      projectId: project.id,
      type: 'epic',
      title: 'Root Epic for Adversarial Testing',
      acceptance: ['Epic deliverable verified'],
    },
    'test',
  );
  rt.db.prepare("UPDATE work_items SET template = 'dynamic' WHERE id = ?").run(root.id);

  const childA = rt.workItems.create(
    {
      projectId: project.id,
      type: 'task',
      title: 'Child Task A (Producer)',
      acceptance: ['A output produced'],
      parentId: root.id,
      template: 'dynamic',
    },
    'test',
  );

  const childB = rt.workItems.create(
    {
      projectId: project.id,
      type: 'task',
      title: 'Child Task B (Consumer)',
      acceptance: ['B input consumed'],
      parentId: root.id,
      template: 'dynamic',
    },
    'test',
  );

  const childC = rt.workItems.create(
    {
      projectId: project.id,
      type: 'task',
      title: 'Child Task C (Independent)',
      acceptance: ['C completed'],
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

describe('Adversarial 1: Adversarial freeze() calls and Transaction Integrity', () => {
  it('ADV-FRZ-01: rejects freeze with empty plannedIds and leaves DB uncorrupted', async () => {
    const { rt, service, root } = await setupTestEnvironment();

    expect(() =>
      service.freeze(root.id, [], { agentId: null, revision: null }, 'test'),
    ).toThrow(DomainError);

    // Verify root dynamicContract is null (transaction rolled back)
    const freshRoot = rt.workItems.get(root.id);
    expect(freshRoot.dynamicContract).toBeNull();

    // Verify DB is clean and subsequent operations work without transaction deadlock
    const updated = rt.workItems.update(root.id, { title: 'Updated Root Title' }, 'test');
    expect(updated.title).toBe('Updated Root Title');
  });

  it('ADV-FRZ-02: allows freeze with empty contracts record or empty contracts array', async () => {
    const { rt, service, root, childA } = await setupTestEnvironment();

    // 1. Empty object
    service.freeze(root.id, [childA.id], { agentId: null, revision: null }, 'test', {});
    const freshRoot = rt.workItems.get(root.id);
    expect(freshRoot.dynamicContract).toBeDefined();
    expect(freshRoot.dynamicContract?.frozenContracts).toEqual({});

    // 2. Empty array on a fresh item
    const root2 = rt.workItems.create(
      { projectId: root.projectId, type: 'epic', title: 'Epic 2', acceptance: ['Done'] },
      'test',
    );
    rt.db.prepare("UPDATE work_items SET template = 'dynamic' WHERE id = ?").run(root2.id);
    const child2 = rt.workItems.create(
      { projectId: root.projectId, type: 'task', title: 'Child 2', acceptance: ['Done'], parentId: root2.id, template: 'dynamic' },
      'test',
    );
    service.freeze(root2.id, [child2.id], { agentId: null, revision: null }, 'test', []);
    const freshRoot2 = rt.workItems.get(root2.id);
    expect(freshRoot2.dynamicContract).toBeDefined();
    expect(freshRoot2.dynamicContract?.frozenContracts).toEqual({});
  });

  it('ADV-FRZ-03: rejects freeze when consumer requires output from nonexistent task (transaction rolls back)', async () => {
    const { rt, service, root, childA, childB } = await setupTestEnvironment();

    const contractB: TaskInterfaceContract = {
      contractId: childB.id,
      subsystem: 'consumerSub',
      version: '1.0.0',
      inputs: [
        {
          name: 'missingInput',
          type: 'string',
          sourceTaskKey: 'completely_nonexistent_task_id_99999',
          description: 'Requires token from ghost task',
          required: true,
        },
      ],
      outputs: [],
      sideEffects: [],
      invariants: [],
    };

    let caughtError: unknown;
    try {
      service.freeze(root.id, [childA.id, childB.id], { agentId: null, revision: null }, 'test', [contractB]);
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(DomainError);
    expect((caughtError as DomainError).code).toBe('validation_error');

    // Invariant: Root and children must NOT have dynamic contracts bound
    const freshRoot = rt.workItems.get(root.id);
    const freshChildA = rt.workItems.get(childA.id);
    const freshChildB = rt.workItems.get(childB.id);
    expect(freshRoot.dynamicContract).toBeNull();
    expect(freshChildA.dynamicContract).toBeNull();
    expect(freshChildB.dynamicContract).toBeNull();

    // Verify DB transaction is completely clear and usable
    const testItem = rt.workItems.create(
      { projectId: freshRoot.projectId, type: 'task', title: 'Post-error Task', acceptance: ['Works'] },
      'test',
    );
    expect(testItem.id).toBeDefined();
  });

  it('ADV-FRZ-04: rejects freeze when consumer requires output missing from existing producer', async () => {
    const { rt, service, root, childA, childB } = await setupTestEnvironment();

    const contractA: TaskInterfaceContract = {
      contractId: childA.id,
      subsystem: 'subA',
      version: '1.0.0',
      inputs: [],
      outputs: [{ name: 'actualOutput', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };

    const contractB: TaskInterfaceContract = {
      contractId: childB.id,
      subsystem: 'subB',
      version: '1.0.0',
      inputs: [
        {
          name: 'desiredOutput',
          type: 'string',
          sourceTaskKey: childA.id,
          sourceOutputName: 'nonexistentOutput',
          description: '',
          required: true,
        },
      ],
      outputs: [],
      sideEffects: [],
      invariants: [],
    };

    expect(() =>
      service.freeze(root.id, [childA.id, childB.id], { agentId: null, revision: null }, 'test', [contractA, contractB]),
    ).toThrow(DomainError);

    expect(rt.workItems.get(root.id).dynamicContract).toBeNull();
  });

  it('ADV-FRZ-05: rejects freeze when producer and consumer have incompatible types', async () => {
    const { rt, service, root, childA, childB } = await setupTestEnvironment();

    const contractA: TaskInterfaceContract = {
      contractId: childA.id,
      subsystem: 'subA',
      version: '1.0.0',
      inputs: [],
      outputs: [{ name: 'port', type: 'number', description: 'Port number', required: true }],
      sideEffects: [],
      invariants: [],
    };

    const contractB: TaskInterfaceContract = {
      contractId: childB.id,
      subsystem: 'subB',
      version: '1.0.0',
      inputs: [
        {
          name: 'port',
          type: 'string', // Type mismatch: string vs number
          sourceTaskKey: childA.id,
          description: '',
          required: true,
        },
      ],
      outputs: [],
      sideEffects: [],
      invariants: [],
    };

    expect(() =>
      service.freeze(root.id, [childA.id, childB.id], { agentId: null, revision: null }, 'test', [contractA, contractB]),
    ).toThrow(DomainError);

    expect(rt.workItems.get(root.id).dynamicContract).toBeNull();
  });

  it('ADV-FRZ-06: detects self-dependency cycle (Task depending on itself)', async () => {
    const { rt, service, root, childA } = await setupTestEnvironment();

    const contractA: TaskInterfaceContract = {
      contractId: childA.id,
      subsystem: 'subA',
      version: '1.0.0',
      inputs: [{ name: 'selfData', type: 'string', sourceTaskKey: childA.id, description: '', required: true }],
      outputs: [{ name: 'selfData', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };

    expect(() =>
      service.freeze(root.id, [childA.id], { agentId: null, revision: null }, 'test', [contractA]),
    ).toThrow(DomainError);

    expect(rt.workItems.get(root.id).dynamicContract).toBeNull();
  });

  it('ADV-FRZ-07: multi-node cycle (A -> B -> C -> A) is detected and rejected', async () => {
    const { rt, service, root, childA, childB, childC } = await setupTestEnvironment();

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
      service.freeze(root.id, [childA.id, childB.id, childC.id], { agentId: null, revision: null }, 'test', [
        contractA,
        contractB,
        contractC,
      ]),
    ).toThrow(DomainError);

    expect(rt.workItems.get(root.id).dynamicContract).toBeNull();
  });

  it('ADV-FRZ-08: complex multi-branch DAG with disconnected components succeeds', async () => {
    const { rt, service, root, childA, childB, childC } = await setupTestEnvironment();

    // A -> B; C is independent
    const contractA: TaskInterfaceContract = {
      contractId: childA.id,
      subsystem: 'subA',
      version: '1.0.0',
      inputs: [],
      outputs: [{ name: 'data', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };
    const contractB: TaskInterfaceContract = {
      contractId: childB.id,
      subsystem: 'subB',
      version: '1.0.0',
      inputs: [{ name: 'data', type: 'string', sourceTaskKey: childA.id, description: '', required: true }],
      outputs: [],
      sideEffects: [],
      invariants: [],
    };
    const contractC: TaskInterfaceContract = {
      contractId: childC.id,
      subsystem: 'subC',
      version: '1.0.0',
      inputs: [],
      outputs: [{ name: 'standalone', type: 'number', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };

    expect(() =>
      service.freeze(root.id, [childA.id, childB.id, childC.id], { agentId: null, revision: null }, 'test', [
        contractA,
        contractB,
        contractC,
      ]),
    ).not.toThrow();

    const stored = rt.workItems.get(root.id).dynamicContract?.frozenContracts;
    expect(stored).toBeDefined();
    expect(Object.keys(stored!)).toHaveLength(3);
  });

  it('ADV-FRZ-09: calling freeze() multiple times is idempotent (does not corrupt contracts)', async () => {
    const { rt, service, root, childA } = await setupTestEnvironment();

    const contractA: TaskInterfaceContract = {
      contractId: childA.id,
      subsystem: 'subA',
      version: '1.0.0',
      inputs: [],
      outputs: [{ name: 'token', type: 'string', description: '', required: true }],
      sideEffects: [],
      invariants: [],
    };

    service.freeze(root.id, [childA.id], { agentId: null, revision: null }, 'test', [contractA]);
    const firstCheck = rt.workItems.get(root.id);
    expect(firstCheck.dynamicContract?.frozenContracts?.[childA.id]?.outputs[0]?.name).toBe('token');

    // Repeated call with different parameters should safely no-op without mutating frozenContract
    service.freeze(root.id, [childA.id], { agentId: 'differentAgent', revision: 99 }, 'test', []);
    const secondCheck = rt.workItems.get(root.id);
    expect(secondCheck.dynamicContract?.frozenContracts?.[childA.id]?.outputs[0]?.name).toBe('token');
    expect(secondCheck.dynamicContract?.coordinatorAgentId).toBeNull();
  });

  it('ADV-FRZ-10: multi-consumer fanout (A -> B and A -> C) succeeds and validates both', async () => {
    const { rt, service, root, childA, childB, childC } = await setupTestEnvironment();

    const contractA: TaskInterfaceContract = {
      contractId: childA.id,
      subsystem: 'auth',
      version: '1.0.0',
      inputs: [],
      outputs: [{ name: 'jwt', type: 'string', description: 'JSON Web Token', required: true }],
      sideEffects: [],
      invariants: [],
    };
    const contractB: TaskInterfaceContract = {
      contractId: childB.id,
      subsystem: 'orders',
      version: '1.0.0',
      inputs: [{ name: 'jwt', type: 'string', sourceTaskKey: childA.id, description: '', required: true }],
      outputs: [],
      sideEffects: [],
      invariants: [],
    };
    const contractC: TaskInterfaceContract = {
      contractId: childC.id,
      subsystem: 'payments',
      version: '1.0.0',
      inputs: [{ name: 'jwt', type: 'string', sourceTaskKey: childA.id, description: '', required: true }],
      outputs: [],
      sideEffects: [],
      invariants: [],
    };

    expect(() =>
      service.freeze(root.id, [childA.id, childB.id, childC.id], { agentId: null, revision: null }, 'test', [
        contractA,
        contractB,
        contractC,
      ]),
    ).not.toThrow();

    const stored = rt.workItems.get(root.id).dynamicContract?.frozenContracts;
    expect(stored?.[childA.id]?.outputs[0]?.name).toBe('jwt');
  });

  it('ADV-FRZ-11: multi-producer fanin (A -> C and B -> C) succeeds and validates both inputs', async () => {
    const { rt, service, root, childA, childB, childC } = await setupTestEnvironment();

    const contractA: TaskInterfaceContract = {
      contractId: childA.id,
      subsystem: 'config',
      version: '1.0.0',
      inputs: [],
      outputs: [{ name: 'endpoint', type: 'string', description: 'api endpoint', required: true }],
      sideEffects: [],
      invariants: [],
    };
    const contractB: TaskInterfaceContract = {
      contractId: childB.id,
      subsystem: 'creds',
      version: '1.0.0',
      inputs: [],
      outputs: [{ name: 'apiKey', type: 'string', description: 'secret key', required: true }],
      sideEffects: [],
      invariants: [],
    };
    const contractC: TaskInterfaceContract = {
      contractId: childC.id,
      subsystem: 'client',
      version: '1.0.0',
      inputs: [
        { name: 'endpoint', type: 'string', sourceTaskKey: childA.id, description: '', required: true },
        { name: 'apiKey', type: 'string', sourceTaskKey: childB.id, description: '', required: true },
      ],
      outputs: [],
      sideEffects: [],
      invariants: [],
    };

    expect(() =>
      service.freeze(root.id, [childA.id, childB.id, childC.id], { agentId: null, revision: null }, 'test', [
        contractA,
        contractB,
        contractC,
      ]),
    ).not.toThrow();

    const stored = rt.workItems.get(root.id).dynamicContract?.frozenContracts;
    expect(stored?.[childC.id]?.inputs).toHaveLength(2);
  });
});

describe('Adversarial 2: DynamicContract Serialization Edge Cases', () => {
  it('ADV-SER-01: roundtrips unicode, CJK, Hungarian accents, German umlauts, and emojis', async () => {
    const { rt, service, root, childA } = await setupTestEnvironment();

    const exoticContract: TaskInterfaceContract = {
      contractId: childA.id,
      subsystem: 'árvíztűrő-tükörfúrógép-システム-Überprüfung',
      version: '1.0.0',
      inputs: [
        {
          name: 'bemenőAdat',
          type: 'FelhasználóProfil',
          description: 'Hosszú ő és ű betűs leírás: árvíztűrő tükörfúrógép',
          required: true,
          defaultValue: 'alapértelmezett',
        },
        {
          name: 'cjkInput',
          type: 'ユーザーデータ',
          description: '日本語の説明文：認証トークンと暗号化キー',
          required: false,
        },
      ],
      outputs: [
        {
          name: 'emojiPayload',
          type: 'Payload🚀🔥',
          description: 'Contains complex emojis: 🚀 💻 🛡️ 🔍 and math symbols: ∑ ∏ ∫ ≈ ≠',
          required: true,
          schemaText: 'interface Payload { icon: "🚀"; status: "ok" }',
        },
        {
          name: 'germanOutput',
          type: 'Maßstab',
          description: 'Größenmaßstab für Äpfel, Öle und süße Träume',
          required: true,
        },
      ],
      sideEffects: [
        'Helyi adatbázis frissítése / Aktualisierung der Datenbank / データベースの更新',
        'Emoji event emitted: ⚡',
      ],
      invariants: [
        'Érvényességi idő > 0 && Gültigkeitsdauer > 0',
        'Invariáns ellenőrzés 100%-os biztonsággal',
      ],
    };

    service.freeze(root.id, [childA.id], { agentId: null, revision: null }, 'test', [exoticContract]);

    const retrieved = rt.workItems.get(root.id);
    const contract = retrieved.dynamicContract?.frozenContracts?.[childA.id];
    expect(contract).toBeDefined();
    expect(contract?.subsystem).toBe('árvíztűrő-tükörfúrógép-システム-Überprüfung');
    expect(contract?.inputs[0]?.description).toBe('Hosszú ő és ű betűs leírás: árvíztűrő tükörfúrógép');
    expect(contract?.inputs[1]?.name).toBe('cjkInput');
    expect(contract?.inputs[1]?.description).toBe('日本語の説明文：認証トークンと暗号化キー');
    expect(contract?.outputs[0]?.description).toContain('🚀 💻 🛡️ 🔍');
    expect(contract?.outputs[1]?.description).toBe('Größenmaßstab für Äpfel, Öle und süße Träume');
    expect(contract?.sideEffects[0]).toContain('Aktualisierung der Datenbank');
    expect(contract?.invariants[0]).toContain('Gültigkeitsdauer > 0');
  });

  it('ADV-SER-02: roundtrips quotes, escaped backslashes, control characters, and injection attempts', async () => {
    const { rt, service, root, childA } = await setupTestEnvironment();

    const trickyContract: TaskInterfaceContract = {
      contractId: childA.id,
      subsystem: 'security-quotes',
      version: '1.0.0',
      inputs: [
        {
          name: 'quotesParam',
          type: 'string',
          description: 'Single \'quote\', double "quote", backtick `tick`, backslash \\ and \\\\path',
          required: true,
          defaultValue: '{"nested": "json", "escaped": "\\\""}',
        },
        {
          name: 'multilineParam',
          type: 'string',
          description: 'Line 1\r\nLine 2\tTabbed\nLine 3',
          required: false,
        },
      ],
      outputs: [
        {
          name: 'xssSqlOutput',
          type: 'string',
          description: '<script>alert("xss")</script>; DROP TABLE work_items; --',
          required: true,
          schemaText: 'SELECT * FROM "users" WHERE \'1\'=\'1\'',
        },
      ],
      sideEffects: ['Writes to C:\\Program Files\\Orqestria\\config.json'],
      invariants: ['Regex matches: /^[a-z0-9_\\-\\.]+$/i'],
    };

    service.freeze(root.id, [childA.id], { agentId: null, revision: null }, 'test', [trickyContract]);

    const retrieved = rt.workItems.get(root.id);
    const contract = retrieved.dynamicContract?.frozenContracts?.[childA.id];
    expect(contract).toBeDefined();
    expect(contract?.inputs[0]?.description).toBe(
      'Single \'quote\', double "quote", backtick `tick`, backslash \\ and \\\\path',
    );
    expect(contract?.inputs[0]?.defaultValue).toBe('{"nested": "json", "escaped": "\\\""}');
    expect(contract?.inputs[1]?.description).toBe('Line 1\r\nLine 2\tTabbed\nLine 3');
    expect(contract?.outputs[0]?.description).toBe('<script>alert("xss")</script>; DROP TABLE work_items; --');
    expect(contract?.outputs[0]?.schemaText).toBe('SELECT * FROM "users" WHERE \'1\'=\'1\'');
    expect(contract?.sideEffects[0]).toBe('Writes to C:\\Program Files\\Orqestria\\config.json');
    expect(contract?.invariants[0]).toBe('Regex matches: /^[a-z0-9_\\-\\.]+$/i');
  });

  it('ADV-SER-03: preserves frozenContracts through SQLite json_set (raiseDynamicAllowance)', async () => {
    const { rt, service, root, childA } = await setupTestEnvironment();

    const contractA: TaskInterfaceContract = {
      contractId: childA.id,
      subsystem: 'storage',
      version: '1.0.0',
      inputs: [],
      outputs: [{ name: 'token', type: 'string', description: 'Bearer "token" with special chars: 🌟', required: true }],
      sideEffects: ['Side effect with quotes: "none"'],
      invariants: ['Invariant: token.length > 0'],
    };

    service.freeze(root.id, [childA.id], { agentId: null, revision: null }, 'test', [contractA]);

    const initial = rt.workItems.get(root.id);
    const oldLimit = initial.dynamicContract!.maxExecutions;

    // Call raiseDynamicAllowance which uses SQLite's json_set function on dynamic_contract column
    const raised = rt.workItems.raiseDynamicAllowance(root.id, oldLimit + 20, 'test');
    expect(raised.dynamicContract!.maxExecutions).toBe(oldLimit + 20);

    // Verify frozenContracts was NOT mangled or lost during json_set
    expect(raised.dynamicContract?.frozenContracts).toBeDefined();
    const contract = raised.dynamicContract?.frozenContracts?.[childA.id];
    expect(contract?.outputs[0]?.description).toBe('Bearer "token" with special chars: 🌟');
    expect(contract?.sideEffects[0]).toBe('Side effect with quotes: "none"');
    expect(contract?.invariants[0]).toBe('Invariant: token.length > 0');
  });

  it('ADV-SER-04: max boundary sizes roundtrip cleanly through persistence', async () => {
    const { rt, service, root, childA } = await setupTestEnvironment();

    const maxContract: TaskInterfaceContract = {
      contractId: 'c'.repeat(64),
      subsystem: 's'.repeat(100),
      version: '999.888.777',
      inputs: Array.from({ length: 50 }, (_, i) => ({
        name: `in_${i}_${'a'.repeat(80)}`.slice(0, 100),
        type: `Type_${'b'.repeat(480)}`.slice(0, 500),
        description: 'd'.repeat(1000),
        required: true,
        defaultValue: 'v'.repeat(200),
      })),
      outputs: Array.from({ length: 50 }, (_, i) => ({
        name: `out_${i}_${'x'.repeat(80)}`.slice(0, 100),
        type: `TypeOut_${'y'.repeat(480)}`.slice(0, 500),
        description: 'o'.repeat(1000),
        required: true,
        schemaText: 's'.repeat(4000),
      })),
      sideEffects: Array.from({ length: 20 }, (_, i) => `side_effect_${i}_${'e'.repeat(450)}`.slice(0, 500)),
      invariants: Array.from({ length: 20 }, (_, i) => `invariant_${i}_${'v'.repeat(450)}`.slice(0, 500)),
    };

    service.freeze(root.id, [childA.id], { agentId: null, revision: null }, 'test', [maxContract]);

    const fresh = rt.workItems.get(root.id);
    const contract = fresh.dynamicContract?.frozenContracts?.[maxContract.contractId];
    expect(contract).toBeDefined();
    expect(contract?.contractId.length).toBe(64);
    expect(contract?.subsystem.length).toBe(100);
    expect(contract?.inputs).toHaveLength(50);
    expect(contract?.outputs).toHaveLength(50);
    expect(contract?.sideEffects).toHaveLength(20);
    expect(contract?.invariants).toHaveLength(20);
    expect(contract?.outputs[0]?.schemaText?.length).toBe(4000);
  });
});

describe('Adversarial 3: Backward Compatibility (4-argument calls and Dynamic methods)', () => {
  it('ADV-BC-01: 4-argument freeze() works identically, frozenContracts is undefined', async () => {
    const { rt, service, root, childA, childB } = await setupTestEnvironment();

    service.freeze(root.id, [childA.id, childB.id], { agentId: null, revision: null }, 'test');

    const rootItem = rt.workItems.get(root.id);
    expect(rootItem.dynamicContract).toBeDefined();
    expect(rootItem.dynamicContract?.frozenContracts).toBeUndefined();

    const childAItem = rt.workItems.get(childA.id);
    expect(childAItem.dynamicContract).toBeDefined();
    expect(childAItem.dynamicContract?.frozenContracts).toBeUndefined();

    // Verify DynamicTaskService methods work as expected
    expect(service.remaining(rootItem)).toBeGreaterThan(0);
    expect(service.childrenDone(rootItem)).toBe(false);
  });

  it('ADV-BC-02: 5-argument freeze() with explicit undefined frozenContracts works as 4-argument', async () => {
    const { rt, service, root, childA } = await setupTestEnvironment();

    service.freeze(root.id, [childA.id], { agentId: null, revision: null }, 'test', undefined);

    const rootItem = rt.workItems.get(root.id);
    expect(rootItem.dynamicContract).toBeDefined();
    expect(rootItem.dynamicContract?.frozenContracts).toBeUndefined();
  });
});


/**
 * Shared E2E Test Harness for Orqestria Multi-Agent Runtime.
 * Provides isolated runtime environments, synthetic contract fixtures, and assertion helpers.
 * Complies with AGENTS.md: zero mock noise, pure contract fixtures, and isolated SQLite instances.
 */
import { expect } from 'vitest';
import type { Runtime } from '../../src/runtime.ts';
import { scratchDir, cleanup, makeRuntime } from '../helpers.ts';
import type { WorkItem } from '../../src/workItems.ts';
import { DynamicTaskService, type MilestonePartition } from '../../src/workflow/dynamicTasks.ts';
import type {
  TaskInterfaceContract,
  ContractInputBinding,
  ContractOutputDescriptor,
  HeavyweightCandidate,
  ContractCompatibilityResult,
} from '../../src/workflow/taskContract.ts';
import {
  taskInterfaceContractSchema,
  contractParameterSchema,
  contractInputBindingSchema,
  contractOutputDescriptorSchema,
  isHeavyweightMachineryEnabled,
  validateContractCompatibility,
  validateInterfaceCompatibility,
} from '../../src/workflow/taskContract.ts';
import type { LadderClass, LadderState, LadderStep } from '../../src/workflow/recoveryLadder.ts';
import {
  ladderVerdict,
  ladderStepped,
  classOf,
  LADDER_NO_PROGRESS_MS,
} from '../../src/workflow/recoveryLadder.ts';

// Re-export core contract schemas and functions for test consumers
export {
  taskInterfaceContractSchema,
  contractParameterSchema,
  contractInputBindingSchema,
  contractOutputDescriptorSchema,
  isHeavyweightMachineryEnabled,
  validateContractCompatibility,
  validateInterfaceCompatibility,
  DynamicTaskService,
};
export type {
  TaskInterfaceContract,
  ContractInputBinding,
  ContractOutputDescriptor,
  HeavyweightCandidate,
  ContractCompatibilityResult,
  MilestonePartition,
};

// ---------------------------------------------------------------------------
// Fixture Factories
// ---------------------------------------------------------------------------

/**
 * Creates a valid, strongly-typed TaskInterfaceContract fixture with customizable overrides.
 */
export function createTestContract(overrides: Partial<TaskInterfaceContract> = {}): TaskInterfaceContract {
  return {
    contractId: 'contract-default-id',
    subsystem: 'billing-engine',
    version: '1.0.0',
    inputs: [],
    outputs: [],
    sideEffects: [],
    invariants: [],
    ...overrides,
  };
}

/**
 * Creates a valid producer/consumer contract pair for compatibility testing.
 */
export function createContractPair(options: {
  producerId?: string;
  consumerId?: string;
  producerOutputs?: TaskInterfaceContract['outputs'];
  consumerInputs?: TaskInterfaceContract['inputs'];
  producerInvariants?: string[];
  consumerInvariants?: string[];
} = {}): { producer: TaskInterfaceContract; consumer: TaskInterfaceContract } {
  const producerId = options.producerId ?? 'producer-task';
  const consumerId = options.consumerId ?? 'consumer-task';

  const producer = createTestContract({
    contractId: producerId,
    subsystem: 'payment-processor',
    outputs: options.producerOutputs ?? [
      { name: 'transactionToken', type: 'string', description: 'Authorization token', required: true },
      { name: 'amountCharged', type: 'number', description: 'Amount in cents', required: true },
    ],
    invariants: options.producerInvariants ?? ['amountCharged >= 0'],
  });

  const consumer = createTestContract({
    contractId: consumerId,
    subsystem: 'receipt-generator',
    inputs: options.consumerInputs ?? [
      {
        name: 'token',
        type: 'string',
        description: 'Payment token',
        required: true,
        sourceTaskKey: producerId,
        sourceOutputName: 'transactionToken',
      },
      {
        name: 'amount',
        type: 'number',
        description: 'Amount charged',
        required: true,
        sourceTaskKey: producerId,
        sourceOutputName: 'amountCharged',
      },
    ],
    invariants: options.consumerInvariants ?? ['amount >= 0'],
  });

  return { producer, consumer };
}

// ---------------------------------------------------------------------------
// Assertion Helpers
// ---------------------------------------------------------------------------

/**
 * Asserts that a value satisfies the TaskInterfaceContract schema.
 */
export function assertValidContract(contract: unknown): asserts contract is TaskInterfaceContract {
  const result = taskInterfaceContractSchema.safeParse(contract);
  if (!result.success) {
    throw new Error(`Contract validation failed: ${JSON.stringify(result.error.issues, null, 2)}`);
  }
}

/**
 * Asserts that contract compatibility matches the expected outcome.
 */
export function assertContractCompatibility(
  consumer: TaskInterfaceContract,
  producer: TaskInterfaceContract,
  expected: { compatible: boolean; mismatchesCount?: number; mismatchIncludes?: string },
): void {
  const result = validateContractCompatibility(consumer, producer);
  expect(result.compatible).toBe(expected.compatible);
  if (expected.mismatchesCount !== undefined) {
    expect(result.mismatches.length).toBe(expected.mismatchesCount);
  }
  if (expected.mismatchIncludes !== undefined) {
    const found = result.mismatches.some((m) => m.includes(expected.mismatchIncludes!));
    expect(found).toBe(true);
  }
}

/**
 * Asserts that weight-gating returns the expected boolean flag for a work item.
 */
export function assertWeightGating(item: HeavyweightCandidate | undefined, expectedEnabled: boolean): void {
  expect(isHeavyweightMachineryEnabled(item)).toBe(expectedEnabled);
}

// ---------------------------------------------------------------------------
// Isolated Runtime Context for Workflow Tests
// ---------------------------------------------------------------------------

export interface E2ERuntimeContext {
  dir: string;
  runtime: Runtime;
  cleanup: () => void;
}

/**
 * Creates an isolated E2E Runtime context with a fresh scratch directory and safe scripted backend.
 * Zero real CLI access; clean teardown helper.
 */
export function createE2ERuntimeContext(): E2ERuntimeContext {
  const dir = scratchDir();
  const runtime = makeRuntime(dir);
  return {
    dir,
    runtime,
    cleanup: () => {
      cleanup(dir);
    },
  };
}

// ---------------------------------------------------------------------------
// Milestone Sub-Orchestration Fixtures
// ---------------------------------------------------------------------------

/**
 * Instantiates DynamicTaskService connected to the given runtime.
 */
export function createDynamicTaskService(runtime: Runtime): DynamicTaskService {
  return new DynamicTaskService(runtime as any);
}

export interface MilestoneHierarchyFixtureOptions {
  milestonesCount?: number;
  subtasksPerMilestone?: number;
  rootWeight?: 'heavy' | 'normal' | 'light';
  milestoneBudget?: number;
}

export interface MilestoneHierarchyContext {
  rootEpic: WorkItem;
  milestones: Array<{
    subOrchestrator: WorkItem;
    subtasks: WorkItem[];
    partition: MilestonePartition;
  }>;
  service: DynamicTaskService;
}

/**
 * Creates a structured multi-milestone hierarchy for sub-orchestration testing.
 */
export async function createMilestoneHierarchyFixture(
  ctx: E2ERuntimeContext,
  projectId: string,
  options: MilestoneHierarchyFixtureOptions = {},
): Promise<MilestoneHierarchyContext> {
  const { runtime: rt } = ctx;
  const milestonesCount = options.milestonesCount ?? 2;
  const subtasksPerMilestone = options.subtasksPerMilestone ?? 2;
  const rootWeight = options.rootWeight ?? 'heavy';
  const milestoneBudget = options.milestoneBudget ?? 40;

  const rootEpic = rt.workItems.create({
    projectId,
    type: 'epic',
    title: 'E2E Architecture Epic',
    acceptance: Array.from({ length: milestonesCount }, (_, i) => `Milestone ${i + 1} complete`),
    runPolicy: { weight: rootWeight },
  }, 'test');
  rt.db.prepare("UPDATE work_items SET template = 'dynamic' WHERE id = ?").run(rootEpic.id);

  const milestones: MilestoneHierarchyContext['milestones'] = [];

  for (let i = 0; i < milestonesCount; i++) {
    const mIdx = i + 1;
    const subOrch = rt.workItems.create({
      projectId,
      type: 'task',
      title: `Milestone M${mIdx} Sub-Orchestrator`,
      acceptance: [`Milestone ${mIdx} complete`],
      parentId: rootEpic.id,
      template: 'dynamic',
      runPolicy: { weight: rootWeight },
    }, 'test');

    const subtasks: WorkItem[] = [];
    for (let j = 0; j < subtasksPerMilestone; j++) {
      const sIdx = j + 1;
      const subtask = rt.workItems.create({
        projectId,
        type: 'task',
        title: `M${mIdx} Subtask ${sIdx}`,
        acceptance: [`M${mIdx} S${sIdx} complete`],
        parentId: subOrch.id,
        template: 'dynamic',
      }, 'test');
      subtasks.push(subtask);
    }

    milestones.push({
      subOrchestrator: subOrch,
      subtasks,
      partition: {
        key: `milestone-${mIdx}`,
        subOrchestratorItemId: subOrch.id,
        budget: milestoneBudget,
        subtaskIds: subtasks.map((s) => s.id),
      },
    });
  }

  const service = createDynamicTaskService(rt);

  return { rootEpic, milestones, service };
}

export const createContractFixture = createTestContract;

export function createConsumerBindingFixture(
  producerId: string,
  producerVersion: string,
  bindings: Array<{
    inputName: string;
    expectedType: string;
    sourceContractId: string;
    sourceOutputName: string;
    required?: boolean;
  }>
): TaskInterfaceContract {
  return createTestContract({
    contractId: `consumer-${producerId}`,
    subsystem: 'consumer-system',
    version: '1.0.0',
    inputs: bindings.map((b) => ({
      name: b.inputName,
      type: b.expectedType,
      description: `Bound to ${b.sourceContractId}.${b.sourceOutputName}`,
      required: b.required ?? true,
      sourceTaskKey: b.sourceContractId,
      sourceOutputName: b.sourceOutputName,
    })),
  });
}

export function createAccountingSampleFixture(
  entriesCount: number = 5,
  options?: { forceImbalance?: boolean; forceGap?: boolean }
): string {
  const entries = [];
  let baseSeq = 1001;
  for (let i = 0; i < entriesCount; i++) {
    const seq = options?.forceGap && i === 2 ? baseSeq + 3 : baseSeq + i;
    const amount = 1000 * (i + 1);
    entries.push({
      sequence: seq,
      entry_id: `TXN-${seq}`,
      account_debit: `111-${i}`,
      account_credit: `381-${i}`,
      debit: amount,
      credit: options?.forceImbalance && i === entriesCount - 1 ? amount + 50 : amount,
      currency: 'HUF',
      effective_date: '2026-03-31',
    });
  }
  return JSON.stringify(entries, null, 2);
}

export {
  ladderVerdict,
  ladderStepped,
  classOf,
  LADDER_NO_PROGRESS_MS,
  type LadderClass,
  type LadderState,
  type LadderStep,
};


/**
 * Frozen Interface Contracts and weight-gating predicates for Orqestria's multi-agent workflow.
 * Pure module: zero side-effects, type-only dependencies on workItems, sub-millisecond execution.
 */
import { z } from 'zod';
import type { Weight, WorkItemType } from '../workItems.ts';

/**
 * Parameter or field descriptor for frozen interface contracts.
 */
export const contractParameterSchema = z.object({
  name: z.string().trim().min(1).max(100),
  type: z.string().trim().min(1).max(500),
  description: z.string().trim().max(1000).default(''),
  required: z.boolean().default(true),
  defaultValue: z.string().max(200).optional(),
});
export type ContractParameter = z.infer<typeof contractParameterSchema>;

/**
 * Input binding for a task, optionally sourcing data from an upstream subtask.
 */
export const contractInputBindingSchema = contractParameterSchema.extend({
  sourceTaskKey: z.string().trim().max(40).optional(),
  sourceOutputName: z.string().trim().max(100).optional(),
});
export type ContractInputBinding = z.infer<typeof contractInputBindingSchema>;

/**
 * Output descriptor for a task, detailing guarantees provided to downstream consumers.
 */
export const contractOutputDescriptorSchema = contractParameterSchema.extend({
  schemaText: z.string().max(4000).optional(),
});
export type ContractOutputDescriptor = z.infer<typeof contractOutputDescriptorSchema>;

// keyword-ok: semantic version machine format
const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;

/**
 * Formal frozen interface contract governing a planned subtask.
 */
export const taskInterfaceContractSchema = z.object({
  contractId: z.string().trim().min(1).max(64),
  subsystem: z.string().trim().min(1).max(100),
  version: z.string().trim().regex(SEMVER_PATTERN).default('1.0.0'),
  inputs: z.array(contractInputBindingSchema).max(50).default([]),
  outputs: z.array(contractOutputDescriptorSchema).max(50).default([]),
  sideEffects: z.array(z.string().trim().max(500)).max(20).default([]),
  invariants: z.array(z.string().trim().max(500)).max(20).default([]),
});
export type TaskInterfaceContract = z.infer<typeof taskInterfaceContractSchema>;

export interface ContractCompatibilityMismatch {
  consumerInput: string;
  producerOutput?: string;
  reason: string;
}

export interface ContractCompatibilityResult {
  compatible: boolean;
  mismatches: ContractCompatibilityMismatch[];
}

/**
 * Validates interface compatibility for a single consumer input binding against a producer contract.
 */
export function validateInterfaceCompatibility(
  producerContract: TaskInterfaceContract,
  consumerContract: TaskInterfaceContract,
  consumerInputBinding: ContractInputBinding,
): ContractCompatibilityResult {
  const targetOutputName = consumerInputBinding.sourceOutputName ?? consumerInputBinding.name;
  const targetOutput = producerContract.outputs.find((o) => o.name === targetOutputName);

  if (!targetOutput) {
    const isOptional = !consumerInputBinding.required || consumerInputBinding.defaultValue !== undefined;
    if (isOptional) {
      return { compatible: true, mismatches: [] };
    }
    return {
      compatible: false,
      mismatches: [
        {
          consumerInput: consumerInputBinding.name,
          reason: `Producer '${producerContract.contractId}' has no matching output '${targetOutputName}'`,
        },
      ],
    };
  }

  const normConsumer = consumerInputBinding.type.replace(/\s+/g, '').toLowerCase();
  const normProducer = targetOutput.type.replace(/\s+/g, '').toLowerCase();

  const isCompatible =
    normConsumer === normProducer ||
    normConsumer === 'unknown' ||
    normConsumer === 'any' ||
    normProducer === 'any';

  if (!isCompatible) {
    return {
      compatible: false,
      mismatches: [
        {
          consumerInput: consumerInputBinding.name,
          producerOutput: targetOutput.name,
          reason: `Type mismatch: expected '${consumerInputBinding.type}', producer provides '${targetOutput.type}'`,
        },
      ],
    };
  }

  return { compatible: true, mismatches: [] };
}

export interface ContractCompatibilityOptions {
  /**
   * If true, consumer is permitted to mutate or relax producer invariants without triggering a compatibility error.
   * Defaults to false (fail-closed invariant verification).
   */
  allowInvariantRelaxation?: boolean;
}

/**
 * Normalizes an invariant string for deterministic comparison.
 */
function normalizeInvariant(inv: string): string {
  return inv.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Extracts the subject identifier from an invariant predicate (e.g. 'balance >= 0' -> 'balance').
 */
// keyword-ok: contract invariant identifier syntax
const INVARIANT_IDENTIFIER_PATTERN = /^([a-zA-Z0-9_$]+)/;

function extractInvariantSubject(invariant: string): string {
  const match = invariant.trim().match(INVARIANT_IDENTIFIER_PATTERN);
  return match && match[1] ? match[1].toLowerCase() : invariant.trim().toLowerCase();
}

/**
 * Validates holistic compatibility between a consumer contract and a producer contract.
 */
export function validateContractCompatibility(
  consumer: TaskInterfaceContract,
  producer: TaskInterfaceContract,
  options?: ContractCompatibilityOptions,
): { compatible: boolean; mismatches: string[] } {
  const mismatches: string[] = [];

  const relevantInputs = consumer.inputs.filter((input) => {
    if (input.sourceTaskKey) {
      return input.sourceTaskKey === producer.contractId || input.sourceTaskKey === producer.subsystem;
    }
    const targetOutputName = input.sourceOutputName ?? input.name;
    return producer.outputs.some((o) => o.name === targetOutputName);
  });

  for (const input of relevantInputs) {
    const res = validateInterfaceCompatibility(producer, consumer, input);
    if (!res.compatible) {
      for (const m of res.mismatches) {
        mismatches.push(m.reason);
      }
    }
  }

  // Verify invariant compatibility
  if (!options?.allowInvariantRelaxation && producer.invariants.length > 0 && consumer.invariants.length > 0) {
    for (const pInv of producer.invariants) {
      const normP = normalizeInvariant(pInv);
      const exactMatch = consumer.invariants.some((cInv) => normalizeInvariant(cInv) === normP);
      if (exactMatch) {
        continue;
      }

      // Check if consumer defined a mutated invariant for the same subject
      const pSubject = extractInvariantSubject(pInv);
      const mutatedCInv = consumer.invariants.find((cInv) => extractInvariantSubject(cInv) === pSubject);
      if (mutatedCInv) {
        mismatches.push(
          `Contract invariant mutation: consumer invariant '${mutatedCInv}' mutates producer invariant '${pInv}'`,
        );
      }
    }
  }

  return {
    compatible: mismatches.length === 0,
    mismatches,
  };
}

export type HeavyweightCandidate = {
  runPolicy?: { weight?: Weight | string };
  weight?: Weight | string;
  type?: WorkItemType | string;
};

/**
 * Returns true ONLY for weight === 'heavy' or type === 'epic'.
 * Returns false for 'light' and 'normal' (zero overhead).
 */
export function isHeavyweightMachineryEnabled(item?: HeavyweightCandidate): boolean {
  if (!item) return false;
  const weight = item.runPolicy?.weight ?? item.weight;
  return weight === 'heavy' || item.type === 'epic';
}

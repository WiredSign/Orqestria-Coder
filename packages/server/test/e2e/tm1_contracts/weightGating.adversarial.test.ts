/**
 * Stress probes of the weight gate (which work gets the heavyweight machinery) and of the interface contract's
 * version format and string limits.
 */
import { describe, it, expect } from 'vitest';
import {
  taskInterfaceContractSchema,
  isHeavyweightMachineryEnabled,
  type HeavyweightCandidate,
} from '../../../src/workflow/taskContract.ts';
import {
  createTestContract,
} from '../harness.ts';

describe('Adversarial Suite: Weight-Gating & Contract Format Stress Probes', () => {

  // =========================================================================
  // Dimension 2: Weight Token Variations & Dispatch Precedence
  // =========================================================================
  describe('Dimension 2: Weight Token Variations and Precedence', () => {

    it('ADV-WEIGHT-04: isHeavyweightMachineryEnabled is strictly case-sensitive and rejects padded strings', () => {
      expect(isHeavyweightMachineryEnabled({ weight: 'heavy' })).toBe(true);
      expect(isHeavyweightMachineryEnabled({ weight: 'HEAVY' })).toBe(false);
      expect(isHeavyweightMachineryEnabled({ weight: 'Heavy' })).toBe(false);
      expect(isHeavyweightMachineryEnabled({ weight: ' heavy ' })).toBe(false);
      expect(isHeavyweightMachineryEnabled({ weight: 'ultra' })).toBe(false);
      expect(isHeavyweightMachineryEnabled({ weight: '' })).toBe(false);
      expect(isHeavyweightMachineryEnabled({ weight: 'normal' })).toBe(false);
      expect(isHeavyweightMachineryEnabled({ weight: 'light' })).toBe(false);
    });

    it('ADV-WEIGHT-05: runPolicy.weight strictly overrides top-level weight', () => {
      // runPolicy.weight === 'heavy' overrides top-level 'light'
      expect(isHeavyweightMachineryEnabled({
        runPolicy: { weight: 'heavy' },
        weight: 'light',
      })).toBe(true);

      // runPolicy.weight === 'light' overrides top-level 'heavy'
      expect(isHeavyweightMachineryEnabled({
        runPolicy: { weight: 'light' },
        weight: 'heavy',
      })).toBe(false);

      // runPolicy.weight === 'normal' overrides top-level 'heavy'
      expect(isHeavyweightMachineryEnabled({
        runPolicy: { weight: 'normal' },
        weight: 'heavy',
      })).toBe(false);

      // runPolicy.weight === undefined falls back to top-level weight
      expect(isHeavyweightMachineryEnabled({
        runPolicy: { weight: undefined },
        weight: 'heavy',
      })).toBe(true);
      expect(isHeavyweightMachineryEnabled({
        runPolicy: { weight: undefined },
        weight: 'normal',
      })).toBe(false);
    });

    it('ADV-WEIGHT-06: item.type === "epic" always activates heavyweight machinery regardless of weight token', () => {
      const weights = ['light', 'normal', 'heavy', 'ultra', '', undefined, 'arbitrary'];

      for (const w of weights) {
        const item: HeavyweightCandidate = {
          runPolicy: { weight: w },
          weight: w,
          type: 'epic',
        };
        expect(isHeavyweightMachineryEnabled(item), `Epic with weight '${w}' must enable heavyweight machinery`).toBe(true);
      }
    });

  });

  // =========================================================================
  // Dimension 3: Array Boundary Limits & Element Validation
  // =========================================================================
  describe('Dimension 3: Array Boundary Limits and Element Invariants', () => {

    it('ADV-ARR-07: taskInterfaceContractSchema validates semver machine format and string boundaries', () => {
      // Version must follow \d+\.\d+\.\d+
      expect(taskInterfaceContractSchema.safeParse(createTestContract({ version: '1.0.0' })).success).toBe(true);
      expect(taskInterfaceContractSchema.safeParse(createTestContract({ version: '0.1.25' })).success).toBe(true);
      expect(taskInterfaceContractSchema.safeParse(createTestContract({ version: '10.200.3000' })).success).toBe(true);

      // Invalid versions
      expect(taskInterfaceContractSchema.safeParse(createTestContract({ version: 'v1.0.0' })).success).toBe(false);
      expect(taskInterfaceContractSchema.safeParse(createTestContract({ version: '1.0' })).success).toBe(false);
      expect(taskInterfaceContractSchema.safeParse(createTestContract({ version: '1.0.0-beta' })).success).toBe(false);
      expect(taskInterfaceContractSchema.safeParse(createTestContract({ version: 'latest' })).success).toBe(false);

      // Contract ID and Subsystem lengths
      expect(taskInterfaceContractSchema.safeParse(createTestContract({ contractId: 'x'.repeat(64) })).success).toBe(true);
      expect(taskInterfaceContractSchema.safeParse(createTestContract({ contractId: 'x'.repeat(65) })).success).toBe(false);
      expect(taskInterfaceContractSchema.safeParse(createTestContract({ contractId: '   ' })).success).toBe(false);
    });
  });

});

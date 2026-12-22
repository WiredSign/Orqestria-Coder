/**
 * Tier 1 (Feature Coverage): Weight-Gating Dispatch Filter (Feature 15)
 * Verifies canonical functional paths and zero overhead guarantees for light/normal tasks.
 * Complies with AGENTS.md: zero mock noise, pure contract tests, universal mechanisms.
 */
import { describe, it, expect } from 'vitest';
import {
  isHeavyweightMachineryEnabled,
  assertWeightGating,
} from '../harness.ts';

describe('Feature 15: Weight-Gating Dispatch Filter (Tier 1 Feature Coverage)', () => {
  it('TC-T1-F15-01: enables heavyweight machinery when item weight is heavy', () => {
    // Invariant 15.1: Heavy items activate heavyweight machinery
    const item = { runPolicy: { weight: 'heavy' as const }, type: 'task' as const };
    assertWeightGating(item, true);
    expect(isHeavyweightMachineryEnabled(item)).toBe(true);
  });

  it('TC-T1-F15-02: disables heavyweight machinery for normal weight task (Zero Overhead Invariant)', () => {
    // Invariant 15.1: Normal tasks must suffer ZERO extra overhead
    const item = { runPolicy: { weight: 'normal' as const }, type: 'task' as const };
    assertWeightGating(item, false);
    expect(isHeavyweightMachineryEnabled(item)).toBe(false);
  });

  it('TC-T1-F15-03: disables heavyweight machinery for light weight task (Zero Overhead Invariant)', () => {
    // Invariant 15.1: Light tasks must suffer ZERO extra overhead
    const item = { runPolicy: { weight: 'light' as const }, type: 'task' as const };
    assertWeightGating(item, false);
    expect(isHeavyweightMachineryEnabled(item)).toBe(false);
  });

  it('TC-T1-F15-04: enables heavyweight machinery for epic task regardless of weight', () => {
    // Invariant 15.2: Epics always activate multi-milestone machinery
    const normalEpic = { runPolicy: { weight: 'normal' as const }, type: 'epic' as const };
    assertWeightGating(normalEpic, true);

    const lightEpic = { runPolicy: { weight: 'light' as const }, type: 'epic' as const };
    assertWeightGating(lightEpic, true);
  });

  it('TC-T1-F15-07: behaves deterministically with zero side effects across repeated evaluations', () => {
    // Invariant 15.3: Pure function determinism
    const item = { runPolicy: { weight: 'heavy' as const }, type: 'task' as const };
    const res1 = isHeavyweightMachineryEnabled(item);
    const res2 = isHeavyweightMachineryEnabled(item);
    const res3 = isHeavyweightMachineryEnabled(item);

    expect(res1).toBe(true);
    expect(res2).toBe(true);
    expect(res3).toBe(true);
  });
});

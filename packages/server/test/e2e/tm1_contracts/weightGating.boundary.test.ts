/**
 * Tier 2 (Boundary & Corner Cases): Weight-Gating Dispatch Filter (Feature 15)
 * Verifies edge cases, fallback defaults, shape variations, and fail-safe robustness.
 * Complies with AGENTS.md: zero mock noise, pure contract tests, universal mechanisms.
 */
import { describe, it, expect } from 'vitest';
import {
  isHeavyweightMachineryEnabled,
  assertWeightGating,
} from '../harness.ts';

describe('Feature 15: Weight-Gating Dispatch Filter (Tier 2 Boundary & Corner Cases)', () => {
  it('TC-T2-F15-01: accepts top-level weight without runPolicy wrapper', () => {
    // Both flat { weight } and nested { runPolicy: { weight } } must be recognized
    const flatHeavy = { weight: 'heavy' as const, type: 'task' as const };
    assertWeightGating(flatHeavy, true);

    const flatNormal = { weight: 'normal' as const, type: 'task' as const };
    assertWeightGating(flatNormal, false);
  });

  it('TC-T2-F15-04: safely defaults to non-heavy when runPolicy exists but weight is missing', () => {
    // Work items with an empty or unconfigured runPolicy must default to 'normal'
    const itemWithoutWeight = { runPolicy: {}, type: 'task' as const };
    expect(isHeavyweightMachineryEnabled(itemWithoutWeight)).toBe(false);
  });

  it('TC-T2-F15-05: fails safe on unexpected or malformed weight string', () => {
    // An unrecognized weight token must never accidentally activate heavyweight machinery
    const malformed = { runPolicy: { weight: 'ultra-heavy' }, type: 'task' as const };
    expect(isHeavyweightMachineryEnabled(malformed)).toBe(false);

    const emptyWeight = { runPolicy: { weight: '' }, type: 'task' as const };
    expect(isHeavyweightMachineryEnabled(emptyWeight)).toBe(false);
  });

  it('TC-T2-F15-07: correctly evaluates non-task item types (spike, bug, subtask)', () => {
    // Different work item categories follow standard weight gating
    const heavySpike = { runPolicy: { weight: 'heavy' as const }, type: 'spike' as const };
    expect(isHeavyweightMachineryEnabled(heavySpike)).toBe(true);

    const normalBug = { runPolicy: { weight: 'normal' as const }, type: 'bug' as const };
    expect(isHeavyweightMachineryEnabled(normalBug)).toBe(false);

    const lightSubtask = { runPolicy: { weight: 'light' as const }, type: 'subtask' as const };
    expect(isHeavyweightMachineryEnabled(lightSubtask)).toBe(false);
  });

});

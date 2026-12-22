/** Project-owned Dynamic configuration. Runtime guarantees are never part of this editable shape. */
import { z } from 'zod';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';

/**
 * A Dynamic run is one lead with bounded deterministic repair and a final reviewer who only verifies
 * (docs/single-loop-bench-2026-11-25.hu.md: the loop shape won over 60 runs and became the only one).
 */
export function isDynamicRun(run: { phases: readonly string[] }): boolean {
  return run.phases.includes('dynamic');
}

/** A Dynamic run's failing tests go back to its lead this many times; then it blocks with `tests_rounds`. */
export const DYNAMIC_TEST_FIX_ROUNDS = 3;
/**
 * Past those rounds a Dynamic run's failing tests still go back while each test run marks fewer failures than the one
 * before (owner, 2026-12-18): the work is moving. The run's allowance ends it; an output that marks none proves nothing.
 */
export function fewerFailing(before: Record<string, unknown> | undefined, now: Record<string, unknown>): boolean {
  const was = before?.failingTests, is = now.failingTests;
  return typeof was === 'number' && typeof is === 'number' && is > 0 && is < was;
}
/** How much of a failing test run's output a Dynamic run's lead gets back: all of it, within this bound. */
export const DYNAMIC_TEST_OUTPUT_CHARS = 20_000;

export interface DynamicSettings {
  ownRules: string;
  maxRoundsPerQuestion: number;
  consultsByWeight: { light: number; normal: number; heavy: number };
  reserveShare: number;
}
export type DynamicSettingsPatch = Partial<Omit<DynamicSettings, 'consultsByWeight'>> & { consultsByWeight?: Partial<DynamicSettings['consultsByWeight']> };
export const DEFAULT_DYNAMIC_SETTINGS: Readonly<DynamicSettings> = Object.freeze({
  ownRules: '', maxRoundsPerQuestion: 2,
  consultsByWeight: Object.freeze({ light: 1, normal: 3, heavy: 5 }), reserveShare: 0.2,
});
export const DYNAMIC_BOUNDS = Object.freeze({ ownRules: { maxLength: 16_000 }, maxRoundsPerQuestion: { min: 1, max: 3 }, consultsByWeight: { min: 0, max: 10 }, reserveShare: { min: 0, max: 0.5 } });
const consult = z.number().int().min(0).max(10);
const weights = z.object({ light: consult, normal: consult, heavy: consult }).strict();
export const dynamicSettingsSchema = z.object({ ownRules: z.string().max(16_000), maxRoundsPerQuestion: z.number().int().min(1).max(3), consultsByWeight: weights, reserveShare: z.number().min(0).max(0.5) }).strict();
export const dynamicPatchSchema = dynamicSettingsSchema.partial().extend({ consultsByWeight: weights.partial().refine(value => Object.keys(value).length > 0).optional() }).strict().refine(value => Object.keys(value).length > 0);
export const dynamicUpdateSchema = z.object({ expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), patch: dynamicPatchSchema, reason: z.string().trim().min(1).max(2000) }).strict();
export const dynamicResetSchema = dynamicUpdateSchema.omit({ patch: true });
export function validateDynamicSettings(input: unknown): DynamicSettings {
  const parsed = dynamicSettingsSchema.safeParse(input);
  if (!parsed.success) throw new DomainError('validation_error', m.srv_dynamic_invalid_settings());
  return parsed.data;
}
export function validateDynamicPatch(input: unknown): DynamicSettingsPatch {
  const parsed = dynamicPatchSchema.safeParse(input);
  if (!parsed.success) throw new DomainError('validation_error', m.srv_dynamic_invalid_settings());
  return parsed.data;
}

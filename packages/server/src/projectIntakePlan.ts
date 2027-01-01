import { z } from 'zod';
/** Room for a large project: one plan text and the items of one list (the prompt names the same bounds). */
export const PLAN_TEXT_MAX = 4000;
export const PLAN_LIST_MAX = 24;
export const PLAN_ACCEPTANCE_MAX = 8;
const text = z.string().trim().max(PLAN_TEXT_MAX);
/** A list written longer than its bound keeps every item: the overflow joins the last one. */
const bounded = (max: number) => z.preprocess(
  (value) => Array.isArray(value) && value.length > max && value.every((item) => typeof item === 'string')
    ? [...value.slice(0, max - 1), value.slice(max - 1).join('; ')] : value,
  z.array(text).max(max));
const list = bounded(PLAN_LIST_MAX).default([]);
export const intakeOperationsSchema = z.object({
  target: z.enum(['undecided', 'local', 'later', 'production']).default('undecided'),
  debugging: z.enum(['undecided', 'off', 'investigate', 'fix']).default('undecided'),
  security: z.enum(['undecided', 'off', 'investigate', 'fix']).default('undecided'),
}).strict();
export const intakePlanSchema = z.object({
  executionIntent: z.enum(['discuss', 'plan', 'build']).default('discuss'),
  mission: text.default(''), audience: list, journeys: list, environment: list,
  firstVersion: list, later: list, success: list, constraints: list, assumptions: list, openQuestions: list,
  foundation: z.object({ strategy: z.enum(['undecided', 'blank', 'adapt', 'compare']).default('undecided'), reason: text.default('') }).strict().default({ strategy: 'undecided', reason: '' }),
  leader: z.object({ agentId: z.string().max(100), reason: text, instructions: z.string().max(16000) }).strict().nullable().default(null),
  team: z.array(z.object({ agentId: z.string().max(100), responsibility: text }).strict()).max(16).default([]),
  operations: intakeOperationsSchema.default({ target: 'undecided', debugging: 'undecided', security: 'undecided' }),
  initialTasks: z.array(z.object({ title: z.string().trim().min(1).max(200), description: text, acceptance: bounded(PLAN_ACCEPTANCE_MAX) }).strict()).max(8).default([]),
}).strict();
export const intakeLaunchSchema = z.object({ createTask: z.boolean().default(false), startTask: z.boolean().default(false), operations: intakeOperationsSchema.optional() }).strict().refine(v => !v.startTask || v.createTask);
export type IntakePlan = z.infer<typeof intakePlanSchema>;
export type IntakeLaunch = z.infer<typeof intakeLaunchSchema>;

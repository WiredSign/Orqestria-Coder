import { expect, it } from 'vitest';
import { intakePlanSchema, intakeLaunchSchema } from '../src/projectIntakePlan.ts';
import { intakeCoachingInstructions, intakeProductKnowledge } from '../src/projectIntakeCoaching.ts';
it('bounds structured discovery and keeps operational choices undecided until answered', () => {
  const plan = intakePlanSchema.parse({});
  expect(plan.operations).toEqual({ target: 'undecided', debugging: 'undecided', security: 'undecided' });
  expect(plan.openQuestions).toEqual([]);
  expect(intakePlanSchema.safeParse({ mission: 'x'.repeat(5000) }).success).toBe(false);
  expect(intakeLaunchSchema.parse({})).toEqual({ createTask: false, startTask: false });
  expect(intakeLaunchSchema.safeParse({ startTask: true }).success).toBe(false);
});
it('supplies discovery, grounded capability knowledge and no invented research or deployment approval', () => {
  expect(intakeCoachingInstructions).toContain('mission');
  expect(intakeCoachingInstructions).toContain('one main question');
  expect(intakeCoachingInstructions).toContain('Never claim research');
  expect(intakeProductKnowledge()).toEqual(expect.arrayContaining([expect.objectContaining({ route: '#/publish' }), expect.objectContaining({ route: '#/errors' }), expect.objectContaining({ route: '#/project-security' })]));
});

it('treats a delegated build as authority for reversible team and foundation choices', () => {
  expect(intakeCoachingInstructions).toContain('For a build mandate, select the smallest suitable team');
  expect(intakeCoachingInstructions).toContain('do not make team acceptance a prerequisite');
  expect(intakeCoachingInstructions).toContain('choose a reversible foundation assumption');
  expect(intakeCoachingInstructions).toContain('Unconfigured optional monitoring is not a blocker');
});

it('keeps capability links aligned with the actual navigation', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../../ui/app/index.html', import.meta.url), 'utf8');
  for (const page of intakeProductKnowledge()) expect(html).toContain(`href="${page.route}"`);
});

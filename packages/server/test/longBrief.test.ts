import { expect, it } from 'vitest';
import { parse, schemas } from '../src/http.ts';
import { recommendationInput } from '../src/catalog/repositoryRecommendations.ts';
import { DomainError } from '../src/errors.ts';
import { BRIEF_TEXT_MAX } from '../src/textLimits.ts';

const plan = 'Every sample gets a label before it enters the cold store.\n'.repeat(500);

it('takes a whole project plan wherever a person can paste one', () => {
  expect(plan.length).toBeGreaterThan(20_000);
  expect(parse(schemas.createWorkItem, { type: 'task', title: 'Cold store', description: plan }).description).toBe(plan);
  expect(parse(schemas.updateWorkItem, { description: plan }).description).toBe(plan);
  expect(parse(schemas.setupProject, { mode: 'new', name: 'Lab', location: '~/Projects', description: plan })).toMatchObject({ description: plan });
  expect(parse(schemas.chatMessage, { message: plan }).message).toBe(plan.trim());
  expect(recommendationInput.safeParse({ description: plan, locale: 'en' }).success).toBe(true);
});

it('says how long a text may be when it is too long, instead of an unexplained refusal', () => {
  const send = () => parse(schemas.updateWorkItem, { description: 'x'.repeat(BRIEF_TEXT_MAX + 5) });
  expect(send).toThrow(DomainError);
  expect(send).toThrow('This text is too long: 100,005 characters, at most 100,000 fit here. Shorten it, or attach it as a file.');
  expect(() => parse(schemas.updateWorkItem, { title: 7 })).toThrow('Invalid request body');
});

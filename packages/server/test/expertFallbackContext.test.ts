import { describe, expect, it } from 'vitest';
import { extractLeadQuestion } from '../src/workflow/leadQuestion.ts';

const question = (extra: Record<string, unknown>) => '```orqestria-question\n' + JSON.stringify({ agent: 'Reviewer', question: 'Which choice serves the release goal?', questionId: 'release-goal-choice', role: 'opinion', ...extra }) + '\n```';

describe('Dynamic fallback context contract', () => {
  it.each(['question', 'goals', 'run'])('retains the explicit %s profile through the fallback block', contextLevel => {
    expect(extractLeadQuestion(question({ contextLevel }))).toMatchObject({ contextLevel });
  });
  it('keeps factual context for goal and full-run requests', () => {
    expect(extractLeadQuestion(question({ contextLevel: 'goals', context: 'There are two reversible options.' }))).toMatchObject({ contextLevel: 'goals', context: 'There are two reversible options.' });
  });
  it('clips a long question to the text the expert record keeps, with no space left at the cut', () => {
    // Coffee run 16: the cut at 1000 left a trailing space, the expert record trimmed it, and the
    // binding that compares the two refused the consult, so the run went to the person.
    const long = `${'a'.repeat(999)} ${'b'.repeat(200)}`;
    const parsed = extractLeadQuestion(question({ question: long }))!;
    expect(parsed.question).toBe('a'.repeat(999));
    expect(parsed.question).toBe(parsed.question.trim());
  });
  it('rejects unknown profiles and additional context for an independent question', () => {
    expect(extractLeadQuestion(question({ contextLevel: 'everything' }))).toBeNull();
    expect(extractLeadQuestion(question({ contextLevel: 'question', context: 'The previous expert recommended A.' }))).toBeNull();
  });
});

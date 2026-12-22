/** The project review's answer: only a complete, evidenced, bounded one is used (projectReview/prompt.ts). */
import { describe, expect, it } from 'vitest';
import { parseReview, REVIEW_FENCE, reviewPrompt } from '../src/projectReview/prompt.ts';

const finding = { kind: 'missing', impact: 'blocks_goal', title: 'No export', what: 'Reports stay on screen', consequence: 'The accountant gets nothing', evidence: [{ type: 'file', path: 'README.md' }], roadmapItemId: null, sameAs: null, certainty: 'certain', next: 'fix', ownerField: 'none', question: null, options: [] };
const idea = { id: 'i1', decision: 'build', value: 4, effort: 'small', confidence: 'high', reason: 'Every user meets it weekly', against: 'Could wait for the import', ownerField: 'none' };
const answer = (over: object) => `Text\n\`\`\`${REVIEW_FENCE}\n${JSON.stringify({ verdict: 'at_risk', summary: 'Works, no export.', previous: [], findings: [finding], journeys: [], ideas: [idea], ...over })}\n\`\`\``;
const problem = (text: string) => { const r = parseReview(text); return 'problem' in r ? r.problem : null; };

describe('parseReview', () => {
  it('takes a complete answer', () => {
    const parsed = parseReview(answer({}));
    expect('value' in parsed && parsed.value.findings[0]!.title).toBe('No export');
    expect('value' in parsed && parsed.value.ideas[0]!.against).toBe('Could wait for the import');
  });

  it.each([
    ['six findings', { findings: Array(6).fill(finding) }],
    ['a finding without evidence', { findings: [{ ...finding, evidence: [] }] }],
    ['an unsure finding without a question', { findings: [{ ...finding, certainty: 'unsure' }] }],
    ['a question without options', { findings: [{ ...finding, next: 'ask_owner', question: 'Which?', options: ['One'] }] }],
    ['a graded idea without its counter-argument', { ideas: [{ ...idea, against: '' }] }],
    ['a value outside the scale', { ideas: [{ ...idea, value: 9 }] }],
    ['four journeys', { journeys: Array(4).fill({ title: 'x', check: {} }) }],
  ])('refuses %s', (_name, over) => { expect(problem(answer(over))).toBeTruthy(); });

  it('names a missing block and broken JSON', () => {
    expect(problem('All fine.')).toMatch(/none/);
    expect(problem(`\`\`\`${REVIEW_FENCE}\n{oops\n\`\`\``)).toMatch(/JSON/);
  });
});

it('the prompt makes the lead argue against an idea and ask when unsure', () => {
  const prompt = reviewPrompt({ project: 'Ledger', language: 'Hungarian', snapshot: 'FACTS', ideas: '{"id":"i1"}' });
  for (const part of ['FACTS', '{"id":"i1"}', 'Hungarian', 'do not guess', 'strongest reason not to build']) expect(prompt).toContain(part);
  expect(reviewPrompt({ project: 'Ledger', language: 'English', snapshot: 'FACTS', ideas: null })).not.toContain('strongest reason not to build');
});

it('names every value a field may have, so the answer fits what is read', () => {
  const text = reviewPrompt({ project: 'P', language: 'English', snapshot: '', ideas: null });
  for (const value of ['drifted', 'heading_wrong', 'hurts_goal', 'off_track', 'live_data', 'work_item', 'ask_owner', 'reject']) expect(text).toContain(value);
});

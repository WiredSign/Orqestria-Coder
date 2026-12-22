/**
 * A required acceptance check of kind person is confirmed by the person after the work (evidence gate,
 * open point at the hand-off). A reviewer's finding that names that check is a note, never a block:
 * the Receptméretező run stopped twice on a reviewer raising "the owner has not tried it yet" as a
 * decision, then as a repeated blocking finding, after every other check had passed.
 */
import { describe, expect, it } from 'vitest';
import { isBlockingDecision, isSubstantiated, parseReview } from '../src/workflow/reviews.ts';

const answer = (finding: Record<string, unknown>) => JSON.stringify({
  verdict: 'changes_requested', summary: 'One thing left',
  findings: [{ severity: 'major', location: 'criterion 1', evidence: 'The owner has not tried it with an invoice of their own', fix: 'Ask the owner', ...finding }],
});

describe('a finding about the person check', () => {
  it('is a note, never a blocking fix or decision', () => {
    for (const kind of ['fix', 'decision']) {
      const finding = parseReview(answer({ kind, check: 'person' }))!.findings[0]!;
      expect(isSubstantiated(finding)).toBe(false);
      expect(isBlockingDecision(finding)).toBe(false);
    }
  });
  it('leaves a finding about another check blocking', () => {
    const finding = parseReview(answer({ kind: 'fix', check: 'test' }))!.findings[0]!;
    expect(isSubstantiated(finding)).toBe(true);
  });
});

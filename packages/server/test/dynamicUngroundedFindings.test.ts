import { describe, expect, it } from 'vitest';
import { aggregate, dynamicReviewProblem, parseDynamicReview, REVIEW_PROBLEM } from '../src/workflow/reviews.ts';

const answer = (verdict: string, findings: unknown[]) => JSON.stringify({ verdict, verified: [1, 2], findings });

describe('a Dynamic final review with a note that names no criterion', () => {
  const nit = { severity: 'minor', kind: 'fix', location: 'doc.md:4', evidence: 'An old heading still says "current"', fix: 'Relabel it' };

  it('keeps an approval an approval: a minor or suggested remark is a note, not an invalid review', () => {
    const review = parseDynamicReview(answer('approved', [nit, { ...nit, severity: 'suggestion' }]), 2);
    expect(review?.verdict).toBe('approved');
    expect(review?.findings.map((f) => f.kind)).toEqual(['fix', 'fix']);
  });

  it('keeps such a remark with the task: never a Roadmap insight, never a block, even when strict', () => {
    const review = parseDynamicReview(answer('approved', [nit, { ...nit, severity: 'suggestion' }]), 2)!;
    const outcome = aggregate([{ reviewerAgentId: 'r', provider: 'p', verdict: review.verdict, summary: '', findings: review.findings, artifactHash: 'h' }], 1, undefined, 'maximalist');
    expect(outcome.insights).toEqual([]);
    expect(outcome.blocking).toBe(false);
    expect(outcome.smaller.map((f) => f.evidence)).toEqual([nit.evidence, nit.evidence]);
  });

  it('lets such remarks alone never gate the task, even when the reviewer asked for changes', () => {
    expect(parseDynamicReview(answer('changes_requested', [nit]), 2)?.verdict).toBe('approved');
  });

  it('keeps a grounded blocker blocking next to an ungrounded remark', () => {
    const review = parseDynamicReview(answer('changes_requested', [nit, { severity: 'major', criterion: 1, location: 'doc.md', evidence: 'Step 3 is missing' }]), 2);
    expect(review?.verdict).toBe('changes_requested');
    expect(review?.findings.map((f) => f.kind)).toEqual(['fix', 'fix']);
  });

  it('treats a minor decision remark the same way: the approval stands', () => {
    // ugyfelkapu-letolto: two approving final reviewers each added a minor "decision" remark that named no criterion;
    // both reviews were recorded invalid and the task blocked for their "missing" final verification.
    const remark = { ...nit, kind: 'decision', questionId: 'parallel-start-order' };
    const review = parseDynamicReview(answer('approved', [remark, nit]), 2);
    expect(review?.verdict).toBe('approved');
    for (const strictness of ['balanced', 'strict'] as const) {
      const outcome = aggregate([{ reviewerAgentId: 'r', provider: 'p', verdict: review!.verdict, summary: '', findings: review!.findings, artifactHash: 'h' }], 1, undefined, strictness);
      expect(outcome.blocking).toBe(false);
    }
  });

  it('still refuses a major or critical objection that names nothing', () => {
    expect(parseDynamicReview(answer('changes_requested', [{ ...nit, severity: 'major' }]), 2)).toBeNull();
    expect(parseDynamicReview(answer('approved', [{ ...nit, severity: 'critical' }]), 2)).toBeNull();
  });
});

describe('why a Dynamic final review is refused, said to the reviewer who must answer again', () => {
  const answerOf = (findings: unknown[], verified: number[] | null = [1, 2]) => JSON.stringify({ verdict: 'changes_requested', ...(verified ? { verified } : {}), findings });
  const blocker = { severity: 'major', location: 'doc.md', evidence: 'Step 3 is missing' };

  it('names the objection that cites no criterion, instead of "not valid JSON"', () => {
    const problem = dynamicReviewProblem(answerOf([blocker]), 2);
    expect(problem).toMatch(/criterion|requirement/);
    expect(problem).not.toMatch(/not valid JSON/);
  });

  it('names a verified number past the last criterion, a missing verified list and a refusal without findings', () => {
    expect(dynamicReviewProblem(answerOf([], [3]), 2)).toMatch(/verified/);
    expect(dynamicReviewProblem(answerOf([blocker], null), 2)).toMatch(/verified/);
    expect(dynamicReviewProblem(answerOf([]), 2)).toMatch(/finding/);
  });

  it('keeps the general format problem for an answer that is no review at all', () => {
    expect(dynamicReviewProblem('Looks fine to me.', 2)).toBe(REVIEW_PROBLEM);
  });
});

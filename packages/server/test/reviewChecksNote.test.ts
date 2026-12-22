/**
 * A reviewer's finding about the author's Roadmap checks list is a note, never a block: the runtime
 * runs the checks and the person sees what is missing, while a check can only name a committed
 * criterion, so a lead that proposes criteria cannot write their checks in the same round (coffee
 * run 4, where that demand looped six times).
 */
import { describe, expect, it } from 'vitest';
import { aggregate, CHECKS_SECTION, type StoredReview } from '../src/workflow/reviews.ts';

const review = (location: string): StoredReview => ({
  reviewerAgentId: 'r1', provider: 'codex', verdict: 'changes_requested', summary: 'one thing', artifactHash: 'h',
  findings: [{ severity: 'major', location, evidence: 'There is no check for the second criterion', fix: 'Add one' }],
});

describe('a finding about the checks list', () => {
  it('is a note, not a block', () => {
    const outcome = aggregate([review(`${CHECKS_SECTION}: the list is empty`)], 1);
    expect(outcome.blocking).toBe(false);
    expect(outcome.findings).toHaveLength(0);
    expect(outcome.smaller).toHaveLength(1);
  });
  it('about the checks block by its fence name is a note too', () => {
    expect(aggregate([review('orqestria-checks: only one entry')], 1).blocking).toBe(false);
  });
  it('leaves a finding about the code blocking', () => {
    expect(aggregate([review('app/Support/ErrorReporter.php:30')], 1).blocking).toBe(true);
  });
});

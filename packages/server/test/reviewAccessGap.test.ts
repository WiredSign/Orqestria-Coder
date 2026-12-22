/** A reviewer that could not inspect something reports a gap the author fills, never a decision for the person (owner, 2026-11-05). */
import { describe, expect, it } from 'vitest';
import { decisionQuestion, isBlockingDecision, isSubstantiated, parseReview } from '../src/workflow/reviews.ts';
import { KIND_RULES } from '../src/workflow/prompts.ts';

const review = (finding: Record<string, unknown>) => parseReview(JSON.stringify({ verdict: 'changes_requested', summary: 's', findings: [finding] }))!;

describe('a reviewer’s access gap', () => {
  it('turns a decision the reviewer could not inspect into a fix for the author', () => {
    const [finding] = review({ severity: 'major', kind: 'decision', cause: 'access', location: 'docs/a.md', evidence: 'I could not read the current files.', fix: 'Show me the section.' }).findings;
    expect(finding!.kind).toBe('fix');
    expect(isBlockingDecision(finding!)).toBe(false);
    expect(isSubstantiated(finding!)).toBe(true);
  });

  it('keeps a real decision a decision', () => {
    const [finding] = review({ severity: 'major', kind: 'decision', cause: 'code', evidence: 'Two valid layouts.', fix: 'A or B' }).findings;
    expect(isBlockingDecision(finding!)).toBe(true);
  });

  it('tells the reviewer that not being able to inspect is never a decision', () => {
    expect(KIND_RULES.join('\n')).toContain('access when you could not inspect what you needed');
  });

  it('shortens a long question at a word, not mid-word', () => {
    const question = decisionQuestion({ severity: 'major', kind: 'decision', location: 'docs/a.md', evidence: 'szó '.repeat(120), fix: '' });
    expect(question.length).toBeLessThanOrEqual(301);
    expect(question.endsWith('szó…')).toBe(true);
  });
});

import {parseReview, parseDynamicReview, settleDecidedObjections} from '../src/workflow/reviews.ts';
import { describe, expect, it } from 'vitest';
import { builtInWorkflow, latestCodeStep, resolveStep } from '../src/workflow/steps.ts';
import { evidenceGaps, type Evidence } from '../src/workflow/evidence.ts';

const proof = (kind: Evidence['kind'], criterion: number | null): Evidence => ({ kind, criterion, ref: 'proof', runId: 'run', by: 'checker', at: '2026-10-31T00:00:00Z' });
describe('Dynamic workflow contract', () => {
  it('requires concrete scoped blockers while keeping unrelated insights nonblocking', () => {
    const answer = (findings: unknown[]) => JSON.stringify({verdict:'changes_requested',verified:[1],findings});
    expect(parseDynamicReview(answer([{kind:'insight',severity:'major',evidence:'A future dashboard could be useful'}]),1)?.verdict).toBe('approved');
    expect(parseDynamicReview(answer([{severity:'major',criterion:1,location:'saved.txt',evidence:'Saved data disappears'}]),1)?.verdict).toBe('changes_requested');
    expect(parseDynamicReview(answer([{severity:'major',requirement:'execution_policy',location:'reset.ts:4',evidence:'Deletes unrelated data'}]),1)?.verdict).toBe('changes_requested');
    expect(parseDynamicReview(answer([{severity:'major',requirement:'task_description',location:'Task description: documentation closure',evidence:'Cleo must lead the closure; the artifact only contains an unsent handoff'}]),1)?.verdict).toBe('changes_requested');
    expect(parseDynamicReview(answer([{severity:'major',criterion:2,location:'saved.txt',evidence:'Uncommitted criterion'}]),1)).toBeNull();
    expect(parseDynamicReview(answer([{severity:'major',evidence:'I prefer more planning'}]),1)).toBeNull();
    expect(parseDynamicReview(answer([]),1)).toBeNull();
    expect(parseDynamicReview(JSON.stringify({verdict:'approved'}),1)).toBeNull();
  });
  it('lets only an already decided question stop being a refusal, never a fix or an open question', () => {
    const review = (findings: unknown[]) => parseDynamicReview(JSON.stringify({verdict:'changes_requested',verified:[],findings}),1)!;
    const decided = {severity:'major',kind:'decision',questionId:'audit-signoff',criterion:1,location:'README.md',evidence:'Who signs off the audit?',fix:'Decide'};
    expect(settleDecidedObjections(review([decided]), [], ['audit-signoff']).verdict).toBe('approved');
    expect(settleDecidedObjections(review([decided]), [], ['other-question']).verdict).toBe('changes_requested');
    expect(settleDecidedObjections(review([decided, {severity:'minor',criterion:1,location:'README.md',evidence:'The audit date is missing'}]), [], ['audit-signoff']).verdict).toBe('changes_requested');
  });

  it('preserves the concrete acceptance criterion a blocking reviewer finding names', () => {
    const review=parseReview(JSON.stringify({verdict:'changes_requested',findings:[{severity:'major',criterion:1,location:'saved.txt',evidence:'Saved file loses its content',fix:'Persist the data'}]}));
    expect(review?.findings[0]).toMatchObject({criterion:1});
  });

  it('can build an autonomous writing step followed by affected testing', () => {
    expect(() => builtInWorkflow('dynamic' as never)).not.toThrow();
    const workflow = builtInWorkflow('dynamic' as never);
    expect(workflow.steps.map(step => step.type)).toEqual(['dynamic', 'testing']);
    expect(resolveStep('dynamic' as never, workflow.steps[0])).toMatchObject({ mode: 'workspace_write', kind: 'change', reviewers: 0, step: { tdd: true } });
    expect(workflow.steps[1]?.tests?.scope).toBe('affected');
    expect(workflow.defaultFor).toEqual(['task', 'subtask', 'bug']);
    expect(latestCodeStep(['dynamic', 'testing'] as never, 1)).toBe(0);
  });
  it('cannot substitute a passing test for required independent evidence', () => {
    const item = { acceptance: ['Saved data survives reload'], acceptanceChecks: [[{ kind: 'test' as const }, { kind: 'review' as const }]], evidence: [proof('test', null)] };
    expect(evidenceGaps(item, 'run')).toEqual([0]);
    item.evidence.push(proof('review', null));
    expect(evidenceGaps(item, 'run')).toEqual([0]);
    item.evidence.push(proof('review', 0));
    expect(evidenceGaps(item, 'run')).toEqual([]);
  });
  it('retains the existing unplanned evidence gate for old workflows', () => {
    expect(evidenceGaps({ acceptance: ['Existing result'], evidence: [proof('test', null)] }, 'run')).toEqual([]);
  });
});

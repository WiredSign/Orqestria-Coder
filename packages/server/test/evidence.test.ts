import { afterEach, describe, expect, it } from 'vitest';
import { childRoleReviews, evidenceGapDetails, evidenceGaps, previewCompletionSatisfied, type AcceptanceCheck, type Evidence } from '../src/workflow/evidence.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const e = (kind: Evidence['kind'], criterion: number | null, runId: string | null): Evidence => ({ kind, criterion, ref: 'x', runId, by: 'u', at: '2026-10-30T00:00:00.000Z' });

describe('evidenceGaps', () => {
  it('has no gaps without criteria', () => {
    expect(evidenceGaps({ acceptance: [], evidence: [] }, 'r1')).toEqual([]);
  });

  it('names every criterion nothing proves for this run', () => {
    const acceptance = ['A', 'B'];
    expect(evidenceGaps({ acceptance, evidence: [] }, 'r1')).toEqual([0, 1]);
    expect(evidenceGaps({ acceptance, evidence: [e('test', null, 'r1')] }, 'r1')).toEqual([]);
    expect(evidenceGaps({ acceptance, evidence: [e('test', null, 'r1')] }, 'r2')).toEqual([0, 1]);
    expect(evidenceGaps({ acceptance, evidence: [e('review', 0, 'r1')] }, 'r1')).toEqual([1]);
    expect(evidenceGaps({ acceptance, evidence: [e('person', 1, null)] }, 'r2')).toEqual([0]);
    expect(evidenceGaps({ acceptance, evidence: [e('review', 5, 'r1')] }, 'r1')).toEqual([0, 1]);
  });
});

describe('detailed evidence gaps', () => {
  it('reports only the missing preview after tests and criterion reviews pass', () => {
    const preview: AcceptanceCheck = { kind: 'preview', confirm: 'Observe the complete customer journey' };
    const item = { acceptance: ['Journey', 'Saved preference', 'Return visit'],
      acceptanceChecks: Array.from({ length: 3 }, () => [{ kind: 'test' as const }, { kind: 'review' as const }, preview]),
      evidence: [e('test', null, 'r1'), ...[0, 1, 2].map(index => e('review', index, 'r1')), e('preview', 1, 'r1')] };
    expect(evidenceGapDetails(item, 'r1')).toEqual([{ criterion: 0, missing: [preview] }, { criterion: 2, missing: [preview] }]);
    expect(evidenceGaps(item, 'r1')).toEqual([0, 2]);
  });

  it('retains required security review and audit details instead of substituting tests or screenshots', () => {
    const review: AcceptanceCheck = { kind: 'review', role: 'Security engineer', confirm: 'Check credential rotation and revocation' };
    const audit: AcceptanceCheck = { kind: 'audit', confirm: 'Check that access decisions retain their source' };
    const item = { acceptance: ['Access can be revoked'], acceptanceChecks: [[review, audit]],
      evidence: [e('test', null, 'r1'), e('preview', 0, 'r1')] };
    expect(evidenceGapDetails(item, 'r1')).toEqual([{ criterion: 0, missing: [review, audit] }]);
    expect(evidenceGapDetails({ ...item, evidence: [...item.evidence, e('audit', 0, 'r1')] }, 'r1'))
      .toEqual([{ criterion: 0, missing: [review] }]);
  });

  it('keeps the existing criterion-scoped review rule and run-wide proof for other kinds', () => {
    const item = { acceptance: ['A'], acceptanceChecks: [[{ kind: 'test' as const }, { kind: 'review' as const }, { kind: 'preview' as const }]],
      evidence: [e('test', null, 'r1'), e('preview', null, 'r1'), e('review', null, 'r1')] };
    expect(evidenceGapDetails(item, 'r1')).toEqual([{ criterion: 0, missing: [{ kind: 'review' }] }]);
    expect(evidenceGapDetails({ ...item, evidence: [...item.evidence, e('review', 0, 'r1')] }, 'r1')).toEqual([]);
  });

  it('keeps invalidated, other-run and non-person unbound evidence out of the current proof', () => {
    const item = { acceptance: ['A'], acceptanceChecks: [[{ kind: 'preview' as const }]], evidence: [
      { ...e('preview', 0, 'r1'), invalidatedByAttempt: 'new-writing-attempt' }, e('preview', 0, 'r0'), e('preview', 0, null),
    ] };
    expect(evidenceGapDetails(item, 'r1')).toEqual([{ criterion: 0, missing: [{ kind: 'preview' }] }]);
    expect(evidenceGapDetails(item, null)).toEqual([]);
  });

  it('preserves exact-criterion stand-ins and the person evidence rule across runs', () => {
    const item = { acceptance: ['A', 'B'], acceptanceChecks: [[{ kind: 'preview' as const }], [{ kind: 'person' as const }]],
      evidence: [{ ...e('review', 0, 'r1'), standsInFor: ['preview' as const] }, e('person', 1, null)] };
    expect(evidenceGapDetails(item, 'r1')).toEqual([]);
    expect(evidenceGapDetails(item, 'r2')).toEqual([{ criterion: 0, missing: [{ kind: 'preview' }] }]);
    expect(evidenceGapDetails({ ...item, evidence: [{ ...e('review', null, 'r1'), standsInFor: ['preview' as const] }, e('person', 1, null)] }, 'r1'))
      .toEqual([{ criterion: 0, missing: [{ kind: 'preview' }] }]);
  });

  it('uses a nullable generic gap when no checks are declared and retains existing role semantics', () => {
    const item = { acceptance: ['A', 'B'], acceptanceChecks: [null, [{ kind: 'review' as const, role: 'Auditor' }]], evidence: [e('review', 1, 'r1')] };
    expect(evidenceGapDetails(item, 'r1')).toEqual([{ criterion: 0, missing: null }]);
    expect(evidenceGapDetails({ acceptance: ['A'], evidence: [] }, 'r1')).toEqual([{ criterion: 0, missing: null }]);
    expect(evidenceGapDetails({ acceptance: [], evidence: [] }, 'r1')).toEqual([]);
  });
});

describe('preview completion evidence', () => {
  const proof = () => ({ screensRequired: false, runId: 'run', artifactId: 'report', attachments: 0,
    summary: { skipped: false, shots: 0, failed: 0, error: null }, expectedCheckIds: ['unit'], inFlight: [],
    checks: [{ checkId: 'unit', kind: 'command', sourceRunId: 'run', artifactId: 'report', result: 'passed' }] });
  it('accepts a bound legacy command proof without inventing a screenshot or requiring modern process fields', () => {
    expect(previewCompletionSatisfied(proof())).toBe(true);
  });
  it('retains a passed command that deliberately expects a nonzero exit code', () => {
    const value = proof();
    expect(previewCompletionSatisfied({ ...value, checks: [{ ...value.checks[0]!, execution: { state: 'completed', exitCode: 2 } }] })).toBe(true);
  });
  it.each(['empty', 'missing', 'failed', 'not_run', 'other_run', 'other_artifact', 'unknown_kind', 'in_flight', 'uncertain', 'error'])('does not accept incomplete or unrelated checks-only evidence: %s', fault => {
    const value = proof();
    if (fault === 'empty') { value.expectedCheckIds = []; value.checks = []; }
    if (fault === 'missing') value.checks = [];
    if (fault === 'failed' || fault === 'not_run') value.checks[0]!.result = fault;
    if (fault === 'other_run') value.checks[0]!.sourceRunId = 'other';
    if (fault === 'other_artifact') value.checks[0]!.artifactId = 'other';
    if (fault === 'unknown_kind') value.checks[0]!.kind = 'unknown';
    expect(previewCompletionSatisfied({ ...value, ...(fault === 'in_flight' ? { inFlight: ['unit'] } : {}),
      ...(fault === 'uncertain' ? { checks: [{ ...value.checks[0]!, execution: { state: 'uncertain' } }] } : {}),
      ...(fault === 'error' ? { summary: { ...value.summary, error: 'capture failed' } } : {}),
    })).toBe(false);
  });
  it('requires app screenshots and persisted attachments, while retaining the explicit skipped contract', () => {
    const app = { ...proof(), screensRequired: true, summary: { ...proof().summary, shots: 1 }, attachments: 1 };
    expect(previewCompletionSatisfied(app)).toBe(true);
    expect(previewCompletionSatisfied({ ...app, attachments: 0 })).toBe(false);
    expect(previewCompletionSatisfied({ ...app, summary: { ...app.summary, failed: 1 } })).toBe(false);
    expect(previewCompletionSatisfied({ ...app, verdict: 'sent_back' })).toBe(false);
    expect(previewCompletionSatisfied({ ...app, attachments: 0, summary: { skipped: true, shots: 0, failed: 0, error: null } })).toBe(true);
  });
});

describe('work item evidence', () => {
  let dir: string;
  afterEach(() => cleanup(dir));

  it('appends entries with a time, bumps the version, writes an event, and reopen clears them', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'T', acceptance: ['A'] }, 'u');
    expect(item.evidence).toEqual([]);
    const after = rt.workItems.addEvidence(item.id, [{ kind: 'person', criterion: 0, ref: 'Seen it', runId: null, by: 'u' }], 'u');
    expect(after.version).toBe(item.version + 1);
    expect(after.evidence).toEqual([expect.objectContaining({ kind: 'person', criterion: 0, ref: 'Seen it', runId: null, by: 'u', at: expect.any(String) })]);
    expect(rt.events.readAfter({ projectId: project.id, limit: 100 }).some((ev) => ev.type === 'work_item.evidence_added' && ev.payload.workItemId === item.id)).toBe(true);
    for (const to of ['ready', 'running', 'validating', 'done'] as const) rt.workItems.transition(item.id, to, { actor: 'u' });
    expect(rt.workItems.reopen(item.id, { actor: 'u', reason: 'again' }).evidence).toEqual([]);
    rt.close();
  });
  it('editing the acceptance list drops the proof tied to criteria and keeps the run-wide proof', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'T', acceptance: ['A', 'B'] }, 'u');
    rt.workItems.addEvidence(item.id, [{ kind: 'person', criterion: 0, ref: 'Seen it', runId: null, by: 'u' }, { kind: 'test', criterion: null, ref: 'art', runId: 'r1', by: 'orchestrator' }], 'u');
    const edited = rt.workItems.update(item.id, { acceptance: ['New', 'A', 'B'] }, 'u');
    expect(edited.evidence).toEqual([expect.objectContaining({ kind: 'test', criterion: null })]);
    expect(rt.workItems.update(item.id, { acceptance: ['New', 'A', 'B'] }, 'u').evidence).toHaveLength(1);
    rt.close();
  });
});

describe('expert reviews carried up to an epic', () => {
  it('lets the experts who reviewed a criterion in a part prove the same criterion on the whole', () => {
    const roles: AcceptanceCheck[] = [{ kind: 'review', role: 'Security' }, { kind: 'review', role: 'Legal' }];
    const root = { acceptance: ['Card data never leaves the payment page.'], acceptanceChecks: [roles],
      evidence: [{ ...e('review', 0, null), by: 'Lead' }] };
    expect(evidenceGaps(root, null)).toEqual([0]);
    const part = { id: 'part-1', acceptance: ['Login works.', 'Card  data never leaves the payment page. '],
      evidence: [
        { ...e('review', 1, 'r9'), by: 'Ivy', roles: ['Security'] },
        { ...e('review', 1, 'r9'), by: 'Legal', ref: 'old', invalidatedByAttempt: 'a1' },
        { ...e('review', 1, 'r9'), by: 'Legal' },
        { ...e('review', 0, 'r9'), by: 'Max', roles: ['Legal'] },
      ] };
    const carried = childRoleReviews(root, [part]);
    expect(carried).toEqual([
      { kind: 'review', criterion: 0, ref: 'part-1: x', runId: null, by: 'Ivy', roles: ['Security'] },
      { kind: 'review', criterion: 0, ref: 'part-1: x', runId: null, by: 'Legal' },
    ]);
    expect(evidenceGaps({ ...root, evidence: [...root.evidence, ...carried.map((c) => ({ ...c, at: 'now' }))] }, null)).toEqual([]);
  });
});

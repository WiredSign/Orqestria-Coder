import { describe, expect, it } from 'vitest';
import { builtInWorkflow, latestCodeStep, PLACEABLE_TYPES, resolveStep, validateWorkflow, type ValidationContext, type WorkflowInput } from '../src/workflow/steps.ts';
import { PHASES, TEMPLATES, type PhaseId } from '../src/workflow/templates.ts';
import { STEP_TEXTS } from '../../ui/app/workflows/stepTexts.ts';

const ctx = (over: Partial<ValidationContext> = {}): ValidationContext => ({
  agents: [
    { id: 'leo', name: 'Leo', provider: 'claude-code', active: true },
    { id: 'orion', name: 'Orion', provider: 'claude-code', active: true },
    { id: 'maya', name: 'Maya', provider: 'codex', active: true },
    { id: 'nova', name: 'Nova', provider: 'antigravity', active: true },
    { id: 'old', name: 'Old', provider: 'codex', active: false },
  ],
  skills: [{ id: 's1', usable: true }, { id: 's2', usable: false }],
  knownModels: { 'claude-code': ['opus', 'sonnet'], codex: ['gpt-6-sol'], antigravity: [] },
  otherWorkflows: [{ key: 'small', name: 'Small task', defaultFor: ['subtask', 'bug', 'spike', 'epic'] }],
  projectsWithoutTests: [], projectsWithoutAffected: [], ...over,
});
const wf = (steps: WorkflowInput['steps'], over: Partial<WorkflowInput> = {}): WorkflowInput => ({ name: 'X', defaultFor: ['task'], steps, ...over });
const codes = (input: WorkflowInput, c = ctx()) => validateWorkflow(input, 'wf_x', c).problems.map((p) => p.code);
const warns = (input: WorkflowInput, c = ctx()) => validateWorkflow(input, 'wf_x', c).warnings.map((p) => p.code);

describe('built-in workflows', () => {
  it('list today’s template phases in order', () => {
    for (const key of ['task', 'small', 'bug', 'spike', 'epic'] as const) expect(builtInWorkflow(key).steps.map((s) => s.type)).toEqual(TEMPLATES[key]);
  });
  it('keeps small work to one implementation review and affected tests', () => {
    const small = builtInWorkflow('small');
    expect(small.steps.map((step) => step.type)).toEqual(['implementation', 'testing']);
    expect(resolveStep('implementation', small.steps[0])).toMatchObject({ reviewers: 1, step: { tdd: true } });
    expect(small.steps[0]!.instructions).toContain('documentation');
    expect(small.steps[1]!.tests).toEqual({ scope: 'affected' });
    const full = builtInWorkflow('task');
    expect(full.steps.map((step) => step.type)).toContain('documentation');
    expect(resolveStep('implementation', full.steps.find((step) => step.type === 'implementation')).reviewers).toBe(2);
  });
  it('turn TDD on only for implementation and fix', () => {
    expect(builtInWorkflow('task').steps.filter((s) => s.tdd).map((s) => s.type)).toEqual(['implementation']);
    expect(builtInWorkflow('bug').steps.filter((s) => s.tdd).map((s) => s.type)).toEqual(['fix']);
  });
  it('are the defaults of today’s types', () => {
    // Dynamic carries tasks, bugs and subtasks; the classic workflows are the fallback (2026-11-23).
    expect(builtInWorkflow('dynamic').defaultFor).toEqual(['task', 'subtask', 'bug']);
    expect(builtInWorkflow('small').defaultFor).toEqual([]);
    expect(builtInWorkflow('task').defaultFor).toEqual([]);
    expect(builtInWorkflow('task').name).toBe('Full workflow');
  });
});

describe('the builder’s copy of the step types', () => {
  it('shows the goals, deliverables and criteria the prompts use', () => {
    expect(Object.keys(STEP_TEXTS).sort()).toEqual(Object.keys(PHASES).sort());
    for (const phase of Object.values(PHASES)) {
      expect(STEP_TEXTS[phase.id], phase.id).toEqual({ goal: phase.goal, deliverable: phase.deliverable, rubric: phase.rubric });
    }
  });
});

describe('resolveStep', () => {
  it('is the phase definition when the step sets nothing', () => {
    const r = resolveStep('design');
    expect(r.goal).toBe(PHASES.design.goal);
    expect(r.reviewers).toBe(2);
    expect(r.step).toEqual({ type: 'design', tdd: false });
  });
  it('lays the step over the type', () => {
    const r = resolveStep('design', { type: 'design', reviewerCount: 3, boardState: 'validating', goal: 'G', rubric: ['R1'] });
    expect([r.reviewers, r.boardState, r.goal, r.rubric, r.deliverable]).toEqual([3, 'validating', 'G', ['R1'], PHASES.design.deliverable]);
  });
  it('keeps the type’s texts for empty ones', () => {
    const r = resolveStep('design', { type: 'design', goal: '  ', rubric: [] });
    expect([r.goal, r.rubric]).toEqual([PHASES.design.goal, PHASES.design.rubric]);
  });
  it('keeps zero reviewers on check steps and TDD off outside code steps', () => {
    expect(resolveStep('testing', { type: 'testing', reviewerCount: 2 }).reviewers).toBe(0);
    expect(resolveStep('design', { type: 'design', tdd: true }).step.tdd).toBe(false);
    expect(resolveStep('fix', { type: 'fix', tdd: true }).step.tdd).toBe(true);
  });
});

describe('latestCodeStep', () => {
  it('skips documentation and merge resolution', () => {
    expect(latestCodeStep(['merge_resolution', 'implementation', 'testing', 'documentation', 'regression'], 4)).toBe(1);
    expect(latestCodeStep(['merge_resolution', 'documentation', 'testing'], 2)).toBeUndefined();
  });
});

describe('validateWorkflow', () => {
  it('accepts every built-in', () => {
    for (const key of ['task', 'small', 'bug', 'spike', 'epic'] as const) expect(validateWorkflow(builtInWorkflow(key), key, ctx({ otherWorkflows: [] })).problems.filter((p) => p.code !== 'no_default')).toEqual([]);
  });
  it('names each structural problem', () => {
    expect(codes(wf([]))).toContain('empty');
    expect(codes(wf([{ type: 'design' }, { type: 'design' }]))).toContain('duplicate_step');
    expect(codes(wf([{ type: 'documentation' }, { type: 'testing' }]))).toContain('tests_without_code');
    expect(codes(wf([{ type: 'planning' }, { type: 'documentation' }]))).toContain('planning_not_last');
    expect(codes(wf([{ type: 'preview' }]))).toContain('automatic_step');
  });
  it('checks agents and providers', () => {
    expect(codes(wf([{ type: 'design', lead: 'ghost' }]))).toContain('lead_unavailable');
    expect(codes(wf([{ type: 'design', lead: 'old' }]))).toContain('lead_unavailable');
    expect(codes(wf([{ type: 'design', lead: 'leo', reviewerIds: ['orion'] }]))).toContain('reviewer_same_provider');
    expect(codes(wf([{ type: 'design', reviewerCount: 1, reviewerIds: ['maya', 'nova'] }]))).toContain('too_many_reviewers');
  });
  it('checks ranges', () => {
    expect(codes(wf([{ type: 'design', reviewerCount: 4 }]))).toContain('out_of_range');
    expect(codes(wf([{ type: 'design', revisionRounds: 11 }]))).toContain('out_of_range');
    expect(codes(wf([{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 6 } }]))).toContain('out_of_range');
    expect(codes(wf([{ type: 'design' }], { budget: 5 }))).toContain('out_of_range');
    expect(codes(wf([{ type: 'design', instructions: 'x'.repeat(4001) }]))).toContain('out_of_range');
  });
  it('needs a default for every work type, counting the other workflows', () => {
    expect(validateWorkflow(wf([{ type: 'design' }], { defaultFor: [] }), 'task', ctx()).problems.find((p) => p.code === 'no_default')?.message).toContain('Task');
    expect(codes(wf([{ type: 'design' }]))).not.toContain('no_default');
  });
  it('warns without blocking', () => {
    expect(warns(wf([{ type: 'design', lead: 'leo', level: 'strong', model: 'opus-x' }]))).toContain('unknown_model');
    expect(warns(wf([{ type: 'design', skillIds: ['s2'] }]))).toContain('skill_unusable');
    expect(warns(wf([{ type: 'implementation' }, { type: 'testing' }]), ctx({ projectsWithoutTests: ['Shop'] }))).toContain('projects_without_tests');
    expect(warns(wf([{ type: 'implementation' }, { type: 'testing', tests: { scope: 'affected' } }]), ctx({ projectsWithoutAffected: ['Shop'] }))).toContain('affected_fallback');
  });
});

describe('validateWorkflow details', () => {
  it('names the step in a sentence and marks the problem with its type', () => {
    const { problems } = validateWorkflow(wf([{ type: 'design' }, { type: 'design' }, { type: 'design' }]), 'wf_x', ctx());
    const duplicates = problems.filter((p) => p.code === 'duplicate_step');
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]?.stepType).toBe('design');
    expect(duplicates[0]?.message).toBe('Architecture and UX design appears more than once. A step type can be used only once in a workflow.');
  });
  it('lets a lead and reviewers from different providers be', () => {
    expect(codes(wf([{ type: 'design', lead: 'leo', reviewerIds: ['maya', 'nova'] }]))).toEqual([]);
  });
  it('does not count its own stored copy as another default', () => {
    const stale = ctx({ otherWorkflows: [{ key: 'wf_x', name: 'X', defaultFor: ['task'] }] });
    expect(validateWorkflow(wf([{ type: 'design' }], { defaultFor: [] }), 'wf_x', stale).problems.map((p) => p.code)).toContain('no_default');
  });
  it('sends failing tests back only to an earlier step that writes code', () => {
    const target = (onFail: 'latest' | 'implementation' | 'fix' | 'documentation', steps: WorkflowInput['steps']) =>
      codes(wf(steps.map((s) => (s.type === 'testing' ? { ...s, tests: { onFail } } : s))));
    expect(target('latest', [{ type: 'implementation' }, { type: 'testing' }])).not.toContain('on_fail_target');
    expect(target('implementation', [{ type: 'implementation' }, { type: 'testing' }])).not.toContain('on_fail_target');
    expect(target('documentation', [{ type: 'implementation' }, { type: 'documentation' }, { type: 'testing' }])).toContain('on_fail_target');
    expect(target('fix', [{ type: 'implementation' }, { type: 'testing' }])).toContain('on_fail_target');
    expect(target('fix', [{ type: 'testing' }, { type: 'fix' }])).toContain('on_fail_target');
  });
  it('checks the settings of the automatic steps too', () => {
    const input = wf([{ type: 'design' }], {
      automatic: { merge_resolution: { type: 'merge_resolution', instructions: 'x'.repeat(4001) }, preview: { type: 'preview', gate: true } },
    });
    expect(validateWorkflow(input, 'wf_x', ctx()).problems.find((p) => p.code === 'out_of_range')?.stepType).toBe('merge_resolution');
  });
  it('refuses automatic settings marked as another step type’s', () => {
    const steps: WorkflowInput['steps'] = [{ type: 'implementation' }, { type: 'testing' }];
    const mismatch = validateWorkflow(wf(steps, { automatic: { preview: { type: 'implementation', reviewerCount: 3 } } }), 'wf_x', ctx()).problems;
    expect(mismatch.filter((p) => p.code === 'automatic_type_mismatch')).toEqual([{
      code: 'automatic_type_mismatch',
      stepType: 'preview',
      message: 'The settings of the automatic step Preview are marked as settings of Implementation. An automatic step can only have settings of its own.',
    }]);
    expect(codes(wf(steps, { automatic: { preview: { type: 'preview', boardState: 'running' }, merge_resolution: { type: 'merge_resolution' } } }))).not.toContain('automatic_type_mismatch');
  });
  it('answers a step type it does not know instead of throwing', () => {
    expect(codes(wf([{ type: 'nonsense' as never }]))).toContain('unknown_step');
  });
  it('keeps warnings out of the problems', () => {
    const input = wf([{ type: 'implementation' }, { type: 'testing' }, { type: 'design', skillIds: ['s1', 's2', 'gone'] }]);
    const result = validateWorkflow(input, 'wf_x', ctx({ projectsWithoutTests: ['Shop', 'Blog', 'Cafe'] }));
    expect(result.problems).toEqual([]);
    expect(result.warnings.map((p) => p.message)).toEqual([
      'Testing runs no tests for Shop, Blog and Cafe: they have no automated tests that can run.',
      '2 skills on Architecture and UX design are missing or no longer usable and will be skipped when the step runs.',
    ]);
  });
});

describe('Knowledge steps', () => {
  it('are placeable, of the knowledge kind, read-only, with their reviewers and columns', () => {
    expect(PLACEABLE_TYPES).toEqual(expect.arrayContaining(['knowledge_review', 'knowledge_update']));
    expect(PHASES.knowledge_review).toMatchObject({ kind: 'knowledge', mode: 'read_only', reviewers: 1, boardState: 'running' });
    expect(PHASES.knowledge_update).toMatchObject({ kind: 'knowledge', mode: 'read_only', reviewers: 2, boardState: 'validating' });
    expect(PHASES.knowledge_review.rubric).toEqual(['Every relevant document is named with a reason', 'A contradiction quotes both sides', 'An outdated document says what changed']);
    expect(PHASES.knowledge_update.rubric).toEqual(['Every document the change made outdated is updated, confirmed or flagged', 'Each change says what changed and why', 'Nothing is changed that the delivered work does not touch']);
  });
  it('fills the review and update defaults on their own types only', () => {
    expect(resolveStep('knowledge_review', { type: 'knowledge_review' }).step.review).toEqual({ handOn: true, flagOutdated: true, onContradiction: 'ask' });
    expect(resolveStep('knowledge_review', { type: 'knowledge_review', review: { onContradiction: 'note' } }).step.review?.onContradiction).toBe('note');
    expect(resolveStep('knowledge_update', { type: 'knowledge_update' }).step.update).toEqual({ rewrite: true, revalidate: true, propose: false });
    expect(resolveStep('knowledge_update', { type: 'knowledge_update', update: { propose: true } }).step.update).toEqual({ rewrite: true, revalidate: true, propose: true });
    expect(resolveStep('design', { type: 'design', review: { handOn: false } }).step.review).toBeUndefined();
    expect(resolveStep('knowledge_review', { type: 'knowledge_review', update: { rewrite: false } }).step.update).toBeUndefined();
  });
  it('wants Knowledge review first and Knowledge update last', () => {
    const of = (types: PhaseId[]) => codes(wf(types.map((type) => ({ type }))));
    expect(of(['knowledge_review', 'implementation', 'testing', 'knowledge_update'])).toEqual([]);
    expect(of(['implementation', 'knowledge_review'])).toContain('knowledge_review_not_first');
    expect(of(['knowledge_update', 'implementation'])).toContain('knowledge_update_not_last');
    // Planning must be last too: one problem names both, the two "last" problems stay out.
    expect(of(['knowledge_review', 'planning', 'knowledge_update'])).toEqual(['knowledge_update_with_planning']);
    expect(of(['knowledge_review', 'knowledge_update', 'planning'])).toEqual(['knowledge_update_with_planning']);
  });
});

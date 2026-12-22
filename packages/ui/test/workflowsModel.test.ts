import { describe, expect, it } from 'vitest';
import { attach, defaultReviewers, displayOrder, insertStep, isKnowledgeStep, moveStep, PLACEABLE_TYPES, removeStep, STEP_GROUPS, updateStep } from '../app/workflows/model';
import type { WorkflowInput } from '../src/client/api';

/** A built-in workflow as the runtime seeds it: Test first on for the steps that write code. */
const seeded = (types: string[]): WorkflowInput => ({
  name: 'Workflow',
  defaultFor: [],
  steps: types.map((type) => (type === 'implementation' || type === 'fix' ? { type, tdd: true } : { type })),
  automatic: {},
  layout: {},
});
const TASK = seeded(['specification', 'design', 'implementation_plan', 'implementation', 'testing', 'documentation']);
const SMALL = seeded(['implementation', 'testing', 'documentation']);
const SPIKE = seeded(['investigation', 'decision']);
const types = (draft: WorkflowInput) => draft.steps.map((step) => step.type);
const step = (draft: WorkflowInput, type: string) => draft.steps.find((s) => s.type === type);

const AGENTS = [
  { id: 'orion', name: 'Orion', provider: 'claude-code' },
  { id: 'leo', name: 'Leo', provider: 'claude-code' },
  { id: 'maya', name: 'Maya', provider: 'codex' },
  { id: 'nova', name: 'Nova', provider: 'antigravity' },
  { id: 'cleo', name: 'Cleo', provider: 'codex' },
];

describe('workflow drafts', () => {
  it('inserts after an index and keeps one step per type', () => {
    const draft = insertStep(SMALL, 'fix_plan', 0);
    expect(types(draft)).toEqual(['implementation', 'fix_plan', 'testing', 'documentation']);
    expect(types(insertStep(SMALL, 'specification', -1))).toEqual(['specification', 'implementation', 'testing', 'documentation']);
    expect(types(insertStep(SMALL, 'investigation', 2))).toEqual(['implementation', 'testing', 'documentation', 'investigation']);
    // A type already present, or one the engine inserts itself, leaves the draft as it is.
    expect(insertStep(draft, 'testing', 2)).toBe(draft);
    expect(insertStep(draft, 'preview', 0)).toBe(draft);
    expect(insertStep(draft, 'merge_resolution', -1)).toBe(draft);
    // A new step that writes code starts with Test first on, as the built-ins have it.
    expect(step(insertStep(SPIKE, 'fix', 1), 'fix')).toEqual({ type: 'fix', tdd: true });
    expect(types(SMALL)).toEqual(['implementation', 'testing', 'documentation']);
  });

  it('moves a step earlier and later', () => {
    const placed: WorkflowInput = { ...SMALL, layout: { implementation: { x: 0, y: 0 }, testing: { x: 254, y: 0 } } };
    const earlier = moveStep(placed, 'testing', -1);
    expect(types(earlier)).toEqual(['testing', 'implementation', 'documentation']);
    // The two cards trade places on the canvas too, so the arrows keep flowing forward.
    expect(earlier.layout).toEqual({ testing: { x: 0, y: 0 }, implementation: { x: 254, y: 0 } });
    expect(types(moveStep(SMALL, 'implementation', 1))).toEqual(['testing', 'implementation', 'documentation']);
    expect(moveStep(SMALL, 'implementation', -1)).toBe(SMALL);
    expect(moveStep(SMALL, 'documentation', 1)).toBe(SMALL);
    expect(moveStep(SMALL, 'preview', 1)).toBe(SMALL);
  });

  it('places the automatic steps where the engine would', () => {
    const order = (draft: WorkflowInput, showAutomatic = true) => displayOrder(draft, showAutomatic).map((entry) => entry.type);
    expect(order(TASK)).toEqual(['merge_resolution', 'specification', 'design', 'implementation_plan', 'implementation', 'testing', 'preview', 'documentation']);
    expect(displayOrder(TASK, true).filter((entry) => entry.automatic).map((entry) => entry.type)).toEqual(['merge_resolution', 'preview']);
    expect(order(SPIKE)).toEqual(['merge_resolution', 'investigation', 'decision']);
    // Without a check after the last code step, Preview follows the code step itself.
    expect(order(seeded(['implementation', 'documentation']))).toEqual(['merge_resolution', 'implementation', 'preview', 'documentation']);
    expect(order(seeded(['diagnosis', 'fix', 'regression', 'documentation']))).toEqual(['merge_resolution', 'diagnosis', 'fix', 'regression', 'preview', 'documentation']);
    expect(order(TASK, false)).toEqual(types(TASK));
    expect(displayOrder(TASK, false).every((entry) => !entry.automatic)).toBe(true);
  });

  it('removing a step clears its layout', () => {
    const placed: WorkflowInput = { ...SMALL, layout: { start: { x: 0, y: 0 }, testing: { x: 300, y: 40 } } };
    const removed = removeStep(placed, 'testing');
    expect(types(removed)).toEqual(['implementation', 'documentation']);
    expect(removed.layout).toEqual({ start: { x: 0, y: 0 } });
    // The automatic steps, and types that are not there, cannot be removed.
    expect(removeStep(placed, 'preview')).toBe(placed);
    expect(removeStep(placed, 'design')).toBe(placed);
  });

  it('changing the lead clears the exact model', () => {
    const chosen = updateStep(TASK, 'implementation', { lead: 'leo', level: 'strong', model: 'opus' });
    expect(step(chosen, 'implementation')).toEqual({ type: 'implementation', tdd: true, lead: 'leo', level: 'strong', model: 'opus' });
    expect(step(updateStep(chosen, 'implementation', { lead: 'maya' }), 'implementation')).toEqual({ type: 'implementation', tdd: true, lead: 'maya', level: 'strong' });
    expect(step(updateStep(chosen, 'implementation', { lead: null }), 'implementation')).toEqual({ type: 'implementation', tdd: true, lead: null, level: 'strong' });
    // Other changes, and the same lead again, keep it.
    expect(step(updateStep(chosen, 'implementation', { gate: true, lead: 'leo' }), 'implementation')?.model).toBe('opus');
    // The settings of an automatic step go to `automatic`, never into the steps.
    const gated = updateStep(TASK, 'merge_resolution', { gate: true });
    expect(gated.automatic).toEqual({ merge_resolution: { type: 'merge_resolution', gate: true } });
    expect(types(gated)).toEqual(types(TASK));
  });
});

describe('putting agents, skills and knowledge on a step', () => {
  it('makes the first agent the lead, and its provider leaves the reviewers', () => {
    const plain = attach(TASK, 'design', { kind: 'agent', id: 'orion' }, AGENTS);
    expect(plain).toMatchObject({ ok: true, message: 'Orion now leads Design' });
    expect(step(plain.draft, 'design')).toEqual({ type: 'design', lead: 'orion' });

    const withReviewers = updateStep(TASK, 'implementation', { reviewerIds: ['orion', 'maya'], model: 'opus' });
    const led = attach(withReviewers, 'implementation', { kind: 'agent', id: 'leo' }, AGENTS);
    expect(led.ok).toBe(true);
    expect(led.message).toBe('Leo now leads Implementation. Orion left the reviewers: same provider as Leo');
    expect(step(led.draft, 'implementation')).toEqual({ type: 'implementation', tdd: true, lead: 'leo', reviewerIds: ['maya'] });
  });

  it('says in every language whether one reviewer or several left', () => {
    const team = [...AGENTS, { id: 'ivy', name: 'Ivy', provider: 'claude-code' }];
    const leaving = (ids: string[], locale: string) => {
      localStorage.setItem('orqestria.locale', locale);
      try {
        return attach(updateStep(TASK, 'design', { reviewerIds: ids }), 'design', { kind: 'agent', id: 'ivy' }, team).message;
      } finally {
        localStorage.removeItem('orqestria.locale');
      }
    };
    expect(leaving(['orion', 'leo'], 'en')).toContain('Orion and Leo left the reviewers');
    expect(leaving(['orion'], 'de')).toContain('Orion ist nicht mehr Reviewer');
    expect(leaving(['orion', 'leo'], 'de')).toContain('Orion und Leo sind nicht mehr Reviewer');
    expect(leaving(['orion'], 'hu')).toContain('Orion kikerült a reviewerek közül');
    expect(leaving(['orion', 'leo'], 'hu')).toContain('Orion és Leo kikerültek a reviewerek közül');
  });

  it('refuses a reviewer on the lead’s provider', () => {
    const led = updateStep(TASK, 'implementation', { lead: 'leo' });
    const refused = attach(led, 'implementation', { kind: 'agent', id: 'orion' }, AGENTS);
    expect(refused).toEqual({ draft: led, ok: false, message: "Orion can't review Leo: both use Claude Code" });
    expect(attach(led, 'implementation', { kind: 'agent', id: 'leo' }, AGENTS)).toEqual({ draft: led, ok: false, message: 'Leo is already on Implementation' });
  });

  it('adds a reviewer and raises the reviewer count to fit, up to three', () => {
    let draft = updateStep(TASK, 'implementation', { lead: 'leo' });
    const first = attach(draft, 'implementation', { kind: 'agent', id: 'maya' }, AGENTS);
    expect(first.message).toBe('Maya reviews Implementation');
    expect(step(first.draft, 'implementation')).toEqual({ type: 'implementation', tdd: true, lead: 'leo', reviewerIds: ['maya'] });
    draft = attach(first.draft, 'implementation', { kind: 'agent', id: 'nova' }, AGENTS).draft;
    expect(step(draft, 'implementation')?.reviewerCount).toBeUndefined();
    const third = attach(draft, 'implementation', { kind: 'agent', id: 'cleo' }, AGENTS);
    expect(step(third.draft, 'implementation')).toMatchObject({ reviewerIds: ['maya', 'nova', 'cleo'], reviewerCount: 3 });
    const fourth = attach(third.draft, 'implementation', { kind: 'agent', id: 'zed' }, [...AGENTS, { id: 'zed', name: 'Zed', provider: 'other' }]);
    expect(fourth).toEqual({ draft: third.draft, ok: false, message: 'Implementation already has 3 reviewers' });
  });

  it('adds a skill or a source once', () => {
    const skills = [{ id: 'sk-1', name: 'api-design' }];
    const skilled = attach(TASK, 'implementation', { kind: 'skill', id: 'sk-1' }, AGENTS, skills);
    expect(skilled.message).toBe('api-design added to Implementation');
    expect(step(skilled.draft, 'implementation')?.skillIds).toEqual(['sk-1']);
    expect(attach(skilled.draft, 'implementation', { kind: 'skill', id: 'sk-1' }, AGENTS, skills)).toMatchObject({ ok: false, message: 'api-design is already on Implementation' });

    const reading = attach(TASK, 'design', { kind: 'source', id: 'spec' }, AGENTS);
    expect(reading.message).toBe('Design reads Specifications');
    expect(step(reading.draft, 'design')?.reads).toEqual(['spec']);
    expect(attach(reading.draft, 'design', { kind: 'source', id: 'spec' }, AGENTS)).toMatchObject({ ok: false, message: 'Design already reads Specifications' });

    // An automatic step that runs agents takes them too; its settings go to `automatic`.
    expect(attach(TASK, 'merge_resolution', { kind: 'skill', id: 'sk-1' }, AGENTS, skills).draft.automatic).toEqual({ merge_resolution: { type: 'merge_resolution', skillIds: ['sk-1'] } });
  });

  it('keeps check steps, Start and Done free of attachments', () => {
    expect(attach(TASK, 'testing', { kind: 'agent', id: 'leo' }, AGENTS)).toEqual({ draft: TASK, ok: false, message: 'Testing runs without agents, skills or knowledge' });
    expect(attach(TASK, 'preview', { kind: 'skill', id: 'sk-1' }, AGENTS).message).toBe('Preview runs without agents, skills or knowledge');
    expect(attach(TASK, 'start', { kind: 'source', id: 'spec' }, AGENTS).message).toBe('Start runs without agents, skills or knowledge');
  });
});

describe('knowledge steps in a draft', () => {
  it('puts a Knowledge review first and counts its one reviewer', () => {
    const draft = insertStep(TASK, 'knowledge_review', -1);
    expect(types(draft)[0]).toBe('knowledge_review');
    expect(step(draft, 'knowledge_review')).toEqual({ type: 'knowledge_review' });
    expect([defaultReviewers('knowledge_review'), defaultReviewers('knowledge_update'), defaultReviewers('testing'), defaultReviewers('design')]).toEqual([1, 2, 0, 2]);
    const led = updateStep(draft, 'knowledge_review', { lead: 'leo' });
    const one = attach(led, 'knowledge_review', { kind: 'agent', id: 'maya' }, AGENTS);
    expect(step(one.draft, 'knowledge_review')).toEqual({ type: 'knowledge_review', lead: 'leo', reviewerIds: ['maya'] });
    const two = attach(one.draft, 'knowledge_review', { kind: 'agent', id: 'nova' }, AGENTS);
    expect(step(two.draft, 'knowledge_review')).toMatchObject({ reviewerIds: ['maya', 'nova'], reviewerCount: 2 });
  });

  it('lists the knowledge steps as their own group, first', () => {
    expect(STEP_GROUPS.map((group) => group.id)).toEqual(['knowledge', 'steps']);
    expect(STEP_GROUPS[0]!.types).toEqual(['knowledge_review', 'knowledge_update']);
    expect(PLACEABLE_TYPES.slice(0, 3)).toEqual(['knowledge_review', 'knowledge_update', 'specification']);
    expect([isKnowledgeStep('knowledge_update'), isKnowledgeStep('documentation')]).toEqual([true, false]);
  });
});

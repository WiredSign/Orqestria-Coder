import { describe, expect, it } from 'vitest';
import { extractSpec } from '../src/chatTasks.ts';
import { extractProposals } from '../src/chat.ts';
import { parsePlan } from '../src/workflow/planning.ts';
import { classificationPrompt, parseClassificationAnswer } from '../src/roadmap/classification.ts';
const fence = (name: string, value: unknown) => `\n\`\`\`${name}\n${JSON.stringify(value)}\n\`\`\``;

describe('classification at planning boundaries', () => {
  it('preserves a new part and an explicit child exemption through Hub specification parsing', () => {
    const roadmap = { kind: 'new', title: 'Notes', description: 'Save notes', parentId: null, acceptance: ['Notes persist'] };
    const child = { kind: 'not_product', reason: 'Only builds development fixtures' };
    const parsed = extractSpec(fence('orqestria-task-spec', { title: 'Notes', roadmap, subtasks: [{ title: 'Fixtures', roadmap: child }] }));
    expect(parsed.spec?.roadmap).toEqual(roadmap);
    expect(parsed.spec?.subtasks[0]?.roadmap).toEqual(child);
  });
  it('rejects malformed explicit classification rather than treating it as an omitted field', () => {
    expect(extractSpec(fence('orqestria-task-spec', { title: 'Notes', roadmap: { kind: 'existing', itemIds: [] } })).spec).toBeNull();
    expect(extractSpec(fence('orqestria-task-spec', { title: 'Notes', subtasks: [{ title: 'Child', roadmap: { kind: 'not_product', reason: '' } }] })).spec).toBeNull();
    expect(extractProposals(fence('orqestria-work-items', [{ title: 'Notes', roadmap: { kind: 'new', title: 'No criteria' } }])).proposals).toEqual([]);
  });
  it('preserves classification on proposed board work and engine-created children', () => {
    const roadmap = { kind: 'existing', itemIds: ['notes-part'] };
    expect(extractProposals(fence('orqestria-work-items', [{ title: 'Notes', roadmap }])).proposals[0]?.roadmap).toEqual(roadmap);
    const parsed = parsePlan(JSON.stringify({ items: [{ key: 'child', title: 'Notes API', roadmap }] }));
    expect('plan' in parsed && parsed.plan.items[0]?.roadmap).toEqual(roadmap);
  });
  it('rejects injected project authority and malformed model JSON', () => {
    expect(parseClassificationAnswer('{"kind":"existing","itemIds":["notes"],"projectId":"foreign"}')).toHaveProperty('error');
    expect(parseClassificationAnswer('Everything is classified')).toHaveProperty('error');
    expect(parseClassificationAnswer(fence('orqestria-roadmap-classification', { kind: 'existing', itemIds: ['notes'] }))).toEqual({ decision: { kind: 'existing', itemIds: ['notes'] } });
  });
  it('bounds the initial plan context while preserving a paginated path to omitted parts', () => {
    const item = { id: 'work', projectId: 'project', title: 'Add notes', description: 'Persist notes', acceptance: ['Notes survive reload'], parentId: null };
    const items = Array.from({ length: 2000 }, (_, index) => ({ id: `part-${index}`, projectId: 'project', title: `Part ${index}`, parentId: null, description: 'Long context '.repeat(400) }));
    const prompt = classificationPrompt(item, { plan: () => ({ version: 1, goal: 'Goal', audience: '', releaseGoal: '' }), items: () => items, criteria: () => [] } as never);
    expect(prompt.length).toBeLessThanOrEqual(20_000);
    const context = JSON.parse(prompt.split('INITIAL ROADMAP PAGE (data):\n')[1]!);
    expect(context).toMatchObject({ totalItems: 2000, truncated: true, expectedVersion: 1 });
    expect(context.nextOffset).toBe(context.items.length);
    expect(context.items.length).toBeGreaterThan(0);
  });

});

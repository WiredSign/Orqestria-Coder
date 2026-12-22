import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskModal } from '../app/taskModal';
import type { OrqestriaClient, KnowledgeDocument, RunDetail, ServerAgent, ServerCard, SkillInfo, WorkItemDetail } from '../src/client/api';
import { locales } from '../src/index';

const tick = () => new Promise((r) => setTimeout(r, 0));
const team = [
  { id: 'a1', name: 'Leo', role: 'Lead developer', avatarUrl: null, provider: 'claude-code', active: true },
  { id: 'a2', name: 'Maya', role: 'Code reviewer', avatarUrl: null, provider: 'codex', active: true },
] as unknown as ServerAgent[];

const skill = (over: Partial<SkillInfo>): SkillInfo => ({
  id: 's1', name: 'form-validation', description: 'Validate input on blur', source: 'manual', origin: 'manual', originPath: null, projectId: null, version: null,
  contentHash: 'h', executable: [], trust: 'trusted', status: 'available', usable: true, agentScope: 'all', reviewedBy: 'gabor', reviewedAt: null, updatedAt: '2026-10-17T00:00:00Z', assignments: [], ...over,
});
const SKILLS = [
  skill({}),
  skill({ id: 's2', name: 'imported-skill', description: 'From a SKILL.md', trust: 'untrusted', usable: false }),
  skill({ id: 's3', name: 'old-skill', trust: 'blocked', usable: false }),
  skill({ id: 's4', name: 'other-project', projectId: 'p2' }),
  skill({ id: 's5', name: 'reviewer-only', agentScope: 'assigned', assignments: [{ id: 'x', skillId: 's5', agentId: 'a2', phase: null, projectId: null, mode: 'dynamic' }] }),
];
const doc = (over: Partial<KnowledgeDocument>): KnowledgeDocument => ({
  id: 'd1', projectId: 'p1', canonicalKey: 'note:1', docType: 'note', title: 'Login rules', status: 'approved', currentVersion: 2, humanProtected: true, workItemId: null,
  createdAt: '2026-10-17T00:00:00Z', updatedAt: '2026-10-17T00:00:00Z', ...over,
});
const DOCUMENTS = [doc({}), doc({ id: 'd2', title: 'Old design', docType: 'architecture', status: 'superseded' }), doc({ id: 'd3', title: 'API spec', docType: 'spec', canonicalKey: 'spec:w1', workItemId: 'w1' })];

function card(over: Partial<ServerCard> = {}): ServerCard {
  return {
    id: 'w1', title: 'Add a login form', type: 'task', priority: 'medium', state: 'ready', phase: null, parent: null, lead: null, reviewers: [],
    commentCount: 0, subtasks: [], workingAgent: null, reviewVerdict: null, dependsOn: [], runState: null, blockedReason: null, pendingApprovalId: null, progress: null, ...over,
  };
}
function item(over: Partial<WorkItemDetail> = {}): WorkItemDetail {
  return {
    id: 'w1', projectId: 'p1', parentId: null, type: 'task', title: 'Add a login form', description: '', acceptance: [], priority: 'medium', state: 'ready', template: null,
    preferredLeadAgentId: null, allocationMode: 'auto', manualReviewerIds: [], approvalPhases: [], pinnedSkillIds: [], pinnedDocumentIds: [], source: 'user', version: 1,
    createdAt: '2026-10-17T00:00:00Z', updatedAt: '2026-10-17T00:00:00Z', createdBy: 'user', ...over,
  };
}

function setup(options: { card?: Partial<ServerCard>; item?: Partial<WorkItemDetail>; run?: RunDetail | null } = {}) {
  let current = item(options.item);
  const cards = new Map([['w1', card(options.card)]]);
  const client = {
    workItem: vi.fn(async () => current),
    updateWorkItem: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
      current = { ...current, ...patch } as WorkItemDetail;
      return current;
    }),
    run: vi.fn(async () => options.run ?? null),
    browserWaits: vi.fn(async () => [] as unknown[]),
    team: vi.fn(async () => team),
    stale: vi.fn(async () => []),
    conversation: vi.fn(async () => []),
    skills: vi.fn(async () => SKILLS),
    knowledge: vi.fn(async () => DOCUMENTS),
    createWorkItem: vi.fn(async () => ({ id: 'w9' })),
    transition: vi.fn(async () => ({})),
  };
  const modal = new TaskModal({ client: client as unknown as OrqestriaClient, messages: locales.en, card: (id) => cards.get(id) });
  const dialog = () => document.querySelector('dialog.task-modal') as HTMLDialogElement;
  return { modal, client, dialog };
}

const button = (root: ParentNode, text: string) => [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as HTMLButtonElement;
const cell = (root: ParentNode, name: string) => [...root.querySelectorAll('.td-meta__cell')].find((c) => c.querySelector('.td-meta__label')?.textContent === name) as HTMLElement;
const row = (root: ParentNode, name: string) => [...root.querySelectorAll('.pin-option')].find((r) => r.querySelector('.skill-picker-agent__name')?.textContent === name) as HTMLElement;
const editValue = (root: ParentNode, name: string) => cell(root, name).querySelector('button.is-editable') as HTMLButtonElement;

afterEach(() => document.querySelectorAll('dialog').forEach((d) => d.remove()));

describe('Pinning skills and Knowledge Base documents in the work item modal', () => {
  it('pins a trusted skill; untrusted, blocked and other projects’ skills cannot be chosen', async () => {
    const { modal, client, dialog } = setup();
    await modal.open('w1');
    const d = dialog();
    expect(cell(d, 'Skills').textContent).toContain('Chosen for each phase by the skill rules');
    editValue(d, 'Skills').click();
    await tick();
    const editor = cell(d, 'Pinned skills');
    expect(editor.getAttribute('role')).toBe('group');
    expect(editor.textContent).toContain('Only trusted skills can be pinned');
    expect([...editor.querySelectorAll('.pin-option .skill-picker-agent__name')].map((n) => n.textContent)).toEqual(['form-validation', 'reviewer-only', 'imported-skill', 'old-skill']);
    expect(row(editor, 'imported-skill').querySelector('input')!.disabled).toBe(true);
    expect(row(editor, 'imported-skill').textContent).toContain('Not trusted yet; trust it on the Skills page to pin it');
    expect(row(editor, 'old-skill').textContent).toContain('Inactive; activate it on the Skills page');
    expect(row(editor, 'reviewer-only').textContent).toContain('only its assigned agents');
    // Other meta cells wait while this editor is open.
    expect(editValue(d, 'Knowledge').disabled).toBe(true);

    const input = row(editor, 'form-validation').querySelector('input')!;
    input.checked = true;
    input.dispatchEvent(new Event('change'));
    expect(editor.querySelector('.pin-chip .skill-agent-chip__name')!.textContent).toBe('form-validation');
    button(editor, 'Save').click();
    await tick();
    expect(client.updateWorkItem).toHaveBeenCalledExactlyOnceWith('w1', { pinnedSkillIds: ['s1'] });
    const chip = cell(d, 'Skills').querySelector('.td-chip')!;
    expect(chip.textContent).toBe('form-validationpinned');
    expect(chip.classList.contains('td-chip--pending')).toBe(true);
    expect(cell(d, 'Skills').textContent).toContain('Plus what the skill rules choose for each phase.');
    expect(editValue(d, 'Knowledge').disabled).toBe(false);
  });

  it('unpins a skill again, also one that lost its trust since', async () => {
    const { modal, client, dialog } = setup({ item: { pinnedSkillIds: ['s1', 's2'] } });
    await modal.open('w1');
    const d = dialog();
    // Names come from the catalogs, loaded because something is pinned.
    expect(client.skills).toHaveBeenCalledWith('p1');
    expect(cell(d, 'Skills').querySelector('.td-chip--warning')!.textContent).toContain('imported-skill');
    expect(cell(d, 'Skills').querySelector('.td-pins__notes')!.textContent).toBe('“imported-skill” is left out: not trusted yet; trust it on the Skills page to pin it.');
    editValue(d, 'Skills').click();
    await tick();
    const editor = cell(d, 'Pinned skills');
    (editor.querySelector('[aria-label="Unpin imported-skill"]') as HTMLButtonElement).click();
    expect(row(editor, 'imported-skill').querySelector('input')!.disabled).toBe(true);
    button(editor, 'Save').click();
    await tick();
    expect(client.updateWorkItem).toHaveBeenCalledExactlyOnceWith('w1', { pinnedSkillIds: ['s1'] });
  });

  it('pins approved documents only, and Cancel keeps the pins as they were', async () => {
    const { modal, client, dialog } = setup();
    await modal.open('w1');
    const d = dialog();
    editValue(d, 'Knowledge').click();
    await tick();
    let editor = cell(d, 'Pinned documents');
    expect([...editor.querySelectorAll('.pin-option .skill-picker-agent__name')].map((n) => n.textContent)).toEqual(['Login rules', 'API spec']);
    expect(row(editor, 'API spec').textContent).toContain('Specification · v2 · read for this work item anyway');
    const input = row(editor, 'Login rules').querySelector('input')!;
    input.checked = true;
    input.dispatchEvent(new Event('change'));
    button(editor, 'Cancel').click();
    expect(client.updateWorkItem).not.toHaveBeenCalled();
    expect(cell(d, 'Knowledge').textContent).toContain('Read at each phase from the approved Knowledge Base');

    editValue(d, 'Knowledge').click();
    await tick();
    editor = cell(d, 'Pinned documents');
    const again = row(editor, 'Login rules').querySelector('input')!;
    expect(again.checked).toBe(false);
    again.checked = true;
    again.dispatchEvent(new Event('change'));
    button(editor, 'Save').click();
    await tick();
    expect(client.updateWorkItem).toHaveBeenCalledExactlyOnceWith('w1', { pinnedDocumentIds: ['d1'] });
    expect(cell(d, 'Knowledge').querySelector('.td-chip')!.textContent).toBe('Login rulespinned');
  });

  it('after a run, shows what the latest phase used, with the pinned ones marked', async () => {
    const run = {
      id: 'r1', state: 'active', template: 'task', phases: ['implementation'], currentPhaseIndex: 0, blockedReason: null, executionCount: 2,
      attempts: [{
        id: 't1', phase: 'implementation', attempt: 1, state: 'reviewing', outcome: null, leadAgentId: 'a1', reviewerAgentIds: ['a2'],
        selection: {
          skills: {
            a1: {
              selected: [{ skillId: 's1', name: 'form-validation', mode: 'pinned', reason: 'pinned to this work item' }, { skillId: 's9', name: 'api-design', mode: 'mandatory', reason: 'mandatory' }],
              skipped: [{ skillId: 's5', name: 'reviewer-only', reason: 'pinned to this work item, but limited to its assigned agents' }],
            },
          },
        },
        contextRefs: [
          { documentId: 'd1', canonicalKey: 'note:1', docType: 'note', version: 2, reason: 'pinned to this work item' },
          { documentId: 'd3', canonicalKey: 'spec:w1', docType: 'spec', version: 2, reason: 'this work item' },
        ],
        reviews: [],
      }],
    } as unknown as RunDetail;
    const { modal, dialog } = setup({ card: { state: 'running', phase: 'Implementation' }, item: { state: 'running', pinnedSkillIds: ['s1', 's5'], pinnedDocumentIds: ['d1'] }, run });
    await modal.open('w1');
    const d = dialog();
    expect([...cell(d, 'Skills').querySelectorAll('.td-chip')].map((c) => c.textContent)).toEqual(['form-validationpinned', 'api-designmandatory', 'reviewer-onlypinned']);
    expect(cell(d, 'Skills').querySelector('.td-chip--warning')!.getAttribute('title')).toBe('limited to its assigned agents');
    expect(cell(d, 'Skills').querySelector('.td-pins__notes')!.textContent).toBe('“reviewer-only” is left out: limited to its assigned agents.');
    expect(cell(d, 'Skills').textContent).not.toContain('Plus what the skill rules choose');
    expect([...cell(d, 'Knowledge').querySelectorAll('.td-chip')].map((c) => c.textContent)).toEqual(['Login rules v2pinned', 'API spec v2']);
  });

  it('keeps finished work read-only', async () => {
    const { modal, dialog } = setup({ card: { state: 'done' }, item: { state: 'done', pinnedSkillIds: ['s1'] } });
    await modal.open('w1');
    expect(cell(dialog(), 'Skills').querySelector('button.td-meta__value')).toBeNull();
    expect(cell(dialog(), 'Knowledge').querySelector('button.td-meta__value')).toBeNull();
  });

  it('pins on a new work item go to the runtime right after it is created', async () => {
    const { modal, client, dialog } = setup();
    await modal.openCreate('p1');
    const d = dialog();
    const title = d.querySelector('input#td-title') as HTMLInputElement;
    title.value = 'Add a login form';
    title.dispatchEvent(new Event('input'));
    editValue(d, 'Skills').click();
    await tick();
    const input = row(cell(d, 'Pinned skills'), 'form-validation').querySelector('input')!;
    input.checked = true;
    input.dispatchEvent(new Event('change'));
    button(cell(d, 'Pinned skills'), 'Save').click();
    await tick();
    expect(client.updateWorkItem).not.toHaveBeenCalled();
    expect(cell(d, 'Skills').textContent).toContain('form-validation');
    button(d, 'Create work item').click();
    await tick();
    await tick();
    // This client lists no workflows, so the runtime picks the workflow and its gates.
    expect(client.createWorkItem).toHaveBeenCalledExactlyOnceWith('p1', { type: 'task', title: 'Add a login form', priority: 'medium' });
    expect(client.updateWorkItem).toHaveBeenCalledExactlyOnceWith('w9', { pinnedSkillIds: ['s1'], pinnedDocumentIds: [] });
  });
});

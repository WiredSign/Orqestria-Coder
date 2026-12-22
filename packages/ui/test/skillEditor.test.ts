import { afterEach, describe, expect, it, vi } from 'vitest';
import { assignedAgentIds, openSkillEditor } from '../app/skillEditor';
import type { OrqestriaClient, ServerAgent, SkillInfo } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));
const agents = [
  { id: 'a1', name: 'Leo', role: 'Lead developer', avatarUrl: null, provider: 'claude-code' },
  { id: 'a2', name: 'Maya', role: 'Code reviewer', avatarUrl: null, provider: 'codex' },
] as unknown as ServerAgent[];

const skill = (over: Partial<SkillInfo & { body: string }> = {}): SkillInfo & { body: string } => ({
  id: 's1', name: 'api-design', description: 'REST rules', source: 'manual', origin: 'manual', originPath: null, projectId: null, version: null,
  contentHash: 'h', executable: [], trust: 'trusted', status: 'available', usable: true, reviewedBy: 'u', reviewedAt: null, updatedAt: '',
  agentScope: 'assigned', assignments: [{ id: 'r1', skillId: 's1', agentId: 'a2', phase: null, projectId: null, mode: 'dynamic' }],
  body: '# API design\n\n**Use** nouns.', ...over,
});

afterEach(() => document.querySelectorAll('dialog').forEach((d) => d.remove()));

function click(label: string): void {
  ([...document.querySelectorAll('dialog.skill-modal button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement).click();
}

describe('Skill editor (ContentTrail modal)', () => {
  it('creates a skill with name, description, assigned agents, markdown instructions and the switch', async () => {
    const createSkill = vi.fn(async (input: unknown) => ({ ...skill(), ...(input as object) }));
    const onSaved = vi.fn();
    openSkillEditor({ client: { createSkill } as unknown as OrqestriaClient, agents, onSaved });
    const dialog = document.querySelector('dialog.skill-modal')!;
    expect(dialog.querySelector('#skill-modal-title')!.textContent).toBe('Create Skill');
    expect(dialog.querySelector('.skill-modal__count')!.textContent).toBe('0 agents');
    expect(dialog.querySelector('.skill-agent-chips-empty')!.textContent).toBe('No agents assigned yet (optional).');
    (dialog.querySelector('#skill-name') as HTMLInputElement).value = 'api-design';
    (dialog.querySelector('#skill-description') as HTMLInputElement).value = 'REST rules';
    click('Add Agent');
    const leo = dialog.querySelector('.skill-picker-agent__input[value="a1"]') as HTMLInputElement;
    leo.checked = true;
    leo.dispatchEvent(new Event('change'));
    expect(dialog.querySelector('.skill-modal__count')!.textContent).toBe('1 agent');
    expect(dialog.querySelector('.skill-agent-chip__name')!.textContent).toBe('Leo');
    click('Markdown');
    const source = dialog.querySelector('.rich-editor__source') as HTMLTextAreaElement;
    source.value = '# API design\n\nUse nouns.';
    source.dispatchEvent(new Event('input'));
    (dialog.querySelector('#skill-active') as HTMLInputElement).checked = false;
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    expect(createSkill).toHaveBeenCalledWith({ name: 'api-design', description: 'REST rules', body: '# API design\n\nUse nouns.', agentIds: ['a1'], active: false });
    expect(onSaved).toHaveBeenCalled();
  });

  it('edits only what changed: an untouched editor does not rewrite the stored markdown', async () => {
    const updateSkill = vi.fn(async () => skill());
    openSkillEditor({ client: { updateSkill } as unknown as OrqestriaClient, agents, skill: skill(), onSaved: () => undefined });
    const dialog = document.querySelector('dialog.skill-modal')!;
    expect(dialog.querySelector('#skill-modal-title')!.textContent).toBe('Edit Skill');
    expect(dialog.querySelector('.skill-agent-chip__name')!.textContent).toBe('Maya');
    (dialog.querySelector('.skill-agent-chip__remove') as HTMLButtonElement).click();
    expect(dialog.querySelector('.skill-modal__count')!.textContent).toBe('0 agents');
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    expect(updateSkill).toHaveBeenCalledWith('s1', { agentIds: [], active: true });
  });

  it('keeps a discovered skill read-only but lets agents and the switch change', async () => {
    const updateSkill = vi.fn(async () => skill());
    openSkillEditor({
      client: { updateSkill } as unknown as OrqestriaClient, agents,
      skill: skill({ source: 'discovered', origin: 'claude-code', originPath: '/h/.claude/skills/api-design/SKILL.md', trust: 'untrusted', usable: false, agentScope: 'all', assignments: [] }),
      onSaved: () => undefined,
    });
    const dialog = document.querySelector('dialog.skill-modal')!;
    expect((dialog.querySelector('#skill-name') as HTMLInputElement).readOnly).toBe(true);
    expect(dialog.textContent).toContain('/h/.claude/skills/api-design/SKILL.md');
    expect(dialog.textContent).toContain('Not trusted in this version yet');
    expect(dialog.querySelector('.rich-editor')!.classList.contains('is-readonly')).toBe(true);
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    expect(updateSkill).toHaveBeenCalledWith('s1', { agentIds: [], active: true });
  });

  it('opens a SKILL.md with a table in markdown view so nothing is lost', () => {
    openSkillEditor({ client: {} as OrqestriaClient, agents, skill: skill({ body: '| a | b |\n|---|---|\n| 1 | 2 |' }), onSaved: () => undefined });
    const dialog = document.querySelector('dialog.skill-modal')!;
    expect((dialog.querySelector('.rich-editor__source') as HTMLTextAreaElement).hidden).toBe(false);
    expect(dialog.querySelector('.rich-editor__note')!.textContent).toContain('tables');
  });

  it('reads assigned agents from agent-level rules when the skill is limited', () => {
    expect(assignedAgentIds(skill())).toEqual(['a2']);
    expect(assignedAgentIds(skill({ agentScope: 'all' }))).toEqual([]);
  });
});

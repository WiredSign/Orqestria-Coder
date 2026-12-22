import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProjectLeadSelector, renderProjectLeadPanel } from '../app/projectLead';
import type { OrqestriaClient, ProjectAgent, ProjectLeadView } from '../src/client/api';
import { m } from '@orqestria/i18n';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const agents = ['Orion', 'Lyra'].map((name, index): ProjectAgent => ({
  id: `a${index}`, name, role: 'architect', persona: {}, provider: 'codex', preferredModel: null,
  preferredEffort: null, fallbackModels: [], active: true, activeInProject: true, avatarUrl: null,
}));
const initial: ProjectLeadView = {
  policy: { agentId: 'a0', autonomy: 'autonomous', instructions: '# Mandate\nFinish the accepted scope.', revision: 4 },
  configured: true, available: true, defaultAgentId: 'a0', defaultInstructions: '# Mandate\nFinish the accepted scope.',
};
afterEach(() => document.body.replaceChildren());

const EVERY = ['lead_swap_in_team', 'direction_decisions', 'worktree_cleanup', 'test_environment_access'] as const;
describe('full autonomy', () => {
  async function panel(view: ProjectLeadView) {
    const root = document.body.appendChild(document.createElement('div'));
    const updateProjectLead = vi.fn(async () => initial);
    await renderProjectLeadPanel(root, { client: { projectLead: async () => view, projectAgents: async () => agents, updateProjectLead } as unknown as OrqestriaClient, projectId: 'p1', mandate: true });
    const select = root.querySelector<HTMLSelectElement>('[data-lead-autonomy]')!;
    const choose = (level: string) => { select.value = level; select.dispatchEvent(new Event('change')); };
    const save = async () => { root.querySelector<HTMLButtonElement>('[data-action="save-lead"]')!.click(); await tick(); };
    return { root, select, choose, save, updateProjectLead };
  }

  it('is a fourth level with no ticks: it saves every allowance, the other levels save none', async () => {
    const { root, select, choose, save, updateProjectLead } = await panel({ ...initial, allowanceUses: { worktree_cleanup: 2, lead_swap_in_team: 1 } });
    expect([...select.options].map((option) => option.value)).toEqual(['full', 'autonomous', 'auto', 'approval']);
    expect(select.value).toBe('autonomous');
    expect(root.querySelector('input[type="checkbox"]')).toBeNull();
    const note = () => root.querySelector<HTMLElement>('.project-lead__level-note')!;
    expect(note().hidden).toBe(false);
    expect(note().textContent).toBe(m.project_lead_level_note_autonomous());
    choose('full');
    expect(note().textContent).toContain(m.project_lead_level_note_full());
    expect(note().textContent).toContain(m.project_lead_allowance_uses({ count: 3 }));
    choose('auto');
    expect(note().textContent).toBe(m.project_lead_level_note_auto());
    choose('approval');
    expect(note().textContent).toBe(m.project_lead_level_note_approval());
    choose('full');
    await save();
    expect(updateProjectLead).toHaveBeenLastCalledWith('p1', expect.objectContaining({ autonomy: 'autonomous', allowances: [...EVERY] }));
  });

  it('shows a policy with every allowance as Full autonomy, folded too, and a lowered level drops them', async () => {
    const { root, select, choose, save, updateProjectLead } = await panel({ ...initial, policy: { ...initial.policy, allowances: [...EVERY] } });
    expect(select.value).toBe('full');
    expect(root.querySelector('.project-lead__summary')!.textContent).toContain(m.project_lead_autonomy_full());
    choose('auto');
    expect(root.querySelector<HTMLElement>('.project-lead__level-note')!.textContent).toBe(m.project_lead_level_note_auto());
    await save();
    expect(updateProjectLead).toHaveBeenLastCalledWith('p1', expect.objectContaining({ autonomy: 'auto', allowances: [] }));
  });
});

function chooseAgent(root: HTMLElement, id: string): void {
  root.querySelector<HTMLButtonElement>('[data-lead-agent] .skill-add-button')!.click();
  root.querySelector<HTMLInputElement>(`[data-lead-agent] input[type="radio"][value="${id}"]`)!.click();
}

function removeAgent(root: HTMLElement): void {
  root.querySelector<HTMLButtonElement>('[data-lead-agent] .skill-agent-chip__remove')!.click();
}

function selectedAgent(root: HTMLElement): string | undefined {
  return root.querySelector<HTMLInputElement>('[data-lead-agent] input[type="radio"]:checked')?.value;
}

describe('project responsible agent', () => {
  it('starts with existing Orion and supports explicit removal and replacement', async () => {
    const selector = createProjectLeadSelector({ client: { team: async () => agents } as unknown as OrqestriaClient });
    document.body.append(selector.element);
    await tick();
    expect(selector.value()).toEqual({ agentId: 'a0', autonomy: 'autonomous', instructions: expect.any(String), allowances: [] });
    expect(selector.element.querySelector('.skill-agent-chip__name')?.textContent).toBe('Orion');
    removeAgent(selector.element);
    expect(selector.value()?.agentId).toBeNull();
    expect(selector.element.querySelector<HTMLSelectElement>('[data-lead-autonomy]')!.disabled).toBe(true);
    chooseAgent(selector.element, 'a1');
    expect(selector.value()?.agentId).toBe('a1');
    expect(selector.element.querySelectorAll('.skill-agent-chip__remove')).toHaveLength(1);
    expect(selector.element.querySelector<HTMLSelectElement>('[data-lead-autonomy]')!.disabled).toBe(false);
  });

  it('saves replacement and mandate together with a revision and can then disable it', async () => {
    let state = structuredClone(initial);
    const writes: unknown[] = [];
    const client = {
      projectLead: async () => structuredClone(state), projectAgents: async () => agents,
      updateProjectLead: async (_id: string, input: typeof initial.policy & { expectedRevision: number }) => {
        writes.push(input);
        state = { ...state, policy: { agentId: input.agentId, autonomy: input.autonomy, instructions: input.instructions, revision: 5 } };
        return structuredClone(state);
      },
    } as unknown as OrqestriaClient;
    const root = document.createElement('div'); document.body.append(root);
    await renderProjectLeadPanel(root, { client, projectId: 'p1', mandate: true });
    chooseAgent(root, 'a1');
    const mandate = root.querySelector<HTMLTextAreaElement>('[data-lead-instructions]')!;
    mandate.value = '# Goal\nShip with screenshots.'; mandate.dispatchEvent(new Event('input'));
    root.querySelector<HTMLButtonElement>('[data-action="save-lead"]')!.click(); await tick();
    expect(writes[0]).toEqual({ agentId: 'a1', autonomy: 'autonomous', instructions: '# Goal\nShip with screenshots.', allowances: [], expectedRevision: 4 });
    removeAgent(root);
    root.querySelector<HTMLButtonElement>('[data-action="save-lead"]')!.click(); await tick();
    expect(writes[1]).toMatchObject({ agentId: null, expectedRevision: 5, instructions: '# Goal\nShip with screenshots.' });
  });

  it('folds the Roadmap panel into one line that names the lead and autonomy', async () => {
    const root = document.createElement('div'); document.body.append(root);
    await renderProjectLeadPanel(root, { client: { projectLead: async () => initial, projectAgents: async () => agents, updateProjectLead: vi.fn() } as unknown as OrqestriaClient, projectId: 'p1', mandate: true });
    const fold = root.querySelector<HTMLDetailsElement>('details.project-lead__fold')!;
    expect(fold.open).toBe(false);
    expect(fold.querySelector('summary')?.textContent).toBe('Project leadOrion · Autonomous');
    fold.open = true;
    const field = root.querySelector<HTMLTextAreaElement>('textarea')!;
    field.value = 'Edited'; field.dispatchEvent(new Event('input'));
    root.querySelector<HTMLButtonElement>('[data-action="save-lead"]')!.click(); await tick();
    expect(root.querySelector<HTMLDetailsElement>('details.project-lead__fold')!.open).toBe(true);
  });

  it('opens the Roadmap panel when no lead is assigned', async () => {
    const root = document.createElement('div');
    await renderProjectLeadPanel(root, { client: { projectLead: async () => ({ ...initial, policy: { ...initial.policy, agentId: null } }), projectAgents: async () => agents, updateProjectLead: vi.fn() } as unknown as OrqestriaClient, projectId: 'p1', mandate: true });
    const fold = root.querySelector<HTMLDetailsElement>('details.project-lead__fold')!;
    expect(fold.open).toBe(true);
    expect(fold.querySelector('summary')?.textContent).toBe('Project leadNo project lead');
  });

  it('keeps a stale draft and exposes the save error without overwriting a newer owner', async () => {
    const root = document.createElement('div');
    const updateProjectLead = vi.fn(async () => { throw new Error('Changed elsewhere'); });
    await renderProjectLeadPanel(root, { client: { projectLead: async () => initial, projectAgents: async () => agents, updateProjectLead } as unknown as OrqestriaClient, projectId: 'p1', mandate: true });
    const field = root.querySelector<HTMLTextAreaElement>('textarea')!;
    field.value = 'Keep my draft'; field.dispatchEvent(new Event('input'));
    root.querySelector<HTMLButtonElement>('[data-action="save-lead"]')!.click(); await tick();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Changed elsewhere');
    expect(field.value).toBe('Keep my draft');
    expect(updateProjectLead).toHaveBeenCalledTimes(1);
  });

  it('keeps a deliberately empty saved mandate when changing the owner outside Roadmap', async () => {
    const root = document.createElement('div'); document.body.append(root);
    const updateProjectLead = vi.fn(async () => initial);
    await renderProjectLeadPanel(root, { client: { projectLead: async () => ({ ...initial, policy: { ...initial.policy, instructions: '' } }), projectAgents: async () => agents, updateProjectLead } as unknown as OrqestriaClient, projectId: 'p1' });
    chooseAgent(root, 'a1');
    root.querySelector<HTMLButtonElement>('[data-action="save-lead"]')!.click(); await tick();
    expect(updateProjectLead).toHaveBeenCalledWith('p1', expect.objectContaining({ instructions: '', agentId: 'a1' }));
  });

  it('shows an unavailable owner without silently selecting Orion', async () => {
    const root = document.createElement('div');
    const updateProjectLead = vi.fn(async () => initial);
    await renderProjectLeadPanel(root, { client: { projectLead: async () => ({ ...initial, available: false, policy: { ...initial.policy, agentId: 'deleted' } }), projectAgents: async () => agents, updateProjectLead } as unknown as OrqestriaClient, projectId: 'p1' });
    expect(root.querySelector('.skill-agent-chip__name')?.textContent?.toLowerCase()).toContain('unavailable');
    expect(selectedAgent(root)).not.toBe('a0');
    expect(root.textContent).toContain('unavailable');
    removeAgent(root);
    root.querySelector<HTMLButtonElement>('[data-action="save-lead"]')!.click(); await tick();
    expect(updateProjectLead).toHaveBeenCalledWith('p1', expect.objectContaining({ agentId: null, expectedRevision: 4 }));
  });

  it('searches the loaded team and replaces a single lead locally until Save', async () => {
    const team = ['Orion', 'Lyra', 'Maya', 'Leo', 'Nova', 'Axel'].map((name, index) => ({ ...agents[0]!, id: `a${index}`, name }));
    const projectLead = vi.fn(async () => initial);
    const projectAgents = vi.fn(async () => team);
    const updateProjectLead = vi.fn(async () => initial);
    const root = document.createElement('div'); document.body.append(root);
    await renderProjectLeadPanel(root, { client: { projectLead, projectAgents, updateProjectLead } as unknown as OrqestriaClient, projectId: 'p1' });
    const add = root.querySelector<HTMLButtonElement>('[data-lead-agent] .skill-add-button')!;
    add.click();
    const search = root.querySelector<HTMLInputElement>('[data-lead-agent] input[type="search"]')!;
    expect(document.activeElement).toBe(search);
    search.value = '  MAYA  '; search.dispatchEvent(new Event('input'));
    const visibleRows = [...root.querySelectorAll<HTMLElement>('.skill-picker-agent')].filter(row => !row.hidden);
    expect(visibleRows).toHaveLength(1);
    expect(visibleRows[0]!.querySelector('.skill-picker-agent__name')?.textContent).toBe('Maya');
    expect(selectedAgent(root)).toBe('a0');
    expect(root.querySelector<HTMLButtonElement>('[data-action="save-lead"]')!.disabled).toBe(true);
    visibleRows[0]!.querySelector<HTMLInputElement>('input')!.click();
    expect(selectedAgent(root)).toBe('a2');
    expect(root.querySelectorAll('input[type="radio"]:checked')).toHaveLength(1);
    expect(root.querySelectorAll('.skill-agent-chip')).toHaveLength(1);
    expect(root.querySelector('.skill-agent-chip__name')?.textContent).toBe('Maya');
    expect(root.querySelector<HTMLElement>('.skill-picker-panel')!.hidden).toBe(true);
    add.click();
    expect(search.value).toBe('');
    expect([...root.querySelectorAll<HTMLElement>('.skill-picker-agent')].filter(row => !row.hidden)).toHaveLength(6);
    root.querySelector<HTMLInputElement>('input[type="radio"][value="a3"]')!.click();
    expect(selectedAgent(root)).toBe('a3');
    expect(root.querySelectorAll('.skill-agent-chip')).toHaveLength(1);
    expect(updateProjectLead).not.toHaveBeenCalled();
    expect(projectLead).toHaveBeenCalledTimes(1);
    expect(projectAgents).toHaveBeenCalledTimes(1);
    root.querySelector<HTMLButtonElement>('[data-action="save-lead"]')!.click(); await tick();
    expect(updateProjectLead).toHaveBeenCalledExactlyOnceWith('p1', expect.objectContaining({ agentId: 'a3', expectedRevision: 4 }));
  });

  it('isolates picker controls and radio groups when two project forms are mounted', () => {
    const first = createProjectLeadSelector({ agents, initial: initial.policy });
    const second = createProjectLeadSelector({ agents, initial: initial.policy });
    document.body.append(first.element, second.element);
    const firstButton = first.element.querySelector<HTMLButtonElement>('.skill-add-button')!;
    const secondButton = second.element.querySelector<HTMLButtonElement>('.skill-add-button')!;
    const firstPanelId = firstButton.getAttribute('aria-controls');
    const secondPanelId = secondButton.getAttribute('aria-controls');
    expect(firstPanelId).toBeTruthy();
    expect(secondPanelId).toBeTruthy();
    expect(firstPanelId).not.toBe(secondPanelId);
    expect(document.getElementById(firstPanelId!)).toBe(first.element.querySelector('.skill-picker-panel'));
    expect(document.getElementById(secondPanelId!)).toBe(second.element.querySelector('.skill-picker-panel'));
    const firstRadio = first.element.querySelector<HTMLInputElement>('input[type="radio"]')!;
    const secondRadio = second.element.querySelector<HTMLInputElement>('input[type="radio"]')!;
    expect(firstRadio.name).not.toBe(secondRadio.name);
    chooseAgent(second.element, 'a1');
    expect(first.value()?.agentId).toBe('a0');
    expect(selectedAgent(first.element)).toBe('a0');
    expect(second.value()?.agentId).toBe('a1');
    removeAgent(second.element);
    expect(second.value()?.agentId).toBeNull();
    expect(selectedAgent(first.element)).toBe('a0');
  });

  it('closes an open picker on Escape and returns focus without swallowing Escape when closed', () => {
    const onChange = vi.fn();
    const selector = createProjectLeadSelector({ agents, initial: initial.policy, onChange });
    const outer = document.createElement('div'); outer.append(selector.element); document.body.append(outer);
    const escaped = vi.fn(); outer.addEventListener('keydown', escaped);
    const button = selector.element.querySelector<HTMLButtonElement>('.skill-add-button')!;
    button.click();
    const panel = selector.element.querySelector<HTMLElement>('.skill-picker-panel')!;
    expect(panel.hidden).toBe(false);
    const radio = selector.element.querySelector<HTMLInputElement>('input[type="radio"]')!;
    radio.focus();
    const openEscape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    radio.dispatchEvent(openEscape);
    expect(openEscape.defaultPrevented).toBe(true);
    expect(panel.hidden).toBe(true);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(button);
    expect(escaped).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    const closedEscape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    button.dispatchEvent(closedEscape);
    expect(closedEscape.defaultPrevented).toBe(false);
    expect(escaped).toHaveBeenCalledOnce();
    expect(selector.value()?.agentId).toBe('a0');
  });
});

it('accepts a grounded coaching suggestion but preserves a manual leader choice', async () => {
  const selector = createProjectLeadSelector({ agents });
  document.body.append(selector.element);
  await selector.suggest({ agentId: 'a1', instructions: 'Verify the first milestone' });
  expect(selector.value()?.agentId).toBe('a1');
  chooseAgent(selector.element, 'a0');
  await selector.suggest({ agentId: 'a1', instructions: 'Later suggestion' });
  expect(selector.value()?.agentId).toBe('a0');
});


it('shows each task allowance separately, unknown usage and stale advisory quota honestly', async () => {
  const root = document.createElement('div'); document.body.append(root);
  const resources = { observedAt: '2026-11-03T05:00:00Z', executionAllowance: { original: 12, granted: 2, spent: 3, remaining: 11, completionReserved: 4 },
    observedUsage: { source: 'local_dispatches', sampleCount: 3, reported: 0, inputTokens: null, outputTokens: null, reportedCostUsd: null, billedCostUsd: null }, activeReservations: ['pending'],
    advisoryQuota: [{ provider: 'codex', advisoryQuota: { freshness: 'stale', observedAt: '2026-11-03T04:00:00Z', source: 'cli', effectiveConcurrency: 1 } }],
    estimate: { minimumSamples: 5, remainingWorkCount: null, groups: [] } };
  const state = { ...initial, operating: { total: 2, tasks: [{ id: 't1', title: 'Save profile', blocker: 'Approve catalog trust', resources }, { id: 't2', title: 'Other task', blocker: null, resources: { ...resources, executionAllowance: { ...resources.executionAllowance, original: 6, remaining: 5 } } }] } };
  await renderProjectLeadPanel(root, { client: { projectLead: async () => state, projectAgents: async () => agents, updateProjectLead: async () => initial } as unknown as OrqestriaClient, projectId: 'p1' });
  const tasks = root.querySelectorAll('[data-lead-task]');
  expect(tasks).toHaveLength(2);
  expect(tasks[0]?.textContent).toContain('Original 12 · Added 2 · Used 3 · Remaining 11 · Reserved for completion 4');
  expect(tasks[1]?.textContent).toContain('Original 6');
  expect(tasks[0]?.textContent).toContain('Input tokens: Unknown');
  expect(tasks[0]?.textContent).toContain('CLI cost estimate: Unknown');
  expect(tasks[0]?.textContent).toContain('Billed cost: Unknown');
  expect(tasks[0]?.textContent).toContain('Stale advisory quota');
  expect(tasks[0]?.textContent).toContain('At least 5 comparable samples');
  expect(tasks[0]?.textContent).toContain('Approve catalog trust');
  chooseAgent(root, 'a1'); root.querySelector<HTMLButtonElement>('[data-action="save-lead"]')!.click(); await tick();
  expect(root.querySelectorAll('[data-lead-task]')).toHaveLength(2);
});

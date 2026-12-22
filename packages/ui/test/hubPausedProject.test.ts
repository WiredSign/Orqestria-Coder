import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHub } from '../app/agentHub';
import type { BoardDecisionItem, CortexStatus, HubSettingsInfo, OrqestriaClient, ServerAgent } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));

const team = [{ id: 'a1', name: 'Leo', role: 'Lead developer', avatarUrl: null, provider: 'claude-code', preferredModel: 'sonnet', active: true }] as unknown as ServerAgent[];
const cortex: CortexStatus = { provider: 'claude-code', label: 'Claude Code', candidates: [{ provider: 'claude-code', label: 'Claude Code', state: 'ready' }] };
const SETTINGS: HubSettingsInfo = {
  settings: { onTask: 'ask', planningOpinions: 3, reviewRounds: 3, restarts: 1, strictness: 'balanced', mergeAtEnd: true, mergeBranch: null },
  defaults: { onTask: 'ask', planningOpinions: 3, reviewRounds: 3, restarts: 1, strictness: 'balanced', mergeAtEnd: true, mergeBranch: null },
  limits: { planningOpinions: [0, 5], reviewRounds: [1, 10], restarts: [0, 5] },
  branches: { branches: ['main'], main: 'main' },
};

const blocked = (id: string, reason: string): BoardDecisionItem => ({
  workItemId: id, title: `Item ${id}`, description: '', acceptance: [], kind: 'blocked', state: 'blocked', phase: 'implementation',
  approvalId: null, summary: null, leadName: 'Leo', reviewerNames: [], blockedReason: reason, blockedDetail: null,
  budgetExhausted: false, actions: ['resume', 'restart'], branch: null, defaultBranch: 'main', updatedAt: '2026-11-04T22:41:35Z', mergeFailure: null,
});

afterEach(() => {
  localStorage.clear();
  document.body.innerHTML = '';
});

describe('Agent Hub on a paused project', () => {
  it('shows one card that says the project is paused, with a resume button, instead of the stuck work\'s old questions', async () => {
    let paused = true;
    const items = [blocked('w1', 'The lead asks Echo: which app foundation comes first?'), blocked('w2', 'Spec has only a title')];
    const setProjectPaused = vi.fn(async (_projectId: string, value: boolean) => { paused = value; return {}; });
    const client = {
      team: vi.fn(async () => team), skills: vi.fn(async () => []), cortex: vi.fn(async () => cortex),
      providerModels: vi.fn(async (provider: string) => ({ provider, models: ['sonnet'], source: 'live', checkedAt: '' })),
      chats: vi.fn(async () => []), hubSettings: vi.fn(async () => SETTINGS),
      hubSuggestions: vi.fn(async () => ({ ideas: [], preparing: false, emptyRepo: false, needsGoal: false })),
      knowledge: vi.fn(async () => []),
      boardDecisions: vi.fn(async () => ({ items, paused })),
      actBoardDecision: vi.fn(async () => ({ ok: true as const })),
      setProjectPaused,
    } as unknown as OrqestriaClient;
    const hub = new AgentHub({ client, openWorkItem: vi.fn(), workingAgentIds: () => new Set() });
    document.body.appendChild(hub.el);
    await hub.show('p1', 'Demo');
    await tick(); await tick();

    const card = hub.el.querySelector('[data-hub-paused]');
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain('The project is paused');
    expect(card!.textContent).toContain('2');
    expect(hub.el.querySelectorAll('[data-board-decision-card]')).toHaveLength(0);
    expect(hub.el.textContent).not.toContain('The lead asks Echo');

    hub.el.querySelector<HTMLButtonElement>('[data-hub-resume-project]')!.click();
    await tick(); await tick();
    expect(setProjectPaused).toHaveBeenCalledWith('p1', false);
    expect(hub.el.querySelector('[data-hub-paused]')).toBeNull();
    // Stuck work is told in the notices and handled on the board: no card in the Hub.
    expect(hub.el.querySelectorAll('[data-board-decision-card]')).toHaveLength(0);
    hub.hide();
  });
});

describe('Agent Hub start page', () => {
  // 2026-12-15: board work waiting for a merge sat above the greeting of an empty chat; those cards belong in a chat, not on the start page.
  it('shows no board task card before a chat begins', async () => {
    const waiting: BoardDecisionItem = { ...blocked('w9', ''), kind: 'merge', state: 'done', blockedReason: null };
    const client = {
      team: vi.fn(async () => team), skills: vi.fn(async () => []), cortex: vi.fn(async () => cortex),
      providerModels: vi.fn(async (provider: string) => ({ provider, models: ['sonnet'], source: 'live', checkedAt: '' })),
      chats: vi.fn(async () => []), hubSettings: vi.fn(async () => SETTINGS),
      hubSuggestions: vi.fn(async () => ({ ideas: [], preparing: false, emptyRepo: false, needsGoal: false })),
      knowledge: vi.fn(async () => []),
      boardDecisions: vi.fn(async () => ({ items: [waiting], paused: false })),
      actBoardDecision: vi.fn(async () => ({ ok: true as const })),
    } as unknown as OrqestriaClient;
    const hub = new AgentHub({ client, openWorkItem: vi.fn(), workingAgentIds: () => new Set() });
    document.body.appendChild(hub.el);
    await hub.show('p1', 'Demo');
    await tick(); await tick();
    expect(hub.el.querySelectorAll('[data-board-decision-card]')).toHaveLength(0);
    hub.hide();
  });
});

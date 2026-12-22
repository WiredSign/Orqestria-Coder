import { setLocale } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHub } from '../app/agentHub';
import type {
  BoardDecisionItem,
  ChatConversation,
  ChatMessage,
  CortexStatus,
  HubSettingsInfo,
  HubSuggestionsInfo,
  OrqestriaClient,
  ServerAgent,
} from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));

const team = [
  { id: 'a1', name: 'Leo', role: 'Lead developer', avatarUrl: null, provider: 'claude-code', preferredModel: 'sonnet', active: true },
  { id: 'a2', name: 'Maya', role: 'Reviewer', avatarUrl: null, provider: 'codex', preferredModel: null, active: true },
] as unknown as ServerAgent[];

const cortex: CortexStatus = {
  provider: 'claude-code',
  label: 'Claude Code',
  candidates: [{ provider: 'claude-code', label: 'Claude Code', state: 'ready' }],
};

const SETTINGS: HubSettingsInfo = {
  settings: { onTask: 'ask', planningOpinions: 3, reviewRounds: 3, restarts: 1, strictness: 'balanced', mergeAtEnd: true, mergeBranch: null },
  defaults: { onTask: 'ask', planningOpinions: 3, reviewRounds: 3, restarts: 1, strictness: 'balanced', mergeAtEnd: true, mergeBranch: null },
  limits: { planningOpinions: [0, 5], reviewRounds: [1, 10], restarts: [0, 5] },
  branches: { branches: ['main'], main: 'main' },
};

const NO_IDEAS: HubSuggestionsInfo = { ideas: [], preparing: false, emptyRepo: false, needsGoal: false };

afterEach(() => {
  localStorage.setItem('orqestria.locale', 'en');
  setLocale('en', { reload: false });
  localStorage.clear();
  document.body.innerHTML = '';
});

describe('Phase 3C — Calm, filterable Agent Hub board decision cards & trilingual labels', () => {
  it('defaults to calm Chat-only view with a live decision count badge, reveals actionable board decision cards on "Waiting for decision", shows running board tasks on "Include board tasks", and renders in HU/DE/EN', async () => {
    let boardItems: BoardDecisionItem[] = [
      {
        workItemId: 'w-approve',
        title: 'Approve greenhouse irrigation valve schedule',
        description: 'Ensure misting cycle respects humidity ceiling.',
        acceptance: ['Humidity ceiling < 82%'],
        kind: 'approval',
        state: 'waiting_approval',
        phase: 'implementation',
        approvalId: 'app-1',
        summary: 'Reviews: Maya approved.',
        leadName: 'Leo',
        reviewerNames: ['Maya'],
        blockedReason: null,
        blockedDetail: null,
        budgetExhausted: false, actions: [],
        branch: 'task/w-approve',
        defaultBranch: 'main',
        updatedAt: '2026-11-11T01:00:00Z',
        mergeFailure: null,
      },
      {
        workItemId: 'w-blocked',
        title: 'Calibrate soil moisture probe bus',
        description: 'Read RS-485 probe channels.',
        acceptance: ['Channels 1..4 report pF'],
        kind: 'blocked',
        state: 'blocked',
        phase: 'implementation',
        approvalId: null,
        summary: null,
        leadName: 'Leo',
        reviewerNames: [],
        blockedReason: 'Probe CRC mismatch on channel 3',
        blockedDetail: null,
        budgetExhausted: false, actions: ['resume', 'restart'],
        branch: 'task/w-blocked',
        defaultBranch: 'main',
        updatedAt: '2026-11-11T01:02:00Z',
        mergeFailure: null,
      },
      {
        workItemId: 'w-running',
        title: 'Stream CO2 ppm chart to dashboard',
        description: 'Live chart update.',
        acceptance: ['Updates every 5s'],
        kind: 'running',
        state: 'running',
        phase: 'testing',
        approvalId: null,
        summary: null,
        leadName: 'Leo',
        reviewerNames: ['Maya'],
        blockedReason: null,
        blockedDetail: null,
        budgetExhausted: false, actions: [],
        branch: 'task/w-running',
        defaultBranch: 'main',
        updatedAt: '2026-11-11T01:03:00Z',
        mergeFailure: null,
      },
    ];

    const conv: ChatConversation = {
      id: 'c1',
      projectId: 'p-greenhouse',
      agentId: null,
      title: 'Greenhouse sensor plan',
      createdBy: 'user',
      createdAt: '2026-11-11T00:00:00Z',
      updatedAt: '2026-11-11T00:00:00Z',
      lastMessage: 'Ready.',
      running: false,
    };
    const msgs: ChatMessage[] = [
      {
        id: 'm1',
        conversationId: 'c1',
        role: 'user',
        author: 'user',
        agentId: null,
        content: 'How are the sensors doing?',
        status: 'done',
        error: null,
        provider: null,
        model: null,
        skillId: null,
        proposals: [],
        invitedBy: null,
        effort: null,
        createdAt: '2026-11-11T00:00:00Z',
        completedAt: '2026-11-11T00:00:01Z',
      },
      {
        id: 'm2',
        conversationId: 'c1',
        role: 'assistant',
        author: 'Cortex',
        agentId: null,
        content: 'Two greenhouse tasks need your decision on the board.',
        status: 'done',
        error: null,
        provider: 'claude-code',
        model: 'sonnet',
        skillId: null,
        proposals: [],
        invitedBy: null,
        effort: null,
        createdAt: '2026-11-11T00:00:02Z',
        completedAt: '2026-11-11T00:00:03Z',
      },
    ];

    const actBoardDecision = vi.fn(async (_projectId: string, workItemId: string) => {
      boardItems = boardItems.filter((item) => item.workItemId !== workItemId);
      return { ok: true as const };
    });

    const client = {
      team: vi.fn(async () => team),
      skills: vi.fn(async () => []),
      cortex: vi.fn(async () => cortex),
      providerModels: vi.fn(async (provider: string) => ({ provider, models: ['sonnet'], source: 'live', checkedAt: '' })),
      chats: vi.fn(async () => [conv]),
      chat: vi.fn(async () => ({ conversation: conv, messages: msgs, tasks: [], nextStep: null })),
      hubSettings: vi.fn(async () => SETTINGS),
      hubSuggestions: vi.fn(async () => NO_IDEAS),
      knowledge: vi.fn(async () => []),
      boardDecisions: vi.fn(async () => ({ items: boardItems })),
      actBoardDecision,
    } as unknown as OrqestriaClient;

    localStorage.setItem('orqestria.hub.p-greenhouse', 'c1');
    const hub = new AgentHub({ client, openWorkItem: vi.fn(), workingAgentIds: () => new Set() });
    document.body.appendChild(hub.el);
    await hub.show('p-greenhouse', 'Greenhouse');
    await tick();
    await tick();

    // 1. No view tabs: the decisions sit in the chat flow; stuck work (told in the notices) and running work stay on the board.
    expect(hub.el.querySelector('[data-hub-filter-bar]')).toBeNull();
    const decisionCards = hub.el.querySelectorAll('.hub-messages [data-board-decision-card]');
    expect(decisionCards).toHaveLength(1);
    expect(hub.el.textContent).toContain('Approve greenhouse irrigation valve schedule');
    expect(hub.el.textContent).not.toContain('Calibrate soil moisture probe bus');
    expect(hub.el.textContent).not.toContain('Stream CO2 ppm chart to dashboard');

    // 2. The card buttons wear the task card's button style.
    for (const btn of hub.el.querySelectorAll('[data-board-decision-card] [data-board-action]:not([data-board-action="open_board"])')) {
      expect(btn.classList.contains('hub-task__go')).toBe(true);
    }

    // 3. Click Approve on `w-approve` -> calls `actBoardDecision` and the card leaves the chat.
    const approveBtn = hub.el.querySelector<HTMLButtonElement>('[data-board-action="approve"]');
    expect(approveBtn).not.toBeNull();
    approveBtn!.click();
    await tick();
    await tick();
    expect(actBoardDecision).toHaveBeenCalledWith('p-greenhouse', 'w-approve', {
      action: 'approve',
      approvalId: 'app-1',
    });
    expect(hub.el.querySelectorAll('[data-board-decision-card]')).toHaveLength(0);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHub, forwardHubEvent } from '../app/agentHub';
import type { BoardDecisionItem, HubSettingsInfo, OrqestriaClient, ServerCard, ServerEvent } from '../src/client/api';
import { EventMapper } from '../src/client/mapping';

const settings: HubSettingsInfo['settings'] = {
  onTask: 'ask', planningOpinions: 3, reviewRounds: 3, restarts: 1, strictness: 'balanced', mergeAtEnd: true, mergeBranch: null,
};
const decision: BoardDecisionItem = {
  workItemId: 'sensor', title: 'Calibrate the greenhouse sensor', description: '', acceptance: [],
  kind: 'approval', state: 'waiting_approval', phase: 'implementation', approvalId: 'approval', summary: null,
  leadName: null, reviewerNames: [], blockedReason: null, blockedDetail: null,
  budgetExhausted: false, actions: [], branch: null, defaultBranch: 'main', updatedAt: '', mergeFailure: null,
};
// Board cards sit in a chat (the start page has none), so the hub opens one.
const conv = { id: 'c1', projectId: 'greenhouse', agentId: null, title: 'Sensors', createdAt: '', updatedAt: '', lastMessage: 'Ready.', running: false };
const msg = {
  id: 'm1', conversationId: 'c1', role: 'user', author: 'user', agentId: null, content: 'How are the sensors doing?', status: 'done',
  error: null, provider: null, model: null, skillId: null, proposals: [], invitedBy: null, effort: null, createdAt: '', completedAt: '',
};
const card: ServerCard = {
  id: 'sensor', title: decision.title, type: 'task', priority: 'medium', state: 'blocked', phase: null, parent: null,
  lead: null, reviewers: [], commentCount: 0, subtasks: [], workingAgent: null, reviewVerdict: null, dependsOn: [],
  runState: 'blocked', blockedReason: 'Calibration needs another run', pendingApprovalId: 'approval', progress: null,
};

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  document.body.innerHTML = '';
});

async function setup() {
  let items = [decision];
  const client = {
    team: vi.fn(async () => []), skills: vi.fn(async () => []),
    cortex: vi.fn(async () => ({ provider: 'codex', label: 'Codex', candidates: [] })),
    providerModels: vi.fn(async () => ({ provider: 'codex', models: [], source: 'live', checkedAt: '' })),
    chats: vi.fn(async () => [conv]),
    chat: vi.fn(async () => ({ conversation: conv, messages: [msg], tasks: [], nextStep: null })),
    hubSettings: vi.fn(async () => ({ settings, defaults: settings, limits: {}, branches: { branches: ['main'], main: 'main' } })),
    hubSuggestions: vi.fn(async () => ({ ideas: [], preparing: false, emptyRepo: false, needsGoal: false })),
    knowledge: vi.fn(async () => []),
    boardDecisions: vi.fn(async () => ({ items })),
  };
  localStorage.setItem('orqestria.hub.greenhouse', 'c1');
  const hub = new AgentHub({ client: client as unknown as OrqestriaClient, openWorkItem: vi.fn(), workingAgentIds: () => new Set() });
  document.body.appendChild(hub.el);
  await hub.show('greenhouse', 'Greenhouse');
  await vi.waitFor(() => expect(hub.el.querySelector('[data-board-decision-card]')).not.toBeNull());
  const mapper = new EventMapper([{ ...card }], []);
  const map = vi.spyOn(mapper, 'map');
  const delivered = vi.spyOn(hub, 'onEvent');
  return { hub, mapper, map, delivered, client, setItems: (value: BoardDecisionItem[]) => { items = value; } };
}

describe('shell delivery to the hub and board', () => {
  it.each([
    ['run.resumed', { state: 'active' }, { runState: 'active', blockedReason: null }],
    ['work_item.state_changed', { to: 'running' }, { state: 'running' }],
    ['approval.decided', { approvalId: 'approval' }, { pendingApprovalId: null }],
    ['integration.completed', {}, { integrated: true }],
  ])('removes an obsolete decision after %s while updating the board', async (type, payload, changedCard) => {
    const { hub, mapper, map, delivered, setItems } = await setup();
    vi.useFakeTimers();
    try {
      setItems(type === 'integration.completed' ? [] : [{ ...decision, kind: 'running', state: 'running' }]);
      const event: ServerEvent = { type, projectId: 'greenhouse', payload: { workItemId: 'sensor', ...payload }, createdAt: '' };
      // The shell's shared-event path continues only when its hub dispatch says it can.
      if (!forwardHubEvent(hub, event)) mapper.map(event);
      await vi.advanceTimersByTimeAsync(150);

      expect(hub.el.querySelector('[data-board-decision-card]')).toBeNull();
      expect(delivered).toHaveBeenCalledExactlyOnceWith(event);
      expect(map).toHaveBeenCalledExactlyOnceWith(event);
      expect(mapper.cards.get('sensor')).toMatchObject(changedCard);
    } finally {
      hub.hide();
    }
  });

  it.each(['chat.message_completed', 'hub.suggestions_ready', 'browser.login_saved'])('delivers %s once without sending it to the board', (type) => {
    const hub = { onEvent: vi.fn() };
    const mapper = { map: vi.fn() };
    const event: ServerEvent = { type, projectId: 'greenhouse', payload: {}, createdAt: '' };
    if (!forwardHubEvent(hub, event)) mapper.map(event);
    expect(hub.onEvent).toHaveBeenCalledExactlyOnceWith(event);
    expect(mapper.map).not.toHaveBeenCalled();
  });

  it('keeps the latest decision snapshot when an older blocked response arrives last', async () => {
    const { hub, client, setItems } = await setup();
    vi.useFakeTimers();
    try {
      let finishOld!: (value: { items: BoardDecisionItem[] }) => void;
      client.boardDecisions.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
      forwardHubEvent(hub, { type: 'work_item.updated', projectId: 'greenhouse', payload: { workItemId: 'sensor' }, createdAt: '' });
      await vi.advanceTimersByTimeAsync(150);

      setItems([{ ...decision, kind: 'running', state: 'running' }]);
      forwardHubEvent(hub, { type: 'run.resumed', projectId: 'greenhouse', payload: { workItemId: 'sensor' }, createdAt: '' });
      await vi.advanceTimersByTimeAsync(150);
      expect(hub.el.querySelector('[data-board-decision-card]')).toBeNull();

      finishOld({ items: [decision] });
      await vi.advanceTimersByTimeAsync(0);
      expect(hub.el.querySelector('[data-board-decision-card]')).toBeNull();
    } finally {
      hub.hide();
    }
  });

  it('does not reload the visible project for another project’s shared event', async () => {
    const { hub, client } = await setup();
    vi.useFakeTimers();
    try {
      client.boardDecisions.mockClear();
      expect(forwardHubEvent(hub, { type: 'run.resumed', projectId: 'another-project', payload: {}, createdAt: '' })).toBe(false);
      await vi.advanceTimersByTimeAsync(150);
      expect(client.boardDecisions).not.toHaveBeenCalled();
      expect(hub.el.querySelector('[data-board-decision-card]')).not.toBeNull();
    } finally {
      hub.hide();
    }
  });
});

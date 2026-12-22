import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getLocale, m, setLocale } from '@orqestria/i18n';
import { SPECIALIST_SEED_CATALOG } from '../src/specialistLabels';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHub, extractOptions, isHubEvent, noteText, questionText, renderChatMarkdown } from '../app/agentHub';
import { findMentions, mentionQuery } from '../app/hub/mentions';
import { unblockReasonText } from '../app/hubTaskText';
import { ReplyTyping } from '../app/replyTyping';
import type { TaskMachineReason, UnblockQuestion } from '../src/client/api';
import { ApiError, RUNTIME_UNREACHABLE, type Attachment, type ChatConversation, type ChatMessage, type ChatTask, type OrqestriaClient, type CortexStatus, type HubIdea, type HubSettingsInfo, type HubSuggestionsInfo, type ServerAgent, type TaskHandoff } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));
const team = [
  { id: 'a1', name: 'Leo', role: 'Lead developer', avatarUrl: null, provider: 'claude-code', preferredModel: 'sonnet', active: true },
  { id: 'a2', name: 'Maya', role: 'Code reviewer', avatarUrl: null, provider: 'codex', preferredModel: null, active: true },
  { id: 'a3', name: 'Old', role: 'Retired', avatarUrl: null, provider: 'codex', preferredModel: null, active: false },
] as unknown as ServerAgent[];
const cortex: CortexStatus = {
  provider: 'claude-code',
  label: 'Claude Code',
  candidates: [
    { provider: 'claude-code', label: 'Claude Code', state: 'ready' },
    { provider: 'codex', label: 'Codex CLI', state: 'ready' },
    { provider: 'antigravity', label: 'Antigravity', state: 'logged_out' },
  ],
};
const MODELS: Record<string, string[]> = { 'claude-code': ['haiku', 'sonnet', 'opus'], codex: ['gpt-6-sol'], antigravity: ['gemini-4-argon-high'] };

function conversation(over: Partial<ChatConversation> = {}): ChatConversation {
  return { id: 'c1', projectId: 'p1', agentId: null, title: 'What is broken?', createdBy: 'user', createdAt: '2026-10-17T00:00:00Z', updatedAt: '2026-10-17T00:00:00Z', lastMessage: '', running: false, ...over };
}
function message(over: Partial<ChatMessage>): ChatMessage {
  return { id: 'm1', conversationId: 'c1', role: 'user', author: 'user', agentId: null, content: '', status: 'done', error: null, provider: null, model: null, skillId: null, proposals: [], invitedBy: null, effort: null, createdAt: '2026-10-17T00:00:00Z', completedAt: null, ...over };
}

function task(over: Partial<ChatTask> = {}): ChatTask {
  return {
    id: 't1', conversationId: 'c1', speakerAgentId: null, originMessageId: 'r1', title: 'Add a health endpoint', summary: 'GET /health returns 200', consult: ['Maya'],
    path: null, autonomy: 'auto', status: 'choosing', spec: null, workItemIds: [], question: null, error: null, dismissed: false,
    settings: { onTask: 'ask', planningOpinions: 3, reviewRounds: 3, restarts: 1, strictness: 'balanced', mergeAtEnd: true, mergeBranch: null },
    createdAt: '2026-10-18T00:00:00Z', updatedAt: '2026-10-18T00:00:00Z', ...over,
  };
}
const SETTINGS: HubSettingsInfo = {
  settings: { onTask: 'ask', planningOpinions: 3, reviewRounds: 3, restarts: 1, strictness: 'balanced', mergeAtEnd: true, mergeBranch: null },
  defaults: { onTask: 'ask', planningOpinions: 3, reviewRounds: 3, restarts: 1, strictness: 'balanced', mergeAtEnd: true, mergeBranch: null },
  limits: { planningOpinions: [0, 5], reviewRounds: [1, 10], restarts: [0, 5] },
  branches: { branches: ['main', 'develop'], main: 'main' },
};

const IDEAS: HubIdea[] = [
  { id: 'i1', kind: 'extends_feature', feature: 'Sign-in', icon: 'bx-bug', title: 'Fix the flaky login test', why: 'It failed twice this week and blocks the release.', prompt: 'Find out why the login test is flaky and fix it.' },
  { id: 'i2', kind: 'new_feature', feature: null, icon: 'bx-book-open', title: 'Write the setup guide', why: 'A new teammate cannot start the app from the README.', prompt: 'Write a setup guide that gets a new teammate to a running app.' },
  { id: 'i3', kind: 'new_feature', feature: null, icon: 'bx-shield-quarter', title: 'Check the upload limits', why: 'Large files are accepted without a size check.', prompt: 'Review the upload route and add a size limit.' },
  { id: 'i4', kind: 'new_feature', feature: null, icon: 'bx-git-merge', title: 'Split the big route file', why: 'It has grown past what one person can review.', prompt: 'Propose how to split the route file into modules.' },
];
const NO_IDEAS: HubSuggestionsInfo = { ideas: [], preparing: false, emptyRepo: false, needsGoal: false };
const READY: HubSuggestionsInfo = { ...NO_IDEAS, ideas: IDEAS };
const RESERVE: HubIdea[] = IDEAS.map((idea, i) => ({ ...idea, id: `reserve-${i}`, title: `${idea.title} next step` }));
const ideasReady = (agentIds: string[], projectId = 'p1') => ({ projectId, type: 'hub.suggestions_ready', payload: { locale: 'en', agentIds }, createdAt: '' });

function setup(options: { conversations?: ChatConversation[]; messages?: ChatMessage[]; tasks?: ChatTask[]; nextStep?: { kind: 'plan'; messageId: string } | null; ideas?: HubSuggestionsInfo; openLaunchModal?: () => void } = {}) {
  let stored = options.messages ?? [];
  let storedTasks = options.tasks ?? [];
  let nextStep = options.nextStep ?? null;
  let ideasInfo = options.ideas ?? NO_IDEAS;
  let goalsDocs: Array<{ id: string; canonicalKey: string; humanProtected: boolean }> = [{ id: 'goals1', canonicalKey: 'project:goals', humanProtected: false }];
  const client = {
    team: vi.fn(async () => team),
    skills: vi.fn(async () => [{ id: 's1', name: 'Release notes', description: 'Keep a Changelog', usable: true }, { id: 's2', name: 'Pasted', description: '', usable: false }]),
    cortex: vi.fn(async () => cortex),
    providerModels: vi.fn(async (provider: string) => ({ provider, models: MODELS[provider] ?? [], source: 'live', checkedAt: '' })),
    chats: vi.fn(async () => options.conversations ?? []),
    chat: vi.fn(async () => ({ conversation: conversation(), messages: stored, tasks: storedTasks, nextStep })),
    planChatNextStep: vi.fn(async (messageId: string) => {
      storedTasks = [task({ originMessageId: messageId, status: 'specifying', autonomy: 'approval' })];
      nextStep = null;
      return storedTasks[0]!;
    }),
    chooseTask: vi.fn(async (_id: string, autonomy: ChatTask['autonomy']) => { storedTasks = storedTasks.map((t) => ({ ...t, autonomy, status: 'consulting' as const })); return storedTasks[0]!; }),
    unblockTask: vi.fn(async () => { storedTasks = storedTasks.map((t) => ({ ...t, status: 'running' as const, question: null })); return storedTasks[0]!; }),
    answerTask: vi.fn(async () => { storedTasks = storedTasks.map((t) => ({ ...t, status: 'running' as const, question: null })); return storedTasks[0]!; }),
    dismissTask: vi.fn(async () => storedTasks[0]!),
    cancelTask: vi.fn(async () => { storedTasks = storedTasks.map((t) => ({ ...t, status: 'cancelled' as const, question: null })); return storedTasks[0]!; }),
    undoRecoveryStep: vi.fn(async () => storedTasks[0]!),
    hubSettings: vi.fn(async () => SETTINGS),
    updateHubSettings: vi.fn(async (_p: string, patch: Record<string, unknown>) => ({ ...SETTINGS.settings, ...patch })),
    hubSuggestions: vi.fn(async (_projectId: string, _agentId: string) => ideasInfo),
    useHubSuggestion: vi.fn(async () => ({ used: true })),
    refreshHubSuggestions: vi.fn(async () => ({ ok: true as const })),
    knowledge: vi.fn(async () => goalsDocs),
    document: vi.fn(async (id: string) => ({ document: goalsDocs.find((d) => d.id === id), revisions: [{ id: 'v1', version: 1, content: '## Goals\n\n- Clients find their papers in one place', contentHash: 'h', provenance: {}, createdAt: '' }], proposals: [] })),
    setProtection: vi.fn(async (id: string, humanProtected: boolean) => { goalsDocs = goalsDocs.map((d) => d.id === id ? { ...d, humanProtected } : d); return goalsDocs[0]; }),
    sendChat: vi.fn(async (_projectId: string, input: { message: string; agentId?: string | null }) => {
      const sent = [
        message({ id: 'u1', content: input.message }),
        message({ id: 'r1', role: 'assistant', author: input.agentId ? 'Leo' : 'Cortex', agentId: input.agentId ?? null, status: 'running', provider: 'claude-code' }),
      ];
      stored = sent;
      return { conversation: conversation({ title: input.message, running: true }), messages: sent };
    }),
    stopChat: vi.fn(async () => message({ id: 'r1', status: 'cancelled' })),
    pushChat: vi.fn(async (id: string) => message({ id, role: 'assistant', status: 'running', queued: false })),
    reorderChatQueue: vi.fn(async () => ({})),
    attachmentUrl: vi.fn(async (id: string) => `blob:${id}`),
    deleteChat: vi.fn(async () => ({ deleted: 'c1' })),
    createChatProposal: vi.fn(async () => ({
      message: message({ id: 'r1', role: 'assistant', content: 'Do it.', proposals: [{ title: 'Fix login', type: 'bug', priority: 'high', description: '', acceptance: [], workItemId: 'w9' }] }),
      workItem: { id: 'w9', title: 'Fix login' },
    })),
  };
  const opened: string[] = [];
  const openedAgents: string[] = [];
  const hub = new AgentHub({ client: client as unknown as OrqestriaClient, openWorkItem: (id) => opened.push(id), openAgent: (id) => openedAgents.push(id), openLaunchModal: options.openLaunchModal, workingAgentIds: () => new Set(['a2']) });
  document.body.appendChild(hub.el);
  const setStored = (next: ChatMessage[]) => {
    stored = next;
  };
  const setIdeas = (next: HubSuggestionsInfo) => {
    ideasInfo = next;
  };
  return { hub, client, opened, openedAgents, setStored, setIdeas };
}

const menuItem = (root: ParentNode, name: string) => [...root.querySelectorAll('.hub-menu__item')].find((b) => b.querySelector('.hub-menu__name')?.textContent === name) as HTMLButtonElement;
const button = (root: ParentNode, text: string) => [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text || b.querySelector('.hub-task__go-label')?.textContent?.trim() === text) as HTMLButtonElement;

afterEach(() => {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  document.body.replaceChildren();
  localStorage.clear();
});

describe('Agent Hub (ContentTrail Ügynökközpont)', () => {
  it('retains unsent text across a new renderer and isolates project drafts', async () => {
    const first = setup();
    await first.hub.show('p1', 'Warehouse');
    const input = first.hub.el.querySelector<HTMLTextAreaElement>('textarea')!;
    input.value = 'Synthetic shipment draft';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    first.hub.hide();
    first.hub.el.remove();
    const second = setup();
    await second.hub.show('p1', 'Warehouse');
    const restored = second.hub.el.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(restored.value).toBe('Synthetic shipment draft');
    expect(second.client.sendChat).not.toHaveBeenCalled();
    await second.hub.show('p2', 'Design');
    expect(restored.value).toBe('');
    second.hub.draft('Independent design draft');
    await second.hub.show('p1', 'Warehouse');
    expect(restored.value).toBe('Synthetic shipment draft');
    await second.hub.show('p2', 'Design');
    expect(restored.value).toBe('Independent design draft');
  });

  it('retains a failed send but does not restore successfully sent text after restart', async () => {
    const first = setup();
    await first.hub.show('p1', 'Demo');
    first.hub.draft('Keep until the server accepts');
    first.client.sendChat.mockRejectedValueOnce(new Error('offline'));
    const input = first.hub.el.querySelector<HTMLTextAreaElement>('textarea')!;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await tick();
    first.hub.hide();
    first.hub.el.remove();
    const second = setup();
    await second.hub.show('p1', 'Demo');
    const restored = second.hub.el.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(restored.value).toBe('Keep until the server accepts');
    restored.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await tick();
    expect(second.client.sendChat).toHaveBeenCalledTimes(1);
    second.hub.hide();
    second.hub.el.remove();
    const third = setup({ conversations: [conversation()] });
    await third.hub.show('p1', 'Demo');
    expect(third.hub.el.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('');
  });

  it('keeps new typing while a previous draft is being sent', async () => {
    const { hub, client } = setup();
    await hub.show('p1', 'Demo');
    let accept!: (value: Awaited<ReturnType<typeof client.sendChat>>) => void;
    client.sendChat.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
    hub.draft('Submitted first');
    const input = hub.el.querySelector<HTMLTextAreaElement>('textarea')!;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await tick();
    input.value = 'New unsent thought';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    accept({ conversation: conversation(), messages: [message({ content: 'Submitted first' })] });
    await tick();
    expect(input.value).toBe('New unsent thought');
    hub.hide();
    hub.el.remove();
    const reopened = setup({ conversations: [conversation()] });
    await reopened.hub.show('p1', 'Demo');
    expect(reopened.hub.el.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('New unsent thought');
    reopened.hub.freshChat();
    await reopened.hub.show('p1', 'Demo');
    expect(reopened.hub.el.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('');
  });
  it('binds a follow-up to the visible live task, without inferring a target from prose', async () => {
    const { hub, client } = setup({ conversations: [conversation()], tasks: [task({ status: 'running', workItemIds: ['w1'] })], messages: [message({ content: 'Build the shipment labels' })] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    await hub.show('p1', 'Demo');
    const input = hub.el.querySelector<HTMLTextAreaElement>('textarea')!;
    input.value = 'Use synthetic shipment DEMO-42.';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await tick();
    expect(client.sendChat).toHaveBeenCalledWith('p1', expect.objectContaining({ conversationId: 'c1', taskId: 't1', message: 'Use synthetic shipment DEMO-42.' }));
  });

  it('offers a selectable next-step card on reopening an idle discussion and starts its planning', async () => {
    const { hub, client } = setup({ conversations: [conversation()], messages: [message({ id: 'r1', role: 'assistant', content: 'The foundation review is complete.' })], nextStep: { kind: 'plan', messageId: 'r1' } });
    localStorage.setItem('orqestria.hub.conversation.p1', 'c1');
    localStorage.setItem('orqestria.hub.autonomy', 'autonomous');
    await hub.show('p1', 'Demo');
    (hub.el.querySelector('.hub-float__btn:not(.hub-float__btn--new)') as HTMLButtonElement).click();
    (hub.el.querySelector('.hub-history-item') as HTMLElement).click(); await tick();
    const card = hub.el.querySelector('.hub-next-steps');
    expect(card?.textContent ?? '').toContain('Next steps');
    const start = card?.querySelector('button') as HTMLButtonElement;
    expect(start?.disabled).toBe(false);
    start.click(); start.click(); await tick(); await tick();
    expect(client.planChatNextStep).toHaveBeenCalledExactlyOnceWith('r1', 'autonomous');
    expect(hub.el.querySelector('.hub-next-steps')).toBeNull();
    expect(hub.el.querySelector('.hub-task')).not.toBeNull();
    expect(client.sendChat).not.toHaveBeenCalled();
    hub.hide();
  });

  it('renders the minimalist next-step decision box below a closing handoff card with detailed action, consultation and custom input', async () => {
    const handoffMsg = message({
      id: 'h1',
      role: 'assistant',
      kind: 'note',
      taskId: 't-done',
      content: 'Ready: Egységesítsd a közös keretet és a napi munkanézeteket',
      note: {
        kind: 'handoff',
        title: 'Egységesítsd a közös keretet és a napi munkanézeteket',
        summary: 'A közös keret és a napi képernyők elkészültek.',
        end: { state: 'merged', branch: 'main' },
        live: null,
        screens: [],
        steps: [],
        moreSteps: 0,
        tests: [{ result: 'passed', command: 'npm test' }],
        tryout: { state: 'ok', pictures: 5 },
        reviewers: ['Cleo', 'Repro'],
        limits: [],
        workItemId: 'w-done',
        gitItemId: 'w-done',
        commit: '26151f5',
        tokens: 4200,
        people: ['Aria', 'Cleo', 'Repro'],
      },
    });
    const { hub, client } = setup({
      conversations: [conversation()],
      tasks: [task({ id: 't-done', status: 'done', path: 'board', workItemIds: ['w-done'] })],
      messages: [message({ id: 'u1', content: 'Folytassuk.' }), handoffMsg],
      nextStep: { kind: 'plan', messageId: 'h1' },
    });
    localStorage.setItem('orqestria.hub.conversation.p1', 'c1');
    await hub.show('p1', 'Demo');
    (hub.el.querySelector('.hub-float__btn:not(.hub-float__btn--new)') as HTMLButtonElement).click();
    (hub.el.querySelector('.hub-history-item') as HTMLElement).click();
    await tick();

    expect(hub.el.querySelector('.hub-handoff')).not.toBeNull();
    const card = hub.el.querySelector<HTMLElement>('.hub-next-steps.hub-ask')!;
    expect(card).not.toBeNull();
    const primary = card.querySelector<HTMLButtonElement>('.hub-task__go--detailed')!;
    expect(primary).not.toBeNull();
    expect(primary.querySelector('.hub-task__go-label')?.textContent).toBe(m.hub_next_step_plan());
    expect(primary.querySelector('.hub-task__reason')?.textContent).toBe(m.hub_next_step_plan_description());
    expect(card.querySelector('[data-question-consult="chat"]')).not.toBeNull();
    const voiceConsult = card.querySelector<HTMLButtonElement>('[data-question-consult="voice"]')!;
    expect(voiceConsult).not.toBeNull();
    // No CLI that can speak in this setup: the voice consultation is there, off, and says why.
    expect(voiceConsult.disabled).toBe(true);
    expect(voiceConsult.title).toBe(m.live_poc_connect_required());

    const ownInput = card.querySelector<HTMLInputElement>('.hub-task__own-input')!;
    const ownSend = card.querySelector<HTMLButtonElement>('.hub-task__own-send')!;
    expect(ownInput).not.toBeNull();
    expect(ownSend.disabled).toBe(true);
    ownInput.value = 'Most a Tárhely-folyamatot tervezzük meg.';
    ownInput.dispatchEvent(new Event('input'));
    expect(ownSend.disabled).toBe(false);
    card.querySelector<HTMLFormElement>('.hub-task__own')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    expect(client.sendChat).toHaveBeenCalledWith('p1', expect.objectContaining({ message: 'Most a Tárhely-folyamatot tervezzük meg.' }));
    hub.hide();
  });

  it('keeps a failed starter actionable and displays the error instead of claiming a task started', async () => {
    const { hub, client } = setup({ conversations: [conversation()], messages: [message({ id: 'r1', role: 'assistant', content: 'The foundation review is complete.' })], nextStep: { kind: 'plan', messageId: 'r1' } });
    client.planChatNextStep.mockRejectedValue(new ApiError(409, 'conflict', 'The project owner is unavailable.', null));
    await hub.show('p1', 'Demo');
    (hub.el.querySelector('.hub-float__btn:not(.hub-float__btn--new)') as HTMLButtonElement).click();
    (hub.el.querySelector('.hub-history-item') as HTMLElement).click(); await tick();
    const start = hub.el.querySelector('.hub-next-steps button') as HTMLButtonElement;
    expect(start).not.toBeNull();
    start.click(); await tick(); await tick();
    expect(hub.el.querySelector<HTMLButtonElement>('.hub-next-steps button')?.disabled).toBe(false);
    expect(hub.el.textContent).toContain('The project owner is unavailable.');
    expect(hub.el.querySelector('.hub-task')).toBeNull();
    hub.hide();
  });

  it('shows the runtime model, task tier and evidence reason on a reply', async () => {
    const { hub } = setup({ conversations: [conversation()], messages: [message({ role: 'assistant', content: 'Done', model: 'gpt-6-sol', modelSelection: { tier: 'strong', reason: 'verified_failure', source: 'auto', model: 'gpt-6-sol', provider: 'codex', escalated: true } })] });
    await hub.show('p1', 'Demo');
    (hub.el.querySelector('.hub-float__btn:not(.hub-float__btn--new)') as HTMLButtonElement).click();
    (hub.el.querySelector('.hub-history-item') as HTMLElement).click(); await tick();
    expect(hub.el.querySelector('.hub-model-decision')?.textContent).toContain('Deep · gpt-6-sol — Verified failure evidence');
    hub.hide();
  });
  it.each(['failed', 'cancelled'] as const)('offers a retry in the next-step card after a %s reply', async status => {
    const { hub, client } = setup({ conversations: [conversation()], messages: [message({ id: 'u1', content: 'Plan the intake flow.' }), message({ id: 'r1', role: 'assistant', status })] });
    await hub.show('p1', 'Demo');
    (hub.el.querySelector('.hub-float__btn:not(.hub-float__btn--new)') as HTMLButtonElement).click();
    (hub.el.querySelector('.hub-history-item') as HTMLElement).click(); await tick();
    const retry = hub.el.querySelector<HTMLButtonElement>('.hub-next-steps .hub-retry');
    expect(retry).not.toBeNull();
    retry!.click(); await tick();
    expect(client.sendChat).toHaveBeenCalledWith('p1', expect.objectContaining({ message: 'Plan the intake flow.' }));
    hub.hide();
  });
  it('does not show a tools button in the chat composer', async () => {
    const { hub } = setup();
    await hub.show('p1', 'Shop');
    expect(button(hub.el, m.pub_agent_tools_button())).toBeUndefined();
    hub.hide();
  });
  it('uses project responsibility defaults, prepares the lead’s ideas on open, and keeps explicit approval', async () => {
    const { hub, client } = setup();
    Object.assign(client, { projectLead: async () => ({ policy: { agentId: 'a2', autonomy: 'autonomous', instructions: 'Finish the goal', revision: 1 }, configured: true, available: true, defaultAgentId: 'a2', defaultInstructions: 'Finish the goal' }) });
    await hub.show('p1', 'Project');
    expect(hub.el.querySelector('.hub-toolbar')?.textContent ?? hub.el.textContent).toContain('Autonomous');
    // Opening the hub on the lead may start its fill, as picking any other agent does.
    expect(client.hubSuggestions).toHaveBeenCalledWith('p1', 'a2');
    expect(client.hubSuggestions).not.toHaveBeenCalledWith('p1', 'a2', { fill: false });
    const input = hub.el.querySelector<HTMLTextAreaElement>('textarea')!;
    input.value = 'Continue'; input.dispatchEvent(new Event('input'));
    hub.el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true })); await tick();
    expect(client.sendChat).toHaveBeenCalledWith('p1', expect.objectContaining({ agentId: 'a2', autonomy: 'autonomous' }));
    hub.hide();
    localStorage.setItem('orqestria.hub.autonomy.p1', 'approval');
    await hub.show('p1', 'Project');
    expect(hub.el.textContent).toContain('Approval');
    hub.hide();
  });

  it('puts a draft in the composer for the person to send', async () => {
    const { hub, client } = setup();
    await hub.show('p1', 'Demo');
    await tick();
    hub.draft("Here's what this project is about:\n\nA web shop.\n\nPropose a first plan.");
    const input = hub.el.querySelector<HTMLTextAreaElement>('.hub-input__text')!;
    expect(input.value).toBe("Here's what this project is about:\n\nA web shop.\n\nPropose a first plan.");
    expect(document.activeElement).toBe(input);
    expect(client.sendChat).not.toHaveBeenCalled();
  });

  it('greets with Cortex, says which CLI it runs on, and shows the pills and the active team', async () => {
    const { hub } = setup();
    await hub.show('p1', 'Demo');
    await tick();
    expect(hub.el.querySelector('.hub-blob')).not.toBeNull();
    expect(hub.el.querySelector('.hub-copy__title')?.textContent).toBe('Hi, I’m Cortex.');
    expect(hub.el.querySelector('.hub-copy__runtime')?.textContent).toBe('Runs on Claude Code');
    expect([...hub.el.querySelectorAll('.hub-pill')].map((p) => p.textContent)).toContain('Understand this project');
    expect([...hub.el.querySelectorAll('.hub-head__name')].map((n) => n.textContent)).toEqual(['Leo', 'Maya', 'New agent']);
    // Maya is working on a task now.
    expect(hub.el.querySelectorAll('.hub-head__ekg')).toHaveLength(1);
  });

  it('uses all four game specialists\' chosen portraits on the Hub through the project-agent API', async () => {
    const portraits = [
      ['Niko', '/agents/portraits/119.png'],
      ['Riff', '/agents/portraits/117.png'],
      ['Tessa', '/agents/portraits/114-w.png'],
      ['Vega', '/agents/portraits/128-w.png'],
    ] as const;
    const { hub, client } = setup();
    Object.assign(client, { projectAgents: vi.fn(async () => portraits.map(([name, avatarUrl]) => ({
      ...team[0]!, id: name, name, avatarUrl, activeInProject: true,
    }))) });
    await hub.show('p1', 'Demo');
    await tick();
    for (const [name, avatarUrl] of portraits) {
      const head = [...hub.el.querySelectorAll('.hub-head')].find((el) => el.querySelector('.hub-head__name')?.textContent === name);
      expect(head?.querySelector('img')?.getAttribute('src')).toBe(avatarUrl);
      expect(head?.querySelector('.hub-head__img')?.textContent).toBe('');
    }
    expect(client.team).not.toHaveBeenCalled();
    expect(client.sendChat).not.toHaveBeenCalled();
    expect(client.hubSuggestions).not.toHaveBeenCalled();
  });

  it.each(['hu', 'de'] as const)('uses the localized specialist role in the Hub header in %s', async (locale) => {
    localStorage.setItem('orqestria.locale', locale);
    const { hub, client } = setup();
    const iris = SPECIALIST_SEED_CATALOG.find((agent) => agent.name === 'Iris')!;
    client.team.mockResolvedValue([iris]);
    try {
      await hub.show('p1', 'Demo');
      await tick();
      (hub.el.querySelector('.hub-head') as HTMLButtonElement).click();
      expect(hub.el.querySelector('.hub-copy__subtitle')?.textContent).toContain(m.specialists_crm_iris_role());
      expect(hub.el.querySelector('.hub-copy__subtitle')?.textContent).not.toContain(iris.role);
    } finally {
      hub.hide();
      setLocale('en', { reload: false });
    }
  });

  it('switches to an agent: portrait, role, its CLI and model, loading ideas, and back to Cortex', async () => {
    const { hub } = setup();
    await hub.show('p1', 'Demo');
    await tick();
    (hub.el.querySelector('.hub-head') as HTMLButtonElement).click();
    expect(hub.el.querySelector('.hub-agent-hero')).not.toBeNull();
    expect(hub.el.querySelector('.hub-copy__title')?.textContent).toBe('Hi, I’m Leo.');
    expect(hub.el.querySelector('.hub-copy__subtitle')?.textContent).toBe('Lead developer');
    // A family the agent runs on reads as people pick it, not as its alias.
    expect(hub.el.querySelector('.hub-copy__runtime')?.textContent).toBe('Claude Code · Sonnet (latest)');
    expect(hub.el.querySelectorAll('.hub-action')).toHaveLength(0);
    expect([...hub.el.querySelectorAll('.hub-fan-card')].map((c) => c.getAttribute('aria-label'))).toEqual(['Talk with Maya']);
    (hub.el.querySelector('.hub-agent-hero__reset') as HTMLButtonElement).click();
    expect(hub.el.querySelector('.hub-blob')).not.toBeNull();
  });

  it('sends with the selected agent and skill, shows the reply in progress and lets the person stop it', async () => {
    const { hub, client } = setup();
    await hub.show('p1', 'Demo');
    button(hub.el, 'Cortex').click();
    menuItem(hub.el, 'Leo').click();
    button(hub.el, 'Skill').click();
    expect([...hub.el.querySelectorAll('.hub-menu__name')].map((n) => n.textContent)).toEqual(['No skill (Auto)', 'Release notes']);
    menuItem(hub.el, 'Release notes').click();
    const input = hub.el.querySelector('textarea')!;
    input.value = 'Fix the login';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await tick();
    expect(client.sendChat).toHaveBeenCalledWith('p1', { queue: true, message: 'Fix the login', agentId: 'a1', skillId: 's1', autonomy: 'auto' });
    expect(hub.el.querySelector('.hub-msg--user .hub-bubble')?.textContent).toBe('Fix the login');
    expect(hub.el.querySelector('.hub-typing__text')?.textContent).toBe('Thinking…');
    expect(input.value).toBe('');

    hub.onEvent({ projectId: 'p1', type: 'chat.activity', payload: { conversationId: 'c1', messageId: 'r1', text: 'using Grep' }, createdAt: '' });
    expect(hub.el.querySelector('.hub-typing__text')?.textContent).toBe('using Grep');
    expect(hub.el.querySelector('.hub-send')?.getAttribute('aria-label')).toBe('Stop the reply');
    button(hub.el, 'Stop').click();
    await tick();
    expect(client.stopChat).toHaveBeenCalledWith('r1');
  });

  it('keeps the steps of a reply as a trail the person can open, while it works and after it is done', async () => {
    const { hub, setStored } = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    const question = message({ id: 'u1', content: 'Check the invoices' });
    setStored([question, message({ id: 'r1', role: 'assistant', author: 'Cortex', status: 'running', createdAt: new Date(Date.now() - 75_000).toISOString() })]);
    await hub.show('p1', 'Demo');
    const trail = () => hub.el.querySelector<HTMLElement>('.hub-msg--ai .hub-trail')!;
    // Before any step: thinking, with the time it has been working, nothing to open yet.
    expect(trail().querySelector('.hub-typing__text')?.textContent).toBe('Thinking…');
    expect(trail().querySelector('.hub-trail__time')?.textContent).toBe('1m 15s');
    expect(trail().querySelector('.hub-trail__head')?.hasAttribute('aria-expanded')).toBe(false);

    for (const text of ['Reading invoices.csv', 'Searching the web']) hub.onEvent({ projectId: 'p1', type: 'chat.activity', payload: { conversationId: 'c1', messageId: 'r1', text }, createdAt: '' });
    expect(trail().querySelector('.hub-typing__text')?.textContent).toBe('Searching the web');
    const head = trail().querySelector<HTMLButtonElement>('.hub-trail__head')!;
    expect(head.getAttribute('aria-expanded')).toBe('false');
    expect(trail().querySelector<HTMLElement>('.hub-trail__steps')?.hidden).toBe(true);
    head.click();
    expect(trail().querySelector<HTMLElement>('.hub-trail__steps')?.hidden).toBe(false);
    expect([...trail().querySelectorAll('.hub-trail__step')].map((s) => s.textContent)).toEqual(['Reading invoices.csv', 'Searching the web']);
    expect(trail().querySelector('.hub-trail__step:last-child .bx-spin')).not.toBeNull();
    // A new step keeps the trail open.
    hub.onEvent({ projectId: 'p1', type: 'chat.activity', payload: { conversationId: 'c1', messageId: 'r1', text: 'Writing the answer' }, createdAt: '' });
    expect(trail().querySelectorAll('.hub-trail__step')).toHaveLength(3);
    expect(trail().querySelector<HTMLElement>('.hub-trail__steps')?.hidden).toBe(false);

    const started = new Date(Date.now() - 130_000).toISOString();
    setStored([question, message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Two invoices are missing.', createdAt: started, completedAt: new Date(Date.parse(started) + 130_000).toISOString() })]);
    hub.onEvent({ projectId: 'p1', type: 'chat.message_completed', payload: { conversationId: 'c1', messageId: 'r1' }, createdAt: '' });
    await new Promise((r) => setTimeout(r, 150));
    // Done: one closed line above the answer with the count and the time it took.
    const done = hub.el.querySelector<HTMLElement>('.hub-msg--ai .hub-trail')!;
    expect(done.querySelector('.hub-trail__summary')?.textContent).toBe('3 steps · 2m 10s');
    expect(done.querySelector<HTMLElement>('.hub-trail__steps')?.hidden).toBe(true);
    done.querySelector<HTMLButtonElement>('.hub-trail__head')!.click();
    expect(done.querySelector<HTMLElement>('.hub-trail__steps')?.hidden).toBe(false);
    expect(done.querySelectorAll('.hub-trail__step .bx-check')).toHaveLength(3);
  });

  it('shows a reply that waits for a quota with the time it continues, and lets the person stop it', async () => {
    const { hub, client, setStored } = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    const until = '2026-10-21T14:30:00.000Z';
    setStored([
      message({ id: 'u1', content: 'Plan the release' }),
      message({
        id: 'r1', role: 'assistant', author: 'Leo', agentId: 'a1', status: 'waiting', provider: 'claude-code', waitUntil: until,
        waitProviders: [{ provider: 'claude-code', hold: 'rate limited', until }, { provider: 'codex', hold: 'quota exhausted', until: '2026-10-21T15:00:00.000Z' }],
      }),
    ]);
    await hub.show('p1', 'Demo');
    const time = new Date(until).toLocaleString(getLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const waiting = hub.el.querySelector('.hub-msg--ai .hub-waiting')!;
    expect(waiting.querySelector('.bx-time-five')).not.toBeNull();
    expect(waiting.querySelector('.hub-waiting__text')?.textContent).toBe(`Waiting for a quota to come back (Claude Code and Codex CLI). Continues at ${time}.`);
    // The reply is still to come: the composer stops it rather than sending.
    expect(hub.el.querySelector('.hub-send')?.getAttribute('aria-label')).toBe('Stop the reply');
    (waiting.querySelector('.hub-typing__stop') as HTMLButtonElement).click();
    await tick();
    expect(client.stopChat).toHaveBeenCalledWith('r1');
  });

  it('shows a reply that waits for a licence key', async () => {
    const { hub, setStored } = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    setStored([
      message({ id: 'u1', content: 'Plan the release' }),
      message({ id: 'r1', role: 'assistant', author: 'Leo', agentId: 'a1', status: 'waiting', provider: 'claude-code', waitUntil: null, waitProviders: [], waitLicence: true }),
    ]);
    await hub.show('p1', 'Demo');
    expect(hub.el.querySelector('.hub-msg--ai .hub-waiting .hub-waiting__text')?.textContent).toBe('Waits for a licence key.');
  });

  it("opens an empty conversation for the sidebar's New chat instead of the saved one", async () => {
    const { hub, client, setStored } = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    setStored([message({ id: 'u1', content: 'Plan the release' })]);
    await hub.show('p1', 'Demo');
    expect(hub.el.querySelectorAll('.hub-msg')).not.toHaveLength(0);
    client.chat.mockClear();
    hub.freshChat();
    await hub.show('p1', 'Demo');
    expect(hub.el.querySelectorAll('.hub-msg')).toHaveLength(0);
    expect(client.chat).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(hub.el.querySelector('.hub-input__text'));
  });

  it('renders a finished reply with proposals that go to the board once, and quick replies', async () => {
    const { hub, client, opened, setStored } = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    const reply = message({
      id: 'r1', role: 'assistant', author: 'Cortex', provider: 'claude-code', content: 'Found it.\n\nWhich one first?\n\n- Fix login\n- Add a test',
      proposals: [{ title: 'Fix login', type: 'bug', priority: 'high', description: 'Safari only', acceptance: ['Works'], workItemId: null }],
    });
    setStored([message({ id: 'u1', content: 'What is broken?' }), reply]);
    await hub.show('p1', 'Demo');
    expect(hub.el.querySelector('.hub-msg__meta')?.textContent).toBe('Cortex · Claude Code');
    expect(hub.el.querySelector('.hub-proposal__title')?.textContent).toBe('Fix login');
    const card = hub.el.querySelector('.hub-ask')!;
    expect(card.querySelector('.hub-ask__question')?.textContent).toBe('Which one first?');
    expect([...card.querySelectorAll('.hub-ask__label')].map((o) => o.textContent)).toEqual(['Fix login', 'Add a test']);
    expect([...card.querySelectorAll('.hub-ask__num')].map((o) => o.textContent)).toEqual(['1', '2', '3']);
    const [first, second] = [...card.querySelectorAll('.hub-ask__option')];
    expect(first!.classList.contains('hub-ask__option--recommended')).toBe(true);
    expect(first!.querySelector('.hub-ask__badge')?.textContent).toBe('Recommended');
    expect(second!.classList.contains('hub-ask__option--recommended')).toBe(false);
    // The question and its options live on the card, not twice in the bubble.
    expect(hub.el.querySelector('.hub-msg--ai .hub-bubble')?.textContent).toContain('Found it.');
    expect(hub.el.querySelector('.hub-msg--ai .hub-bubble')?.textContent).not.toContain('Which one first?');
    expect(hub.el.querySelector('.hub-msg--ai .hub-bubble')?.textContent).not.toContain('Add a test');
    button(hub.el, 'Add to the board').click();
    await tick();
    expect(client.createChatProposal).toHaveBeenCalledWith('r1', 0);
    button(hub.el, 'On the board · Open').click();
    expect(opened).toEqual(['w9']);
  });

  it('marks no option recommended in a reply a teammate was brought in for, or in a task step', async () => {
    for (const over of [{ author: 'Orion', invitedBy: 'Cortex' }, { author: 'Cortex', taskId: 't1' }]) {
      const { hub, setStored } = setup({ conversations: [conversation()] });
      localStorage.setItem('orqestria.hub.p1', 'c1');
      setStored([message({ id: 'u1', content: 'Plan it' }), message({ id: 'r1', role: 'assistant', content: 'Which matters more?\n- Speed\n- Cost', ...over })]);
      await hub.show('p1', 'Demo');
      expect([...hub.el.querySelectorAll('.hub-ask__label')].map((o) => o.textContent), JSON.stringify(over)).toEqual(['Speed', 'Cost']);
      expect(hub.el.querySelector('.hub-ask__option--recommended'), JSON.stringify(over)).toBeNull();
      hub.el.remove();
    }
  });

  it('offers the points of a list after a colon as quick replies, none of them marked recommended', async () => {
    const { hub, setStored } = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    setStored([message({ id: 'u1', content: 'What is slow?' }), message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Findings:\n1. Slow query\n2. No index' })]);
    await hub.show('p1', 'Demo');
    expect(hub.el.querySelector('.hub-ask__question')?.textContent).toBe('Findings');
    expect([...hub.el.querySelectorAll('.hub-ask__label')].map((o) => o.textContent)).toEqual(['Slow query', 'No index']);
    expect(hub.el.querySelector('.hub-ask__option--recommended')).toBeNull();
  });

  it('answers the question card with a row, a number key, an own answer or Skip', async () => {
    const ask = message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Two ways.\n\nWhich one?\n- Postgres\n- SQLite' });
    const sent = async (act: (hub: AgentHub) => void) => {
      const { hub, client, setStored } = setup({ conversations: [conversation()] });
      localStorage.setItem('orqestria.hub.p1', 'c1');
      setStored([message({ id: 'u1', content: 'Which database?' }), ask]);
      await hub.show('p1', 'Demo');
      act(hub);
      await tick();
      const calls = (client.sendChat as ReturnType<typeof vi.fn>).mock.calls;
      hub.el.remove();
      return calls.map((c) => (c[1] as { message: string }).message);
    };
    expect(await sent((hub) => (hub.el.querySelectorAll('.hub-ask__option')[1] as HTMLButtonElement).click())).toEqual(['SQLite']);
    expect(await sent(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true })))).toEqual(['Postgres']);
    expect(await sent((hub) => {
      const own = hub.el.querySelector<HTMLInputElement>('.hub-ask__own input')!;
      own.value = 'MySQL, we already run it';
      own.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })).toEqual(['MySQL, we already run it']);
    expect(await sent((hub) => button(hub.el, 'Skip').click())).toEqual(['Decide it yourself.']);
  });

  it('still asks on a card when a guide tag follows the options', async () => {
    const { hub, setStored } = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    setStored([message({ id: 'u1', content: 'Where is it?' }), message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Which one?\n- Postgres\n- SQLite\n[>#nav-knowledge]' })]);
    await hub.show('p1', 'Demo');
    expect([...hub.el.querySelectorAll('.hub-ask__label')].map((o) => o.textContent)).toEqual(['Postgres', 'SQLite']);
  });

  it('leaves a number typed in a text field to the field', async () => {
    const { hub, client, setStored } = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    setStored([message({ id: 'u1', content: 'Which database?' }), message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Which one?\n- Postgres\n- SQLite' })]);
    await hub.show('p1', 'Demo');
    const own = hub.el.querySelector<HTMLInputElement>('.hub-ask__own input')!;
    own.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
    await tick();
    expect(client.sendChat).not.toHaveBeenCalled();
  });

  it("shows an agent Cortex proposed as a card, creates it, and opens the new agent", async () => {
    const { hub, client, openedAgents, setStored } = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    const agentProposal = { kind: 'agent' as const, name: 'Dax', gender: 'm' as const, role: 'Laravel developer', provider: 'codex' as const, preferredModel: null, persona: { expertise: 'Laravel' }, skills: [{ name: 'Release notes', mode: 'dynamic' as const }], agentId: null, dismissed: false };
    setStored([message({ id: 'u1', content: 'We need a Laravel developer' }), message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'I suggest Dax.', agentProposal })]);
    const dax = { ...team[0]!, id: 'd1', name: 'Dax', role: 'Laravel developer', avatarUrl: '/agents/characters/dax.webp' };
    Object.assign(client, { createAgentFromProposal: vi.fn(async () => ({ message: message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'I suggest Dax.', agentProposal: { ...agentProposal, agentId: 'd1' } }), agent: dax })) });
    await hub.show('p1', 'Demo');
    expect(hub.el.querySelector('.hub-agent__name')?.textContent).toBe('Dax');

    hub.el.querySelector<HTMLButtonElement>('.hub-agent__create')!.click();
    await tick();
    expect((client as unknown as { createAgentFromProposal: ReturnType<typeof vi.fn> }).createAgentFromProposal).toHaveBeenCalledWith('r1', expect.objectContaining({ skills: [{ skillId: 's1', mode: 'dynamic' }] }));
    expect(hub.el.querySelector('.hub-agent.is-created .hub-agent__portrait img')?.getAttribute('src')).toBe('/agents/characters/dax.webp');
    hub.el.querySelector<HTMLButtonElement>('.hub-agent__open')!.click();
    expect(openedAgents).toEqual(['d1']);
  });

  it('turns on a teammate a foundation answer proposed and says so', async () => {
    const { hub, client, setStored } = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    const agentProposal = { kind: 'agent' as const, name: 'Old', gender: null, role: 'Retired', provider: 'codex' as const, preferredModel: null, persona: {}, skills: [], mcp: [], activate: { agentId: 'a3', framework: 'Vue' }, agentId: null, dismissed: false };
    const reply = (over = {}) => message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Vue has no active expert here.', agentProposal: { ...agentProposal, ...over } });
    setStored([message({ id: 'u1', content: 'Build a booking app' }), reply()]);
    const activate = vi.fn(async () => ({ message: reply({ agentId: 'a3' }), agent: { ...team[2]!, active: true } }));
    Object.assign(client, { activateAgentFromProposal: activate });
    await hub.show('p1', 'Demo');
    expect(hub.el.querySelector('.hub-agent')?.textContent).toContain('No active agent in this project covers Vue.');

    hub.el.querySelector<HTMLButtonElement>('.hub-agent__create')!.click();
    await tick();
    expect(activate).toHaveBeenCalledWith('r1');
    expect(hub.el.querySelector('.hub-agent.is-created')?.textContent).toContain('On in this project.');
    expect(hub.el.querySelector('.hub-toast')?.textContent).toBe('Old is on in this project');
  });

  it('shows queued messages above the composer with edit, immediate push and remove actions', async () => {
    const { hub, client } = setup({ conversations: [conversation()], messages: [
      message({ id: 'u0', content: 'Current task' }),
      message({ id: 'r0', role: 'assistant', status: 'running' }),
      message({ id: 'u2', content: 'Follow-up research' }),
      message({ id: 'r2', role: 'assistant', status: 'waiting', queued: true }),
    ] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    await hub.show('p1', 'Demo');
    const queue = hub.el.querySelector('.hub-dock__inner > .hub-queue');
    expect(queue?.textContent).toContain('Follow-up research');
    expect(hub.el.querySelector('.hub-messages')?.textContent).not.toContain('Follow-up research');
    const edit = queue!.querySelector<HTMLButtonElement>('.hub-queue__edit')!;
    const push = queue!.querySelector<HTMLButtonElement>('.hub-queue__push')!;
    const remove = queue!.querySelector<HTMLButtonElement>('.hub-queue__remove')!;
    expect(edit?.querySelector('.bx-pencil')).not.toBeNull();
    expect(push?.querySelector('.bx-up-arrow-alt')).not.toBeNull();
    expect(remove?.querySelector('.bx-trash')).not.toBeNull();

    edit.click();
    await tick();
    expect(hub.el.querySelector<HTMLTextAreaElement>('.hub-input__text')!.value).toBe('Follow-up research');
    expect(client.stopChat).toHaveBeenCalledWith('r2');

    push.click();
    await tick();
    expect((client as unknown as { pushChat: ReturnType<typeof vi.fn> }).pushChat).toHaveBeenCalledWith('r2');

    remove.click();
    await tick();
    expect(client.stopChat).toHaveBeenCalledTimes(2);
  });

  it('reorders multiple queued messages by dragging from the left handle icon', async () => {
    const { hub, client } = setup({ conversations: [conversation()], messages: [
      message({ id: 'u0', content: 'Current task' }),
      message({ id: 'r0', role: 'assistant', status: 'running' }),
      message({ id: 'u1', content: 'First queued item' }),
      message({ id: 'r1', role: 'assistant', status: 'waiting', queued: true }),
      message({ id: 'u2', content: 'Second queued item' }),
      message({ id: 'r2', role: 'assistant', status: 'waiting', queued: true }),
    ] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    await hub.show('p1', 'Demo');
    const rows = [...hub.el.querySelectorAll<HTMLElement>('.hub-queue__row')];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.getAttribute('draggable')).toBe('true');
    expect(rows[0]!.querySelector('.hub-queue__handle')).not.toBeNull();

    rows[1]!.dispatchEvent(new Event('dragstart', { bubbles: true, cancelable: true }));
    rows[0]!.dispatchEvent(new Event('dragover', { bubbles: true, cancelable: true }));
    rows[0]!.dispatchEvent(new Event('drop', { bubbles: true, cancelable: true }));
    rows[1]!.dispatchEvent(new Event('dragend', { bubbles: true, cancelable: true }));
    await tick();

    const texts = [...hub.el.querySelectorAll('.hub-queue__text')].map((el) => el.textContent);
    expect(texts).toEqual(['Second queued item', 'First queued item']);
    expect((client as unknown as { reorderChatQueue: ReturnType<typeof vi.fn> }).reorderChatQueue).toHaveBeenCalledWith('c1', ['r2', 'r1']);
  });

  it('queues a typed follow-up instead of stopping the running reply', async () => {
    const { hub, client } = setup({ conversations: [conversation()], messages: [message({ id: 'r0', role: 'assistant', status: 'running' })] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    await hub.show('p1', 'Demo');
    const input = hub.el.querySelector<HTMLTextAreaElement>('.hub-input__text')!;
    input.value = 'Research this further';
    input.dispatchEvent(new Event('input'));
    hub.el.querySelector<HTMLButtonElement>('.hub-send')!.click();
    await tick();
    expect(client.stopChat).not.toHaveBeenCalled();
    expect(client.sendChat).toHaveBeenCalledWith('p1', expect.objectContaining({ message: 'Research this further', conversationId: 'c1', queue: true }));
  });

  it('types a reply in when it finishes, hurries it when the next one is done, and adds its proposals after', async () => {
    const { hub, setStored } = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    const question = message({ id: 'u1', content: 'Plan the login fix' });
    setStored([question, message({ id: 'r1', role: 'assistant', author: 'Cortex', status: 'running' }), message({ id: 'r2', role: 'assistant', author: 'Maya', agentId: 'a2', status: 'running', invitedBy: 'Cortex' })]);
    await hub.show('p1', 'Demo');
    const plan = `${'The cookie is SameSite=None without Secure, so Safari drops it. '.repeat(10)}`;
    setStored([
      question,
      message({ id: 'r1', role: 'assistant', author: 'Cortex', content: plan, proposals: [{ title: 'Fix login', type: 'bug', priority: 'high', description: '', acceptance: [], workItemId: null }] }),
      message({ id: 'r2', role: 'assistant', author: 'Maya', agentId: 'a2', invitedBy: 'Cortex', content: 'Agreed, and add a test.' }),
    ]);
    hub.onEvent({ projectId: 'p1', type: 'chat.message_completed', payload: { conversationId: 'c1', messageId: 'r1' }, createdAt: '' });
    await new Promise((r) => setTimeout(r, 150));
    let bubbles = [...hub.el.querySelectorAll<HTMLElement>('.hub-msg--ai .hub-bubble')];
    expect(bubbles[0]!.classList.contains('is-typing-in')).toBe(true);
    expect(bubbles[0]!.textContent!.length).toBeLessThan(plan.length);
    expect(hub.el.querySelector('.hub-proposal')).toBeNull();
    // Maya's answer waits for Cortex's to finish typing.
    expect(bubbles[1]!.querySelector('.hub-typing__text')?.textContent).toBe('Writing…');

    // A click shows it all at once; then Maya's types in.
    bubbles[0]!.click();
    bubbles = [...hub.el.querySelectorAll<HTMLElement>('.hub-msg--ai .hub-bubble')];
    expect(bubbles[0]!.classList.contains('is-typing-in')).toBe(false);
    expect(bubbles[0]!.textContent).toContain(plan.trim());
    expect(hub.el.querySelector('.hub-proposal__title')?.textContent).toBe('Fix login');
    expect(bubbles[1]!.classList.contains('is-typing-in')).toBe(true);
  });

  it('shows the replies of a conversation it opens whole, without typing them in', async () => {
    const { hub } = setup({ conversations: [conversation()], messages: [message({ id: 'u1', content: 'Hi' }), message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Hello there.' })] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    await hub.show('p1', 'Demo');
    expect(hub.el.querySelector('.is-typing-in')).toBeNull();
    expect(hub.el.querySelector('.hub-msg--ai .hub-bubble')?.textContent).toContain('Hello there.');
  });

  it("puts an Active skill pill on a reply for the skill the person picked and for each one the reply drew on, once", async () => {
    const { hub } = setup({ conversations: [conversation()], messages: [
      message({ id: 'u1', content: 'Notes?', skillId: 's1' }),
      message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Here are the notes.', skillId: 's1', activeSkills: ['release notes', 'seo-basics'] }),
      message({ id: 'r2', role: 'assistant', author: 'Cortex', content: 'No skill here.' }),
    ] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    await hub.show('p1', 'Demo');
    const replies = [...hub.el.querySelectorAll('.hub-msg--ai')];
    expect([...replies[0]!.querySelectorAll('.hub-skill-pill')].map((p) => p.textContent)).toEqual(['Active skill:Release notes', 'Active skill:seo-basics']);
    expect(replies[0]!.querySelector('.hub-msg__meta')?.textContent).not.toContain('Release notes');
    expect(replies[1]!.querySelector('.hub-skill-pill')).toBeNull();
  });

  it('opens a conversation at its latest message, from the saved one and from the history', async () => {
    const { hub } = setup({ conversations: [conversation(), conversation({ id: 'c2', title: 'Plan the release' })], messages: [message({ id: 'u1', content: 'Hi' }), message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Hello there.' })] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    const main = hub.el.querySelector<HTMLElement>('.hub-main')!;
    Object.defineProperty(main, 'scrollHeight', { configurable: true, get: () => 4000 });
    const scrollTo = vi.fn();
    main.scrollTo = scrollTo as unknown as typeof main.scrollTo;
    await hub.show('p1', 'Demo');
    await new Promise((r) => setTimeout(r, 50));
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 4000, behavior: 'auto' });

    scrollTo.mockClear();
    (hub.el.querySelectorAll<HTMLElement>('.hub-history-item'))[1]!.click();
    await new Promise((r) => setTimeout(r, 50));
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 4000, behavior: 'auto' });
  });

  it('lists, searches and deletes conversations in the history sidebar', async () => {
    const { hub, client } = setup({ conversations: [conversation(), conversation({ id: 'c2', title: 'Plan the release', agentId: 'a1' })] });
    await hub.show('p1', 'Demo');
    (hub.el.querySelector('.hub-float__btn:not(.hub-float__btn--new)') as HTMLButtonElement).click();
    expect(hub.el.classList.contains('is-history-open')).toBe(true);
    expect([...hub.el.querySelectorAll('.hub-history-item__agent')].map((a) => a.textContent)).toEqual(['Cortex', 'Leo']);
    const search = hub.el.querySelector('.hub-history__search input') as HTMLInputElement;
    search.value = 'release';
    search.dispatchEvent(new Event('input'));
    expect([...hub.el.querySelectorAll('.hub-history-item__title')].map((t) => t.textContent)).toEqual(['Plan the release']);
    (hub.el.querySelector('.hub-history-item__delete') as HTMLButtonElement).click();
    button(hub.el, 'Delete').click();
    await tick();
    expect(client.deleteChat).toHaveBeenCalledWith('c2');
    expect(hub.el.querySelectorAll('.hub-history-item')).toHaveLength(0);
  });

  it('says why a conversation from the history did not open, keeps the list open, and opens it on a retry', async () => {
    const { hub, client } = setup({ conversations: [conversation(), conversation({ id: 'c2', title: 'Plan the release' })] });
    await hub.show('p1', 'Demo');
    (hub.el.querySelector('.hub-float__btn:not(.hub-float__btn--new)') as HTMLButtonElement).click();
    // The runtime is restarting: the request does not get through.
    client.chat.mockRejectedValueOnce(new ApiError(0, 'runtime_unreachable', RUNTIME_UNREACHABLE, null));
    (hub.el.querySelector('.hub-history-item') as HTMLElement).click();
    await tick();
    expect(hub.el.querySelector('.hub-toast')?.textContent).toBe(RUNTIME_UNREACHABLE);
    expect(hub.el.classList.contains('is-history-open')).toBe(true);

    (hub.el.querySelector('.hub-history-item') as HTMLElement).click();
    await tick();
    expect(hub.el.classList.contains('is-history-open')).toBe(false);
    expect(hub.el.querySelector('.hub-history-item.is-active .hub-history-item__title')?.textContent).toBe('What is broken?');
  });

  it('marks a conversation that waits for the person in red, and one an agent works in with a dot', async () => {
    const { hub } = setup({ conversations: [
      conversation({ waiting: true, working: true }),
      conversation({ id: 'c2', title: 'Plan the release', working: true }),
      conversation({ id: 'c3', title: 'Old idea' }),
    ] });
    await hub.show('p1', 'Demo');
    const rows = [...hub.el.querySelectorAll('.hub-history-item')];
    expect(rows.map((r) => r.classList.contains('is-waiting'))).toEqual([true, false, false]);
    expect(rows[0]!.querySelector('.hub-history-item__waiting')?.getAttribute('aria-label')).toBe('Waiting for you');
    expect(rows[0]!.querySelector('.hub-history-item__running')).toBeNull();
    expect(rows[1]!.querySelector('.hub-history-item__running')?.getAttribute('title')).toBe('An agent is working on it');
    expect(rows[2]!.querySelector('.hub-history-item__running, .hub-history-item__waiting')).toBeNull();
  });

  it('opens with the conversation list when a count on the menu item asked for it', async () => {
    const { hub } = setup({ conversations: [conversation({ waiting: true })] });
    hub.showConversations();
    await hub.show('p1', 'Demo');
    expect(hub.el.classList.contains('is-history-open')).toBe(true);
    await hub.show('p1', 'Demo');
    expect(hub.el.classList.contains('is-history-open')).toBe(true);
  });

  it('says to restart an older runtime instead of showing a blank page, and loads on retry', async () => {
    const { hub, client } = setup();
    client.chats.mockRejectedValueOnce(new ApiError(404, 'not_found', 'No such route', null));
    await hub.show('p1', 'Demo');
    expect(hub.el.querySelector('.hub-empty h2')?.textContent).toBe('Restart the Orqestria runtime');
    expect(hub.el.querySelector<HTMLFormElement>('.hub-input')?.hidden).toBe(true);
    button(hub.el, 'Try again').click();
    await tick();
    await tick();
    expect(hub.el.querySelector('.hub-copy__title')?.textContent).toBe('Hi, I’m Cortex.');
    expect(hub.el.querySelector<HTMLFormElement>('.hub-input')?.hidden).toBe(false);
  });

  it('offers to add a project when there is none', async () => {
    const { client } = setup();
    const addProject = vi.fn();
    const hub = new AgentHub({ client: client as unknown as OrqestriaClient, openWorkItem: () => undefined, addProject, workingAgentIds: () => new Set() });
    await hub.show(null, '');
    expect(hub.el.querySelector('.hub-empty h2')?.textContent).toBe('No project yet');
    button(hub.el, 'Add a project').click();
    expect(addProject).toHaveBeenCalledOnce();
  });

  it('picks the CLI and model Cortex runs on from the composer, as ContentTrail\'s Thinking drop-up', async () => {
    const { hub, client } = setup();
    await hub.show('p1', 'Demo');
    await tick();
    expect(button(hub.el, 'Auto')).toBeTruthy();
    button(hub.el, 'Auto').click();
    await tick();
    expect(client.providerModels).toHaveBeenCalledTimes(3);
    const names = [...hub.el.querySelectorAll('.hub-menu--model .hub-menu__name')].map((n) => n.textContent);
    expect(names).toEqual(['Auto', 'Default model', 'haiku', 'sonnet', 'opus', 'Default model', 'gpt-6-sol', 'Default model', 'gemini-4-argon-high']);
    // Antigravity is signed out: its models cannot be picked.
    expect(menuItem(hub.el, 'gemini-4-argon-high').disabled).toBe(true);
    menuItem(hub.el, 'sonnet').click();
    expect(hub.el.querySelector('.hub-copy__runtime')?.textContent).toBe('Runs on Claude Code · sonnet');
    expect(JSON.parse(localStorage.getItem('orqestria.hub.cortexModel')!)).toEqual({ provider: 'claude-code', model: 'sonnet', effort: null });

    const input = hub.el.querySelector('textarea')!;
    input.value = 'Hi';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await tick();
    expect(client.sendChat).toHaveBeenCalledWith('p1', { queue: true, message: 'Hi', agentId: null, skillId: null, provider: 'claude-code', model: 'sonnet', effort: null, autonomy: 'auto' });
  });

  it('lists versions by name and sets the effort with a stepped slider, as ContentTrail\'s thinking levels', async () => {
    const { hub, client } = setup();
    const opus = { id: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: null };
    const astra = { id: 'gpt-6-astra', label: 'GPT-6-Astra', efforts: ['low', 'medium', 'high'], defaultEffort: 'low' };
    client.providerModels.mockImplementation(async (provider: string) => ({
      provider, source: 'live', checkedAt: '',
      models: provider === 'claude-code' ? [opus.id] : provider === 'codex' ? [astra.id] : [],
      options: provider === 'claude-code' ? [opus] : provider === 'codex' ? [astra] : [],
    }));
    await hub.show('p1', 'Demo');
    await tick();
    button(hub.el, 'Auto').click();
    await tick();
    expect(menuItem(hub.el, 'Opus 5.5').querySelector('.hub-menu__sub')?.textContent).toBe('claude-opus-5-5 · Low – Max effort');
    menuItem(hub.el, 'Opus 5.5').click();
    expect(button(hub.el, 'Opus 5.5')).toBeTruthy();

    button(hub.el, 'Opus 5.5').click();
    const slider = hub.el.querySelector<HTMLInputElement>('.hub-effort__range')!;
    // Claude Code decides when no level is picked: "Auto" leads the steps.
    expect([...hub.el.querySelectorAll('.hub-effort__tick')].map((t) => t.textContent)).toEqual(['Auto', 'Low', 'Medium', 'High', 'Extra high', 'Max']);
    expect(slider.value).toBe('0');
    slider.value = '1';
    slider.dispatchEvent(new Event('input'));
    expect(hub.el.querySelector('.hub-effort__value')?.textContent).toBe('Low');
    slider.dispatchEvent(new Event('change'));
    // The menu stays open while the level changes; the button follows.
    expect(hub.el.querySelector('.hub-menu--model')).not.toBeNull();
    expect(button(hub.el, 'Opus 5.5 · Low')).toBeTruthy();
    expect(hub.el.querySelector('.hub-copy__runtime')?.textContent).toBe('Runs on Claude Code · Opus 5.5 · Low effort');
    expect(JSON.parse(localStorage.getItem('orqestria.hub.cortexModel')!)).toEqual({ provider: 'claude-code', model: 'claude-opus-5-5', effort: 'low' });

    const input = hub.el.querySelector('textarea')!;
    input.value = 'Hi';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await tick();
    expect(client.sendChat).toHaveBeenCalledWith('p1', { queue: true, message: 'Hi', agentId: null, skillId: null, provider: 'claude-code', model: 'claude-opus-5-5', effort: 'low', autonomy: 'auto' });

    // A Codex version has its own levels and starts at its default (the menu is still open).
    menuItem(hub.el, 'GPT-6-Astra').click();
    expect(button(hub.el, 'GPT-6-Astra · Low')).toBeTruthy();
    button(hub.el, 'GPT-6-Astra · Low').click();
    expect([...hub.el.querySelectorAll('.hub-effort__tick')].map((t) => t.textContent)).toEqual(['Low', 'Medium', 'High']);
    button(hub.el, 'High').click();
    expect(button(hub.el, 'GPT-6-Astra · High')).toBeTruthy();
  });

  it('exposes the agent model setting while remembering the separate Cortex choice', async () => {
    localStorage.setItem('orqestria.hub.cortexModel', JSON.stringify({ provider: 'codex', model: null }));
    const { hub, client } = setup();
    await hub.show('p1', 'Demo');
    await tick();
    expect(button(hub.el, 'Codex CLI default')).toBeTruthy();
    (hub.el.querySelector('.hub-head') as HTMLButtonElement).click();
    expect([...hub.el.querySelectorAll('.hub-tool__btn > span:not(.hub-tool__thumb)')].map((b) => b.textContent)).toEqual(['Leo', 'Skill', 'Sonnet', 'Auto']);
    const input = hub.el.querySelector('textarea')!;
    input.value = 'Hi Leo';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await tick();
    expect(client.sendChat).toHaveBeenCalledWith('p1', { queue: true, message: 'Hi Leo', agentId: 'a1', skillId: null, autonomy: 'auto' });
  });

  it('switches an agent provider and saves its matching model together', async () => {
    const { hub, client } = setup();
    const updateAgent = vi.fn(async (_id: string, patch: object) => ({ ...team[0]!, ...patch }));
    Object.assign(client, { updateAgent });
    await hub.show('p1', 'Demo');
    (hub.el.querySelector('.hub-head') as HTMLButtonElement).click();
    button(hub.el, 'Sonnet').click();
    await tick();
    const provider = hub.el.querySelector<HTMLSelectElement>('.hub-agent-model__provider')!;
    expect(provider).not.toBeNull();
    provider.value = 'codex'; provider.dispatchEvent(new Event('change'));
    const model = hub.el.querySelector<HTMLSelectElement>('select[aria-label="Preferred model"]')!;
    expect([...model.options].map(o => o.value)).toContain('gpt-6-sol');
    expect([...model.options].map(o => o.value)).not.toContain('sonnet');
    model.value = 'gpt-6-sol'; model.dispatchEvent(new Event('change'));
    button(hub.el, 'Save').click(); await tick();
    expect(updateAgent).toHaveBeenCalledWith('a1', expect.objectContaining({ provider: 'codex', preferredModel: 'gpt-6-sol', fallbackModels: [] }));
    hub.hide();
  });

  it('saves an agent tier without changing its identity or stored manual model', async () => {
    const { hub, client } = setup();
    const updateAgent = vi.fn(async (_id: string, patch: object) => ({ ...team[0]!, ...patch }));
    Object.assign(client, { updateAgent });
    await hub.show('p1', 'Demo');
    (hub.el.querySelector('.hub-head') as HTMLButtonElement).click();
    button(hub.el, 'Sonnet').click();
    const mode = hub.el.querySelector<HTMLSelectElement>('select[aria-label="Model selection"]')!;
    mode.value = 'strong'; mode.dispatchEvent(new Event('change'));
    button(hub.el, 'Save').click(); await tick();
    expect(updateAgent).toHaveBeenCalledWith('a1', { modelSelection: 'strong' });
    expect(hub.el.querySelector('button[title="' + m.hub_composer_model_title() + '"]')?.textContent).toBe('Sonnet');
    hub.hide();
  });

  it('prevents a second model save for the same agent while the first request is pending', async () => {
    const { hub, client } = setup();
    let finish!: (value: ServerAgent) => void;
    const updateAgent = vi.fn(() => new Promise<ServerAgent>(resolve => { finish = resolve; }));
    Object.assign(client, { updateAgent });
    await hub.show('p1', 'Demo');
    (hub.el.querySelector('.hub-head') as HTMLButtonElement).click();
    button(hub.el, 'Sonnet').click();
    const mode = hub.el.querySelector<HTMLSelectElement>('select[aria-label="Model selection"]')!;
    mode.value = 'strong'; mode.dispatchEvent(new Event('change'));
    button(hub.el, 'Save').click();
    button(hub.el, 'Sonnet').click();
    button(hub.el, 'Sonnet').click();
    expect(button(hub.el, 'Save').disabled).toBe(true);
    button(hub.el, 'Save').click();
    expect(updateAgent).toHaveBeenCalledTimes(1);
    finish({ ...team[0]!, modelSelection: 'strong' }); await tick();
    expect(hub.el.querySelector('button[title="' + m.hub_composer_model_title() + '"]')?.textContent).toBe('Sonnet');
    hub.hide();
  });

  it.each([
    ['en', 'paused because of usage limits', 'paused until'],
    ['hu', 'használati korlátozás miatt szünetel', 'szünet vége'],
    ['de', 'wegen Nutzungslimits pausiert', 'pausiert bis'],
  ] as const)('explains signed-in quota pauses in %s without asking for sign-in', async (locale, summary, timeLabel) => {
    const previous = getLocale();
    const saved = localStorage.getItem('orqestria.locale');
    localStorage.setItem('orqestria.locale', locale);
    const until = '2026-11-03T13:00:00.000Z';
    const { hub, client } = setup();
    client.cortex.mockResolvedValueOnce({
      provider: null, label: null,
      candidates: cortex.candidates.map((candidate) => ({
        ...candidate, state: 'held' as const,
        hold: { kind: 'quota' as const, until },
        detail: 'seven_day window at 97% (hold at 95%), until ' + until,
      })),
    });
    try {
      await hub.show('p1', 'Demo');
      const notice = hub.el.querySelector<HTMLElement>('.hub-copy__runtime.is-warning')!;
      expect(notice.textContent).toContain(summary);
      expect(notice.title).toContain(timeLabel);
      expect(notice.title).toContain(new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(until)));
      expect(notice.title).not.toContain('seven_day');
      expect(notice.title).not.toContain(until);
      expect(notice.textContent).not.toMatch(/sign in|jelentkezz be|melde dich/i);
    } finally {
      hub.hide();
      if (saved === null) localStorage.removeItem('orqestria.locale');
      else localStorage.setItem('orqestria.locale', saved);
      setLocale(previous, { reload: false });
    }
  });

  it.each([
    ['held', 'temporarily paused'],
    ['check_failed', 'Could not check'],
    ['logged_out', 'sign in'],
    ['not_installed', 'not installed'],
  ] as const)('shows the actual unavailable reason for %s', async (state, explanation) => {
    const { hub, client } = setup();
    client.cortex.mockResolvedValueOnce({
      provider: null, label: null,
      candidates: [{ provider: 'claude-code', label: 'Claude Code', state, detail: 'raw diagnostic text' }],
    });
    await hub.show('p1', 'Demo');
    const notice = hub.el.querySelector<HTMLElement>('.hub-copy__runtime.is-warning')!;
    expect(notice.textContent).toContain(explanation);
    expect(notice.title).not.toContain('raw diagnostic text');
    if (state !== 'logged_out') expect(notice.textContent).not.toContain('sign in');
    hub.hide();
  });

  it('does not turn a failed status request into a sign-in instruction', async () => {
    const { hub, client } = setup();
    client.cortex.mockRejectedValueOnce(new Error('status request failed'));
    await hub.show('p1', 'Demo');
    const notice = hub.el.querySelector('.hub-copy__runtime.is-warning')!;
    expect(notice.textContent).toContain('Could not check');
    expect(notice.textContent).not.toContain('sign in');
    hub.hide();
  });

  it('warns when Cortex has no CLI', async () => {
    const { hub, client } = setup();
    let answer: (status: CortexStatus) => void = () => undefined;
    client.cortex.mockReturnValueOnce(new Promise<CortexStatus>((resolve) => { answer = resolve; }));
    await hub.show('p1', 'Demo');
    expect(hub.el.querySelector('.hub-copy__runtime')?.textContent).toBe('Checking the CLIs…');
    answer({ provider: null, label: null, candidates: [] });
    await tick();
    expect(hub.el.querySelector('.hub-copy__runtime.is-warning')?.textContent).toContain('No CLI available');
  });
});

describe('Links from a work item to the messages it quotes', () => {
  it('opens a conversation past the history list at the message, and marks the messages a card took onto the board', async () => {
    const card = { title: 'Add the guard', type: 'task' as const, priority: 'high' as const, description: '', acceptance: [], workItemId: 'w9', context: [{ messageId: 'r1', why: '' }, { messageId: 'u1', why: '' }] };
    const { hub, client, opened } = setup({
      conversations: [],
      messages: [message({ id: 'u1', content: 'Guard the migrations' }), message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Plan.', proposals: [card] })],
    });
    hub.openConversation('c1', 'r1');
    await hub.show('p1', 'Demo');
    expect(client.chat).toHaveBeenCalledWith('c1');
    const marks = [...hub.el.querySelectorAll<HTMLButtonElement>('.hub-msg__used-chip')];
    expect(marks.map((b) => b.closest('[data-message-id]')!.getAttribute('data-message-id'))).toEqual(['u1', 'r1']);
    expect(marks[0]!.textContent).toBe('In “Add the guard”');
    expect([...hub.el.querySelectorAll('.hub-proposal__context-item')].map((b) => b.textContent)).toEqual(['Cortex: the reply that proposed it', 'You: the request']);
    marks[0]!.click();
    expect(opened).toEqual(['w9']);
    expect(hub.el.querySelector('.hub-toast')).toBeNull();
  });

  it('says a conversation is gone when it was deleted', async () => {
    const { hub, client } = setup({ conversations: [] });
    client.chat.mockRejectedValueOnce(new ApiError(404, 'not_found', 'No such conversation', null));
    hub.openConversation('c-gone', 'm1');
    await hub.show('p1', 'Demo');
    expect(hub.el.querySelector('.hub-toast')?.textContent).toBe('This conversation was deleted. The work item keeps its quotes.');
  });
});

describe('stuck work item notes', () => {
  const note = (n: NonNullable<ChatMessage['note']>) => noteText({ content: '', note: n });
  it('says how a stuck work item goes on, and who chose', () => {
    expect(note({ kind: 'unblock_chosen', title: 'Guard', choice: 'Skip old rows', speaker: 'Orion' })).toBe('▶ “Guard” continues: Skip old rows (Orion chose).');
    expect(note({ kind: 'unblock_chosen', title: 'Guard', choice: 'Skip old rows', speaker: 'Orion', notChosen: ['Backfill', 'Ask Maya'] })).toBe(`▶ “Guard” continues: Skip old rows (Orion chose). ${m.hub_note_unblock_not_chosen({ choices: 'Backfill, Ask Maya' })}`);
    expect(note({ kind: 'unblock_chosen', title: 'Guard', choice: 'Skip old rows', speaker: null })).toBe('▶ “Guard” continues: Skip old rows.');
    expect(note({ kind: 'unblock_chosen', title: 'Guard', choice: null, speaker: null })).toBe('▶ “Guard” continues, tried again as it was.');
    expect(note({ kind: 'unblock_stopped', title: 'Guard' })).toBe('■ Stopped: “Guard” stays blocked on the board.');
    expect(note({ kind: 'unblock_view_skipped', agent: 'Otto', speaker: 'Orion' })).toBe("Otto's view did not come in: Orion decides without it.");
    expect(note({ kind: 'lead_answered', title: 'Guard', lead: 'Leo', agent: 'Otto', question: 'Skip the old rows?' })).toBe('Otto answered Leo’s question on “Guard”: Skip the old rows?');
  });

  it('says how many rules the author of a brief kept', () => {
    expect(note({ kind: 'lessons_learned', agent: 'Leo', count: 1, documentId: 'd' })).toBe('Leo learned 1 rule from this task.');
    expect(note({ kind: 'lessons_learned', agent: 'Cortex', count: 2, documentId: 'd' })).toBe('Cortex learned 2 rules from this task.');
  });

  it.each(['en', 'hu', 'de'] as const)('renders recovery conditions and dates in %s', locale => {
    const previous = getLocale();
    try {
      localStorage.setItem('orqestria.locale', locale);
      const value = { kind: 'recovery_wait' as const, title: 'Guard', condition: 'dependency' as const, subject: 'Check', until: '2026-11-02T15:30:00Z', nextCheckAt: '2026-11-02T15:00:00Z' };
      const text = note(value);
      expect(text).toContain('Guard'); expect(text).toContain('Check');
      expect(text).toContain(new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value.until)));
      expect(text).toContain(m.srv_chat_recovery_wait_dependency({ subject: 'Check' }));
    } finally { localStorage.setItem('orqestria.locale', previous); setLocale(previous, { reload: false }); }
  });

  it('says which block stayed unusable after its retry, and that the work went on', () => {
    expect(note({ kind: 'block_skipped', title: 'Guard', agent: 'Leo', block: 'orqestria-screens' })).toBe('⚠ The orqestria-screens block of "Guard" stayed unusable after Leo tried again; the work goes on without it.');
  });
});

describe('Agent Hub tasks', () => {
  const withTask = (t: ChatTask) => {
    const env = setup({ conversations: [conversation()], tasks: [t] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    env.setStored([message({ id: 'u1', content: 'Add a health endpoint' }), message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Understood: a health endpoint.', taskId: 't1' })]);
    return env;
  };

  // 2026-12-09: pinned over the chat, the card slid across the messages under it.
  it('shows the task card in the chat after the talk that made it, not pinned over it', async () => {
    const { hub } = withTask(task());
    await hub.show('p1', 'Demo');
    const card = hub.el.querySelector('.hub-task')!;
    expect(card.parentElement?.classList.contains('hub-messages')).toBe(true);
    const reply = hub.el.querySelector('[data-message-id="r1"]')!;
    expect(reply.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    hub.hide();
  });

  it('shows the exact teammate wait and offers stop rather than a broken work-item retry', async () => {
    const why = 'Planning waits for Elara to be activated in this project.';
    const { hub } = withTask(task({status: 'awaiting_unblock', question: {kind: 'unblock', waitingForAgentId: 'elara', text: why, why, workItemId: 't1', title: 'Plan', speaker: 'Orion', choices: [], serious: false}}));
    await hub.show('p1', 'Demo');
    const card = hub.el.querySelector('.hub-task')!;
    expect(card.textContent).toContain(why);
    expect([...card.querySelectorAll('button')].some(b => b.textContent?.includes(m.hub_task_unblock_retry()))).toBe(false);
    hub.hide();
  });

  it('pins the task at the top and asks how to carry it through, the composer\'s level first', async () => {
    const { hub, client } = withTask(task());
    await hub.show('p1', 'Demo');
    const card = hub.el.querySelector('.hub-task')!;
    expect(card.querySelector('.hub-task__title')?.textContent).toBe('Add a health endpoint');
    expect(card.querySelector('.hub-task__status')?.textContent).toBe('Your choice');
    expect(card.querySelector('.hub-task__desc')?.textContent?.trim()).toBe('GET /health returns 200');
    expect(card.querySelector('.hub-task__question')?.textContent).toBe('How should I carry it through?');
    const answers = [...card.querySelectorAll<HTMLButtonElement>('.hub-task__go')];
    expect(answers.map((b) => b.textContent)).toEqual(['Auto', 'Autonomous', 'Approval', 'Cancel task']);
    expect(answers[0]!.classList.contains('hub-task__go--recommended')).toBe(true);
    expect(answers[0]!.getAttribute('aria-label')).toBe('Auto (recommended)');
    expect([...answers[0]!.querySelectorAll('i')].map((i) => i.className)).toEqual(['bx bx-star']);
    expect(answers[1]!.title).toContain('without asking');
    button(card, 'Autonomous').click();
    await tick();
    expect(client.chooseTask).toHaveBeenCalledWith('t1', 'autonomous');
    await tick();
    expect(hub.el.querySelector('.hub-task__status')?.textContent).toBe('Planning views');
  });

  // 2026-12-18: the first answer of a lead's own question for the owner wore the star though the lead had recommended none.
  it.each([[true, 1], [false, 0]])('stars an answer to the lead\'s own question for the owner only when the lead would take it (%s)', async (picked, stars) => {
    const question = { kind: 'unblock' as const, stopReason: 'owner_decision' as const, text: 'stuck', workItemId: 'w1', title: 'Terms page', speaker: 'Orion', serious: true, why: 'Which notice period goes into the terms?',
      choices: [{ label: '24 hours', instruction: '24 hours', ...(picked ? { recommended: true as const } : {}) }, { label: '48 hours', instruction: '48 hours' }] };
    const { hub } = withTask(task({ status: 'awaiting_unblock', path: 'chat', workItemIds: ['w1'], question }));
    await hub.show('p1', 'Demo');
    const answers = [...hub.el.querySelectorAll<HTMLButtonElement>('.hub-task .hub-task__go')];
    expect(answers.filter((b) => b.classList.contains('hub-task__go--recommended'))).toHaveLength(stars);
    if (picked) expect(answers[0]!.classList.contains('hub-task__go--recommended')).toBe(true);
    // Unpicked, the first answer is drawn as the others: the filled button would read as a recommendation too.
    expect(answers[0]!.classList.contains('hub-task__go--plain')).toBe(!picked);
    hub.hide();
  });

  it('asks at a stuck work item with the speaker\'s ways forward, recommended first, and a stop', async () => {
    const question = {
      kind: 'unblock' as const, recovery: { runId: 'r1', workItemId: 'w1', attemptId: 'a1', caseKey: 'a'.repeat(64), inputHash: 'b'.repeat(64), operationGeneration: 3 }, text: 'stuck', workItemId: 'w1', title: 'Startup guard', speaker: 'Orion', serious: true, why: 'Backfilling rewrites old rows',
      choices: [{ label: 'Skip old rows', instruction: 'Skip the check for old rows', cost: 'A day of work' }, { label: 'Backfill old rows', instruction: 'Compute them once' }],
    };
    const { hub, client } = withTask(task({ status: 'awaiting_unblock', path: 'chat', workItemIds: ['w1'], question }));
    await hub.show('p1', 'Demo');
    const card = hub.el.querySelector('.hub-task')!;
    expect(card.querySelector('.hub-task__status')?.textContent).toBe('Waiting for you');
    expect(card.querySelector('.hub-next-steps')?.getAttribute('aria-label')).toBe('Next steps');
    expect(card.querySelector('.hub-task__actions--stuck .hub-task__question')?.textContent).toBe('“Startup guard” is stuck. How should it go on?');
    expect(card.querySelector('.hub-task__why')?.textContent).toBe('Why I ask: Backfilling rewrites old rows');
    const answers = [...card.querySelectorAll<HTMLButtonElement>('.hub-task__go')];
    expect(answers.map((b) => b.querySelector('.hub-task__go-label')?.textContent ?? b.textContent)).toEqual(['Skip old rows', 'Backfill old rows', 'Stop this task']);
    expect(answers[0]!.classList.contains('hub-task__go--recommended')).toBe(true);
    expect(answers[1]!.title).toBe('Compute them once');
    // Without its own reason a way forward shows what it costs inside its button (lead-decides-by-level design §6).
    expect(answers[0]!.querySelector('.hub-task__reason')?.textContent).toBe(question.choices[0]!.cost);
    expect([...card.querySelectorAll('.hub-task__go .hub-task__reason')].map((p) => p.textContent)).toEqual([question.choices[0]!.cost]);
    button(card, 'Backfill old rows').click();
    await tick();
    expect(client.unblockTask).toHaveBeenCalledWith('t1', 1, question.recovery);
  });

  it.each(['absent', 'pending', 'accepted'] as const)('offers the required teammate activation as the next step with an %s proposal', async proposalState => {
    const question = { kind: 'unblock' as const, waitingForAgentId: 'a3', text: 'Activate Old to continue planning.', workItemId: 't1', title: 'Plan intake', speaker: 'Orion', serious: false, why: 'Activate Old to continue planning.', choices: [] };
    const { hub, client, setStored } = withTask(task({ status: 'awaiting_unblock', question }));
    const activateProjectAgents = vi.fn(async () => []);
    const reply = message({ id: 'r1', role: 'assistant', content: 'Planning needs Old.', taskId: 't1', ...(proposalState === 'absent' ? {} : {
      agentProposal: { kind: 'agent', name: 'Old', gender: null, role: 'Retired', provider: 'codex', preferredModel: null, persona: {}, skills: [], mcp: [], activate: { agentId: 'a3', framework: 'Vue' }, agentId: proposalState === 'accepted' ? 'a3' : null, dismissed: false },
    }) });
    setStored([message({ id: 'u1', content: 'Plan intake.' }), reply]);
    const activateAgentFromProposal = vi.fn(async () => ({ message: reply, agent: team[2]! }));
    Object.assign(client, { activateProjectAgents, activateAgentFromProposal });
    await hub.show('p1', 'Demo');
    const card = hub.el.querySelector('.hub-next-steps')!;
    const start = button(card, 'Enable Old and continue planning');
    expect(start).toBeDefined();
    start.click(); await tick();
    if (proposalState === 'pending') {
      expect(activateAgentFromProposal).toHaveBeenCalledExactlyOnceWith('r1');
      expect(activateProjectAgents).not.toHaveBeenCalled();
    } else {
      expect(activateProjectAgents).toHaveBeenCalledExactlyOnceWith('p1', ['a3']);
      expect(activateAgentFromProposal).not.toHaveBeenCalled();
    }
    expect(client.unblockTask).not.toHaveBeenCalled();
    expect(client.planChatNextStep).not.toHaveBeenCalled();
    hub.hide();
  });

  it.each([
    ['en', 'The task is stuck. How should it go on?'],
    ['hu', 'A feladat elakadt. Hogyan menjen tovább?'],
    ['de', 'Die Aufgabe steckt fest. Wie soll es weitergehen?'],
  ])('avoids repeating the visible task title in the recovery question in %s', async (locale, expected) => {
    localStorage.setItem('orqestria.locale', locale);
    const title = 'Startup guard';
    const question = { kind: 'unblock' as const, text: 'stuck', workItemId: 'w1', title, speaker: 'Cortex', serious: false, why: null, choices: [] };
    const { hub } = withTask(task({ title, status: 'awaiting_unblock', question }));
    await hub.show('p1', 'Demo');
    const card = hub.el.querySelector('.hub-task')!;
    expect(card.querySelector('.hub-task__title')?.textContent).toBe(title);
    expect(card.querySelector('.hub-task__question')?.textContent).toBe(expected);
  });

  it('offers to try again and to stop at a stuck work item without ways forward', async () => {
    const question = { kind: 'unblock' as const, text: 'stuck', workItemId: 'w1', title: 'Startup guard', speaker: 'Cortex', serious: false, why: null, choices: [] };
    const { hub, client } = withTask(task({ status: 'awaiting_unblock', path: 'chat', workItemIds: ['w1'], question }));
    await hub.show('p1', 'Demo');
    const card = hub.el.querySelector('.hub-task')!;
    expect([...card.querySelectorAll('.hub-task__go')].map((b) => b.textContent)).toEqual(['Try again', 'Stop this task']);
    expect(card.querySelector('.hub-task__why')).toBeNull();
    button(card, 'Stop this task').click();
    await tick();
    expect(client.unblockTask).toHaveBeenCalledWith('t1', 'stop', undefined);
  });


it('uses the task decision path before leaves exist and never links a null work item', async () => {
  const question = { kind: 'unblock' as const, text: 'Planning allowance exhausted', workItemId: null, resumePlanning: 'specifying' as const, title: 'Plan profile', speaker: 'Orion', serious: true, why: null, choices: [], machineReason: { kind: 'budget_used' as const, max: 1 } };
  const { hub, client } = withTask(task({ status: 'awaiting_unblock', workItemIds: [], question }));
  await hub.show('p1', 'Demo');
  const card = hub.el.querySelector('.hub-task')!;
  expect(card.querySelector('.hub-task__item')).toBeNull();
  button(card, 'Continue with a new run budget').click(); await tick();
  expect(client.unblockTask).toHaveBeenCalledWith('t1', 'more_runs', undefined);
});

  it('offers continuation with a new budget when the work item used up its budget', async () => {
    const question = { kind: 'unblock' as const, text: 'stuck', workItemId: 'w1', title: 'Startup guard', speaker: 'Cortex', serious: true, why: 'Execution budget of 40 agent runs is used up', choices: [], machineReason: { kind: 'budget_used' as const, max: 40 } };
    const { hub, client } = withTask(task({ status: 'awaiting_unblock', path: 'chat', workItemIds: ['w1'], question }));
    await hub.show('p1', 'Demo');
    const card = hub.el.querySelector('.hub-task')!;
    expect([...card.querySelectorAll('.hub-task__go')].map((b) => b.textContent)).toEqual(['Continue with a new run budget', 'Stop this task']);
    expect(card.querySelector('.hub-task__why')?.textContent).toBe('Why I ask: Execution budget of 40 agent runs is used up');
    button(card, 'Continue with a new run budget').click();
    await tick();
    expect(client.unblockTask).toHaveBeenCalledWith('t1', 'more_runs', undefined);
  });

  it('starts task cards collapsed and lets the user expand and collapse them', async () => {
    const { hub } = withTask(task({ status: 'running', path: 'chat' }));
    await hub.show('p1', 'Demo');
    const card = () => hub.el.querySelector('.hub-task')!;
    const toggle = () => card().querySelector<HTMLButtonElement>('[aria-expanded]')!;
    expect(card().classList.contains('is-collapsed')).toBe(true);
    expect(card().querySelector('.hub-task__label')?.textContent).toBe('Task');
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    toggle().click();
    expect(card().classList.contains('is-collapsed')).toBe(false);
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    toggle().click();
    expect(card().classList.contains('is-collapsed')).toBe(true);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
  });

  it('shows the specification, who does what, the work items and the start question', async () => {
    const spec = {
      title: 'Health and readiness', description: 'Two endpoints for the load balancer.', acceptance: ['GET /health returns 200', 'GET /ready returns 200 when ready'],
      lead: null, reviewers: [], dependsOn: [], askBeforeStart: true, askBeforeMerge: false, reason: 'It changes the public API.',
      subtasks: [
        { title: 'Health', description: '', acceptance: [], lead: { agent: 'Cortex', provider: 'codex', model: 'gpt-6-sol', effort: 'high' }, reviewers: [{ agent: 'Maya' }], dependsOn: [] },
        { title: 'Readiness', description: '', acceptance: [], lead: { agent: 'Leo', provider: 'codex', model: 'astra', effort: 'high' }, reviewers: [{ agent: 'Maya' }], dependsOn: [0] },
      ],
    };
    const { hub, client, opened } = withTask(task({ status: 'awaiting_start', path: 'board', spec, workItemIds: ['e1', 'w1', 'w2'], question: { kind: 'start', text: 'It changes the public API.' } }));
    await hub.show('p1', 'Demo');
    const card = hub.el.querySelector('.hub-task')!;
    expect([...card.querySelectorAll('.hub-task__criteria li')].map((li) => li.textContent)).toEqual(['GET /health returns 200', 'GET /ready returns 200 when ready']);
    expect([...card.querySelectorAll('.hub-task__subtasks > li > strong')].map((x) => x.textContent)).toEqual(['Health', 'Readiness']);
    expect(card.querySelector('.hub-task__person')?.textContent).toBe('CortexCodex CLI · gpt-6-sol · High');
    // A family reads as people pick it.
    expect([...card.querySelectorAll('.hub-task__person small')].map((p) => p.textContent)).toContain('Codex CLI · GPT Astra (latest) · High');
    expect([...card.querySelectorAll('.hub-task__item')].map((b) => b.textContent)).toEqual(['Epic: Health and readiness', 'Health', 'Readiness']);
    button(card, 'Readiness').click();
    expect(opened).toEqual(['w2']);
    expect(card.querySelector('.hub-task__question')?.textContent).toBe('It changes the public API.');
    button(card, 'Start now').click();
    await tick();
    expect(client.answerTask).toHaveBeenCalledWith('t1', 'yes');
  });

  describe('owner questions arrive with a reason inside each option button (lead-decides-by-level design §6)', () => {
    const recovery = { runId: 'r1', workItemId: 'w1', attemptId: 'a1', caseKey: 'a'.repeat(64), inputHash: 'b'.repeat(64), operationGeneration: 3 };
    const reasons = (card: Element) => [...card.querySelectorAll('.hub-task__go .hub-task__reason')].map((p) => p.textContent);

    it('stuck card shows each choice\'s reason and what happens if undecided', async () => {
      const question = { kind: 'unblock' as const, recovery, text: 'stuck', workItemId: 'w1', title: 'Startup guard', speaker: 'Orion', serious: false, why: null, ifUndecided: 'The guard stays off.',
        choices: [{ label: 'Skip old rows', instruction: 'Skip the check for old rows', reason: 'Fast, old rows stay unchecked' }, { label: 'Backfill', instruction: 'Compute them once', cost: 'A day of work' }, { label: 'Ask the team', instruction: 'Ask Maya', reason: 'Slower, safest' }] };
      const { hub } = withTask(task({ status: 'awaiting_unblock', path: 'chat', workItemIds: ['w1'], question }));
      await hub.show('p1', 'Demo');
      const card = hub.el.querySelector('.hub-task')!;
      expect(reasons(card)).toEqual(['Fast, old rows stay unchecked', 'A day of work', 'Slower, safest']);
      expect(card.querySelector('.hub-task__if-undecided')?.textContent).toBe(m.hub_task_if_undecided({ text: 'The guard stays off.' }));
      expect(card.querySelector('.hub-task__go')!.classList.contains('hub-task__go--recommended')).toBe(true);
      expect(card.textContent).not.toContain('Skip the check for old rows');
    });

    it('an owner decision reads as a decision for the person, its question as the lead wrote it', async () => {
      const question = { kind: 'unblock' as const, recovery, text: 'stuck', workItemId: 'w1', title: 'Platform game', speaker: 'Orion', serious: true, ownerField: 'legal' as const, stopReason: 'owner_decision' as const,
        why: 'May the game use the free pixel art pack? It costs nothing and needs no credit line.',
        choices: [{ label: 'Yes, use the free pack', instruction: 'x', reason: 'The team adds it and goes on' }, { label: 'No, our own drawings', instruction: 'y', reason: 'Simpler art, a little slower' }] };
      const { hub } = withTask(task({ status: 'awaiting_unblock', path: 'chat', workItemIds: ['w1'], question }));
      await hub.show('p1', 'Demo');
      const card = hub.el.querySelector('.hub-task')!;
      expect(card.querySelector('.hub-task__question')?.textContent).toBe(m.hub_task_question_decision());
      expect(card.querySelector('.hub-task__why')?.textContent).toBe(question.why);
      expect(reasons(card)).toEqual(['The team adds it and goes on', 'Simpler art, a little slower']);
    });

    it('start card shows a reason under both buttons', async () => {
      const { hub } = withTask(task({ status: 'awaiting_start', path: 'chat', question: { kind: 'start', text: 'Delete the legacy rows from the live database', reason: 'It deletes live data' } }));
      await hub.show('p1', 'Demo');
      expect(reasons(hub.el.querySelector('.hub-task')!)).toEqual(['It deletes live data', m.hub_task_start_no_reason()]);
    });

    it('merge card shows a reason under both buttons', async () => {
      const { hub } = withTask(task({ status: 'awaiting_merge', question: { kind: 'merge', text: 'All done and reviewed. Merge it into main?' } }));
      await hub.show('p1', 'Demo');
      expect(reasons(hub.el.querySelector('.hub-task')!)).toEqual([m.hub_task_merge_yes_reason(), m.hub_task_merge_no_reason()]);
    });

    it('business check keeps the lead\'s summary as its one reason, never repeated under the buttons', async () => {
      const question = { kind: 'unblock' as const, recovery, text: 'check', workItemId: 'w1', title: 'Startup guard', speaker: 'Orion', serious: true, why: 'The agreed outcomes are met', businessCheck: true as const,
        choices: [{ label: 'yes', instruction: 'yes' }, { label: 'no', instruction: 'no' }] };
      const { hub } = withTask(task({ status: 'awaiting_unblock', path: 'chat', workItemIds: ['w1'], question }));
      await hub.show('p1', 'Demo');
      const card = hub.el.querySelector('.hub-task')!;
      expect(card.querySelector('.hub-task__why')?.textContent).toBe(m.hub_task_unblock_serious({ why: 'The agreed outcomes are met' }));
      expect(reasons(card)).toEqual([]);
    });
  });

  it('closes the card with X, and keeps a waiting question at the end of the chat', async () => {
    const { hub, client } = withTask(task({ status: 'awaiting_merge', question: { kind: 'merge', text: 'All done and reviewed. Merge it into main?' } }));
    await hub.show('p1', 'Demo');
    (hub.el.querySelector('.hub-task__btn--close') as HTMLButtonElement).click();
    await tick();
    expect(client.dismissTask).toHaveBeenCalledWith('t1');
    const inline = hub.el.querySelector('.hub-task--inline')!;
    expect(inline.querySelector('.hub-task__question')?.textContent).toBe('All done and reviewed. Merge it into main?');
    expect(button(inline, 'Merge')).toBeTruthy();
  });

  it('cancels the whole task while the planning views come in, once the person confirms', async () => {
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal('confirm', confirm);
    try {
      const { hub, client } = withTask(task({ status: 'consulting', path: 'chat' }));
      await hub.show('p1', 'Demo');
      // The closed card is its title only: the cancel waits in the opened one.
      expect(button(hub.el, 'Cancel task')).toBeUndefined();
      hub.el.querySelector<HTMLButtonElement>('.hub-task__btn[aria-expanded="false"]')!.click();
      button(hub.el.querySelector('.hub-task')!, 'Cancel task').click();
      await tick();
      expect(confirm).toHaveBeenCalledWith('Cancel "Add a health endpoint"? The task stops here and its work does not start.');
      expect(client.cancelTask).not.toHaveBeenCalled();
      await tick(); await tick();
      button(hub.el.querySelector('.hub-task')!, 'Cancel task').click();
      await tick();
      expect(client.cancelTask).toHaveBeenCalledWith('t1');
      await tick(); await tick();
      expect(hub.el.querySelector('.hub-task__status')?.textContent).toBe('Cancelled');
      expect(button(hub.el, 'Cancel task')).toBeUndefined();
      hub.hide();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('offers the cancel next to the choice and the start question, and not once the work has started', async () => {
    const offered = async (t: ChatTask) => {
      document.body.replaceChildren();
      const { hub } = withTask(t);
      await hub.show('p1', 'Demo');
      hub.el.querySelector<HTMLButtonElement>('.hub-task__btn[aria-expanded="false"]')?.click();
      const labels = [...hub.el.querySelectorAll('.hub-task .hub-task__go')].map((b) => b.textContent?.trim());
      hub.hide();
      return labels;
    };
    expect((await offered(task())).at(-1)).toBe('Cancel task');
    expect(await offered(task({ status: 'specifying', path: 'board' }))).toEqual(['Cancel task']);
    // While the agents plan, the lone cancel is a quiet row, not a next step.
    document.body.replaceChildren();
    const planning = withTask(task({ status: 'consulting', path: 'chat' }));
    await planning.hub.show('p1', 'Demo');
    planning.hub.el.querySelector<HTMLButtonElement>('.hub-task__btn[aria-expanded="false"]')!.click();
    expect(planning.hub.el.querySelector('.hub-task .hub-next-steps')).toBeNull();
    expect(planning.hub.el.querySelector('.hub-task__actions--quiet')).not.toBeNull();
    planning.hub.hide();
    expect((await offered(task({ status: 'awaiting_start', path: 'board', question: { kind: 'start', text: 'Start the work now?' } }))).slice(-1)).toEqual(['Cancel task']);
    expect(await offered(task({ status: 'running', path: 'board' }))).not.toContain('Cancel task');
    expect(await offered(task({ status: 'awaiting_merge', question: { kind: 'merge', text: 'Merge it into main?' } }))).not.toContain('Cancel task');
  });

  it('asks the merge question in the language picked on the System page', async () => {
    const merge = { kind: 'merge' as const, text: 'All done and reviewed. Merge it into develop?', branch: 'develop' };
    localStorage.setItem('orqestria.locale', 'hu');
    const { hub } = withTask(task({ status: 'awaiting_merge', question: merge }));
    await hub.show('p1', 'Demo');
    const card = hub.el.querySelector('.hub-task')!;
    expect(card.querySelector('.hub-task__question')?.textContent).toBe('Minden kész, a review is megvolt. Mehet a merge ide: develop?');
    expect(button(card, 'Merge')).toBeTruthy();
    expect(button(card, 'Most nem')).toBeTruthy();
    localStorage.setItem('orqestria.locale', 'de');
    expect(questionText(merge)).toBe('Alles erledigt und geprüft. In develop mergen?');
    localStorage.setItem('orqestria.locale', 'en');
    expect(questionText(merge)).toBe('All done and reviewed. Merge it into develop?');
  });

  it.each(['en', 'hu', 'de'])('renders stored completion reasons in the current %s locale', async (locale) => {
    localStorage.setItem('orqestria.locale', locale);
    const { hub } = withTask(task({ status: 'awaiting_unblock', question: {
      kind: 'unblock', text: 'Completion needs evidence', title: 'Health', workItemId: 'w1', speaker: 'Cortex',
      choices: [], serious: true, why: 'Stored English reason', machineReason: { kind: 'completion_evidence', title: 'Health' },
    } }));
    await hub.show('p1', 'Demo');
    expect(hub.el.querySelector('.hub-task__why')?.textContent).toBe(m.hub_task_unblock_serious({ why: m.srv_chat_completion_evidence({ title: 'Health' }) }));
  });

  it.each(['en', 'hu', 'de'])('renders a host-generated owner question in the current %s locale', locale => {
    localStorage.setItem('orqestria.locale', locale);
    expect(unblockReasonText({ kind: 'unblock', title: 'Export', text: '', speaker: 'Lead', workItemId: 'w1', choices: [], serious: true,
      why: 'Stored English owner reason', hostReason: { kind: 'owner_decision', reason: 'direction' } }))
      .toBe(m.srv_chat_recovery_risky_choice({ kind: m.srv_chat_risk_direction() }));
  });

  it.each(['en', 'hu', 'de'])('renders a refused way forward and an unverified scope in the current %s locale', locale => {
    localStorage.setItem('orqestria.locale', locale);
    const question = { kind: 'unblock' as const, title: 'Repair', text: '', speaker: 'Lead', workItemId: 'w1', choices: [], serious: true, why: 'Stored English reason' };
    expect(unblockReasonText({ ...question, hostReason: { kind: 'level2_refused', refusal: 'owner' } }))
      .toBe(m.srv_chat_recovery_level2_refused({ reason: m.srv_chat_recovery_level2_reason_owner() }));
    expect(unblockReasonText({ ...question, hostReason: { kind: 'scope_unverified' } })).toBe(m.srv_chat_recovery_scope_unverified());
  });

  it.each(['en', 'hu', 'de'])('resolves every known task reason in %s and preserves model prose', (locale) => {
    localStorage.setItem('orqestria.locale', locale);
    const question: UnblockQuestion = { kind: 'unblock', text: '', title: 'Health', workItemId: 'w1', speaker: 'Cortex', choices: [], serious: true, why: 'The model explains the specific tradeoff.' };
    const reasons: Array<[TaskMachineReason, () => string]> = [
      [{ kind: 'completion_missing' }, () => m.srv_chat_completion_missing()],
      [{ kind: 'completion_handoff' }, () => m.srv_chat_completion_handoff()],
      [{ kind: 'completion_merge' }, () => m.srv_chat_completion_merge()],
      [{ kind: 'completion_cleanup', title: 'Health' }, () => m.srv_chat_completion_cleanup({ title: 'Health' })],
      [{ kind: 'planning_unknown' }, () => m.srv_chat_recovery_planning_unknown()],
      [{ kind: 'completion_run', title: 'Health' }, () => m.srv_chat_completion_run({ title: 'Health' })],
      [{ kind: 'completion_requirements', title: 'Health' }, () => m.srv_chat_completion_requirements({ title: 'Health' })],
      [{ kind: 'completion_evidence', title: 'Health' }, () => m.srv_chat_completion_evidence({ title: 'Health' })],
      [{ kind: 'completion_preview', title: 'Health' }, () => m.srv_chat_completion_preview({ title: 'Health' })],
      [{ kind: 'dynamic_business', missing: ['The flow is walked end to end'] }, () => m.srv_dynamic_hub_business_missing({ outcomes: 'The flow is walked end to end' })],
    ];
    for (const [machineReason, expected] of reasons) expect(unblockReasonText({ ...question, machineReason })).toBe(expected());
    expect(unblockReasonText(question)).toBe(question.why);
  });

  it('says why a task failed in the page language, and an older failure as it was stored', async () => {
    localStorage.setItem('orqestria.locale', 'de');
    const failed = task({ status: 'failed', error: 'Not merged into main: "API": conflict', failure: { kind: 'merge_failed', branch: 'main', problems: [{ title: 'API', state: 'conflict' }] } });
    const { hub } = withTask(failed);
    await hub.show('p1', 'Demo');
    expect(hub.el.querySelector('.hub-task__error')?.textContent).toBe('Nicht in main gemergt: „API“: Konflikt');

    const older = withTask(task({ status: 'failed', error: 'The work items could not be created: board is full' }));
    await older.hub.show('p1', 'Demo');
    expect(older.hub.el.querySelector('.hub-task__error')?.textContent).toBe('The work items could not be created: board is full');
  });

  it('says the start question in the page language, and keeps the speaker’s reason and older questions as stored', () => {
    localStorage.setItem('orqestria.locale', 'de');
    expect(questionText({ kind: 'start', text: 'Start the work now?', reason: null })).toBe('Die Arbeit jetzt starten?');
    localStorage.setItem('orqestria.locale', 'hu');
    expect(questionText({ kind: 'start', text: 'Start the work now?', reason: null })).toBe('Indulhat most a munka?');
    expect(questionText({ kind: 'start', text: 'It changes the public API.', reason: 'It changes the public API.' })).toBe('It changes the public API.');
    // Stored before questions had their fields: the English they were stored with.
    expect(questionText({ kind: 'start', text: 'Start the work now?' })).toBe('Start the work now?');
    expect(questionText({ kind: 'merge', text: 'All done and reviewed. Merge it into main?' })).toBe('All done and reviewed. Merge it into main?');
  });

  it('collapses system notes and lets the reader expand and collapse the full text', async () => {
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(240);
    const env = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    const content = 'A detailed status update. '.repeat(50);
    env.setStored([message({ id: 'n1', kind: 'note', role: 'assistant', content })]);
    await env.hub.show('p1', 'Demo');
    await vi.waitFor(() => expect(env.hub.el.querySelector('.hub-note__toggle')).not.toBeNull());
    const toggle = env.hub.el.querySelector<HTMLButtonElement>('.hub-note__toggle')!;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.querySelector('.hub-note__text')?.textContent).toBe(content);
    toggle.click();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    toggle.click();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    height.mockRestore();
  });

  it('shows task notes as lines between the messages', async () => {
    const env = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    env.setStored([message({ id: 'u1', content: 'Go' }), message({ id: 'n1', role: 'assistant', author: 'Orqestria', kind: 'note', content: '▶ "Health" started: Leo leads, Maya reviews.' })]);
    await env.hub.show('p1', 'Demo');
    expect(env.hub.el.querySelector('.hub-note')?.textContent).toBe('▶ "Health" started: Leo leads, Maya reviews.');
    expect(env.hub.el.querySelector('.hub-note button, .hub-note [aria-expanded]')).toBeNull();
    expect(env.hub.el.querySelector('.hub-note .bx-chevron-down')).toBeNull();
  });

  it('gathers a run of task notes in one card and folds the older runs', async () => {
    const env = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    const note = (id: string, content: string, extra: Partial<ChatMessage> = {}) => message({ id, role: 'assistant', author: 'Orqestria', kind: 'note', content, ...extra });
    env.setStored([
      note('n1', '▶ "Health" started.'),
      note('n2', 'Tests of "Health" passed (npm test).'),
      message({ id: 'u1', content: 'Go on' }),
      note('n3', '✓ "Health" is done.'),
      message({ id: 'u2', content: 'And the export?' }),
      note('n4', '▶ "Export" started.'),
      note('n5', '', { note: { kind: 'blocked', title: 'Export', reason: 'Which format?', block: { code: 'lead_question', agent: 'Orion', question: 'Which format?', class: 'owner' } } }),
    ]);
    await env.hub.show('p1', 'Demo');
    const groups = [...env.hub.el.querySelectorAll<HTMLElement>('.hub-note-group')];
    expect(groups).toHaveLength(3);
    const head = groups[0]!.querySelector<HTMLButtonElement>('.hub-note-group__head')!;
    expect(head.textContent).toBe(m.hub_note_group({ count: 2 }));
    expect(groups[0]!.querySelectorAll('.hub-note')).toHaveLength(2);
    expect(groups[0]!.classList.contains('is-open')).toBe(false);
    expect(head.getAttribute('aria-expanded')).toBe('false');
    // One note needs no header to fold it.
    expect(groups[1]!.querySelector('.hub-note-group__head')).toBeNull();
    expect(groups[2]!.classList.contains('is-open')).toBe(true);
    expect(groups[2]!.querySelector('[data-message-id="n5"]')!.classList.contains('hub-note--ask')).toBe(true);
    expect(groups[2]!.querySelector('[data-message-id="n4"]')!.classList.contains('hub-note--ask')).toBe(false);
    head.click();
    expect(groups[0]!.classList.contains('is-open')).toBe(true);
    expect(head.getAttribute('aria-expanded')).toBe('true');
  });

  it('shows which allowance let the project lead go on', async () => {
    const env = setup({ conversations: [conversation()], tasks: [task({ status: 'running' })] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    env.setStored([message({ id: 'n1', role: 'assistant', author: 'Orqestria', kind: 'note', taskId: 't1', content: '', note: { kind: 'allowance_used', title: 'Contract', allowance: 'worktree_cleanup', label: 'Clean the build' } })]);
    await env.hub.show('p1', 'Demo');
    expect(env.hub.el.querySelector('.hub-note')!.textContent).toContain(m.hub_allowance_used_note({ title: 'Contract', allowance: m.project_lead_allowance_worktree_cleanup(), label: 'Clean the build' }));
  });

  it('offers to undo a level-2 recovery step from its note, and only that', async () => {
    const env = setup({ conversations: [conversation()], tasks: [task({ status: 'running' })] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    env.setStored([
      message({ id: 'n1', role: 'assistant', author: 'Orqestria', kind: 'note', taskId: 't1', content: '', note: { kind: 'recovery_step', title: 'Contract', level: 2, label: 'Drop the closing sentence', checkpointEventId: 7, undoable: true } }),
      message({ id: 'n2', role: 'assistant', author: 'Orqestria', kind: 'note', taskId: 't1', content: '', note: { kind: 'recovery_step', title: 'Contract', level: 1, label: 'Repair the note', checkpointEventId: null, undoable: false } }),
      message({ id: 'n3', role: 'assistant', author: 'Orqestria', kind: 'note', taskId: 't1', content: '', note: { kind: 'recovery_undone', title: 'Contract' } }),
    ]);
    await env.hub.show('p1', 'Demo');
    const notes = [...env.hub.el.querySelectorAll('.hub-note')];
    expect(notes[0]!.textContent).toContain(m.hub_recovery_step_undoable_note({ title: 'Contract', label: 'Drop the closing sentence' }));
    expect(notes[1]!.textContent).toContain(m.hub_recovery_step_note({ title: 'Contract', label: 'Repair the note' }));
    expect(notes[2]!.textContent).toContain(m.hub_recovery_undone_note({ title: 'Contract' }));
    const buttons = env.hub.el.querySelectorAll<HTMLButtonElement>('.hub-note__undo');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.textContent).toContain(m.hub_recovery_undo());
    buttons[0]!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(env.client.undoRecoveryStep).toHaveBeenCalledWith('t1', 7);
  });

  it('says task notes in the language picked on the System page, and older notes as they were stored', async () => {
    const env = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    localStorage.setItem('orqestria.locale', 'hu');
    env.setStored([
      message({ id: 'n1', role: 'assistant', author: 'Orqestria', kind: 'note', content: '▶ "Health" started: Leo leads, Maya reviews.', note: { kind: 'started', title: 'Health', lead: 'Leo', reviewers: ['Maya'] } }),
      message({
        id: 'n2', role: 'assistant', author: 'Orqestria', kind: 'note', content: '⏸ "Health" is blocked: Tests still fail after 2 fix rounds',
        note: { kind: 'blocked', title: 'Health', reason: 'Tests still fail after 2 fix rounds', block: { code: 'tests_rounds', rounds: 2 } },
      }),
      // Written before notes had a kind: the English it was stored with.
      message({ id: 'n3', role: 'assistant', author: 'Orqestria', kind: 'note', content: '✓ "Health" is done.' }),
    ]);
    await env.hub.show('p1', 'Demo');
    expect([...env.hub.el.querySelectorAll('.hub-note')].map((n) => n.textContent)).toEqual([
      '▶ „Health” elindult, felelős: Leo, reviewer: Maya.',
      '„Health” elakadt: A tesztek 2 javítási kör után is elbuknak',
      '✓ "Health" is done.',
    ]);
  });

  it('shows the screenshots a task note brings, as pictures that open full size', async () => {
    const env = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    const shots = ['1 Settings page (desktop).png', '2 Reports (desktop).png'].map((name, i) => ({
      id: `s${i}`, projectId: 'p1', name, mime: 'image/png', size: 4096, kind: 'image' as const, textChars: 0, createdBy: 'orchestrator', createdAt: '2026-10-19T00:00:00Z',
    }));
    env.setStored([message({ id: 'n1', role: 'assistant', author: 'Orqestria', kind: 'note', content: '📸 Screenshots of "Health": 2 pictures of the running app.', attachments: shots })]);
    await env.hub.show('p1', 'Demo');
    await tick();
    const note = env.hub.el.querySelector('.hub-note--files')!;
    expect(note.firstChild!.textContent).toBe('Screenshots of "Health": 2 pictures of the running app.');
    expect([...note.querySelectorAll('.hub-msg-image')].map((b) => b.getAttribute('aria-label'))).toEqual(['Show 1 Settings page (desktop).png', 'Show 2 Reports (desktop).png']);
    expect((note.querySelector('.hub-msg-image__img') as HTMLImageElement).src).toBe('blob:s0');
  });

  it('shows checked screens, screenshots and Open project in the task review section', async () => {
    let launched = 0;
    const shots = [{
      id: 's0', projectId: 'p1', name: '1 Settings page (desktop).png', mime: 'image/png', size: 4096, kind: 'image' as const, textChars: 0, createdBy: 'orchestrator', createdAt: '2026-10-19T00:00:00Z',
    }];
    const env = setup({
      conversations: [conversation()],
      openLaunchModal: () => { launched += 1; },
      tasks: [task({
        status: 'done',
        path: 'board',
        spec: {
          title: 'Settings revamp', description: 'Revamp settings.', acceptance: ['/settings loads'],
          lead: { agent: 'Leo' }, reviewers: [{ agent: 'Maya' }], dependsOn: [],
          subtasks: [
            { title: 'API route', description: 'Route.', acceptance: [], lead: { agent: 'Leo' }, reviewers: [], dependsOn: [] },
            { title: 'Settings UI', description: 'UI.', acceptance: [], lead: { agent: 'Leo' }, reviewers: [], dependsOn: [0] },
          ],
          askBeforeStart: false, askBeforeMerge: false, reason: '',
        },
        workItemIds: ['w-epic', 'w-1', 'w-2'],
      })],
    });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    env.setStored([
      message({ id: 'n0', role: 'assistant', author: 'Orqestria', kind: 'note', taskId: 't1', content: '✓ "API route" is done.', note: { kind: 'done', title: 'API route' } }),
      message({ id: 'n1', role: 'assistant', author: 'Orqestria', kind: 'note', taskId: 't1', content: '📸 Screenshots of "Settings UI": 1 picture of the running app.', note: { kind: 'screenshots', title: 'Settings UI', count: 1, failed: 0, decision: false, screens: [{ title: 'Settings page', path: '/settings' }] }, attachments: shots }),
    ]);
    await env.hub.show('p1', 'Demo');
    await tick();
    const note = env.hub.el.querySelector('.hub-note--files')!;
    expect(note.querySelector('.hub-note__screen-title')?.textContent).toBe('Settings page');
    expect(note.querySelector('.hub-note__screen-path')?.textContent).toBe('/settings');
    const card = env.hub.el.querySelector('.hub-task')!;
    expect(card.querySelector('.hub-task__subtasks > li')?.classList.contains('is-done')).toBe(true);
    const review = card.querySelector('.hub-task__review')!;
    expect(review.querySelector('.hub-task__screen-title')?.textContent).toBe('Settings page');
    expect(review.querySelector('.hub-task__screen-path')?.textContent).toBe('/settings');
    expect(review.querySelectorAll('.hub-msg-image')).toHaveLength(1);
    const openBtn = review.querySelector<HTMLButtonElement>('.hub-task__open-project')!;
    expect(openBtn.textContent).toContain('Open project');
    openBtn.click();
    expect(launched).toBe(1);
  });

  /** A finished task's hand-off card, as the runtime stores it. */
  const handoff = (over: Partial<TaskHandoff> = {}): TaskHandoff => ({
    kind: 'handoff',
    title: 'Contact form',
    summary: 'A contact form on /contact that mails the message to you.',
    end: { state: 'merged', branch: 'main' },
    live: { state: 'published', url: 'https://shop.vercel.app' },
    steps: ['Empty fields show what is missing', 'A sent form opens /contact/thanks'],
    moreSteps: 2,
    screens: [{ title: 'Contact', path: '/contact' }, { title: 'Thanks', path: '/contact/thanks' }],
    tests: [{ result: 'passed', command: 'npm test' }, { result: 'none', command: null }],
    tryout: { state: 'ok', pictures: 2 },
    reviewers: ['Maya'],
    limits: [{ kind: 'review_notes', count: 2 }, { kind: 'way_forward', title: 'Contact form', choice: 'Leave reCAPTCHA for later' }],
    workItemId: 'w1',
    gitItemId: 'w1',
    commit: 'abcdef1234567890abcdef1234567890abcdef12',
    tokens: 1_234_567,
    people: ['Leo', 'Maya', 'Orion', 'Nova', 'Cortex'],
    ...over,
  });
  const handoffMessage = (note: TaskHandoff, attachments: Attachment[] = []) => message({ id: 'h1', role: 'assistant', author: 'Orqestria', kind: 'note', taskId: 't1', content: `🎁 Ready for you: "${note.title}".`, note, attachments });
  const shot = (i: number): Attachment => ({ id: `s${i}`, projectId: 'p1', name: `${i} Contact (desktop).png`, mime: 'image/png', size: 4096, kind: 'image', textChars: 0, createdBy: 'orchestrator', createdAt: '2026-10-24T00:00:00Z' });

  it('closes a finished task with one hand-off card: what was built, where to open it, how to try it, what was checked', async () => {
    const launched = vi.fn();
    const env = setup({ conversations: [conversation()], tasks: [task({ status: 'done', path: 'chat' })], openLaunchModal: launched });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    env.setStored([handoffMessage(handoff(), [shot(0), shot(1)])]);
    await env.hub.show('p1', 'Demo');
    await tick();
    const card = env.hub.el.querySelector<HTMLElement>('.hub-handoff')!;
    expect(card.dataset.messageId).toBe('h1');
    expect(card.querySelector('.hub-handoff__label')?.textContent).toBe('Ready for you');
    expect(card.querySelector('.hub-handoff__title')?.textContent).toBe('Contact form');
    expect(card.querySelector<HTMLElement>('.hub-handoff__state')).toMatchObject({ textContent: 'Live', dataset: { state: 'live' } });
    expect(card.querySelector('.hub-handoff__summary')?.textContent).toBe('A contact form on /contact that mails the message to you.');

    // Where to open it: the live site, and the project on this computer.
    const live = card.querySelector<HTMLAnchorElement>('.hub-handoff__live')!;
    expect(live).toMatchObject({ href: 'https://shop.vercel.app/', target: '_blank', rel: 'noopener noreferrer' });
    expect(live.textContent).toContain('Open live site');
    card.querySelector<HTMLButtonElement>('.hub-handoff__project')!.click();
    expect(launched).toHaveBeenCalledExactlyOnceWith({ kind: 'main' });

    // The pictures always show; each screen opens on the live site.
    expect(card.querySelectorAll('.hub-handoff__shots .hub-msg-image')).toHaveLength(2);
    const screens = [...card.querySelectorAll<HTMLAnchorElement>('a.hub-handoff__screen')];
    expect(screens.map((a) => [a.textContent, a.href])).toEqual([['Contact/contact', 'https://shop.vercel.app/contact'], ['Thanks/contact/thanks', 'https://shop.vercel.app/contact/thanks']]);

    expect([...card.querySelectorAll('.hub-handoff__steps li')].map((li) => li.textContent)).toEqual(['Empty fields show what is missing', 'A sent form opens /contact/thanks', '+2 more on the task card']);
    expect([...card.querySelectorAll<HTMLElement>('.hub-handoff__checks li')].map((li) => [li.dataset.tone, li.textContent])).toEqual([
      ['ok', 'Tests passed'],
      ['warn', 'Automatic test step did not run: no command detected'],
      ['ok', 'Tried out: the app started, 2 pictures'],
      ['ok', 'Approved by Maya'],
    ]);
    expect([...card.querySelectorAll('.hub-handoff__limits li')].map((li) => li.textContent)).toEqual([
      '2 smaller review findings left open',
      // The card's own title is not repeated on its lines.
      'Went on after a block: Leave reCAPTCHA for later',
    ]);
    expect(card.querySelector<HTMLElement>('.hub-handoff__checked li')!.title).toBe('npm test');

    // The footer: the work item on the board, its commit on the Git page, the tokens, who worked on it.
    card.querySelector<HTMLButtonElement>('.hub-handoff__board')!.click();
    expect(env.opened).toEqual(['w1']);
    const commit = card.querySelector<HTMLAnchorElement>('.hub-handoff__git')!;
    expect(commit.getAttribute('href')).toBe('#/git/commit/abcdef1234567890abcdef1234567890abcdef12');
    expect(commit.textContent).toBe('abcdef1');
    expect(card.querySelector('.hub-handoff__tokens')?.textContent).toBe('1.2M tokens');
    const people = card.querySelector<HTMLElement>('.hub-handoff__people')!;
    expect(people.getAttribute('aria-label')).toBe('Worked on it: Leo, Maya, Orion, Nova, and Cortex');
    expect(people.querySelectorAll('.hub-handoff__avatar')).toHaveLength(3);
    expect(people.querySelector('.hub-handoff__more')?.textContent).toBe('+2');
  });

  it('lists on the card what the quality gates left open when the work went on without a person', async () => {
    const env = setup({ conversations: [conversation()], tasks: [task({ status: 'done', path: 'chat' })], openLaunchModal: () => undefined });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    env.setStored([handoffMessage(handoff({ end: { state: 'not_merged' }, live: null, limits: [
      { kind: 'open_point', title: 'Invoice export', gate: 'review', lines: ['export.ts:12: the VAT total is rounded per line'] },
      { kind: 'open_point', title: 'Invoice export', gate: 'tests', lines: [] },
      { kind: 'open_point', title: 'Invoice export', gate: 'proof', lines: ['A PDF opens for every invoice'] },
    ] }))]);
    await env.hub.show('p1', 'Demo');
    await tick();
    // After the line that says where the work is.
    expect([...env.hub.el.querySelectorAll('.hub-handoff__limits li')].map((li) => li.textContent).slice(-3)).toEqual([
      '“Invoice export” is finished, but these review findings stayed open: export.ts:12: the VAT total is rounded per line',
      '“Invoice export” is finished, but its tests still fail; this stays as an open point.',
      '“Invoice export” is finished, but these criteria have no proof yet: A PDF opens for every invoice',
    ]);
  });

  it('shows on the card what the team decided, what it assumed, what needs the person and what was learned', async () => {
    const env = setup({ conversations: [conversation()], tasks: [task({ status: 'done', path: 'chat' })], openLaunchModal: () => undefined });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    env.setStored([handoffMessage(handoff({
      limits: [],
      decided: [
        { title: 'Contact form', choice: 'Skip old rows', why: 'The brief says speed matters more than old data', assumed: true, by: 'Cortex' },
        { title: 'Contact form', choice: 'Leave reCAPTCHA for later', why: null, assumed: false, by: 'Orion' },
      ],
      learned: 4,
      goalsUnconfirmed: true,
    }))]);
    await env.hub.show('p1', 'Demo');
    await tick();
    const card = env.hub.el.querySelector<HTMLElement>('.hub-handoff')!;
    // An assumption waits for the person, next to the goals; a plain decision folds away.
    const assumed = card.querySelectorAll<HTMLElement>('.hub-handoff__needs-you > li')[1]!;
    expect(assumed.dataset.tone).toBe('warn');
    expect(assumed.textContent).toContain('Skip old rows');
    expect(assumed.textContent).not.toContain('“Contact form”');
    expect(assumed.textContent).toContain('Cortex');
    expect(assumed.querySelector('.hub-handoff__why')?.textContent).toBe('The brief says speed matters more than old data');
    expect(assumed.querySelector('.hub-handoff__by')?.textContent).toBe('Cortexassumed for lack of information');
    const decided = [...card.querySelectorAll<HTMLElement>('.hub-handoff__decided li')];
    expect(decided.map((li) => li.dataset.tone)).toEqual(['ok']);
    expect(decided[0]!.textContent).toContain('Leave reCAPTCHA for later');
    expect(decided[0]!.querySelector('.hub-handoff__why')).toBeNull();
    expect(decided[0]!.querySelector('.hub-handoff__chip')).toBeNull();
    expect(decided[0]!.closest('details')!.open).toBe(false);
    // The goals draft is one click away: open it, or confirm it right on the card.
    const goals = card.querySelector<HTMLElement>('.hub-handoff__needs-you li')!;
    expect(goals.querySelector('.hub-handoff__need-text')?.textContent).toBe('The team drafted the project goals: confirm or change them.');
    expect(goals.querySelector<HTMLAnchorElement>('a.hub-handoff__need-open')?.getAttribute('href')).toBe('#/knowledge/doc/goals1');
    // The draft itself reads on the card, folded: confirming it does not need a trip to Knowledge.
    const text = goals.querySelector<HTMLDetailsElement>('details.hub-handoff__need-goals')!;
    expect(text.open).toBe(false);
    expect(text.querySelector('summary')?.textContent).toBe('Read the goals');
    expect(text.querySelector('li')?.textContent).toBe('Clients find their papers in one place');
    goals.querySelector<HTMLButtonElement>('.hub-handoff__need-confirm')!.click();
    await tick();
    expect(env.client.setProtection).toHaveBeenCalledWith('goals1', true);
    expect(goals.dataset.tone).toBe('ok');
    expect(goals.textContent).toBe('Project goals confirmed.');
    expect(card.querySelector('.hub-handoff__learned li')?.textContent).toBe('4 insights went to the Roadmap as ideas');
    expect(card.querySelector('.hub-handoff__limits')).toBeNull();

    // Nothing decided, learned or to confirm: none of the sections.
    env.setStored([handoffMessage(handoff())]);
    await env.hub.show('p1', 'Demo');
    await tick();
    const plain = env.hub.el.querySelector<HTMLElement>('.hub-handoff')!;
    for (const part of ['decided', 'needs-you', 'learned']) expect(plain.querySelector(`.hub-handoff__${part}`)).toBeNull();
  });

  it('says on the card when the work is not merged or not live yet, and in the page language', async () => {
    const env = setup({ conversations: [conversation()], tasks: [task({ status: 'done', path: 'chat' })], openLaunchModal: () => undefined });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    env.setStored([handoffMessage(handoff({ end: { state: 'not_merged' }, live: null, screens: [], tests: [], tryout: null, reviewers: [], limits: [], commit: null, tokens: null, people: ['Leo'], moreSteps: 0 }))]);
    await env.hub.show('p1', 'Demo');
    await tick();
    let card = env.hub.el.querySelector<HTMLElement>('.hub-handoff')!;
    expect(card.querySelector<HTMLElement>('.hub-handoff__state')).toMatchObject({ textContent: 'Not merged yet', dataset: { state: 'unmerged' } });
    // Not merged: the project on this computer does not have it, and nothing went live.
    expect(card.querySelector('.hub-handoff__project')).toBeNull();
    expect(card.querySelector('.hub-handoff__live')).toBeNull();
    expect(card.querySelector('.hub-handoff__shots')).toBeNull();
    expect(card.querySelector('.hub-handoff__checks')).toBeNull();
    expect([...card.querySelectorAll('.hub-handoff__limits li')].map((li) => li.textContent)).toEqual(['Not merged: the finished work stays on its branches; merge it from the board when you want.']);
    // Without a merge commit, the Git page opens on the development.
    expect(card.querySelector('.hub-handoff__git')?.getAttribute('href')).toBe('#/git/item/w1');
    expect(card.querySelector('.hub-handoff__tokens')).toBeNull();
    expect(card.querySelector('.hub-handoff__more')).toBeNull();

    localStorage.setItem('orqestria.locale', 'hu');
    env.setStored([handoffMessage(handoff({ live: { state: 'pending' } }))]);
    await env.hub.show('p1', 'Demo');
    await tick();
    card = env.hub.el.querySelector<HTMLElement>('.hub-handoff')!;
    expect(card.querySelector('.hub-handoff__label')?.textContent).toBe('Átadás');
    expect(card.querySelector<HTMLElement>('.hub-handoff__state')).toMatchObject({ textContent: 'Élesítés folyamatban', dataset: { state: 'pending' } });
    expect(card.querySelector('.hub-handoff__project')?.textContent).toContain('Projekt megnyitása');
    expect(card.querySelector('.hub-handoff__live')).toBeNull();
    // Not live yet: the screens are named, not linked.
    expect(card.querySelectorAll('a.hub-handoff__screen')).toHaveLength(0);
    expect(card.querySelectorAll('.hub-handoff__screen')).toHaveLength(2);
  });

  /** Pictures an agent made, as the runtime lists them with a message. */
  const madeImages = (...names: string[]) => names.map((name, i) => ({
    id: `g${i}`, projectId: 'p1', name, mime: 'image/png', size: 4096, kind: 'image' as const, textChars: 0, createdBy: 'Leo', createdAt: '2026-10-21T00:00:00Z',
  }));

  it('shows images under an assistant reply', async () => {
    const env = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    env.setStored([
      message({ id: 'u1', content: 'Draw a hero background' }),
      message({ id: 'r1', role: 'assistant', author: 'Leo', agentId: 'a1', content: 'Here are two.', attachments: madeImages('blue-hero-1.png', 'blue-hero-2.png') }),
      message({ id: 'u2', content: 'Thanks' }),
      message({ id: 'r2', role: 'assistant', author: 'Leo', agentId: 'a1', content: 'Glad to help.', attachments: [] }),
    ]);
    await env.hub.show('p1', 'Demo');
    await tick();
    const [drawn, plain] = [...env.hub.el.querySelectorAll('.hub-msg--ai .hub-msg__group')];
    const files = drawn!.querySelector('.hub-reply-files')!;
    expect([...files.querySelectorAll('.hub-msg-image')].map((b) => b.getAttribute('aria-label'))).toEqual(['Show blue-hero-1.png', 'Show blue-hero-2.png']);
    expect((files.querySelector('.hub-msg-image__img') as HTMLImageElement).src).toBe('blob:g0');
    // Below the bubble, in the reply's own group.
    expect(drawn!.querySelector('.hub-bubble')!.compareDocumentPosition(files) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(plain!.querySelector('.hub-msg-image')).toBeNull();
    expect(plain!.querySelector('.hub-reply-files')).toBeNull();
  });

  it('renders the images note', async () => {
    const env = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    env.setStored([message({
      id: 'n1', role: 'assistant', author: 'Orqestria', kind: 'note', content: '🎨 Maya made 2 images for "Health".',
      note: { kind: 'images', title: 'Health', count: 2, agent: 'Maya' }, attachments: madeImages('health-1.png', 'health-2.png'),
    })]);
    await env.hub.show('p1', 'Demo');
    await tick();
    const note = env.hub.el.querySelector('.hub-note--files')!;
    expect(note.firstChild!.textContent).toBe(m.hub_note_images({ count: 2, agent: 'Maya', title: 'Health' }));
    expect([...note.querySelectorAll('.hub-msg-image')].map((b) => b.getAttribute('aria-label'))).toEqual(['Show health-1.png', 'Show health-2.png']);
  });

  it('shows the design directions with their pictures and says which one won', async () => {
    const env = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    const pictures = ['a', 'b'].map((id) => ({ id, projectId: 'p1', name: `${id}.png`, mime: 'image/png', size: 10, kind: 'image' as const, textChars: 0, createdBy: 'x', createdAt: '2026-12-20T10:00:00Z' }));
    const directions = { kind: 'design_directions' as const, title: 'Menu', agent: 'Ida', names: ['Woodcut', 'Market'] };
    env.setStored([
      message({ id: 'n1', role: 'assistant', author: 'Orqestria', kind: 'note', content: 'x', note: { ...directions, winner: null, again: true }, attachments: pictures }),
      message({ id: 'n2', role: 'assistant', author: 'Orqestria', kind: 'note', content: 'x', note: { ...directions, winner: 'Market', again: false }, attachments: pictures }),
    ]);
    await env.hub.show('p1', 'Demo');
    await tick();
    const notes = [...env.hub.el.querySelectorAll('.hub-note--files')];
    expect(notes[0]!.textContent).toContain(m.hub_note_design_directions_again());
    expect(notes[1]!.textContent).toContain(m.hub_note_design_directions_chosen({ winner: 'Market' }));
    expect(notes[1]!.querySelectorAll('.hub-msg-image')).toHaveLength(2);
  });

  it('shows an example an agent found with its page\'s picture', async () => {
    const env = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    env.setStored([message({
      id: 'n1', role: 'assistant', author: 'Orqestria', kind: 'note', content: 'Maya found an example',
      note: { kind: 'design_reference', title: 'Health', agent: 'Maya', reference: 'Ledger view', url: 'https://www.example.com/ledger' }, attachments: madeImages('example.com.jpg'),
    })]);
    await env.hub.show('p1', 'Demo');
    await tick();
    const note = env.hub.el.querySelector('.hub-note--files')!;
    expect(note.firstChild!.textContent).toBe(m.hub_note_design_reference({ agent: 'Maya', title: 'Health', reference: 'Ledger view', site: ' (example.com)' }));
    expect(note.querySelectorAll('.hub-msg-image')).toHaveLength(1);
  });

  it('offers a review\'s insights under their note as Roadmap ideas', async () => {
    const env = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    env.setStored([message({
      id: 'n1', role: 'assistant', author: 'Orqestria', kind: 'note', content: '💡',
      note: { kind: 'review_insights', title: 'Health', count: 1 },
      roadmapIdeas: [{ id: 'r1', projectId: 'p1', anchorItemId: null, title: 'Scrub personal data from logs.', description: '', reason: 'Logs may hold personal data.', status: 'pending', chatMessageId: 'n1', createdBy: 'orchestrator', createdAt: '', decidedBy: null, decidedAt: null, appliedItemId: null }],
    })]);
    await env.hub.show('p1', 'Demo');
    await tick();
    expect(env.hub.el.querySelector('.hub-note')!.textContent).toBe(m.hub_note_review_insights({ title: 'Health', count: 1 }));
    const card = env.hub.el.querySelector('.hub-roadmap-ideas')!;
    expect(card.querySelector('.hub-roadmap-idea__title')!.textContent).toBe('Scrub personal data from logs.');
    expect([...card.querySelectorAll('button')].map((b) => b.textContent)).toEqual([m.hub_roadmap_idea_accept(), m.hub_roadmap_idea_dismiss()]);
  });

  it('restores media requests and accepts an inline connection event without sending a chat message', async () => {
    const env = setup({ conversations: [conversation()], messages: [message({ content: 'Make a video' })] });
    const view = { gemini: { configured: false, testedAt: null }, flow: { enabled: false }, flowMusic: { enabled: false } };
    const media = { projectMedia: vi.fn(async () => view), mediaConnectionRequests: vi.fn(async () => ({ requests: [{ id: 'req1', provider: 'gemini', owner: { type: 'conversation', id: 'c1' }, createdAt: '' }] })) };
    Object.assign(env.client, media);
    localStorage.setItem('orqestria.hub.p1', 'c1');
    await env.hub.show('p1', 'Demo');
    await tick();
    expect(env.hub.el.querySelector('.media-connection-card input[type="password"]')).not.toBeNull();
    expect(media.mediaConnectionRequests).toHaveBeenCalledWith('p1', 'c1');
    expect(isHubEvent('media.connection_requested')).toBe(true);
    env.hub.onEvent({ projectId: 'p1', type: 'media.connection_requested', payload: { owner: { type: 'conversation', id: 'c1' }, provider: 'flow' }, createdAt: '' });
    await tick();
    expect(env.hub.el.querySelectorAll('.media-connection-card')).toHaveLength(2);
    expect(env.client.sendChat).not.toHaveBeenCalled();
  });

  it.each(['documents.delivered', 'documents.attached'])('shows a PDF immediately on %s for the current conversation only', async (type) => {
    const env = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    const question = message({ id: 'u1', content: 'Create a report' });
    const reply = message({ id: 'r1', role: 'assistant', author: 'Cortex', status: 'running', provider: 'claude-code' });
    env.setStored([question, reply]); await env.hub.show('p1', 'Demo');
    env.setStored([question, { ...reply, attachments: [{ id: 'pdf1', projectId: 'p1', name: 'Report.pdf', mime: 'application/pdf', kind: 'pdf', size: 1200, textChars: 42, createdBy: 'Cortex', createdAt: '' }] }]);
    const loads = env.client.chat.mock.calls.length;
    env.hub.onEvent({ projectId: 'p1', type, payload: { conversationId: 'other', messageId: 'x' }, createdAt: '' });
    await new Promise(r => setTimeout(r, 150));
    expect(env.client.chat.mock.calls.length).toBe(loads);
    expect(isHubEvent(type)).toBe(true);
    env.hub.onEvent({ projectId: 'p1', type, payload: { conversationId: 'c1', messageId: 'r1' }, createdAt: '' });
    await new Promise(r => setTimeout(r, 150));
    expect(env.hub.el.querySelector('.hub-msg--ai .hub-reply-files')?.textContent).toContain('Report.pdf');
  });

  it('reloads on images.generated for the open conversation', async () => {
    const env = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    const question = message({ id: 'u1', content: 'Draw a hero background' });
    env.setStored([question, message({ id: 'r1', role: 'assistant', author: 'Cortex', status: 'running', provider: 'claude-code' })]);
    await env.hub.show('p1', 'Demo');
    expect(isHubEvent('images.generated')).toBe(true);
    env.setStored([question, message({ id: 'r1', role: 'assistant', author: 'Cortex', status: 'running', provider: 'claude-code', attachments: madeImages('blue-hero-1.png') })]);
    const loads = env.client.chat.mock.calls.length;

    // Another conversation's images, and a work item's, leave this chat as it is.
    env.hub.onEvent({ projectId: 'p1', type: 'images.generated', payload: { conversationId: 'c2', messageId: 'x1', attachmentIds: ['g9'] }, createdAt: '' });
    env.hub.onEvent({ projectId: 'p1', type: 'images.generated', payload: { workItemId: 'w1', attachmentIds: ['g9'] }, createdAt: '' });
    await new Promise((r) => setTimeout(r, 150));
    expect(env.client.chat.mock.calls.length).toBe(loads);

    // While the reply is still being written, its picture shows under it.
    env.hub.onEvent({ projectId: 'p1', type: 'images.generated', payload: { conversationId: 'c1', messageId: 'r1', attachmentIds: ['g0'] }, createdAt: '' });
    await new Promise((r) => setTimeout(r, 150));
    expect(env.client.chat.mock.calls.length).toBe(loads + 1);
    expect([...env.hub.el.querySelectorAll('.hub-msg--ai .hub-reply-files .hub-msg-image')].map((b) => b.getAttribute('aria-label'))).toEqual(['Show blue-hero-1.png']);
  });

  it('remembers the autonomy level and sends it with every message', async () => {
    const { hub, client } = setup();
    await hub.show('p1', 'Demo');
    // The model drop-up says "Auto" too: the autonomy one is told apart by its title.
    (hub.el.querySelector('[title^="Autonomy"]') as HTMLButtonElement).click();
    expect([...hub.el.querySelectorAll('.hub-menu--autonomy .hub-menu__name')].map((n) => n.textContent)).toEqual(['Auto', 'Autonomous', 'Approval', 'Full team', 'Quick feature']);
    // Each level says what replies may ask, as well as what a task needs approval for.
    expect([...hub.el.querySelectorAll('.hub-menu--autonomy .hub-menu__sub')].map((n) => n.textContent).slice(0, 3)).toEqual([
      'Replies ask you only about choices that cannot easily be undone. Cortex or the agent decides by how critical the work is: risky work asks you before it starts or merges.',
      'Replies decide for you and say what they chose, without asking. Starts the work and merges it when the reviews pass. Work whose checks run out of rounds is finished with its open points listed; it is merged only if it does not make the main branch worse.',
      'Replies ask you about decisions that change what gets built. Asks you before the work starts and before it is merged.',
    ]);
    expect(hub.el.querySelector('[title^="Autonomy"]')!.getAttribute('title')).toBe('Autonomy: what replies may ask you and what needs your approval in a task');
    menuItem(hub.el, 'Approval').click();
    expect(localStorage.getItem('orqestria.hub.autonomy')).toBe('approval');
    const input = hub.el.querySelector('textarea')!;
    input.value = 'Add a health endpoint';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await tick();
    expect(client.sendChat).toHaveBeenCalledWith('p1', expect.objectContaining({ autonomy: 'approval' }));
  });

  it('offers the quick work mode under the autonomy levels, remembers it and sends it with the message', async () => {
    const { hub, client } = setup();
    await hub.show('p1', 'Demo');
    const send = async (text: string) => {
      const input = hub.el.querySelector('textarea')!;
      input.value = text;
      input.dispatchEvent(new Event('input'));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      await tick();
    };
    (hub.el.querySelector('[title^="Autonomy"]') as HTMLButtonElement).click();
    expect([...hub.el.querySelectorAll('.hub-menu--autonomy .hub-menu__title')].map((n) => n.textContent)).toEqual(['Autonomy', 'Work mode']);
    menuItem(hub.el, 'Quick feature').click();
    expect(localStorage.getItem('orqestria.hub.workMode')).toBe('quick');
    expect(hub.el.querySelector('[title^="Autonomy"]')!.textContent).toContain('Quick · Auto');
    await send('Add a health endpoint');
    expect(client.sendChat).toHaveBeenLastCalledWith('p1', expect.objectContaining({ workMode: 'quick', autonomy: 'auto' }));
    (hub.el.querySelector('[title^="Autonomy"]') as HTMLButtonElement).click();
    menuItem(hub.el, 'Full team').click();
    await send('Add a status page');
    expect(client.sendChat).toHaveBeenLastCalledWith('p1', expect.not.objectContaining({ workMode: expect.anything() }));
  });

  it('opens the task settings from the gear, with an explanation for each and the main branch found', async () => {
    const { hub, client } = setup();
    await hub.show('p1', 'Demo');
    (hub.el.querySelector('.hub-input [aria-label="Task settings"]') as HTMLButtonElement).click();
    await tick();
    const dialog = document.querySelector('dialog.hub-settings')!;
    expect([...dialog.querySelectorAll('.board-settings__label')].map((l) => l.textContent)).toEqual(['When you give a task', 'Planning views', 'Review rounds', 'Restarts after errors', 'Reviewer strictness', 'Merge into the main branch']);
    expect([...dialog.querySelectorAll('.board-settings__desc')].every((d) => (d.textContent ?? '').length > 30)).toBe(true);
    expect((dialog.querySelector('.hub-settings__select option') as HTMLOptionElement).textContent).toBe('main (the main branch)');
    button(dialog, 'Go on').click();
    button(dialog, 'Maximalist').click();
    expect(dialog.textContent).toContain('Every finding sends it back');
    (dialog.querySelector('.board-settings__save') as HTMLButtonElement).click();
    await tick();
    expect(client.updateHubSettings).toHaveBeenCalledWith('p1', expect.objectContaining({ onTask: 'go', strictness: 'maximalist', mergeAtEnd: true, mergeBranch: null }));
  });

  it('opens the task settings from the top-right corner too, under the conversations', async () => {
    const { hub } = setup();
    await hub.show('p1', 'Demo');
    expect([...hub.el.querySelectorAll('.hub-float__btn')].map((b) => b.getAttribute('aria-label'))).toEqual(['New chat', 'Conversations', 'Task settings']);
    (hub.el.querySelector('.hub-float [aria-label="Task settings"]') as HTMLButtonElement).click();
    await tick();
    expect(document.querySelector('dialog.hub-settings')).not.toBeNull();
  });
});

describe('@-mentions in the Agent Hub (ContentTrail)', () => {
  const type = (input: HTMLTextAreaElement, text: string) => {
    input.value = text;
    input.setSelectionRange(text.length, text.length);
    input.dispatchEvent(new Event('input'));
  };
  const key = (input: HTMLTextAreaElement, k: string) => input.dispatchEvent(new KeyboardEvent('keydown', { key: k, cancelable: true }));

  it('opens the agent popup on @, moves with the arrows, picks with Enter and closes with Escape', async () => {
    const { hub, client } = setup();
    await hub.show('p1', 'Demo');
    const input = hub.el.querySelector('textarea')!;
    type(input, 'Plan it with @');
    const popup = hub.el.querySelector<HTMLElement>('.hub-mention')!;
    expect(popup.hidden).toBe(false);
    expect([...popup.querySelectorAll('.hub-mention__name')].map((n) => n.textContent)).toEqual(['Leo', 'Maya']);
    type(input, 'Plan it with @Ma');
    expect([...popup.querySelectorAll('.hub-mention__name')].map((n) => n.textContent)).toEqual(['Maya']);
    type(input, 'Plan it with @');
    key(input, 'ArrowDown');
    expect(popup.querySelector('.is-active .hub-mention__name')?.textContent).toBe('Maya');
    key(input, 'Enter');
    expect(input.value).toBe('Plan it with @Maya ');
    expect(popup.hidden).toBe(true);
    expect(client.sendChat).not.toHaveBeenCalled();
    type(input, 'and @');
    key(input, 'Escape');
    expect(popup.hidden).toBe(true);
  });

  it('autocompletes usable skills on slash and sends the selected skill', async () => {
    const { hub, client } = setup();
    await hub.show('p1', 'Demo');
    const input = hub.el.querySelector('textarea')!;
    const popup = hub.el.querySelector<HTMLElement>('.hub-mention')!;
    type(input, '/');
    expect(popup.hidden).toBe(false);
    expect([...popup.querySelectorAll('.hub-mention__name')].map(n => n.textContent)).toEqual(['Release notes', '/learn']);
    expect(popup.getAttribute('aria-label')).toBe(m.hub_skills_title());
    type(input, '/changelog');
    expect(popup.hidden).toBe(false);
    key(input, 'Tab');
    expect(input.value).toBe('/Release notes ');
    expect(popup.hidden).toBe(true);
    expect(hub.el.querySelector('.hub-input__left')?.textContent).toContain('Release notes');
    expect(client.sendChat).not.toHaveBeenCalled();
    key(input, 'Enter');
    await tick();
    expect(client.sendChat).toHaveBeenCalledWith('p1', expect.objectContaining({ skillId: 's1', message: '/Release notes' }));

    type(input, '/lear');
    expect(popup.hidden).toBe(false);
    expect([...popup.querySelectorAll('.hub-mention__name')].map(n => n.textContent)).toEqual(['/learn']);
    key(input, 'Tab');
    expect(input.value).toBe('/learn ');
    type(input, '/learn Always use integer cents in ledger');
    key(input, 'Enter');
    await tick();
    expect(client.sendChat).toHaveBeenLastCalledWith('p1', expect.objectContaining({ learnIntent: true, message: '/learn Always use integer cents in ledger' }));
    hub.hide();
  });

  it('keeps slash completion out of URLs and paths and supports dismissing and mouse selection', async () => {
    const { hub } = setup();
    await hub.show('p1', 'Demo');
    const input = hub.el.querySelector('textarea')!;
    const popup = hub.el.querySelector<HTMLElement>('.hub-mention')!;
    type(input, 'Use /Re');
    expect(popup.hidden).toBe(false);
    key(input, 'Escape');
    expect(popup.hidden).toBe(true);
    for (const text of ['https://example.com/', 'src/', '/unknown', '/Pasted']) {
      type(input, text);
      expect(popup.hidden).toBe(true);
    }
    type(input, 'Use /Re please');
    input.setSelectionRange(7, 7);
    input.dispatchEvent(new Event('click'));
    popup.querySelector('button')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    expect(input.value).toBe('Use /Release notes please');
    hub.hide();
  });

  it('shows mention pills, the guest badge and who brought a guest in', async () => {
    const { hub, setStored, openedAgents } = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    setStored([
      message({ id: 'u1', content: '@Leo can you check this?' }),
      message({ id: 'r1', role: 'assistant', author: 'Leo', agentId: 'a1', provider: 'claude-code', invitedBy: 'person', content: 'Looks fine. @Maya, can you review it? Not `@Maya` in code.' }),
      message({ id: 'r2', role: 'assistant', author: 'Maya', agentId: 'a2', provider: 'codex', invitedBy: 'Leo', content: 'Reviewed.' }),
    ]);
    await hub.show('p1', 'Demo');
    expect(hub.el.querySelector('.hub-msg--user .hub-mention-tag strong')?.textContent).toBe('@Leo');
    const replies = [...hub.el.querySelectorAll('.hub-msg--ai')];
    expect(replies.map((r) => r.querySelector('.hub-msg__meta')?.textContent)).toEqual([
      'Leo · guest, you @-mentioned · Claude Code',
      'Maya · guest, brought in by Leo · Codex CLI',
    ]);
    expect(replies.every((r) => r.querySelector('.hub-guest-badge')?.textContent === '@')).toBe(true);
    // A pill in the reply, but not inside inline code.
    expect(replies[0]!.querySelectorAll('.hub-mention-tag')).toHaveLength(1);
    expect(replies[0]!.querySelector('code')?.textContent).toBe('@Maya');
    (replies[0]!.querySelector('.hub-mention-tag') as HTMLButtonElement).click();
    expect(hub.el.querySelector('textarea')!.value).toBe('');
    expect(openedAgents).toEqual(['a2']);
  });

  it('reads mentions and the typed query like the server', () => {
    const agents = [{ name: 'Leo' }, { name: 'Leonardo' }, { name: 'Maya Lin' }];
    expect(findMentions('@Leonardo and @Leo, then @Maya Lin; not x@Leo', agents).map((m) => m.agent.name)).toEqual(['Leonardo', 'Leo', 'Maya Lin']);
    expect(mentionQuery('Ask @Ma', 7)).toEqual({ start: 4, query: 'Ma' });
    expect(mentionQuery('Ask @Maya Lin', 13)).toEqual({ start: 4, query: 'Maya Lin' });
    expect(mentionQuery('mail x@Leo', 10)).toBeNull();
    expect(mentionQuery('Ask @Leo  ', 10)).toBeNull();
  });
});

describe('recognized agent references in chat', () => {
  async function shown(content: string, agents = team) {
    const env = setup({ conversations: [conversation()], messages: [message({ id: 'r1', role: 'assistant', author: 'Cortex', content })] });
    env.client.team.mockResolvedValue(agents);
    localStorage.setItem('orqestria.hub.p1', 'c1');
    await env.hub.show('p1', 'Demo');
    return env;
  }
  const tags = (hub: AgentHub) => [...hub.el.querySelectorAll<HTMLButtonElement>('.hub-bubble .hub-mention-tag')];
  const names = (hub: AgentHub) => tags(hub).map(tag => tag.querySelector('strong')?.textContent);

  it('opens exact known names and insensitive @mentions with a decorative portrait and bold unchanged text', async () => {
    const { hub, openedAgents } = await shown('Leo and @maya work with Maya. old and Unknown stay plain.',
      team.map(agent => agent.id === 'a1' ? { ...agent, avatarUrl: '/portrait/leo.png' } : agent));
    const input = hub.el.querySelector('textarea')!;
    input.value = 'keep my draft';
    expect(names(hub)).toEqual(['Leo', '@maya', 'Maya']);
    for (const tag of tags(hub)) {
      expect(tag.type).toBe('button');
      expect(tag.tabIndex).toBe(0);
      expect(tag.getAttribute('aria-label')).toBe(m.hub_open_agent_editor({ name: tag === tags(hub)[0] ? 'Leo' : 'Maya' }));
      expect(tag.title).toBe(tag.getAttribute('aria-label'));
      expect(tag.querySelector('.hub-mention-tag__avatar')?.getAttribute('aria-hidden')).toBe('true');
      tag.click();
    }
    expect(tags(hub)[0]!.querySelector('img')?.getAttribute('alt')).toBe('');
    expect(tags(hub)[1]!.querySelector('.hub-mention-tag__avatar')?.textContent).toBe('M');
    tags(hub)[0]!.querySelector('img')!.dispatchEvent(new Event('error'));
    expect(tags(hub)[0]!.querySelector('.hub-mention-tag__avatar')?.textContent).toBe('L');
    expect(openedAgents).toEqual(['a1', 'a2', 'a2']);
    expect(input.value).toBe('keep my draft');
  });

  it('uses whole Unicode words, prefers full names and leaves ambiguous or system names untouched', async () => {
    const agents = [...team,
      { ...team[0]!, id: 'full', name: 'Maya Lin' },
      { ...team[0]!, id: 'unicode', name: 'Ági' },
      { ...team[0]!, id: 'd1', name: 'Echo' },
      { ...team[0]!, id: 'd2', name: 'Echo' },
      { ...team[0]!, id: 'system', name: 'Cortex' }];
    const { hub, openedAgents } = await shown('Maya Lin, Maya, Ági; Leona, éLeo, Leó, Ágika, Echo and @Echo, Cortex and @Cortex, leo and old.', agents);
    expect(names(hub)).toEqual(['Maya Lin', 'Maya', 'Ági']);
    tags(hub)[0]!.click();
    expect(openedAgents).toEqual(['full']);
  });

  it('does not choose arbitrarily between case-variant names or replace part of an ambiguous full name', async () => {
    const agents = [...team,
      { ...team[0]!, id: 'b1', name: 'Bram' },
      { ...team[0]!, id: 'b2', name: 'bram' },
      { ...team[0]!, id: 'm1', name: 'Maya Lin' },
      { ...team[0]!, id: 'm2', name: 'Maya Lin' }];
    const { hub } = await shown('Bram and @bram, Maya Lin and @Maya Lin. Maya remains unique.', agents);
    expect(names(hub)).toEqual(['Maya']);
  });

  it('recognizes names used as ordinary speaker labels', async () => {
    const { hub } = await shown('Leo: implementation. Maya: review.');
    expect(names(hub)).toEqual(['Leo', 'Maya']);
  });

  it('leaves code, links, email addresses, URLs and file paths intact', async () => {
    const content = 'Leo /Leo src/Leo.ts C:\\Leo\\file https://host.test/Leo www.Leo.test Leo@example.com @Leo.example [Leo](https://example.com) `Leo @Maya`\n\n```text\nMaya @Leo\n```\n\n**Maya**';
    const { hub } = await shown(content);
    expect(names(hub)).toEqual(['Leo', 'Maya']);
    expect(hub.el.querySelector('code .hub-mention-tag, pre .hub-mention-tag, a .hub-mention-tag, button button')).toBeNull();
  });

  it('also protects literal code and path tokens in plain user messages', async () => {
    const { hub } = setup({ conversations: [conversation()], messages: [message({ content: 'Leo `Leo` ```Maya``` /Maya mail@Leo.test @Maya' })] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    await hub.show('p1', 'Demo');
    expect(names(hub)).toEqual(['Leo', '@Maya']);
  });

  it('refreshes the project roster after send so automatically installed experts become links', async () => {
    const { hub, client, openedAgents } = setup();
    const bram = { ...team[0]!, id: 'bram', name: 'Bram' }, yara = { ...team[0]!, id: 'yara', name: 'Yara' };
    const roster = vi.fn()
      .mockResolvedValueOnce(team.map(agent => ({ ...agent, activeInProject: true })))
      .mockResolvedValue([...team, bram, yara].map(agent => ({ ...agent, activeInProject: true })));
    Object.assign(client, { projectAgents: roster });
    await hub.show('p1', 'Demo');
    client.sendChat.mockResolvedValue({ conversation: conversation(), messages: [message({ id: 'r1', role: 'assistant', content: 'Bram and Yara recommend a foundation.' })] });
    hub.draft('Build a CRM');
    hub.el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    await tick();
    expect(roster).toHaveBeenCalledTimes(2);
    expect(names(hub)).toEqual(['Bram', 'Yara']);
    tags(hub)[1]!.click();
    expect(openedAgents).toEqual(['yara']);
    hub.hide();
  });

  it('sends an agreed brief right away instead of leaving it in the composer', async () => {
    const { hub, client } = setup();
    await hub.show('p1', 'Demo');
    client.sendChat.mockResolvedValue({ conversation: conversation(), messages: [message({ id: 'r1', role: 'assistant', content: 'On it.' })] });
    hub.sendDraft('Plan a seed-library lending desk');
    await tick(); await tick();
    expect(client.sendChat).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ message: 'Plan a seed-library lending desk' }));
    expect(hub.el.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('');
    hub.hide();
  });

  it.each(['project', 'conversation'] as const)('ignores an old roster response after changing %s', async change => {
    const { hub, client } = setup();
    await hub.show('p1', 'Demo');
    let resolve!: (agents: ServerAgent[]) => void;
    client.team.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    client.sendChat.mockResolvedValue({ conversation: conversation(), messages: [message({ id: 'r1', role: 'assistant', content: 'Bram' })] });
    hub.draft('Build a CRM');
    hub.el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    if (change === 'project') await hub.show('p2', 'Other');
    else hub.el.querySelector<HTMLButtonElement>('.hub-float__btn--new')!.click();
    resolve([{ ...team[0]!, id: 'bram', name: 'Bram' }]);
    await tick();
    expect(hub.el.textContent).not.toContain('Bram');
    expect(client.team).toHaveBeenCalledTimes(change === 'project' ? 3 : 2);
    hub.hide();
  });

  it('refreshes an unknown reply author on the existing chat event', async () => {
    const { hub, client, setStored } = await shown('Starting.');
    const bram = { ...team[0]!, id: 'bram', name: 'Bram' };
    client.team.mockResolvedValue([...team, bram]);
    setStored([message({ id: 'r2', role: 'assistant', agentId: 'bram', author: 'Bram', content: 'Bram reviewed it.' })]);
    hub.onEvent({ projectId: 'p1', type: 'chat.message_completed', payload: { conversationId: 'c1', messageId: 'r2' }, createdAt: '' });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(client.team).toHaveBeenCalledTimes(2);
    expect(tags(hub)).toHaveLength(1);
    hub.hide();
  });

  it('does not repeatedly reload the roster for an unchanged historical author who remains unavailable', async () => {
    const { hub, client, setStored } = await shown('Starting.');
    setStored([message({ id: 'r2', role: 'assistant', agentId: 'removed', author: 'Removed', content: 'Old advice.' })]);
    for (let count = 0; count < 2; count++) {
      hub.onEvent({ projectId: 'p1', type: 'chat.message_completed', payload: { conversationId: 'c1', messageId: 'r2' }, createdAt: '' });
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    expect(client.team).toHaveBeenCalledTimes(2);
    hub.hide();
  });

  it('opens a reference during reply reveal without triggering show-all or changing the draft', async () => {
    const enabled = vi.spyOn(ReplyTyping, 'enabled').mockReturnValue(true);
    const { hub, openedAgents, setStored } = setup({ conversations: [conversation()], messages: [message({ id: 'r1', role: 'assistant', status: 'running' })] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    try {
      await hub.show('p1', 'Demo');
      hub.draft('Unsent draft');
      setStored([message({ id: 'r1', role: 'assistant', content: 'Leo is reviewing. '.repeat(100) })]);
      hub.onEvent({ projectId: 'p1', type: 'chat.message_completed', payload: { conversationId: 'c1', messageId: 'r1' }, createdAt: '' });
      await new Promise(resolve => setTimeout(resolve, 150));
      const bubble = hub.el.querySelector<HTMLElement>('.hub-bubble.is-typing-in')!;
      const bubbled = vi.fn();
      bubble.addEventListener('click', bubbled);
      tags(hub)[0]!.click();
      expect(openedAgents).toEqual(['a1']);
      expect(bubbled).not.toHaveBeenCalled();
      expect(bubble.isConnected).toBe(true);
      expect(hub.el.querySelector('textarea')!.value).toBe('Unsent draft');
    } finally {
      enabled.mockRestore();
      hub.hide();
    }
  });
});

describe('chat markdown', () => {
  it('opens recommended repository previews in the app and refuses injected actions', () => {
    const allowed = ['#/catalog?repository=laravel-react', '#/catalog?repository=kanboard'];
    const refused = ['#/catalog?repository=', '#/catalog?repository=../x', '#/catalog?repository=x&url=https://evil.test', '#/catalog?repository=x&repository=y', '#/catalog?repository=x&install=1', '#/catalog?repository=%2e%2e', 'orqestria://catalog/project?repository=x'];
    const root = document.createElement('div');
    root.innerHTML = renderChatMarkdown([...allowed, ...refused].map((href, i) => `[link ${i}](${href})`).join(' '));
    expect([...root.querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual(allowed);
    for (const link of root.querySelectorAll('a')) expect(link.getAttribute('target')).toBeNull();
  });
  it('keeps approved publishing links in this tab and refuses malformed or unrelated routes', () => {
    const allowed = ['#/publish', '#/publish/setup/test', '#/publish/setup/live', '#/publish/plans/p-1', '#/publish/runs/r-1', '#/publish/requests/q-1', '#/publish/mcp-requests/m-1', '#/publish/setup/test/web'];
    const refused = ['#/system', '#/publish/plans/', '#/publish/plans/p/extra', '#/publish/plans/p?token=x', '#/publish/requests/%2e%2e', '#/publish/setup/other', '//example.com'];
    const root = document.createElement('div');
    root.innerHTML = renderChatMarkdown([...allowed, ...refused].map((href, i) => `[link ${i}](${href})`).join(' '));
    expect([...root.querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual(allowed);
    for (const link of root.querySelectorAll('a')) expect(link.getAttribute('target')).toBeNull();
  });
  it('keeps raw HTML as text and drops unsafe links', () => {
    const html = renderChatMarkdown('<img src=x onerror=alert(1)> [ok](https://example.com) [bad](javascript:alert(1)) ![pic](https://x/y.png)');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">ok</a>');
    expect(html).not.toContain('javascript:');
  });

  it('keeps the Git connection action inside the app without allowing arbitrary action URLs', () => {
    const html = renderChatMarkdown('[Connect](#/git/connect) [Unsafe](#/git/connect?token=value)');
    const host = document.createElement('div');
    host.innerHTML = html;
    expect(host.querySelector('a')?.getAttribute('href')).toBe('#/git/connect');
    expect(host.querySelector('a')?.hasAttribute('target')).toBe(false);
    expect(host.querySelectorAll('a')).toHaveLength(1);
  });
});

describe('a reply that failed', () => {
  const question = message({ id: 'u1', content: 'Hi' });
  const notSignedIn = message({ id: 'r1', role: 'assistant', author: 'Cortex', status: 'failed', provider: 'claude-code', error: 'Claude Code is not signed in. Sign in with the CLI, then try again.', failure: { kind: 'auth' } });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('says why from its kind, and the English of a reply that failed before failures had one', async () => {
    const { hub } = setup({ conversations: [conversation()], messages: [
      question,
      message({ id: 'r1', role: 'assistant', author: 'Cortex', status: 'failed', provider: 'codex', error: 'Codex CLI failed (exit code 3).', failure: { kind: 'unknown', exitCode: 3 } }),
      message({ id: 'u2', content: 'Again' }),
      message({ id: 'r2', role: 'assistant', author: 'Cortex', status: 'failed', provider: 'claude-code', error: 'The runtime stopped before this reply was finished.' }),
    ] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    await hub.show('p1', 'Demo');
    expect([...hub.el.querySelectorAll('.hub-bubble__error')].map((e) => e.textContent)).toEqual(['Codex CLI failed (exit code 3).', 'The runtime stopped before this reply was finished.']);
    expect(hub.el.querySelector('.hub-signin')).toBeNull();
  });

  it('says in the page\'s language that a stop cut a reply off', async () => {
    const saved = localStorage.getItem('orqestria.locale');
    localStorage.setItem('orqestria.locale', 'hu');
    setLocale('hu', { reload: false });
    try {
      const { hub } = setup({ conversations: [conversation()], messages: [question,
        message({ id: 'r1', role: 'assistant', author: 'Echo', status: 'failed', provider: 'codex', error: 'The runtime stopped before this reply was finished.', failure: { kind: 'interrupted' } })] });
      localStorage.setItem('orqestria.hub.p1', 'c1');
      await hub.show('p1', 'Demo');
      expect(hub.el.querySelector('.hub-bubble__error')?.textContent).toBe('A futtatókörnyezet leállt, mielőtt ez a válasz elkészült.');
    } finally {
      if (saved === null) localStorage.removeItem('orqestria.locale');
      else localStorage.setItem('orqestria.locale', saved);
      setLocale('en', { reload: false });
    }
  });

  it('offers the sign-in on a card when its CLI is not signed in, watches it finish and asks again', async () => {
    const env = setup({ conversations: [conversation()], messages: [question, notSignedIn] });
    let signedIn = false;
    const setupSignIn = vi.fn(async () => ({ opened: true, command: 'claude auth login', host: 'claude.ai' }));
    const setupProbe = vi.fn(async () => ({ id: 'claude-code', signedIn }));
    Object.assign(env.client, { setupSignIn, setupProbe });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    await env.hub.show('p1', 'Demo');
    const card = () => env.hub.el.querySelector<HTMLElement>('.hub-signin')!;
    expect(card().querySelector('.hub-signin__title')?.textContent).toBe('Claude Code is not signed in.');
    // The card says it, in place of a bubble with only that line.
    expect(env.hub.el.querySelector('.hub-msg--ai .hub-bubble')).toBeNull();

    vi.useFakeTimers();
    button(card(), 'Sign In').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(setupSignIn).toHaveBeenCalledWith('claude-code');
    expect(card().querySelector('.hub-signin__text')?.textContent).toBe('Terminal is running claude auth login, and your browser will show the sign-in page at claude.ai. Sign in there; this card updates by itself. If the browser does not open, open the link the Terminal shows; if the page gives you a code, paste it into the Terminal.');
    expect(button(card(), 'Open Terminal Again')).toBeDefined();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(setupProbe).toHaveBeenCalledWith('claude-code');
    expect(card().classList.contains('is-done')).toBe(false);
    signedIn = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(card().classList.contains('is-done')).toBe(true);
    expect(card().textContent).toContain('Claude Code is signed in. Ask again to get the reply.');
    vi.useRealTimers();

    button(card(), 'Ask Again').click();
    await tick();
    expect(env.client.sendChat).toHaveBeenCalledWith('p1', expect.objectContaining({ message: 'Hi' }));
  });

  it('says how to sign in by hand where it cannot open Terminal, and stops watching when cancelled', async () => {
    const env = setup({ conversations: [conversation()], messages: [question, notSignedIn] });
    const setupProbe = vi.fn(async () => ({ id: 'claude-code', signedIn: false }));
    Object.assign(env.client, { setupSignIn: vi.fn(async () => ({ opened: false, command: 'claude auth login', host: 'claude.ai' })), setupProbe });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    await env.hub.show('p1', 'Demo');
    const card = () => env.hub.el.querySelector<HTMLElement>('.hub-signin')!;
    vi.useFakeTimers();
    button(card(), 'Sign In').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(card().querySelector('.hub-signin__text')?.textContent).toBe('Run claude auth login in a terminal. Your browser will show the sign-in page at claude.ai. Sign in there; this card updates by itself.');
    expect(button(card(), 'Open Terminal Again')).toBeUndefined();
    button(card(), 'Cancel').click();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(setupProbe).not.toHaveBeenCalled();
    expect(button(card(), 'Sign In')).toBeDefined();
  });
});

describe('consult rounds', () => {
  const ask = [{ agentId: 'o', agent: 'Otto', question: 'Where does CI run?' }, { agentId: 'c', agent: 'Cleo', question: 'Where do docs go?' }];
  const draft = (over: Partial<ChatMessage> = {}) => message({ id: 'd1', role: 'assistant', author: 'Cortex', content: 'Mine first.', round: { step: 'draft', ask, autonomy: 'auto' }, ...over });
  const view = (author: string, over: Partial<ChatMessage> = {}) => message({ id: `v-${author}`, role: 'assistant', author, content: `${author} view.`, invitedBy: 'Cortex', round: { step: 'view', of: 'd1' }, ...over });
  const final = (over: Partial<ChatMessage> = {}) => message({ id: 'f1', role: 'assistant', author: 'Cortex', content: 'Final answer.', round: { step: 'final', of: 'd1' }, ...over });
  const authors = (el: HTMLElement) => [...el.querySelectorAll('.hub-msg--ai .hub-msg__meta strong')].map((s) => s.textContent);

  async function shown(messages: ChatMessage[]) {
    const env = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    env.setStored([message({ id: 'u1', content: 'Plan it' }), ...messages]);
    await env.hub.show('p1', 'Demo');
    return env;
  }

  it('folds a round with its answer under one toggle, and opens it in place', async () => {
    const { hub } = await shown([draft(), view('Otto'), view('Cleo'), final()]);
    expect(authors(hub.el)).toEqual(['Cortex']);
    const toggle = hub.el.querySelector<HTMLButtonElement>('.hub-round__toggle')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toBe("How this came together: Cortex's draft and the views of Otto and Cleo");
    toggle.click();
    expect(authors(hub.el)).toEqual(['Cortex', 'Otto', 'Cleo', 'Cortex']);
    expect(hub.el.querySelector('.hub-round__toggle')!.getAttribute('aria-expanded')).toBe('true');
    expect([...hub.el.querySelectorAll('.hub-round__asked li')].map((x) => x.textContent)).toEqual(['Cortex asked Otto: Where does CI run?', 'Cortex asked Cleo: Where do docs go?']);
    expect([...hub.el.querySelectorAll('.hub-msg__guest')].map((x) => x.textContent)).toEqual([' · asked by Cortex', ' · asked by Cortex']);
  });

  it("shows the pictures a folded round's draft and views made under its answer, and under each of them once opened", async () => {
    const picture = (id: string, name: string) => ({ id, projectId: 'p1', name, mime: 'image/png', size: 4096, kind: 'image' as const, textChars: 0, createdBy: 'Cortex', createdAt: '2026-10-21T00:00:00Z' });
    const { hub } = await shown([
      draft({ attachments: [picture('g1', 'draft-sketch-1.png')] }),
      view('Otto', { attachments: [picture('g2', 'otto-take-1.png')] }),
      view('Cleo'),
      final({ attachments: [picture('g3', 'final-hero-1.png')] }),
    ]);
    const labels = (el: Element) => [...el.querySelectorAll('.hub-reply-files .hub-msg-image')].map((b) => b.getAttribute('aria-label'));
    // Folded: the answer carries its own picture, then those of the draft and the view.
    expect(labels(hub.el)).toEqual(['Show final-hero-1.png', 'Show draft-sketch-1.png', 'Show otto-take-1.png']);
    hub.el.querySelector<HTMLButtonElement>('.hub-round__toggle')!.click();
    // Opened: each picture under the message that made it, none twice.
    const shownIn = (id: string) => labels(hub.el.querySelector(`[data-message-id="${id}"]`)!);
    expect([shownIn('d1'), shownIn('v-Otto'), shownIn('v-Cleo'), shownIn('f1')]).toEqual([['Show draft-sketch-1.png'], ['Show otto-take-1.png'], [], ['Show final-hero-1.png']]);
  });

  it('says whom the speaker waits for while the views run, and the composer stops the whole round', async () => {
    const { hub, client } = await shown([draft(), view('Otto', { status: 'running', content: '' }), view('Cleo', { status: 'running', content: '' })]);
    expect(hub.el.querySelector('.hub-round__status')?.textContent).toBe('Cortex is waiting for Otto and Cleo, then answers');
    // The composer's Stop sends the draft's id: the whole round ends.
    (hub.el.querySelector('.hub-send') as HTMLButtonElement).click();
    await tick();
    expect(client.stopChat).toHaveBeenCalledWith('d1');
  });

  it('says the speaker is putting it together while the final answer runs', async () => {
    const { hub } = await shown([draft(), view('Otto'), view('Cleo'), final({ status: 'running', content: '' })]);
    expect(hub.el.querySelector('.hub-round__status')?.textContent).toBe('Cortex is putting it together');
  });

  it('offers to finish a round left without an answer, says which view did not come in, and offers no retry', async () => {
    const { hub, client } = await shown([draft(), view('Otto'), view('Cleo', { status: 'failed', content: '', failure: { kind: 'quota_skipped' } as never })]);
    expect(hub.el.querySelector('.hub-next-steps button')).not.toBeNull();
    Object.assign(client, { finishRound: vi.fn(async () => final({ status: 'running', content: '' })) });
    expect(hub.el.querySelector('.hub-round__missing')?.textContent).toBe('Cleo was out of quota, so the answer goes on without this view');
    expect(hub.el.querySelector('.hub-retry')).toBeNull();
    button(hub.el, 'Finish the answer').click();
    await tick();
    expect((client as unknown as { finishRound: ReturnType<typeof vi.fn> }).finishRound).toHaveBeenCalledWith('d1');
  });

  it("says a view that was stopped or timed out did not come in", async () => {
    const { hub } = await shown([draft(), view('Otto'), view('Cleo', { status: 'cancelled', content: '' }), final()]);
    hub.el.querySelector<HTMLButtonElement>('.hub-round__toggle')!.click();
    expect(hub.el.querySelector('.hub-round__missing')?.textContent).toBe("Cleo's view did not come in");
  });

  it('explains a paused consultation without claiming quota exhaustion', async () => {
    const { hub } = await shown([draft(), view('Cleo', { status: 'failed', content: '', failure: {
      kind: 'provider_skipped', providers: [{ provider: 'claude-code', hold: null, until: null, paused: true }],
    } as never }), final()]);
    hub.el.querySelector<HTMLButtonElement>('.hub-round__toggle')!.click();
    expect(hub.el.querySelector('.hub-round__missing')?.textContent).toContain(m.task_block_provider_paused({ provider: 'Claude Code' }));
    expect(hub.el.querySelector('.hub-round__missing')?.textContent).not.toContain('out of quota');
  });

  it("opens a folded round when a card's link points to one of its views", async () => {
    const card = { title: 'Docs', type: 'task' as const, priority: 'medium' as const, description: '', acceptance: [], workItemId: null, context: [{ messageId: 'v-Cleo', why: 'where the docs go' }] };
    const { hub } = await shown([draft(), view('Otto'), view('Cleo'), final({ proposals: [card] })]);
    expect(hub.el.querySelector('[data-message-id="v-Cleo"]')).toBeNull();
    hub.el.querySelector<HTMLButtonElement>('.hub-proposal__context-item')!.click();
    expect(hub.el.querySelector('[data-message-id="v-Cleo"]')).not.toBeNull();
    expect(hub.el.querySelector('.hub-round__toggle')!.getAttribute('aria-expanded')).toBe('true');
  });

  it('adds all of an answer\'s cards at once and names the ones that did not fit', async () => {
    const cards = ['A', 'B', 'C'].map((title) => ({ title, type: 'task' as const, priority: 'medium' as const, description: '', acceptance: [], workItemId: null }));
    const { hub, client } = await shown([final({ round: null, proposals: cards, proposalOverflow: ['Ninth'] })]);
    Object.assign(client, { createAllChatProposals: vi.fn(async () => ({ message: final({ round: null, proposals: cards.map((c, i) => ({ ...c, workItemId: `w${i}` })) }), created: cards.map((c, i) => ({ id: `w${i}`, title: c.title })) })) });
    expect(hub.el.querySelector('.hub-proposals__overflow')?.textContent).toBe('Did not fit as cards: Ninth');
    button(hub.el, 'Add all to the board (3)').click();
    await tick();
    expect((client as unknown as { createAllChatProposals: ReturnType<typeof vi.fn> }).createAllChatProposals).toHaveBeenCalledWith('f1');
  });
});

describe('quick replies', () => {
  it('offers a trailing list of 2 or 3 after a question or a colon, and says which', () => {
    expect(extractOptions('Two ways.\n\nWhich one?\n\nA) Postgres\nB) SQLite')).toEqual({ options: ['Postgres', 'SQLite'], question: true, lead: 'Which one?', body: 'Two ways.' });
    expect(extractOptions('Findings:\n1. **Slow** query\n2. No index\n3. Retry loop')).toEqual({ options: ['Slow query', 'No index', 'Retry loop'], question: false, lead: 'Findings', body: '' });
  });

  it('reads a question in bold as a question', () => {
    expect(extractOptions('**Melyiket válasszuk?**\n- Postgres\n- SQLite')).toMatchObject({ options: ['Postgres', 'SQLite'], question: true, lead: 'Melyiket válasszuk?' });
    expect(extractOptions('__Which one?__\n\n1. Postgres\n2. SQLite')).toMatchObject({ options: ['Postgres', 'SQLite'], question: true, lead: 'Which one?' });
  });

  it('fills the recommended badge with a colour that keeps its text at 4.5:1 or more (agentHub.css)', () => {
    const css = readFileSync(join(__dirname, '../src/agentHub.css'), 'utf8');
    const rule = (selector: string) => {
      const at = css.indexOf(`${selector} {`);
      if (at === -1) throw new Error(`no rule for ${selector}`);
      return css.slice(at, css.indexOf('}', at));
    };
    const hex = (block: string, property: string) => {
      const found = new RegExp(`(?:^|[\\s;{])${property}:\\s*(#[0-9a-f]{6}|#fff)\\b`, 'i').exec(block);
      if (!found) throw new Error(`${property} is not a hex colour in ${block}`);
      return found[1]!.length === 4 ? '#ffffff' : found[1]!;
    };
    const luminance = (value: string) => {
      const [r, g, b] = [1, 3, 5].map((at) => {
        const channel = parseInt(value.slice(at, at + 2), 16) / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      }) as [number, number, number];
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (a: string, b: string) => {
      const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
      return (light + 0.05) / (dark + 0.05);
    };
    for (const selector of ['.hub-ask__badge']) {
      const block = rule(selector);
      expect(contrast(hex(block, 'color'), hex(block, 'background')), selector).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('ignores lists that are not a short choice', () => {
    expect(extractOptions('I changed these files.\n- a.ts\n- b.ts')).toMatchObject({ options: [], question: false });
    expect(extractOptions('Pick one?\n- only one')).toMatchObject({ options: [], question: false });
    expect(extractOptions('Which one?\n- a\n- b\n- c\n- d')).toMatchObject({ options: [], question: false });
  });
});

describe('Agent Hub read aloud (ContentTrail felolvasás)', () => {
  /** The browser's speech engine: utterances wait until the test ends them, cancel drops them. */
  function stubSpeech() {
    const pending: Array<{ text: string; onend: (() => void) | null; onerror: (() => void) | null }> = [];
    const spoken: string[] = [];
    const engine = {
      speak: vi.fn((u: { text: string; onend: (() => void) | null; onerror: (() => void) | null }) => {
        pending.push(u);
        spoken.push(u.text);
      }),
      cancel: vi.fn(() => {
        for (const u of pending.splice(0)) u.onerror?.();
      }),
      getVoices: () => [{ name: 'Tünde', lang: 'hu-HU', localService: true, default: false }],
    };
    vi.stubGlobal('speechSynthesis', engine);
    vi.stubGlobal('SpeechSynthesisUtterance', class {
      lang = '';
      rate = 1;
      voice = null;
      onend = null;
      onerror = null;
      constructor(public text: string) {}
    });
    return { engine, spoken, finish: () => pending.shift()?.onend?.() };
  }

  afterEach(() => vi.unstubAllGlobals());

  it('keeps native reply control markers out of displayed, copied and spoken answers', async () => {
    const { spoken } = stubSpeech();
    const writeText = vi.fn(async (_text: string) => {});
    const previousClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      const { hub } = setup({ conversations: [conversation()], messages: [message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Calibration passed. <!-- GOAL_COMPLETE --> [>#nav-git]' })] });
      localStorage.setItem('orqestria.hub.p1', 'c1');
      await hub.show('p1', 'Calibration');
      expect(hub.el.querySelector('.hub-bubble')!.textContent).not.toContain('GOAL_COMPLETE');
      hub.el.querySelector<HTMLButtonElement>('.hub-copy-btn')!.click();
      await tick();
      expect(writeText).toHaveBeenCalledOnce();
      expect(writeText.mock.calls[0]![0].trim()).toBe('Calibration passed.');
      hub.el.querySelector<HTMLButtonElement>('.hub-speak-btn')!.click();
      expect(spoken).toEqual(['Calibration passed.']);
      hub.hide();
    } finally {
      if (previousClipboard) Object.defineProperty(navigator, 'clipboard', previousClipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('has no read-aloud buttons where the browser cannot speak', async () => {
    const { hub } = setup({ conversations: [conversation()], messages: [message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Hello.' })] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    await hub.show('p1', 'Demo');
    expect(hub.el.querySelector('.hub-float__btn--autoplay')).toBeNull();
    expect(hub.el.querySelector('.hub-speak-btn')).toBeNull();
    expect(hub.el.querySelector('.hub-copy-btn')).not.toBeNull();
  });

  it('reads a reply from the button next to copy, and stops it on a second click', async () => {
    const { engine, spoken, finish } = stubSpeech();
    const { hub } = setup({ conversations: [conversation()], messages: [message({ id: 'u1', content: 'Hi' }), message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Szia! **Miben** segíthetek?' })] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    await hub.show('p1', 'Demo');
    const speak = hub.el.querySelector<HTMLButtonElement>('.hub-speak-btn')!;
    expect(speak.title).toBe('Read aloud');
    expect(speak.nextElementSibling?.classList.contains('hub-copy-btn')).toBe(true);

    speak.click();
    expect(spoken).toEqual(['Szia! Miben segíthetek?']);
    expect(speak.classList.contains('is-speaking')).toBe(true);
    expect(speak.title).toBe('Stop reading');
    expect(speak.querySelector('.bx-stop')).not.toBeNull();
    // The top-right autoplay toggle does not react to a reading started here, and leaves it alone.
    const toggle = hub.el.querySelector<HTMLButtonElement>('.hub-float__btn--autoplay')!;
    expect(toggle.classList.contains('is-reading')).toBe(false);
    engine.cancel.mockClear();
    toggle.click();
    expect(engine.cancel).not.toHaveBeenCalled();
    expect(speak.classList.contains('is-speaking')).toBe(true);

    speak.click();
    expect(engine.cancel).toHaveBeenCalled();
    expect(speak.classList.contains('is-speaking')).toBe(false);

    speak.click();
    finish();
    expect(speak.classList.contains('is-speaking')).toBe(false);
  });

  it('does not autoplay a text reply over an active live voice conversation', async () => {
    const { spoken } = stubSpeech();
    localStorage.setItem('orqestria.hub.autoplay', '1');
    const { LiveVoiceDialog } = await import('../app/liveVoice');
    const opening = vi.spyOn(LiveVoiceDialog.prototype, 'open').mockResolvedValue();
    const { hub, client, setStored } = setup({ conversations: [conversation()] });
    Object.assign(client, { request: vi.fn(async () => ({ enabled: true })), providerHealth: vi.fn(async () => [{ provider: 'codex', installed: true, auth: { state: 'logged_in' } }]) });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    setStored([message({ id: 'live-background-reply', role: 'assistant', status: 'running' })]);
    try {
      await hub.show('p1', 'Demo');
      hub.el.querySelector<HTMLButtonElement>('[data-voice-open]')!.click();
      setStored([message({ id: 'live-background-reply', role: 'assistant', content: 'Background text answer.' })]);
      hub.onEvent({ projectId: 'p1', type: 'chat.message_completed', payload: { conversationId: 'c1', messageId: 'live-background-reply' }, createdAt: '' });
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(spoken).toEqual([]);
    } finally { hub.hide(); opening.mockRestore(); }
  });

  it('reads each finished reply aloud from the start, pulses the top-right toggle meanwhile, and a click on it stops', async () => {
    const { engine, spoken, finish } = stubSpeech();
    localStorage.setItem('orqestria.hub.autoplay', '1');
    const { hub, setStored } = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    const question = message({ id: 'u1', content: 'Plan it' });
    setStored([question, message({ id: 'r1', role: 'assistant', author: 'Cortex', status: 'running' }), message({ id: 'r2', role: 'assistant', author: 'Cortex', status: 'running' })]);
    await hub.show('p1', 'Demo');
    const toggle = hub.el.querySelector<HTMLButtonElement>('.hub-float__btn--autoplay')!;
    expect(toggle.classList.contains('is-active')).toBe(true);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.title).toBe('Auto read-aloud on');
    expect(toggle.querySelector('.bx-volume-full')).not.toBeNull();
    expect(toggle.classList.contains('is-reading')).toBe(false);

    setStored([question, message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Kész a terv.' }), message({ id: 'r2', role: 'assistant', author: 'Cortex', status: 'running' })]);
    hub.onEvent({ projectId: 'p1', type: 'chat.message_completed', payload: { conversationId: 'c1', messageId: 'r1' }, createdAt: '' });
    await new Promise((r) => setTimeout(r, 150));
    expect(spoken).toEqual(['Kész a terv.']);
    expect(toggle.classList.contains('is-reading')).toBe(true);
    expect(toggle.title).toBe('Reading aloud: click to turn auto read-aloud off');
    // Only the toggle shows it: the reply's own button stays a plain read-aloud button.
    hub.el.querySelector<HTMLElement>('.hub-bubble.is-typing-in')?.click();
    const speak = hub.el.querySelector<HTMLButtonElement>('.hub-speak-btn[data-speak="r1"]')!;
    expect(speak.classList.contains('is-speaking')).toBe(false);
    expect(speak.title).toBe('Read aloud');
    finish();
    expect(toggle.classList.contains('is-reading')).toBe(false);

    setStored([question, message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Kész a terv.' }), message({ id: 'r2', role: 'assistant', author: 'Cortex', content: 'Még egy.' })]);
    hub.onEvent({ projectId: 'p1', type: 'chat.message_completed', payload: { conversationId: 'c1', messageId: 'r2' }, createdAt: '' });
    await new Promise((r) => setTimeout(r, 150));
    expect(toggle.classList.contains('is-reading')).toBe(true);

    // The pulsing toggle stops the reading and turns autoplay off, remembered.
    toggle.click();
    expect(engine.cancel).toHaveBeenCalled();
    expect(toggle.classList.contains('is-reading')).toBe(false);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.querySelector('.bx-volume-mute')).not.toBeNull();
    expect(localStorage.getItem('orqestria.hub.autoplay')).toBe('0');
    toggle.click();
    expect(localStorage.getItem('orqestria.hub.autoplay')).toBe('1');
  });

  it('sends the cursor to the menu item a fresh reply points at, and hides the tag', async () => {
    const target = document.createElement('a');
    target.id = 'nav-git';
    document.body.appendChild(target);
    const { hub, setStored } = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    const question = message({ id: 'u1', content: 'Where is Git?' });
    setStored([question, message({ id: 'r1', role: 'assistant', author: 'Leo', agentId: 'a1', status: 'running' })]);
    await hub.show('p1', 'Demo');
    expect(document.querySelector('.ai-ghost-cursor')).toBeNull();
    setStored([question, message({ id: 'r1', role: 'assistant', author: 'Leo', agentId: 'a1', content: 'In the Project menu. [>#nav-git]' })]);
    hub.onEvent({ projectId: 'p1', type: 'chat.message_completed', payload: { conversationId: 'c1', messageId: 'r1' }, createdAt: '' });
    await new Promise((r) => setTimeout(r, 150));
    expect(document.querySelector('.ai-ghost-cursor__name')?.textContent).toBe('Leo');
    hub.el.querySelector<HTMLElement>('.hub-bubble.is-typing-in')?.click();
    expect(hub.el.textContent).toContain('In the Project menu.');
    expect(hub.el.textContent).not.toContain('[>#nav-git]');
    document.querySelector('.ai-ghost-cursor')?.remove();
    target.remove();
  });

  it('starts with auto read-aloud off on first launch, stays quiet, and stops reading when the hub is left', async () => {
    const { engine, spoken } = stubSpeech();
    const { hub, setStored } = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    const question = message({ id: 'u1', content: 'Plan it' });
    setStored([question, message({ id: 'r1', role: 'assistant', author: 'Cortex', status: 'running' })]);
    await hub.show('p1', 'Demo');
    expect(hub.el.querySelector('.hub-float__btn--autoplay')!.getAttribute('aria-pressed')).toBe('false');
    setStored([question, message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Done.' })]);
    hub.onEvent({ projectId: 'p1', type: 'chat.message_completed', payload: { conversationId: 'c1', messageId: 'r1' }, createdAt: '' });
    await new Promise((r) => setTimeout(r, 150));
    expect(spoken).toEqual([]);

    hub.el.querySelector<HTMLElement>('.hub-bubble.is-typing-in')?.click();
    hub.el.querySelector<HTMLButtonElement>('.hub-speak-btn')!.click();
    expect(spoken).toEqual(['Done.']);
    // Clicking the toggle now would turn autoplay on, not stop: it does not pulse.
    expect(hub.el.querySelector('.hub-float__btn--autoplay')!.classList.contains('is-reading')).toBe(false);
    hub.hide();
    expect(engine.cancel).toHaveBeenCalled();
  });

  it('stays quiet when another tab of the browser already reads the reply', async () => {
    const { spoken } = stubSpeech();
    const { hub, setStored } = setup({ conversations: [conversation()] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    const question = message({ id: 'u1', content: 'Plan it' });
    setStored([question, message({ id: 'r1', role: 'assistant', author: 'Cortex', status: 'running' })]);
    await hub.show('p1', 'Demo');
    localStorage.setItem('orqestria.hub.readAloud.claimed', JSON.stringify(['r1']));
    setStored([question, message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Done.' })]);
    hub.onEvent({ projectId: 'p1', type: 'chat.message_completed', payload: { conversationId: 'c1', messageId: 'r1' }, createdAt: '' });
    await new Promise((r) => setTimeout(r, 150));
    expect(spoken).toEqual([]);
  });
});

describe("Agent Hub start screen: the agent's prepared ideas", () => {
  const selectLeo = async (hub: AgentHub) => {
    await hub.show('p1', 'Demo');
    await tick();
    (hub.el.querySelector('.hub-head') as HTMLButtonElement).click();
    await tick();
  };
  const titles = (hub: AgentHub) => [...hub.el.querySelectorAll('.hub-action__title')].map((t) => t.textContent);
  const ideaTitles = IDEAS.map((idea) => idea.title);
  const status = (hub: AgentHub) => hub.el.querySelector('.hub-ideas__head [role="status"]');
  const refreshButton = (hub: AgentHub) => hub.el.querySelector<HTMLButtonElement>('button[aria-label="New ideas"]');

  it("shows the agent's prepared ideas instead of the fixed cards and sends one on click", async () => {
    const { hub, client } = setup({ ideas: READY });
    await selectLeo(hub);
    expect(client.hubSuggestions).toHaveBeenCalledWith('p1', 'a1');
    expect(titles(hub)).toEqual(ideaTitles);
    expect([...hub.el.querySelectorAll('.hub-action__text')].map((t) => t.textContent)).toEqual(IDEAS.map((idea) => idea.why));
    expect(hub.el.querySelector('.hub-action__icon i')?.classList.contains('bx-bug')).toBe(true);
    expect(hub.el.querySelector('.hub-ideas__head')?.textContent).toContain('Feature ideas');
    expect(status(hub)).toBeNull();

    hub.el.querySelectorAll<HTMLButtonElement>('.hub-action')[1]!.click();
    await tick();
    expect(client.useHubSuggestion).toHaveBeenCalledWith('p1', 'i2');
    expect(client.sendChat).toHaveBeenCalledWith('p1', expect.objectContaining({ message: IDEAS[1]!.prompt, agentId: 'a1' }));
  });

  it('shows preparation without generic cards and displays the generated ideas on the ready event', async () => {
    const { hub, client, setIdeas } = setup({ ideas: { ...NO_IDEAS, preparing: true } });
    await selectLeo(hub);
    expect(hub.el.querySelectorAll('.hub-action')).toHaveLength(0);
    expect(hub.el.querySelectorAll('.hub-idea-skeleton[aria-hidden="true"]')).toHaveLength(4);
    expect(hub.el.querySelector('.hub-actions')?.getAttribute('aria-busy')).toBe('true');
    expect(hub.el.querySelectorAll('.hub-idea-skeleton button, .hub-idea-skeleton[tabindex]')).toHaveLength(0);
    expect(titles(hub)).toEqual([]);
    expect(status(hub)?.textContent).toBe('Preparing ideas…');

    setIdeas(READY);
    // Another agent's ideas and another project's events reload nothing.
    hub.onEvent(ideasReady(['a2']));
    hub.onEvent(ideasReady(['a1'], 'p2'));
    await tick();
    expect(client.hubSuggestions).toHaveBeenCalledTimes(1);
    expect(titles(hub)).toEqual([]);

    hub.onEvent(ideasReady(['a2', 'a1']));
    await tick();
    expect(client.hubSuggestions).toHaveBeenCalledTimes(2);
    // Picking the agent may start a fill; the reload after a batch only reads.
    expect(client.hubSuggestions).toHaveBeenNthCalledWith(1, 'p1', 'a1');
    expect(client.hubSuggestions).toHaveBeenNthCalledWith(2, 'p1', 'a1', { fill: false });
    expect(titles(hub)).toEqual(ideaTitles);
    expect(status(hub)).toBeNull();
    expect(hub.el.querySelectorAll('.hub-idea-skeleton')).toHaveLength(0);
    expect(hub.el.querySelector('.hub-actions')?.hasAttribute('aria-busy')).toBe(false);
  });

  it('fills only missing slots while a partial batch is being prepared', async () => {
    const { hub } = setup({ ideas: { ...READY, ideas: IDEAS.slice(0, 2), preparing: true } });
    await selectLeo(hub);
    expect(titles(hub)).toEqual(ideaTitles.slice(0, 2));
    expect(hub.el.querySelectorAll('.hub-idea-skeleton')).toHaveLength(2);
  });

  it('keeps the no-goal and failed states free of loading placeholders', async () => {
    const { hub, setIdeas } = setup({ ideas: { ...NO_IDEAS, needsGoal: true, emptyRepo: true } });
    await selectLeo(hub);
    expect(hub.el.querySelector('.hub-goal')).toBeNull();
    expect(hub.el.querySelectorAll('.hub-idea-skeleton')).toHaveLength(0);
    setIdeas({ ...NO_IDEAS, status: 'failed', error: 'generation_failed' });
    hub.onEvent(ideasReady(['a1']));
    await tick();
    expect(hub.el.querySelector('.hub-ideas [role="alert"]')).not.toBeNull();
    expect(hub.el.querySelectorAll('.hub-idea-skeleton')).toHaveLength(0);
  });

  it('promotes prefetched reserves immediately after sending and excludes used ideas from stale reads', async () => {
    const { hub, client } = setup({ ideas: { ...READY, reserve: RESERVE } });
    Object.assign(client, { projectLead: async () => ({ policy: { agentId: 'a1', autonomy: 'approval' }, configured: true, available: true }) });
    await hub.show('p1', 'Demo');
    await tick();
    expect(titles(hub)).toEqual(ideaTitles);
    let used!: (result: { used: boolean }) => void;
    client.useHubSuggestion.mockImplementationOnce(() => new Promise((resolve) => { used = resolve; }));
    hub.el.querySelector<HTMLButtonElement>('.hub-action')!.click();
    await tick();
    let read!: (info: HubSuggestionsInfo) => void;
    client.hubSuggestions.mockImplementationOnce(() => new Promise((resolve) => { read = resolve; }));
    hub.el.querySelector<HTMLButtonElement>('.hub-float__btn--new')!.click();
    expect(titles(hub)).toEqual([...ideaTitles.slice(1), RESERVE[0]!.title]);
    expect(client.hubSuggestions).toHaveBeenCalledTimes(2);
    expect(hub.el.querySelectorAll('.hub-idea-skeleton')).toHaveLength(0);

    // Even a response still containing the consumed idea must not put it back.
    used({ used: true });
    await tick();
    expect(client.hubSuggestions).toHaveBeenCalledTimes(3);
    read({ ...READY, reserve: RESERVE });
    await tick();
    expect(titles(hub)).toEqual([...ideaTitles.slice(1), RESERVE[0]!.title]);

    // Four successive successful sends can all use prefetched replacements.
    for (let i = 1; i < 4; i++) {
      hub.el.querySelector<HTMLButtonElement>('.hub-action')!.click();
      await tick();
      hub.el.querySelector<HTMLButtonElement>('.hub-float__btn--new')!.click();
    }
    expect(titles(hub)).toEqual(RESERVE.map((idea) => idea.title));
    expect(client.useHubSuggestion).toHaveBeenCalledTimes(4);
  });

  it('reads a refill completed during the conversation when returning to the default agent', async () => {
    const { hub, client, setIdeas } = setup({ ideas: READY });
    Object.assign(client, { projectLead: async () => ({ policy: { agentId: 'a1', autonomy: 'approval' }, configured: true, available: true }) });
    await hub.show('p1', 'Demo');
    await tick();
    setIdeas({ ...READY, ideas: IDEAS.slice(1), preparing: true });
    hub.el.querySelector<HTMLButtonElement>('.hub-action')!.click();
    await tick();
    expect(client.hubSuggestions).toHaveBeenCalledTimes(2);
    setIdeas({ ...READY, ideas: RESERVE });
    hub.onEvent(ideasReady(['a1']));
    await tick();
    expect(client.hubSuggestions).toHaveBeenCalledTimes(2);
    hub.el.querySelector<HTMLButtonElement>('.hub-float__btn--new')!.click();
    await tick();
    expect(client.hubSuggestions).toHaveBeenLastCalledWith('p1', 'a1');
    expect(titles(hub)).toEqual(RESERVE.map((idea) => idea.title));
    expect(hub.el.querySelectorAll('.hub-idea-skeleton')).toHaveLength(0);
    expect(status(hub)).toBeNull();
  });

  it('keeps a sent idea hidden and reports a failed used marker without sending the prompt again', async () => {
    const { hub, client } = setup({ ideas: { ...READY, reserve: RESERVE } });
    Object.assign(client, { projectLead: async () => ({ policy: { agentId: 'a1', autonomy: 'approval' }, configured: true, available: true }) });
    await hub.show('p1', 'Demo');
    await tick();
    client.useHubSuggestion.mockRejectedValueOnce(new Error('offline'));
    hub.el.querySelector<HTMLButtonElement>('.hub-action')!.click();
    await tick();
    expect(hub.el.querySelector('.hub-toast')?.textContent).toContain('Your message was sent');
    hub.el.querySelector<HTMLButtonElement>('.hub-float__btn--new')!.click();
    hub.onEvent(ideasReady(['a1']));
    await tick();
    expect(titles(hub)).toEqual([...ideaTitles.slice(1), RESERVE[0]!.title]);
    expect(client.sendChat).toHaveBeenCalledTimes(1);
  });

  it('reloads nothing on the ready event while a conversation is open', async () => {
    const { hub, client } = setup({ ideas: { ...NO_IDEAS, preparing: true } });
    await selectLeo(hub);
    const input = hub.el.querySelector('textarea')!;
    input.value = 'Fix the login';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await tick();
    expect(hub.el.querySelector('.hub-msg--user .hub-bubble')?.textContent).toBe('Fix the login');

    hub.onEvent(ideasReady(['a1']));
    await tick();
    expect(client.hubSuggestions).toHaveBeenCalledTimes(1);
  });

  it('marks an idea used only once its prompt was sent', async () => {
    const { hub, client } = setup({ ideas: READY });
    await selectLeo(hub);
    const cards = () => hub.el.querySelectorAll<HTMLButtonElement>('.hub-action');

    // A send that fails leaves the idea on its card.
    client.sendChat.mockRejectedValueOnce(new ApiError(500, 'internal', 'Could not send', null));
    cards()[0]!.click();
    await tick();
    expect(hub.el.querySelector('.hub-toast')?.textContent).toBe('Could not send');
    expect(client.useHubSuggestion).not.toHaveBeenCalled();
    expect(titles(hub)).toEqual(ideaTitles);

    // A second card pressed while the first is being sent is not sent, and stays unused.
    let sent!: () => void;
    const original = client.sendChat.getMockImplementation()!;
    client.sendChat.mockImplementationOnce((projectId, input) => new Promise((resolve) => { sent = () => resolve(original(projectId, input)); }));
    cards()[0]!.click();
    cards()[1]!.click();
    await tick();
    expect(client.sendChat).toHaveBeenCalledTimes(2);
    expect(client.useHubSuggestion).not.toHaveBeenCalled();
    sent();
    await tick();
    expect(client.sendChat).toHaveBeenLastCalledWith('p1', expect.objectContaining({ message: IDEAS[0]!.prompt }));
    expect(client.useHubSuggestion).toHaveBeenCalledTimes(1);
    expect(client.useHubSuggestion).toHaveBeenCalledWith('p1', 'i1');
  });

  it('keeps the button for new ideas inactive while ideas are prepared', async () => {
    const { hub, client, setIdeas } = setup({ ideas: { ...READY, preparing: true } });
    await selectLeo(hub);
    expect(status(hub)?.textContent).toBe('Preparing ideas…');
    expect(refreshButton(hub)!.getAttribute('aria-disabled')).toBe('true');
    refreshButton(hub)!.click();
    await tick();
    expect(client.refreshHubSuggestions).not.toHaveBeenCalled();

    setIdeas(READY);
    hub.onEvent(ideasReady(['a1']));
    await tick();
    expect(refreshButton(hub)!.hasAttribute('aria-disabled')).toBe(false);
    refreshButton(hub)!.click();
    expect(client.refreshHubSuggestions).toHaveBeenCalledWith('p1', 'a1');
  });

  it('waits for the next visit when the ready event comes while the hub is not shown', async () => {
    const { hub, client, setIdeas } = setup({ ideas: { ...NO_IDEAS, preparing: true } });
    await selectLeo(hub);
    hub.hide();
    setIdeas(READY);
    hub.onEvent(ideasReady(['a1']));
    await tick();
    expect(client.hubSuggestions).toHaveBeenCalledTimes(1);

    await hub.show('p1', 'Demo');
    await tick();
    expect(client.hubSuggestions).toHaveBeenCalledTimes(2);
    expect(titles(hub)).toEqual(ideaTitles);
  });

  it('shows an actionable request error without generic cards and reloads on retry', async () => {
    const { hub, client } = setup({ ideas: READY });
    client.hubSuggestions.mockRejectedValueOnce(new ApiError(404, 'not_found', 'No such route', null));
    await selectLeo(hub);
    expect(titles(hub)).toEqual([]);
    expect(hub.el.querySelector('.hub-ideas [role="alert"]')?.textContent).toContain('Could not load ideas');
    expect(hub.el.querySelector('.hub-ideas')?.textContent).not.toContain('No such route');
    button(hub.el, 'Try again').click();
    await tick();
    expect(titles(hub)).toEqual(ideaTitles);
    expect(hub.el.querySelector('.hub-ideas [role="alert"]')).toBeNull();
  });

  it('shows loading while the first request is pending, without generic cards', async () => {
    const { hub, client } = setup();
    let resolve!: (info: HubSuggestionsInfo) => void;
    client.hubSuggestions.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    await selectLeo(hub);
    expect(titles(hub)).toEqual([]);
    expect(hub.el.querySelectorAll('.hub-idea-skeleton')).toHaveLength(4);
    expect(hub.el.querySelector('.hub-ideas [role="status"]')?.textContent).toContain('Loading ideas');
    expect(refreshButton(hub)?.getAttribute('aria-disabled')).toBe('true');
    resolve(READY);
    await tick();
    expect(titles(hub)).toEqual(ideaTitles);
    expect(hub.el.querySelectorAll('.hub-idea-skeleton')).toHaveLength(0);
  });

  it('shows a generation failure, its retry time, and allows an explicit retry during backoff', async () => {
    const { hub, client, setIdeas } = setup({ ideas: { ...NO_IDEAS, status: 'failed', error: 'timeout', retryAt: '2026-10-25T12:30:00Z' } });
    await selectLeo(hub);
    expect(titles(hub)).toEqual([]);
    expect(hub.el.querySelector('.hub-ideas [role="alert"]')?.textContent).toContain('Preparing ideas took too long');
    expect(hub.el.querySelector('.hub-ideas time')?.getAttribute('datetime')).toBe('2026-10-25T12:30:00Z');
    expect(hub.el.querySelector('.hub-ideas time')?.textContent).not.toBe('2026-10-25T12:30:00Z');
    const retry = button(hub.el, 'Try again');
    retry.focus();
    retry.click();
    expect(client.refreshHubSuggestions).toHaveBeenCalledWith('p1', 'a1');
    expect(document.activeElement).toBe(refreshButton(hub));
    expect(status(hub)?.textContent).toBe('Preparing ideas…');
    setIdeas(READY);
    hub.onEvent(ideasReady(['a1']));
    await tick();
    expect(titles(hub)).toEqual(ideaTitles);
    expect(hub.el.querySelector('.hub-ideas [role="alert"]')).toBeNull();
  });

  it.each([
    ['provider_unavailable', 'The agent’s AI provider is unavailable'],
    ['quota_exhausted', 'AI provider quota has been exhausted'],
    ['rate_limited', 'AI provider is temporarily limiting requests'],
    ['auth', 'Sign in to the AI provider again'],
    ['not_installed', 'AI provider’s command-line tool is not installed'],
    ['licence', 'AI provider reported a licence problem'],
    ['repository_unavailable', 'The project repository is unavailable'],
    ['invalid_output', 'The agent did not return usable ideas'],
    ['generation_failed', 'Could not prepare ideas'],
  ] as const)('explains %s without silently substituting generic cards', async (error, explanation) => {
    const { hub } = setup({ ideas: { ...NO_IDEAS, status: 'unavailable', error } });
    await selectLeo(hub);
    expect(titles(hub)).toEqual([]);
    expect(hub.el.querySelector('.hub-ideas [role="alert"]')?.textContent).toContain(explanation);
    expect(button(hub.el, 'Try again')).toBeDefined();
  });

  it('says on each card whether it is a new feature or what it extends', async () => {
    const { hub } = setup({ ideas: { ...NO_IDEAS, ideas: IDEAS, status: 'ready' } });
    await selectLeo(hub);
    expect([...hub.el.querySelectorAll('.hub-action__kind')].map((el) => el.textContent)).toEqual(['Extends: Sign-in', 'New feature', 'New feature', 'New feature']);
  });

  it('shows an honest empty state and lets the person request ideas', async () => {
    const { hub, client } = setup({ ideas: { ...NO_IDEAS, status: 'empty' } });
    await selectLeo(hub);
    expect(titles(hub)).toEqual([]);
    expect(hub.el.querySelector('.hub-ideas [role="status"]')?.textContent).toContain('No strong feature idea from this agent right now');
    button(hub.el, 'Prepare ideas').click();
    expect(client.refreshHubSuggestions).toHaveBeenCalledWith('p1', 'a1');
  });

  it('refresh keeps the current cards until the new ideas arrive', async () => {
    const { hub, client, setIdeas } = setup({ ideas: READY });
    await selectLeo(hub);
    refreshButton(hub)!.click();
    expect(client.refreshHubSuggestions).toHaveBeenCalledWith('p1', 'a1');
    await tick();
    const spinning = refreshButton(hub)!;
    expect(spinning.getAttribute('aria-disabled')).toBe('true');
    expect(spinning.querySelector('i')!.classList.contains('bx-spin')).toBe(true);
    expect(titles(hub)).toEqual(ideaTitles);
    expect(hub.el.querySelectorAll('.hub-idea-skeleton')).toHaveLength(0);
    expect(client.hubSuggestions).toHaveBeenCalledTimes(1);

    setIdeas({ ...NO_IDEAS, ideas: [{ ...IDEAS[0]!, id: 'i5', title: 'Add a health endpoint' }] });
    hub.onEvent(ideasReady(['a1']));
    await tick();
    expect(titles(hub)).toEqual(['Add a health endpoint']);
    expect(refreshButton(hub)!.hasAttribute('aria-disabled')).toBe(false);
    expect(refreshButton(hub)!.querySelector('i')!.classList.contains('bx-spin')).toBe(false);
  });

  it('keeps the keyboard focus on the button for new ideas while it works and when the ideas arrive', async () => {
    const { hub, client, setIdeas } = setup({ ideas: READY });
    await selectLeo(hub);
    refreshButton(hub)!.focus();
    refreshButton(hub)!.click();
    expect(document.activeElement).toBe(refreshButton(hub));
    await tick();
    expect(document.activeElement).toBe(refreshButton(hub));
    // Pressed again while it works, it does nothing.
    refreshButton(hub)!.click();
    expect(client.refreshHubSuggestions).toHaveBeenCalledTimes(1);

    setIdeas({ ...NO_IDEAS, ideas: [{ ...IDEAS[0]!, id: 'i5', title: 'Add a health endpoint' }] });
    hub.onEvent(ideasReady(['a1']));
    await tick();
    expect(titles(hub)).toEqual(['Add a health endpoint']);
    expect(document.activeElement).toBe(refreshButton(hub));
  });

  it('keeps previous real ideas and exposes a generation failure after refreshing', async () => {
    const { hub, setIdeas } = setup({ ideas: READY });
    await selectLeo(hub);
    refreshButton(hub)!.click();
    await tick();
    expect(refreshButton(hub)!.getAttribute('aria-disabled')).toBe('true');
    setIdeas({ ...READY, status: 'failed', error: 'generation_failed' });
    hub.onEvent(ideasReady(['a1']));
    await tick();
    expect(refreshButton(hub)!.hasAttribute('aria-disabled')).toBe(false);
    expect(titles(hub)).toEqual(ideaTitles);
    expect(hub.el.querySelector('.hub-ideas [role="alert"]')?.textContent).toContain('Could not prepare ideas');
    expect(hub.el.querySelector('.hub-ideas [role="alert"]')?.textContent).toContain('Your previous ideas are still available');
  });

  it('does not resurrect ideas that the server withdrew after the project changed', async () => {
    const { hub, setIdeas } = setup({ ideas: READY });
    await selectLeo(hub);
    expect(titles(hub)).toEqual(ideaTitles);
    setIdeas({ ...NO_IDEAS, status: 'failed', error: 'generation_failed' });
    hub.onEvent(ideasReady(['a1']));
    await tick();
    expect(titles(hub)).toEqual([]);
    expect(hub.el.querySelector('.hub-ideas [role="alert"]')?.textContent).toContain('Could not prepare ideas');
  });

  it('preserves current ideas and exposes a failed refresh request inline', async () => {
    const { hub, client } = setup({ ideas: READY });
    await selectLeo(hub);
    client.refreshHubSuggestions.mockRejectedValueOnce(new ApiError(500, 'internal', 'Could not start', null));
    refreshButton(hub)!.click();
    await tick();
    expect(refreshButton(hub)!.hasAttribute('aria-disabled')).toBe(false);
    expect(titles(hub)).toEqual(ideaTitles);
    expect(hub.el.querySelector('.hub-ideas [role="alert"]')?.textContent).toContain('Could not start preparing ideas');
    button(hub.el, 'Try again').click();
    await tick();
    expect(client.refreshHubSuggestions).toHaveBeenCalledTimes(2);
    expect(status(hub)?.textContent).toBe('Preparing ideas…');
  });

  it('shows the idea text as text, not markup', async () => {
    const markup = '<img src=x onerror=alert(1)>';
    const { hub } = setup({ ideas: { ...NO_IDEAS, ideas: [{ ...IDEAS[0]!, title: markup, why: '<b>now</b>' }] } });
    await selectLeo(hub);
    const card = hub.el.querySelector('.hub-action')!;
    expect(card.querySelector('.hub-action__title')?.textContent).toBe(markup);
    expect(card.querySelector('.hub-action__text')?.textContent).toBe('<b>now</b>');
    expect(card.querySelector('img')).toBeNull();
    expect(card.querySelector('b')).toBeNull();
  });

  it('ignores an older answer that arrives after a newer one', async () => {
    const { hub, client } = setup({ ideas: READY });
    let late!: (info: HubSuggestionsInfo) => void;
    client.hubSuggestions.mockImplementationOnce(() => new Promise<HubSuggestionsInfo>((resolve) => { late = resolve; }));
    await hub.show('p1', 'Demo');
    await tick();
    (hub.el.querySelector('.hub-head') as HTMLButtonElement).click();
    hub.onEvent(ideasReady(['a1']));
    await tick();
    expect(titles(hub)).toEqual(ideaTitles);

    late({ ...NO_IDEAS, preparing: true });
    await tick();
    expect(titles(hub)).toEqual(ideaTitles);
    expect(status(hub)).toBeNull();
  });

  it('hands the hub the runtime events it reads: chat replies and the end of a batch of ideas', () => {
    // The shell routes these exclusively to the hub; work-item events also continue to the board.
    expect(isHubEvent('chat.message_completed')).toBe(true);
    expect(isHubEvent('hub.suggestions_ready')).toBe(true);
    expect(isHubEvent('hub.something_else')).toBe(false);
    expect(isHubEvent('work_item.created')).toBe(false);
  });

  it("does not show another project's ideas for the same agent", async () => {
    const { hub, client } = setup();
    client.hubSuggestions.mockImplementation(async (projectId: string) => (projectId === 'p1' ? READY : NO_IDEAS));
    await selectLeo(hub);
    expect(titles(hub)).toEqual(ideaTitles);

    await hub.show('p2', 'Other');
    await tick();
    (hub.el.querySelector('.hub-head') as HTMLButtonElement).click();
    expect(titles(hub)).toEqual([]);
    await tick();
    expect(titles(hub)).toEqual([]);
  });
});

describe('go-live in the Hub', () => {
  const withMergeQuestion = (publish: boolean) => {
    const env = setup({ conversations: [conversation()], tasks: [task({ status: 'awaiting_merge', path: 'chat', workItemIds: ['w1'], question: { kind: 'merge', text: 'All done and reviewed. Merge it into main?', branch: 'main', ...(publish ? { publish } : {}) } })] });
    localStorage.setItem('orqestria.hub.p1', 'c1');
    env.setStored([message({ id: 'u1', content: 'Add a health endpoint' }), message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Understood.', taskId: 't1' })]);
    return env;
  };
  const note = (n: NonNullable<ChatMessage['note']>) => noteText({ content: '', note: n });

  it('a merge question that also publishes offers Merge and publish first, then Merge only', async () => {
    const { hub, client } = withMergeQuestion(true);
    await hub.show('p1', 'Demo');
    const card = hub.el.querySelector('.hub-task')!;
    expect(card.querySelector('.hub-task__question')?.textContent).toBe(m.hub_task_question_merge_publish({ branch: 'main' }));
    const answers = [...card.querySelectorAll<HTMLButtonElement>('.hub-task__go')];
    expect(answers.map((b) => b.textContent)).toEqual([m.hub_task_merge_publish(), m.hub_task_merge_only()]);
    expect(answers[0]!.classList.contains('hub-task__go--recommended')).toBe(true);
    button(card, m.hub_task_merge_publish()).click();
    await tick();
    expect(client.answerTask).toHaveBeenCalledWith('t1', 'yes');
  });

  it('Merge only answers merge_only', async () => {
    const { hub, client } = withMergeQuestion(true);
    await hub.show('p1', 'Demo');
    button(hub.el.querySelector('.hub-task')!, m.hub_task_merge_only()).click();
    await tick();
    expect(client.answerTask).toHaveBeenCalledWith('t1', 'merge_only');
  });

  it('without go-live the merge card stays as it was', async () => {
    const { hub } = withMergeQuestion(false);
    await hub.show('p1', 'Demo');
    const answers = [...hub.el.querySelectorAll<HTMLButtonElement>('.hub-task .hub-task__go')];
    expect(answers.map((b) => b.querySelector('.hub-task__go-label')?.textContent ?? b.textContent)).toEqual([m.hub_task_merge(), m.hub_task_not_now()]);
  });

  it('each go-live note is worded', () => {
    expect(note({ kind: 'published', environment: 'live', url: 'https://shop.vercel.app', sha: 'abc', subject: 'Add', by: 'rules' })).toBe(m.hub_note_published_live({ url: 'https://shop.vercel.app' }));
    expect(note({ kind: 'published', environment: 'live', url: null, sha: 'abc', subject: 'Add', by: 'rules' })).toBe(m.hub_note_published_live_no_url());
    expect(note({ kind: 'published', environment: 'live', url: 'https://shop.vercel.app', sha: 'abc', subject: 'Add', by: 'person' })).toBe(m.hub_note_published_live_by_you({ url: 'https://shop.vercel.app' }));
    expect(note({ kind: 'published', environment: 'live', url: null, sha: 'abc', subject: 'Add', by: 'person' })).toBe(m.hub_note_published_live_by_you_no_url());
    expect(note({ kind: 'publish_waiting', reason: { code: 'merge_only' } })).toBe(m.hub_note_publish_waiting({ reason: m.hub_golive_reason_merge_only() }));
    expect(note({ kind: 'publish_waiting', reason: { code: 'not_covered', refusal: 'first_live' } })).toBe(m.hub_note_publish_waiting({ reason: m.hub_golive_refusal_first_live() }));
    expect(note({ kind: 'publish_waiting', reason: { code: 'not_covered', refusal: 'a_code_from_later' } })).toBe(m.hub_note_publish_waiting({ reason: m.hub_golive_refusal_no_rule() }));
    expect(note({ kind: 'publish_failed', environment: 'live' })).toBe(m.hub_note_publish_failed_live());
    expect(note({ kind: 'publish_failed', environment: 'test' })).toBe(m.hub_note_publish_failed_test());
    expect(note({ kind: 'publish_other_branch', branch: 'develop' })).toBe(m.hub_note_publish_other_branch({ branch: 'develop' }));
    // The English, for a reader who checks it reads well.
    expect(note({ kind: 'publish_waiting', reason: { code: 'merge_only' } })).toBe('Waiting for you to publish: You merged it without publishing. It goes live when you publish.');
  });

  it('says why work waits after a blocked, failed or rolled back publish, and what holds it', () => {
    expect(note({ kind: 'publish_waiting', reason: { code: 'busy' } })).toBe(m.hub_note_publish_waiting({ reason: m.hub_golive_reason_busy() }));
    expect(note({ kind: 'publish_waiting', reason: { code: 'publish_error' } })).toBe(m.hub_note_publish_waiting({ reason: m.hub_golive_reason_publish_error() }));
    expect(note({ kind: 'publish_waiting', reason: { code: 'rolled_back' } })).toBe(m.hub_note_publish_waiting({ reason: m.hub_golive_reason_rolled_back() }));
    expect(note({ kind: 'publish_waiting', reason: { code: 'behind', title: 'Order history' } })).toBe('Waiting for you to publish: “Order history” is held, and publishing this would take it live too.');
  });

  it('a waiting note quotes the rule line', () => {
    expect(note({ kind: 'publish_waiting', reason: { code: 'rules', reason: 'It changes the database.', quote: 'Work that changes the database waits for me.' } }))
      .toBe('Waiting for you to publish: It changes the database. Following the rules: “Work that changes the database waits for me.”');
  });
});


describe('Dynamic business confirmation',()=>{
  it.each(['en','hu','de'])('renders its confirmation and reason in %s instead of generic recovery wording',async(locale)=>{
    localStorage.setItem('orqestria.locale',locale);
    const question={kind:'unblock',businessCheck:true,text:'Stored business question',title:'Delivery',workItemId:'w1',speaker:'Cortex',choices:[{label:'Stored yes',instruction:'Stored yes instruction'},{label:'Stored no',instruction:'Stored no instruction'}],serious:true,why:'Stored reason',machineReason:{kind:'dynamic_business'}} as unknown as UnblockQuestion;
    expect(questionText(question)).toBe(m.srv_dynamic_hub_business_question());
    expect(unblockReasonText(question)).toBe(m.srv_dynamic_hub_business_waiting());
    const {hub}=setup({conversations:[conversation()],tasks:[task({status:'awaiting_unblock',question})],messages:[message({id:'r1',role:'assistant',author:'Cortex',content:'Delivery is ready.',taskId:'t1'})]});
    localStorage.setItem('orqestria.hub.p1','c1');
    await hub.show('p1','Demo');
    expect(hub.el.textContent).toContain(m.srv_dynamic_hub_business_yes());expect(hub.el.textContent).toContain(m.srv_dynamic_hub_business_no());
    expect(hub.el.textContent).not.toContain('Stored yes');
  });
});

it('opens live voice for Cortex and a Claude agent without changing the saved model', async () => {
  const { LiveVoiceDialog } = await import('../app/liveVoice');
  const seen: Array<{ id: string; name: string }> = [];
  const opening = vi.spyOn(LiveVoiceDialog.prototype, 'open').mockImplementation(async function (this: InstanceType<typeof LiveVoiceDialog>) {
    seen.push((this as unknown as { options: { agent: { id: string; name: string } } }).options.agent);
  });
  const { hub, client } = setup();
  Object.assign(client, { request: vi.fn(async () => ({ enabled: true })), providerHealth: vi.fn(async () => [{ provider: 'codex', installed: true, auth: { state: 'logged_in' } }]) });
  try {
    await hub.show('p1', 'Demo'); await tick();
    const mic = hub.el.querySelector<HTMLButtonElement>('[data-voice-open]')!;
    expect(mic.hidden).toBe(false); mic.click();
    expect(seen[0]?.id).toBe('cortex');
    hub.hide(); await hub.show('p1', 'Demo');
    (hub.el.querySelector('.hub-head') as HTMLButtonElement).click();
    hub.el.querySelector<HTMLButtonElement>('[data-voice-open]')!.click();
    expect(seen[1]?.id).toBe('a1');
    expect(team[0]?.provider).toBe('claude-code');
    expect(team[0]?.preferredModel).toBe('sonnet');
  } finally { hub.hide(); opening.mockRestore(); }
});

it.each([
  [false, 'logged_in'], [true, 'logged_out'], [true, 'unknown'], [true, 'error'],
])('disables live voice unless Codex is installed and signed in (%s, %s)', async (installed, state) => {
  const { LiveVoiceDialog } = await import('../app/liveVoice');
  const opening = vi.spyOn(LiveVoiceDialog.prototype, 'open').mockResolvedValue();
  const { hub, client } = setup();
  Object.assign(client, { request: vi.fn(async () => ({ enabled: true })), providerHealth: vi.fn(async () => [
    { provider: 'claude-code', installed: true, auth: { state: 'logged_in' } },
    { provider: 'codex', installed, auth: { state } },
  ]) });
  try {
    await hub.show('p1', 'Demo'); await tick();
    const mic = hub.el.querySelector<HTMLButtonElement>('[data-voice-open]')!;
    expect(mic.hidden).toBe(false);
    expect(mic.getAttribute('aria-disabled')).toBe('true');
    expect(mic.title).toBe(m.live_poc_connect_required());
    mic.click(); await tick();
    expect(opening).not.toHaveBeenCalled();
  } finally { hub.hide(); opening.mockRestore(); }
});
it('enables live voice when Codex is unavailable but Antigravity is installed and signed in', async () => {
  const { LiveVoiceDialog } = await import('../app/liveVoice');
  const opening = vi.spyOn(LiveVoiceDialog.prototype, 'open').mockResolvedValue();
  const { hub, client } = setup();
  Object.assign(client, { request: vi.fn(async () => ({ enabled: true })), providerHealth: vi.fn(async () => [
    { provider: 'codex', installed: false, auth: { state: 'logged_out' } },
    { provider: 'antigravity', installed: true, auth: { state: 'logged_in' } },
  ]) });
  try {
    await hub.show('p1', 'Demo'); await tick();
    const mic = hub.el.querySelector<HTMLButtonElement>('[data-voice-open]')!;
    expect(mic.hidden).toBe(false);
    expect(mic.getAttribute('aria-disabled')).toBe('false');
    mic.click();
    expect(opening).toHaveBeenCalledOnce();
  } finally { hub.hide(); opening.mockRestore(); }
});
it('refreshes live voice after returning from Codex connection setup and fails closed on probe errors', async () => {
  const { hub, client } = setup();
  const health = vi.fn(async () => [{ provider: 'codex', installed: true, auth: { state: 'logged_out' } }]);
  Object.assign(client, { request: vi.fn(async () => ({ enabled: true })), providerHealth: health });
  try {
    await hub.show('p1', 'Demo'); await tick();
    const mic = hub.el.querySelector<HTMLButtonElement>('[data-voice-open]')!;
    expect(mic.getAttribute('aria-disabled')).toBe('true');
    health.mockResolvedValue([{ provider: 'codex', installed: true, auth: { state: 'logged_in' } }]);
    window.dispatchEvent(new Event('focus')); await tick();
    expect(mic.getAttribute('aria-disabled')).toBe('false');
    expect(mic.title).toBe(m.live_poc_open());
    health.mockRejectedValue(new Error('probe unavailable'));
    window.dispatchEvent(new Event('focus')); await tick();
    expect(mic.getAttribute('aria-disabled')).toBe('true');
  } finally { hub.hide(); }
});


it('does not adopt a late voice conversation after starting a new chat', async () => {
  const { LiveVoiceDialog } = await import('../app/liveVoice');
  let adopted!: (id: string) => void;
  const opening = vi.spyOn(LiveVoiceDialog.prototype, 'open').mockImplementation(async function (this: InstanceType<typeof LiveVoiceDialog>) {
    adopted = (this as any).options.onConversation;
  });
  const { hub, client } = setup();
  Object.assign(client, { request: vi.fn(async () => ({ enabled: true })), providerHealth: vi.fn(async () => [{ provider: 'codex', installed: true, auth: { state: 'logged_in' } }]) });
  try {
    await hub.show('p1', 'Demo'); await tick();
    hub.el.querySelector<HTMLButtonElement>('[data-voice-open]')!.click();
    (hub as any).newChat();
    adopted('old-voice-conversation');
    expect((hub as any).conversationId).toBeNull();
  } finally { hub.hide(); opening.mockRestore(); }
});

it('starts voice from the desktop entry after checking availability', async () => {
  const { LiveVoiceDialog } = await import('../app/liveVoice');
  const opening = vi.spyOn(LiveVoiceDialog.prototype, 'open').mockResolvedValue();
  const { hub, client } = setup();
  Object.assign(client, { request: vi.fn(async () => ({ enabled: true })), providerHealth: vi.fn(async () => [{ provider: 'codex', installed: true, auth: { state: 'logged_in' } }]) });
  try {
    await hub.show('p1', 'Demo');
    await hub.openLiveVoice();
    expect(opening).toHaveBeenCalledOnce();
  } finally { hub.hide(); opening.mockRestore(); }
});

it('renders a plain-language summary, collapsed technical details, clickable choices, and a free-text answer input on stuck task cards in chat', async () => {
  localStorage.setItem('orqestria.locale', 'hu');
  const recovery = { runId: 'r1', workItemId: 'w1', attemptId: 'a1', caseKey: 'a'.repeat(64), inputHash: 'b'.repeat(64), operationGeneration: 3 };
  const question = {
    kind: 'unblock' as const,
    recovery,
    text: 'stuck',
    workItemId: 'w1',
    title: 'Tárhely-folyamat átépítése',
    speaker: 'Anna',
    block: {
      code: 'review_repeated' as const,
      phase: 'implementation',
      findings: [
        'docs/elokeszites/ux/vazlat-adat.js:290: A gyökérútvonal továbbra is a Képernyőtérképet nyitja meg.',
        'docs/elokeszites/ux-csomag-atadas.md:74: A két vázlat böngészős bejárása nem történt meg.',
      ],
    },
    why: null,
    serious: false,
    choices: [
      { label: 'Nyitott pontok javítása', instruction: 'Fix all open findings', reason: 'Lépésről lépésre' },
      { label: 'Jelenlegi változat elfogadása', instruction: 'Accept current state', reason: 'Haladjunk tovább' },
    ],
  };
  const stuckTask = task({ id: 't-stuck', title: 'Tárhely-folyamat átépítése', status: 'awaiting_unblock', path: 'chat', workItemIds: ['w1'], question });
  const env = setup({ conversations: [conversation()], tasks: [stuckTask] });
  localStorage.setItem('orqestria.hub.p1', 'c1');
  env.setStored([message({ id: 'u1', content: 'Add a health endpoint' }), message({ id: 'r1', role: 'assistant', author: 'Cortex', content: 'Understood.', taskId: 't-stuck' })]);
  const { hub, client } = env;
  try {
    await hub.show('p1', 'Demo');
    const card = hub.el.querySelector<HTMLElement>('.hub-task')!;
    const summary = card.querySelector<HTMLElement>('.hub-task__why')!;
    expect(summary).not.toBeNull();
    expect(summary.textContent).toContain('A csapat elkészítette és ellenőrizte a módosítást');

    const details = card.querySelector<HTMLDetailsElement>('details.hub-task__details')!;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')?.textContent).toContain('Részletes technikai megállapítások (2)');
    expect(details.querySelectorAll('li')).toHaveLength(2);

    const ownInput = card.querySelector<HTMLInputElement>('.hub-task__own-input')!;
    const ownSend = card.querySelector<HTMLButtonElement>('.hub-task__own-send')!;
    expect(ownInput).not.toBeNull();
    expect(ownSend.disabled).toBe(true);
    ownInput.value = 'Csak az Ügyfelek útvonalat javítsátok, a többit hagyjátok';
    ownInput.dispatchEvent(new Event('input'));
    expect(ownSend.disabled).toBe(false);
    ownSend.click();
    await tick();
    expect(client.unblockTask).toHaveBeenCalledWith(
      't-stuck',
      { instruction: 'Csak az Ügyfelek útvonalat javítsátok, a többit hagyjátok' },
      recovery,
    );
  } finally {
    localStorage.removeItem('orqestria.locale');
    hub.hide();
  }
});

it('renders option descriptions inside the buttons, paginates multi-question cards, and provides text and voice question consultation', async () => {
  localStorage.setItem('orqestria.locale', 'hu');
  const { LiveVoiceDialog } = await import('../app/liveVoice');
  const voicePrompts: Array<string | undefined> = [];
  const opening = vi.spyOn(LiveVoiceDialog.prototype, 'open').mockImplementation(async function (this: InstanceType<typeof LiveVoiceDialog>) {
    voicePrompts.push((this as unknown as { options: { prompt?: string } }).options.prompt);
  });
  const recovery = { runId: 'r1', workItemId: 'w1', attemptId: 'a1', caseKey: 'a'.repeat(64), inputHash: 'b'.repeat(64), operationGeneration: 3 };
  const stuckTask = task({
    id: 't-stuck',
    title: 'Tárhely-folyamat átépítése',
    status: 'awaiting_unblock',
    path: 'chat',
    workItemIds: ['w1'],
    question: {
      kind: 'unblock',
      recovery,
      text: 'stuck',
      workItemId: 'w1',
      title: 'Tárhely-folyamat átépítése',
      speaker: 'Anna',
      why: null,
      serious: false,
      choices: [
        { label: 'Javítsák ki a nyitott pontokat lépésről lépésre', instruction: 'Fix all', reason: 'A kivitelező menjen végig a fennmaradó észrevételeken' },
        { label: 'Jó lesz így, haladjanak tovább', instruction: 'Accept', reason: 'A fennmaradó észrevételek ne tartsák fel a lezárást' },
      ],
    },
  });
  const multiAskReply = message({
    id: 'r-multi',
    role: 'assistant',
    author: 'Cortex',
    content: [
      'Néhány nyitott kérdés maradt.',
      '',
      '1. Hogyan szabályozzuk a projektfelelős hatáskörét?',
      '- Egységesen a meglévő szintekre építve (Auto: csak javasol, Autonomous: +20%)',
      '- Külön választható kapcsolóval (Javasló: 0% / Hiánypótló: +20%)',
      '',
      '2. Mi legyen az alapértelmezett kvóta?',
      '- 10% tartalék',
      '- 20% tartalék',
    ].join('\n'),
  });
  const env = setup({ conversations: [conversation()], tasks: [stuckTask], messages: [message({ id: 'u1', content: 'Indulhat?' }), multiAskReply] });
  localStorage.setItem('orqestria.hub.p1', 'c1');
  Object.assign(env.client, {
    request: vi.fn(async () => ({ enabled: true })),
    providerHealth: vi.fn(async () => [{ provider: 'codex', installed: true, auth: { state: 'logged_in' } }]),
  });
  try {
    await env.hub.show('p1', 'Demo');
    await tick();

    // 1. Option buttons in stuck task card contain their descriptions inside the button
    const taskCard = env.hub.el.querySelector<HTMLElement>('.hub-task')!;
    const goButtons = [...taskCard.querySelectorAll<HTMLButtonElement>('.hub-task__go')];
    expect(goButtons[0]!.querySelector('.hub-task__go-label')?.textContent).toBe('Javítsák ki a nyitott pontokat lépésről lépésre');
    expect(goButtons[0]!.querySelector('.hub-task__reason')?.textContent).toBe('A kivitelező menjen végig a fennmaradó észrevételeken');

    // 2. Task card consultation icons (chat & voice) with exact Hungarian tooltips
    const taskChatConsult = taskCard.querySelector<HTMLButtonElement>('[data-question-consult="chat"]')!;
    const taskVoiceConsult = taskCard.querySelector<HTMLButtonElement>('[data-question-consult="voice"]')!;
    expect(taskChatConsult).not.toBeNull();
    expect(taskVoiceConsult).not.toBeNull();
    expect(taskVoiceConsult.hidden).toBe(false);
    expect(taskChatConsult.title).toBe('Konzultáció a kérdésről');
    expect(taskVoiceConsult.title).toBe('Beszéd konzultáció a kérdésről');

    taskVoiceConsult.click();
    expect(voicePrompts[0]).toContain('Javítsák ki a nyitott pontokat lépésről lépésre');

    // 3. Multi-question pagination in .hub-ask card
    const askCard = env.hub.el.querySelector<HTMLElement>('.hub-ask:not(.hub-next-steps)')!;
    expect(askCard.querySelector('.hub-ask__step')?.textContent).toBe('1/2');
    expect(askCard.querySelector('.hub-ask__question')?.textContent).toBe('Hogyan szabályozzuk a projektfelelős hatáskörét?');
    const nextBtn = askCard.querySelector<HTMLButtonElement>('[data-ask-next]')!;
    nextBtn.click();
    const askCardPage2 = env.hub.el.querySelector<HTMLElement>('.hub-ask:not(.hub-next-steps)')!;
    expect(askCardPage2.querySelector('.hub-ask__step')?.textContent).toBe('2/2');
    expect(askCardPage2.querySelector('.hub-ask__question')?.textContent).toBe('Mi legyen az alapértelmezett kvóta?');

    // 4. Clicking chat consultation explains the question and options
    const askChatConsult = askCardPage2.querySelector<HTMLButtonElement>('[data-question-consult="chat"]')!;
    expect(askChatConsult.title).toBe('Konzultáció a kérdésről');
    askChatConsult.click();
    await tick();
    expect(env.client.sendChat).toHaveBeenCalledWith('p1', expect.objectContaining({
      message: expect.stringContaining('Mi legyen az alapértelmezett kvóta?'),
    }));
  } finally {
    opening.mockRestore();
    localStorage.removeItem('orqestria.locale');
    env.hub.hide();
  }
});

it('collapses long user messages with a Show more toggle while leaving short ones intact', async () => {
  localStorage.setItem('orqestria.locale', 'hu');
  const longText = Array.from({ length: 8 }, (_, i) => `Ez a ${i + 1}. részletes követelmény a felület felépítéséhez és a szűrőkhöz.`).join('\n');
  const env = setup({
    conversations: [conversation()],
    messages: [
      message({ id: 'u-short', content: 'Rövid kérdés' }),
      message({ id: 'u-long', content: longText }),
    ],
  });
  localStorage.setItem('orqestria.hub.p1', 'c1');
  try {
    await env.hub.show('p1', 'Demo');
    const userBubbles = [...env.hub.el.querySelectorAll<HTMLElement>('.hub-msg--user .hub-bubble')];
    expect(userBubbles).toHaveLength(2);
    expect(userBubbles[0]!.querySelector('[data-user-more]')).toBeNull();
    expect(userBubbles[0]!.textContent).toBe('Rövid kérdés');

    const moreBtn = userBubbles[1]!.querySelector<HTMLButtonElement>('[data-user-more]')!;
    expect(moreBtn).not.toBeNull();
    expect(moreBtn.getAttribute('aria-expanded')).toBe('false');
    expect(moreBtn.textContent).toBe('Több megjelenítése');
    expect(userBubbles[1]!.classList.contains('is-collapsed')).toBe(true);

    moreBtn.click();
    const expandedBubble = env.hub.el.querySelectorAll<HTMLElement>('.hub-msg--user .hub-bubble')[1]!;
    const lessBtn = expandedBubble.querySelector<HTMLButtonElement>('[data-user-more]')!;
    expect(expandedBubble.classList.contains('is-collapsed')).toBe(false);
    expect(lessBtn.getAttribute('aria-expanded')).toBe('true');
    expect(lessBtn.textContent).toBe('Kevesebb megjelenítése');
  } finally {
    localStorage.removeItem('orqestria.locale');
    env.hub.hide();
  }
});

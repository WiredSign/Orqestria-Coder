import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHub } from '../app/agentHub';
import { OrqestriaClient, type ChatTask, type ChatConversation } from '../src/client/api';
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const flush = async () => { for (let i = 0; i < 8; i++) await tick(); };
afterEach(() => { vi.unstubAllGlobals(); document.body.replaceChildren(); localStorage.clear(); });
async function setup() {
  const settings = { onTask: 'ask' as const, planningOpinions: 0, reviewRounds: 1, restarts: 0, strictness: 'balanced' as const, mergeAtEnd: true, mergeBranch: null };
  const conversation: ChatConversation = { id: 'c1', projectId: 'p1', agentId: null, title: 'Client notes', createdBy: 'person', createdAt: '', updatedAt: '', lastMessage: '', running: false };
  let task: ChatTask = { id: 't1', conversationId: 'c1', speakerAgentId: null, originMessageId: 'm1', title: 'Client notes', summary: 'Save client notes', consult: [], path: 'chat', autonomy: 'auto', status: 'awaiting_start', spec: null, workItemIds: ['w1'], question: { kind: 'start', text: 'Start?', reason: null, roadmap: { expectedVersion: 7, proposals: [{ id: 'r1', path: 'Clients › Notes' }, { id: 'r2', path: 'Clients › Exports' }] } }, settings, error: null, dismissed: false, createdAt: '', updatedAt: '' };
  const bodies: unknown[] = [];
  const real = new OrqestriaClient({ token: 'test' });
  let stale = false;
  vi.stubGlobal('fetch', async (_url: string, request: RequestInit) => {
    bodies.push(JSON.parse(String(request.body)));
    if (stale) {
      stale = false;
      task = { ...task, question: { kind: 'start', text: 'Start?', reason: null, roadmap: { expectedVersion: 8, proposals: [{ id: 'r1', path: 'Customers › Notes' }, { id: 'r2', path: 'Customers › Exports' }] } } };
      return new Response(JSON.stringify({ error: { code: 'conflict', message: 'Review the refreshed options', details: {} } }), { status: 409 });
    }
    task = { ...task, status: 'running', question: null };
    return new Response(JSON.stringify(task), { status: 200 });
  });
  const client = {
    team: async () => [], skills: async () => [], cortex: async () => ({ provider: 'claude-code', label: 'Claude Code', candidates: [{ provider: 'claude-code', label: 'Claude Code', state: 'ready' }] }),
    chats: async () => [conversation], chat: async () => ({ conversation, messages: [{ id: 'm1', conversationId: 'c1', role: 'user', author: 'person', agentId: null, content: 'Build notes', status: 'done', error: null, provider: null, model: null, skillId: null, proposals: [], invitedBy: null, effort: null, createdAt: '', completedAt: null }], tasks: [task] }),
    hubSettings: async () => ({ settings, defaults: settings, limits: { planningOpinions: [0, 5], reviewRounds: [1, 10], restarts: [0, 5] }, branches: { branches: ['main'], main: 'main' } }),
    hubSuggestions: async () => ({ ideas: [], preparing: false, emptyRepo: false, needsGoal: false }),
    answerTask: real.answerTask,
  };
  const hub = new AgentHub({ client: client as unknown as OrqestriaClient, openWorkItem: () => {}, workingAgentIds: () => new Set() });
  document.body.append(hub.el);
  hub.openConversation('c1');
  await hub.show('p1', 'Clients');
  await flush();
  return { hub, bodies, expire: () => { stale = true; } };
}
const boxes = () => [...document.querySelectorAll<HTMLInputElement>('.hub-task__roadmap input[type="checkbox"]')];
const start = () => [...document.querySelectorAll<HTMLButtonElement>('.hub-task__go')].find((button) => button.textContent === 'Start now')!;
describe('task start Roadmap choices', () => {
  it('shows checked paths and sends their IDs and displayed version on the real client request', async () => {
    const { bodies } = await setup();
    expect(boxes()).toHaveLength(2);
    expect(boxes().every((box) => box.checked)).toBe(true);
    expect(document.querySelector('.hub-task__roadmap')?.textContent).toBe('Add to Roadmap too: Clients › Notes');
    start().click(); await flush();
    expect(bodies).toEqual([{ answer: 'yes', roadmapProposalIds: ['r1', 'r2'], roadmapVersion: 7 }]);
  });
  it('sends an empty explicit selection when every box is unchecked', async () => {
    const { bodies } = await setup();
    expect(boxes()).toHaveLength(2);
    for (const box of boxes()) box.click();
    start().click(); await flush();
    expect(bodies).toEqual([{ answer: 'yes', roadmapProposalIds: [], roadmapVersion: 7 }]);
  });
  it('reloads stale approval without losing unchecked choices and requires another click', async () => {
    const { bodies, expire } = await setup();
    expect(boxes()).toHaveLength(2);
    boxes()[1]!.click(); expire(); start().click(); await flush();
    expect(bodies).toHaveLength(1);
    expect(document.querySelector('.hub-task__roadmap')?.textContent).toContain('Customers › Notes');
    expect(boxes().map((box) => box.checked)).toEqual([true, false]);
    start().click(); await flush();
    expect(bodies[1]).toEqual({ answer: 'yes', roadmapProposalIds: ['r1'], roadmapVersion: 8 });
  });
});

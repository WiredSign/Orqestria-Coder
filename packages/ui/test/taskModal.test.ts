import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getLocale, m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskModal } from '../app/taskModal';
import { ApiError, type DynamicConsult, type OrqestriaClient, type RunDetail, type ServerAgent, type ServerCard, type ServerWorkflow, type WorkflowStep, type WorkItemDetail } from '../src/client/api';
import { locales } from '../src/index';

const tick = () => new Promise((r) => setTimeout(r, 0));
it('links a decision read to the document revision, independently of the decision lifecycle version',async()=>{
 const run={id:'r1',state:'active',template:'task',phases:['implementation'],currentPhaseIndex:0,blockedReason:null,executionCount:1,attempts:[{id:'read-attempt',phase:'implementation',attempt:1,state:'executing',leadAgentId:'a1',reviews:[],knowledgeReads:[{documentId:'decision-log',documentVersion:5,decisionId:'choice',version:1,offset:0,deliveredChars:50}]}]} as unknown as RunDetail;
 const {modal,dialog}=setup({run,item:{state:'running'},card:{state:'running'}});await modal.open('w1');
 button(dialog(),'Activity')?.click();await tick();
 expect(dialog().querySelector('a[href="#/knowledge/doc/decision-log/v/5"]')).not.toBeNull();
});
const team = [
  { id: 'a1', name: 'Leo', role: 'Lead developer', avatarUrl: null, provider: 'claude-code', active: true },
  { id: 'a2', name: 'Maya', role: 'Code reviewer', avatarUrl: null, provider: 'codex', active: true },
  { id: 'a3', name: 'Nova', role: 'QA reviewer', avatarUrl: null, provider: 'antigravity', active: true },
] as unknown as ServerAgent[];

function card(over: Partial<ServerCard> = {}): ServerCard {
  return {
    id: 'w1', title: 'Cache the build status', type: 'task', priority: 'medium', state: 'ready', phase: null, parent: null, lead: null, reviewers: [],
    commentCount: 0, subtasks: [], workingAgent: null, reviewVerdict: null, dependsOn: [], runState: null, blockedReason: null, pendingApprovalId: null, progress: null, ...over,
  };
}
function item(over: Partial<WorkItemDetail> = {}): WorkItemDetail {
  return {
    id: 'w1', projectId: 'p1', parentId: null, type: 'task', title: 'Cache the build status', description: '## Goal\n\nKeep it **fast**. [docs](https://example.com) [bad](javascript:alert(1))',
    acceptance: ['Status is cached for 60 s'], priority: 'medium', state: 'ready', template: null, preferredLeadAgentId: null, allocationMode: 'auto',
    manualReviewerIds: [], approvalPhases: [], source: 'user', version: 1, createdAt: '2026-10-17T00:00:00Z', updatedAt: '2026-10-17T00:00:00Z', createdBy: 'user', ...over,
  };
}

function workflow(key: string, name: string, defaultFor: string[], steps: Array<string | WorkflowStep>, over: Partial<ServerWorkflow> = {}): ServerWorkflow {
  return {
    id: `id_${key}`, key, name, defaultFor, steps: steps.map((s) => (typeof s === 'string' ? { type: s } : s)), builtIn: !key.startsWith('wf_'), version: 1, archivedAt: null, ...over,
  };
}
const TASK_STEPS = ['specification', 'design', 'implementation_plan', 'implementation', 'testing', 'documentation'];
/** The workflows the runtime lists: two built-ins and a custom one. `gated` puts a gate on those steps of the Full workflow. */
function workflows(gated: string[] = []): ServerWorkflow[] {
  return [
    workflow('task', 'Full workflow', ['task'], TASK_STEPS.map((type) => (gated.includes(type) ? { type, gate: true } : { type }))),
    workflow('small', 'Small task', ['subtask'], ['implementation', 'testing', 'documentation']),
    workflow('wf_ab12cd34', 'Docs only', [], ['documentation']),
  ];
}
const BUG = workflow('bug', 'Bug fix', ['bug'], ['diagnosis', 'fix_plan', 'fix', 'regression', 'documentation']);

function setup(options: { card?: Partial<ServerCard>; item?: Partial<WorkItemDetail>; run?: RunDetail | null; workflows?: ServerWorkflow[]; proposals?: unknown[] | Error; openDocument?: (id: string) => void; openScheduled?: () => void; openRoadmap?: (id: string) => void; others?: ServerCard[] } = {}) {
  let current = item(options.item);
  const cards = new Map([['w1', card(options.card)], ...(options.others ?? []).map((c) => [c.id, c] as const)]);
  const client = {
    workItem: vi.fn(async () => current),
    updateWorkItem: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
      current = { ...current, ...patch } as WorkItemDetail;
      if (patch.allocation) {
        const a = patch.allocation as { mode: WorkItemDetail['allocationMode']; leadAgentId?: string | null; reviewerAgentIds?: string[] };
        current = { ...current, allocationMode: a.mode, preferredLeadAgentId: a.leadAgentId ?? null, manualReviewerIds: a.reviewerAgentIds ?? [] };
      }
      return current;
    }),
    run: vi.fn(async () => options.run ?? null),
    browserWaits: vi.fn(async () => [] as unknown[]),
    team: vi.fn(async () => team),
    stale: vi.fn(async () => []),
    conversation: vi.fn(async () => [{ at: '2026-10-17T00:00:00Z', kind: 'lead', author: 'Leo', agentId: 'a1', title: 'implementation', body: 'Added the **cache**.' }]),
    attachmentUrl: vi.fn(async (id: string) => `blob:${id}`),
    start: vi.fn(async () => ({})),
    pause: vi.fn(async () => ({})),
    resume: vi.fn(async () => ({})),
    request: vi.fn(async () => ({})),
    transition: vi.fn(async () => ({})),
    cancel: vi.fn(async () => ({})),
    postComment: vi.fn(async () => ({ effect: 'The agents read it at their next step.' })),
    createWorkItem: vi.fn(async () => ({ id: 'w9' })),
    workflows: vi.fn(async (): Promise<ServerWorkflow[]> => options.workflows ?? workflows()),
    workItemProposals: vi.fn(async () => {
      if (options.proposals instanceof Error) throw options.proposals;
      return options.proposals ?? [];
    }),
  };
  const modal = new TaskModal({ client: client as unknown as OrqestriaClient, messages: locales.en, card: (id) => cards.get(id), cards: () => [...cards.values()], ...(options.openDocument ? { openDocument: options.openDocument } : {}), ...(options.openScheduled ? { openScheduled: options.openScheduled } : {}), ...(options.openRoadmap ? { openRoadmap: options.openRoadmap } : {}) });
  const dialog = () => document.querySelector('dialog.task-modal') as HTMLDialogElement;
  return { modal, client, dialog };
}

const button = (root: ParentNode, text: string) => [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as HTMLButtonElement;
const label = (root: ParentNode, name: string) => [...root.querySelectorAll('.td-meta__cell')].find((c) => c.querySelector('.td-meta__label')?.textContent === name) as HTMLElement;
const menuItem = (root: ParentNode, name: string) =>
  [...root.querySelectorAll('.td-menu__item')].find((i) => i.querySelector('.td-menu__label')!.textContent === name) as HTMLButtonElement;
const menuLabels = (root: ParentNode) => [...root.querySelectorAll('.td-menu__item .td-menu__label')].map((l) => l.textContent);
const chips = (root: ParentNode) => [...root.querySelectorAll('.td-gate')] as HTMLButtonElement[];
const chipNames = (root: ParentNode, pressed?: boolean) => chips(root).filter((c) => pressed === undefined || (c.getAttribute('aria-pressed') === 'true') === pressed).map((c) => c.textContent);

afterEach(() => document.querySelectorAll('dialog').forEach((d) => d.remove()));

describe('Work item modal (ContentTrail task detail)', () => {
  it.each([['  The tables mix two currencies.  ', 'The tables mix two currencies.'], ['', undefined]])('asks why a run is stopped and passes the reason on (%j)', async (typed, sent) => {
    const { modal, client, dialog } = setup({ item: { state: 'running' }, card: { state: 'running' }, run: runOf('active', 'task', ['implementation']) });
    await modal.open('w1');
    (dialog().querySelector('.td-more') as HTMLButtonElement).click();
    await tick();
    menuItem(dialog(), 'Cancel work item').click();
    await tick();
    const ask = document.querySelector('dialog.delete-confirm-overlay') as HTMLDialogElement;
    expect(client.cancel).not.toHaveBeenCalled();
    const field = ask.querySelector('textarea') as HTMLTextAreaElement;
    expect(ask.querySelector('label')!.textContent).toContain('Why');
    field.value = typed;
    (ask.querySelector('.dc-btn-delete') as HTMLButtonElement).click();
    await tick();
    expect(client.cancel).toHaveBeenCalledExactlyOnceWith('w1', sent);
  });

  it('refreshes during continuous run events without overlapping slow requests', async () => {
    const { modal, client, dialog } = setup({ item: { state: 'running' }, card: { state: 'running' } });
    await modal.open('w1');
    const initialCalls = client.workItem.mock.calls.length;
    vi.useFakeTimers();
    try {
      let finish: ((value: WorkItemDetail) => void) | undefined;
      client.workItem.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      for (let index = 0; index < 12; index++) {
        modal.refreshSoon();
        await vi.advanceTimersByTimeAsync(100);
      }
      // A stream that never becomes quiet must still start a refresh within one window.
      expect(client.workItem.mock.calls.length).toBe(initialCalls + 1);
      finish!(item({ state: 'done' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(dialog().textContent).toContain('Done');
      await vi.advanceTimersByTimeAsync(400);
      expect(client.workItem.mock.calls.length).toBe(initialCalls + 2);
      modal.close();
      const closedCalls = client.workItem.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(client.workItem.mock.calls.length).toBe(closedCalls);
    } finally { modal.close(); vi.useRealTimers(); }
  });

  it('shows a scheduled reviewer wait without a manual model-change or retry instruction', async () => {
    const { modal, dialog, client } = setup({ card: { state: 'blocked' }, run: {
      id: 'r1', state: 'blocked', template: 'small', phases: ['implementation'], currentPhaseIndex: 0,
      blockedReason: 'Exact review model unavailable', blockedDetail: { code: 'no_engine', agent: 'Maya', engines: [] },
      executionCount: 1, attempts: [], recoveryActivity: { state: 'waiting', condition: 'provider', until: '2026-12-08T12:00:00Z' },
    } as unknown as RunDetail });
    client.conversation.mockResolvedValue([{ at: '2026-12-08T11:59:00Z', kind: 'milestone', author: 'orchestrator', agentId: null, title: 'run blocked', body: 'Exact review model unavailable', block: { code: 'no_engine', agent: 'Maya', engines: [] } }] as never);
    await modal.open('w1');
    const banner = dialog().querySelector('.td-banners .td-banner') ?? dialog().querySelector('.td-banner');
    expect(banner?.classList.contains('td-banner--waiting')).toBe(true);
    expect(dialog().textContent).not.toContain('choose an available one');
    expect(banner?.textContent).not.toContain('change');
    // Main: a wait the runtime ends by itself has no recovery panel; its banner says what it waits for and when it checks.
    expect(dialog().querySelector('.td-recovery')).toBeNull();
    expect(banner?.querySelector('.td-banner__sub')?.textContent).toContain('checks availability');
    expect(dialog().querySelector('.td-recovery__answer')).toBeNull();
    expect(dialog().querySelectorAll('.td-recovery__choice')).toHaveLength(0);
    expect(button(dialog(), 'Retry')).toBeUndefined();
    expect(button(dialog(), 'Continue with this instruction')).toBeUndefined();
    expect(client.resume).not.toHaveBeenCalled();
  });

  it('lets the person continue now a run the lead set waiting for another task', async () => {
    const { modal, dialog, client } = setup({ card: { state: 'blocked' }, run: {
      id: 'r1', state: 'blocked', template: 'dynamic', phases: ['dynamic'], currentPhaseIndex: 0,
      blockedReason: 'lead execution failed', blockedDetail: { code: 'execution_failed', role: 'lead', agent: 'Otto', error: 'isolation_unavailable' },
      executionCount: 1, attempts: [], recoveryActivity: { state: 'waiting', condition: 'dependency', subject: 'Other task', until: '2026-12-15T00:00:00Z' },
    } as unknown as RunDetail });
    client.conversation.mockResolvedValue([] as never);
    await modal.open('w1');
    const now = button(dialog(), m.task_recovery_continue_now());
    expect(now).toBeDefined();
    now!.click();
    await vi.waitFor(() => expect(client.request).toHaveBeenCalledWith('POST', '/api/work-items/w1/resume', {}));
  });

  // A Finance run of 2026-12-15 waited a day for an agent task in the Backlog: the card promised "the team checks",
  // and nothing told the person that the awaited task never starts by itself.
  it('says an awaited task in the Backlog does not move by itself, and starts it with one button', async () => {
    const { modal, dialog, client } = setup({ card: { state: 'blocked' }, run: {
      id: 'r1', state: 'blocked', template: 'dynamic', phases: ['dynamic'], currentPhaseIndex: 0,
      blockedReason: 'Tests still fail', executionCount: 1, attempts: [],
      recoveryActivity: { state: 'waiting', condition: 'dependency', subject: 'Restore the test machine', subjectId: 'w2', subjectState: 'backlog', until: '2026-12-15T00:00:00Z' },
    } as unknown as RunDetail });
    client.conversation.mockResolvedValue([] as never);
    await modal.open('w1');
    expect(dialog().textContent).toContain(m.task_recovery_wait_dependency_idle({ task: 'Restore the test machine' }));
    button(dialog(), m.task_recovery_start_dependency())!.click();
    await vi.waitFor(() => expect(client.start).toHaveBeenCalledWith('w2'));
  });

  it('says an awaited task that is stuck itself holds this work, and opens it with one button', async () => {
    // 2026-12-15: a merge waited on a task that was stuck itself and waited on a third; the card said it goes on "when it is ready".
    const { modal, dialog, client } = setup({ card: { state: 'blocked' }, others: [card({ id: 'w2', title: 'Restore the test machine', state: 'blocked' })], run: {
      id: 'r1', state: 'blocked', template: 'dynamic', phases: ['dynamic'], currentPhaseIndex: 0,
      blockedReason: 'Tests still fail', executionCount: 1, attempts: [],
      recoveryActivity: { state: 'waiting', condition: 'dependency', subject: 'Restore the test machine', subjectId: 'w2', subjectState: 'blocked', until: '2026-12-15T00:00:00Z' },
    } as unknown as RunDetail });
    client.conversation.mockResolvedValue([] as never);
    await modal.open('w1');
    expect(dialog().textContent).toContain(m.task_recovery_wait_dependency_stuck({ task: 'Restore the test machine' }));
    expect(button(dialog(), m.task_recovery_continue_now())).toBeFalsy();
    const open = vi.spyOn(modal, 'open');
    button(dialog(), m.task_recovery_open_dependency())!.click();
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith('w2'));
    expect(client.start).not.toHaveBeenCalled();
  });

  it('shows on a Backlog task which work waits for it, and starts it from there', async () => {
    const waiting = card({ id: 'w3', title: 'Build the portfolio', state: 'blocked', dependsOn: ['w1'] });
    const { modal, dialog, client } = setup({ card: { state: 'backlog' }, item: { state: 'backlog' }, others: [waiting] });
    await modal.open('w1');
    expect(label(dialog(), m.task_meta_waited_on_by())?.textContent).toContain('Build the portfolio');
    expect(dialog().textContent).toContain(m.task_waited_on_idle({ tasks: 'Build the portfolio' }));
    button(dialog(), m.task_start_waited_on())!.click();
    await vi.waitFor(() => expect(client.start).toHaveBeenCalledWith('w1'));
  });

  it.each(['verify', 'challenge', 'ideate'] as const)('labels the completed reviewer seat as a role, not live %s activity', async mode => {
    const { modal, dialog } = setup({ card: { state: 'done' }, item: { state: 'done' }, run: {
      id: 'r1', state: 'completed', template: 'small', phases: ['implementation'], currentPhaseIndex: 0,
      blockedReason: null, executionCount: 2, attempts: [{ id: 'a', phase: 'implementation', attempt: 1, state: 'complete',
        leadAgentId: 'a1', reviewerAgentIds: ['a2'], reviews: [], selection: { reviewers: [{ agentId: 'a2', mode }] } }],
    } as unknown as RunDetail });
    await modal.open('w1');
    expect(dialog().querySelector('.td-people')?.textContent).toContain('Review role:');
    expect(dialog().querySelector('.td-steps__live')).toBeNull();
    expect(dialog().querySelector('.td-recovery')).toBeNull();
  });

  it('shows unknown technical diagnosis as team work, without retry or invented decisions', async () => {
    const { modal, dialog } = setup({ card: { state: 'blocked' }, run: {
      id: 'r1', state: 'blocked', template: 'dynamic', phases: ['dynamic'], currentPhaseIndex: 0,
      blockedReason: 'The source dataset cannot be read', blockedDetail: null, executionCount: 2, attempts: [],
      recoveryActivity: { state: 'diagnosing', agent: 'Mira' },
    } as unknown as RunDetail });
    await modal.open('w1');
    expect(dialog().querySelector('.td-banner__summary')?.textContent).toContain('Mira');
    expect(dialog().querySelector('.td-recovery__summary')?.textContent).toContain('Mira');
    expect(dialog().querySelectorAll('.td-recovery__choice')).toHaveLength(0);
    expect(button(dialog(), 'Retry')).toBeUndefined();
    expect(button(dialog(), 'Continue with this instruction')).toBeUndefined();
  });

  it('keeps historical blocking facts without asking for a decision again', async () => {
    const { modal, dialog, client } = setup({ card: { state: 'running' }, run: {
      id: 'r1', state: 'active', template: 'dynamic', phases: ['dynamic'], currentPhaseIndex: 0,
      blockedReason: null, executionCount: 2, attempts: [],
    } });
    client.conversation.mockResolvedValue([{ at: '2026-10-17T00:00:00Z', kind: 'milestone', author: 'orchestrator', agentId: null,
      title: 'run blocked', body: 'The external dataset could not be verified because its metadata and the downloaded source did not agree; this observation belongs to the previous attempt.' }] as never);
    await modal.open('w1');
    const history = dialog().querySelector('.td-comment__body')!;
    expect(history.textContent).not.toContain(m.task_block_summary_generic());
    expect(history.querySelector('details')?.textContent).toContain('external dataset');
  });

  it('reports exhausted technical recovery without fabricated approval choices', async () => {
    const { modal, dialog } = setup({ card: { state: 'blocked' }, run: {
      id: 'r1', state: 'blocked', template: 'dynamic', phases: ['dynamic'], currentPhaseIndex: 0,
      blockedReason: 'No reliable source could be found', executionCount: 3, attempts: [],
      recoveryActivity: { state: 'stopped' },
      unblockQuestion: { kind: 'unblock', workItemId: 'w1', text: 'How should it go on?', title: 'Research', speaker: 'Mira', choices: [], serious: false, why: null, stopReason: 'recovery_exhausted' },
    } as unknown as RunDetail });
    await modal.open('w1');
    expect(dialog().querySelectorAll('.td-recovery__choice')).toHaveLength(0);
    expect(dialog().querySelector('.td-recovery__summary')?.textContent).not.toContain('Choose');
    expect(dialog().querySelector('.td-recovery__summary')?.textContent).not.toContain('needs your input');
  });

  it('shows an owner’s concrete question without inventing answer choices', async () => {
    const { modal, dialog } = setup({ card: { state: 'blocked' }, run: {
      id: 'r1', state: 'blocked', template: 'dynamic', phases: ['dynamic'], currentPhaseIndex: 0,
      blockedReason: 'Access policy undecided', executionCount: 3, attempts: [],
      recoveryActivity: { state: 'needs_input' },
      unblockQuestion: { kind: 'unblock', workItemId: 'w1', text: 'Who may access the collected records?', title: 'Research', speaker: 'Mira', choices: [], serious: true, why: 'Choose which colleagues may access the collected records.', stopReason: 'owner_decision' },
    } as RunDetail });
    await modal.open('w1');
    expect(dialog().querySelectorAll('.td-recovery__choice')).toHaveLength(0);
    expect(dialog().querySelector('.td-recovery__summary')?.textContent).toContain('Choose which colleagues');
    expect(dialog().querySelector('.td-recovery__answer textarea')).not.toBeNull();
  });

  it('asks a person about an interrupted run in plain words, with choices and no system check', async () => {
    const { modal, dialog, client } = setup({
      card: { state: 'blocked' },
      run: {
        id: 'r1', state: 'blocked', template: 'dynamic', phases: ['dynamic'], currentPhaseIndex: 0,
        blockedReason: 'Interrupted execution', executionCount: 10, attempts: [],
        blockedDetail: { code: 'recovery_required', phase: 'dynamic', executions: [{ state: 'failed', errorClass: 'model_unsupported' }] },
        recoveryActivity: { state: 'stopped' },
      },
    });
    await modal.open('w1', 'activity');
    button(dialog(), 'Recovery details').click();
    await tick();
    const conversation = dialog().querySelector('#td-tabpanel')!;
    expect(conversation.querySelector('a[href="#/team"]')).not.toBeNull();
    expect(conversation.querySelector('input[type="checkbox"]')).toBeNull();
    expect([...conversation.querySelectorAll('button')].some((b) => b.textContent?.includes(m.task_recovery_choice_rerun()))).toBe(true);
    expect(conversation.querySelector('.td-recovery__summary')?.textContent).toContain('You do not need to check anything yourself');
    expect(client.resume).not.toHaveBeenCalled();
    [...conversation.querySelectorAll<HTMLButtonElement>('.td-recovery__choice')].find((b) => b.querySelector('.td-recovery__choice-label')?.textContent === 'Run the step again')!.click();
    await tick();
    expect(client.resume).toHaveBeenCalledExactlyOnceWith('w1');
    expect(button(conversation, 'Cancel run')).toBeTruthy();
  });

  it('offers the project lead\'s own choices next to running an interrupted step again', async () => {
    const { modal, dialog, client } = setup({
      card: { state: 'blocked' },
      run: {
        id: 'r1', state: 'blocked', template: 'dynamic', phases: ['dynamic'], currentPhaseIndex: 0,
        blockedReason: 'Interrupted execution', executionCount: 10, attempts: [],
        blockedDetail: { code: 'recovery_required', phase: 'dynamic', executions: [{ state: 'failed', errorClass: null }] },
        unblockQuestion: { kind: 'unblock', text: 'q', workItemId: 'w1', title: 't', speaker: 'Nova', serious: false, why: 'The site may already be live.', choices: [{ label: 'Leave it as it is', instruction: 'Do not publish again; treat the site as live.' }] },
      },
    });
    await modal.open('w1', 'activity');
    button(dialog(), 'Recovery options').click();
    await tick();
    const conversation = dialog().querySelector('#td-tabpanel')!;
    expect(conversation.querySelector('.td-recovery__summary')?.textContent).toContain('The site may already be live.');
    button(conversation, 'Leave it as it is').click();
    await tick();
    expect(client.resume).toHaveBeenCalledExactlyOnceWith('w1', 'Do not publish again; treat the site as live.');
  });

  it('sends a new direction with the resume when review keeps raising the same findings', async () => {
    const { modal, dialog, client } = setup({
      card: { state: 'blocked' },
      run: {
        id: 'r1', state: 'blocked', template: 'dynamic', phases: ['dynamic'], currentPhaseIndex: 0,
        blockedReason: 'Repeated findings', executionCount: 9, attempts: [],
        blockedDetail: { code: 'review_repeated', phase: 'dynamic', findings: ['Cleo needs to record her conclusion.'] },
      },
    });
    await modal.open('w1');
    await tick();
    const conversation = dialog().querySelector('#td-tabpanel')!;
    const resume = button(conversation, 'Continue with this instruction');
    expect(resume.disabled).toBe(true);
    const instruction = conversation.querySelector<HTMLTextAreaElement>('.td-banner textarea')!;
    instruction.value = 'Ask Cleo to record her conclusion directly.';
    instruction.dispatchEvent(new Event('input'));
    await modal.open('w1');
    expect(conversation.querySelector('textarea')).toBe(instruction);
    resume.click();
    expect(client.resume).toHaveBeenCalledExactlyOnceWith('w1', 'Ask Cleo to record her conclusion directly.');
  });

  it('shows the comment box under the conversation each time a work item is opened', async () => {
    const { modal, dialog } = setup();
    await modal.open('w1');
    const panel = dialog().querySelector('#td-tabpanel')!;
    expect(panel.querySelectorAll('.td-composer')).toHaveLength(1);
    modal.close();
    await modal.open('w1');
    expect(panel.querySelector('.td-comments')?.textContent).toContain('Added the cache.');
    expect(panel.querySelectorAll('.td-composer')).toHaveLength(1);
  });

  it('has one message field: the person does not sort the message into a type first', async () => {
    const { modal, dialog, client } = setup();
    await modal.open('w1');
    const composer = dialog().querySelector('.td-composer')!;
    expect(composer.querySelectorAll('button')).toHaveLength(1);
    expect(composer.querySelector('[role="radiogroup"]')).toBeNull();
    composer.querySelector<HTMLTextAreaElement>('textarea')!.value = 'Put the nuts on their own line.';
    composer.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    expect(client.postComment).toHaveBeenCalledExactlyOnceWith('w1', 'comment', 'Put the nuts on their own line.');
  });

  it('keeps the message field alone while the run works: pausing is in the status menu', async () => {
    const run = { id: 'r1', state: 'active', template: 'dynamic', phases: ['dynamic'], currentPhaseIndex: 0, executionCount: 1, attempts: [] } as unknown as RunDetail;
    const { modal, dialog } = setup({ run });
    await modal.open('w1');
    expect(dialog().querySelector('.td-composer')!.querySelectorAll('button')).toHaveLength(1);
  });

  it('opens the linked Roadmap part even when the breadcrumb request is unavailable', async () => {
    const openRoadmap = vi.fn();
    const { modal, dialog } = setup({ openRoadmap, card: { links: {
      chatConversationId: null, roadmap: [{ id: 'part-7', title: 'Accounts' }], git: false, documents: [], errors: [], security: [],
    } } });
    await modal.open('w1');
    await tick();
    const link = dialog().querySelector<HTMLButtonElement>('.td-roadmap__link');
    expect(link).not.toBeNull();
    link!.click();
    expect(openRoadmap).toHaveBeenCalledExactlyOnceWith('part-7');
    expect(modal.openId).toBeNull();
  });

  it('shows the linked chat, Git, documents, ticket and vulnerability and closes when following one', async () => {
    const { modal, dialog } = setup({ card: { links: {
      chatConversationId: 'conversation-7', roadmap: [], git: true,
      documents: [{ id: 'doc-7', title: 'Specification' }], errors: [{ id: 'err-7', number: 7 }],
      security: [{ id: 'finding-7', title: 'Vulnerability' }],
    } } });
    await modal.open('w1');
    expect(dialog().querySelector('.td-body > .td-links')).toBeNull();
    const sources = label(dialog(), 'Links');
    expect(sources).toBeDefined();
    const links = [...sources.querySelectorAll<HTMLAnchorElement>('a')];
    expect(links.map(a => a.getAttribute('href'))).toEqual([
      '#/hub/chat/conversation-7', '#/git/item/w1', '#/errors/ticket/err-7', '#/project-security/finding/finding-7',
    ]);
    const document = label(dialog(), 'Knowledge').querySelector<HTMLAnchorElement>('a')!;
    expect(document.textContent).toBe('Specification');
    expect(document.getAttribute('href')).toBe('#/knowledge/doc/doc-7');
    expect(document.closest('button')).toBeNull();
    links[0]!.click();
    expect(modal.openId).toBeNull();
    expect(dialog().open).toBe(false);
  });

  it('lists related documents by title in Knowledge without duplicating read or pinned documents', async () => {
    const run = { id: 'r1', state: 'active', template: 'task', phases: ['implementation'], currentPhaseIndex: 0, blockedReason: null, executionCount: 1,
      attempts: [{ id: 'a1', phase: 'implementation', attempt: 1, state: 'executing', leadAgentId: 'a1', reviews: [],
        contextRefs: [{ documentId: 'doc-7', canonicalKey: 'specification:main', docType: 'specification', version: 3, reason: 'pinned to this work item' }] }],
    } as unknown as RunDetail;
    const { modal, dialog, client } = setup({ item: { state: 'running', pinnedDocumentIds: ['doc-7'] }, run, card: { state: 'running', links: {
      chatConversationId: null, roadmap: [], git: false, documents: [{ id: 'doc-7', title: 'API contract' }, { id: 'doc-8', title: 'Desktop architecture' }], errors: [], security: [],
    } } });
    Object.assign(client, { skills: vi.fn(async () => []), knowledge: vi.fn(async () => [{ id: 'doc-7', title: 'API contract', status: 'approved' }]) });
    await modal.open('w1');
    const knowledge = label(dialog(), 'Knowledge');
    const links = [...knowledge.querySelectorAll<HTMLAnchorElement>('a')];
    expect(links.map(a => a.getAttribute('href'))).toEqual(['#/knowledge/doc/doc-7', '#/knowledge/doc/doc-8']);
    expect(links[0]!.textContent).toContain('API contract v3');
    expect(links[0]!.querySelector('.td-tag--pin')).not.toBeNull();
    expect(links[1]!.textContent).toBe('Desktop architecture');
    expect(knowledge.querySelector('button a')).toBeNull();
    expect(knowledge.querySelector('button[aria-describedby="td-meta-knowledge"]')).not.toBeNull();
    links[1]!.click();
    expect(modal.openId).toBeNull();
  });

  it('says in the reader\'s words why each document was read, after its type', async () => {
    const ref = (documentId: string, docType: string, reason: string) => ({ documentId, canonicalKey: `${docType}:${documentId}`, docType, version: 1, reason });
    const run = { id: 'r1', state: 'active', template: 'task', phases: ['implementation'], currentPhaseIndex: 0, blockedReason: null, executionCount: 1,
      attempts: [{ id: 'a1', phase: 'implementation', attempt: 1, state: 'executing', leadAgentId: 'a1', reviews: [], contextRefs: [
        ref('d1', 'adr', 'decisions of another work item'),
        ref('d2', 'architecture', 'project overview'),
        ref('d3', 'spec', 'related: matched "invoice"'),
        ref('d4', 'note', 'relevant observed decision consequences'),
        ref('d5', 'spec', 'a reason this interface does not know'),
      ] }],
    } as unknown as RunDetail;
    const { modal, dialog } = setup({ item: { state: 'running' }, run, card: { state: 'running' } });
    await modal.open('w1');
    const titles = [...label(dialog(), 'Knowledge').querySelectorAll<HTMLAnchorElement>('a')].map((a) => a.title);
    expect(titles).toEqual([
      `${m.knowledge_type_adr()} · ${m.task_knowledge_reason_decisions()}`,
      `${m.knowledge_type_architecture()} · ${m.task_knowledge_reason_overview()}`,
      `${m.knowledge_type_spec()} · ${m.task_knowledge_reason_related({ term: 'invoice' })}`,
      `${m.knowledge_type_note()} · ${m.task_knowledge_reason_experience()}`,
      m.knowledge_type_spec(),
    ]);
  });

  it.each(['subtask', 'bug'] as const)('creates a nested %s under an existing subtask', async (type) => {
    const { modal, client, dialog } = setup({ item: { type: 'subtask', parentId: 'epic' }, card: { type: 'subtask', parent: { id: 'epic', title: 'Epic' } } });
    await modal.open('w1');
    menuItem(dialog(), m.task_subtask_create()).click();
    const childDialog = dialog().querySelector('dialog')!;
    const title = childDialog.querySelector<HTMLInputElement>('input[name="title"]')!;
    title.value = 'Nested work';
    const select = childDialog.querySelector<HTMLSelectElement>('select[name="type"]');
    expect(select).not.toBeNull();
    select!.value = type;
    childDialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    expect(client.createWorkItem).toHaveBeenCalledExactlyOnceWith('p1', { type, title: 'Nested work', parentId: 'w1' });
    modal.close();
  });

  it('shows the actual model decision for each agent in task activity', async () => {
    const run: RunDetail = { id: 'r1', state: 'active', template: 'task', phases: ['implementation'], currentPhaseIndex: 0, blockedReason: null, executionCount: 1,
      attempts: [{ id: 'a1', phase: 'implementation', attempt: 1, state: 'complete', outcome: null, leadAgentId: 'a1', reviews: [],
        selection: { modelSelections: { a1: { tier: 'balanced', reason: 'development_task', source: 'auto', model: 'gpt-6-sol', provider: 'codex', escalated: false } } } }] };
    const { modal, dialog } = setup({ run });
    await modal.open('w1', 'activity');
    expect(dialog().textContent).toContain('Leo · Balanced · gpt-6-sol — Development work needs balanced reasoning.');
  });
  it('opens the knowledge section with its heading focused and scrolled into view', async () => {
    const scroll = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      const { modal, dialog } = setup();
      await modal.open('w1', undefined, 'knowledge');
      expect(document.activeElement).toBe(dialog().querySelector('#td-meta-knowledge'));
      expect(scroll).toHaveBeenCalledWith({ block: 'start' });
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });
  it('shows the ContentTrail layout: title, badges, status, meta grid, description, criteria and tabs', async () => {
    const { modal, dialog } = setup();
    await modal.open('w1');
    const d = dialog();
    expect(d.open).toBe(true);
    expect(d.querySelector('#td-title')!.textContent).toBe('Cache the build status');
    expect(d.querySelector('.td-badges .chip--task')!.textContent).toBe('Task');
    expect(d.querySelector('.td-prio')!.textContent).toBe('Medium');
    expect(d.querySelector('.td-status')!.getAttribute('aria-label')).toBe('Status: Ready');
    expect([...d.querySelectorAll('.td-meta > .td-meta__cell > .td-meta__label')].map((l) => l.textContent)).toEqual(['Assignee', 'Reporter', 'Reviewers', 'Allocation', 'Weight', 'Workflow', 'Depends on', 'Approval gates', 'Skills', 'Knowledge']);
    expect(label(d, 'Assignee').textContent).toContain('Auto · the rules pick the lead');
    expect(label(d, 'Reporter').textContent).toContain('You');
    expect(label(d, 'Workflow').textContent).toContain('Full workflow');
    expect([...label(d, 'Approval gates').querySelectorAll('.td-gate')].map((g) => g.textContent)).toEqual(['Specification', 'Design', 'Implementation plan', 'Implementation', 'Testing', 'Documentation']);
    const description = d.querySelector('.td-description')!;
    expect(description.querySelector('h2')!.textContent).toBe('Goal');
    expect(description.querySelector('a[href="https://example.com"]')!.getAttribute('rel')).toContain('noopener');
    expect([...description.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['https://example.com', null]);
    expect(d.querySelector('.td-acceptance__text')!.textContent).toBe('Status is cached for 60 s');
    // Nothing proves it yet: the card says so next to the criterion.
    expect(d.querySelector('.td-acceptance__proof')!.textContent).toBe('no proof yet');
    expect(d.querySelector('[role="tab"][aria-selected="true"]')!.textContent).toBe('Conversation');
    await tick();
    expect(d.querySelector('.td-comment__author')!.textContent).toBe('Leo');
    expect(d.querySelector('.td-comment__body.is-agent strong')!.textContent).toBe('cache');
  });

  it('offers only the moves a person makes in the status menu', async () => {
    const { modal, client, dialog } = setup();
    await modal.open('w1');
    const items = [...dialog().querySelectorAll('.td-dropdown:has(.td-status) .td-menu__item')] as HTMLButtonElement[];
    const state = (name: string) => items.find((i) => i.querySelector('.td-menu__label')!.textContent === name)!;
    expect(state('Ready').getAttribute('aria-checked')).toBe('true');
    expect(state('Backlog').disabled).toBe(false);
    expect(state('Running').querySelector('.td-menu__hint')!.textContent).toBe('start run');
    for (const owned of ['Validating', 'Done', 'Blocked', 'Waiting for approval', 'Paused']) expect(state(owned).disabled).toBe(true);
    state('Running').click();
    await tick();
    expect(client.start).toHaveBeenCalledWith('w1');
  });

  it('edits the title, the priority and the approval gates in place', async () => {
    const { modal, client, dialog } = setup();
    await modal.open('w1');
    (dialog().querySelector('#td-title') as HTMLElement).click();
    const input = dialog().querySelector('.td-title__input') as HTMLInputElement;
    input.value = 'Cache build status for 60 s';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await tick();
    expect(client.updateWorkItem).toHaveBeenCalledWith('w1', { title: 'Cache build status for 60 s' });
    expect(dialog().querySelector('#td-title')!.textContent).toBe('Cache build status for 60 s');

    const high = [...dialog().querySelectorAll('.td-badges .td-menu__item')].find((b) => b.textContent === 'High') as HTMLButtonElement;
    high.click();
    await tick();
    expect(client.updateWorkItem).toHaveBeenCalledWith('w1', { priority: 'high' });

    button(label(dialog(), 'Approval gates'), 'Design').click();
    await tick();
    expect(client.updateWorkItem).toHaveBeenCalledWith('w1', { approvalPhases: ['design'] });
    expect(button(label(dialog(), 'Approval gates'), 'Design').getAttribute('aria-pressed')).toBe('true');
  });

  it('assigns agents by hand while Auto stays the default (a reviewer is never the lead)', async () => {
    const { modal, client, dialog } = setup();
    await modal.open('w1');
    (label(dialog(), 'Assignee').querySelector('.td-meta__value') as HTMLButtonElement).click();
    const editor = dialog().querySelector('.td-alloc') as HTMLElement;
    expect(editor.querySelector('[role="radio"][aria-checked="true"]')!.textContent).toBe('Auto');
    button(editor, 'Manual').click();
    button(editor, 'Save').click();
    await tick();
    expect(editor.querySelector('.cai-error')!.textContent).toBe('Choose the lead agent.');

    const lead = editor.querySelector('#td-lead-picker .skill-picker-agent__input[value="a2"]') as HTMLInputElement;
    lead.checked = true;
    lead.dispatchEvent(new Event('change'));
    const reviewerRows = [...editor.querySelectorAll('#td-reviewer-picker .skill-picker-agent')] as HTMLElement[];
    expect(reviewerRows.find((r) => r.textContent?.includes('Maya'))!.hidden).toBe(true);
    const nova = editor.querySelector('#td-reviewer-picker .skill-picker-agent__input[value="a3"]') as HTMLInputElement;
    nova.checked = true;
    nova.dispatchEvent(new Event('change'));
    button(editor, 'Save').click();
    await tick();
    expect(client.updateWorkItem).toHaveBeenCalledWith('w1', { allocation: { mode: 'manual', leadAgentId: 'a2', reviewerAgentIds: ['a3'] } });
    expect(dialog().querySelector('.td-alloc')).toBeNull();
    expect(label(dialog(), 'Assignee').textContent).toContain('Maya');
    expect(label(dialog(), 'Allocation').textContent).toContain('Manual');
    expect(label(dialog(), 'Reviewers').textContent).toContain('Nova');
  });

  it('shows each reviewer’s mode and the weight with why it rose, and lets the person change the weight', async () => {
    const run = {
      id: 'r1', state: 'active', template: 'task', phases: ['specification', 'design'], currentPhaseIndex: 0, blockedReason: null, executionCount: 2,
      attempts: [{ id: 't1', phase: 'specification', attempt: 1, state: 'reviewing', outcome: null, leadAgentId: 'a1', reviewerAgentIds: ['a2', 'a3'], selection: {
        lead: { agentId: 'a1', reason: 'role match' },
        reviewers: [{ agentId: 'a2', provider: 'codex', reason: 'different provider than the lead', mode: 'challenge' }, { agentId: 'a3', provider: 'antigravity', reason: 'different provider than the lead' }],
      }, reviews: [] }],
    } as unknown as RunDetail;
    const runPolicy = { weight: 'heavy' as const, weightReason: 'Payments', weightRaise: { by: 'sensitive_path' as const, detail: 'auth/login.ts' } };
    const { modal, client, dialog } = setup({ card: { state: 'running', phase: 'Specification', progress: { done: 0, total: 2 } }, item: { state: 'running', runPolicy }, run });
    await modal.open('w1');
    const tags = [...label(dialog(), 'Reviewers').querySelectorAll('.td-tag')].map((t) => t.textContent);
    expect(tags).toEqual(['codex · Review role: critical review', 'antigravity']);
    expect(label(dialog(), 'Weight').querySelector('.td-mode--weight-heavy')!.textContent).toBe('Heavy');
    expect(label(dialog(), 'Weight').textContent).toContain('Raised to heavy: it changes a sensitive path (auth/login.ts).');

    (label(dialog(), 'Weight').querySelector('.td-meta__value') as HTMLButtonElement).click();
    const select = dialog().querySelector('.td-weight__select') as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['Light', 'Normal', 'Heavy']);
    expect(select.value).toBe('heavy');
    expect(label(dialog(), 'Weight').textContent).toContain('How much checking the work gets.');
    select.value = 'light';
    select.dispatchEvent(new Event('change'));
    await tick();
    expect(client.updateWorkItem).toHaveBeenCalledWith('w1', { weight: { weight: 'light', reason: '' } });
    expect(label(dialog(), 'Weight').querySelector('.td-weight__select')).toBeNull();
  });

  it('shows the lead and reviewers the rules picked, and keeps an open edit through live refreshes', async () => {
    const run = {
      id: 'r1', state: 'active', template: 'task', phases: ['specification', 'design'], currentPhaseIndex: 0, blockedReason: null, executionCount: 2,
      attempts: [{ id: 't1', phase: 'specification', attempt: 1, state: 'reviewing', outcome: null, leadAgentId: 'a1', reviewerAgentIds: ['a2', 'a3'], selection: { lead: { agentId: 'a1', reason: 'role match' } }, reviews: [] }],
    } as unknown as RunDetail;
    const { modal, client, dialog } = setup({ card: { state: 'running', phase: 'Specification', progress: { done: 0, total: 2 } }, item: { state: 'running' }, run });
    await modal.open('w1');
    expect(label(dialog(), 'Assignee').textContent).toContain('Leo');
    expect(label(dialog(), 'Assignee').textContent).toContain('Auto');
    expect(label(dialog(), 'Reviewers').textContent).toContain('Maya');
    expect(label(dialog(), 'Reviewers').textContent).toContain('Nova');
    expect(label(dialog(), 'Workflow').textContent).toContain('Specification (1/2)');
    const status = [...dialog().querySelectorAll('.td-dropdown:has(.td-status) .td-menu__item')] as HTMLButtonElement[];
    expect(status.find((i) => i.textContent?.includes('Paused'))!.disabled).toBe(false);
    expect(status.find((i) => i.textContent?.includes('Backlog'))!.disabled).toBe(true);

    button(dialog().querySelector('.td-description')!.parentElement!, 'Edit').click();
    const source = dialog().querySelector('.td-section .rich-editor') as HTMLElement;
    expect(source).not.toBeNull();
    await modal.open('w1'); // what a live refresh does
    expect(dialog().querySelector('.td-section .rich-editor')).toBe(source);
    expect(client.workItem).toHaveBeenCalledTimes(2);
  });

  it('shows the item’s workflow by name and lets a backlog item pick another', async () => {
    const { modal, client, dialog } = setup({ item: { state: 'backlog' }, card: { state: 'backlog' } });
    await modal.open('w1');
    expect(client.workflows).toHaveBeenCalledTimes(1);
    expect(label(dialog(), 'Workflow').textContent).toContain('Full workflow');
    (label(dialog(), 'Workflow').querySelector('.td-meta__value') as HTMLButtonElement).click();
    await tick();
    const cell = label(dialog(), 'Workflow');
    expect(menuLabels(cell)).toEqual(['Full workflow (default for Task)', 'Small task', 'Docs only']);
    expect(cell.querySelector<HTMLElement>('.td-menu')!.hidden).toBe(false);
    expect(menuItem(cell, 'Full workflow (default for Task)').getAttribute('aria-checked')).toBe('true');

    menuItem(cell, 'Docs only').click();
    await tick();
    expect(client.updateWorkItem).toHaveBeenCalledExactlyOnceWith('w1', { template: 'wf_ab12cd34' });
    expect(label(dialog(), 'Workflow').textContent).toContain('Docs only');
    expect(label(dialog(), 'Workflow').querySelector('.td-menu')).toBeNull();
    expect(chipNames(label(dialog(), 'Approval gates'))).toEqual(['Documentation']);
    expect(document.activeElement).toBe(label(dialog(), 'Workflow').querySelector('.td-meta__value'));
  });

  it('asks the runtime for nothing when the workflow stays the same, and lets a person back out', async () => {
    const { modal, client, dialog } = setup({ item: { state: 'ready' } });
    await modal.open('w1');
    (label(dialog(), 'Workflow').querySelector('.td-meta__value') as HTMLButtonElement).click();
    await tick();
    menuItem(label(dialog(), 'Workflow'), 'Full workflow (default for Task)').click();
    await tick();
    expect(client.updateWorkItem).not.toHaveBeenCalled();
    expect(label(dialog(), 'Workflow').querySelector('.td-menu')).toBeNull();

    (label(dialog(), 'Workflow').querySelector('.td-meta__value') as HTMLButtonElement).click();
    await tick();
    expect(label(dialog(), 'Workflow').querySelector('.td-menu')).not.toBeNull();
    button(label(dialog(), 'Workflow'), 'Cancel').click();
    expect(label(dialog(), 'Workflow').querySelector('.td-menu')).toBeNull();
    expect(client.updateWorkItem).not.toHaveBeenCalled();
  });

  it('keeps the editor and shows the reason when the runtime refuses the change', async () => {
    const { modal, client, dialog } = setup();
    const alertSpy = vi.fn();
    vi.stubGlobal('alert', alertSpy);
    client.updateWorkItem.mockRejectedValueOnce(new ApiError(409, 'invalid_transition', 'The workflow can only be changed before the work starts (now running)', null));
    await modal.open('w1');
    (label(dialog(), 'Workflow').querySelector('.td-meta__value') as HTMLButtonElement).click();
    await tick();
    menuItem(label(dialog(), 'Workflow'), 'Small task').click();
    await tick();
    expect(alertSpy).toHaveBeenCalledWith('The workflow can only be changed before the work starts (now running)');
    expect(label(dialog(), 'Workflow').querySelector('.td-menu')).not.toBeNull();
    vi.unstubAllGlobals();
  });

  const runOf = (state: string, template = 'task', phases = ['specification']) =>
    ({ id: 'r1', state, template, phases, currentPhaseIndex: 0, blockedReason: null, executionCount: 1, attempts: [] }) as unknown as RunDetail;

  it('does not offer a workflow change once the item has a run', async () => {
    const { modal, dialog } = setup({ item: { state: 'running' }, card: { state: 'running' }, run: runOf('active') });
    await modal.open('w1');
    expect(label(dialog(), 'Workflow').textContent).toContain('Full workflow');
    expect(label(dialog(), 'Workflow').querySelector('.is-editable')).toBeNull();
    expect(label(dialog(), 'Workflow').querySelector('button')).toBeNull();
  });

  it.each(['active', 'waiting_approval', 'paused'])('does not offer a workflow change while a %s run is open, whatever column the item shows', async (state) => {
    const { modal, dialog } = setup({ item: { state: 'ready' }, run: runOf(state) });
    await modal.open('w1');
    expect(label(dialog(), 'Workflow').querySelector('.is-editable')).toBeNull();
  });

  it.each(['failed', 'blocked', 'cancelled', 'completed'])('lets a Ready item whose latest run is %s change its workflow, and shows the one it starts on', async (state) => {
    const stale = runOf(state, 'task', ['specification', 'design']);
    const { modal, client, dialog } = setup({ item: { state: 'ready', template: 'small' }, run: stale });
    await modal.open('w1');
    const cell = () => label(dialog(), 'Workflow');
    // The old run's workflow (task) and steps do not speak for the item: it starts again on small.
    expect(cell().textContent).toContain('Small task');
    expect(cell().textContent).not.toContain('Full workflow');
    expect(chipNames(label(dialog(), 'Approval gates'))).toEqual(['Implementation', 'Testing', 'Documentation']);
    (cell().querySelector('.td-meta__value.is-editable') as HTMLButtonElement).click();
    await tick();
    menuItem(cell(), 'Docs only').click();
    await tick();
    expect(client.updateWorkItem).toHaveBeenCalledExactlyOnceWith('w1', { template: 'wf_ab12cd34' });
    expect(cell().textContent).toContain('Docs only');
    expect(chipNames(label(dialog(), 'Approval gates'))).toEqual(['Documentation']);
  });

  it.each(['failed', 'blocked', 'done'])('shows the run’s workflow and steps once the item is %s, past Ready', async (state) => {
    const { modal, dialog } = setup({ item: { state, template: 'small' }, card: { state }, run: runOf(state === 'done' ? 'completed' : state, 'task', ['specification', 'design']) });
    await modal.open('w1');
    expect(label(dialog(), 'Workflow').textContent).toContain('Full workflow');
    expect(label(dialog(), 'Workflow').querySelector('.is-editable')).toBeNull();
    expect(chipNames(label(dialog(), 'Approval gates'))).toEqual(['Specification', 'Design']);
  });

  it.each(['running', 'done'])('does not offer a workflow change once the item is %s', async (state) => {
    const { modal, dialog } = setup({ item: { state }, card: { state } });
    await modal.open('w1');
    expect(label(dialog(), 'Workflow').querySelector('.is-editable')).toBeNull();
  });

  it('names an archived workflow the item still uses, but does not offer it', async () => {
    const old = workflow('wf_old00001', 'Old flow', [], ['documentation'], { archivedAt: '2026-10-18T00:00:00Z' });
    const { modal, client, dialog } = setup({ item: { template: 'wf_old00001', state: 'backlog' }, workflows: [...workflows(), old] });
    await modal.open('w1');
    expect(client.workflows).toHaveBeenCalledExactlyOnceWith({ archived: true });
    expect(label(dialog(), 'Workflow').textContent).toContain('Old flow');
    (label(dialog(), 'Workflow').querySelector('.td-meta__value') as HTMLButtonElement).click();
    await tick();
    expect(menuLabels(label(dialog(), 'Workflow'))).toEqual(['Full workflow (default for Task)', 'Small task', 'Docs only']);
  });

  it('still opens when the workflows cannot be loaded, naming the built-ins and offering no change', async () => {
    const { modal, client, dialog } = setup({ item: { template: 'small', state: 'backlog' } });
    client.workflows.mockRejectedValue(new Error('offline'));
    await modal.open('w1');
    expect(dialog().querySelector('.td-banner--danger')).toBeNull();
    expect(label(dialog(), 'Workflow').textContent).toContain('Small task');
    expect(label(dialog(), 'Workflow').querySelector('.is-editable')).toBeNull();
    expect(chips(label(dialog(), 'Approval gates'))).toEqual([]);
  });

  it('shows the workflow of the run in the activity summary', async () => {
    const run = { id: 'r1', state: 'active', template: 'wf_ab12cd34', phases: ['documentation'], currentPhaseIndex: 0, blockedReason: null, executionCount: 2, attempts: [] } as unknown as RunDetail;
    const { modal, dialog } = setup({ item: { state: 'running' }, card: { state: 'running' }, run });
    await modal.open('w1', 'activity');
    expect(dialog().querySelector('.td-activity__summary')!.textContent).toContain('Docs only · ');
  });

  it('takes the gate chips from the run once there is one, without the merge resolution', async () => {
    const run = { id: 'r1', state: 'active', template: 'task', phases: ['merge_resolution', 'implementation', 'testing'], currentPhaseIndex: 0, blockedReason: null, executionCount: 1, attempts: [] } as unknown as RunDetail;
    const { modal, dialog } = setup({ item: { state: 'running', approvalPhases: ['testing'] }, card: { state: 'running' }, run });
    await modal.open('w1');
    expect(chipNames(label(dialog(), 'Approval gates'))).toEqual(['Implementation', 'Testing']);
    expect(chipNames(label(dialog(), 'Approval gates'), true)).toEqual(['Testing']);
  });

  it('reloads the workflows on request, unless a meta edit is open', async () => {
    const { modal, client, dialog } = setup();
    await modal.open('w1');
    const renamed = (name: string) => workflows().map((w) => (w.key === 'task' ? { ...w, name } : w));
    client.workflows.mockResolvedValue(renamed('Everything'));
    modal.onWorkflowsChanged();
    await tick();
    expect(label(dialog(), 'Workflow').textContent).toContain('Everything');

    (label(dialog(), 'Assignee').querySelector('.td-meta__value') as HTMLButtonElement).click();
    client.workflows.mockResolvedValue(renamed('Complete'));
    modal.onWorkflowsChanged();
    await tick();
    expect(dialog().querySelector('.td-alloc')).not.toBeNull();
    button(dialog().querySelector('.td-alloc') as HTMLElement, 'Cancel').click();
    expect(label(dialog(), 'Workflow').textContent).toContain('Complete');
  });

  it('closes without asking while the workflow editor is open', async () => {
    const { modal, dialog } = setup();
    const confirmSpy = vi.fn(() => false);
    vi.stubGlobal('confirm', confirmSpy);
    await modal.open('w1');
    (label(dialog(), 'Workflow').querySelector('.td-meta__value') as HTMLButtonElement).click();
    await tick();
    expect(label(dialog(), 'Workflow').querySelector('.td-menu')).not.toBeNull();
    modal.requestClose();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(dialog().open).toBe(false);
    vi.unstubAllGlobals();
  });

  it('closes with Escape and returns focus to the card', async () => {
    const opener = document.body.appendChild(document.createElement('button'));
    opener.focus();
    const { modal, dialog } = setup();
    await modal.open('w1');
    dialog().dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(dialog().open).toBe(false);
    expect(modal.openId).toBeNull();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('shows a generated image with its prompt', async () => {
    const { modal, client, dialog } = setup();
    client.conversation.mockResolvedValue([
      { at: '2026-10-21T10:00:00Z', kind: 'comment', author: 'user', title: 'Comment', body: 'Make the hero blue' },
      { at: '2026-10-21T10:01:00Z', kind: 'image', author: 'Leo', agentId: 'a1', title: 'Made an image', body: '![blue-hero-1.png](attachment:img-1)', prompt: 'Blue hero background, soft light' },
    ] as never);
    await modal.open('w1');
    await tick();
    const [comment, entry] = [...dialog().querySelectorAll('.td-comment')] as HTMLElement[];
    // A person's comment has no prompt; the agent's picture is its own entry, marked as the agent's.
    expect(comment!.querySelector('details')).toBeNull();
    expect(entry!.classList.contains('is-agent')).toBe(true);
    expect(entry!.querySelector('.td-comment__author')!.textContent).toBe('Leo');
    expect(entry!.querySelector('.td-comment__title')!.textContent).toBe('Made an image');
    const image = entry!.querySelector('img.cai-attachment-image[data-attachment-id="img-1"]') as HTMLImageElement;
    expect(image.getAttribute('alt')).toBe('blue-hero-1.png');
    await tick();
    expect(client.attachmentUrl).toHaveBeenCalledWith('img-1');
    expect(image.getAttribute('src')).toBe('blob:img-1');
    // The prompt shows in its summary, the whole of it once the person opens it.
    const prompt = entry!.querySelector('details')!;
    expect(prompt.open).toBe(false);
    expect(prompt.querySelector(':scope > summary .td-comment__prompt-label')!.textContent).toBe('Prompt');
    expect(prompt.querySelector(':scope > summary .td-comment__prompt-short')!.textContent).toBe('Blue hero background, soft light');
    expect(prompt.querySelector(':scope > summary + p')!.textContent).toBe('Blue hero background, soft light');
    // Only the image entry's body is lifted out of the agent bubble's height cap (see the next test).
    expect(entry!.querySelector('.td-comment__body')!.classList.contains('td-comment__body--image')).toBe(true);
    expect(comment!.querySelector('.td-comment__body')!.classList.contains('td-comment__body--image')).toBe(false);
  });

  it('shows the plain summary of a message and folds its details away', async () => {
    const { modal, client, dialog } = setup();
    client.conversation.mockResolvedValue([
      { at: '2026-10-21T10:00:00Z', kind: 'lead', author: 'Leo', agentId: 'a1', title: 'implementation', body: 'The login page now remembers you.\nYou stay signed in for a week.\n\n## Changes\n- `auth.ts`: longer session' },
      { at: '2026-10-21T10:01:00Z', kind: 'comment', author: 'user', title: 'Comment', body: 'Looks good' },
    ] as never);
    await modal.open('w1');
    await tick();
    const [lead, comment] = [...dialog().querySelectorAll('.td-comment')] as HTMLElement[];
    const body = lead!.querySelector('.td-comment__body')!;
    expect(body.querySelector(':scope > .td-markdown')!.textContent).toContain('The login page now remembers you.');
    expect(body.querySelector(':scope > .td-markdown')!.textContent).not.toContain('auth.ts');
    const details = body.querySelector<HTMLDetailsElement>(':scope > details.td-comment__details')!;
    expect(details.open).toBe(false);
    expect(details.querySelector(':scope > summary')!.textContent).toBe('Details');
    expect(details.querySelector('.td-markdown')!.textContent).toContain('auth.ts');
    // A message of one paragraph has nothing to fold.
    expect(comment!.querySelector('details')).toBeNull();
  });

  it('folds a long single-paragraph review into its opening plain sentences and Details, and strips CLI goal markers', async () => {
    const { modal, client, dialog } = setup();
    client.conversation.mockResolvedValue([
      {
        at: '2026-10-21T10:00:00Z',
        kind: 'review',
        author: 'Aria',
        agentId: 'a1',
        title: 'Review of Dynamic · attempt 7: approved',
        body: 'I verified and approved the revised warehouse stock alert release so store managers can track low inventory and reorder thresholds safely across all branches. '
          + 'Each regional warehouse and supplier feed stays strictly isolated, and the alert thresholds match the agreed operations handbook without false external alerts. '
          + 'During verification the command execution (pytest /tmp/worktree/tests/stock_alerts.py) exited with code 71 inside the outer sandbox, while direct execution passed 42 tests in 6 suites and stock_probe.check_connection returned configured=false (check=untested). <!-- GOAL_COMPLETE -->',
      },
    ] as never);
    await modal.open('w1');
    await tick();
    const review = dialog().querySelector('.td-comment')!;
    const body = review.querySelector('.td-comment__body')!;
    const summaryText = body.querySelector(':scope > .td-markdown')!.textContent!;
    expect(summaryText).toContain('I verified and approved the revised warehouse stock alert release');
    expect(summaryText).not.toContain('pytest');
    expect(summaryText).not.toContain('GOAL_COMPLETE');
    const details = body.querySelector<HTMLDetailsElement>(':scope > details.td-comment__details')!;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
    expect(details.querySelector(':scope > summary')!.textContent).toBe('Details');
    expect(details.querySelector('.td-markdown')!.textContent).toContain('pytest /tmp/worktree/tests/stock_alerts.py');
    expect(details.querySelector('.td-markdown')!.textContent).not.toContain('GOAL_COMPLETE');
  });

  it('shortens a long prompt to about 140 characters, and shows the whole of it on demand', async () => {
    const { modal, client, dialog } = setup();
    const long = `${'A calm blue landing page hero with soft paper arches, '.repeat(6)}and an empty left half for the headline.`;
    client.conversation.mockResolvedValue([
      { at: '2026-10-21T10:01:00Z', kind: 'image', author: 'Leo', agentId: 'a1', title: 'Made an image', body: '![hero-1.png](attachment:img-1)', prompt: long },
    ] as never);
    await modal.open('w1');
    await tick();
    const prompt = dialog().querySelector('.td-comment details')!;
    const short = prompt.querySelector(':scope > summary .td-comment__prompt-short')!.textContent!;
    expect(short.endsWith('…')).toBe(true);
    expect(short.length).toBeLessThanOrEqual(141);
    expect(short.length).toBeGreaterThan(120);
    expect(long.startsWith(short.slice(0, -1))).toBe(true);
    expect(prompt.querySelector(':scope > summary + p')!.textContent).toBe(long);
    // Once open, the whole prompt stands in place of the short one.
    const css = readFileSync(join(__dirname, '../src/taskModal.css'), 'utf8');
    expect(css).toMatch(/\.td-comment__prompt\[open\] \.td-comment__prompt-short\s*\{\s*display:\s*none;?\s*\}/);
  });

  it('shows a whole picture and its prompt in an image entry, with no scroll box of its own', () => {
    const css = readFileSync(join(__dirname, '../src/taskModal.css'), 'utf8');
    const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map(([, selector, body]) => ({ selector: selector!.replace(/\/\*[\s\S]*?\*\//g, '').trim(), body: body! }));
    // An agent's bubble scrolls past 320 px...
    const bubble = rules.find((rule) => rule.selector === '.td-comment__body.is-agent')!;
    expect(bubble.body).toMatch(/max-height:\s*320px/);
    expect(bubble.body).toMatch(/overflow:\s*auto/);
    // ...but a picture up to 420 px high and the Prompt row under it must not be cut off. The override is
    // at least as specific as the cap it lifts.
    const image = rules.find((rule) => rule.selector.includes('.td-comment__body--image'))!;
    expect(image.selector).toContain('.is-agent');
    expect(image.body).toMatch(/max-height:\s*none/);
    expect(image.body).toMatch(/overflow:\s*visible/);
    expect(css.indexOf(image.selector)).toBeGreaterThan(css.indexOf(bubble.selector));
  });
});

describe('Git tab', () => {
  const PATCH = 'diff --git a/a.txt b/a.txt\n@@ -1 +1 @@\n-old\n+new\n';

  it('shows a commit\'s diff and the whole branch diff in one view, replacing the previous one', async () => {
    const { modal, client, dialog } = setup();
    Object.assign(client, {
      worktree: vi.fn(async () => ({ worktree: { id: 'wt1', branch: 'task/w1', path: '/tmp/wt1', baseSha: 'abc', status: 'active' }, exists: true, head: 'def', changes: [], ahead: 1, behindDefault: 0, unmerged: 1 })),
      integrations: vi.fn(async () => []),
      commits: vi.fn(async () => [{ sha: 'a'.repeat(40), author: 'Leo', date: '2026-10-17T00:00:00Z', subject: 'Cache it', actor: null, files: 1, insertions: 1, deletions: 1 }]),
      commitDiff: vi.fn(async () => ({ sha: 'a'.repeat(40), patch: PATCH, truncated: false })),
      branchDiff: vi.fn(async () => ({ stat: '', patch: PATCH, truncated: true })),
    });
    await modal.open('w1');
    (dialog().querySelector('#td-tab-git') as HTMLButtonElement).click();
    await tick();
    const views = () => dialog().querySelectorAll('.td-git pre.diff');
    expect(views()).toHaveLength(1);
    expect((views()[0] as HTMLElement).hidden).toBe(true);

    (dialog().querySelector('li.commit') as HTMLElement).click();
    await tick();
    expect(views()).toHaveLength(1);
    const shown = views()[0] as HTMLElement;
    expect(shown.hidden).toBe(false);
    expect([...shown.querySelectorAll('.diff__add')].map((s) => s.textContent)).toEqual(['+new\n']);
    expect([...shown.querySelectorAll('.diff__del')].map((s) => s.textContent)).toEqual(['-old\n']);
    expect(shown.textContent).not.toContain('[diff truncated]');

    button(dialog(), 'Whole branch diff').click();
    await tick();
    expect(views()).toHaveLength(1);
    expect(views()[0]!.textContent).toContain('[diff truncated]');
  });

  it('links to the task\'s development on the Git page, once it has a worktree', async () => {
    const { modal, client, dialog } = setup();
    const gitLink = () => [...dialog().querySelectorAll<HTMLAnchorElement>('.td-git a')].find((a) => a.textContent === 'Open in Git view');
    Object.assign(client, {
      worktree: vi.fn(async () => ({ worktree: { id: 'wt1', branch: 'cai/w1-cache', path: '/tmp/wt1', baseSha: 'abc', status: 'active' }, exists: true, head: 'abc', changes: [], ahead: 0, behindDefault: 0, unmerged: 0 })),
      integrations: vi.fn(async () => []),
      commits: vi.fn(async () => []),
    });
    await modal.open('w1');
    (dialog().querySelector('#td-tab-git') as HTMLButtonElement).click();
    await tick();
    expect(gitLink()!.getAttribute('href')).toBe('#/git/item/w1');
    // In the branch section, the icon beside the words.
    expect(gitLink()!.closest('.td-git__section')!.querySelector('.git-branch')).not.toBeNull();
    expect(gitLink()!.firstElementChild!.classList.contains('bx-git-branch')).toBe(true);

    Object.assign(client, { worktree: vi.fn(async () => null) });
    (dialog().querySelector('#td-tab-activity') as HTMLButtonElement).click();
    (dialog().querySelector('#td-tab-git') as HTMLButtonElement).click();
    await tick();
    expect(dialog().querySelector('.td-git')!.textContent).toContain('No worktree yet');
    expect(gitLink()).toBeUndefined();
  });
});

describe('New work item (the same modal on a draft)', () => {
  it('protects a typed draft before switching to a scheduled template', async () => {
    const openScheduled = vi.fn();
    const { modal, dialog } = setup({ openScheduled });
    const confirmSpy = vi.fn(() => false);
    vi.stubGlobal('confirm', confirmSpy);
    try {
      await modal.openCreate('p1');
      const title = dialog().querySelector<HTMLInputElement>('input#td-title')!;
      title.value = 'Keep this draft'; title.dispatchEvent(new Event('input'));
      menuItem(dialog(), m.schedule_title()).click();
      expect(confirmSpy).toHaveBeenCalledWith(m.task_discard_new());
      expect(openScheduled).not.toHaveBeenCalled();
      expect(dialog().open).toBe(true);
      confirmSpy.mockReturnValue(true);
      menuItem(dialog(), m.schedule_title()).click();
      expect(openScheduled).toHaveBeenCalledOnce();
      expect(dialog().open).toBe(false);
    } finally { vi.unstubAllGlobals(); }
  });

  it('opens the work item modal with every field editable and a Create bar instead of the tabs', async () => {
    const { modal, client, dialog } = setup();
    await modal.openCreate('p1');
    const d = dialog();
    expect(d.open).toBe(true);
    expect(d.getAttribute('aria-label')).toBe('New task');
    expect(document.activeElement).toBe(d.querySelector('input#td-title'));
    expect(d.querySelector('.td-badges .td-prio.chip--task')!.textContent).toContain('Task');
    expect(d.querySelector('.td-status')!.getAttribute('aria-label')).toBe('Status: Backlog');
    expect([...d.querySelectorAll('.td-meta .td-meta__label')].map((l) => l.textContent)).toEqual(
      ['Assignee', 'Reporter', 'Reviewers', 'Allocation', 'Weight', 'Workflow', 'Depends on', 'Approval gates', 'Skills', 'Knowledge']);
    expect(label(d, 'Reporter').textContent).toContain('You');
    expect(label(d, 'Workflow').textContent).toContain('Full workflow');
    expect(d.querySelector('.td-section .rich-editor')).not.toBeNull();
    expect(d.querySelector('textarea[aria-label="Acceptance criteria, one per line"]')).not.toBeNull();
    expect((d.querySelector('.td-tabs') as HTMLElement).hidden).toBe(true);
    expect((d.querySelector('.td-dropdown:has(.td-more)') as HTMLElement).hidden).toBe(true);
    expect(button(d, 'Create work item')).toBeTruthy();
    expect(client.workItem).not.toHaveBeenCalled();
  });

  const typed = (d: HTMLElement, text: string) => {
    const title = d.querySelector('input#td-title') as HTMLInputElement;
    title.value = text;
    title.dispatchEvent(new Event('input'));
  };

  it('builds the gate chips from the chosen workflow', async () => {
    const { modal, client, dialog } = setup({ workflows: workflows(['design']) });
    await modal.openCreate('p1');
    const d = dialog();
    expect(client.workflows).toHaveBeenCalledTimes(1);
    expect(chipNames(label(d, 'Approval gates'))).toEqual(['Specification', 'Design', 'Implementation plan', 'Implementation', 'Testing', 'Documentation']);
    expect(chipNames(label(d, 'Approval gates'), true)).toEqual(['Design']);
    typed(d, 'Gate the design');
    button(d, 'Create work item').click();
    await tick();
    await tick();
    expect(client.createWorkItem).toHaveBeenCalledExactlyOnceWith('p1', { type: 'task', title: 'Gate the design', priority: 'medium', template: 'task', approvalPhases: ['design'] });
  });

  it('takes the gates the workflow puts on its automatic steps, and offers them as chips', async () => {
    const list = workflows(['design']);
    list[0] = { ...list[0]!, automatic: { merge_resolution: { type: 'merge_resolution', gate: true }, preview: { type: 'preview', gate: true } } };
    const { modal, client, dialog } = setup({ workflows: list });
    await modal.openCreate('p1');
    const d = dialog();
    expect(chipNames(label(d, 'Approval gates'))).toEqual(['Merge resolution', 'Specification', 'Design', 'Implementation plan', 'Implementation', 'Testing', 'Documentation', 'Preview']);
    expect(chipNames(label(d, 'Approval gates'), true)).toEqual(['Merge resolution', 'Design', 'Preview']);
    // A person can turn one off before creating; the chip stays to turn it on again.
    button(label(d, 'Approval gates'), 'Merge resolution').click();
    await tick();
    expect(chipNames(label(d, 'Approval gates'), true)).toEqual(['Design', 'Preview']);
    typed(d, 'Look at it');
    button(d, 'Create work item').click();
    await tick();
    await tick();
    expect(client.createWorkItem).toHaveBeenCalledExactlyOnceWith('p1', { type: 'task', title: 'Look at it', priority: 'medium', template: 'task', approvalPhases: ['design', 'preview'] });
  });

  it('sends an empty gate list when every chip is off', async () => {
    const { modal, client, dialog } = setup({ workflows: workflows(['design']) });
    await modal.openCreate('p1');
    const d = dialog();
    button(label(d, 'Approval gates'), 'Design').click();
    await tick();
    expect(chipNames(label(d, 'Approval gates'), true)).toEqual([]);
    typed(d, 'No gates');
    button(d, 'Create work item').click();
    await tick();
    await tick();
    expect(client.createWorkItem).toHaveBeenCalledExactlyOnceWith('p1', { type: 'task', title: 'No gates', priority: 'medium', template: 'task', approvalPhases: [] });
  });

  it('picks the workflow before creating, and takes its steps and gates along', async () => {
    const list = workflows(['design']);
    list[2] = workflow('wf_ab12cd34', 'Docs only', [], ['documentation', { type: 'implementation', gate: true }]);
    const { modal, client, dialog } = setup({ workflows: list });
    await modal.openCreate('p1');
    const d = dialog();
    (label(d, 'Workflow').querySelector('.td-meta__value') as HTMLButtonElement).click();
    await tick();
    menuItem(label(d, 'Workflow'), 'Docs only').click();
    await tick();
    expect(client.updateWorkItem).not.toHaveBeenCalled();
    expect(label(d, 'Workflow').textContent).toContain('Docs only');
    expect(chipNames(label(d, 'Approval gates'))).toEqual(['Documentation', 'Implementation']);
    expect(chipNames(label(d, 'Approval gates'), true)).toEqual(['Implementation']);
    typed(d, 'Docs');
    button(d, 'Create work item').click();
    await tick();
    await tick();
    expect(client.createWorkItem).toHaveBeenCalledExactlyOnceWith('p1', { type: 'task', title: 'Docs', priority: 'medium', template: 'wf_ab12cd34', approvalPhases: ['implementation'] });
  });

  it('follows the type’s default workflow when the type changes, but not one the person picked', async () => {
    const { modal, dialog } = setup({ workflows: [...workflows(['design']), BUG] });
    await modal.openCreate('p1');
    const d = dialog();
    menuItem(d.querySelector('.td-badges')!, 'Bug').click();
    await tick();
    expect(label(d, 'Workflow').textContent).toContain('Bug fix');
    expect(chipNames(label(d, 'Approval gates'))).toEqual(['Diagnosis', 'Fix plan', 'Fix', 'Regression', 'Documentation']);
    expect(chipNames(label(d, 'Approval gates'), true)).toEqual([]);
    menuItem(d.querySelector('.td-badges')!, 'Task').click();
    await tick();
    expect(label(d, 'Workflow').textContent).toContain('Full workflow');
    expect(chipNames(label(d, 'Approval gates'), true)).toEqual(['Design']);

    (label(d, 'Workflow').querySelector('.td-meta__value') as HTMLButtonElement).click();
    await tick();
    menuItem(label(d, 'Workflow'), 'Small task').click();
    await tick();
    menuItem(d.querySelector('.td-badges')!, 'Bug').click();
    await tick();
    expect(label(d, 'Workflow').textContent).toContain('Small task');
    expect(chipNames(label(d, 'Approval gates'))).toEqual(['Implementation', 'Testing', 'Documentation']);
  });

  it('names the default workflow of each type in the type menu', async () => {
    const { modal, dialog } = setup({ workflows: [...workflows(), BUG] });
    await modal.openCreate('p1');
    const hint = (type: string) => menuItem(dialog().querySelector('.td-badges')!, type).querySelector('.td-menu__hint')?.textContent;
    expect(hint('Subtask')).toBe('Small task');
    expect(hint('Bug')).toBe('Bug fix');
    expect(hint('Epic')).toBeUndefined();
  });

  it('creates without a workflow or gates when none could be loaded, leaving both to the runtime', async () => {
    const { modal, client, dialog } = setup();
    client.workflows.mockRejectedValue(new Error('offline'));
    await modal.openCreate('p1');
    expect(label(dialog(), 'Workflow').textContent).toContain('—');
    expect(label(dialog(), 'Workflow').querySelector('.is-editable')).toBeNull();
    expect(chips(label(dialog(), 'Approval gates'))).toEqual([]);
    typed(dialog(), 'Offline');
    button(dialog(), 'Create work item').click();
    await tick();
    await tick();
    // Without approvalPhases the runtime gives the work item the gates of its type's default workflow.
    expect(client.createWorkItem).toHaveBeenCalledExactlyOnceWith('p1', { type: 'task', title: 'Offline', priority: 'medium' });
  });

  it('asks for a title before creating anything', async () => {
    const { modal, client, dialog } = setup();
    await modal.openCreate('p1');
    button(dialog(), 'Create work item').click();
    await tick();
    expect(client.createWorkItem).not.toHaveBeenCalled();
    expect(dialog().querySelector('.td-create__error')!.textContent).toBe('Give the work item a title.');
    expect(dialog().open).toBe(true);
  });

  it('creates with the chosen type, priority, gates, criteria and column, then closes', async () => {
    const { modal, client, dialog } = setup({ workflows: [...workflows(), BUG] });
    await modal.openCreate('p1');
    const d = dialog();
    const title = d.querySelector('input#td-title') as HTMLInputElement;
    title.value = '  Retry failed webhooks  ';
    title.dispatchEvent(new Event('input'));

    menuItem(d.querySelector('.td-badges')!, 'Bug').click();
    await tick();
    expect(d.querySelector('.td-badges .td-prio.chip--bug')).not.toBeNull();
    expect(label(d, 'Workflow').textContent).toContain('Bug fix');
    menuItem(d.querySelector('.td-badges')!, 'High').click();
    await tick();
    button(label(d, 'Approval gates'), 'Fix plan').click();
    await tick();
    expect(button(label(d, 'Approval gates'), 'Fix plan').getAttribute('aria-pressed')).toBe('true');
    (d.querySelector('textarea[aria-label="Acceptance criteria, one per line"]') as HTMLTextAreaElement).value = 'Retries 3 times\n\n Logs the last error ';
    const statusMenu = d.querySelector('.td-dropdown:has(.td-status)')!;
    expect(menuItem(statusMenu, 'Running').disabled).toBe(true);
    menuItem(statusMenu, 'Ready').click();
    await tick();
    expect(d.querySelector('.td-status')!.getAttribute('aria-label')).toBe('Status: Ready');

    (d.querySelector('input#td-title') as HTMLInputElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await tick();
    await tick();
    expect(client.createWorkItem).toHaveBeenCalledExactlyOnceWith('p1', {
      type: 'bug', title: 'Retry failed webhooks', priority: 'high', acceptance: ['Retries 3 times', 'Logs the last error'], template: 'bug', approvalPhases: ['fix_plan'],
    });
    expect(client.transition).toHaveBeenCalledWith('w9', 'ready');
    expect(client.updateWorkItem).not.toHaveBeenCalled();
    expect(dialog().open).toBe(false);
  });

  it('sets fixed agents right after creating, since creation only takes a preferred lead', async () => {
    const { modal, client, dialog } = setup();
    await modal.openCreate('p1');
    const d = dialog();
    const title = d.querySelector('input#td-title') as HTMLInputElement;
    title.value = 'Pin the agents';
    title.dispatchEvent(new Event('input'));
    (label(d, 'Assignee').querySelector('.td-meta__value') as HTMLButtonElement).click();
    const editor = d.querySelector('.td-alloc') as HTMLElement;
    button(editor, 'Manual').click();
    const lead = editor.querySelector('#td-lead-picker .skill-picker-agent__input[value="a1"]') as HTMLInputElement;
    lead.checked = true;
    lead.dispatchEvent(new Event('change'));
    button(editor, 'Save').click();
    await tick();
    expect(label(d, 'Allocation').textContent).toContain('Manual');
    expect(client.updateWorkItem).not.toHaveBeenCalled();

    button(d, 'Create work item').click();
    await tick();
    await tick();
    expect(client.createWorkItem).toHaveBeenCalledWith('p1', { type: 'task', title: 'Pin the agents', priority: 'medium', template: 'task', approvalPhases: [] });
    expect(client.updateWorkItem).toHaveBeenCalledWith('w9', { allocation: { mode: 'manual', leadAgentId: 'a1', reviewerAgentIds: [] } });
    expect(client.transition).not.toHaveBeenCalled();
  });

  it('keeps the draft and shows the reason when the runtime refuses', async () => {
    const { modal, client, dialog } = setup();
    client.createWorkItem.mockRejectedValueOnce(new Error('Project is archived'));
    await modal.openCreate('p1');
    const title = dialog().querySelector('input#td-title') as HTMLInputElement;
    title.value = 'Will fail';
    title.dispatchEvent(new Event('input'));
    button(dialog(), 'Create work item').click();
    await tick();
    expect(dialog().open).toBe(true);
    expect(dialog().querySelector('.td-create__error')!.textContent).toBe('Project is archived');
    expect((dialog().querySelector('input#td-title') as HTMLInputElement).value).toBe('Will fail');
    expect(button(dialog(), 'Create work item').disabled).toBe(false);
  });

  it('asks before throwing away a typed draft, and opening an existing item leaves draft mode', async () => {
    const { modal, dialog } = setup();
    const confirmSpy = vi.fn(() => false);
    vi.stubGlobal('confirm', confirmSpy);
    await modal.openCreate('p1');
    const title = dialog().querySelector('input#td-title') as HTMLInputElement;
    title.value = 'Half typed';
    title.dispatchEvent(new Event('input'));
    button(dialog(), 'Cancel').click();
    expect(confirmSpy).toHaveBeenCalledWith('Discard this new work item?');
    expect(dialog().open).toBe(true);

    await modal.open('w1');
    expect(dialog().getAttribute('aria-labelledby')).toBe('td-title');
    expect((dialog().querySelector('.td-tabs') as HTMLElement).hidden).toBe(false);
    expect((dialog().querySelector('.td-create') as HTMLElement).hidden).toBe(true);
    expect(dialog().querySelector('h2#td-title')!.textContent).toBe('Cache the build status');
    vi.unstubAllGlobals();
  });
});

describe('Why a run is blocked, in the page language', () => {
  const blockedRun = (over: Partial<RunDetail> = {}) => ({
    id: 'r1', state: 'blocked', template: 'small', phases: ['implementation', 'testing'], currentPhaseIndex: 1, blockedReason: null, blockedDetail: null, executionCount: 6, attempts: [], ...over,
  }) as unknown as RunDetail;
  afterEach(() => localStorage.removeItem('orqestria.locale'));

  it('says the reason from its code in the banner and keeps an older reason as it was stored', async () => {
    localStorage.setItem('orqestria.locale', 'de');
    const reason = 'Tests still fail after 3 fix rounds';
    const run = blockedRun({ blockedReason: reason, blockedDetail: { code: 'tests_rounds', rounds: 3 } });
    const { modal, dialog } = setup({ card: { state: 'blocked', blockedReason: reason, blockedDetail: { code: 'tests_rounds', rounds: 3 } }, item: { state: 'blocked' }, run });
    await modal.open('w1');
    const banner = dialog().querySelector('.td-banner--danger')!;
    expect(banner.querySelector('.td-banner__text')!.textContent).toBe('Die Tests schlagen nach 3 Korrekturrunden noch fehl');

    document.querySelectorAll('dialog').forEach((d) => d.remove());
    localStorage.setItem('orqestria.locale', 'hu');
    const older = setup({ card: { state: 'blocked', blockedReason: reason }, item: { state: 'blocked' }, run: blockedRun({ blockedReason: reason }) });
    await older.modal.open('w1');
    expect(older.dialog().querySelector('.td-banner--danger .td-banner__text')!.textContent).toBe(reason);
  });

  it('shows a run waiting for its CLIs as waiting, and offers a restart from a fresh allowance when the budget is used up', async () => {
    localStorage.setItem('orqestria.locale', 'hu');
    const waiting = { code: 'waiting_providers' as const, providers: [{ provider: 'codex', hold: null, until: null }] };
    const stored = 'Waiting for providers — codex: its output stopped parsing, retried after a while';
    // The runtime ends this wait by itself: no recovery card, no question, nothing said twice.
    const { modal, dialog } = setup({ card: { state: 'blocked', blockedReason: stored, blockedDetail: waiting }, item: { state: 'blocked' }, run: blockedRun({ blockedReason: stored, blockedDetail: waiting, recoveryActivity: { state: 'waiting', condition: 'provider', until: null } }) });
    await modal.open('w1');
    const banner = dialog().querySelector('.td-banner--waiting')!;
    expect(banner.querySelector('.td-banner__text')!.firstChild!.textContent).toBe('Most egyik AI-szolgáltató sem szabad, ezért a munka vár. Codex CLI: akadozik, kicsit később újra próbálja.');
    expect(banner.querySelector('.td-banner__sub')!.textContent).toBe('Magától folytatódik, amint újra elérhető egy szolgáltató.');
    expect(banner.querySelector('.td-banner__summary')).toBeNull();
    expect(button(banner, m.task_recovery_details())).toBeUndefined();
    expect(dialog().querySelector('.td-recovery')).toBeNull();

    document.querySelectorAll('dialog').forEach((d) => d.remove());
    const budget = { code: 'budget_used' as const, max: 40 };
    const used = setup({ card: { state: 'blocked', blockedReason: 'Execution budget of 40 agent runs is used up', blockedDetail: budget }, item: { state: 'blocked' }, run: blockedRun({ blockedReason: 'Execution budget of 40 agent runs is used up', blockedDetail: budget }) });
    await used.modal.open('w1');
    expect(used.dialog().querySelector('.td-banner--danger .td-banner__text')!.textContent).toBe('Elfogyott a futási keret (40 ügynökfutás)');
    const restart = used.dialog().querySelector<HTMLButtonElement>('.td-banner--danger button')!;
    expect(restart.textContent!.trim()).toBe('Újraindítás');
    restart.click();
    await tick();
    expect(used.client.request).toHaveBeenCalledWith('POST', '/api/work-items/w1/resume', { restart: true });
  });

  it('shows a scheduled continuation as waiting with working pause and continue controls', async () => {
    localStorage.setItem('orqestria.locale', 'hu');
    const detail = { code: 'scheduled_followup' as const, until: '2026-11-02T12:00:00Z', reason: 'Remote job check', requestId: 'once', agent: 'Leo' };
    const { modal, client, dialog } = setup({ card: { state: 'blocked', blockedReason: 'Scheduled', blockedDetail: detail }, item: { state: 'blocked' }, run: blockedRun({ blockedReason: 'Scheduled', blockedDetail: detail }) });
    await modal.open('w1');
    const banner = dialog().querySelector('.td-banner--waiting')!;
    expect(banner.textContent).toContain('Remote job check');
    expect(banner.textContent).toContain('futnia kell');
    button(banner, 'Automatikus folytatás szüneteltetése').click(); await tick();
    expect(client.pause).toHaveBeenCalledWith('w1');
    button(dialog(), 'Folytatás most').click(); await tick();
    expect(client.resume).toHaveBeenCalledWith('w1');
  });

  it('says a blocked milestone in the conversation from its code', async () => {
    localStorage.setItem('orqestria.locale', 'de');
    const { modal, client, dialog } = setup();
    client.conversation.mockResolvedValue([
      { at: '2026-10-17T00:00:00Z', kind: 'milestone', author: 'orchestrator', title: 'Lauf blockiert', body: 'No available agent can lead this phase', block: { code: 'no_lead' } },
      { at: '2026-10-17T00:01:00Z', kind: 'milestone', author: 'orchestrator', title: 'Lauf blockiert', body: 'Tests still fail after 2 fix rounds' },
    ] as never);
    await modal.open('w1');
    await tick();
    expect([...dialog().querySelectorAll('.td-comment__body .td-markdown')].map((b) => b.textContent?.trim())).toEqual([
      'Kein verfügbarer Agent kann diese Phase verantworten',
      'Tests still fail after 2 fix rounds',
    ]);
  });
});

describe('What the knowledge steps found, on the task', () => {
  const RELEVANT = { documentId: 'd1', key: 'architecture:a', title: 'API design', why: 'It sets the routes' };
  const reviewAttempt = (over: Record<string, unknown> = {}) => ({
    id: 'k1', phase: 'knowledge_review', attempt: 1, state: 'complete', outcome: null, leadAgentId: 'a1', contextRefs: [], reviews: [],
    selection: { knowledgeReview: { relevant: [RELEVANT], contradictions: [], outdated: [] } }, ...over,
  });
  const knowledgeRun = (attempts: unknown[], phases = ['knowledge_review', 'specification', 'knowledge_update']) => ({
    id: 'r1', state: 'active', template: 'wf_k', phases, currentPhaseIndex: 1, blockedReason: null, executionCount: 3, attempts,
  }) as unknown as RunDetail;

  it('marks the documents a step read because the review found them relevant', async () => {
    const run = knowledgeRun([reviewAttempt(), {
      id: 's1', phase: 'specification', attempt: 1, state: 'executing', outcome: null, leadAgentId: 'a1', reviews: [], selection: {},
      contextRefs: [{ documentId: 'd1', canonicalKey: 'architecture:a', docType: 'architecture', version: 2, reason: 'found relevant by the knowledge review' }],
    }]);
    const { modal, dialog } = setup({ card: { state: 'running' }, item: { state: 'running' }, run });
    await modal.open('w1');
    const chip = [...label(dialog(), 'Knowledge').querySelectorAll('.td-chip')].find((c) => c.textContent?.includes('API design'))!;
    expect(chip.querySelector('.td-tag')!.textContent).toBe('review');
    expect(chip.getAttribute('title')).toBe('Architecture · Found relevant by the knowledge review: It sets the routes');
  });

  it('colours the review tag with design tokens', () => {
    const read = (file: string) => readFileSync(join(__dirname, '../src', file), 'utf8');
    const tokens = read('tokens.css');
    const rules = [...read('taskModal.css').matchAll(/([^{}]+)\{([^}]*)\}/g)].filter(([, selector]) => selector!.includes('.td-tag--review'));
    expect(rules.length).toBeGreaterThan(0);
    for (const [, selector, body] of rules) {
      expect(body, selector).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      for (const [, name] of body!.matchAll(/var\((--[\w-]+)/g)) expect(tokens, name).toContain(`${name}:`);
    }
  });

  it('shows the card of an agent that waits for the person in the browser', async () => {
    const run = { id: 'r1', state: 'active', template: 'task', phases: ['implementation'], currentPhaseIndex: 0, blockedReason: null, executionCount: 1, attempts: [] } as unknown as RunDetail;
    const { modal, client, dialog } = setup({ run });
    const browserWaits = vi.fn(async () => [
      { id: 'bw1', projectId: 'p1', agentId: 'a1', agentName: 'Leo', owner: { type: 'work_item', workItemId: 'w1' }, runId: 'r1', attemptId: 'at1', tabId: 't_1', kind: 'handover', reason: 'Type the 2FA code', cost: null, startedAt: 't' },
      { id: 'bw2', projectId: 'p1', agentId: 'a2', agentName: 'Maya', owner: { type: 'work_item', workItemId: 'w2' }, runId: 'r2', attemptId: 'at2', tabId: 't_2', kind: 'handover', reason: 'Another task', cost: null, startedAt: 't' },
    ]);
    Object.assign(client, { browserWaits });
    await modal.open('w1');
    const cards = [...dialog().querySelectorAll('.browser-wait')];
    expect(cards).toHaveLength(1);
    expect(cards[0]!.textContent).toContain('Type the 2FA code');
    expect(browserWaits).toHaveBeenCalledWith('p1');
  });

  it('lists the contradictions a waiting review asks about', async () => {
    const contradictions = [
      { documentId: 'd1', key: 'architecture:a', title: 'API design', document: 'Sessions last 30 minutes.', workItem: 'Sessions should last a week.' },
      { documentId: 'd2', key: 'spec:b', title: 'Login spec', document: 'No remember-me.', workItem: 'Remember me for a week.' },
    ];
    const run = knowledgeRun([reviewAttempt({ state: 'waiting_approval', selection: { knowledgeReview: { relevant: [], contradictions, outdated: [] } } })]);
    const { modal, dialog } = setup({ card: { state: 'waiting_approval', pendingApprovalId: 'ap1', phase: 'Knowledge review' }, item: { state: 'waiting_approval' }, run });
    await modal.open('w1');
    const banner = dialog().querySelector('.td-banner--approval')!;
    expect(banner.textContent).toContain('The work item contradicts approved knowledge:');
    expect([...banner.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      'API design: “Sessions last 30 minutes.” — the work item: “Sessions should last a week.”',
      'Login spec: “No remember-me.” — the work item: “Remember me for a week.”',
    ]);
    expect(banner.textContent).toContain('Approve to build what the work item asks');
  });

  it('says which document changes wait for a decision, and opens one', async () => {
    const openDocument = vi.fn();
    const proposals = [
      { id: 'p1', documentId: 'd1', documentTitle: 'API design', canonicalKey: 'architecture:a', createdAt: 't' },
      { id: 'p2', documentId: 'd2', documentTitle: 'Login spec', canonicalKey: 'spec:b', createdAt: 't' },
    ];
    const { modal, dialog, client } = setup({ card: { state: 'done' }, item: { state: 'done' }, run: knowledgeRun([reviewAttempt()]), proposals, openDocument });
    await modal.open('w1');
    expect(client.workItemProposals).toHaveBeenCalledWith('w1');
    const banner = [...dialog().querySelectorAll('.td-banner')].find((b) => b.textContent?.includes('wait for your decision'))!;
    expect(banner.textContent).toContain('2 document changes wait for your decision');
    button(banner, 'Open API design').click();
    expect(openDocument).toHaveBeenCalledWith('d1');
    expect(button(banner, 'Open Login spec')).toBeTruthy();
  });

  it('shows no proposals banner without proposals, and opens anyway when they cannot be loaded', async () => {
    const quiet = setup({ card: { state: 'done' }, item: { state: 'done' }, run: knowledgeRun([reviewAttempt()]) });
    await quiet.modal.open('w1');
    expect(quiet.dialog().textContent).not.toContain('wait for your decision');
    document.querySelectorAll('dialog').forEach((d) => d.remove());
    const failing = setup({ card: { state: 'done' }, item: { state: 'done' }, run: knowledgeRun([reviewAttempt()]), proposals: new Error('down') });
    await failing.modal.open('w1');
    expect(failing.dialog().querySelector('.td-title, h2')).not.toBeNull();
    expect(failing.dialog().textContent).not.toContain('wait for your decision');
    // A run without a Knowledge update does not ask.
    document.querySelectorAll('dialog').forEach((d) => d.remove());
    const plain = setup({ card: { state: 'done' }, item: { state: 'done' }, run: knowledgeRun([], ['implementation']) });
    await plain.modal.open('w1');
    expect(plain.client.workItemProposals).not.toHaveBeenCalled();
  });
});

describe('go-live on the task', () => {
  it('a go-live entry shows its address as a link', async () => {
    const { modal, client, dialog } = setup();
    client.conversation.mockResolvedValue([
      { at: '2026-10-17T00:00:00Z', kind: 'golive', author: 'Orqestria', title: 'Published to Live', body: 'Version abc1234 · Add\nhttps://shop.vercel.app', link: { kind: 'url', url: 'https://shop.vercel.app' } },
    ] as never);
    await modal.open('w1');
    await tick();
    const entry = dialog().querySelector<HTMLElement>('.td-comment')!;
    expect(entry.querySelector('.td-comment__title')?.textContent).toBe('Published to Live');
    expect(entry.querySelector('.td-avatar i')?.className).toContain('bx-rocket');
    const open = entry.querySelector<HTMLAnchorElement>('a.td-golive__link')!;
    expect(open.textContent?.trim()).toBe(m.task_golive_open());
    expect(open.getAttribute('href')).toBe('https://shop.vercel.app');
    expect(open.getAttribute('target')).toBe('_blank');
  });

  it('a waiting entry offers Go to Publish', async () => {
    const { modal, client, dialog } = setup();
    client.conversation.mockResolvedValue([
      { at: '2026-10-17T00:00:00Z', kind: 'golive', author: 'Orqestria', title: 'Waiting for you to publish', body: 'It changes the database.', link: { kind: 'publish' } },
    ] as never);
    await modal.open('w1');
    await tick();
    const go = dialog().querySelector<HTMLAnchorElement>('a.td-golive__link')!;
    expect(go.textContent?.trim()).toBe(m.task_golive_to_publish());
    expect(go.getAttribute('href')).toBe('#/publish');
  });
});


describe('Dynamic criterion proof', () => {
  it('does not show superseded review proof as completing the revised artifact',async()=>{
    const run: RunDetail = {id:'r1',state:'active',template:'dynamic',phases:['dynamic'],currentPhaseIndex:0,blockedReason:null,executionCount:3,attempts:[]};
    const {modal,dialog}=setup({run,item:{template:'dynamic',acceptanceChecks:[[{kind:'review'}]],evidence:[{kind:'review',criterion:0,runId:'r1',ref:'review',by:'a2',at:'',invalidatedByAttempt:'repair'}]}} as never);
    await modal.open('w1');
    expect(dialog().querySelector('.td-acceptance li .bx-check-circle')).toBeNull();
    expect(dialog().querySelector('.td-acceptance__missing')?.textContent).toContain('review');
  });

  it('keeps a test-proven criterion incomplete until its planned independent review is specific to that criterion', async () => {
    const run: RunDetail = { id:'r1',state:'active',template:'dynamic',phases:['dynamic'],currentPhaseIndex:0,blockedReason:null,executionCount:1,attempts:[] };
    const {modal,dialog}=setup({run,item:{template:'dynamic',acceptanceChecks:[[{kind:'test'},{kind:'review',role:'QA',confirm:'Cache survives reload'}]],evidence:[{kind:'test',criterion:null,runId:'r1',ref:'test',by:'test',at:''},{kind:'review',criterion:null,runId:'r1',ref:'review',by:'a2',at:''}]} as never});
    await modal.open('w1');
    expect(dialog().querySelector('.td-acceptance li .bx-check-circle')).toBeNull();
    expect(dialog().querySelector('.td-acceptance__missing')?.textContent).toContain('review');
  });
});


describe('Dynamic visible limits and consultations',()=>{
  async function openConsult(over: Partial<DynamicConsult> = {}) {
    const consult: DynamicConsult = { id: 'c1', expertAgentId: 'a2', agent: 'Maya', role: 'opinion', question: 'Does this survive a reload?', questionId: 'reload', round: 1, durationMs: 2000, outcome: 'answered', answer: 'The cache survives a reload.', ...over };
    const run: RunDetail = { id: 'r1', state: 'active', template: 'dynamic', phases: ['dynamic'], currentPhaseIndex: 0, blockedReason: null, executionCount: 2,
      attempts: [{ id: 'attempt', phase: 'dynamic', attempt: 1, state: 'executing', outcome: null, leadAgentId: 'a1', reviews: [], selection: { dynamicConsults: [consult] } }] };
    const { modal, dialog } = setup({ run, item: { template: 'dynamic' } });
    await modal.open('w1', 'activity');
    return dialog().querySelector<HTMLDetailsElement>('.td-consult')!;
  }

  it.each([
    ['question', 'Question only', 'none', 'No repository access'],
    ['goals', 'Question and goals', 'none', 'No repository access'],
    ['run', 'Full run', 'read_only', 'Read-only repository access'],
  ] as const)('shows the recorded %s context and its repository access', async (level, label, repository, access) => {
    const consult = await openConsult({ contextLevel: level, contextSnapshot: { level, prompt: 'Check the cache.', sourceRefs: ['work_item:w1'], truncated: false, repository, contentHash: 'prompt-hash' } });
    expect(consult.textContent).toContain(`Recorded expert context: ${label}`);
    expect(consult.textContent).toContain(access);
    expect(consult.textContent).toContain('Inline context was not shortened.');
    expect(consult.textContent).toContain('Source references: 1');
  });

  it('shows the exact prepared prompt and source references as text, with a separate full-history file when inline context was shortened', async () => {
    const prompt = 'Review the following:\n<svg onload="alert(1)">Literal model input</svg>';
    const consult = await openConsult({ contextLevel: 'run', contextSnapshot: { level: 'run', prompt, sourceRefs: ['work_item:w1', '<img src=x onerror=alert(1)>'], truncated: true, repository: 'read_only', contentHash: 'prompt-hash', historyPath: '/local/run-history.json', historyHash: 'history-hash' } });
    const prepared = consult.querySelector<HTMLDetailsElement>('.td-consult-context__prompt');
    expect(prepared).not.toBeNull();
    expect(prepared?.open).toBe(false);
    expect(prepared?.querySelector('pre')?.textContent).toBe(prompt);
    expect(consult.querySelector('svg, img')).toBeNull();
    expect(consult.textContent).toContain('Source references: 2');
    expect([...consult.querySelectorAll('.td-consult-context__sources li')].map(source => source.textContent)).toEqual(['work_item:w1', '<img src=x onerror=alert(1)>']);
    expect(consult.textContent).toContain('Inline context was shortened.');
    expect(consult.textContent).toContain('Full run history was supplied as a separate file.');
    expect(consult.querySelector('.td-consult-context__history')?.textContent).toBe('/local/run-history.json');
    expect(consult.querySelector('.td-consult-context__history a')).toBeNull();
  });

  it('does not imply that shortened inline context includes an unrecorded full-history file', async () => {
    const consult = await openConsult({ contextSnapshot: { level: 'goals', prompt: 'Limited context.', sourceRefs: [], truncated: true, repository: 'none', contentHash: 'prompt-hash' } });
    expect(consult.textContent).toContain('Inline context was shortened.');
    expect(consult.textContent).toContain('No full history file was supplied.');
    expect(consult.textContent).toContain('Source references: 0');
    expect(consult.querySelector('.td-consult-context__history')).toBeNull();
  });

  it('distinguishes the requested level from the recorded context instead of inferring access from the request', async () => {
    const consult = await openConsult({ contextLevel: 'run', contextSnapshot: { level: 'goals', prompt: 'Recorded goals.', sourceRefs: [], truncated: false, repository: 'none', contentHash: 'prompt-hash' } });
    expect(consult.textContent).toContain('Requested context: Full run');
    expect(consult.textContent).toContain('Recorded expert context: Question and goals');
    expect(consult.textContent).toContain('No repository access');
    expect(consult.textContent).not.toContain('Read-only repository access');
  });

  it('shows only the requested level when a failed consultation has no prepared snapshot', async () => {
    const consult = await openConsult({ contextLevel: 'run', outcome: 'failed', error: 'Preparation failed' });
    expect(consult.textContent).toContain('Requested context: Full run');
    expect(consult.textContent).toContain('No prepared context is recorded.');
    expect(consult.textContent).not.toContain('Recorded expert context:');
    expect(consult.textContent).not.toContain('No repository access');
    expect(consult.textContent).not.toContain('Read-only repository access');
    expect(consult.querySelector('.td-consult-context__prompt')).toBeNull();
  });

  it('marks legacy context as unavailable without inventing a level or repository permission', async () => {
    const consult = await openConsult();
    expect(consult.textContent).toContain('Context details are unavailable for this consultation.');
    expect(consult.textContent).not.toContain('Recorded expert context:');
    expect(consult.textContent).not.toContain('Requested context:');
    expect(consult.textContent).not.toContain('No repository access');
    expect(consult.querySelector('.td-consult-context__prompt')).toBeNull();
  });

  it('shows failed consultations as failed and never presents their answer field as success',async()=>{
    const run:RunDetail={id:'r1',state:'active',template:'dynamic',phases:['dynamic'],currentPhaseIndex:0,blockedReason:null,executionCount:2,attempts:[{id:'attempt',phase:'dynamic',attempt:1,state:'executing',outcome:null,leadAgentId:'a1',reviews:[],selection:{dynamicConsults:[{id:'c1',expertAgentId:'a2',agent:'Maya',role:'opinion',question:'Does this survive a reload?',questionId:'reload',round:1,durationMs:2000,outcome:'failed',answer:'Unconfirmed answer must not show',error:'Provider unavailable'}]}}]};
    const {modal,dialog}=setup({run,item:{template:'dynamic'}});await modal.open('w1','activity');
    expect(dialog().querySelector('.td-consult summary')?.textContent).toContain('Maya · Opinion · round 1 · 2 s · Failed');
    expect(dialog().textContent).toContain('Provider unavailable');expect(dialog().textContent).not.toContain('Unconfirmed answer must not show');
  });
  it('restarts a Dynamic task whose budget is used up, as any other, from a fresh allowance',async()=>{
    const run:RunDetail={id:'r1',state:'blocked',template:'dynamic',phases:['dynamic'],currentPhaseIndex:0,blockedReason:'Agent runs budget used up',blockedDetail:{code:'budget_used',max:40},executionCount:40,attempts:[]};
    const {modal,dialog,client}=setup({run,item:{template:'dynamic'},card:{state:'blocked',blockedReason:run.blockedReason}});await modal.open('w1');
    button(dialog(),m.task_restart())!.click();await tick();
    expect(client.request).toHaveBeenCalledWith('POST','/api/work-items/w1/resume',{restart:true});
  });
  it('restarts a run that used up its allowance even when another block is named, as a retry could not go on',async()=>{
    const run:RunDetail={id:'r1',state:'blocked',template:'dynamic',phases:['dynamic'],currentPhaseIndex:0,blockedReason:'Required final verification is missing from: Orion, Cleo.',blockedDetail:{code:'dynamic_reviews_missing',names:['Orion','Cleo']},executionCount:40,budget:{maxExecutions:40},attempts:[]};
    const {modal,dialog,client}=setup({run,item:{template:'dynamic'},card:{state:'blocked',blockedReason:run.blockedReason}});await modal.open('w1');
    button(dialog(),m.task_restart())!.click();await tick();
    expect(client.request).toHaveBeenCalledWith('POST','/api/work-items/w1/resume',{restart:true});
  });
});

describe('the run steps of a work item', () => {
  // A bug-fix run, a different field from the example in the request: its steps are data.
  const bugRun = (over: Partial<RunDetail> = {}): RunDetail => ({
    id: 'r1', state: 'active', template: 'bug', phases: ['diagnosis', 'fix_plan', 'fix', 'regression'], currentPhaseIndex: 2, blockedReason: null, executionCount: 4,
    attempts: [
      { id: 'x1', phase: 'diagnosis', attempt: 1, state: 'approved', outcome: null, leadAgentId: 'a1', createdAt: '2026-11-07T11:00:00Z', reviews: [] },
      { id: 'x2', phase: 'fix', attempt: 1, state: 'revision_requested', outcome: null, leadAgentId: 'a1', createdAt: '2026-11-07T11:48:45Z', reviews: [] },
      { id: 'x3', phase: 'fix', attempt: 2, state: 'executing', outcome: null, leadAgentId: 'a1', createdAt: '2026-11-07T11:55:00Z', reviews: [] },
    ],
    ...over,
  });
  const steps = (root: ParentNode) => [...root.querySelectorAll('.td-step')].map((s) => [s.getAttribute('data-step'), s.querySelector('.td-step__name')?.textContent]);

  afterEach(() => vi.useRealTimers());

  it.each([
    ['passed', false, 'completed', 'passed', 'Passed'],
    ['none', false, 'completed', 'not_run', 'Not run'],
    ['off', false, 'completed', 'not_run', 'Not run'],
    ['not_started', false, 'blocked', 'not_run', 'Not run'],
    ['failed', false, 'blocked', 'failed', 'Unsuccessful'],
    ['timed_out', false, 'blocked', 'failed', 'Unsuccessful'],
    ['stood_in', false, 'completed', 'unverified', 'Not verified'],
    ['future_result', false, 'completed', 'unverified', 'Not verified'],
    ['timed_out', true, 'active', 'active', 'in progress'],
  ] as const)('shows the actual check result %s (retrying %s), independently of run completion', async (result, retrying, state, status, label) => {
    const run = bugRun({ state, currentPhaseIndex: 3, attempts: [
      { id: 'check-1', phase: 'regression', attempt: 1, state: state === 'active' ? 'executing' : 'complete',
        outcome: 'passed', leadAgentId: null, reviews: [], checkResult: { result, retrying } },
    ] } as unknown as Partial<RunDetail>);
    const { modal, dialog } = setup({ run, item: { state: state === 'completed' ? 'done' : 'running' } });
    await modal.open('w1');
    const check = dialog().querySelectorAll('.td-step')[3]!;
    expect(check.getAttribute('data-step')).toBe(status);
    expect(check.textContent).toContain(label);
    if (status !== 'active') expect(check.querySelector('.td-step__result')?.textContent).toBe(label);
    if (state === 'completed') expect(check.hasAttribute('aria-current')).toBe(false);
  });

  it('keeps a single completed check visible when it did not run', async () => {
    const run = bugRun({ state: 'completed', phases: ['regression'], currentPhaseIndex: 0, attempts: [
      { id: 'check', phase: 'regression', attempt: 1, state: 'complete', outcome: null, leadAgentId: null, reviews: [], checkResult: { result: 'none', retrying: false } },
    ] });
    const { modal, dialog } = setup({ run, item: { state: 'done' } }); await modal.open('w1');
    expect(dialog().querySelector('.td-step[data-step="not_run"] .td-step__result')?.textContent).toBe('Not run');
  });

  it('does not reuse an old failed check for a newer attempt still running', async () => {
    const run = bugRun({ currentPhaseIndex: 3, attempts: [
      { id: 'old', phase: 'regression', attempt: 1, state: 'failed', outcome: 'failed', leadAgentId: null, reviews: [], checkResult: { result: 'failed', retrying: false } },
      { id: 'new', phase: 'regression', attempt: 2, state: 'executing', outcome: null, leadAgentId: null, reviews: [] },
    ] } as unknown as Partial<RunDetail>);
    const { modal, dialog } = setup({ run }); await modal.open('w1');
    expect(steps(dialog())[3]![0]).toBe('active');
  });

  it('lists each step as done, current or ahead, with the time on the current step and who works on it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-07T12:00:00Z'));
    const { modal, dialog } = setup({ run: bugRun(), item: { type: 'bug', state: 'running' }, card: { state: 'running', workingAgent: { id: 'a1', name: 'Leo', avatarUrl: null, provider: 'claude-code' } } });
    await modal.open('w1');
    const box = dialog().querySelector('.td-steps')!;
    expect(box.querySelector('ol')?.getAttribute('aria-label')).toBe('Steps');
    expect(steps(box)).toEqual([['done', 'Diagnosis'], ['done', 'Fix plan'], ['active', 'Fix'], ['pending', 'Regression']]);
    expect(box.querySelector('.td-step[data-step="active"] .td-step__round')?.textContent).toBe('revision round 1');
    const live = box.querySelector<HTMLButtonElement>('.td-steps__live')!;
    expect(live.querySelector('.td-steps__live-text')?.textContent).toBe('Leo is working on Fix');
    expect(live.querySelector('.td-steps__live-time')?.textContent).toBe('11m 15s');
    expect(live.getAttribute('aria-expanded')).toBe('false');
    live.click();
    expect(dialog().querySelector('.td-steps__live')?.getAttribute('aria-expanded')).toBe('true');
    expect(dialog().querySelector('.td-steps__trail')?.textContent).toBe('No steps reported yet.');
  });

  it('opens what the agents did so far under the live line, the current step last, and closes it again', async () => {
    const step = (agentName: string, text: string) => ({ agentId: agentName, agentName, role: 'lead', phase: 'fix', text, at: '2026-11-07T11:56:00Z' });
    const run = bugRun({ liveSteps: [step('Leo', 'Reading invoice_rounding.py'), step('Leo', 'Running pytest -k rounding'), step('Nova', 'Checking the rounding diff')] });
    const { modal, dialog } = setup({ run, item: { type: 'bug', state: 'running' }, card: { state: 'running', workingAgent: { id: 'a1', name: 'Leo', avatarUrl: null, provider: 'claude-code' } } });
    await modal.open('w1');
    expect(dialog().querySelector('.td-steps__trail')).toBeNull();
    dialog().querySelector<HTMLButtonElement>('.td-steps__live')!.click();
    const items = [...dialog().querySelectorAll('.td-steps__trail li')];
    expect(items.map((li) => li.textContent)).toEqual(['Leo · Reading invoice_rounding.py', 'Leo · Running pytest -k rounding', 'Nova · Checking the rounding diff']);
    expect(items.at(-1)!.querySelector('.bx-spin')).not.toBeNull();
    expect(items[0]!.querySelector('.bx-spin')).toBeNull();
    dialog().querySelector<HTMLButtonElement>('.td-steps__live')!.click();
    expect(dialog().querySelector('.td-steps__trail')).toBeNull();
  });

  it('shows the blocked step and no live line while the run is stopped, and every step done once it completed', async () => {
    const blocked = setup({ run: bugRun({ state: 'blocked', blockedReason: 'Waiting' }), item: { state: 'blocked' }, card: { state: 'blocked' } });
    await blocked.modal.open('w1');
    expect(steps(blocked.dialog())[2]).toEqual(['blocked', 'Fix']);
    expect(blocked.dialog().querySelector('.td-steps__live')).toBeNull();
    blocked.modal.close();
    blocked.dialog().remove();
    const done = setup({ run: bugRun({ state: 'completed', currentPhaseIndex: 3 }), item: { state: 'done' }, card: { state: 'done' } });
    await done.modal.open('w1');
    expect(steps(done.dialog()).map(([status]) => status)).toEqual(['done', 'done', 'done', 'done']);
    expect(done.dialog().querySelector('.td-steps__live')).toBeNull();
  });

  it('keeps only the live line for a run of one step, and shows nothing before a run', async () => {
    const single = setup({ run: bugRun({ phases: ['dynamic'], currentPhaseIndex: 0, attempts: [] }), card: { state: 'running' } });
    await single.modal.open('w1');
    expect(single.dialog().querySelector('.td-step')).toBeNull();
    expect(single.dialog().querySelector('.td-steps__live-text')?.textContent).toBe('Dynamic is in progress');
    single.modal.close();
    single.dialog().remove();
    const none = setup();
    await none.modal.open('w1');
    expect(none.dialog().querySelector('.td-steps')?.hasChildNodes() ?? false).toBe(false);
  });

  it('while the lead decides how a stuck item goes on, it says so and offers no choices of its own', async () => {
    const detail = { code: 'review_rounds' as const, phase: 'dynamic', rounds: 1, alternative: false, findings: ['1 substantiated critical/major finding(s) from Maya'] };
    const { modal, dialog } = setup({
      run: {
        id: 'r1', state: 'blocked', template: 'dynamic', phases: ['dynamic'], currentPhaseIndex: 0,
        blockedReason: 'Dynamic still has blocking review findings', blockedDetail: detail, leadDeciding: 'Mira', executionCount: 2, attempts: [],
      },
      item: { state: 'blocked' },
      card: { state: 'blocked', blockedDetail: detail },
    });
    await modal.open('w1');
    expect(dialog().querySelector('.td-banner__summary')?.textContent).toBe(m.task_recovery_lead_deciding({ agent: 'Mira' }));
    button(dialog(), 'Recovery options').click();
    await tick();
    const recovery = dialog().querySelector('.td-recovery')!;
    expect(recovery.querySelector('.td-recovery__summary')?.textContent).toBe(m.task_recovery_lead_deciding({ agent: 'Mira' }));
    expect(recovery.querySelectorAll('.td-recovery__choice').length).toBe(0);
  });

  it('while the lead\'s decision waits for a usage limit, it says until when and offers the choices to go on now', async () => {
    const detail = { code: 'review_repeated' as const, phase: 'dynamic', findings: ['.orqestria/launch.json:10: the start recipe misses the environment file'] };
    const until = '2026-11-23T21:36:00.000Z';
    const { modal, client, dialog } = setup({
      run: {
        id: 'r1', state: 'blocked', template: 'dynamic', phases: ['dynamic'], currentPhaseIndex: 0,
        blockedReason: 'Dynamic still has the same blocking review findings', blockedDetail: detail, leadDeciding: 'Omar', leadWaiting: { until }, executionCount: 2, attempts: [],
      },
      item: { state: 'blocked' },
      card: { state: 'blocked', blockedDetail: detail },
    });
    await modal.open('w1');
    const time = new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(until));
    const text = m.task_recovery_lead_waiting({ agent: 'Omar', time });
    expect(dialog().querySelector('.td-banner__summary')?.textContent).toBe(text);
    button(dialog(), 'Recovery options').click();
    await tick();
    const recovery = dialog().querySelector('.td-recovery')!;
    expect(recovery.querySelector('.td-recovery__summary')?.textContent).toBe(text);
    const choices = [...recovery.querySelectorAll<HTMLButtonElement>('.td-recovery__choice')];
    expect(choices.length).toBeGreaterThan(0);
    choices[0]!.click();
    await tick();
    expect(client.resume).toHaveBeenCalledOnce();
  });

  it('shows a 2-3 sentence plain-language summary in the user locale, collapses technical findings into details, and offers both clickable choices and free-text instruction on blocked tasks', async () => {
    localStorage.setItem('orqestria.locale', 'hu');
    try {
      const findings = [
        'docs/elokeszites/ux/vazlat-adat.js:290; docs/elokeszites/ux/index.html:15: A gyökérútvonal továbbra is a Képernyőtérképet nyitja meg az Ügyfelek nézet helyett.',
        'docs/elokeszites/ux-csomag-atadas.md:74: A két vázlat böngészős 1440/1024/390 px-es bejárása nem történt meg.',
      ];
      const detail = { code: 'review_repeated' as const, phase: 'implementation', findings };
      const { modal, client, dialog } = setup({
        run: {
          id: 'r1',
          state: 'blocked',
          template: 'feature',
          phases: ['implementation'],
          currentPhaseIndex: 0,
          blockedReason: `Same review findings repeated in round 2: ${findings.join('; ')}`,
          blockedDetail: detail,
          executionCount: 2,
          attempts: [],
        },
        item: { state: 'blocked' },
        card: { state: 'blocked', blockedDetail: detail },
      });
      await modal.open('w1');

      const topBanner = dialog().querySelector('.td-banner--danger .td-banner__text')!;
      const bannerHeadline = topBanner.querySelector('.td-banner__headline')!;
      const bannerSummary = topBanner.querySelector('.td-banner__summary')!;
      const bannerDetails = topBanner.querySelector<HTMLDetailsElement>('details.td-banner__details')!;
      expect(bannerHeadline.textContent).toBe('A(z) 2. körben ugyanaz a review-észrevétel tért vissza.');
      expect(bannerSummary.textContent).toContain('A csapat elkészítette és ellenőrizte a módosítást');
      expect(bannerSummary.nextElementSibling).toBe(bannerDetails);
      expect(bannerDetails.open).toBe(false);
      expect(bannerDetails.querySelector('summary')?.textContent).toContain('Részletes technikai megállapítások (2)');
      expect([...bannerDetails.querySelectorAll('li')].map((li) => li.textContent)).toEqual(findings);

      button(dialog(), 'Feloldási lehetőségek').click();
      await tick();
      const recovery = dialog().querySelector('.td-recovery')!;
      const summary = recovery.querySelector('.td-recovery__summary')!;
      expect(summary.textContent).toContain('A csapat elkészítette és ellenőrizte a módosítást');
      expect(summary.textContent).toContain('Válassz a lenti lehetőségek közül, vagy írd le saját szavaiddal');

      const details = recovery.querySelector<HTMLDetailsElement>('details.td-recovery__details')!;
      expect(details).not.toBeNull();
      expect(details.open).toBe(false);
      expect(details.querySelector('summary')?.textContent).toContain('Részletes technikai megállapítások (2)');
      expect([...details.querySelectorAll('li')].map((li) => li.textContent)).toEqual(findings);

      const choices = [...recovery.querySelectorAll<HTMLButtonElement>('.td-recovery__choice')];
      expect(choices.length).toBeGreaterThanOrEqual(3);
      expect(choices.map((c) => c.querySelector('.td-recovery__choice-label')?.textContent)).toContain('Jó lesz így, haladjanak tovább');

      const textarea = recovery.querySelector<HTMLTextAreaElement>('textarea.td-banner__input')!;
      expect(textarea).not.toBeNull();

      choices[1]!.click();
      await tick();
      expect(client.resume).toHaveBeenCalledWith('w1', expect.stringContaining('accepts the current implementation'));

      // Also verify a different class of block (a product/database decision block in German)
      modal.close();
      dialog().remove();
      localStorage.setItem('orqestria.locale', 'de');
      const decisionDetail = {
        code: 'review_decision' as const,
        phase: 'architecture',
        questions: ['Should expired audit tokens be purged immediately or archived for 90 days in the compliance table?'],
      };
      const decisionSetup = setup({
        run: {
          id: 'r2',
          state: 'blocked',
          template: 'feature',
          phases: ['architecture'],
          currentPhaseIndex: 0,
          blockedReason: 'Decision needed on audit token retention',
          blockedDetail: decisionDetail,
          executionCount: 1,
          attempts: [],
        },
        item: { state: 'blocked' },
        card: { state: 'blocked', blockedDetail: decisionDetail },
      });
      await decisionSetup.modal.open('w1');
      await tick();
      const decTopBanner = decisionSetup.dialog().querySelector('.td-banner--danger .td-banner__text')!;
      expect(decTopBanner.querySelector('.td-banner__summary')?.textContent).toContain('braucht das Team eine kurze Entscheidung von dir');
      expect(decTopBanner.querySelector<HTMLDetailsElement>('details.td-banner__details')?.open).toBe(false);
      const decRecovery = decisionSetup.dialog().querySelector('.td-recovery')!;
      expect(decRecovery.querySelector('.td-recovery__summary')?.textContent).toContain('braucht das Team eine kurze Entscheidung von dir');
      expect(decRecovery.querySelector<HTMLDetailsElement>('details.td-recovery__details')?.open).toBe(false);
      expect(decRecovery.querySelectorAll('.td-recovery__choice').length).toBeGreaterThanOrEqual(3);
    } finally {
      localStorage.removeItem('orqestria.locale');
    }
  });
});

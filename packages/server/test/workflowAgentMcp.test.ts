import { afterEach, describe, expect, it } from 'vitest';
import { extractProposals, extractWorkflowProposal } from '../src/chat.ts';
import { extractSpec, HUB_TASK_DEFAULTS, specPrompt, type ChatTask } from '../src/chatTasks.ts';
import { handleInternalMcpRequest } from '../src/internalMcp.ts';
import type { Runtime } from '../src/runtime.ts';
import { parsePlan } from '../src/workflow/planning.ts';
import { describeWorkflowsForPrompt } from '../src/workflow/steps.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

async function setup(): Promise<{ rt: Runtime; repo: string }> {
  dir = scratchDir();
  const repo = await makeRepo(dir);
  const rt = makeRuntime(dir);
  runtimes.push(rt);
  return { rt, repo };
}

describe('Workflow descriptions, agent selection, chat workflow proposals, and internal MCP', () => {
  it('seeds built-in workflow descriptions and persists custom descriptions', async () => {
    const { rt } = await setup();
    const small = rt.workflows.get('small');
    expect(small.description?.length).toBeGreaterThan(10);

    const updated = rt.workflows.save('small', { ...small, description: 'Use for 1-2 file changes.' }, small.version, 'tester');
    expect(updated.description).toBe('Use for 1-2 file changes.');
    expect(rt.workflows.get('small').description).toBe('Use for 1-2 file changes.');

    const promptText = describeWorkflowsForPrompt(rt.workflows.list());
    expect(promptText).toContain('"small"');
    expect(promptText).toContain('Use for 1-2 file changes.');
    expect(promptText).toContain('implementation');
  });

  it('includes active workflows in task spec prompt and parses workflow keys on task specs, proposals, and epic plans', async () => {
    const { rt } = await setup();
    const fakeTask: ChatTask = {
      id: 't1',
      conversationId: 'c1',
      roadmapItemId: null,
      originMessageId: null,
      projectId: 'p1',
      title: 'Add dark mode toggle',
      summary: 'Toggle theme in header',
      speakerAgentId: null,
      consult: [],
      autonomy: 'auto',
      path: 'board',
      status: 'specifying',
      spec: null,
      workItemIds: [],
      question: null,
      error: null,
      failure: null,
      dismissed: false,
      unblock: { current: null, decided: [] },
      settings: HUB_TASK_DEFAULTS,
      createdAt: '',
      updatedAt: '',
    };
    const prompt = specPrompt(fakeTask, true, ['Leo'], [], HUB_TASK_DEFAULTS, 10, rt.workflows.list(), { draftGoals: false });
    expect(prompt).toContain('Available workflows:');
    expect(prompt).toContain('"small"');

    const specReply = [
      'Here is the specification:',
      '```orqestria-task-spec',
      JSON.stringify({
        title: 'Add dark mode toggle',
        description: 'Toggle theme in header',
        acceptance: ['Persists preference'],
        workflow: 'task',
        subtasks: [
          { title: 'Investigate CSS variables', description: 'Check tokens', acceptance: ['Notes saved', 'Persists preference'], workflow: 'spike' },
        ],
      }),
      '```',
    ].join('\n');
    const extractedSpec = extractSpec(specReply);
    expect(extractedSpec.spec?.workflow).toBe('task');
    expect(extractedSpec.spec?.subtasks[0]?.workflow).toBe('spike');

    const proposalReply = [
      'Proposed items:',
      '```orqestria-work-items',
      JSON.stringify([
        { title: 'Fix login crash', type: 'bug', priority: 'high', workflow: 'bug', description: 'Null check', acceptance: ['No crash'] },
      ]),
      '```',
    ].join('\n');
    const extractedProposals = extractProposals(proposalReply);
    expect(extractedProposals.proposals).toHaveLength(1);
    expect(extractedProposals.proposals[0]?.workflow).toBe('bug');

    const planReply = JSON.stringify({
      items: [
        { key: 's1', title: 'Spike auth options', type: 'spike', workflow: 'spike', description: 'Compare OAuth providers', acceptance: ['Decision recorded'], dependsOn: [] },
        { key: 's2', title: 'Implement login form', type: 'subtask', workflow: 'small', dependsOn: ['s1'] },
      ],
    });
    const parsedPlan = parsePlan(planReply);
    expect('plan' in parsedPlan).toBe(true);
    if ('plan' in parsedPlan) {
      expect(parsedPlan.plan.items[0]?.workflow).toBe('spike');
      expect(parsedPlan.plan.items[1]?.workflow).toBe('small');
    }
  });

  it('extracts and applies orqestria-workflow proposals in Agent Chat', async () => {
    const { rt, repo } = await setup();
    const project = await rt.projects.register({ name: 'Demo', repoPath: repo }, 'tester');
    const agent = rt.agents.create({ name: 'Nova', role: 'Engineer', provider: 'claude-code' }, 'tester');

    const reply = [
      'I prepared a fast hotfix workflow for you:',
      '```orqestria-workflow',
      JSON.stringify({
        name: 'Fast Hotfix',
        description: 'Use for urgent production fixes that only need diagnosis, fix, and regression tests.',
        defaultFor: [],
        budget: 25,
        steps: [
          { type: 'diagnosis', lead: 'Nova', level: 'balanced', reviewerCount: 1 },
          { type: 'fix', lead: 'Nova', level: 'strong', tdd: true },
          { type: 'regression' },
        ],
      }),
      '```',
    ].join('\n');

    const extracted = extractWorkflowProposal(reply);
    expect(extracted.content).toBe('I prepared a fast hotfix workflow for you:');
    expect(extracted.workflow).not.toBeNull();
    expect(extracted.workflow?.workflow.name).toBe('Fast Hotfix');
    expect(extracted.workflow?.workflow.description).toContain('urgent production fixes');

    const convId = 'conv-wf-1';
    const msgId = 'msg-wf-1';
    const ts = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?)')
      .run(convId, project.id, 'Workflow setup', 'tester', ts, ts);
    rt.db.prepare('INSERT INTO chat_messages (id, conversation_id, role, author, content, status, proposals, created_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(msgId, convId, 'assistant', 'Cortex', extracted.content, 'done', JSON.stringify([extracted.workflow]), ts, ts);

    const applied = rt.chat.applyWorkflowProposal(msgId, 'tester');
    expect(applied.workflow.name).toBe('Fast Hotfix');
    expect(applied.workflow.description).toContain('urgent production fixes');
    expect(applied.workflow.steps[0]?.lead).toBe(agent.id);
    expect(applied.message.workflowProposal?.savedKey).toBe(applied.workflow.key);
  });

  it('reads and updates board delivery switches through MCP with validation and audit', async () => {
    const { rt, repo } = await setup();
    const project = await rt.projects.register({ repoPath: repo }, 'tester');
    const call = (name: string, args: Record<string, unknown>) => handleInternalMcpRequest(rt, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    }, 'agent:test')?.result as { isError?: boolean; structuredContent: any };
    expect(call('get_board_settings', { projectId: project.id }).structuredContent.options).toMatchObject({ reviewColumn: false, deployColumn: false });
    const result = call('update_board_settings', { projectId: project.id, reviewColumn: true, deployColumn: true });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent.options).toMatchObject({ reviewColumn: true, deployColumn: true });
    expect(call('update_board_settings', { projectId: project.id, deployColumn: 'false' }).isError).toBe(true);
    expect(rt.boardSettings.get(project.id).options.deployColumn).toBe(true);
    // Desktop apps in the sandbox are the person's security choice: no agent may switch them on.
    expect(call('update_board_settings', { projectId: project.id, desktopApps: true }).isError).toBe(true);
    expect(rt.boardSettings.get(project.id).options.desktopApps).toBe(false);
    expect(call('update_board_settings', { projectId: project.id, reviewColumn: false, deployColumn: false }).structuredContent.options)
      .toMatchObject({ reviewColumn: false, deployColumn: false });
    expect(rt.db.prepare("SELECT actor FROM events WHERE type = 'project.board_settings_changed' ORDER BY id DESC LIMIT 1").get()).toEqual({ actor: 'agent:test' });
  });

  it('serves workflow and work-item tools through the internal MCP handler', async () => {
    const { rt, repo } = await setup();
    const project = await rt.projects.register({ name: 'MCP Project', repoPath: repo }, 'tester');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Update README' }, 'tester');

    const listTools = handleInternalMcpRequest(rt, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(listTools?.result).toBeDefined();
    const toolNames = ((listTools?.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    expect(toolNames).toEqual([
      'manage_scheduled_tasks',
      'get_board_settings',
      'update_board_settings',
      'list_workflows',
      'get_workflow',
      'save_workflow',
      'set_work_item_workflow',
      'list_work_items',
    ]);

    const saveRes = handleInternalMcpRequest(rt, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'save_workflow',
        arguments: {
          name: 'Docs Flow',
          description: 'Use for documentation-only tasks.',
          budget: 15,
          steps: [{ type: 'documentation', level: 'light', reviewerCount: 1 }],
        },
      },
    });
    const savedWf = (saveRes?.result as { structuredContent: { workflow: { key: string; name: string; description: string } } }).structuredContent.workflow;
    expect(savedWf.name).toBe('Docs Flow');
    expect(savedWf.description).toBe('Use for documentation-only tasks.');

    const assignRes = handleInternalMcpRequest(rt, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'set_work_item_workflow',
        arguments: {
          workItemId: item.id,
          workflow: savedWf.key,
        },
      },
    });
    const assigned = (assignRes?.result as { structuredContent: { workItem: { workflow: string } } }).structuredContent.workItem;
    expect(assigned.workflow).toBe(savedWf.key);
    expect(rt.workItems.get(item.id).template).toBe(savedWf.key);
  });

  it('lists the board\'s work items through the internal MCP handler, by project and state', async () => {
    const { rt, repo } = await setup();
    const project = await rt.projects.register({ name: 'MCP Project', repoPath: repo }, 'tester');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Update README' }, 'tester');
    const call = (args: Record<string, unknown>) => handleInternalMcpRequest(rt, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_work_items', arguments: args } })?.result as
      { isError?: boolean; structuredContent: { workItems: Array<{ id: string; projectId: string; title: string; state: string }> } };

    const all = call({});
    expect(all.isError).toBeFalsy();
    expect(all.structuredContent.workItems.map((w) => [w.id, w.projectId, w.title])).toEqual([[item.id, project.id, 'Update README']]);
    expect(call({ projectId: project.id, state: item.state }).structuredContent.workItems.map((w) => w.id)).toEqual([item.id]);
    expect(call({ projectId: project.id, state: 'done' }).structuredContent.workItems).toEqual([]);
  });

  it('answers a call it cannot serve with a tool error that says what is missing', async () => {
    const { rt } = await setup();
    const call = (name: string, args: Record<string, unknown> = {}) => {
      const result = handleInternalMcpRequest(rt, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })?.result as { isError?: boolean; structuredContent: { error: string } };
      return [result.isError, result.structuredContent.error];
    };
    expect(call('get_workflow')).toEqual([true, 'Give the workflow\'s key']);
    expect(call('set_work_item_workflow', { workItemId: 'w1' })).toEqual([true, 'Give the work item\'s id and the workflow\'s key']);
    expect(call('drop_tables')).toEqual([true, 'Orqestria\'s MCP server has no tool named drop_tables']);
  });
});

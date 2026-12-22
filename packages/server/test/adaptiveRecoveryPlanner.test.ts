import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { causeKey } from '../src/workflow/recoveryLadder.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    rt.chat.stop(); rt.orchestrator.stop();
    await rt.chat.idle(); await rt.orchestrator.waitForIdle();
    rt.close();
  }
  vi.restoreAllMocks();
  // Preserve every isolated fixture, including its database and repository.
});

async function recover(mode: 'auto' | 'manual' | 'balanced', priorRepair: boolean | 'another_cause') {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: () => ({ answer: '```orqestria-unblock\n' + JSON.stringify({
    choices: [{ label: 'Review the proposal', instruction: 'Confirm the proposed data source before continuing.' }],
    serious: true, why: 'The requested source has a different usage agreement.',
  }) + '\n```' }) });
  const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
  runtimes.push(rt);
  vi.spyOn(rt.mcp, 'forDecision').mockResolvedValue({ allow: [] });
  const project = await rt.projects.register({ name: 'Research recovery', repoPath: await makeRepo(dir) }, 'test');
  const owner = rt.agents.create({ name: 'Study coordinator', role: 'Research supervisor', provider: 'claude-code',
    modelSelection: mode, preferredModel: mode === 'manual' ? 'haiku' : null, fallbackEngines: [] }, 'test');
  rt.projectLead.initialize(project.id, { agentId: owner.id, autonomy: 'autonomous', instructions: 'Preserve the agreed study.' }, 'person');
  const conversationId = randomUUID(), timestamp = new Date().toISOString();
  rt.db.prepare('INSERT INTO chat_conversations (id,project_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run(conversationId, project.id, 'Existing study', 'person', timestamp, timestamp);
  const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: owner.id, originMessageId: null,
    title: 'Validate the study', summary: 'Check the original source', consult: [], path: 'chat', autonomy: 'autonomous', status: 'running',
    settings: { ...HUB_TASK_DEFAULTS, mergeAtEnd: false, restarts: 0, projectLead: { agentId: owner.id, revision: 1 } },
  }, 'person');
  const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Check study records', acceptance: ['Every result cites its source'],
    source: 'chat', chatConversationId: conversationId }, 'test');
  const runId = randomUUID();
  const detail = { code: 'review_repeated' as const, phase: 'implementation', findings: ['The original source is unavailable'] };
  const reason = detail.findings[0]!;
  const key = causeKey({ blockedDetail: detail, blockedReason: reason }, []);
  rt.db.prepare(`INSERT INTO runs (id,project_id,work_item_id,template,phases,state,budget,blocked_reason,blocked_detail,recovery_state,created_at,updated_at)
    VALUES (?,?,?,'task','["implementation"]','blocked',?,?,?,?,?,?)`)
    .run(runId, project.id, item.id, JSON.stringify({ maxExecutions: 20 }), reason, JSON.stringify(detail),
      JSON.stringify({ schemaVersion: 1, operationGeneration: 0, ladder: { causes: priorRepair
        ? { [priorRepair === 'another_cause' ? 'unrelated-cause' : key]: [{ class: 'repair', at: timestamp, decisionEventId: null }] } : {}, ...(priorRepair ? { startedAt: timestamp } : {}) } }), timestamp, timestamp);
  rt.db.prepare("UPDATE work_items SET state='blocked' WHERE id=?").run(item.id);
  rt.chat.tasks.update(task.id, { workItemIds: [item.id] }, 'test');
  rt.chat.recover();
  await rt.chat.supervise(); await rt.chat.idle();
  const calls = backend.calls.filter(call => call.phase === 'chat' && !call.prompt.startsWith('AUTONOMOUS BACKLOG SELECTION'));
  expect(calls).toHaveLength(1);
  const selection = rt.events.matching(project.id, 'chat.model_selected', 'agentId', owner.id).at(-1)!.payload.selection;
  return { request: calls[0]!, selection };
}

describe('adaptive recovery planning at real dispatch', () => {
  it('uses deeper reasoning after a previous repair failed on the same cause', async () => {
    const { request, selection } = await recover('auto', true);
    expect(request.model).toBe('opus');
    expect(selection).toMatchObject({ tier: 'strong', reason: 'replanning', source: 'auto' });
  });
  it('keeps the first diagnosis at its ordinary cost', async () => {
    const { request, selection } = await recover('auto', false);
    expect(request.model).toBe('sonnet');
    expect(selection).toMatchObject({ tier: 'balanced', reason: 'development_task' });
  });
  it('does not increase the cost because an unrelated cause needed repair', async () => {
    const { request, selection } = await recover('auto', 'another_cause');
    expect(request.model).toBe('sonnet');
    expect(selection).toMatchObject({ tier: 'balanced', reason: 'development_task' });
  });
  it.each(['manual', 'balanced'] as const)('preserves the person’s %s selection even after failed repair', async mode => {
    const { request, selection } = await recover(mode, true);
    expect(request.model).toBe(mode === 'manual' ? 'haiku' : 'sonnet');
    expect(selection).toMatchObject({ reason: mode === 'manual' ? 'manual_model' : 'manual_tier', source: 'agent' });
  });
});

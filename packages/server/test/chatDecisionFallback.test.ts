import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatTask } from '../src/chatTasks.ts';
import { ScriptedBackend, type ExecutionRequest, type ExecutionResult } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const active: Array<{ rt: Runtime; dir: string }> = [];
afterEach(async () => {
  for (const { rt, dir } of active.splice(0)) { await rt.chat.idle(); rt.close(); cleanup(dir); }
  vi.restoreAllMocks();
});
const fence = (name: string, body: unknown) => `\n\`\`\`${name}\n${JSON.stringify(body)}\n\`\`\``;
const decision = () => fence('orqestria-unblock', {
  choices: [{ label: 'Check old rows', instruction: 'Read the migration evidence before choosing a repair' }], serious: true, why: 'Confirm the migration policy',
});
const isDiagnosis = (request: ExecutionRequest) => request.phase === 'chat' && request.prompt.includes('is stuck:');
const isolatedTools = (rt: Runtime) => vi.spyOn(rt.mcp, 'forDecision').mockImplementation(async (provider) => provider === 'codex'
  ? { disable: ['external_server'] } : { claude: { definitions: {}, model: null }, allow: [] });

async function fixture(diagnose: (rt: Runtime, request: ExecutionRequest, number: number) => Partial<ExecutionResult>, autonomy: 'auto' | 'autonomous' = 'autonomous') {
  const dir = scratchDir();
  let rt: Runtime;
  let number = 0;
  let writes = 0;
  const backend = new ScriptedBackend({ script: (request) => {
    if (request.phase === 'chat') {
      if (isDiagnosis(request)) return diagnose(rt, request, ++number);
      if (request.prompt.includes('Now write the specification')) return { answer: fence('orqestria-task-spec', {
        title: 'Health endpoint', workflow: 'small', description: 'Use the fixed implementation/review phases to exercise review-round recovery for GET /health.', acceptance: ['GET /health returns 200'],
        lead: { agent: 'Leo' }, reviewers: [{ agent: 'Maya' }], subtasks: [], askBeforeStart: false, askBeforeMerge: false, reason: '',
      }) };
      return { answer: fence('orqestria-task', { title: 'Health endpoint', summary: 'Load balancer needs health evidence', consult: [] }) };
    }
    if (request.role === 'reviewer') return { answer: JSON.stringify(request.phase === 'implementation'
      ? { verdict: 'changes_requested', summary: 'checksum is missing', findings: [{ severity: 'major', location: 'health.ts:1', evidence: 'old rows have no checksum', fix: 'handle old rows' }] }
      : { verdict: 'approved', summary: 'ok', findings: [] }) };
    // Each revision changes the result, so the block is the review round limit, not a stagnant revision.
    if (request.mode === 'workspace_write') writeFileSync(join(request.cwd, `${request.phase}.txt`), `Evidence ${++writes}`);
    return { answer: 'Work evidence.' };
  } });
  rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend, cooldownMs: 60_000 });
  isolatedTools(rt);
  active.push({ rt, dir });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Fallback fixture' }, 'test');
  const owner = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code', persona: { mustDo: 'OWNER-CONTEXT' }, fallbackEngines: [{ provider: 'codex', model: null, effort: null }] }, 'test');
  rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'codex' }, 'test');
  rt.projectLead.update(project.id, { agentId: owner.id, autonomy: 'autonomous', instructions: 'MANDATE-CONTEXT: preserve the approved scope', expectedRevision: 0 }, 'person');
  rt.chat.updateHubSettings(project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
  const sent = await rt.chat.send(project.id, { agentId: owner.id, message: 'Build the health endpoint', autonomy }, 'test');
  let task: ChatTask | undefined;
  for (let i = 0; i < 200; i++) {
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    task = rt.chat.tasks.list(sent.conversation.id)[0];
    // Auto mode asks before the start: the person says yes, the recovery that follows is what the test watches.
    if (task?.status === 'awaiting_start') { rt.chat.answer(task.id, 'yes', 'test'); continue; }
    if (task?.status === 'awaiting_unblock' || task?.status === 'unblocking' && rt.chat.messages(sent.conversation.id).some((message) => message.status === 'waiting')) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!task || !['awaiting_unblock', 'unblocking'].includes(task.status)) throw new Error('Recovery did not settle');
  return { rt, dir, backend, task, project, owner };
}

describe('isolated task decision provider handoff', () => {
  it('keeps the mandate and bounded partial evidence on the next provider and records both charged attempts', async () => {
    const { rt, backend, task } = await fixture((_rt, _request, number) => number === 1 ? {
      ok: false, errorClass: 'model_unsupported', answer: `PARTIAL-CHECKSUM-EVIDENCE ${'x'.repeat(2100)} DISCARD-TAIL`,
      processStarted: true, durationMs: 17, usage: { inputTokens: 21, outputTokens: 8 }, log: 'DO-NOT-COPY-LOG', sessionId: 'DO-NOT-COPY-SESSION',
    } : { answer: decision() });
    const calls = backend.calls.filter(isDiagnosis);
    expect(calls.map((call) => call.agent.provider)).toEqual(['claude-code', 'codex']);
    for (const call of calls) {
      expect(call.prompt).toContain('OWNER-CONTEXT');
      expect(call.prompt).toContain('MANDATE-CONTEXT');
      expect(call.prompt).toContain('GET /health returns 200');
      expect(call.prompt).toContain('old rows have no checksum');
      expect(call.mode).toBe('read_only');
    }
    expect(calls[1]!.prompt).toContain('PARTIAL-CHECKSUM-EVIDENCE');
    expect(calls[1]!.prompt).not.toContain('DISCARD-TAIL');
    expect(calls[1]!.prompt).not.toContain('DO-NOT-COPY');
    // The decision policy of each CLI, plus read access to the task's worktree.
    const readDirs = [rt.worktrees.forWorkItem(task.workItemIds[0]!)!.path];
    expect(calls[0]!.mcp).toEqual({ claude: { definitions: {}, model: null }, allow: [], readDirs });
    expect(calls[1]!.mcp).toEqual({ disable: ['external_server'], readDirs });
    const dispatched = rt.events.readAfter({ after: 0, limit: 10000 }).filter((event) => event.type === 'chat.task_step_dispatched' && event.payload.step === 'unblock_diagnosis');
    expect(dispatched).toHaveLength(2);
    expect(dispatched[0]!.payload).toMatchObject({ model: calls[0]!.model, effort: calls[0]!.effort });
    const finished = rt.events.readAfter({ after: 0, limit: 10000 }).filter((event) => event.type === 'chat.task_step_finished' && event.payload.dispatchId === dispatched[0]!.payload.dispatchId);
    expect(finished[0]!.payload).toMatchObject({ errorClass: 'model_unsupported', processStarted: true, durationMs: 17, usage: { inputTokens: 21, outputTokens: 8 } });
    expect(JSON.stringify(finished[0]!.payload)).not.toContain('DO-NOT-COPY');
    expect(rt.orchestrator.latestRun(task.workItemIds[0]!)!.executionCount).toBe(backend.calls.filter((call) => call.phase !== 'chat').length + 2);
  });

  it('keeps bounded decision handoff through a provider wait and runtime restart', async () => {
    const { rt, dir, task, backend } = await fixture((_rt, request) => ({ ok: false, errorClass: 'quota_exhausted', answer: `PARTIAL-FROM-${request.agent.provider}` }));
    const waiting = rt.chat.messages(task.conversationId).find((message) => message.status === 'waiting')!;
    expect(backend.calls.filter(isDiagnosis)).toHaveLength(2);
    const row = rt.db.prepare('SELECT wait_job FROM chat_messages WHERE id = ?').get(waiting.id) as { wait_job: string };
    expect(JSON.parse(row.wait_job).engineHandoff).toEqual([
      expect.objectContaining({ provider: 'claude-code', errorClass: 'quota_exhausted', partialAnswer: 'PARTIAL-FROM-claude-code' }),
      expect.objectContaining({ provider: 'codex', errorClass: 'quota_exhausted', partialAnswer: 'PARTIAL-FROM-codex' }),
    ]);
    const before = rt.orchestrator.latestRun(task.workItemIds[0]!)!.executionCount;
    const home = rt.config.home;
    rt.close();
    active.splice(active.findIndex((entry) => entry.rt === rt), 1);
    const resumed = new ScriptedBackend({ script: () => ({ answer: decision() }) });
    const again = makeRuntime(dir, { home, supervisionIntervalMs: 0 }, { backend: resumed, now: () => Date.now() + 61_000 });
    isolatedTools(again);
    active.push({ rt: again, dir });
    await again.providers.get();
    again.orchestrator.recover();
    again.chat.recover();
    await again.chat.supervise();
    await again.chat.idle();
    expect(resumed.calls.filter(isDiagnosis)).toHaveLength(1);
    const prompt = resumed.calls.find(isDiagnosis)!.prompt;
    expect(prompt).toContain('PARTIAL-FROM-claude-code');
    expect(prompt).toContain('PARTIAL-FROM-codex');
    expect(prompt).toContain('MANDATE-CONTEXT');
    expect(again.chat.message(waiting.id).status).toBe('done');
    expect(again.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    expect(again.orchestrator.latestRun(task.workItemIds[0]!)!.executionCount).toBe(before + 1);
  });

  it('does not inject failed-answer handoff into ordinary chat with assigned tools', async () => {
    const dir = scratchDir();
    const backend = new ScriptedBackend({ script: (request) => request.agent.provider === 'claude-code'
      ? { ok: false, errorClass: 'model_unsupported', answer: 'UNTRUSTED-ORDINARY-FAILURE' } : { answer: 'A short reply.' } });
    const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
    active.push({ rt, dir });
    const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Ordinary chat' }, 'test');
    const agent = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code', fallbackEngines: [{ provider: 'codex', model: null, effort: null }] }, 'test');
    const sent = await rt.chat.send(project.id, { agentId: agent.id, message: 'Explain the design' }, 'test');
    await rt.chat.idle();
    expect(backend.calls.map((call) => call.agent.provider)).toEqual(['claude-code', 'codex']);
    expect(backend.calls[1]!.prompt).toContain('Explain the design');
    expect(backend.calls[1]!.prompt).not.toContain('UNTRUSTED-ORDINARY-FAILURE');
    expect(rt.chat.message(sent.messages[1]!.id).status).toBe('done');
  });

  it('does not call another provider after the owner authority is revoked by the first attempt', async () => {
    const { rt, backend, task } = await fixture((runtime, _request, number) => {
      if (number === 1) {
        const task = runtime.db.prepare('SELECT project_id FROM chat_tasks LIMIT 1').get() as { project_id: string };
        const { policy } = runtime.projectLead.get(task.project_id);
        runtime.projectLead.update(task.project_id, { ...policy, agentId: null, expectedRevision: policy.revision }, 'person');
      }
      return { ok: false, errorClass: 'model_unsupported', answer: 'PARTIAL-REVOKED' };
    });
    expect(backend.calls.filter(isDiagnosis)).toHaveLength(1);
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { choices: [] } });
    const resumed = rt.chat.unblock(task.id, { instruction: 'Keep the current layout and finish the task' }, 'person');
    expect(resumed.status).toBe('running');
  });

  it("names a card's own way by its label in the note, not by the instruction the agents get", async () => {
    // The card is the person's at the level where the person decides; at Autonomous the work ends with open points.
    const { rt, task } = await fixture(() => ({ ok: false, errorClass: 'model_unsupported', answer: 'PARTIAL' }), 'auto');
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    rt.chat.unblock(task.id, { instruction: 'Choose the simplest, safest option and continue.', label: 'Döntsön a csapat' }, 'person');
    const notes = (rt.db.prepare("SELECT note FROM chat_messages WHERE task_id = ? AND kind = 'note'").all(task.id) as Array<{ note: string }>).map((r) => JSON.parse(r.note));
    expect(notes.find((n) => n.kind === 'unblock_chosen')).toMatchObject({ choice: 'Döntsön a csapat' });
  });
});

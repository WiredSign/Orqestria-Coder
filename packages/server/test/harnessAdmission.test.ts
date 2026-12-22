import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { HarnessSource } from '../src/learning/harnessUsage.ts';
import type { WaitingProvider } from '../src/blockReasons.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    rt.chat.stop(); rt.orchestrator.stop();
    await rt.chat.idle(); await rt.orchestrator.waitForIdle(); rt.close();
  }
  vi.restoreAllMocks();
});
async function setup() {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: req => ({ answer: req.role === 'reviewer' ? '{"verdict":"approved","findings":[]}' : 'Complete evidence.' }) });
  const rt = makeRuntime(dir, {}, { backend }); runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  return { rt, backend, project };
}
const receiptsFor = (rt: Runtime, projectId: string, agentId: string) => rt.events.readAfter({ projectId, limit: 5000 })
  .filter(e => e.type === 'harness.receipt' && (e.payload.owner as { agentId: string }).agentId === agentId);

describe('live initial source admission', () => {
  it.each([
    ['lead', 'trust'], ['reviewer', 'assignment'], ['lead', 'pin'], ['reviewer', 'hash'], ['lead', 'unchanged'], ['reviewer', 'unchanged'],
  ] as const)('checks ordinary %s source after provider wait: %s', async (role, mutation) => {
    const { rt, backend, project } = await setup();
    const lead = rt.agents.create({ name: 'Architect', role: 'Software architect', provider: 'claude-code', fallbackModels: [] }, 'test');
    const reviewer = rt.agents.create({ name: 'Auditor', role: 'Code reviewer', provider: 'codex', fallbackModels: [] }, 'test');
    const target = role === 'lead' ? lead : reviewer;
    const skill = rt.skills.create({ name: 'Legal evidence', description: '', body: 'LEGAL_METHOD_SENTINEL', ...(mutation === 'pin' ? {} : { projectId: project.id }) }, 'test');
    if (mutation !== 'pin') rt.skills.assign({ skillId: skill.id, agentId: target.id, mode: 'mandatory' }, 'test');
    const workflow = rt.workflows.get('small');
    rt.workflows.save('small', { ...workflow, steps: [{ type: 'design', reviewerCount: 1 }] }, workflow.version, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Evidence policy', description: 'Document the retention decision.', preferredLeadAgentId: lead.id }, 'test');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: lead.id, reviewerAgentIds: [reviewer.id] }, ...(mutation === 'pin' ? { pinnedSkillIds: [skill.id] } : {}) }, 'test');
    let waited = false, capturedAttemptId: string | undefined;
    const acquire = rt.monitor.acquire.bind(rt.monitor);
    vi.spyOn(rt.monitor, 'acquire').mockImplementation(async (...args) => {
      const release = await acquire(...args);
      const run = rt.orchestrator.latestRun(item.id);
      const prepared = run && rt.orchestrator.attempts(run.id).at(-1)?.selection.skills as Record<string, { selected: Array<{ skillId: string }> }> | undefined;
      if (args[0] === target.provider && prepared?.[target.id]?.selected.some(source => source.skillId === skill.id) && !waited) {
        waited = true; capturedAttemptId = rt.orchestrator.attempts(run!.id).at(-1)!.id;
        if (mutation === 'trust') rt.skills.setTrust(skill.id, 'untrusted', 'test');
        if (mutation === 'assignment') rt.skills.assign({ skillId: skill.id, agentId: target.id, mode: 'disabled' }, 'test');
        if (mutation === 'hash') rt.skills.update(skill.id, { body: 'CHANGED_SOURCE' }, 'test');
        if (mutation === 'pin') rt.workItems.update(item.id, { pinnedSkillIds: [] }, 'test');
      }
      return release;
    });
    await rt.orchestrator.start(item.id, 'test'); await rt.orchestrator.waitForIdle();
    expect(waited).toBe(true);
    const calls = backend.calls.filter(c => c.agent.id === target.id);
    if (mutation === 'unchanged') {
      expect(calls).toHaveLength(1); expect(calls[0]!.prompt).toContain('LEGAL_METHOD_SENTINEL');
    } else {
      expect(calls.filter(call => call.prompt.includes('LEGAL_METHOD_SENTINEL'))).toHaveLength(0);
      expect(receiptsFor(rt, project.id, target.id).filter(event => (event.payload.owner as { attemptId: string }).attemptId === capturedAttemptId)).toEqual([]);
      expect(rt.db.prepare('SELECT id FROM executions WHERE agent_id=? AND attempt_id=?').all(target.id, capturedAttemptId!)).toEqual([]);
    }
  });

  it.each(['trust', 'pin', 'resumed', 'legacy', 'unchanged'] as const)('checks normal chat source after provider wait: %s', async mutation => {
    const { rt, backend, project } = await setup();
    const agent = rt.agents.create({ name: 'Analyst', role: 'Data analyst', provider: 'claude-code', fallbackModels: [] }, 'test');
    const skill = rt.skills.create({ name: 'Data validation', description: '', body: 'DATA_METHOD_SENTINEL', ...(mutation === 'pin' ? {} : { projectId: project.id }) }, 'test');
    if (mutation !== 'pin') rt.skills.assign({ skillId: skill.id, agentId: agent.id, mode: 'mandatory' }, 'test');
    interface CapturedJob { messageId: string; promptSkills?: HarnessSource[] }
    const lifecycle = rt.chat as unknown as {
      start(job: CapturedJob): void; park(job: CapturedJob, providers: WaitingProvider[]): void;
      waitingJob(messageId: string): CapturedJob; reply(job: CapturedJob): Promise<void>;
    };
    let captured: CapturedJob | undefined;
    const capture = mutation === 'resumed' || mutation === 'legacy' ? vi.spyOn(lifecycle, 'start').mockImplementation(job => { captured = job; }) : null;
    const acquire = rt.monitor.acquire.bind(rt.monitor);
    let waited = false;
    vi.spyOn(rt.monitor, 'acquire').mockImplementation(async (...args) => {
      const release = await acquire(...args); waited = true;
      if (mutation === 'trust' || mutation === 'resumed') rt.skills.setTrust(skill.id, 'untrusted', 'test');
      if (mutation === 'pin') rt.db.prepare('UPDATE chat_messages SET skill_id=NULL WHERE skill_id=?').run(skill.id);
      return release;
    });
    const sent = await rt.chat.send(project.id, { agentId: agent.id, message: 'Check the data.', ...(mutation === 'pin' ? { skillId: skill.id } : {}) }, 'test');
    if (capture) {
      capture.mockRestore(); expect(captured).toBeDefined();
      if (mutation === 'legacy') delete captured!.promptSkills;
      lifecycle.park(captured!, [{ provider: agent.provider, hold: 'quota', until: '2099-01-01T00:00:00.000Z' }]);
      const restored = lifecycle.waitingJob(captured!.messageId);
      rt.db.prepare("UPDATE chat_messages SET status='running' WHERE id=?").run(restored.messageId);
      await lifecycle.reply(restored);
    }
    await rt.chat.idle();
    expect(waited).toBe(true);
    if (mutation === 'unchanged') {
      expect(backend.calls).toHaveLength(1); expect(backend.calls[0]!.prompt).toContain('DATA_METHOD_SENTINEL');
    } else {
      expect(backend.calls).toHaveLength(0); expect(receiptsFor(rt, project.id, agent.id)).toEqual([]);
      expect(rt.chat.message(sent.messages[1]!.id).status).toBe('failed');
    }
  });
});

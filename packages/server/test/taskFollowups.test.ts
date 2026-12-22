import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { ROADMAP_RUN_TOKEN_ENV } from '../src/roadmap/agentMcp.ts';
import type { Runtime } from '../src/runtime.ts';
import { resumesByItself } from '../src/chatTasks.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); /* Preserve fixture databases. */ });

async function setup(ending: 'wait' | 'question' | 'failed' = 'wait') {
  const dir = scratchDir();
  const until = new Date(Date.now() + 60_000).toISOString();
  let requested = false, sawSavedWork = false;
  let rt: Runtime;
  const backend = new ScriptedBackend({ script: async request => {
    if (request.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) };
    if (request.mode === 'workspace_write' && !requested) {
      requested = true;
      writeFileSync(join(request.cwd, 'checkpoint.txt'), 'saved before waiting\n');
      const token = request.mcp?.env?.[ROADMAP_RUN_TOKEN_ENV]
        ?? ((request.mcp?.claude?.definitions.orqestria_roadmap as { headers?: { Authorization?: string } } | undefined)?.headers?.Authorization ?? '').replace(/^Bearer /, '');
      const ctx = rt.roadmapAgent.contextFor(token)!;
      expect(ctx).toBeTruthy();
      const input = { until, reason: 'Check the remote job result', requestId: 'remote-job-check' };
      const first = await rt.roadmapAgent.call(ctx, 'schedule_task_follow_up', input);
      expect(await rt.roadmapAgent.call(ctx, 'schedule_task_follow_up', input)).toEqual(first);
      expect(rt.orchestrator.latestRun(item.id)?.state).toBe('active');
      if (ending === 'failed') return { ok: false, errorClass: 'unknown', answer: 'The process outcome is uncertain' };
      if (ending === 'question') return { answer: '```orqestria-question\n{"agent":"person","class":"owner","question":"Approve the next step?","matters":"The next step changes what customers see.","choices":[{"label":"Approve","means":"The next step starts","recommend":"The checks passed"},{"label":"Hold","means":"Nothing changes yet"}]}\n```' };
      return { answer: 'Saved the checkpoint; continue by checking the remote job without submitting it again.' };
    }
    if (request.mode === 'workspace_write') {
      sawSavedWork = existsSync(join(request.cwd, 'checkpoint.txt')) && request.prompt.includes('Check the remote job result') && request.prompt.includes('without submitting it again');
      writeFileSync(join(request.cwd, 'finished.txt'), 'done\n');
    }
    return { answer: 'done' };
  } });
  rt = makeRuntime(dir, {}, { backend }); runtimes.push(rt);
  rt.roadmapAgent.listening(4317);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  for (const [name, provider] of [['Leo', 'codex'], ['Maya', 'claude-code'], ['Nova', 'antigravity']] as const) {
    rt.agents.create({ name, role: name === 'Leo' ? 'Lead developer' : 'Reviewer', provider }, 'test');
  }
  const item = rt.workItems.create({ projectId: project.id, title: 'Wait for a remote job', description: 'Save a checkpoint, then check the remote job later.', type: 'task', template: 'small' }, 'test');
  await rt.orchestrator.start(item.id, 'test');
  await rt.orchestrator.waitForIdle();
  return { rt, dir, backend, item, project, until, sawSavedWork: () => sawSavedWork };
}

describe('Durable one-shot task follow-ups', () => {
  it('parks after the lead returns, releases the slot, and resumes the same run once at the deadline', async () => {
    const { rt, item, until, sawSavedWork } = await setup();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.blockedDetail).toMatchObject({ code: 'scheduled_followup', until, reason: 'Check the remote job result' });
    expect(resumesByItself(run.blockedDetail, run.blockedReason ?? '')).toBe(true);
    expect(rt.orchestrator.resumeFollowups(Date.parse(until) - 1)).toEqual([]);
    expect(rt.orchestrator.resumeFollowups(Date.parse(until))).toEqual([item.id]);
    expect(rt.orchestrator.resumeFollowups(Date.parse(until))).toEqual([]);
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)).toMatchObject({ id: run.id, state: 'completed', budget: run.budget });
    expect(sawSavedWork()).toBe(true);
  });

  it('keeps the wait and the timer alive when resuming a due follow-up fails unexpectedly', async () => {
    const { rt, item, until } = await setup();
    const failing = vi.spyOn(rt.orchestrator, 'resume').mockImplementationOnce(() => { throw new TypeError('cannot read properties of undefined'); });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(rt.orchestrator.resumeFollowups(Date.parse(until))).toEqual([]);
    } finally {
      quiet.mockRestore();
    }
    expect(failing).toHaveBeenCalledTimes(1);
    expect(rt.orchestrator.latestRun(item.id)?.blockedDetail).toMatchObject({ code: 'scheduled_followup' });
    expect(rt.orchestrator.resumeFollowups(Date.parse(until))).toEqual([item.id]);
    await rt.orchestrator.waitForIdle();
  });

  it('retains its deadline across a runtime restart', async () => {
    const { rt, dir, backend, item, until } = await setup();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.blockedDetail?.code).toBe('scheduled_followup');
    rt.close(); runtimes.splice(runtimes.indexOf(rt), 1);
    const reopened = makeRuntime(dir, {}, { backend }); runtimes.push(reopened);
    await reopened.orchestrator.recover().orphansStopped;
    expect(reopened.orchestrator.latestRun(item.id)?.state).toBe('blocked');
    expect(reopened.orchestrator.resumeFollowups(Date.parse(until))).toEqual([item.id]);
    await reopened.orchestrator.waitForIdle();
    expect(reopened.orchestrator.latestRun(item.id)).toMatchObject({ id: run.id, state: 'completed' });
  });

  it('does not mistake quota words in the follow-up reason for an early provider wake-up', async () => {
    const { rt, item } = await setup();
    const run = rt.orchestrator.latestRun(item.id)!;
    rt.db.prepare("UPDATE runs SET blocked_reason = blocked_reason || ' (rate_limited)' WHERE id = ?").run(run.id);
    expect(rt.orchestrator.resumeWaiting()).toEqual([]);
    expect(rt.orchestrator.latestRun(item.id)?.state).toBe('blocked');
  });

  it('respects manual pause and power-off instead of consuming the deadline', async () => {
    const { rt, item, until } = await setup();
    expect(rt.orchestrator.latestRun(item.id)?.blockedDetail?.code).toBe('scheduled_followup');
    rt.settings.update({ 'runtime.enabled': false }, 'test');
    expect(rt.orchestrator.resumeFollowups(Date.parse(until))).toEqual([]);
    rt.settings.update({ 'runtime.enabled': true }, 'test');
    rt.orchestrator.pause(item.id, 'person');
    expect(rt.orchestrator.resumeFollowups(Date.parse(until))).toEqual([]);
    rt.orchestrator.resume(item.id, 'person');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)?.state).toBe('completed');
  });

  it('does not replace an owner question with a timer', async () => {
    const { rt, item, until } = await setup('question');
    expect(rt.orchestrator.latestRun(item.id)?.blockedDetail?.code).toBe('lead_question');
    expect(rt.orchestrator.resumeFollowups(Date.parse(until))).toEqual([]);
  });

  it('keeps waiting for unfinished prerequisites and preserves an exhausted budget', async () => {
    const { rt, project, item, until } = await setup();
    const dependency = rt.workItems.create({ projectId: project.id, title: 'External prerequisite', type: 'task' }, 'test');
    rt.workItems.addDependency(item.id, dependency.id);
    expect(rt.orchestrator.resumeFollowups(Date.parse(until))).toEqual([]);
    expect(() => rt.orchestrator.resume(item.id, 'person')).toThrow(/dependenc/i);
    for (const state of ['ready', 'running', 'validating', 'done'] as const) rt.workItems.transition(dependency.id, state, { actor: 'test' });
    const run = rt.orchestrator.latestRun(item.id)!;
    rt.db.prepare('UPDATE runs SET execution_count = ? WHERE id = ?').run(run.budget.maxExecutions, run.id);
    expect(rt.orchestrator.resumeFollowups(Date.parse(until))).toEqual([]);
    expect(rt.orchestrator.latestRun(item.id)).toMatchObject({ state: 'blocked', budget: run.budget });
  });

  it('frees capacity for another task and never restarts a cancelled wait', async () => {
    const { rt, project, item, until } = await setup();
    rt.boardSettings.save(project.id, { maxActiveRuns: 1 }, 'test');
    const other = rt.workItems.create({ projectId: project.id, title: 'Independent', type: 'subtask' }, 'test');
    await rt.orchestrator.start(other.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(other.id).state).toBe('done');
    expect(rt.orchestrator.latestRun(item.id)?.state).toBe('blocked');
    rt.orchestrator.cancel(item.id, 'person');
    expect(rt.orchestrator.resumeFollowups(Date.parse(until))).toEqual([]);
    expect(rt.workItems.get(item.id).state).toBe('cancelled');
  });

  it('never resumes an uncertain failed execution from its earlier timer request', async () => {
    const { rt, item, until } = await setup('failed');
    expect(rt.orchestrator.latestRun(item.id)?.blockedDetail?.code).not.toBe('scheduled_followup');
    expect(rt.orchestrator.resumeFollowups(Date.parse(until))).toEqual([]);
  });
});

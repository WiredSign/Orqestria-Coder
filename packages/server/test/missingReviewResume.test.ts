/** A run held at its end for a named reviewer's approval goes back to the Dynamic step, not to the check it stopped on. */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); });

const OBJECTION = 'The survey stops in the middle of a sentence';
const SURVEY = `${'Shelf counted against its delivery note. '.repeat(200)}\nLast shelf: 42 of 42.`;

/** A named reviewer asks for a change too small to block the step, so the run reaches its end without the approval. */
async function heldAtTheEnd(options: { writes: boolean }) {
  const dir = scratchDir();
  let reviews = 0;
  const backend = new ScriptedBackend({ script: (req) => {
    if (req.role === 'reviewer') {
      return { answer: JSON.stringify(++reviews === 1
        ? { verdict: 'changes_requested', summary: 'Not whole', verified: [1], findings: [{ severity: 'minor', criterion: 1, location: 'survey', evidence: OBJECTION, fix: 'Hand over the whole survey' }] }
        : { verdict: 'approved', summary: 'Whole', verified: [1], findings: [] }) };
    }
    if (options.writes) writeFileSync(join(req.cwd, 'survey.txt'), 'counted\n');
    return { answer: SURVEY };
  } });
  const rt = makeRuntime(dir, {}, { backend });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), settings: { testCommand: ['node', '-e', ''] } }, 'test');
  const lead = rt.agents.create({ name: 'Surveyor', role: 'Developer', provider: 'claude-code', preferredModel: null, fallbackModels: [] }, 'test');
  const reviewer = rt.agents.create({ name: 'Auditor', role: 'Code reviewer', provider: 'codex', preferredModel: null, fallbackModels: [] }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'task', template: 'dynamic', title: 'Survey the shelves', description: 'Survey every shelf',
    acceptance: ['Every shelf is surveyed'], acceptanceChecks: [[{ kind: 'review' }]], preferredLeadAgentId: lead.id, runPolicy: { weight: 'normal' } }, 'test');
  rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: lead.id, reviewerAgentIds: [reviewer.id] } }, 'test');
  const run = await rt.orchestrator.start(item.id, 'test');
  await rt.orchestrator.waitForIdle();
  const held = rt.orchestrator.getRun(run.id);
  expect(held.blockedDetail).toEqual({ code: 'dynamic_reviews_missing', names: ['Auditor'] });
  expect(held.phases[held.currentPhaseIndex]).not.toBe('dynamic');
  const dynamic = () => rt.orchestrator.attempts(run.id).filter((attempt) => attempt.phase === 'dynamic');
  return { rt, backend, item, run, reviewer, dynamic };
}

describe('a run held for a missing named review', () => {
  it.each([true, false])('hands a new result to the same reviewer on a plain Continue (files changed: %s)', async (writes) => {
    const { rt, backend, item, run, reviewer, dynamic } = await heldAtTheEnd({ writes });
    rt.orchestrator.resume(item.id, 'user');
    await rt.orchestrator.waitForIdle();
    expect(dynamic()).toHaveLength(2);
    expect(rt.orchestrator.reviews(dynamic()[1]!.id)).toMatchObject([{ reviewerAgentId: reviewer.id, verdict: 'approved' }]);
    const second = backend.calls.filter((call) => call.role === 'lead' && call.phase === 'dynamic')[1]!;
    expect(second.prompt).toContain(OBJECTION);
    if (!writes) expect(rt.orchestrator.artifact(dynamic()[1]!.artifactId!).content).toContain(SURVEY);
    // The first round and its review stay on record, and the criteria are the original ones.
    expect(rt.orchestrator.reviews(dynamic()[0]!.id)).toHaveLength(1);
    expect(rt.workItems.get(item.id).acceptance).toEqual(['Every shelf is surveyed']);
    expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
  });

  it('goes back to the Dynamic step on the project lead\'s recovery advice too', async () => {
    const { rt, item, run, dynamic } = await heldAtTheEnd({ writes: true });
    rt.orchestrator.resume(item.id, 'orchestrator', undefined, { recoveryAdvice: 'Hand over the survey again.' });
    await rt.orchestrator.waitForIdle();
    expect(dynamic()).toHaveLength(2);
    expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
  });

  it('needs runs for the new round: Continue says the allowance is used up, Restart goes on', async () => {
    const { rt, item, run, dynamic } = await heldAtTheEnd({ writes: true });
    rt.db.prepare("UPDATE runs SET execution_count = json_extract(budget, '$.maxExecutions') WHERE id = ?").run(run.id);
    expect(() => rt.orchestrator.resume(item.id, 'user')).toThrow();
    rt.orchestrator.resume(item.id, 'user', undefined, { restart: true });
    await rt.orchestrator.waitForIdle();
    expect(dynamic()).toHaveLength(2);
    expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
  });

  it('completes without a new round once the person took the reviewer off the task', async () => {
    const { rt, item, run, dynamic } = await heldAtTheEnd({ writes: true });
    rt.db.prepare("UPDATE work_items SET manual_reviewer_ids = '[]' WHERE id = ?").run(item.id);
    rt.workItems.addEvidence(item.id, [{ criterion: 0, kind: 'review', ref: 'checked by hand', runId: run.id, by: 'user' }], 'user');
    rt.orchestrator.resume(item.id, 'user');
    await rt.orchestrator.waitForIdle();
    expect(dynamic()).toHaveLength(1);
    expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import type { Runtime } from '../src/runtime.ts';
import { agentsCanWorkOn } from '../src/chatTasks.ts';
import { listBoardDecisions } from '../src/workflow/boardDecisions.ts';
import { cleanup } from './helpers.ts';
import { approve, item, PASSING_SCRIPT, run, setup, team } from './evidenceHelpers.ts';
import type { ScriptFn } from '../src/execution/backend.ts';

const open: Array<{ rt: Runtime; dir: string }> = [];
afterEach(() => {
  for (const { rt, dir } of open.splice(0)) { rt.close(); cleanup(dir); }
});

async function start(review: string, files: Record<string, string> = {}) {
  const made = await setup(team(review), files);
  open.push(made);
  return made;
}

const ONE = ['GET /health returns 200'];
const reopened = (rt: Runtime, projectId: string) =>
  rt.events.readAfter({ projectId, limit: 5000 }).filter((e) => e.type === 'run.phase_reopened').map((e) => [e.payload.phase, e.payload.reason]);

describe('the evidence gate', () => {
  it('sends the work back when nothing proves the criteria, then blocks for the person', async () => {
    const { rt, project } = await start(approve([]));
    const work = item(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }], ONE);
    const done = await run(rt, work.id);
    expect(reopened(rt, project.id)).toContainEqual(['implementation', 'evidence missing']);
    expect(done.state).toBe('blocked');
    // The same gap after two fix rounds: a third identical result ends the rounds before the Board's three are used.
    expect(done.blockedDetail).toEqual({ code: 'evidence_missing', rounds: 2, criteria: ONE });
    const revisions = rt.orchestrator.attempts(done.id).filter((a) => a.phase === 'implementation').slice(1);
    expect(revisions.length).toBeGreaterThan(0);
    for (const attempt of revisions) expect(JSON.stringify(attempt.findings)).toContain('1. GET /health returns 200');
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).some((e) => e.type === 'evidence.missing' && e.payload.workItemId === work.id)).toBe(true);
    expect(agentsCanWorkOn(done.blockedDetail)).toBe(true);
    expect(rt.workItems.get(work.id).state).toBe('blocked');
  }, 15_000);

  it('a reviewer that verified the criterion is proof enough', async () => {
    const { rt, project } = await start(approve([1]));
    const work = item(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }], ONE);
    expect((await run(rt, work.id)).state).toBe('completed');
    expect(rt.workItems.get(work.id).state).toBe('done');
  });

  it('a reviewer that does not say what it verified approves the whole work, as before', async () => {
    const { rt, project } = await start(approve());
    const work = item(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }], ONE);
    expect((await run(rt, work.id)).state).toBe('completed');
  });

  it('a passing test run proves every criterion', async () => {
    const { rt, project } = await start(approve([]), { 'package.json': PASSING_SCRIPT });
    const work = item(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }], ONE);
    expect((await run(rt, work.id)).state).toBe('completed');
  });

  it('leaves a documentation-only run alone', async () => {
    const { rt, project } = await start(approve([]));
    const work = item(rt, project.id, [{ type: 'documentation' }], ONE);
    expect((await run(rt, work.id)).state).toBe('completed');
    expect(rt.workItems.get(work.id).evidence).toEqual([]);
  });

  it('a person’s check resumes a blocked run and releases its dependent', async () => {
    const { rt, project } = await start(approve([]));
    const work = item(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }], ONE);
    const dependent = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Next' }, 'u');
    rt.workItems.addDependency(dependent.id, work.id);
    const blocked = await run(rt, work.id);
    expect(blocked.state).toBe('blocked');
    rt.workItems.addEvidence(work.id, [{ kind: 'person', criterion: 0, ref: 'Checked in the browser', runId: null, by: 'u' }], 'u');
    rt.orchestrator.resume(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(work.id)!.state).toBe('completed');
    expect(rt.workItems.get(work.id).state).toBe('done');
    // Released: Ready is the agents' queue, so the dependent is started at once and, with no brief, blocked; the release itself is the event.
    const released = rt.events.readAfter({ projectId: project.id, limit: 5000 })
      .some((e) => e.type === 'work_item.state_changed' && e.payload.workItemId === dependent.id && e.payload.to === 'ready' && e.payload.reason === 'dependencies done');
    expect(released).toBe(true);
  }, 15_000);

  it('a note sends the work back to its code step for another round', async () => {
    const { rt, project } = await start(approve([]));
    const work = item(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }], ONE, { runPolicy: { reviewRounds: 1 } });
    const blocked = await run(rt, work.id);
    const before = rt.orchestrator.attempts(blocked.id).filter((a) => a.phase === 'implementation').length;
    rt.orchestrator.resume(work.id, 'u', 'Write a test for the health endpoint');
    const resumed = rt.orchestrator.latestRun(work.id)!;
    expect(resumed.phases[resumed.currentPhaseIndex]).toBe('implementation');
    const attempt = rt.orchestrator.attempts(resumed.id).filter((a) => a.phase === 'implementation').at(-1)!;
    expect(attempt.findings).toEqual([expect.objectContaining({ location: 'user', evidence: 'Write a test for the health endpoint' })]);
    await rt.orchestrator.waitForIdle();
    // The team still proves nothing: another full set of rounds, then held again.
    expect(rt.orchestrator.attempts(resumed.id).filter((a) => a.phase === 'implementation').length).toBeGreaterThan(before + 1);
    expect(rt.orchestrator.latestRun(work.id)!.blockedDetail).toMatchObject({ code: 'evidence_missing' });
  }, 15_000);

  // 2026-11-30: the Hub's Continue on such a card only raised the missing criteria again; proving them is the team's work.
  it('a plain Continue without proof sends the work back for the missing checks', async () => {
    const { rt, project } = await start(approve([]));
    const work = item(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }], ONE, { runPolicy: { reviewRounds: 1 } });
    await run(rt, work.id);
    expect(rt.orchestrator.resumeRefusal(work.id)).toBeNull();
    expect((await listBoardDecisions(rt, project.id)).find((card) => card.workItemId === work.id)).toMatchObject({ kind: 'blocked', actions: ['resume', 'restart'] });
    rt.orchestrator.resume(work.id, 'u');
    const resumed = rt.orchestrator.latestRun(work.id)!;
    expect(resumed.phases[resumed.currentPhaseIndex]).toBe('implementation');
    const attempt = rt.orchestrator.attempts(resumed.id).filter((a) => a.phase === 'implementation').at(-1)!;
    expect(attempt.findings).toEqual([expect.objectContaining({ location: 'acceptance criteria', evidence: expect.stringContaining('1. GET /health returns 200') })]);
    await rt.orchestrator.waitForIdle();
  }, 15_000);

  it('a card offers no Continue the resume would refuse', async () => {
    const { rt, project } = await start(approve([]));
    const work = item(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }], ONE);
    const blocked = await run(rt, work.id);
    // The allowance is used up: Continue is refused, the person's Restart starts from a fresh one.
    rt.db.prepare('UPDATE runs SET budget = ? WHERE id = ?').run(JSON.stringify({ ...blocked.budget, maxExecutions: blocked.executionCount }), blocked.id);
    expect(rt.orchestrator.resumeRefusal(work.id)).toBeTruthy();
    expect((await listBoardDecisions(rt, project.id)).find((card) => card.workItemId === work.id)?.actions).toEqual(['restart']);
  }, 15_000);
  it('a person’s approval at a gate proves the work', async () => {
    const { rt, project } = await start(approve([]));
    const work = item(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }], ONE, { approvalPhases: ['implementation'] });
    await run(rt, work.id);
    const pending = rt.orchestrator.approvals(project.id, 'pending');
    expect(pending).toHaveLength(1);
    rt.orchestrator.decideApproval(pending[0]!.id, 'approve', 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(work.id)!.state).toBe('completed');
    expect(rt.workItems.get(work.id).evidence).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'person', criterion: null, ref: pending[0]!.id, by: 'u' })]));
  }, 15_000);
  it('a design approval that says nothing does not prove the code', async () => {
    // The design reviewers approve without saying what they verified; the implementation reviewers verified none.
    const script: ScriptFn = async (req) => (req.role === 'reviewer' ? { answer: req.phase === 'implementation' ? approve([]) : approve() } : team('')(req));
    const made = await setup(script);
    open.push(made);
    const { rt, project } = made;
    const work = item(rt, project.id, [{ type: 'design' }, { type: 'implementation' }, { type: 'testing' }], ONE, { runPolicy: { reviewRounds: 1 } });
    const done = await run(rt, work.id);
    expect(done.state).toBe('blocked');
    expect(done.blockedDetail).toMatchObject({ code: 'evidence_missing' });
    expect(rt.workItems.get(work.id).evidence.filter((e) => e.kind === 'review')).toEqual([]);
  }, 15_000);

  it('a light item without a reviewer and without tests is held for the person', async () => {
    const { rt, project } = await start(approve([]));
    const work = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Copy change', acceptance: ONE, template: item(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }], ONE).template!, runPolicy: { weight: 'light', reviewRounds: 1 } }, 'u');
    const done = await run(rt, work.id);
    expect(done.state).toBe('blocked');
    expect(done.blockedDetail).toMatchObject({ code: 'evidence_missing' });
  }, 15_000);

  it('does not spend a restart on a block only proof can clear', async () => {
    const { rt, project } = await start(approve([]));
    const work = item(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }], ONE, { runPolicy: { reviewRounds: 1, restarts: 1 } });
    const done = await run(rt, work.id);
    await new Promise((resolve) => setImmediate(resolve));
    await rt.orchestrator.waitForIdle();
    expect(done.blockedDetail).toMatchObject({ code: 'evidence_missing' });
    expect(Number(rt.orchestrator.latestRun(work.id)!.budget.restartsUsed ?? 0)).toBe(0);
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).some((e) => e.type === 'run.restart_failed')).toBe(false);
  }, 15_000);
  describe('a check the run cannot produce', () => {
    const checked = (rt: Runtime, projectId: string, kind: 'preview' | 'test') => {
      const template = item(rt, projectId, [{ type: 'implementation' }, { type: 'testing' }], ONE).template!;
      return rt.workItems.create({ projectId, type: 'subtask', title: 'Screen sketch', acceptance: ONE, template, acceptanceChecks: [[{ kind }, { kind: 'review' }]] }, 'u');
    };

    it('a reviewer who verified the criterion stands in for a preview when the run has no preview step', async () => {
      const { rt, project } = await start(approve([1]), { 'package.json': PASSING_SCRIPT });
      const work = checked(rt, project.id, 'preview');
      const done = await run(rt, work.id);
      expect(done.phases).not.toContain('preview');
      expect(done.state).toBe('completed');
      expect(reopened(rt, project.id)).toEqual([]);
      expect(rt.workItems.get(work.id).evidence).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'review', criterion: 0, standsInFor: ['preview'] })]));
    });

    it('a reviewer who verified the criterion stands in for tests when the project has none', async () => {
      const { rt, project } = await start(approve([1]));
      const work = checked(rt, project.id, 'test');
      expect((await run(rt, work.id)).state).toBe('completed');
      expect(rt.workItems.get(work.id).evidence).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'review', criterion: 0, standsInFor: ['test'] })]));
    });

    it('nothing stands in when the reviewer verified nothing', async () => {
      const { rt, project } = await start(approve([]));
      const work = checked(rt, project.id, 'preview');
      expect((await run(rt, work.id)).blockedDetail).toMatchObject({ code: 'evidence_missing' });
    }, 15_000);
  });
});

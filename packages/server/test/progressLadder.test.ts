/**
 * The progress ladder (docs/superpowers/plans/2026-10-30-progress-ladder.md): every attempt records
 * whether it moved the work forward, and a stalled run gets no fresh rounds by itself. A failed code
 * run stays held for recovery: it had a shell, so it may have had an external effect.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup } from './helpers.ts';
import { approve, item, run, setup } from './evidenceHelpers.ts';

const open: Array<{ rt: Runtime; dir: string }> = [];
afterEach(() => {
  for (const { rt, dir } of open.splice(0)) { rt.close(); cleanup(dir); }
});

async function start(script: ScriptFn) {
  const made = await setup(script, {}, { arenaProtocol: 'fixture' });
  open.push(made);
  return made;
}

const ONE = ['GET /health returns 200'];
/** The lead writes the file and answers; reviewers approve everything. */
const working: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: approve() };
  writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase} by ${req.agent.name}\n`);
  return { answer: 'LEAD-SELF-SUMMARY: changed files' };
};

describe('a failed code run', () => {
  it.each([
    ['timed out', { ok: false, processStarted: true, timedOut: true, errorClass: 'timeout', log: 'killed after 20 min' }],
    ['crashed', { ok: false, processStarted: true, errorClass: 'unknown', log: 'segfault' }],
  ] as const)('that %s is held for recovery: it had a shell, so it may have had an external effect', async (_how, failure) => {
    let leadCalls = 0;
    const { rt, project } = await start(async (req) => (req.role === 'lead' && req.mode === 'workspace_write' && leadCalls++ === 0 ? failure : working(req)));
    const work = item(rt, project.id, [{ type: 'implementation' }], ONE);
    const done = await run(rt, work.id);
    expect(done.state).toBe('blocked');
    expect(done.blockedDetail).toMatchObject({
      code: 'recovery_required', phase: 'implementation',
      executions: [{ state: 'failed', errorClass: failure.errorClass }],
    });
    expect(rt.orchestrator.attempts(done.id).some((a) => a.selection.recoveryRequired === true)).toBe(true);
    expect(leadCalls).toBe(1);
  }, 15_000);
});

describe('the progress record', () => {
  /** Reviewers reject with a different major finding each round; the lead writes the same content every time. */
  const sameWorkNewFindings = (): ScriptFn => {
    let round = 0;
    return async (req) => {
      if (req.role === 'reviewer') {
        round += 1;
        return { answer: JSON.stringify({ verdict: 'changes_requested', summary: 'no', findings: [{ severity: 'major', location: `implementation.txt:${round}`, evidence: `Problem ${round}`, fix: `Fix ${round}` }] }) };
      }
      writeFileSync(join(req.cwd, 'implementation.txt'), 'the same text\n');
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    };
  };

  it('counts the rounds without progress', async () => {
    const { rt, project } = await start(sameWorkNewFindings());
    const work = item(rt, project.id, [{ type: 'implementation' }], ONE, { runPolicy: { reviewRounds: 2 } });
    const done = await run(rt, work.id);
    expect(done.state).toBe('blocked');
    // One blocking finding per reviewer seat each round, the artifact never changing.
    expect(done.progress).toMatchObject({ phase: 'implementation', artifactChanged: false, repeat: false });
    expect(done.progress!.openFindings).toBeGreaterThan(0);
    expect(done.progress!.stall).toBeGreaterThanOrEqual(2);
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter((e) => e.type === 'run.progress').length).toBeGreaterThanOrEqual(2);
  }, 15_000);

  it('resets on a real change and ends at zero on an approval', async () => {
    let round = 0;
    const { rt, project } = await start(async (req) => {
      if (req.role === 'reviewer') {
        round += 1;
        return { answer: round <= 2 ? JSON.stringify({ verdict: 'changes_requested', summary: 'no', findings: [{ severity: 'major', location: 'implementation.txt', evidence: 'Wrong text', fix: 'Fix it' }] }) : approve() };
      }
      writeFileSync(join(req.cwd, 'implementation.txt'), `text ${Date.now()}\n`);
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    });
    const work = item(rt, project.id, [{ type: 'implementation' }], ONE, { runPolicy: { reviewRounds: 3 } });
    const done = await run(rt, work.id);
    expect(done.state).toBe('completed');
    expect(done.progress).toMatchObject({ artifactChanged: true, openFindings: 0, stall: 0 });
  }, 15_000);
});

describe('fresh rounds', () => {
  /** Reviewers reject with a different major finding each round; the lead writes the same content every time. */
  const stalled = (): ScriptFn => {
    let round = 0;
    return async (req) => {
      if (req.role === 'reviewer') {
        round += 1;
        return { answer: JSON.stringify({ verdict: 'changes_requested', summary: 'no', findings: [{ severity: 'major', location: `implementation.txt:${round}`, evidence: `Problem ${round}`, fix: `Fix ${round}` }] }) };
      }
      writeFileSync(join(req.cwd, 'implementation.txt'), 'the same text\n');
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    };
  };
  /** Reviewers reject with a new finding each round; the lead changes the file every time (progress, never enough). */
  const struggling = (): ScriptFn => {
    let round = 0;
    return async (req) => {
      if (req.role === 'reviewer') {
        round += 1;
        return { answer: JSON.stringify({ verdict: 'changes_requested', summary: 'no', findings: [{ severity: 'major', location: 'implementation.txt', evidence: `Problem ${round}`, fix: `Fix ${round}` }] }) };
      }
      writeFileSync(join(req.cwd, 'implementation.txt'), `text ${Date.now()} ${Math.random()}\n`);
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    };
  };
  const settle = async (rt: Runtime) => {
    for (let i = 0; i < 3; i++) { await new Promise((resolve) => setImmediate(resolve)); await rt.orchestrator.waitForIdle(); }
  };

  it('a stalled run is not restarted', async () => {
    const { rt, project } = await start(stalled());
    const work = item(rt, project.id, [{ type: 'implementation' }], ONE, { runPolicy: { reviewRounds: 2, restarts: 1 } });
    const done = await run(rt, work.id);
    await settle(rt);
    const latest = rt.orchestrator.latestRun(work.id)!;
    expect(latest.state).toBe('blocked');
    expect(latest.progress!.stall).toBeGreaterThanOrEqual(2);
    expect(Number(latest.budget.restartsUsed ?? 0)).toBe(0);
    const events = rt.events.readAfter({ projectId: project.id, limit: 5000 });
    expect(events.some((e) => e.type === 'run.restart_skipped' && e.payload.reason === 'stalled')).toBe(true);
    expect(events.some((e) => e.type === 'run.restarted')).toBe(false);
    expect(done.id).toBe(latest.id);
  }, 20_000);

  it('a run that keeps changing its work is restarted as before', async () => {
    const { rt, project } = await start(struggling());
    const work = item(rt, project.id, [{ type: 'implementation' }], ONE, { runPolicy: { reviewRounds: 1, restarts: 1 } });
    await run(rt, work.id);
    await settle(rt);
    const latest = rt.orchestrator.latestRun(work.id)!;
    expect(Number(latest.budget.restartsUsed ?? 0)).toBe(1);
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).some((e) => e.type === 'run.restarted')).toBe(true);
  }, 20_000);

  it('a lead that never changes its work and fails its tests every round stalls', async () => {
    const made = await setup(async (req) => {
      if (req.role === 'reviewer') return { answer: approve() };
      writeFileSync(join(req.cwd, 'implementation.txt'), 'the same text\n');
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    }, { 'package.json': JSON.stringify({ scripts: { test: 'node -e "process.exit(require(\'fs\').existsSync(\'implementation.txt\') ? 1 : 0)"' } }) });
    open.push(made);
    const { rt, project } = made;
    const work = item(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }], ONE, { runPolicy: { reviewRounds: 2, restarts: 1 } });
    await run(rt, work.id);
    await settle(rt);
    const latest = rt.orchestrator.latestRun(work.id)!;
    expect(latest.blockedDetail).toMatchObject({ code: 'tests_rounds' });
    expect(latest.progress!.stall).toBeGreaterThanOrEqual(2);
    expect(Number(latest.budget.restartsUsed ?? 0)).toBe(0);
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).some((e) => e.type === 'run.restart_skipped')).toBe(true);
  }, 30_000);
});

describe('a rejection before any reviewer sees the work', () => {
  const settleRun = async (rt: Runtime) => {
    for (let i = 0; i < 3; i++) { await new Promise((resolve) => setImmediate(resolve)); await rt.orchestrator.waitForIdle(); }
  };
  /** The lead leaves conflict markers in a tracked file every attempt: the orchestrator sends it back with the same reason each time. */
  const conflicted: ScriptFn = async (req) => {
    if (req.role === 'reviewer') return { answer: approve() };
    writeFileSync(join(req.cwd, 'implementation.txt'), '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> other\n');
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  };

  it('for the same reason twice is a round without progress: the run stalls and is not restarted', async () => {
    const made = await setup(conflicted, { 'implementation.txt': 'clean\n' });
    open.push(made);
    const { rt, project } = made;
    const work = item(rt, project.id, [{ type: 'implementation' }], ONE, { runPolicy: { reviewRounds: 2, restarts: 1 } });
    await run(rt, work.id);
    await settleRun(rt);
    const latest = rt.orchestrator.latestRun(work.id)!;
    expect(latest.state).toBe('blocked');
    expect(latest.progress!.stall).toBeGreaterThanOrEqual(2);
    const events = rt.events.readAfter({ projectId: project.id, limit: 5000 });
    expect(events.some((e) => e.type === 'run.restart_skipped' && e.payload.reason === 'stalled')).toBe(true);
    expect(events.some((e) => e.type === 'run.restarted')).toBe(false);
  }, 30_000);
});

describe('a reviewer that keeps failing', () => {
  const settleRun = async (rt: Runtime) => {
    for (let i = 0; i < 3; i++) { await new Promise((resolve) => setImmediate(resolve)); await rt.orchestrator.waitForIdle(); }
  };
  /** The lead changes its work every round; the reviewer's answer is never a review (and never the same text, so no stagnation). */
  const invalidReviewer: ScriptFn = async (req) => {
    if (req.role === 'reviewer') return { answer: `I could not finish the review (${Date.now()} ${Math.random()}).` };
    writeFileSync(join(req.cwd, 'implementation.txt'), `text ${Date.now()} ${Math.random()}\n`);
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  };

  // The seat is asked once more within the attempt (blockRetry.ts); still no review, nobody judged the work, so a person does.
  it('costs the lead no round: the seat is asked once more, the ladder counts it, and a person reviews the work', async () => {
    const made = await setup(invalidReviewer);
    open.push(made);
    const { rt, project } = made;
    const work = item(rt, project.id, [{ type: 'implementation' }], ONE, { runPolicy: { reviewRounds: 3, restarts: 1 } });
    await run(rt, work.id);
    await settleRun(rt);
    const latest = rt.orchestrator.latestRun(work.id)!;
    expect(latest.state).toBe('waiting_approval');
    const attempts = rt.orchestrator.attempts(latest.id);
    expect(attempts.map((a) => `${a.attempt}:${a.state}`)).toEqual(['1:waiting_approval']);
    expect(attempts[0]!.selection.unreviewed).toBe(true);
    expect(latest.progress).toMatchObject({ repeat: true, stall: 1 });
    const events = rt.events.readAfter({ projectId: project.id, limit: 5000 });
    expect(events.some((e) => e.type === 'phase_attempt.revision_requested')).toBe(false);
    expect(events.some((e) => e.type === 'run.restarted')).toBe(false);
  }, 30_000);
});

describe('an artifact that swings between two versions', () => {
  const settleRun = async (rt: Runtime) => {
    for (let i = 0; i < 3; i++) { await new Promise((resolve) => setImmediate(resolve)); await rt.orchestrator.waitForIdle(); }
  };
  /** Reviewers reject with a new finding each round; the lead writes version A, then B, then A again (OpenHands' ping-pong). */
  const swinging = (): ScriptFn => {
    let round = 0;
    let written = 0;
    return async (req) => {
      if (req.role === 'reviewer') {
        round += 1;
        return { answer: JSON.stringify({ verdict: 'changes_requested', summary: 'no', findings: [{ severity: 'major', location: `implementation.txt:${round}`, evidence: `Problem ${round}`, fix: `Fix ${round}` }] }) };
      }
      writeFileSync(join(req.cwd, 'implementation.txt'), written++ % 2 === 0 ? 'version A\n' : 'version B\n');
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    };
  };

  it('changes every round and moves nothing: the run stalls and is not restarted', async () => {
    const { rt, project } = await start(swinging());
    const work = item(rt, project.id, [{ type: 'implementation' }], ONE, { runPolicy: { reviewRounds: 3, restarts: 1 } });
    await run(rt, work.id);
    await settleRun(rt);
    const latest = rt.orchestrator.latestRun(work.id)!;
    expect(latest.state).toBe('blocked');
    // Every attempt differs from the previous one and, from the third on, equals the one before it.
    expect(latest.progress).toMatchObject({ artifactChanged: true, signal: 'ping_pong' });
    expect(latest.progress!.stall).toBeGreaterThanOrEqual(2);
    const events = rt.events.readAfter({ projectId: project.id, limit: 5000 });
    const progress = events.filter((e) => e.type === 'run.progress').map((e) => e.payload as { signal?: string; stall: number });
    expect(progress.length).toBeGreaterThanOrEqual(4);
    expect(progress.map((p) => p.signal)).toEqual([undefined, undefined, ...progress.slice(2).map(() => 'ping_pong')]);
    expect(progress.map((p) => p.stall)).toEqual(progress.map((_, i) => Math.max(0, i - 1)));
    expect(events.some((e) => e.type === 'run.restart_skipped' && e.payload.reason === 'stalled')).toBe(true);
    expect(events.some((e) => e.type === 'run.restarted')).toBe(false);
  }, 30_000);
});

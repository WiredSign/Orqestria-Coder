/**
 * A reviewer seat whose answer is not a review is asked once more within the attempt (blockRetry.ts);
 * one whose answer is still no review sits out the verdict: the lead cannot change that seat's answer,
 * so the round is judged by the seats that answered, and the person is told (coffee run 3, where one
 * seat blocked six rounds on its own). A seat whose run failed sits out from its second round.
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

/** Maya reviews and approves; Nova never returns a review (and never the same text). The lead changes its work every round. */
const oneSeatFails: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: req.agent.name === 'Nova' ? `I could not finish (${Date.now()} ${Math.random()}).` : approve() };
  writeFileSync(join(req.cwd, 'implementation.txt'), `text ${Date.now()} ${Math.random()}\n`);
  return { answer: 'LEAD-SELF-SUMMARY: changed files' };
};

describe('a reviewer seat that keeps failing', () => {
  it('is asked once more, then sits out: the round is judged by the seats that answered', async () => {
    const made = await setup(oneSeatFails);
    open.push(made);
    const { rt, project } = made;
    const work = item(rt, project.id, [{ type: 'implementation', reviewerCount: 2 }], ['GET /health returns 200'], { runPolicy: { reviewRounds: 3, restarts: 0 } });
    const done = await run(rt, work.id);
    const attempts = rt.orchestrator.attempts(done.id).filter((a) => a.phase === 'implementation');
    expect(attempts.map((a) => a.state)).toEqual(['complete']);
    expect(rt.orchestrator.reviews(attempts[0]!.id).map((r) => r.verdict).sort()).toEqual(['approved', 'invalid']);
    expect(done.state).toBe('completed');
    const benched = rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter((e) => e.type === 'review.seat_benched');
    expect(benched).toHaveLength(1);
    expect(rt.agents.get(String((benched[0]!.payload.reviewers as string[])[0])).name).toBe('Nova');
  }, 30_000);
});

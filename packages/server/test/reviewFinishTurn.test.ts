/** A reviewer whose time ran out before it handed anything in writes its review up in the same session (orchestrator/review.ts finishReview). */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); });

const timedOut = { ok: false, timedOut: true, exitCode: null, errorClass: 'timeout' as const, processStarted: true, reachedOutside: false };
const review = (verdict: string, verified: number[], findings: unknown[] = []) => ({ answer: JSON.stringify({ verdict, summary: 'Checked the tide table.', findings, verified }) });

/** One task of a tide-table reader; `finish` answers the reviewer's second call, and `sessionId` is what the timed-out one left. */
async function run(finish: () => ReturnType<typeof review> | { answer: string } | typeof timedOut, sessionId: string | undefined, provider: 'codex' | 'antigravity' = 'codex') {
  const dir = scratchDir();
  const reviews: ExecutionRequest[] = [];
  const backend = new ScriptedBackend({ script: (req) => {
    if (req.role !== 'reviewer') { writeFileSync(join(req.cwd, 'tides.txt'), 'high 06:12\n'); return { answer: 'Reads the table.' }; }
    reviews.push(req);
    return reviews.length === 1 ? { ...timedOut, ...(sessionId ? { sessionId } : {}) } : finish();
  } });
  const rt = makeRuntime(dir, {}, { backend });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), settings: { testCommand: ['node', '-e', ''] } }, 'test');
  const lead = rt.agents.create({ name: 'Builder', role: 'Developer', provider: 'claude-code' }, 'test');
  rt.agents.create({ name: 'Checker', role: 'Code reviewer', provider }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'task', template: 'dynamic', title: 'Tide table', description: 'Read the tide table', acceptance: ['High tide is shown'],
    acceptanceChecks: [[{ kind: 'review' }]], preferredLeadAgentId: lead.id, runPolicy: { weight: 'normal' } }, 'test');
  const started = await rt.orchestrator.start(item.id, 'test');
  await rt.orchestrator.waitForIdle();
  const stored = rt.db.prepare('SELECT verdict FROM reviews').all() as Array<{ verdict: string }>;
  return { rt, reviews, stored: stored.map((r) => r.verdict), state: rt.orchestrator.getRun(started.id).state };
}

const asked = (req: ExecutionRequest) => req.prompt.includes('YOUR REVIEW TIME RAN OUT');

describe('a review whose time ran out', () => {
  it('is written up in the same session, with a short limit, and counts', async () => {
    const { reviews, stored, state } = await run(() => review('approved', [1]), 'session-1');
    expect(reviews).toHaveLength(2);
    expect(reviews[1]).toMatchObject({ resumeSessionId: 'session-1', cwd: reviews[0]!.cwd, timeoutMs: 600_000 });
    expect(reviews[1]!.prompt).toContain('YOUR REVIEW TIME RAN OUT');
    expect(reviews[1]!.prompt).not.toContain('CONTINUE AFTER AN INTERRUPTION');
    expect(stored).toEqual(['approved']);
    expect(state).toBe('completed');
  });

  // The round that follows is a new attempt, reviewed as any other.
  it('stands as a timeout when the short turn brings no readable review', async () => {
    const { reviews, stored } = await run(() => ({ answer: 'I looked at some of it.' }), 'session-1');
    expect(reviews.filter(asked)).toHaveLength(1);
    expect(stored).not.toContain('approved');
  });

  it('stays a timeout without a session to go on in', async () => {
    expect((await run(() => review('approved', [1]), undefined)).reviews.filter(asked)).toHaveLength(0);
    expect((await run(() => review('approved', [1]), 'session-1', 'antigravity')).reviews.filter(asked)).toHaveLength(0);
  });
});

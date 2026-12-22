import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { reviewRevisionFingerprint, type StoredReview } from '../src/workflow/reviews.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const finding = (evidence = 'The input is not validated', location = 'design:input') => ({ severity: 'major', location, evidence, fix: 'Validate input' });
const review = (findings = [finding()]) => JSON.stringify({ verdict: 'changes_requested', findings });
const approve = JSON.stringify({ verdict: 'approved', findings: [] });

async function setup(script: ScriptFn, restarts = 0) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  rt.agents.create({ name: 'Lead', role: 'Software architect', provider: 'claude-code' }, 'test');
  rt.agents.create({ name: 'Reviewer', role: 'Code reviewer', provider: 'codex' }, 'test');
  const small = rt.workflows.get('small');
  rt.workflows.save('small', { ...small, steps: [{ type: 'design', reviewerCount: 1, revisionRounds: 5 }] }, small.version, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Validate input', description: 'Design input validation', runPolicy: { restarts } }, 'person');
  return { rt, backend, item };
}

describe('review revision progress', () => {
  it('does not equate an incomplete review set with a complete review', () => {
    const valid: StoredReview = { reviewerAgentId: 'reviewer', provider: 'codex', verdict: 'changes_requested',
      summary: 'Missing validation', findings: [{ ...finding(), severity: 'major' }], artifactHash: 'checkpoint' };
    expect(reviewRevisionFingerprint('Input design', [valid], 1)).toBeTypeOf('string');
    expect(reviewRevisionFingerprint('Input design', [valid], 2)).toBeNull();
    expect(reviewRevisionFingerprint('Input design', [valid, { ...valid, verdict: 'invalid' }], 2)).toBeNull();
  });

  it('blocks repeated unchanged output and findings without spending automatic restarts, then allows a human retry', async () => {
    const { rt, backend, item } = await setup(req => ({ answer: req.role === 'lead' ? 'Input design' : review() }), 2);
    await rt.orchestrator.start(item.id, 'person');
    await rt.orchestrator.waitForIdle();
    await new Promise(resolve => setImmediate(resolve));
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedDetail).toMatchObject({ code: 'review_stagnation', phase: 'design' });
    expect(rt.orchestrator.attempts(run.id)).toHaveLength(2);
    expect(backend.calls).toHaveLength(4);
    expect(run.budget.restartsUsed ?? 0).toBe(0);
    expect(rt.orchestrator.attempts(run.id).at(-1)!.selection.pendingFindings).toEqual([{ ...finding(), kind: 'fix' }]);

    rt.orchestrator.resume(item.id, 'person', 'Inspect the validation requirement');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.attempts(run.id)).toHaveLength(4);
    expect(backend.calls).toHaveLength(8);
    expect(rt.orchestrator.getRun(run.id).blockedDetail?.code).toBe('review_stagnation');
  });

  // An answer that is no review never starts a revision round any more (blockRetry.test.ts): it is asked for
  // once more within the attempt, so it can neither repeat nor prevent a round's equivalence.
  it.each(['artifact', 'blocker', 'empty findings'] as const)('continues when %s prevents equivalence', async change => {
    let leads = 0;
    const { rt, item } = await setup(req => {
      if (req.role === 'lead') return { answer: `Input design${change === 'artifact' ? ` ${++leads}` : (leads++, '')}` };
      if (leads >= 3) return { answer: approve };
      if (change === 'empty findings') return { answer: JSON.stringify({ verdict: 'rejected', findings: [] }) };
      return { answer: review([finding(change === 'blocker' ? `Failure ${leads}` : undefined)]) };
    });
    await rt.orchestrator.start(item.id, 'person');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(leads).toBe(3);
  });

  it('ignores ordering, duplicate findings, whitespace and changed fix wording', async () => {
    let leads = 0;
    const a = finding();
    const b = finding('No timeout is set', 'design:timeout');
    const { rt, item } = await setup(req => {
      if (req.role === 'lead') { leads++; return { answer: 'Input design' }; }
      return { answer: review(leads === 1 ? [a, b] : [b, { ...a, evidence: `  ${a.evidence.replaceAll(' ', '  ')}\n`, fix: 'Try another validation approach' }, b]) };
    });
    await rt.orchestrator.start(item.id, 'person');
    await rt.orchestrator.waitForIdle();
    expect(leads).toBe(2);
    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail?.code).toBe('review_stagnation');
  });

  it('keeps the comparison across a process restart before the revision executes', async () => {
    const script: ScriptFn = req => ({ answer: req.role === 'lead' ? 'Input design' : review() });
    const { rt, item } = await setup(script);
    const unsubscribe = rt.events.subscribe(event => {
      if (event.type === 'phase_attempt.revision_requested') rt.orchestrator.stop();
    });
    const run = await rt.orchestrator.start(item.id, 'person');
    await rt.orchestrator.waitForIdle();
    unsubscribe();
    expect(rt.orchestrator.attempts(run.id)).toHaveLength(2);
    rt.close();
    runtimes.splice(runtimes.indexOf(rt), 1);

    const backend = new ScriptedBackend({ script });
    const recovered = makeRuntime(dir!, {}, { backend });
    runtimes.push(recovered);
    recovered.orchestrator.recover();
    await recovered.orchestrator.waitForIdle();
    expect(recovered.orchestrator.latestRun(item.id)!.blockedDetail?.code).toBe('review_stagnation');
    expect(recovered.orchestrator.attempts(run.id)).toHaveLength(2);
    expect(backend.calls).toHaveLength(2);
  });
});

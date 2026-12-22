/**
 * The weight of a work item in a run: how many reviewer seats it gets, in which modes and on
 * which model level, what the executions record about it, and how it rises on its own
 * (docs/superpowers/specs/2026-10-29-roles-modes-decisions-design.md, A3).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ExecutionRequest, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import type { RunPolicy } from '../src/workItems.ts';
import type { StepSettings } from '../src/workflow/steps.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) { await rt.chat.idle(); rt.close(); }
  if (dir) cleanup(dir);
  dir = undefined;
});

const approved = JSON.stringify({ verdict: 'approved', findings: [] });
/** The lead writes a document; every reviewer approves. */
const approving: ScriptFn = (req) => ({ answer: req.role === 'lead' ? 'Input design' : approved });
/** The lead changes a file; every reviewer approves. */
const coding: ScriptFn = (req) => {
  if (req.role !== 'lead') return { answer: approved };
  writeFileSync(join(req.cwd, 'charge.ts'), 'export const charge = true;\n');
  return { answer: 'LEAD-SELF-SUMMARY: changed files' };
};

/** A team of a lead and three possible reviewers on three CLIs; the small workflow has one design step. */
async function setup(script: ScriptFn, steps: StepSettings[] = [{ type: 'design', reviewerCount: 1 }]) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend });
  runtimes.push(rt);
  const repo = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  // Isolate weight's existing reviewer policy from the separate automatic agent model policy.
  rt.agents.create({ name: 'Lead', role: 'Software architect', provider: 'claude-code', modelSelection: null }, 'test');
  rt.agents.create({ name: 'Reviewer', role: 'Code reviewer', provider: 'codex', modelSelection: null }, 'test');
  rt.agents.create({ name: 'Third', role: 'Security reviewer', provider: 'antigravity', modelSelection: null }, 'test');
  rt.agents.create({ name: 'Fourth', role: 'Code reviewer', provider: 'claude-code', modelSelection: null }, 'test');
  const small = rt.workflows.get('small');
  rt.workflows.save('small', { ...small, steps }, small.version, 'test');
  const item = (runPolicy: RunPolicy) => rt.workItems.create({ projectId: repo.id, type: 'subtask', title: 'Charge the card', description: 'Design the charge', runPolicy }, 'person');
  return { rt, backend, projectId: repo.id, item };
}

async function settle(rt: Runtime) {
  await rt.orchestrator.waitForIdle();
  await new Promise((resolve) => setImmediate(resolve));
  await rt.orchestrator.waitForIdle();
  await new Promise((resolve) => setImmediate(resolve));
}

interface ExecutionRow { role: string; seat_mode: string; weight: string; level: string }
const executions = (rt: Runtime) => rt.db.prepare('SELECT role, seat_mode, weight, level FROM executions ORDER BY started_at').all() as unknown as ExecutionRow[];

describe('the weight in a run', () => {
  it('a heavy item\'s code is reviewed by two seats on the strong level and the executions say so', async () => {
    const { rt, backend, item } = await setup(coding, [{ type: 'implementation', reviewerCount: 1 }]);
    const work = item({ weight: 'heavy', weightReason: 'Payments' });
    await rt.orchestrator.start(work.id, 'person');
    await settle(rt);
    const run = rt.orchestrator.latestRun(work.id)!;
    expect(run.state).toBe('completed');
    const attempt = rt.orchestrator.attempts(run.id)[0]!;
    expect(attempt.reviewerAgentIds).toHaveLength(2);
    expect(attempt.selection).toMatchObject({ weight: 'heavy', requiredReviewers: 2 });
    expect((attempt.selection.reviewers as Array<{ mode?: string }>).map((r) => r.mode)).toEqual(['verify', 'challenge']);
    const rows = executions(rt);
    expect(rows.filter((r) => r.role === 'lead').map((r) => [r.role, r.seat_mode, r.weight, r.level])).toEqual([['lead', 'implement', 'heavy', 'default']]);
    expect(rows.filter((r) => r.role === 'reviewer').map((r) => [r.seat_mode, r.level]).sort()).toEqual([['challenge', 'strong'], ['verify', 'strong']]);
    expect(rows.every((r) => r.weight === 'heavy')).toBe(true);
    expect(backend.calls.filter((c) => c.role === 'reviewer').some((c) => c.prompt.includes('Your mode: challenge.'))).toBe(true);
  });

  it('a heavy item\'s document is proofread by one strong verify seat: the bench is for the code', async () => {
    const { rt, item } = await setup(approving);
    const work = item({ weight: 'heavy', weightReason: 'Payments' });
    await rt.orchestrator.start(work.id, 'person');
    await settle(rt);
    const run = rt.orchestrator.latestRun(work.id)!;
    expect(run.state).toBe('completed');
    const attempt = rt.orchestrator.attempts(run.id)[0]!;
    expect(attempt.reviewerAgentIds).toHaveLength(1);
    expect(attempt.selection).toMatchObject({ weight: 'heavy', requiredReviewers: 1 });
    expect((attempt.selection.reviewers as Array<{ mode?: string }>).map((r) => r.mode)).toEqual(['verify']);
    expect(executions(rt).filter((r) => r.role === 'reviewer').map((r) => [r.seat_mode, r.level])).toEqual([['verify', 'strong']]);
  });

  it('a heavy item\'s document keeps one seat when reviewers are named for the item: the first one named proofreads it', async () => {
    const { rt, item } = await setup(approving);
    const work = item({ weight: 'heavy', weightReason: 'Payments' });
    const named = ['Reviewer', 'Third', 'Fourth'].map((name) => rt.agents.list().find((a) => a.name === name)!.id);
    const lead = rt.agents.list().find((a) => a.name === 'Lead')!.id;
    rt.workItems.update(work.id, { allocation: { mode: 'manual', leadAgentId: lead, reviewerAgentIds: named } }, 'person');
    await rt.orchestrator.start(work.id, 'person');
    await settle(rt);
    const attempt = rt.orchestrator.attempts(rt.orchestrator.latestRun(work.id)!.id)[0]!;
    expect(attempt.reviewerAgentIds).toEqual([named[0]]);
    expect(executions(rt).filter((r) => r.role === 'reviewer')).toHaveLength(1);
  });

  it('a light item without a pinned reviewer is approved without a review', async () => {
    const { rt, backend, projectId, item } = await setup(approving);
    const work = item({ weight: 'light' });
    await rt.orchestrator.start(work.id, 'person');
    await settle(rt);
    expect(rt.orchestrator.latestRun(work.id)!.state).toBe('completed');
    expect(backend.calls.some((c) => c.role === 'reviewer')).toBe(false);
    expect(rt.orchestrator.approvals(projectId, 'pending')).toEqual([]);
    expect(executions(rt).map((r) => [r.role, r.seat_mode, r.weight, r.level])).toEqual([['lead', 'implement', 'light', 'default']]);
  });

  it('a normal item runs as today', async () => {
    const { rt, item } = await setup(approving);
    const work = item({});
    await rt.orchestrator.start(work.id, 'person');
    await settle(rt);
    const run = rt.orchestrator.latestRun(work.id)!;
    expect(run.state).toBe('completed');
    const attempt = rt.orchestrator.attempts(run.id)[0]!;
    expect(attempt.reviewerAgentIds).toHaveLength(1);
    expect(attempt.selection).toMatchObject({ weight: 'normal', requiredReviewers: 1 });
    // The step chose no mode: the seat record names none (the card shows the provider as today) and the seat verifies.
    expect((attempt.selection.reviewers as Array<{ mode?: string }>)[0]).not.toHaveProperty('mode');
    expect(executions(rt).filter((r) => r.role === 'reviewer').map((r) => [r.seat_mode, r.weight, r.level])).toEqual([['verify', 'normal', 'default']]);
  });
});

describe('the challenge seat of a heavy item', () => {
  const implementation: StepSettings[] = [{ type: 'implementation', reviewerCount: 1 }];
  const UNLIKE = 'another model family than the lead for the challenge seat';
  const SAME = 'same provider as the lead (no other available)';
  /** The seats of the first attempt of a heavy run, in seat order. */
  async function seats(rt: Runtime, item: (runPolicy: RunPolicy) => { id: string }) {
    const work = item({ weight: 'heavy', weightReason: 'Payments' });
    await rt.orchestrator.start(work.id, 'person');
    await settle(rt);
    const attempt = rt.orchestrator.attempts(rt.orchestrator.latestRun(work.id)!.id)[0]!;
    return attempt.selection.reviewers as Array<{ agentId: string; provider: string; reason: string; mode?: string }>;
  }
  const byName = (rt: Runtime, name: string) => rt.agents.list().find((a) => a.name === name)!;

  it('is filled by another model family than the lead\'s: a different model grades the diff', async () => {
    const { rt, item } = await setup(coding, implementation);
    const all = await seats(rt, item);
    expect(all.map((s) => s.mode)).toEqual(['verify', 'challenge']);
    expect(all[1]).toMatchObject({ provider: 'codex', reason: UNLIKE });
    expect(new Set(all.map((s) => s.provider)).size).toBe(2);
  });

  it('takes the one agent of another family and leaves the verify seat to the lead\'s', async () => {
    const { rt, item } = await setup(coding, implementation);
    rt.agents.update(byName(rt, 'Third').id, { active: false }, 'test');
    rt.agents.create({ name: 'Fifth', role: 'Code reviewer', provider: 'claude-code' }, 'test');
    const all = await seats(rt, item);
    expect(all.map((s) => [s.mode, s.provider, s.reason])).toEqual([['verify', 'claude-code', SAME], ['challenge', 'codex', UNLIKE]]);
  });

  it('keeps the challenge seat when the team has only two reviewers', async () => {
    const { rt, backend, item } = await setup(coding, implementation);
    rt.agents.update(byName(rt, 'Fourth').id, { active: false }, 'test');
    const all = await seats(rt, item);
    expect(all.map((s) => s.mode).sort()).toEqual(['challenge', 'verify']);
    expect(all.find((s) => s.mode === 'challenge')).toMatchObject({ reason: UNLIKE });
    expect(backend.calls.filter((c) => c.role === 'reviewer').some((c) => c.prompt.includes('Your mode: challenge.'))).toBe(true);
  });

  it('falls back to the lead\'s family when the team has no other', async () => {
    const { rt, item } = await setup(coding, implementation);
    for (const name of ['Reviewer', 'Third']) rt.agents.update(byName(rt, name).id, { active: false }, 'test');
    for (const name of ['Fifth', 'Sixth']) rt.agents.create({ name, role: 'Code reviewer', provider: 'claude-code' }, 'test');
    const all = await seats(rt, item);
    expect(all.map((s) => [s.mode, s.provider, s.reason])).toEqual([['verify', 'claude-code', SAME], ['challenge', 'claude-code', SAME]]);
  });

  it('when a reviewer CLI is held for quota, picks the healthy cross-provider reviewer and falls back across non-lead providers before the lead provider', async () => {
    const { rt, backend, item } = await setup(coding, implementation);
    rt.monitor.recordQuota([{
      provider: 'codex', window: 'five_hour', usedPercent: 100, status: 'rate_limited',
      resetsAt: new Date(Date.now() + 3_600_000).toISOString(), source: 'test', observedAt: new Date().toISOString(),
    }], null);
    const all = await seats(rt, item);
    expect(all.find((s) => s.mode === 'challenge')).toMatchObject({ provider: 'antigravity', reason: UNLIKE });
    const challengeExec = backend.calls.find((c) => c.role === 'reviewer' && c.prompt.includes('Your mode: challenge.'))!;
    expect(challengeExec.agent.provider).toBe('antigravity');
  });

  it('when only a held cross-provider reviewer is on the team, its fallback chain tries the other non-lead family before the lead family', async () => {
    const { rt, backend, item } = await setup(coding, implementation);
    rt.agents.update(byName(rt, 'Third').id, { active: false }, 'test');
    rt.monitor.recordQuota([{
      provider: 'codex', window: 'five_hour', usedPercent: 100, status: 'rate_limited',
      resetsAt: new Date(Date.now() + 3_600_000).toISOString(), source: 'test', observedAt: new Date().toISOString(),
    }], null);
    const all = await seats(rt, item);
    expect(all.find((s) => s.mode === 'challenge')).toMatchObject({ provider: 'antigravity', reason: UNLIKE });
    const challengeExec = backend.calls.find((c) => c.role === 'reviewer' && c.prompt.includes('Your mode: challenge.'))!;
    expect(challengeExec.agent.provider).toBe('antigravity');
  });

  it('when the lead falls back to another provider during execution, re-pairs the challenge seat against the provider that actually wrote the code', async () => {
    let leadTries = 0;
    const { rt, backend, item } = await setup((req) => {
      if (req.role === 'lead' && req.agent.provider === 'claude-code' && ++leadTries === 1) {
        return { ok: false, errorClass: 'rate_limited', answer: '' };
      }
      return coding(req);
    }, implementation);
    const all = await seats(rt, item);
    // Lead fell back from claude-code to codex; challenge seat must not remain on codex while antigravity is available.
    expect(all.find((s) => s.mode === 'challenge')).toMatchObject({ provider: 'antigravity', reason: UNLIKE });
    const challengeExec = backend.calls.find((c) => c.role === 'reviewer' && c.prompt.includes('Your mode: challenge.'))!;
    expect(challengeExec.agent.provider).toBe('antigravity');
  });

  it('seats the higher-precision reviewer in the challenge seat once past SQLite reviews and lead rulings break the tie', async () => {
    const { rt, projectId, item } = await setup(coding, implementation);
    const codexReviewer = byName(rt, 'Reviewer');
    const antigravityReviewer = byName(rt, 'Third');
    const now = new Date().toISOString();
    const pastItem = item({});
    rt.db.prepare("INSERT INTO runs (id, project_id, work_item_id, template, phases, state, created_at, updated_at) VALUES ('past-run', ?, ?, 'small', '[\"implementation\"]', 'completed', ?, ?)").run(projectId, pastItem.id, now, now);
    rt.db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, selection, created_at, updated_at) VALUES ('past-a1', 'past-run', 'implementation', 1, 'revision_requested', '{}', ?, ?)").run(now, now);
    // codexReviewer ('Reviewer') raised a false-alarm finding that the Project Lead rejected;
    // antigravityReviewer ('Third') raised a real bug that was fixed in attempt 2.
    rt.db.prepare("INSERT INTO reviews (id, attempt_id, reviewer_agent_id, provider, verdict, summary, findings, artifact_hash, created_at) VALUES ('past-r1', 'past-a1', ?, 'codex', 'changes_requested', 'Nitpick', ?, 'h1', ?)").run(
      codexReviewer.id,
      JSON.stringify([{ severity: 'major', kind: 'fix', location: 'src/a.ts:1', evidence: 'Nitpick outside scope', fix: 'Change style' }]),
      now,
    );
    rt.db.prepare("INSERT INTO reviews (id, attempt_id, reviewer_agent_id, provider, verdict, summary, findings, artifact_hash, created_at) VALUES ('past-r2', 'past-a1', ?, 'antigravity', 'changes_requested', 'Real bug', ?, 'h1', ?)").run(
      antigravityReviewer.id,
      JSON.stringify([{ severity: 'critical', kind: 'fix', location: 'src/b.ts:5', evidence: 'Broken signature check', fix: 'Verify signature' }]),
      now,
    );
    rt.db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, selection, created_at, updated_at) VALUES ('past-a2', 'past-run', 'implementation', 2, 'complete', ?, ?, ?)").run(
      JSON.stringify({
        rulings: [{ severity: 'major', kind: 'fix', location: 'src/a.ts:1', evidence: 'Nitpick outside scope', fix: 'Change style', ruled: 'reject', reason: 'Outside brief' }],
      }),
      now,
      now,
    );
    rt.db.prepare("INSERT INTO reviews (id, attempt_id, reviewer_agent_id, provider, verdict, summary, findings, artifact_hash, created_at) VALUES ('past-r3', 'past-a2', ?, 'antigravity', 'approved', 'Fixed', '[]', 'h2', ?)").run(
      antigravityReviewer.id,
      now,
    );

    const all = await seats(rt, item);
    expect(all.map((s) => s.mode)).toEqual(['verify', 'challenge']);
    // Third (antigravity, precision 2/3) overtakes Reviewer (codex, precision 1/4) for the challenge seat.
    expect(all[1]).toMatchObject({ agentId: antigravityReviewer.id, provider: 'antigravity', mode: 'challenge', reason: UNLIKE });
    expect(all[0]).toMatchObject({ agentId: codexReviewer.id, provider: 'codex', mode: 'verify' });
  });
});

/** A lead that writes one file into the worktree. */
function writes(path: string, content = 'export const x = 1;\n') {
  return (req: ExecutionRequest) => {
    mkdirSync(dirname(join(req.cwd, path)), { recursive: true });
    writeFileSync(join(req.cwd, path), `${content}// ${Date.now()}\n`);
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  };
}

const raised = (rt: Runtime) => rt.events.readAfter({ limit: 10_000 }).filter((e) => e.type === 'run.weight_raised');

describe('the weight rises on its own', () => {
  const implementation: StepSettings[] = [{ type: 'implementation', reviewerCount: 1, revisionRounds: 1 }];

  it('a change under a sensitive path raises the weight and is reviewed as heavy at once', async () => {
    const lead = writes('auth/login.ts');
    const { rt, backend, item } = await setup((req) => (req.role === 'lead' ? lead(req) : { answer: approved }), implementation);
    const work = item({});
    await rt.orchestrator.start(work.id, 'person');
    await settle(rt);
    const run = rt.orchestrator.latestRun(work.id)!;
    expect(run.state).toBe('completed');
    expect(rt.workItems.get(work.id).runPolicy).toMatchObject({ weight: 'heavy', weightRaise: { by: 'sensitive_path', detail: 'auth/login.ts' } });
    expect(raised(rt).map((e) => e.payload)).toEqual([expect.objectContaining({ from: 'normal', by: 'sensitive_path', detail: 'auth/login.ts' })]);
    expect(rt.orchestrator.attempts(run.id)[0]!.reviewerAgentIds).toHaveLength(2);
    expect(backend.calls.filter((c) => c.role === 'reviewer').some((c) => c.prompt.includes('Your mode: challenge.'))).toBe(true);
  });

  // Part C1: the second source beside the lead's declared weight is what the change does, not only where it lives.
  it('a change that adds an external effect raises the weight and is reviewed as heavy at once', async () => {
    const lead = writes('src/notify.ts', "export const notify = () => fetch('https://hooks.example.com/orders', { method: 'POST' });\n");
    const { rt, item } = await setup((req) => (req.role === 'lead' ? lead(req) : { answer: approved }), implementation);
    const work = item({});
    await rt.orchestrator.start(work.id, 'person');
    await settle(rt);
    const run = rt.orchestrator.latestRun(work.id)!;
    expect(run.state).toBe('completed');
    expect(rt.workItems.get(work.id).runPolicy).toMatchObject({ weight: 'heavy', weightRaise: { by: 'external_effect', detail: 'src/notify.ts: a network call' } });
    expect(rt.orchestrator.attempts(run.id)[0]!.reviewerAgentIds).toHaveLength(2);
  });

  it('the same call in a test file raises nothing', async () => {
    const lead = writes('tests/notify.test.ts', "fetch('https://hooks.example.com/orders', { method: 'POST' });\n");
    const { rt, item } = await setup((req) => (req.role === 'lead' ? lead(req) : { answer: approved }), implementation);
    const work = item({});
    await rt.orchestrator.start(work.id, 'person');
    await settle(rt);
    expect(rt.workItems.get(work.id).runPolicy.weightRaise).toBeUndefined();
  });

  /** A reviewer that reports the same major finding in every round, naming the first round's from the second on. */
  const repeating = (req: ExecutionRequest, round: number) => JSON.stringify({
    verdict: 'changes_requested', summary: 'Still broken',
    findings: [{ severity: 'major', location: 'src/a.ts:1', evidence: 'The export is never used', fix: 'Use it or drop it', ...(round > 1 ? { repeats: 'F1' } : {}) }],
  });

  async function repeated() {
    const lead = writes('src/a.ts');
    const rounds = new Map<string, number>();
    const env = await setup((req) => {
      if (req.role === 'lead') return lead(req);
      const round = (rounds.get(req.agent.id) ?? 0) + 1;
      rounds.set(req.agent.id, round);
      return { answer: repeating(req, round) };
    }, implementation);
    const work = env.item({});
    await env.rt.orchestrator.start(work.id, 'person');
    await settle(env.rt);
    return { ...env, work };
  }

  it('a repeated finding raises the weight once', async () => {
    const { rt, work } = await repeated();
    expect(rt.orchestrator.latestRun(work.id)!.blockedDetail).toMatchObject({ code: 'review_repeated' });
    expect(rt.workItems.get(work.id).runPolicy).toMatchObject({ weight: 'heavy', weightRaise: { by: 'repeated_finding', detail: 'review_repeated' } });
    expect(raised(rt)).toHaveLength(1);
  });

  // 2026-12-18: a reviewer CLI timed out, the final review was missing, and that block put every later review on the strongest model.
  it('a review that never came raises nothing: a reviewer\'s engine failing proves nothing about the work', async () => {
    const { rt, item } = await setup(approving);
    const work = item({});
    await rt.orchestrator.start(work.id, 'person');
    await settle(rt);
    const run = rt.orchestrator.latestRun(work.id)!;
    rt.orchestrator.block(run.id, { code: 'dynamic_reviews_missing', names: ['Reviewer'] });
    rt.orchestrator.block(run.id, { code: 'dynamic_final_reviewer_missing' });
    expect(raised(rt)).toEqual([]);
    rt.orchestrator.block(run.id, { code: 'review_stagnation', phase: 'implementation', findings: ['the total is wrong'] });
    expect(raised(rt)).toHaveLength(1);
  });

  it.each([
    { code: 'review_rounds', phase: 'implementation', rounds: 3, alternative: false, findings: ['f'] },
    { code: 'review_stagnation', phase: 'implementation', findings: ['f'] },
    { code: 'exchange_limit', phase: 'implementation', rounds: 3, findings: ['f'] },
    { code: 'tests_rounds', rounds: 3 },
    { code: 'tryout_rounds', rounds: 3 },
  ] as const)('a block that shows the work struggling raises the weight: $code', async (detail) => {
    const { rt, item } = await setup(approving);
    const work = item({});
    await rt.orchestrator.start(work.id, 'person');
    await settle(rt);
    rt.orchestrator.block(rt.orchestrator.latestRun(work.id)!.id, JSON.parse(JSON.stringify(detail)));
    expect(raised(rt)).toHaveLength(1);
  });

  it('a raise never lowers and happens once', async () => {
    const { rt, work } = await repeated();
    rt.orchestrator.resume(work.id, 'person', 'Fix it anyway');
    await settle(rt);
    expect(rt.orchestrator.latestRun(work.id)!.blockedDetail).toMatchObject({ code: 'review_repeated' });
    expect(rt.workItems.get(work.id).runPolicy).toMatchObject({ weight: 'heavy', weightRaise: { by: 'repeated_finding' } });
    expect(raised(rt)).toHaveLength(1);
    // A person's change is theirs: it ends the raise.
    const lowered = rt.workItems.update(work.id, { weight: { weight: 'normal', reason: '' } }, 'person');
    expect(lowered.runPolicy).toMatchObject({ weight: 'normal' });
    expect(lowered.runPolicy).not.toHaveProperty('weightRaise');
  });
});

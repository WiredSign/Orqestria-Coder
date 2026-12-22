/**
 * The seat planner: how a work item's weight selects the reviewer seats, their modes and the
 * model level (docs/superpowers/specs/2026-10-29-roles-modes-decisions-design.md, A3). Pure.
 */
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db.ts';
import { engineChain, orderReviewerEngines } from '../src/engines.ts';
import type { Weight } from '../src/workItems.ts';
import {
  assignReviewerSeats,
  DEFAULT_REVIEWER_PRECISION,
  planSeats,
  provenSilent,
  reviewerCatchStats,
  reviewerPrecisionByAgent,
  reviewerPrecisionStats,
  type ReviewerCandidate,
} from '../src/workflow/seats.ts';
import { resolveStep } from '../src/workflow/steps.ts';
import { seedReviewRound } from './helpers.ts';

const phase = resolveStep('implementation', { type: 'implementation', reviewerCount: 1, reviewerModes: ['challenge'], level: 'balanced' });
const item = (weight?: Weight, allocationMode: 'auto' | 'manual' = 'auto', manualReviewerIds: string[] = []) => ({
  allocationMode, manualReviewerIds, runPolicy: weight ? { weight } : {},
});

describe('planSeats', () => {
  it('a light item runs no reviewer unless one is pinned, on the light level', () => {
    expect(planSeats(phase, item('light'))).toEqual({ count: 0, modes: [], level: 'light', fill: false });
    expect(planSeats(phase, item('light', 'manual', ['r1']))).toEqual({ count: 1, modes: ['verify'], level: 'light', fill: false });
  });

  it('a normal item keeps the step seats, modes and level', () => {
    expect(planSeats(phase, item())).toEqual({ count: 1, modes: ['challenge'], level: 'balanced', fill: false });
    const plain = resolveStep('implementation', { type: 'implementation', reviewerCount: 1, level: 'balanced' });
    expect(planSeats(plain, item())).toEqual({ count: 1, modes: ['verify'], level: 'balanced', fill: false });
  });

  it('a heavy item gets a verify seat and a challenge seat on the strong level', () => {
    expect(planSeats(phase, item('heavy'))).toEqual({ count: 2, modes: ['verify', 'challenge'], level: 'strong', fill: true });
  });

  it('a heavy item\'s document is proofread by one strong verify seat: the bench is for the code', () => {
    const document = resolveStep('specification', { type: 'specification', reviewerCount: 3 });
    expect(planSeats(document, item('heavy'))).toEqual({ count: 1, modes: ['verify'], level: 'strong', fill: true });
    const none = resolveStep('specification', { type: 'specification', reviewerCount: 0 });
    expect(planSeats(none, item('heavy')).count).toBe(0);
  });

  it('a check step keeps zero seats whatever the weight', () => {
    expect(planSeats(resolveStep('testing'), item('heavy')).count).toBe(0);
  });

  it('only a normal item on the step type\'s own seat count may leave a proven-silent pool seat empty', () => {
    const byDefault = resolveStep('specification');
    expect(planSeats(byDefault, item())).toMatchObject({ count: 2, skipSilent: true });
    // A count somebody set on the step keeps every seat, and so does the full bench of a heavy item.
    expect(planSeats(phase, item()).skipSilent).toBeUndefined();
    expect(planSeats(byDefault, item('heavy')).skipSilent).toBeUndefined();
    expect(planSeats(resolveStep('implementation'), item('heavy')).skipSilent).toBeUndefined();
  });
});

const cand = (
  id: string,
  name: string,
  provider: string,
  opts: Partial<Pick<ReviewerCandidate<{ id: string; name: string; provider: string }>, 'primaryUsable' | 'roleScore' | 'softLimited' | 'precision' | 'catch'>> = {},
): ReviewerCandidate<{ id: string; name: string; provider: string }> => ({
  agent: { id, name, provider },
  provider,
  primaryUsable: opts.primaryUsable ?? true,
  roleScore: opts.roleScore ?? 2,
  softLimited: opts.softLimited ?? false,
  ...(opts.precision !== undefined ? { precision: opts.precision } : {}),
  ...(opts.catch ? { catch: opts.catch } : {}),
});

/** The catch record of a reviewer that saw `seen` flawed rounds on its provider and raised a finding in `caught` of them. */
const caught = (n: number, seen: number) => ({ seen, caught: n, catchRate: (n + 1) / (seen + 2) });

describe('assignReviewerSeats and orderReviewerEngines', () => {
  it('orders a reviewer fallback chain so non-lead providers come before the lead provider', () => {
    const chain = engineChain({ provider: 'codex', preferredModel: 'astra', preferredEffort: 'high', fallbackEngines: [] });
    // Default fallback order has claude-code first; when lead is claude-code, antigravity must come before claude-code.
    expect(orderReviewerEngines(chain, 'claude-code', false).map((e) => e.provider)).toEqual(['codex', 'antigravity', 'claude-code']);
    expect(orderReviewerEngines(chain, 'antigravity', false).map((e) => e.provider)).toEqual(['codex', 'claude-code', 'antigravity']);
    // Pinned chains are untouched.
    expect(orderReviewerEngines(chain.slice(0, 1), 'claude-code', true).map((e) => e.provider)).toEqual(['codex']);
  });

  it('prefers a candidate whose own primary CLI is usable over one falling back to the same provider', () => {
    const seats = { count: 2, modes: ['verify', 'challenge'] as const, fill: true };
    const codexFallingBack = { ...cand('r1', 'Alpha', 'antigravity', { primaryUsable: false }), agent: { id: 'r1', name: 'Alpha', provider: 'codex' } };
    const nativeAntigravity = cand('r2', 'Beta', 'antigravity', { primaryUsable: true });
    const nativeClaude = cand('r3', 'Gamma', 'claude-code', { primaryUsable: true });
    const assigned = assignReviewerSeats(seats, 'claude-code', [], [], [codexFallingBack, nativeAntigravity, nativeClaude]);
    expect(assigned.modes).toEqual(['verify', 'challenge']);
    // Beta (native antigravity) wins the challenge seat ahead of Alpha (whose primary codex CLI is blocked).
    expect(assigned.agents.map((a) => a.name)).toEqual(['Gamma', 'Beta']);
    expect(assigned.providers).toEqual(['claude-code', 'antigravity']);
  });

  it('moves a step-configured cross-provider reviewer to the challenge seat when the pool only has the lead provider', () => {
    const seats = { count: 2, modes: ['verify', 'challenge'] as const, fill: true };
    const maya = cand('r-maya', 'Maya', 'codex');
    const fourth = cand('r-fourth', 'Fourth', 'claude-code');
    const assigned = assignReviewerSeats(seats, 'claude-code', [], [maya], [maya, fourth]);
    expect(assigned.modes).toEqual(['verify', 'challenge']);
    expect(assigned.agents.map((a) => a.name)).toEqual(['Fourth', 'Maya']);
    expect(assigned.providers).toEqual(['claude-code', 'codex']);
  });

  it('gracefully falls back to the lead provider when all other model families are exhausted', () => {
    const seats = { count: 2, modes: ['verify', 'challenge'] as const, fill: true };
    const onlyClaude1 = cand('r1', 'Fourth', 'claude-code');
    const onlyClaude2 = { ...cand('r2', 'Maya', 'claude-code', { primaryUsable: false }), agent: { id: 'r2', name: 'Maya', provider: 'codex' } };
    const assigned = assignReviewerSeats(seats, 'claude-code', [], [], [onlyClaude1, onlyClaude2]);
    expect(assigned.modes).toEqual(['verify', 'challenge']);
    expect(assigned.providers).toEqual(['claude-code', 'claude-code']);
    expect(assigned.agents).toHaveLength(2);
  });

  it('uses Bayesian precision as tie-breaker to seat the sharpest reviewer in the challenge seat ahead of alphabetical order', () => {
    const seats = { count: 2, modes: ['verify', 'challenge'] as const, fill: true };
    // Alpha is alphabetically first on codex but has low precision (0.25 from rejected findings);
    // Zeno on antigravity has high precision (0.75 from verified fixes).
    const noisyAlpha = cand('r-alpha', 'Alpha', 'codex', { roleScore: 2, precision: 0.25 });
    const sharpZeno = cand('r-zeno', 'Zeno', 'antigravity', { roleScore: 2, precision: 0.75 });
    const assigned = assignReviewerSeats(seats, 'claude-code', [], [], [noisyAlpha, sharpZeno]);
    expect(assigned.modes).toEqual(['verify', 'challenge']);
    expect(assigned.agents.map((a) => a.name)).toEqual(['Alpha', 'Zeno']);
    expect(assigned.providers).toEqual(['codex', 'antigravity']);

    // Within the same provider and roleScore, higher precision wins the single challenge seat.
    const singleChallenge = { count: 1, modes: ['challenge'] as const, fill: false };
    const codexNoisy = cand('r-a', 'Ada', 'codex', { roleScore: 2, precision: 0.33 });
    const codexSharp = cand('r-b', 'Bela', 'codex', { roleScore: 2, precision: 0.8 });
    const picked = assignReviewerSeats(singleChallenge, 'claude-code', [], [], [codexNoisy, codexSharp]);
    expect(picked.agents.map((a) => a.name)).toEqual(['Bela']);
  });
});

describe('reviewerPrecisionStats and reviewerPrecisionByAgent (SQLite Bayesian feedback)', () => {
  it('computes Laplace-smoothed precision from verified fixes, lead reject rulings, and invalid JSON in a single SQLite query', () => {
    const db = openDatabase(':memory:');
    try {
      const now = '2026-11-10T03:00:00.000Z';
      db.prepare("INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES ('p1', 'Proj', '/tmp/p1', 'main', ?, ?)").run(now, now);
      db.prepare("INSERT INTO agents (id, name, role, provider, created_at, updated_at) VALUES ('lead', 'Lead', 'Developer', 'claude-code', ?, ?)").run(now, now);
      db.prepare("INSERT INTO agents (id, name, role, provider, created_at, updated_at) VALUES ('r-sharp', 'Zeno', 'Code reviewer', 'antigravity', ?, ?)").run(now, now);
      db.prepare("INSERT INTO agents (id, name, role, provider, created_at, updated_at) VALUES ('r-noisy', 'Ada', 'Code reviewer', 'codex', ?, ?)").run(now, now);
      db.prepare("INSERT INTO agents (id, name, role, provider, created_at, updated_at) VALUES ('r-fresh', 'Mila', 'Code reviewer', 'codex', ?, ?)").run(now, now);

      db.prepare("INSERT INTO work_items (id, project_id, type, title, priority, state, created_at, updated_at) VALUES ('w1', 'p1', 'task', 'Task 1', 'medium', 'done', ?, ?)").run(now, now);
      db.prepare("INSERT INTO runs (id, project_id, work_item_id, template, phases, state, created_at, updated_at) VALUES ('run1', 'p1', 'w1', 'task', '[\"implementation\",\"specification\"]', 'completed', ?, ?)").run(now, now);

      // Phase 'implementation' (kind: 'change'):
      // Attempt 1:
      // - r-sharp raises 1 real major bug ("src/db.ts:10", "Missing transaction")
      // - r-noisy raises 1 nitpick ("src/style.ts:2", "Rename helper") that the Project Lead rules 'reject' in Attempt 2
      db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, selection, created_at, updated_at) VALUES ('a1', 'run1', 'implementation', 1, 'revision_requested', '{}', ?, ?)").run(now, now);
      db.prepare(`
        INSERT INTO reviews (id, attempt_id, reviewer_agent_id, provider, verdict, summary, findings, artifact_hash, created_at)
        VALUES ('rev-sharp-1', 'a1', 'r-sharp', 'antigravity', 'changes_requested', 'Bug', ?, 'h1', ?)
      `).run(JSON.stringify([
        { severity: 'major', kind: 'fix', location: 'src/db.ts:10', evidence: 'Missing transaction around multi-row write', fix: 'Wrap in transaction' },
      ]), now);
      db.prepare(`
        INSERT INTO reviews (id, attempt_id, reviewer_agent_id, provider, verdict, summary, findings, artifact_hash, created_at)
        VALUES ('rev-noisy-1', 'a1', 'r-noisy', 'codex', 'changes_requested', 'Nitpick', ?, 'h1', ?)
      `).run(JSON.stringify([
        { severity: 'major', kind: 'fix', location: 'src/style.ts:2', evidence: 'Rename internal variable to camelCase', fix: 'Rename it' },
      ]), now);

      // Attempt 2 (final approved round):
      // - Project Lead ruled 'reject' on r-noisy's finding in selection.rulings
      // - r-sharp's bug was fixed and r-sharp approves with 0 findings
      // - r-noisy returns invalid JSON (not budget skipped)
      const a2Selection = JSON.stringify({
        rulings: [
          { severity: 'major', kind: 'fix', location: 'src/style.ts:2', evidence: 'Rename internal variable to camelCase', fix: 'Rename it', ruled: 'reject', reason: 'Outside brief' },
        ],
      });
      db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, selection, created_at, updated_at) VALUES ('a2', 'run1', 'implementation', 2, 'complete', ?, ?, ?)").run(a2Selection, now, now);
      db.prepare(`
        INSERT INTO reviews (id, attempt_id, reviewer_agent_id, provider, verdict, summary, findings, artifact_hash, created_at)
        VALUES ('rev-sharp-2', 'a2', 'r-sharp', 'antigravity', 'approved', 'Fixed', '[]', 'h2', ?)
      `).run(now);
      db.prepare(`
        INSERT INTO reviews (id, attempt_id, reviewer_agent_id, provider, verdict, summary, findings, artifact_hash, created_at)
        VALUES ('rev-noisy-2', 'a2', 'r-noisy', 'codex', 'invalid', 'Not JSON', '[]', 'h2', ?)
      `).run(now);

      // Also verify that a budget-skipped invalid review and an in-flight round 1 finding do NOT penalize r-sharp:
      db.prepare("INSERT INTO runs (id, project_id, work_item_id, template, phases, state, created_at, updated_at) VALUES ('run2', 'p1', 'w1', 'task', '[\"implementation\"]', 'active', ?, ?)").run(now, now);
      db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, selection, created_at, updated_at) VALUES ('a3', 'run2', 'implementation', 1, 'revision_requested', ?, ?, ?)").run(
        JSON.stringify({ budgetSkippedSeats: ['r-sharp'] }),
        now,
        now,
      );
      db.prepare(`
        INSERT INTO reviews (id, attempt_id, reviewer_agent_id, provider, verdict, summary, findings, artifact_hash, created_at)
        VALUES ('rev-sharp-budget', 'a3', 'r-sharp', 'antigravity', 'invalid', 'Budget used', '[]', 'h3', ?)
      `).run(now);
      db.prepare(`
        INSERT INTO reviews (id, attempt_id, reviewer_agent_id, provider, verdict, summary, findings, artifact_hash, created_at)
        VALUES ('rev-fresh-inflight', 'a3', 'r-fresh', 'codex', 'changes_requested', 'In-flight bug', ?, 'h3', ?)
      `).run(JSON.stringify([
        { severity: 'critical', kind: 'fix', location: 'src/api.ts:5', evidence: 'Null deref on empty payload', fix: 'Guard null' },
      ]), now);

      const stats = reviewerPrecisionStats(db, 'p1', 'change');
      // r-sharp: verifiedFixed = 1, totalBlocking = 1, rejectedByLead = 0, invalidJson = 0 (budget skip ignored) -> (1 + 1) / (1 + 0 + 0 + 2) = 2/3
      expect(stats.get('r-sharp')).toEqual({
        verifiedFixed: 1,
        totalBlocking: 1,
        rejectedByLead: 0,
        invalidJson: 0,
        precision: 2 / 3,
      });
      // r-noisy: verifiedFixed = 0, totalBlocking = 1, rejectedByLead = 1, invalidJson = 1 -> (0 + 1) / (1 + 1 + 1 + 2) = 1/5 = 0.2
      expect(stats.get('r-noisy')).toEqual({
        verifiedFixed: 0,
        totalBlocking: 1,
        rejectedByLead: 1,
        invalidJson: 1,
        precision: 0.2,
      });

      const byAgent = reviewerPrecisionByAgent(db, 'p1', resolveStep('fix'));
      expect(byAgent.get('r-sharp')).toBeCloseTo(2 / 3, 5);
      expect(byAgent.get('r-noisy')).toBeCloseTo(0.2, 5);
      // In-flight finding in a3 has no approved horizon and no lead ruling yet, so r-fresh stays at neutral 0.5 prior
      expect(byAgent.get('r-fresh') ?? DEFAULT_REVIEWER_PRECISION).toBe(0.5);

      // Phase kind isolation: 'document' phase ('specification') has no change history
      const docStats = reviewerPrecisionStats(db, 'p1', resolveStep('specification'));
      expect(docStats.size).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe('provenSilent', () => {
  it('needs eight flawed rounds seen and a catch rate under 0.15; an unknown reviewer is never silent', () => {
    expect(provenSilent(caught(0, 8))).toBe(true);
    expect(provenSilent(caught(0, 7))).toBe(false);
    expect(provenSilent(caught(1, 12))).toBe(true);
    expect(provenSilent(caught(1, 11))).toBe(false);
    expect(provenSilent(caught(6, 8))).toBe(false);
    expect(provenSilent(undefined)).toBe(false);
  });
});

describe('assignReviewerSeats with catch records', () => {
  const normal = { count: 2, modes: ['verify', 'verify'] as const, fill: false, skipSilent: true };

  it('leaves the seat of a proven-silent pool reviewer empty and says why', () => {
    const sharp = cand('r-sharp', 'Sharp', 'claude-code');
    const quiet = cand('r-quiet', 'Quiet', 'codex', { catch: caught(0, 9) });
    const assigned = assignReviewerSeats(normal, 'antigravity', [], [], [quiet, sharp]);
    expect(assigned.agents.map((a) => a.name)).toEqual(['Sharp']);
    expect(assigned.dropped).toEqual([{ agentId: 'r-quiet', reason: 'caught 0 of 9 flawed rounds on codex' }]);
    expect(assigned.silentSkipped).toBe(1);
  });

  it('seats everyone when the plan keeps every seat, and a reviewer with too little history always', () => {
    const sharp = cand('r-sharp', 'Sharp', 'claude-code');
    const quiet = cand('r-quiet', 'Quiet', 'codex', { catch: caught(0, 9) });
    const bench = assignReviewerSeats({ ...normal, skipSilent: false }, 'antigravity', [], [], [quiet, sharp]);
    expect(bench.agents.map((a) => a.name).sort()).toEqual(['Quiet', 'Sharp']);
    expect(bench.dropped).toEqual([]);
    const young = cand('r-young', 'Young', 'codex', { catch: caught(0, 7) });
    const assigned = assignReviewerSeats(normal, 'antigravity', [], [], [young, sharp]);
    expect(assigned.agents.map((a) => a.name).sort()).toEqual(['Sharp', 'Young']);
    expect(assigned.silentSkipped ?? 0).toBe(0);
  });

  it('never leaves out a reviewer the step names', () => {
    const sharp = cand('r-sharp', 'Sharp', 'claude-code');
    const quiet = cand('r-quiet', 'Quiet', 'codex', { catch: caught(0, 9) });
    const assigned = assignReviewerSeats(normal, 'antigravity', [], [quiet], [quiet, sharp]);
    expect(assigned.agents.map((a) => a.name)).toEqual(['Quiet', 'Sharp']);
    expect(assigned.dropped).toEqual([]);
  });

  it('keeps one reviewer when every candidate is silent: the one that caught the most', () => {
    const quiet = cand('r-quiet', 'Quiet', 'codex', { catch: caught(0, 20) });
    const quieter = cand('r-rarely', 'Rarely', 'claude-code', { catch: caught(1, 14) });
    const assigned = assignReviewerSeats(normal, 'antigravity', [], [], [quiet, quieter]);
    expect(assigned.agents.map((a) => a.name)).toEqual(['Rarely']);
    expect(assigned.dropped).toEqual([{ agentId: 'r-quiet', reason: 'caught 0 of 20 flawed rounds on codex' }]);
    expect(assigned.silentSkipped).toBe(1);
  });

  it('gives a silent reviewer\'s seat to another agent that brings the same new provider', () => {
    const one = { count: 1, modes: ['verify'] as const, fill: false, skipSilent: true };
    const quiet = cand('r-quiet', 'Quiet', 'codex', { roleScore: 3, catch: caught(0, 9) });
    const fresh = cand('r-fresh', 'Fresh', 'codex', { roleScore: 2 });
    const assigned = assignReviewerSeats(one, 'claude-code', [], [], [quiet, fresh]);
    expect(assigned.agents.map((a) => a.name)).toEqual(['Fresh']);
    expect(assigned.silentSkipped ?? 0).toBe(0);
  });

  it('ranks by precision times catch rate, so a reviewer that catches more sits first', () => {
    const one = { count: 1, modes: ['verify'] as const, fill: true };
    const ada = cand('r-a', 'Ada', 'codex', { precision: 0.6, catch: caught(1, 4) });
    const bela = cand('r-b', 'Bela', 'codex', { precision: 0.6, catch: caught(4, 4) });
    expect(assignReviewerSeats(one, 'claude-code', [], [], [ada, bela]).agents.map((a) => a.name)).toEqual(['Bela']);
  });
});

describe('reviewerCatchStats', () => {
  const seed = () => {
    const db = openDatabase(':memory:');
    const now = '2026-11-10T03:00:00.000Z';
    for (const project of ['p1', 'p2']) db.prepare("INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES (?, ?, ?, 'main', ?, ?)").run(project, project, `/tmp/${project}`, now, now);
    for (const [id, name] of [['r-keen', 'Keen'], ['r-quiet', 'Quiet'], ['r-noisy', 'Noisy']] as const) db.prepare("INSERT INTO agents (id, name, role, provider, created_at, updated_at) VALUES (?, ?, 'Editor', 'codex', ?, ?)").run(id, name, now, now);
    for (const project of ['p1', 'p2']) db.prepare("INSERT INTO work_items (id, project_id, type, title, priority, state, created_at, updated_at) VALUES (?, ?, 'task', 'Write the handbook', 'medium', 'done', ?, ?)").run(`w-${project}`, project, now, now);
    return db;
  };
  const keen = { agentId: 'r-keen', provider: 'antigravity' };
  const quiet = { agentId: 'r-quiet', provider: 'codex' };
  const at = (n: number) => `2026-11-10T03:${String(n).padStart(2, '0')}:00.000Z`;

  it('counts, per agent and provider, the flawed rounds a reviewer saw and the ones it raised a finding in', () => {
    const db = seed();
    try {
      const base = { projectId: 'p1', workItemId: 'w-p1', phase: 'specification' };
      seedReviewRound(db, { ...base, key: 'one', at: at(1), caught: [keen], missed: [quiet] });
      seedReviewRound(db, { ...base, key: 'two', at: at(2), caught: [keen], missed: [quiet], invalid: [{ agentId: 'r-noisy', provider: 'codex' }] });
      // The same agent on another provider is another record.
      seedReviewRound(db, { ...base, key: 'three', at: at(3), caught: [{ agentId: 'r-quiet', provider: 'claude-code' }], missed: [keen] });
      // A finding the lead ruled out makes no flawed round, and another project's or step kind's rounds are not this one's.
      seedReviewRound(db, { ...base, key: 'ruled-out', at: at(4), caught: [{ agentId: 'r-noisy', provider: 'codex' }], missed: [keen, quiet], rejected: true });
      seedReviewRound(db, { ...base, projectId: 'p2', workItemId: 'w-p2', key: 'elsewhere', at: at(5), caught: [keen], missed: [quiet] });
      seedReviewRound(db, { ...base, phase: 'implementation', key: 'code', at: at(6), caught: [keen], missed: [quiet] });

      const stats = reviewerCatchStats(db, 'p1', resolveStep('specification'));
      expect(stats.get('r-keen')?.get('antigravity')).toEqual({ seen: 3, caught: 2, catchRate: 3 / 5 });
      expect(stats.get('r-quiet')?.get('codex')).toEqual({ seen: 2, caught: 0, catchRate: 1 / 4 });
      expect(stats.get('r-quiet')?.get('claude-code')).toEqual({ seen: 1, caught: 1, catchRate: 2 / 3 });
      expect(stats.has('r-noisy')).toBe(false);
      expect(reviewerCatchStats(db, 'p1', 'change').get('r-quiet')?.get('codex')).toEqual({ seen: 1, caught: 0, catchRate: 1 / 3 });
    } finally {
      db.close();
    }
  });

  it('reads only the last 20 flawed rounds of a pair, so an old record does not outlive a changed model', () => {
    const db = seed();
    try {
      const base = { projectId: 'p1', workItemId: 'w-p1', phase: 'specification' };
      // The two oldest rounds were caught, the twenty after them were not.
      for (let n = 1; n <= 22; n++) seedReviewRound(db, { ...base, key: `r${n}`, at: at(n), caught: n <= 2 ? [keen, quiet] : [keen], missed: n <= 2 ? [] : [quiet] });
      const stats = reviewerCatchStats(db, 'p1', 'document');
      expect(stats.get('r-quiet')?.get('codex')).toEqual({ seen: 20, caught: 0, catchRate: 1 / 22 });
      expect(provenSilent(stats.get('r-quiet')?.get('codex'))).toBe(true);
      expect(stats.get('r-keen')?.get('antigravity')).toEqual({ seen: 20, caught: 20, catchRate: 21 / 22 });
    } finally {
      db.close();
    }
  });
});

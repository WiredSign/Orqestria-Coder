import { describe, expect, it } from 'vitest';
import { blockOutcome, causeKey, classOf, clockStart, LADDER_NO_PROGRESS_MS, ladderHint, ladderVerdict, reportedFindings, stalledRecovery, unchangedSteps, type LadderState } from '../src/workflow/recoveryLadder.ts';
import type { BlockDetail } from '../src/blockReasons.ts';

const finding = (evidence: string, extra: Record<string, unknown> = {}) => ({ severity: 'major' as const, kind: 'fix' as const, location: 'docs/x.md §13', evidence, fix: 'Attach it', ...extra });
const attempt = (id: string, attempt: number, reported: ReturnType<typeof finding>[]) => ({ id, phase: 'dynamic' as const, attempt, reported });

describe('causeKey', () => {
  it('names the same cause for a finding reported again in other words, through its lineage', () => {
    const run = { blockedDetail: { code: 'review_repeated' as const, phase: 'dynamic', findings: ['x'] }, blockedReason: 'Dynamic still has the same blocking review findings' };
    const first = [attempt('a1', 1, []), attempt('a2', 2, [finding('Cleo did not contribute to the closing')])];
    const again = [...first, attempt('a3', 3, [finding('The closing note quotes advice, not Cleo', { repeats: 'F1' })])];
    const reworded = [...again, attempt('a4', 4, [finding('Attempt 9 still lacks Cleo\'s own closing message', { repeats: 'F1' })])];
    expect(causeKey(run, again)).toBe(causeKey(run, first));
    expect(causeKey(run, reworded)).toBe(causeKey(run, first));
    expect(causeKey(run, first)).toMatch(/^review:dynamic:a2#0$/);
    expect(causeKey({ blockedDetail: { code: 'exchange_limit', phase: 'dynamic', rounds: 4, findings: ['x'] }, blockedReason: 'The agents went back and forth 4 rounds' }, again)).toBe(causeKey(run, first));
  });

  it('separates a different finding, a lead question by its id and an interruption by its attempt', () => {
    const run = { blockedDetail: { code: 'review_repeated' as const, phase: 'dynamic', findings: ['x'] }, blockedReason: '' };
    const base = [attempt('a1', 1, []), attempt('a2', 2, [finding('Cleo did not contribute')])];
    const other = [...base, attempt('a3', 3, [{ ...finding('The IPC table lacks a timeout column'), location: 'docs/x.md §6' }])];
    expect(causeKey(run, other)).not.toBe(causeKey(run, base));
    expect(causeKey({ blockedDetail: { code: 'lead_question', agent: 'Cleo', question: 'Do you close it?', questionId: 'closing' }, blockedReason: '' }, base)).toBe('question:closing');
    expect(causeKey({ blockedDetail: { code: 'recovery_required', phase: 'dynamic', executions: [] }, blockedReason: '' }, base)).toBe('interrupted:a2');
    expect(causeKey({ blockedDetail: { code: 'no_engine', agent: 'Cleo', engines: [] }, blockedReason: '' }, base)).toBe('provider:Cleo');
  });
});

describe('reportedFindings', () => {
  it('keeps the findings the revision prompt numbers: the substantiated ones, in review order', () => {
    const reviews = [
      { reviewerAgentId: 'maya', findings: [{ ...finding('A nit'), severity: 'minor' as const }, finding('Cleo did not contribute')] },
      { reviewerAgentId: 'dex', findings: [finding('The IPC table lacks a timeout', { location: 'docs/x.md §6' })] },
    ];
    expect(reportedFindings(reviews, 'balanced').map((f) => f.evidence)).toEqual(['Cleo did not contribute', 'The IPC table lacks a timeout']);
  });
});

describe('classOf', () => {
  it('sorts a strategy by what it changes', () => {
    expect(classOf(undefined)).toBe('repair');
    expect(classOf('repair_current')).toBe('repair');
    expect(classOf('consult_existing')).toBe('teammate');
    expect(classOf('reassign_allowed')).toBe('reassign');
    expect(classOf('repair_current', 'Bram')).toBe('reassign');
    expect(classOf('change_method')).toBe('method');
    expect(classOf('decompose_within_scope')).toBe('method');
    expect(classOf('drop_obligation')).toBe('method');
  });
});

describe('ladderVerdict', () => {
  const at = '2026-11-03T20:00:00.000Z';
  const state = (steps: Array<'repair' | 'teammate' | 'reassign' | 'method'>, extra: Partial<LadderState> = {}): LadderState =>
    ({ causes: { k: steps.map((cls) => ({ class: cls, at, decisionEventId: null })) }, ...extra });

  it('allows distinct repairs within one goal without forcing categories or a cause-step count', () => {
    expect(ladderVerdict(state([]), 'k', 'repair', 0, 0)).toBe('go');
    expect(ladderVerdict(state(['repair']), 'k', 'repair', 0, 0)).toBe('go');
    expect(ladderVerdict(state(['repair']), 'k', 'teammate', 0, 0)).toBe('go');
    expect(ladderVerdict(state(['repair', 'teammate']), 'k', 'method', 0, 0)).toBe('go');
    expect(ladderVerdict(state(Array(8).fill('repair')), 'k', 'repair', 0, 0)).toBe('go');
    expect(ladderHint(state(['repair']), 'k')).toEqual({ tried: ['repair'] });
  });

  it('leaves actual execution accounting to the run and stops only at active recovery time without progress', () => {
    expect(ladderVerdict(state([]), 'k', 'repair', 0, 20)).toBe('go');
    const progressing = state(Array(8).fill('repair'), { startedAt: at, progressAt: '2026-11-03T21:30:00.000Z' });
    expect(ladderVerdict(progressing, 'k', 'repair', 60_000, 20)).toBe('go');
    // The clock is recovery and repair execution time since the last progress: a wait for a provider or the person adds nothing.
    expect(ladderVerdict(state([], { startedAt: at }), 'k', 'repair', LADDER_NO_PROGRESS_MS, 0)).toBe('person');
    expect(ladderVerdict(state([], { startedAt: at }), 'k', 'repair', LADDER_NO_PROGRESS_MS - 60_000, 0)).toBe('go');
  });

  it('runs the no-progress clock for each cause, from its first step or the last progress', () => {
    // Orqestria Finance (2026-12-13): a stop was repaired at 07:27, the work went on for two hours, and the review stop
    // after it went to the person as "recovery exhausted": the clock had run from the first, solved cause.
    const first = { class: 'repair' as const, at: '2026-12-13T07:27:48.000Z', decisionEventId: 1 };
    const ladder: LadderState = { causes: { 'goal_blocked:a': [first] }, startedAt: first.at };
    expect(clockStart(ladder, 'review:dynamic:x#0')).toBeUndefined();
    expect(clockStart(ladder, 'goal_blocked:a')).toBe(first.at);
    expect(clockStart({ ...ladder, progressAt: '2026-12-13T08:00:00.000Z' }, 'goal_blocked:a')).toBe('2026-12-13T08:00:00.000Z');
  });
});

describe('unchangedSteps', () => {
  // Orqestria Finance (2026-12-13): seven steps on one cause, each followed by the same typecheck failure from the
  // default branch; only the timings differed. None of them could change it, and the run spent its 40 executions.
  const report = (ms: number) => `$ npm run typecheck\nexit 1 in ${ms} ms\nsrc/chat/rounds.ts(7,10): error TS2305: no exported member 'recordFinanceRoundSources'.`;
  const blocked = (ms: number) => blockOutcome({ blockedReason: 'Tests still fail after 1 fix rounds', blockedDetail: { code: 'tests_rounds', rounds: 1 } }, { output: report(ms) });
  const step = (outcome?: string) => ({ class: 'repair' as const, at: '2026-12-13T17:00:00.000Z', decisionEventId: null, ...(outcome ? { outcome } : {}) });

  it('sets numbers aside, so the same failure at another speed is the same outcome', () => {
    expect(blocked(12109)).toBe(blocked(7512));
    expect(blocked(12109)).not.toBe(blockOutcome({ blockedReason: 'Tests still fail after 1 fix rounds', blockedDetail: { code: 'tests_rounds', rounds: 1 } }, { output: 'Secure agent isolation is unavailable on this computer.' }));
  });

  it('reads the same findings stopped by another limit as the same outcome, and a bare block by its record', () => {
    const found = [finding('Old rows have no checksum')];
    const rounds = { blockedReason: 'Implementation still has blocking review findings after 1 revision rounds', blockedDetail: { code: 'review_rounds' as const, phase: 'implementation', rounds: 1, alternative: false, findings: ['1 finding from Maya'] } };
    const exchange = { blockedReason: 'The agents went back and forth 4 rounds', blockedDetail: { code: 'exchange_limit' as const, phase: 'implementation', rounds: 4, findings: ['1 finding from Maya'] } };
    expect(blockOutcome(rounds, { findings: found })).toBe(blockOutcome(exchange, { findings: found }));
    expect(blockOutcome(rounds, { findings: found })).not.toBe(blockOutcome(rounds, { findings: [finding('The IPC table lacks a timeout')] }));
    expect(blockOutcome(rounds)).not.toBe(blockOutcome(exchange));
  });

  it('counts the latest steps on the cause after which the outcome stayed exactly as it was', () => {
    const same = blocked(1);
    const ladder: LadderState = { causes: { k: [step('other'), step(same), step(same)] } };
    expect(unchangedSteps(ladder, 'k', same)).toBe(2);
    expect(unchangedSteps(ladder, 'k', 'changed')).toBe(0);
    // A step recorded before outcomes were kept proves nothing either way.
    expect(unchangedSteps({ causes: { k: [step(same), step(), step(same)] } }, 'k', same)).toBe(1);
    expect(unchangedSteps(ladder, 'missing', same)).toBe(0);
    expect(ladderHint(ladder, 'k', same)).toEqual({ tried: ['repair', 'repair', 'repair'], unchanged: 2 });
  });

  it('keeps one cause for the same failure whatever count its words carry', () => {
    // 2026-12-14: "Tests still fail after 17/18/19 attempts" read as three causes, so no cause ever reached its limit.
    const block = (tries: number) => ({ blockedDetail: { code: 'tests_rounds', rounds: 1, tries } as BlockDetail, blockedReason: `Tests still fail after ${tries} attempts. Failing: sandbox.test.ts` });
    expect(causeKey(block(17), [])).toBe(causeKey(block(19), []));
    expect(causeKey(block(17), [])).not.toBe(causeKey({ ...block(17), blockedReason: 'Tests still fail after 17 attempts. Failing: import.test.ts' }, []));
  });

  it('refuses a plain retry once a run stalled, gives a stalled Dynamic run one change of approach, then stops', () => {
    expect(stalledRecovery({ stall: 1, cls: 'repair', dynamic: true })).toBe(false);
    expect(stalledRecovery({ stall: 2, cls: 'repair', dynamic: true })).toBe(true);
    expect(stalledRecovery({ stall: 2, cls: 'method', dynamic: true })).toBe(false);
    expect(stalledRecovery({ stall: 4, cls: 'method', dynamic: true })).toBe(true);
    expect(stalledRecovery({ stall: 2, cls: 'method', dynamic: false })).toBe(true);
  });
});

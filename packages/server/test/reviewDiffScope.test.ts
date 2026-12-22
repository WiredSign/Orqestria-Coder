import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { evidenceGaps } from '../src/workflow/evidence.ts';
import { aggregate, diffFiles, eligibleCarryForwardReviews, findingNamesChangedFile, type Finding, type StoredReview } from '../src/workflow/reviews.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

// Git's default C-quoted UTF-8 path spelling, including paths that need quotes with core.quotePath=false.
const cases = [
  ['src/auth.ts', 'a/src/auth.ts', 'b/src/auth.ts'],
  ['src/login form.ts', 'a/src/login form.ts', 'b/src/login form.ts'],
  ['src/árvíz.ts', String.raw`"a/src/\303\241rv\303\255z.ts"`, String.raw`"b/src/\303\241rv\303\255z.ts"`],
  ['src/über.ts', '"a/src/über.ts"', '"b/src/über.ts"'],
  ['src/tab\tname.ts', String.raw`"a/src/tab\tname.ts"`, String.raw`"b/src/tab\tname.ts"`],
  ['src/line\nname.ts', String.raw`"a/src/line\nname.ts"`, String.raw`"b/src/line\nname.ts"`],
  ['src/quote"name.ts', String.raw`"a/src/quote\"name.ts"`, String.raw`"b/src/quote\"name.ts"`],
  ['src/back\\slash.ts', String.raw`"a/src/back\\slash.ts"`, String.raw`"b/src/back\\slash.ts"`],
] as const;

const finding = (path: string): Finding => ({ severity: 'major', location: `${path}:2`, evidence: 'Expired sessions bypass authentication', fix: 'Reject expired sessions' });
function result(patch: string, path: string) {
  const review: StoredReview = { reviewerAgentId: 'reviewer', provider: 'codex', verdict: 'changes_requested', summary: '', findings: [finding(path)], artifactHash: 'frozen' };
  return aggregate([review], 1, undefined, 'balanced', { previous: [], changedFiles: diffFiles(patch) });
}

describe('revision review file scope', () => {
  it.each(cases)('retains a blocker in %s and keeps unrelated files out of scope', (path, from, to) => {
    const patch = `diff --git ${from} ${to}\n`;
    expect(diffFiles(patch)).toEqual([path]);
    expect(result(patch, path).blocking).toBe(true);
    expect(result(patch, 'src/unrelated.ts').blocking).toBe(false);
  });

  it('reads the destination of a rename with mixed quoted and unquoted paths', () => {
    expect(diffFiles(String.raw`diff --git a/src/old.ts "b/src/\303\272j.ts"`)).toEqual(['src/új.ts']);
    expect(diffFiles(String.raw`diff --git "a/src/\303\272j.ts" b/src/new.ts`)).toEqual(['src/new.ts']);
  });

  it.each([
    'diff --git a/src/first.ts b/src/first.ts\n[diff truncated]',
    'diff --git "a/src/unfinished',
    'diff --cc src/auth.ts\n',
    'diff --git old/src/auth.ts new/src/auth.ts\n',
    'Submodule libs/auth 1234567..89abcde:\n  > Update authentication\n',
    'diff --git a/src/first.ts b/src/first.ts\nSubmodule libs/auth 1234567..89abcde:\n  > Update authentication\n',
    'diff --git a/src/old b/inner.ts b/src/new b/auth.ts\n',
  ])('does not demote findings when the file list is incomplete: %s', (patch) => {
    expect(diffFiles(patch)).toBeNull();
    expect(result(patch, 'src/auth.ts').blocking).toBe(true);
  });

  it('keeps an empty revision empty and deduplicates file headers', () => {
    expect(diffFiles('')).toEqual([]);
    expect(diffFiles(' \n')).toEqual([]);
    const header = 'diff --git a/src/auth.ts b/src/auth.ts\n';
    expect(diffFiles(header.repeat(2))).toEqual(['src/auth.ts']);
    expect(result('', 'src/auth.ts').blocking).toBe(false);
  });
});

describe('targeted delta re-review eligibility', () => {
  const cleanVerify: StoredReview = {
    reviewerAgentId: 'verify-seat',
    provider: 'gemini',
    verdict: 'approved',
    summary: 'All acceptance criteria verified.',
    findings: [{ severity: 'minor', location: 'pipeline/runner.py:4', evidence: 'Docstring could be clearer', fix: 'Clarify docstring' }],
    artifactHash: 'hash-round-1',
    verified: [1],
  };

  const rejectingChallenge: StoredReview = {
    reviewerAgentId: 'challenge-seat',
    provider: 'codex',
    verdict: 'changes_requested',
    summary: 'Schema validator drops null timestamps.',
    findings: [{ severity: 'major', location: 'pipeline/validator.py:42', evidence: 'Null timestamps throw TypeError', fix: 'Guard null timestamps before parsing' }],
    artifactHash: 'hash-round-1',
  };

  it('matches changed files against finding locations fail-closed', () => {
    expect(findingNamesChangedFile('pipeline/validator.py:42', 'pipeline/validator.py', ['pipeline/validator.py'])).toBe(true);
    expect(findingNamesChangedFile('./pipeline/validator.py#L10-L20', 'pipeline/validator.py', ['pipeline/validator.py'])).toBe(true);
    expect(findingNamesChangedFile('validator.py:42', 'pipeline/validator.py', ['pipeline/validator.py'])).toBe(true);
    // Ambiguous basename across multiple changed files must fail closed.
    expect(findingNamesChangedFile('index.ts:10', 'src/a/index.ts', ['src/a/index.ts', 'src/b/index.ts'])).toBe(false);
    expect(findingNamesChangedFile('pipeline/validator.py:42', 'pipeline/runner.py', ['pipeline/validator.py', 'pipeline/runner.py'])).toBe(false);
  });

  it('carries forward a clean approval when the revision only touches files named in blocking findings', () => {
    const carried = eligibleCarryForwardReviews({
      reviewerIds: ['verify-seat', 'challenge-seat'],
      previousReviews: [cleanVerify, rejectingChallenge],
      previousArtifactHash: 'hash-round-1',
      changedFiles: ['pipeline/validator.py'],
      strictness: 'balanced',
    });
    expect([...carried.keys()]).toEqual(['verify-seat']);
    expect(carried.get('verify-seat')?.verified).toEqual([1]);
  });

  it('runs all reviewers when the revision touches any file outside the blocking findings', () => {
    const carried = eligibleCarryForwardReviews({
      reviewerIds: ['verify-seat', 'challenge-seat'],
      previousReviews: [cleanVerify, rejectingChallenge],
      previousArtifactHash: 'hash-round-1',
      changedFiles: ['pipeline/validator.py', 'pipeline/runner.py'],
      strictness: 'balanced',
    });
    expect(carried.size).toBe(0);
  });

  it('runs all reviewers when the diff is empty, unknown, or the approving reviewer had a blocker or skill request', () => {
    expect(eligibleCarryForwardReviews({
      reviewerIds: ['verify-seat', 'challenge-seat'],
      previousReviews: [cleanVerify, rejectingChallenge],
      previousArtifactHash: 'hash-round-1',
      changedFiles: [],
    }).size).toBe(0);

    expect(eligibleCarryForwardReviews({
      reviewerIds: ['verify-seat', 'challenge-seat'],
      previousReviews: [cleanVerify, rejectingChallenge],
      previousArtifactHash: 'hash-round-1',
      changedFiles: null,
    }).size).toBe(0);

    expect(eligibleCarryForwardReviews({
      reviewerIds: ['verify-seat', 'challenge-seat'],
      previousReviews: [{ ...cleanVerify, requestedSkillIds: ['skill-1'] }, rejectingChallenge],
      previousArtifactHash: 'hash-round-1',
      changedFiles: ['pipeline/validator.py'],
    }).size).toBe(0);
  });
});

describe('targeted delta re-review in orchestrator revision rounds', () => {
  let dir: string | undefined;
  const runtimes: Runtime[] = [];
  afterEach(async () => {
    for (const rt of runtimes.splice(0)) { await rt.chat.idle(); rt.close(); }
    if (dir) cleanup(dir);
    dir = undefined;
  });

  async function settle(rt: Runtime) {
    for (let i = 0; i < 6; i++) {
      await rt.orchestrator.waitForIdle();
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  async function setupHeavyRun(script: ScriptFn) {
    dir = scratchDir();
    const backend = new ScriptedBackend({ script });
    const rt = makeRuntime(dir, {}, { backend });
    runtimes.push(rt);
    const repoPath = await makeRepo(dir);
    const project = await rt.projects.register({ repoPath }, 'test');
    const lead = rt.agents.create({ name: 'LeadDev', role: 'Software developer', provider: 'claude-code' }, 'test');
    const verify = rt.agents.create({ name: 'VerifyRev', role: 'Code reviewer', provider: 'antigravity' }, 'test');
    const challenge = rt.agents.create({ name: 'ChallengeRev', role: 'Security reviewer', provider: 'codex' }, 'test');
    const small = rt.workflows.get('small');
    rt.workflows.save('small', { ...small, steps: [{ type: 'implementation', reviewerCount: 2, revisionRounds: 3 }] }, small.version, 'test');
    const item = rt.workItems.create({
      projectId: project.id,
      type: 'task',
      template: 'small',
      title: 'Validate pipeline records',
      description: 'Validate incoming records in the data pipeline.',
      acceptance: ['Rejects records with invalid timestamps'],
      runPolicy: { weight: 'heavy', restarts: 0 },
    }, 'person');
    rt.workItems.update(item.id, {
      allocation: { mode: 'manual', leadAgentId: lead.id, reviewerAgentIds: [verify.id, challenge.id] },
    }, 'person');
    return { rt, backend, item, verify, challenge };
  }

  it('re-runs only the rejecting reviewer when the fix stays within the flagged file and preserves verify evidence', async () => {
    let leadRound = 0;
    const { rt, backend, item, verify, challenge } = await setupHeavyRun((req) => {
      if (req.role === 'lead') {
        leadRound++;
        mkdirSync(join(req.cwd, 'pipeline'), { recursive: true });
        if (leadRound === 1) {
          writeFileSync(join(req.cwd, 'pipeline', 'validator.py'), 'def validate(rec):\n    return True\n');
          writeFileSync(join(req.cwd, 'pipeline', 'runner.py'), 'def run():\n    return 0\n');
        } else {
          writeFileSync(join(req.cwd, 'pipeline', 'validator.py'), 'def validate(rec):\n    return rec.get("ts") is not None\n');
        }
        return { answer: `Implemented round ${leadRound}` };
      }
      if (req.agent.id === verify.id) {
        return { answer: JSON.stringify({ verdict: 'approved', summary: 'Meets acceptance criterion.', findings: [], verified: [1] }) };
      }
      if (leadRound === 1) {
        return {
          answer: JSON.stringify({
            verdict: 'changes_requested',
            summary: 'Missing timestamp check.',
            findings: [{ severity: 'major', location: 'pipeline/validator.py:2', evidence: 'Does not check ts field', fix: 'Check rec.get("ts") is not None' }],
          }),
        };
      }
      return { answer: JSON.stringify({ verdict: 'approved', summary: 'Timestamp check fixed.', findings: [] }) };
    });

    await rt.orchestrator.start(item.id, 'person');
    await settle(rt);

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('completed');
    expect(evidenceGaps(rt.workItems.get(item.id), run.id)).toEqual([]);

    const verifyCalls = backend.calls.filter((c) => c.role === 'reviewer' && c.agent.id === verify.id);
    const challengeCalls = backend.calls.filter((c) => c.role === 'reviewer' && c.agent.id === challenge.id);
    expect(verifyCalls).toHaveLength(1);
    expect(challengeCalls).toHaveLength(2);

    const attempts = rt.orchestrator.attempts(run.id).filter((a) => a.phase === 'implementation');
    expect(attempts).toHaveLength(2);
    expect(attempts[1]!.selection.carriedForwardReviewers).toEqual([verify.id]);
    const round2Reviews = rt.orchestrator.reviews(attempts[1]!.id);
    // Both sides sorted: the ids are random, so neither seat comes first by itself.
    expect(round2Reviews.map((r) => `${r.reviewerAgentId}:${r.verdict}`).sort()).toEqual([
      `${challenge.id}:approved`,
      `${verify.id}:approved`,
    ].sort());
  });

  it('re-runs all reviewers when the fix touches an additional file or introduces a risk signal', async () => {
    let leadRound = 0;
    const { rt, backend, item, verify, challenge } = await setupHeavyRun((req) => {
      if (req.role === 'lead') {
        leadRound++;
        mkdirSync(join(req.cwd, 'pipeline'), { recursive: true });
        if (leadRound === 1) {
          writeFileSync(join(req.cwd, 'pipeline', 'validator.py'), 'def validate(rec):\n    return True\n');
          writeFileSync(join(req.cwd, 'pipeline', 'runner.py'), 'def run():\n    return 0\n');
        } else {
          writeFileSync(join(req.cwd, 'pipeline', 'validator.py'), 'def validate(rec):\n    return rec.get("ts") is not None\n');
          writeFileSync(join(req.cwd, 'pipeline', 'runner.py'), 'def run():\n    return 1\n');
        }
        return { answer: `Implemented round ${leadRound}` };
      }
      if (req.agent.id === verify.id) {
        return { answer: JSON.stringify({ verdict: 'approved', summary: 'Meets acceptance criterion.', findings: [], verified: [1] }) };
      }
      if (leadRound === 1) {
        return {
          answer: JSON.stringify({
            verdict: 'changes_requested',
            summary: 'Missing timestamp check.',
            findings: [{ severity: 'major', location: 'pipeline/validator.py:2', evidence: 'Does not check ts field', fix: 'Check rec.get("ts") is not None' }],
          }),
        };
      }
      return { answer: JSON.stringify({ verdict: 'approved', summary: 'Timestamp check fixed.', findings: [] }) };
    });

    await rt.orchestrator.start(item.id, 'person');
    await settle(rt);

    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(backend.calls.filter((c) => c.role === 'reviewer' && c.agent.id === verify.id)).toHaveLength(2);
    expect(backend.calls.filter((c) => c.role === 'reviewer' && c.agent.id === challenge.id)).toHaveLength(2);
  });

  it('re-runs all reviewers when the fix stays in the flagged file but introduces a risk signal on an already heavy item', async () => {
    let leadRound = 0;
    const { rt, backend, item, verify, challenge } = await setupHeavyRun((req) => {
      if (req.role === 'lead') {
        leadRound++;
        mkdirSync(join(req.cwd, 'pipeline'), { recursive: true });
        if (leadRound === 1) {
          writeFileSync(join(req.cwd, 'pipeline', 'validator.py'), 'def validate(rec):\n    return True\n');
        } else {
          writeFileSync(join(req.cwd, 'pipeline', 'validator.py'), 'def validate(rec):\n    fetch("https://api.example.com/check")\n    return rec.get("ts") is not None\n');
        }
        return { answer: `Implemented round ${leadRound}` };
      }
      if (req.agent.id === verify.id) {
        return { answer: JSON.stringify({ verdict: 'approved', summary: 'Meets acceptance criterion.', findings: [], verified: [1] }) };
      }
      if (leadRound === 1) {
        return {
          answer: JSON.stringify({
            verdict: 'changes_requested',
            summary: 'Missing timestamp check.',
            findings: [{ severity: 'major', location: 'pipeline/validator.py:2', evidence: 'Does not check ts field', fix: 'Check rec.get("ts") is not None' }],
          }),
        };
      }
      return { answer: JSON.stringify({ verdict: 'approved', summary: 'Timestamp check fixed.', findings: [] }) };
    });

    await rt.orchestrator.start(item.id, 'person');
    await settle(rt);

    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(backend.calls.filter((c) => c.role === 'reviewer' && c.agent.id === verify.id)).toHaveLength(2);
    expect(backend.calls.filter((c) => c.role === 'reviewer' && c.agent.id === challenge.id)).toHaveLength(2);
  });
});

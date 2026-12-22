/**
 * The challenge reviewer's probe (challengeGrounding.ts): what counts as a reproduction, and what a probe that could
 * not run leaves behind. The orchestrator's use of it is in phase5MoonshotExecution.test.ts.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { git } from '../src/git.ts';
import { groundChallengeReviewFindings, isCandidateTestSyntaxOrRunnerError } from '../src/workflow/challengeGrounding.ts';
import type { ReviewOutput } from '../src/workflow/reviews.ts';
import { cleanup, makeRepo, scratchDir } from './helpers.ts';

let dir: string | undefined;

afterEach(() => {
  if (dir) cleanup(dir);
  dir = undefined;
});

async function repoWithDivide(scratch: string): Promise<{ repoPath: string; headSha: string }> {
  const repoPath = await makeRepo(scratch);
  mkdirSync(join(repoPath, 'src'), { recursive: true });
  writeFileSync(join(repoPath, 'src', 'index.mjs'), 'export function divide(a, b) { if (b === 0) throw new Error("ZeroDivision"); return a / b; }\n');
  await git(repoPath, ['add', '.']);
  await git(repoPath, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'initial divide implementation']);
  return { repoPath, headSha: (await git(repoPath, ['rev-parse', 'HEAD'])).stdout.trim() };
}

const blockingReview = (): ReviewOutput => ({
  verdict: 'changes_requested',
  summary: 'Divide by zero causes unhandled exception',
  details: 'Challenger reproduction probe provided',
  findings: [{
    severity: 'major',
    kind: 'fix',
    cause: 'code',
    location: 'src/index.mjs:1',
    evidence: 'Calling divide(10, 0) throws ZeroDivision.',
    fix: 'Return Infinity or NaN or custom guard.',
    reproductionCommand: [process.execPath, '-e', 'import("./src/index.mjs").then(m => { try { m.divide(10, 0); process.exit(0); } catch { process.exit(1); } });'],
  }],
  missingSkills: [],
});

describe('isCandidateTestSyntaxOrRunnerError', () => {
  it('takes a probe that did not parse or load as no reproduction', () => {
    for (const output of [
      'Transform failed with 1 error:\ntests/probe.ts:1:10: ERROR: Expected ";"',
      'error: ERR_INVALID_TYPESCRIPT_SYNTAX at parseTypeScript',
      'SyntaxError: Unexpected token export',
      'SyntaxError: Identifier "x" has already been declared',
      '[PARSE_ERROR] Failed to compile candidate test file',
    ]) expect(isCandidateTestSyntaxOrRunnerError(output)).toBe(true);
  });

  it('takes a failure of the code under review as a reproduction', () => {
    for (const output of [
      'RangeError: DivisionByZero\n    at divide (src/calc.mjs:2:24)',
      'TypeError: Cannot read properties of undefined (reading "foo")',
      'AssertionError [ERR_ASSERTION]: Expected true to be false',
      'Error: Connection refused to database',
      'Process exited with status 1: Test failed: expected 404, received 500',
    ]) expect(isCandidateTestSyntaxOrRunnerError(output)).toBe(false);
  });
});

describe('groundChallengeReviewFindings', () => {
  it('downgrades the finding and leaves no probe worktree when the probe runner throws', async () => {
    dir = scratchDir();
    const { repoPath, headSha } = await repoWithDivide(dir);
    const worktreeRoot = join(dir, 'worktrees');

    const outcome = await groundChallengeReviewFindings({
      repoPath,
      worktreeRoot,
      projectId: 'p-crash',
      checkedCommit: headSha,
      preReviewTestsPassed: true,
      review: blockingReview(),
      runProgram: async () => {
        throw new Error('EACCES: permission denied or runner process crashed');
      },
    });

    expect(outcome.findings[0]?.severity).toBe('minor');
    expect(outcome.findings[0]?.unverifiedChallenge).toBe(true);
    expect((await git(repoPath, ['worktree', 'list'])).stdout).not.toContain('_challenge-probe-');
    expect((await git(repoPath, ['status', '--porcelain'])).stdout).toBe('');
    expect(existsSync(join(repoPath, 'tests'))).toBe(false);
  });
});

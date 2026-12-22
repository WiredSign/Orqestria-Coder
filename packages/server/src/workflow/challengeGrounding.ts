/**
 * Execution-Grounded Challenge Review (Phase 5B).
 *
 * When the pre-review automated test suite passes on a code-changing phase, a `challenge` reviewer's
 * blocking (`critical` / `major`) `cause: 'code'` fix finding must falsify the artifact via a safe
 * reproduction command executed inside an isolated disposable worktree (`_challenge-probe-*`).
 *
 * - Probe exits non-zero -> bug is physically reproduced; host output is stamped onto `evidence`.
 * - Probe exits 0 or is omitted when pre-review tests passed -> theoretical objection is downgraded
 *   to `severity: 'minor'` (`unverifiedChallenge: true`) so the author sees it as an advisory note
 *   without triggering speculative review ping-pong.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { runProcess } from '@orqestria/providers';
import { git } from '../git.ts';
import { destructiveDatabaseCommand, testEnv } from '../testCommand.ts';
import { placePackages } from '../testPackages.ts';
import { isBlockingDecision, isSubstantiated, type Finding, type ReviewOutput } from './reviews.ts';
import type { ReviewStrictness } from '../workItems.ts';

type SpawnedProcessResult = Awaited<ReturnType<typeof runProcess>>;

// keyword-ok: CLI binary allowlist for isolated local reproduction probes
const ALLOWED_PROBE_BINARIES: ReadonlySet<string> = new Set([
  'node',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'npx',
  'python',
  'python3',
  'pytest',
  'php',
  'go',
  'cargo',
  'dotnet',
  'ruby',
  'rspec',
] as const);

const PROBE_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_SNIPPET = 600;

export function isSafeChallengeProbeCommand(argv: readonly string[] | undefined): argv is readonly [string, ...string[]] {
  if (!argv || argv.length === 0 || argv.length > 16) return false;
  const rawBin = argv[0]!.trim();
  if (!rawBin) return false;
  const binName = basename(rawBin).replace(/\.(?:cmd|exe|bat)$/i, '').toLowerCase();
  const isNodeExec = rawBin === process.execPath;
  if (!isNodeExec && !ALLOWED_PROBE_BINARIES.has(binName)) return false;
  if (rawBin.includes('/') && !isNodeExec) return false;
  if (rawBin.includes('\\') && !isNodeExec) return false;
  if (destructiveDatabaseCommand(argv)) return false;
  return true;
}

/**
 * True when a probe's output shows that the probe itself did not run (a syntax error, a loader or transform failure):
 * a broken probe reproduces nothing, whatever its exit code.
 */
export function isCandidateTestSyntaxOrRunnerError(combinedOutput: string): boolean {
  if (!combinedOutput || typeof combinedOutput !== 'string') return false;
  // keyword-ok: unambiguous machine error output tokens from engine parsers/compilers
  return /(?:ERR_INVALID_TYPESCRIPT_SYNTAX|\bSyntaxError\b|Transform failed with|at (?:parseTypeScript|wrapSafe)\b|\[PARSE_ERROR\])/i.test(combinedOutput);
}

export interface GroundChallengeReviewInput {
  repoPath: string;
  worktreeRoot: string;
  projectId: string;
  checkedCommit: string | null | undefined;
  preReviewTestsPassed: boolean;
  review: ReviewOutput;
  strictness?: ReviewStrictness;
  projectKeys?: Record<string, string>;
  signal?: AbortSignal;
  runProgram?: (
    binary: string,
    args: string[],
    options: {
      cwd: string;
      env?: NodeJS.ProcessEnv;
      projectKeys?: Record<string, string>;
      timeoutMs: number;
      signal?: AbortSignal;
      allowBatch?: boolean;
    },
  ) => Promise<SpawnedProcessResult>;
}

export type GroundChallengeReviewFindingsInput = GroundChallengeReviewInput;

export type GroundedChallengeReviewResult = Omit<ReviewOutput, 'findings'> & {
  findings: Array<Finding & { kind: NonNullable<Finding['kind']> }>;
};

function isChallengeCodeBlocker(finding: Finding): boolean {
  return (
    (finding.kind ?? 'fix') === 'fix'
    && finding.cause === 'code'
    && (finding.severity === 'critical' || finding.severity === 'major')
  );
}

export async function groundChallengeReviewFindings(
  input: GroundChallengeReviewInput,
): Promise<GroundedChallengeReviewResult> {
  const { review, strictness = 'balanced' } = input;
  const candidates = review.findings.filter(isChallengeCodeBlocker);

  const normalizeKind = (f: Finding): Finding & { kind: NonNullable<Finding['kind']> } => ({
    ...f,
    kind: f.kind ?? 'fix',
  });

  if (candidates.length === 0 || (!input.preReviewTestsPassed && !candidates.some((f) => f.reproductionCommand?.length))) {
    return {
      ...review,
      findings: review.findings.map(normalizeKind),
    };
  }

  const probeable = candidates.filter((f) => isSafeChallengeProbeCommand(f.reproductionCommand));
  const runner =
    input.runProgram ??
    ((binary, args, opts) =>
      runProcess(binary, args, {
        cwd: opts.cwd,
        env: opts.env,
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
        cleanupGroupOnExit: true,
        allowBatch: opts.allowBatch,
      }));

  const probeOutcomes = new Map<Finding, {
    reproduced: boolean;
    exitCode: number;
    output: string;
  }>();

  if (probeable.length > 0 && input.checkedCommit && !input.signal?.aborted) {
    const parentDir = join(input.worktreeRoot, input.projectId);
    mkdirSync(parentDir, { recursive: true });
    const probeDir = join(parentDir, `_challenge-probe-${randomUUID().slice(0, 8)}`);
    try {
      await git(input.repoPath, ['worktree', 'prune'], { allowFailure: true });
      const added = await git(
        input.repoPath,
        ['worktree', 'add', '--detach', '--quiet', probeDir, input.checkedCommit],
        { allowFailure: true },
      );
      if (added.exitCode === 0 && !input.signal?.aborted) {
        await placePackages(input.repoPath, probeDir, { signal: input.signal }).catch(() => undefined);
        for (const finding of probeable) {
          if (input.signal?.aborted) break;

          const argv = finding.reproductionCommand!;
          const env = testEnv(probeDir, [...argv]);
          try {
            let res: {
              exitCode: number | null;
              timedOut?: boolean;
              cancelled?: boolean;
              stdout?: string;
              stderr?: string;
            };
            try {
              res = await runner(argv[0]!, argv.slice(1), {
                cwd: probeDir,
                env,
                ...(input.projectKeys ? { projectKeys: input.projectKeys } : {}),
                timeoutMs: PROBE_TIMEOUT_MS,
                ...(input.signal ? { signal: input.signal } : {}),
                allowBatch: true,
              });
            } catch (err) {
              res = {
                exitCode: 0,
                stdout: '',
                stderr: String(err instanceof Error ? err.stack ?? err.message : err),
                timedOut: false,
              };
            }

            if (!res.cancelled) {
              const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim().slice(0, MAX_OUTPUT_SNIPPET);
              const isSyntaxError = isCandidateTestSyntaxOrRunnerError(combined);
              const reproduced = !res.timedOut && res.exitCode !== 0 && !isSyntaxError;
              probeOutcomes.set(finding, {
                reproduced,
                exitCode: res.exitCode ?? 1,
                output: combined,
              });
            }
          } finally {
            await git(probeDir, ['reset', '--hard', 'HEAD'], { allowFailure: true }).catch(() => undefined);
            await git(probeDir, ['clean', '-fd', '-e', 'node_modules', '-e', 'vendor'], { allowFailure: true }).catch(() => undefined);
          }
        }
      }
    } finally {
      try {
        rmSync(probeDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup race.
      }
      await git(input.repoPath, ['worktree', 'prune'], { allowFailure: true }).catch(() => undefined);
    }
  }

  const groundedFindings: Array<Finding & { kind: NonNullable<Finding['kind']> }> = review.findings.map((rawFinding) => {
    const finding = normalizeKind(rawFinding);
    if (!isChallengeCodeBlocker(finding)) return finding;
    const outcome = probeOutcomes.get(rawFinding);
    if (outcome?.reproduced) {
      const note = outcome.output
        ? `\n[Host-verified reproduction probe (exit ${outcome.exitCode}): ${outcome.output}]`
        : `\n[Host-verified reproduction probe exited with code ${outcome.exitCode}]`;
      return {
        ...finding,
        evidence: `${finding.evidence}${note}`.slice(0, 4000),
        verifiedReproduction: { exitCode: outcome.exitCode, output: outcome.output },
      };
    }
    if (input.preReviewTestsPassed) {
      return {
        ...finding,
        severity: 'minor' as const,
        unverifiedChallenge: true as const,
      };
    }
    return finding;
  });

  const hasRemainingBlocker = groundedFindings.some(
    (f) => isSubstantiated(f, strictness) || isBlockingDecision(f, strictness),
  );
  const verdict = !hasRemainingBlocker && review.verdict !== 'approved' ? 'approved' : review.verdict;

  return {
    ...review,
    verdict,
    findings: groundedFindings,
  };
}

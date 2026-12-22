import { git, gitText, noHooksConfig, safeCommitConfig } from '../git.ts';
import { preReviewDiffFindings } from './preReviewGate.ts';
import { diffFiles } from './reviews.ts';
import { riskSignal } from './riskSignals.ts';
import { countDiffChangedLines, type TournamentCandidateMetrics } from './speculativeTournament.ts';

export async function measureTournamentWorktree(input: {
  dir: string;
  baseSha: string;
  ok: boolean;
  sensitive: readonly string[];
  configHome: string;
  runTestCheck?: (dir: string) => Promise<boolean | null>;
}): Promise<TournamentCandidateMetrics> {
  if (!input.ok) {
    return {
      ok: false,
      hasChanges: false,
      conflictMarkers: 0,
      diffGateFindings: 99,
      testsPassed: null,
      mutationKillRate: null,
      riskElevated: false,
      changedLines: 0,
    };
  }
  await git(input.dir, [...noHooksConfig(input.configHome), 'add', '--intent-to-add', '--all'], { allowFailure: true });
  const diff = await git(
    input.dir,
    [...noHooksConfig(input.configHome), 'diff', '--no-ext-diff', '--no-textconv', input.baseSha, '--'],
    { allowFailure: true },
  );
  const patch = diff.stdout ?? '';
  const files = diffFiles(patch) ?? [];
  const hasMarkers = /^(?:<{7}|={7}|>{7})(?:\s|$)/m.test(patch) ? 1 : 0; // keyword-ok: git conflict marker syntax
  const gate = patch.trim() ? preReviewDiffFindings(patch) : { findings: [] };
  const elevated = files.length > 0 && riskSignal({ files, patch, sensitive: input.sensitive }) !== null;
  const testsPassed = patch.trim() && input.runTestCheck ? await input.runTestCheck(input.dir) : null;
  return {
    ok: true,
    hasChanges: Boolean(patch.trim()),
    conflictMarkers: hasMarkers,
    diffGateFindings: gate.findings.length,
    testsPassed,
    mutationKillRate: null,
    riskElevated: elevated,
    changedLines: countDiffChangedLines(patch),
    patch,
  };
}

export async function adoptSpeculativeWorktree(input: {
  speculativeDir: string;
  liveWorktreePath: string;
  actorName: string;
  configHome: string;
}): Promise<boolean> {
  await git(input.speculativeDir, [...noHooksConfig(input.configHome), 'add', '--all'], { allowFailure: true });
  const committed = await git(
    input.speculativeDir,
    [
      '-c', 'user.name=Orqestria', '-c', 'user.email=orchestrator@orqestria.local',
      ...safeCommitConfig(input.configHome),
      'commit', '--quiet', '--no-verify', '-m', `Speculative challenger (${input.actorName})`,
    ],
    { allowFailure: true },
  );
  if (committed.exitCode !== 0) return false;
  const sha = (await gitText(input.speculativeDir, ['rev-parse', 'HEAD'])).trim();
  if (!sha) return false;
  await git(input.liveWorktreePath, [...noHooksConfig(input.configHome), 'reset', '--hard', 'HEAD'], { allowFailure: true });
  await git(input.liveWorktreePath, [...noHooksConfig(input.configHome), 'clean', '-fd', '-e', 'node_modules', '-e', 'vendor', '-e', '.orqestria'], { allowFailure: true });
  const readTree = await git(input.liveWorktreePath, [...noHooksConfig(input.configHome), 'read-tree', '--reset', '-u', sha], { allowFailure: true });
  return readTree.exitCode === 0;
}

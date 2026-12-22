/** A parallel challenger and blind tie-break are reserved for explicitly requested Arena runs. */
import { extractJson } from './reviews.ts';
import type { PhaseDefinition } from './templates.ts';

export interface SpeculativeTournamentGateInput {
  phaseKind: PhaseDefinition['kind'];
  phaseId: string;
  allocationMode?: 'auto' | 'preferred' | 'manual' | null;
  arenaMode?: boolean;
  remainingBudget: number;
  primaryProviderHealthy: boolean;
}

export interface TournamentCandidateMetrics {
  ok: boolean;
  hasChanges: boolean;
  conflictMarkers: number;
  diffGateFindings: number;
  testsPassed: boolean | null;
  mutationKillRate: number | null;
  riskElevated: boolean;
  changedLines: number;
  patch?: string;
}

export function shouldRunSpeculativeTournament(input: SpeculativeTournamentGateInput): boolean {
  if (input.phaseKind !== 'change' || input.phaseId === 'merge_resolution' || input.phaseId === 'dynamic') return false;
  if (input.allocationMode === 'manual') return false;
  if (!input.primaryProviderHealthy) return false;

  return input.arenaMode === true && input.remainingBudget >= 2;
}

/**
 * True when both candidates are usable and tie on all hard deterministic verification gates
 * (`diffGateFindings`, `testsPassed`, `mutationKillRate`, `riskElevated`), making an anonymized
 * blind judge worthwhile before falling back to line-count Occam's razor.
 */
export function areTournamentCandidatesTiedOnGates(a: TournamentCandidateMetrics, b: TournamentCandidateMetrics): boolean {
  const usable = (m: TournamentCandidateMetrics) => m.ok && m.hasChanges && m.conflictMarkers === 0;
  if (!usable(a) || !usable(b)) return false;
  if (a.diffGateFindings !== b.diffGateFindings) return false;
  const testRank = (t: boolean | null) => (t === true ? 2 : t === null ? 1 : 0);
  if (testRank(a.testsPassed) !== testRank(b.testsPassed)) return false;
  if (a.mutationKillRate !== null && b.mutationKillRate !== null && Math.abs(a.mutationKillRate - b.mutationKillRate) >= 0.15) {
    return false;
  }
  if (a.riskElevated !== b.riskElevated) return false;
  return true;
}

/**
 * Deterministic lexicographic Pareto comparator: returns < 0 when `a` strictly dominates `b`,
 * > 0 when `b` strictly dominates `a`, and 0 on tie (ties keep the primary candidate).
 */
export function compareTournamentCandidates(a: TournamentCandidateMetrics, b: TournamentCandidateMetrics): number {
  const usable = (m: TournamentCandidateMetrics) => Number(m.ok && m.hasChanges && m.conflictMarkers === 0);
  if (usable(a) !== usable(b)) return usable(b) - usable(a);

  if (a.diffGateFindings !== b.diffGateFindings) return a.diffGateFindings - b.diffGateFindings;

  const testRank = (t: boolean | null) => (t === true ? 2 : t === null ? 1 : 0);
  if (testRank(a.testsPassed) !== testRank(b.testsPassed)) return testRank(b.testsPassed) - testRank(a.testsPassed);

  if (a.mutationKillRate !== null && b.mutationKillRate !== null && Math.abs(a.mutationKillRate - b.mutationKillRate) >= 0.15) {
    return b.mutationKillRate - a.mutationKillRate;
  }

  if (a.riskElevated !== b.riskElevated) return Number(a.riskElevated) - Number(b.riskElevated);

  // Occam's razor: prefer the smaller complete diff when all verification gates agree.
  if (a.changedLines !== b.changedLines) return a.changedLines - b.changedLines;
  return 0;
}

const MAX_JUDGE_PATCH_CHARS = 16_000;

export function buildBlindArenaJudgePrompt(input: {
  title: string;
  description?: string;
  acceptance: readonly string[];
  patchA: string;
  patchB: string;
}): string {
  const criteria = input.acceptance.length
    ? input.acceptance.map((c, i) => `${i + 1}. ${c}`).join('\n')
    : '(none specified)';
  return [
    'You are an independent blind technical judge comparing two anonymized implementation patches that both passed automated pre-checks.',
    'Neither author identity nor model family is disclosed. Judge strictly on correctness against the acceptance criteria, edge-case safety, maintainability, and simplicity.',
    `Task: ${input.title}`,
    ...(input.description ? [`Description: ${input.description}`] : []),
    `Acceptance criteria:\n${criteria}`,
    `--- BEGIN CANDIDATE A ---\n${input.patchA.slice(0, MAX_JUDGE_PATCH_CHARS)}\n--- END CANDIDATE A ---`,
    `--- BEGIN CANDIDATE B ---\n${input.patchB.slice(0, MAX_JUDGE_PATCH_CHARS)}\n--- END CANDIDATE B ---`,
    'Reply with ONLY a JSON object: {"winner":"A"|"B"|"tie","reason":"one concise sentence explaining the decisive technical difference"}',
  ].join('\n\n');
}

export function parseBlindArenaJudgeVerdict(answer: string | undefined): 'A' | 'B' | 'tie' {
  if (!answer) return 'tie';
  const parsed = extractJson(answer);
  if (!parsed || typeof parsed !== 'object') return 'tie';
  const winner = (parsed as { winner?: unknown }).winner;
  if (winner === 'A' || winner === 'B' || winner === 'tie') return winner;
  return 'tie';
}

export function countDiffChangedLines(patch: string): number {
  let count = 0;
  for (const line of patch.split('\n')) {
    if ((line.startsWith('+') && !line.startsWith('+++')) || (line.startsWith('-') && !line.startsWith('---'))) {
      count++;
    }
  }
  return count;
}

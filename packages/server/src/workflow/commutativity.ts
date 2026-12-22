/**
 * Footprint Commutativity Scheduling & Live `git merge-tree` Conflict Radar (Moonshot #5).
 *
 * 1. Predicts a ready work item's expected file footprint from explicit repository path
 *    mentions plus high-probability (>=75%) temporal co-change partners, allowing the
 *    auto-starter (`launchNow`) to defer colliding sibling items cleanly in `Ready`
 *    without ever blocking manual human starts.
 * 2. Probes `git merge-tree --write-tree` in ~5ms inside the Git object store whenever a
 *    worktree checkpoints, detecting hunk collisions across active sibling branches early.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { git, noHooksConfig } from '../git.ts';
import { CO_CHANGE_ALERT_THRESHOLD, computeTemporalCoChange } from './couplingGraph.ts';

export interface ActiveWorkItemFootprint {
  workItemId: string;
  files: ReadonlySet<string>;
}

export interface CommutativityCollision {
  collidingWorkItemId: string;
  sharedFiles: string[];
}

export interface SiblingMergeConflict {
  siblingWorkItemId: string;
  siblingBranch: string;
  conflictingFiles: string[];
}

const EXPLICIT_REPO_PATH = /(?:^|[\s`"'(])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,8})(?::\d+)?/g; // keyword-ok: explicit file path token extraction

export function extractExplicitRepoPaths(repoPath: string, texts: readonly string[]): string[] {
  const found = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    EXPLICIT_REPO_PATH.lastIndex = 0;
    for (const match of text.matchAll(EXPLICIT_REPO_PATH)) {
      const candidate = match[1]!.replace(/^\.\//, '');
      if (candidate.includes('..') || candidate.startsWith('/')) continue;
      if (existsSync(join(repoPath, candidate))) {
        found.add(candidate);
      }
    }
  }
  return [...found].sort();
}

export async function predictWorkItemFootprint(
  repoPath: string,
  item: { title: string; description?: string; acceptance?: readonly string[] },
): Promise<string[]> {
  const explicit = extractExplicitRepoPaths(repoPath, [
    item.title,
    item.description ?? '',
    ...(item.acceptance ?? []),
  ]);
  if (!explicit.length) return [];

  const footprint = new Set<string>(explicit);
  const coChange = await computeTemporalCoChange(repoPath);
  for (const file of explicit) {
    for (const partner of coChange.partnersOf(file, CO_CHANGE_ALERT_THRESHOLD)) {
      if (existsSync(join(repoPath, partner.partnerFile))) {
        footprint.add(partner.partnerFile);
      }
    }
  }
  return [...footprint].sort();
}

export function findCommutativityCollision(
  candidateFootprint: readonly string[],
  activeFootprints: readonly ActiveWorkItemFootprint[],
): CommutativityCollision | null {
  if (!candidateFootprint.length || !activeFootprints.length) return null;
  for (const active of activeFootprints) {
    const shared = candidateFootprint.filter((f) => active.files.has(f));
    if (shared.length > 0) {
      return {
        collidingWorkItemId: active.workItemId,
        sharedFiles: shared.sort(),
      };
    }
  }
  return null;
}

function parseMergeTreeConflicts(stdout: string): string[] {
  const files = new Set<string>();
  for (const line of stdout.split('\n')) {
    // `CONFLICT (content): Merge conflict in <path>` or `<mode> <oid> <stage>\t<path>`
    const tabIdx = line.indexOf('\t');
    if (tabIdx > 0 && /^[0-7]{6}\s+[0-9a-f]{40}\s+[123]$/.test(line.slice(0, tabIdx).trim())) { // keyword-ok: git merge-tree index stage format
      const file = line.slice(tabIdx + 1).trim();
      if (file) files.add(file);
      continue;
    }
    const conflictIn = /^CONFLICT\s*\([^)]+\):\s*Merge conflict in\s+(.+)$/.exec(line.trim()); // keyword-ok: git merge-tree CONFLICT output
    if (conflictIn?.[1]) files.add(conflictIn[1].trim());
  }
  return [...files].sort();
}

/**
 * Non-destructive object-store merge probe (`git merge-tree --write-tree`) against concurrently
 * active sibling task branches. Touches neither HEAD, index, nor working tree.
 */
export async function probeLiveSiblingMergeTree(
  repoPath: string,
  dataDir: string,
  currentBranch: string,
  siblings: ReadonlyArray<{ workItemId: string; branch: string }>,
): Promise<SiblingMergeConflict[]> {
  if (!currentBranch || !siblings.length) return [];
  const conflicts: SiblingMergeConflict[] = [];

  for (const sibling of siblings) {
    if (!sibling.branch || sibling.branch === currentBranch) continue;
    const probe = await git(
      repoPath,
      [...noHooksConfig(dataDir), 'merge-tree', '--write-tree', currentBranch, sibling.branch],
      { allowFailure: true, timeoutMs: 3_000 },
    ).catch(() => null);
    if (!probe || probe.exitCode === 0) continue;
    const conflictingFiles = parseMergeTreeConflicts(probe.stdout);
    if (conflictingFiles.length > 0) {
      conflicts.push({
        siblingWorkItemId: sibling.workItemId,
        siblingBranch: sibling.branch,
        conflictingFiles,
      });
    }
  }
  return conflicts;
}

export function formatSiblingConflictBlock(conflicts: readonly SiblingMergeConflict[] | undefined): string | null {
  if (!conflicts?.length) return null;
  const lines = [
    'Live sibling-branch commutativity radar (`git merge-tree` detected overlapping changes on active parallel branches):',
  ];
  for (const c of conflicts) {
    lines.push(`- Active sibling branch \`${c.siblingBranch}\` (work item ${c.siblingWorkItemId}) modifies conflicting hunks in: ${c.conflictingFiles.map((f) => `\`${f}\``).join(', ')}. Keep edits to shared interfaces minimal and backward-compatible.`);
  }
  return lines.join('\n');
}

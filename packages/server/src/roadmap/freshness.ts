/** Durable proof invalidation. Without a complete dependency graph, a changed Git tree may affect
 * every criterion. Reading the small default-branch object is bounded; running checks is queued once
 * per commit, never performed by this reader. Empty commits preserve the same source evidence. */
import { randomUUID } from 'node:crypto';
import { now, transaction, type Db } from '../db.ts';
import type { EventStore } from '../events.ts';
import { gitSync } from '../git.ts';

interface Head { commit_sha: string; tree_sha: string }
interface Pending { token: string; criterion_id: string; criterion_version: number; expected_commit: string | null; attempted_commit: string | null }
const HASH = /^[a-f0-9]{40,64}$/;
export class RoadmapFreshness {
  onPending: ((projectId: string) => void) | undefined;
  private readonly db: Db;
  private readonly events: EventStore;
  constructor(db: Db, events: EventStore) { this.db = db; this.events = events; }

  /** Called on every proof read/write. Failure to resolve the repository invalidates proof too. */
  observe(projectId: string): string | null {
    const project = this.db.prepare('SELECT repo_path, default_branch FROM projects WHERE id = ?').get(projectId) as { repo_path: string; default_branch: string } | undefined;
    if (!project) return null;
    const tip = this.tip(project.repo_path, project.default_branch);
    const previous = this.db.prepare('SELECT commit_sha, tree_sha FROM roadmap_source_heads WHERE project_id = ?').get(projectId) as Head | undefined;
    transaction(this.db, () => {
      if (!tip || (previous && previous.tree_sha !== tip.tree_sha)) {
        this.invalidate(projectId, undefined, tip?.commit_sha ?? null, 'source_changed');
      } else if (!previous) {
        // Migration/restart: a historical proof must refer to the current tree before it can count.
        const rows = this.db.prepare("SELECT criterion_id, evidence FROM roadmap_verifications WHERE project_id = ? AND stage = 'default' AND invalidated_at IS NULL").all(projectId) as Array<{ criterion_id: string; evidence: string }>;
        const stale = rows.filter((row) => {
          const commit = (JSON.parse(row.evidence) as { commit?: string }).commit;
          return !commit || !HASH.test(commit) || this.tree(project.repo_path, commit) !== tip.tree_sha;
        }).map((row) => row.criterion_id);
        if (stale.length) this.invalidate(projectId, stale, tip.commit_sha, 'source_changed');
      }
      if (tip) {
        this.db.prepare(`INSERT INTO roadmap_source_heads (project_id, commit_sha, tree_sha) VALUES (?, ?, ?)
          ON CONFLICT(project_id) DO UPDATE SET commit_sha = excluded.commit_sha, tree_sha = excluded.tree_sha`).run(projectId, tip.commit_sha, tip.tree_sha);
        // A previously unavailable repository, or an empty commit while stale, retargets pending work.
        this.db.prepare('UPDATE roadmap_proof_freshness SET expected_commit = ?, attempted_commit = NULL WHERE project_id = ? AND expected_commit IS NOT ?').run(tip.commit_sha, projectId, tip.commit_sha);
      }
    });
    if (tip && this.pending(projectId).length) this.onPending?.(projectId);
    return tip?.commit_sha ?? null;
  }

  /** Plan edits/restores invalidate descendant criteria even if the code did not change. */
  invalidateParts(projectId: string, itemIds: string[]): void {
    const commit = this.observe(projectId);
    const descendants = new Set(itemIds);
    const rows = this.db.prepare('SELECT id, parent_id FROM roadmap_items WHERE project_id = ?').all(projectId) as Array<{ id: string; parent_id: string | null }>;
    let added = true;
    while (added) {
      added = false;
      for (const row of rows) if (row.parent_id && descendants.has(row.parent_id) && !descendants.has(row.id)) { descendants.add(row.id); added = true; }
    }
    const ids = (this.db.prepare('SELECT id, item_id FROM roadmap_criteria WHERE project_id = ? AND archived_at IS NULL').all(projectId) as Array<{ id: string; item_id: string }>).filter((row) => descendants.has(row.item_id)).map((row) => row.id);
    this.invalidate(projectId, ids, commit, 'plan_changed');
    if (commit && ids.length) this.onPending?.(projectId);
  }

  pending(projectId: string): Pending[] {
    return this.db.prepare(`SELECT f.* FROM roadmap_proof_freshness f JOIN roadmap_criteria c ON c.id = f.criterion_id JOIN roadmap_items i ON i.id = c.item_id
      WHERE f.project_id = ? AND f.expected_commit IS NOT NULL AND f.attempted_commit IS NOT f.expected_commit
        AND c.archived_at IS NULL AND i.archived_at IS NULL`).all(projectId) as unknown as Pending[];
  }

  complete(projectId: string, criterionId: string, criterionVersion: number, commit: string): void {
    this.db.prepare('DELETE FROM roadmap_proof_freshness WHERE project_id = ? AND criterion_id = ? AND criterion_version = ? AND expected_commit = ?').run(projectId, criterionId, criterionVersion, commit);
  }

  tokens(projectId: string, criterionIds: string[]): Record<string, string | null> {
    return Object.fromEntries(criterionIds.map((id) => [id, (this.db.prepare('SELECT token FROM roadmap_proof_freshness WHERE project_id = ? AND criterion_id = ?').get(projectId, id) as { token: string } | undefined)?.token ?? null]));
  }

  matches(projectId: string, criterionId: string, token: string | null): boolean {
    return this.tokens(projectId, [criterionId])[criterionId] === token;
  }

  attempted(projectId: string, criterionIds: string[], commit: string, tokens: Record<string, string | null>): void {
    for (const id of criterionIds) if (this.matches(projectId, id, tokens[id] ?? null)) this.db.prepare('UPDATE roadmap_proof_freshness SET attempted_commit = ? WHERE project_id = ? AND criterion_id = ? AND expected_commit = ?').run(commit, projectId, id, commit);
  }

  private invalidate(projectId: string, criterionIds: string[] | undefined, commit: string | null, reason: string): void {
    const wanted = criterionIds ? new Set(criterionIds) : null;
    const criteria = (this.db.prepare(`SELECT c.id, c.version FROM roadmap_criteria c JOIN roadmap_items i ON i.id = c.item_id
      WHERE c.project_id = ? AND c.archived_at IS NULL AND i.archived_at IS NULL`).all(projectId) as Array<{ id: string; version: number }>).filter((row) => !wanted || wanted.has(row.id));
    const at = now();
    const changed: string[] = [];
    transaction(this.db, () => {
      for (const criterion of criteria) {
        const result = this.db.prepare("UPDATE roadmap_verifications SET invalidated_at = ?, invalidated_reason = ? WHERE project_id = ? AND criterion_id = ? AND stage = 'default' AND invalidated_at IS NULL").run(at, reason, projectId, criterion.id);
        if (Number(result.changes)) changed.push(criterion.id);
        this.db.prepare(`INSERT INTO roadmap_proof_freshness (project_id, criterion_id, expected_commit, criterion_version, reason, attempted_commit, updated_at, token) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
          ON CONFLICT(project_id, criterion_id) DO UPDATE SET expected_commit = excluded.expected_commit, criterion_version = excluded.criterion_version,
          reason = excluded.reason, token = CASE WHEN roadmap_proof_freshness.expected_commit IS excluded.expected_commit AND roadmap_proof_freshness.criterion_version = excluded.criterion_version AND excluded.reason = 'source_changed' THEN roadmap_proof_freshness.token ELSE excluded.token END, attempted_commit = CASE WHEN roadmap_proof_freshness.expected_commit IS excluded.expected_commit AND roadmap_proof_freshness.criterion_version = excluded.criterion_version AND excluded.reason = 'source_changed' THEN roadmap_proof_freshness.attempted_commit ELSE NULL END, updated_at = excluded.updated_at`).run(projectId, criterion.id, commit, criterion.version, reason, at, randomUUID());
      }
      if (changed.length) this.events.append({ projectId, type: 'roadmap.proof_invalidated', payload: { criterionIds: changed, commit, reason }, actor: 'runtime' });
    });
  }

  private tip(repoPath: string, branch: string): Head | null {
    try {
      const values = (gitSync(repoPath, ['show', '-s', '--format=%H%n%T', `refs/heads/${branch}`], { timeoutMs: 2000, maxBuffer: 4096 }) ?? '').trim().split('\n');
      return values.length === 2 && values.every((value) => HASH.test(value)) ? { commit_sha: values[0]!, tree_sha: values[1]! } : null;
    } catch { return null; }
  }

  private tree(repoPath: string, commit: string): string | null {
    return gitSync(repoPath, ['rev-parse', '--verify', `${commit}^{tree}`], { timeoutMs: 2000, maxBuffer: 4096 })?.trim() ?? null;
  }
}

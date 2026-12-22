/**
 * Storage of go-live (migration 0043_golive): where each merged work item stands, the entries its
 * timeline shows, and the person's grants. Plain rows with JSON text columns, as publish/store.ts keeps
 * its own; no business rules and no events here.
 */
import { randomUUID } from 'node:crypto';
import { now, type Db } from '../db.ts';
import type { RuleRefusal } from '../publish/approvals.ts';
import type { Json } from '../publish/types.ts';

export type ItemState = 'held' | 'waiting' | 'live';

/** Why merged work waits for the person; the texts are worded where they are shown. */
export type WaitReason =
  | { code: 'merge_only' }
  | { code: 'rules'; reason: string; quote: string }
  | { code: 'no_decision' }
  | { code: 'not_covered'; refusal: RuleRefusal }
  | { code: 'test_failed'; runId: string }
  | { code: 'live_failed'; runId: string }
  /** Another publish holds the target (one waits for the person's decision). */
  | { code: 'busy' }
  /** The publish could not be planned or started (the host, the analysis). */
  | { code: 'publish_error' }
  /** The person rolled Live back past this work: it waits until they publish it again. */
  | { code: 'rolled_back' }
  /** Held work comes before it, so publishing it would ship the held work too; title: that work's. */
  | { code: 'behind'; title: string };

export interface GoLiveItem { workItemId: string; projectId: string; state: ItemState; reason: WaitReason | null; releaseId: string | null; updatedAt: string }
export type EntryKind = 'published' | 'waiting' | 'failed' | 'other_branch';
export interface GoLiveEntry { id: string; projectId: string; workItemId: string; kind: EntryKind; payload: Record<string, Json>; createdAt: string }
export interface Grant { id: string; projectId: string; actor: string; workItemIds: string[]; ruleIds: string[]; createdAt: string; expiresAt: string; usedAt: string | null }

interface ItemRow { work_item_id: string; project_id: string; state: ItemState; reason: string | null; release_id: string | null; updated_at: string }
interface EntryRow { id: string; project_id: string; work_item_id: string; kind: EntryKind; payload: string; created_at: string }
interface GrantRow { id: string; project_id: string; actor: string; work_item_ids: string; rule_ids: string; created_at: string; expires_at: string; used_at: string | null }

export class GoLiveStore {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  item(workItemId: string): GoLiveItem | null {
    const row = this.db.prepare('SELECT * FROM golive_items WHERE work_item_id = ?').get(workItemId) as ItemRow | undefined;
    return row ? toItem(row) : null;
  }

  setItem(item: Omit<GoLiveItem, 'updatedAt'>): GoLiveItem {
    this.db.prepare(`
      INSERT INTO golive_items (work_item_id, project_id, state, reason, release_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (work_item_id) DO UPDATE SET state = excluded.state, reason = excluded.reason, release_id = excluded.release_id, updated_at = excluded.updated_at
    `).run(item.workItemId, item.projectId, item.state, item.reason === null ? null : JSON.stringify(item.reason), item.releaseId, now());
    return this.item(item.workItemId)!;
  }

  /** The items among these that wait for the person: held or waiting. */
  heldIn(projectId: string, workItemIds: string[]): GoLiveItem[] {
    if (!workItemIds.length) return [];
    const rows = this.db.prepare(`
      SELECT * FROM golive_items WHERE project_id = ? AND state IN ('held', 'waiting') AND work_item_id IN (${workItemIds.map(() => '?').join(', ')})
    `).all(projectId, ...workItemIds) as unknown as ItemRow[];
    return rows.map(toItem);
  }

  liveIds(projectId: string): Set<string> {
    const rows = this.db.prepare("SELECT work_item_id FROM golive_items WHERE project_id = ? AND state = 'live'").all(projectId) as Array<{ work_item_id: string }>;
    return new Set(rows.map((row) => row.work_item_id));
  }

  addEntry(entry: Omit<GoLiveEntry, 'id' | 'createdAt'>): GoLiveEntry {
    const id = randomUUID();
    this.db.prepare('INSERT INTO golive_entries (id, project_id, work_item_id, kind, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, entry.projectId, entry.workItemId, entry.kind, JSON.stringify(entry.payload), now());
    return toEntry(this.db.prepare('SELECT * FROM golive_entries WHERE id = ?').get(id) as unknown as EntryRow);
  }

  /** The item's entries, oldest first. */
  entriesFor(workItemId: string): GoLiveEntry[] {
    return (this.db.prepare('SELECT * FROM golive_entries WHERE work_item_id = ? ORDER BY created_at, rowid').all(workItemId) as unknown as EntryRow[]).map(toEntry);
  }

  addGrant(grant: Omit<Grant, 'id' | 'createdAt' | 'usedAt'>): Grant {
    const id = randomUUID();
    this.db.prepare('INSERT INTO golive_grants (id, project_id, actor, work_item_ids, rule_ids, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
      .run(id, grant.projectId, grant.actor, JSON.stringify(grant.workItemIds), JSON.stringify(grant.ruleIds), now(), grant.expiresAt);
    return toGrant(this.db.prepare('SELECT * FROM golive_grants WHERE id = ?').get(id) as unknown as GrantRow);
  }

  /** The newest grant of the project that is not used and has not run out at `at`. */
  openGrant(projectId: string, at: Date): Grant | null {
    return this.openGrants(projectId, at)[0] ?? null;
  }

  /** Every grant of the project that is not used and has not run out at `at`, newest first. */
  openGrants(projectId: string, at: Date): Grant[] {
    const rows = this.db.prepare('SELECT * FROM golive_grants WHERE project_id = ? AND used_at IS NULL ORDER BY created_at DESC, rowid DESC').all(projectId) as unknown as GrantRow[];
    return rows.filter((row) => at.getTime() < Date.parse(row.expires_at)).map(toGrant);
  }

  useGrant(id: string, at: Date): void {
    this.db.prepare('UPDATE golive_grants SET used_at = ? WHERE id = ?').run(at.toISOString(), id);
  }

  /** A job is owed to the project; it survives a restart until the job has run. */
  markPending(projectId: string, at: Date): void {
    this.db.prepare('INSERT INTO golive_pending (project_id, since) VALUES (?, ?) ON CONFLICT (project_id) DO NOTHING').run(projectId, at.toISOString());
  }

  clearPending(projectId: string): void {
    this.db.prepare('DELETE FROM golive_pending WHERE project_id = ?').run(projectId);
  }

  pendingProjects(): string[] {
    return (this.db.prepare('SELECT project_id FROM golive_pending').all() as { project_id: string }[]).map((row) => row.project_id);
  }
}

function toItem(row: ItemRow): GoLiveItem {
  return {
    workItemId: row.work_item_id, projectId: row.project_id, state: row.state,
    reason: row.reason === null ? null : JSON.parse(row.reason) as WaitReason, releaseId: row.release_id, updatedAt: row.updated_at,
  };
}

function toEntry(row: EntryRow): GoLiveEntry {
  return { id: row.id, projectId: row.project_id, workItemId: row.work_item_id, kind: row.kind, payload: JSON.parse(row.payload) as Record<string, Json>, createdAt: row.created_at };
}

function toGrant(row: GrantRow): Grant {
  return {
    id: row.id, projectId: row.project_id, actor: row.actor, workItemIds: JSON.parse(row.work_item_ids) as string[], ruleIds: JSON.parse(row.rule_ids) as string[],
    createdAt: row.created_at, expiresAt: row.expires_at, usedAt: row.used_at,
  };
}

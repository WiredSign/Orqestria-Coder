/**
 * Storage of the Agent Hub's ideas (the background service builds on it): per project, agent and
 * language one pool of ideas, the pool's bookkeeping (what it was made from, how often making it
 * failed), and per project the last time the hub was opened and the last overview scan.
 *
 * - An idea is `ready` until a person uses it (`used`) or a newer batch / a refresh takes its place
 *   (`replaced`). A replaced idea is kept while its title can keep a later batch from repeating it
 *   (TITLE_WINDOW_MS), then the hourly maintenance deletes it.
 * - A batch is stored in one transaction: the pool's ready ideas become `replaced`, the new ones get
 *   positions 0…n-1 and one batch id, and the pool row says what the batch was made from.
 * - `made_at = NULL` marks a pool as out of date: its ideas stay ready until a new batch replaces them.
 * - `kind` is NULL on ideas made before 2026-12-20, under rules that asked for work, not features: never shown again.
 * - The store only keeps the numbers and the times it is given; when to retry is the service's call.
 */
import { randomUUID } from 'node:crypto';
import type { Locale } from '@orqestria/i18n';
import { transaction, type Db } from './db.ts';
import type { IdeaKind } from './hubSuggestionPrompts.ts';

/** How far back a new batch is shown earlier titles, so it does not repeat them. */
export const TITLE_WINDOW_MS = 30 * 86_400_000;

/** `feature`: the existing feature an `extends_feature` idea adds to. */
export interface HubIdea { id: string; kind: IdeaKind; feature: string | null; icon: string; title: string; why: string; prompt: string }
export type NewIdea = Omit<HubIdea, 'id'>;
export interface PoolKey { projectId: string; agentId: string; locale: Locale }
export type ProviderSuggestionError = 'auth' | 'quota_exhausted' | 'rate_limited' | 'not_installed' | 'licence';
export function isProviderSuggestionError(error: unknown): error is ProviderSuggestionError {
  return error === 'auth' || error === 'quota_exhausted' || error === 'rate_limited' || error === 'not_installed' || error === 'licence';
}
export type SuggestionError = ProviderSuggestionError | 'generation_failed' | 'timeout' | 'invalid_output' | 'provider_unavailable' | 'repository_unavailable';

export interface PoolState {
  /** null: marked out of date. */
  madeAt: string | null;
  headSha: string | null;
  overviewVersion: number | null;
  briefVersion: number | null;
  fingerprint: string | null;
  failures: number;
  retryAt: string | null;
  /** An open already skipped the back-off in this failure streak. */
  bypassed: boolean;
  /** Safe failure category; no raw CLI output. Older callers may omit it. */
  error?: SuggestionError | null;
}

export interface ProjectHubState {
  openedAt: string | null;
  locale: Locale | null;
  scannedSha: string | null;
  scannedAt: string | null;
  scanFailures: number;
  scanRetryAt: string | null;
}

/** What a batch was made from. */
export interface BatchSources {
  headSha: string | null;
  overviewVersion: number | null;
  briefVersion: number | null;
  fingerprint: string;
}

interface PoolRow {
  made_at: string | null;
  head_sha: string | null;
  overview_version: number | null;
  brief_version: number | null;
  fingerprint: string | null;
  failures: number;
  retry_at: string | null;
  bypassed: number;
  error: SuggestionError | null;
  provider_error: ProviderSuggestionError | null;
}

interface ProjectRow {
  opened_at: string | null;
  locale: Locale | null;
  scanned_sha: string | null;
  scanned_at: string | null;
  scan_failures: number;
  scan_retry_at: string | null;
}

export class HubSuggestionStore {
  private readonly db: Db;
  private readonly clock: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db;
    this.clock = now;
  }

  private stamp(): string {
    return new Date(this.clock()).toISOString();
  }

  /** The pool's ready ideas, in the order they were made. */
  ready(key: PoolKey, limit?: number): HubIdea[] {
    return this.db.prepare(`
      SELECT id, kind, feature, icon, title, why, prompt FROM hub_suggestions
      WHERE project_id = ? AND agent_id = ? AND locale = ? AND state = 'ready' AND kind IS NOT NULL
      ORDER BY position LIMIT ?
    `).all(key.projectId, key.agentId, key.locale, limit ?? -1) as unknown as HubIdea[];
  }

  /** Titles of the agent's ideas made since `sinceIso`, in every language; `usedOnly`: only the ones taken up, or turned down in the project lead's review. */
  recentTitles(projectId: string, agentId: string, sinceIso: string, usedOnly = false): string[] {
    const rows = this.db.prepare(`SELECT title FROM hub_suggestions WHERE project_id = ? AND agent_id = ? AND created_at >= ?${usedOnly ? " AND (state = 'used' OR id IN (SELECT suggestion_id FROM project_review_ideas WHERE decision = 'reject' OR state = 'dismissed'))" : ''} ORDER BY created_at, position`)
      .all(projectId, agentId, sinceIso) as Array<{ title: string }>;
    return rows.map((row) => row.title);
  }

  /** The ready ideas of the whole team in the language the project's hub was last opened in, every agent's strongest first. */
  teamReady(projectId: string, limit: number): Array<HubIdea & { agentId: string }> {
    return this.db.prepare(`
      SELECT s.id, s.kind, s.feature, s.icon, s.title, s.why, s.prompt, s.agent_id AS agentId
      FROM hub_suggestions s JOIN hub_projects p ON p.project_id = s.project_id AND p.locale = s.locale
      WHERE s.project_id = ? AND s.state = 'ready' AND s.kind IS NOT NULL
      ORDER BY s.position, s.created_at DESC, s.id LIMIT ?
    `).all(projectId, limit) as unknown as Array<HubIdea & { agentId: string }>;
  }

  /** The pool's ideas were taken up or turned down in a review and none is left, so new ones are wanted (a batch without an idea is not used up). */
  usedUp(key: PoolKey): boolean {
    const rows = this.db.prepare(`SELECT CASE WHEN id IN (SELECT suggestion_id FROM project_review_ideas WHERE decision = 'reject' OR state = 'dismissed') THEN 'used' ELSE state END AS state
      FROM hub_suggestions WHERE project_id = ? AND agent_id = ? AND locale = ? AND created_at = (SELECT made_at FROM hub_suggestion_pools WHERE project_id = ? AND agent_id = ? AND locale = ?)`)
      .all(key.projectId, key.agentId, key.locale, key.projectId, key.agentId, key.locale) as Array<{ state: string }>;
    return rows.some((row) => row.state === 'used') && !rows.some((row) => row.state === 'ready');
  }

  /** Deletes replaced ideas made before the title window; used and ready ones stay. Returns how many. */
  pruneReplaced(): number {
    const before = new Date(this.clock() - TITLE_WINDOW_MS).toISOString();
    return Number(this.db.prepare("DELETE FROM hub_suggestions WHERE state = 'replaced' AND created_at < ?").run(before).changes);
  }

  /** A new batch: the pool's ready ideas are replaced, the failure streak is over, the pool is made now. */
  storeBatch(key: PoolKey, ideas: NewIdea[], made: BatchSources): HubIdea[] {
    const at = this.stamp();
    const batchId = randomUUID();
    return transaction(this.db, () => {
      this.db.prepare("UPDATE hub_suggestions SET state = 'replaced', decided_at = ? WHERE project_id = ? AND agent_id = ? AND locale = ? AND state = 'ready'")
        .run(at, key.projectId, key.agentId, key.locale);
      const insert = this.db.prepare(`
        INSERT INTO hub_suggestions (id, project_id, agent_id, locale, batch_id, position, kind, feature, icon, title, why, prompt, state, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?)
      `);
      const stored = ideas.map((idea, position): HubIdea => {
        const id = randomUUID();
        insert.run(id, key.projectId, key.agentId, key.locale, batchId, position, idea.kind, idea.feature, idea.icon, idea.title, idea.why, idea.prompt, at);
        return { id, kind: idea.kind, feature: idea.feature, icon: idea.icon, title: idea.title, why: idea.why, prompt: idea.prompt };
      });
      this.db.prepare(`
        INSERT INTO hub_suggestion_pools (project_id, agent_id, locale, made_at, head_sha, overview_version, brief_version, fingerprint, failures, retry_at, bypassed)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 0)
        ON CONFLICT(project_id, agent_id, locale) DO UPDATE SET
          made_at = excluded.made_at, head_sha = excluded.head_sha, overview_version = excluded.overview_version,
          brief_version = excluded.brief_version, fingerprint = excluded.fingerprint, failures = 0, retry_at = NULL, bypassed = 0, error = NULL, provider_error = NULL
      `).run(key.projectId, key.agentId, key.locale, at, made.headSha, made.overviewVersion, made.briefVersion, made.fingerprint);
      return stored;
    });
  }

  /** Marks a ready idea of the project as used; true only when it was ready. */
  use(projectId: string, suggestionId: string): boolean {
    const result = this.db.prepare("UPDATE hub_suggestions SET state = 'used', decided_at = ? WHERE id = ? AND project_id = ? AND state = 'ready'")
      .run(this.stamp(), suggestionId, projectId);
    return Number(result.changes) === 1;
  }

  /** The project lead's review, or the person there, turned a ready idea down: it is no longer offered. */
  reject(projectId: string, suggestionId: string): void {
    this.db.prepare("UPDATE hub_suggestions SET state = 'replaced', decided_at = ? WHERE id = ? AND project_id = ? AND state = 'ready'").run(this.stamp(), suggestionId, projectId);
  }

  /** Refresh: the pool's ready ideas become replaced. Returns how many. */
  replaceReady(key: PoolKey): number {
    const result = this.db.prepare("UPDATE hub_suggestions SET state = 'replaced', decided_at = ? WHERE project_id = ? AND agent_id = ? AND locale = ? AND state = 'ready'")
      .run(this.stamp(), key.projectId, key.agentId, key.locale);
    return Number(result.changes);
  }

  pool(key: PoolKey): PoolState | null {
    const row = this.db.prepare('SELECT made_at, head_sha, overview_version, brief_version, fingerprint, failures, retry_at, bypassed, error, provider_error FROM hub_suggestion_pools WHERE project_id = ? AND agent_id = ? AND locale = ?')
      .get(key.projectId, key.agentId, key.locale) as PoolRow | undefined;
    if (!row) return null;
    return {
      madeAt: row.made_at,
      headSha: row.head_sha,
      overviewVersion: row.overview_version,
      briefVersion: row.brief_version,
      fingerprint: row.fingerprint,
      failures: row.failures,
      retryAt: row.retry_at,
      bypassed: row.bypassed === 1,
      error: row.error === 'provider_unavailable' ? row.provider_error ?? row.error : row.error,
    };
  }

  /** Making a batch failed: one more failure, to be retried at `retryAt`. Returns the new count. */
  poolFailed(key: PoolKey, retryAt: string, error: SuggestionError = 'generation_failed'): number {
    const row = this.db.prepare(`
      INSERT INTO hub_suggestion_pools (project_id, agent_id, locale, failures, retry_at, error, provider_error) VALUES (?, ?, ?, 1, ?, ?, ?)
      ON CONFLICT(project_id, agent_id, locale) DO UPDATE SET failures = failures + 1, retry_at = excluded.retry_at, error = excluded.error, provider_error = excluded.provider_error
      RETURNING failures
    `).get(key.projectId, key.agentId, key.locale, retryAt, isProviderSuggestionError(error) ? 'provider_unavailable' : error, isProviderSuggestionError(error) ? error : null) as { failures: number };
    return row.failures;
  }

  /** A manual retry failed during back-off: update its reason without moving the next retry. */
  setError(key: PoolKey, error: SuggestionError): void {
    this.db.prepare('UPDATE hub_suggestion_pools SET error = ?, provider_error = ? WHERE project_id = ? AND agent_id = ? AND locale = ?')
      .run(isProviderSuggestionError(error) ? 'provider_unavailable' : error, isProviderSuggestionError(error) ? error : null, key.projectId, key.agentId, key.locale);
  }

  /** An open skipped the back-off of the pool's failure streak; it does so once per streak. */
  setBypassed(key: PoolKey): void {
    this.db.prepare('UPDATE hub_suggestion_pools SET bypassed = 1 WHERE project_id = ? AND agent_id = ? AND locale = ?')
      .run(key.projectId, key.agentId, key.locale);
  }

  /** Every pool of the project is out of date; the ideas in them stay ready until a batch replaces them. */
  markProjectOutOfDate(projectId: string): void {
    this.db.prepare('UPDATE hub_suggestion_pools SET made_at = NULL WHERE project_id = ?').run(projectId);
  }

  /** The project's hub state; the zero state when nothing was recorded yet. */
  project(projectId: string): ProjectHubState {
    const row = this.db.prepare('SELECT opened_at, locale, scanned_sha, scanned_at, scan_failures, scan_retry_at FROM hub_projects WHERE project_id = ?')
      .get(projectId) as ProjectRow | undefined;
    if (!row) return { openedAt: null, locale: null, scannedSha: null, scannedAt: null, scanFailures: 0, scanRetryAt: null };
    return {
      openedAt: row.opened_at,
      locale: row.locale,
      scannedSha: row.scanned_sha,
      scannedAt: row.scanned_at,
      scanFailures: row.scan_failures,
      scanRetryAt: row.scan_retry_at,
    };
  }

  /** The hub of the project was opened now, in this language. */
  opened(projectId: string, locale: Locale): void {
    this.db.prepare(`
      INSERT INTO hub_projects (project_id, opened_at, locale) VALUES (?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET opened_at = excluded.opened_at, locale = excluded.locale
    `).run(projectId, this.stamp(), locale);
  }

  /** The overview scan of the project finished at this commit; its failure streak is over. */
  scanned(projectId: string, sha: string | null): void {
    this.db.prepare(`
      INSERT INTO hub_projects (project_id, scanned_sha, scanned_at) VALUES (?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET scanned_sha = excluded.scanned_sha, scanned_at = excluded.scanned_at, scan_failures = 0, scan_retry_at = NULL
    `).run(projectId, sha, this.stamp());
  }

  /** The overview scan failed: one more failure, to be retried at `retryAt`. Returns the new count. */
  scanFailed(projectId: string, retryAt: string): number {
    const row = this.db.prepare(`
      INSERT INTO hub_projects (project_id, scan_failures, scan_retry_at) VALUES (?, 1, ?)
      ON CONFLICT(project_id) DO UPDATE SET scan_failures = scan_failures + 1, scan_retry_at = excluded.scan_retry_at
      RETURNING scan_failures
    `).get(projectId, retryAt) as { scan_failures: number };
    return row.scan_failures;
  }

  /** Projects whose hub was opened since `sinceIso`, newest first, with the language of that open. */
  recentlyOpened(sinceIso: string): Array<{ projectId: string; locale: Locale }> {
    const rows = this.db.prepare('SELECT project_id, locale FROM hub_projects WHERE opened_at >= ? AND locale IS NOT NULL ORDER BY opened_at DESC')
      .all(sinceIso) as Array<{ project_id: string; locale: Locale }>;
    return rows.map((row) => ({ projectId: row.project_id, locale: row.locale }));
  }
}

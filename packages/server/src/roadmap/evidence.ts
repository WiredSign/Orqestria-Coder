/**
 * What proves the Roadmap's criteria (Roadmap design §7, migration 0046_roadmap_evidence): the checks
 * agents wrote, one current batch per criterion, and the verifications. A verification names the criterion
 * version it proved, so an edited criterion stops counting (C9); only the runtime and the person write
 * them (C10, C14). Evidence is not the plan: recording it leaves the plan's version alone, so a check
 * run never makes the person's edit or an AI proposal out of date.
 */
import { randomUUID } from 'node:crypto';
import { m } from '@orqestria/i18n';
import { now, transaction, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import type { RoadmapStore } from './store.ts';
import { RoadmapFreshness } from './freshness.ts';
import type { BrowserStep, CheckDef, EvidenceKind, RoadmapCheck, RoadmapVerification, VerificationEvidence, VerificationStage } from './types.ts';

interface CheckRow { id: string; project_id: string; criterion_id: string; criterion_version: number; kind: string; definition: string; written_by: string; work_item_id: string | null; scope: VerificationStage; source_run_id: string | null; source_commit: string | null; integration_id: string | null; superseded_at: string | null; created_at: string }
interface VerificationRow { id: string; project_id: string; criterion_id: string; criterion_version: number; check_id: string | null; kind: EvidenceKind; result: 'passed' | 'failed'; stage: VerificationStage; evidence: string; by: string; created_at: string; invalidated_at: string | null }
interface RecipeRow { project_id: string; create_command: string; login_steps: string; before_start: number; roles: string | null; written_by: string; version: number; updated_at: string; last_error: string | null }

/**
 * How a check run makes a test user and logs in (design §7.5): an argv and steps where `{{email}}` and `{{password}}`
 * stand for this run's values. `beforeStart`: the argv prints the settings that hold the sign-in, before the app starts.
 */
export interface LoginRecipe { createCommand: string[]; loginSteps: BrowserStep[]; beforeStart?: true; roles?: string[]; writtenBy: string; version: number; lastError: string | null }

/** Runtime-owned snapshot taken before the author sees the criteria; never supplied by the model. */
export interface CheckAuthorship { criterionVersions: Record<string, number>; runId?: string; commit?: string }
interface VerificationInput { criterionId: string; checkId: string | null; kind: EvidenceKind; result: 'passed' | 'failed'; stage: VerificationStage; evidence: VerificationEvidence; by: string }

export class RoadmapEvidence {
  readonly freshness: RoadmapFreshness;
  private readonly db: Db;
  private readonly events: EventStore;
  private readonly roadmap: RoadmapStore;

  constructor(db: Db, events: EventStore, roadmap: RoadmapStore) {
    this.db = db;
    this.events = events;
    this.roadmap = roadmap;
    this.freshness = new RoadmapFreshness(db, events);
  }

  /** Live criteria's proof and invalidated history (for the changed marker), oldest first. */
  verifications(projectId: string): RoadmapVerification[] {
    this.freshness.observe(projectId);
    const rows = this.db.prepare(`
      SELECT v.* FROM roadmap_verifications v JOIN roadmap_criteria c ON c.id = v.criterion_id
      WHERE v.project_id = ? AND (v.invalidated_at IS NULL OR v.invalidated_reason IN ('source_changed', 'plan_changed')) AND c.archived_at IS NULL ORDER BY v.created_at, v.rowid
    `).all(projectId) as unknown as VerificationRow[];
    return rows.map(toVerification);
  }

  record(projectId: string, input: VerificationInput): RoadmapVerification | null {
    return this.recordBatch(projectId, [input])[0] ?? null;
  }

  /** Validate the snapshot before any receipt is written; settle freshness only after this batch. */
  recordBatch(projectId: string, inputs: VerificationInput[], tokens?: Record<string, string | null>): Array<RoadmapVerification | null> {
    const commit = inputs.some(input => input.stage === 'default') ? this.freshness.observe(projectId) : null;
    return transaction(this.db, () => {
      const versions = inputs.map(input => {
        const currentVersion = this.liveCriterionVersion(projectId, input.criterionId);
        // An archived part or a changed snapshot rejects its late result, not another criterion.
        if (currentVersion === null && input.checkId !== null) return null;
        const check = input.checkId === null ? undefined : this.db.prepare('SELECT * FROM roadmap_checks WHERE id = ? AND project_id = ? AND criterion_id = ?')
          .get(input.checkId, projectId, input.criterionId) as CheckRow | undefined;
        if (input.checkId !== null && !check) throw new DomainError('not_found', m.srv_roadmap_criterion_not_found(), { criterionId: input.criterionId });
        if (check && (check.criterion_version < 1 || (input.stage === 'default' && check.scope !== 'default')
          || (check.superseded_at !== null && check.criterion_version === currentVersion))) return null;
        if (input.stage === 'default' && (!commit || input.evidence.commit !== commit
          || (tokens && !this.freshness.matches(projectId, input.criterionId, tokens[input.criterionId] ?? null)))) return null;
        return check?.criterion_version ?? this.criterionVersion(projectId, input.criterionId);
      });
      const rejected = new Set(inputs.filter((_, index) => versions[index] === null).map(input => input.criterionId));
      const recorded = inputs.map((input, index) => {
        if (rejected.has(input.criterionId)) return null;
        const id = randomUUID();
        this.db.prepare('INSERT INTO roadmap_verifications (id, project_id, criterion_id, criterion_version, check_id, kind, result, stage, evidence, by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, projectId, input.criterionId, versions[index]!, input.checkId, input.kind, input.result, input.stage, JSON.stringify(input.evidence), input.by, now());
        this.events.append({ projectId, type: 'roadmap.verification_recorded', payload: { verificationId: id, criterionId: input.criterionId, kind: input.kind, result: input.result, stage: input.stage }, actor: input.by });
        return toVerification(this.db.prepare('SELECT * FROM roadmap_verifications WHERE id = ?').get(id) as unknown as VerificationRow);
      });
      const defaults = recorded.filter((entry): entry is RoadmapVerification => entry !== null && entry.stage === 'default');
      for (const criterionId of new Set(defaults.map(entry => entry.criterionId))) {
        const own = defaults.filter(entry => entry.criterionId === criterionId);
        const version = own[0]!.criterionVersion;
        const checked = new Set(own.filter(entry => entry.criterionVersion === version).map(entry => entry.checkId));
        const current = this.currentChecks(projectId, [criterionId]);
        if (commit && (checked.has(null) || current.every(check => check.criterionVersion === version && checked.has(check.id)))) {
          this.freshness.complete(projectId, criterionId, version, commit);
        }
      }
      return recorded;
    });
  }

  /** "Kipróbáltam, működik" (design §7.4): the person stands behind every committed criterion under the part, at its current version. */
  confirm(projectId: string, itemId: string, expectedVersion: number, actor: string): { confirmed: number } {
    const commit = this.freshness.observe(projectId);
    return transaction(this.db, () => {
      this.roadmap.item(projectId, itemId);
      const version = this.roadmap.plan(projectId).version;
      if (version !== expectedVersion) throw new DomainError('version_conflict', m.srv_roadmap_version_conflict({ current: version, expected: expectedVersion }), { currentVersion: version });
      const items = this.roadmap.items(projectId);
      const under = new Set<string>([itemId]);
      for (const item of items) if (item.parentId && under.has(item.parentId)) under.add(item.id);
      // items() is parent first: an idea keeps its entire branch outside the release, including
      // locally committed descendants. Match the count shown in the confirmation dialog.
      const inRelease = new Set<string>();
      for (const item of items) if (item.committed && (item.parentId === null || inRelease.has(item.parentId))) inRelease.add(item.id);
      const committed = new Set(items.filter((i) => under.has(i.id) && inRelease.has(i.id)).map((i) => i.id));
      const criteria = this.roadmap.criteria(projectId).filter((c) => committed.has(c.itemId));
      if (!criteria.length) throw new DomainError('validation_error', m.srv_roadmap_nothing_to_confirm());
      if (!commit) throw new DomainError('validation_error', m.srv_roadmap_check_code_changed());
      const at = now();
      const insert = this.db.prepare("INSERT INTO roadmap_verifications (id, project_id, criterion_id, criterion_version, check_id, kind, result, stage, evidence, by, created_at) VALUES (?, ?, ?, ?, NULL, 'person', 'passed', 'default', ?, ?, ?)");
      for (const c of criteria) {
        insert.run(randomUUID(), projectId, c.id, c.version, JSON.stringify({ commit }), actor, at);
        this.freshness.complete(projectId, c.id, c.version, commit);
      }
      this.events.append({ projectId, type: 'roadmap.confirmed', payload: { itemId, criterionIds: criteria.map((c) => c.id) }, actor });
      return { confirmed: criteria.length };
    });
  }

  /** A task's checks stay on its branch; only checks written for the default branch replace its current checks. */
  saveChecks(projectId: string, defs: CheckDef[], by: string, workItemId: string | null, authored: CheckAuthorship): RoadmapCheck[] {
    this.freshness.observe(projectId);
    return transaction(this.db, () => {
      const at = now();
      const ids: string[] = [];
      const replaced = new Set<string>();
      const scope = workItemId === null ? 'default' : 'branch';
      for (const def of defs) {
        const version = authored.criterionVersions[def.criterionId];
        if (!version || this.liveCriterionVersion(projectId, def.criterionId) !== version) continue;
        if (!replaced.has(def.criterionId)) {
          this.db.prepare("UPDATE roadmap_checks SET superseded_at = ? WHERE criterion_id = ? AND superseded_at IS NULL AND scope = ? AND (scope = 'default' OR work_item_id IS ?)")
            .run(at, def.criterionId, scope, workItemId);
          replaced.add(def.criterionId);
        }
        const id = randomUUID();
        this.db.prepare('INSERT INTO roadmap_checks (id, project_id, criterion_id, criterion_version, kind, definition, written_by, work_item_id, scope, source_run_id, source_commit, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, projectId, def.criterionId, version, def.kind, JSON.stringify(def), by, workItemId, scope, authored.runId ?? null, authored.commit ?? null, at);
        ids.push(id);
      }
      return ids.map((id) => toCheck(this.db.prepare('SELECT * FROM roadmap_checks WHERE id = ?').get(id) as unknown as CheckRow));
    });
  }

  /** Correct individual current default checks; unrelated peers keep their identity and evidence. */
  replaceChecks(projectId: string, corrections: Array<{ checkId: string; definition: CheckDef }>, by: string, authored: CheckAuthorship): Array<{ checkId: string; check: RoadmapCheck }> {
    this.freshness.observe(projectId);
    return transaction(this.db, () => {
      const current = new Map(this.currentChecks(projectId).map(check => [check.id, check]));
      const replaced: Array<{ checkId: string; check: RoadmapCheck }> = [];
      const at = now();
      for (const { checkId, definition } of corrections) {
        const previous = current.get(checkId);
        if (!previous || previous.criterionId !== definition.criterionId
          || previous.criterionVersion !== authored.criterionVersions[definition.criterionId]
          || corrections.filter(entry => entry.checkId === checkId).length !== 1) continue;
        const id = randomUUID();
        this.db.prepare('UPDATE roadmap_checks SET superseded_at = ? WHERE id = ?').run(at, checkId);
        this.db.prepare("INSERT INTO roadmap_checks (id, project_id, criterion_id, criterion_version, kind, definition, written_by, work_item_id, scope, source_run_id, source_commit, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'default', NULL, ?, ?)")
          .run(id, projectId, definition.criterionId, previous.criterionVersion, definition.kind, JSON.stringify(definition), by, authored.commit ?? null, at);
        replaced.push({ checkId, check: toCheck(this.db.prepare('SELECT * FROM roadmap_checks WHERE id = ?').get(id) as unknown as CheckRow) });
      }
      return replaced;
    });
  }

  /** The current checks of each live criterion (of `criterionIds` when given). */
  currentChecks(projectId: string, criterionIds?: string[], scope: VerificationStage | 'all' = 'default'): RoadmapCheck[] {
    const rows = this.db.prepare(`
      SELECT k.* FROM roadmap_checks k JOIN roadmap_criteria c ON c.id = k.criterion_id JOIN roadmap_items i ON i.id = c.item_id
      WHERE k.project_id = ? AND k.superseded_at IS NULL AND (? = 'all' OR k.scope = ?) AND k.criterion_version = c.version
        AND c.archived_at IS NULL AND i.archived_at IS NULL ORDER BY k.created_at, k.rowid
    `).all(projectId, scope, scope) as unknown as CheckRow[];
    const wanted = criterionIds ? new Set(criterionIds) : null;
    return rows.map(toCheck).filter((k) => !wanted || wanted.has(k.criterionId));
  }

  /** Every check in the task's current batches, at each criterion's live version. */
  checksOfWorkItem(projectId: string, workItemId: string): RoadmapCheck[] {
    const rows = this.db.prepare(`SELECT k.* FROM roadmap_checks k JOIN roadmap_criteria c ON c.id = k.criterion_id JOIN roadmap_items i ON i.id = c.item_id
      WHERE k.project_id = ? AND k.work_item_id = ? AND k.superseded_at IS NULL AND k.criterion_version = c.version
        AND c.archived_at IS NULL AND i.archived_at IS NULL ORDER BY k.created_at DESC, k.rowid DESC`).all(projectId, workItemId) as unknown as CheckRow[];
    return rows.map(toCheck);
  }

  /** Promote only the captured pending checks from the task's latest completed run, after its code was merged. */
  promoteChecks(projectId: string, checkIds: string[], integrationId: string): RoadmapCheck[] {
    return transaction(this.db, () => {
      const integration = this.db.prepare("SELECT rowid, work_item_id FROM integrations WHERE id = ? AND project_id = ? AND state = 'completed'").get(integrationId, projectId) as { rowid: number; work_item_id: string } | undefined;
      if (!integration) return [];
      const run = this.db.prepare('SELECT id, state FROM runs WHERE project_id = ? AND work_item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(projectId, integration.work_item_id) as { id: string; state: string } | undefined;
      if (!run || run.state !== 'completed') return [];
      const at = now();
      const out: RoadmapCheck[] = [];
      for (const id of checkIds) {
        const check = this.db.prepare("SELECT * FROM roadmap_checks WHERE id = ? AND project_id = ? AND work_item_id = ? AND source_run_id = ? AND superseded_at IS NULL")
          .get(id, projectId, integration.work_item_id, run.id) as CheckRow | undefined;
        if (!check || this.liveCriterionVersion(projectId, check.criterion_id) !== check.criterion_version) continue;
        if (check.scope === 'default') {
          if (check.integration_id === integrationId) out.push(toCheck(check));
          continue;
        }
        // Integrations are recorded after the merge under the project's lock. A delayed callback
        // may still prove a different criterion, but cannot replace this criterion's newer merge.
        const newer = this.db.prepare("SELECT 1 FROM roadmap_checks k JOIN integrations i ON i.id = k.integration_id WHERE k.criterion_id = ? AND k.scope = 'default' AND k.superseded_at IS NULL AND i.rowid > ?")
          .get(check.criterion_id, integration.rowid);
        if (newer) continue;
        this.db.prepare("UPDATE roadmap_checks SET superseded_at = ? WHERE criterion_id = ? AND scope = 'default' AND superseded_at IS NULL AND integration_id IS NOT ?")
          .run(at, check.criterion_id, integrationId);
        this.db.prepare("UPDATE roadmap_checks SET scope = 'default', integration_id = ? WHERE id = ?").run(integrationId, check.id);
        out.push(toCheck({ ...check, scope: 'default' }));
      }
      return out;
    });
  }

  loginRecipe(projectId: string): LoginRecipe | null {
    const row = this.db.prepare('SELECT * FROM roadmap_login_recipes WHERE project_id = ?').get(projectId) as RecipeRow | undefined;
    return row ? { createCommand: JSON.parse(row.create_command) as string[], loginSteps: JSON.parse(row.login_steps) as BrowserStep[], ...(row.before_start ? { beforeStart: true as const } : {}), ...(row.roles ? { roles: JSON.parse(row.roles) as string[] } : {}), writtenBy: row.written_by, version: row.version, lastError: row.last_error } : null;
  }

  saveLoginRecipe(projectId: string, recipe: { createCommand: string[]; loginSteps: BrowserStep[]; beforeStart?: true; roles?: string[] }, by: string): LoginRecipe {
    this.db.prepare(`
      INSERT INTO roadmap_login_recipes (project_id, create_command, login_steps, before_start, roles, written_by, version, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT (project_id) DO UPDATE SET create_command = excluded.create_command, login_steps = excluded.login_steps, before_start = excluded.before_start,
        roles = excluded.roles, written_by = excluded.written_by, version = version + 1, updated_at = excluded.updated_at, last_error = NULL
    `).run(projectId, JSON.stringify(recipe.createCommand), JSON.stringify(recipe.loginSteps), recipe.beforeStart ? 1 : 0, recipe.roles?.length ? JSON.stringify(recipe.roles) : null, by, now());
    return this.loginRecipe(projectId)!;
  }

  loginFailed(projectId: string, error: string): void {
    this.db.prepare('UPDATE roadmap_login_recipes SET last_error = ?, updated_at = ? WHERE project_id = ?').run(error.slice(0, 2000), now(), projectId);
  }

  /** A live criterion of a live part of this project: its version; anything else is not found. */
  private criterionVersion(projectId: string, criterionId: string): number {
    const version = this.liveCriterionVersion(projectId, criterionId);
    if (version === null) throw new DomainError('not_found', m.srv_roadmap_criterion_not_found(), { criterionId });
    return version;
  }

  private liveCriterionVersion(projectId: string, criterionId: string): number | null {
    const row = this.db.prepare(`
      SELECT c.version FROM roadmap_criteria c JOIN roadmap_items i ON i.id = c.item_id
      WHERE c.id = ? AND c.project_id = ? AND c.archived_at IS NULL AND i.archived_at IS NULL
    `).get(criterionId, projectId) as { version: number } | undefined;
    return row?.version ?? null;
  }
}

function toCheck(row: CheckRow): RoadmapCheck {
  return { id: row.id, projectId: row.project_id, criterionId: row.criterion_id, criterionVersion: row.criterion_version, definition: JSON.parse(row.definition) as CheckDef, writtenBy: row.written_by, workItemId: row.work_item_id, scope: row.scope, sourceRunId: row.source_run_id, sourceCommit: row.source_commit, createdAt: row.created_at };
}

function toVerification(row: VerificationRow): RoadmapVerification {
  const evidence = JSON.parse(row.evidence) as Partial<VerificationEvidence>;
  return {
    id: row.id, projectId: row.project_id, criterionId: row.criterion_id, criterionVersion: row.criterion_version, checkId: row.check_id, kind: row.kind,
    result: row.result, stage: row.stage, by: row.by, createdAt: row.created_at,
    ...(row.invalidated_at ? { invalidatedAt: row.invalidated_at } : {}),
    evidence: { log: evidence.log ?? [], pictures: evidence.pictures ?? [], failedStep: evidence.failedStep ?? null, reason: evidence.reason ?? null, commit: evidence.commit ?? null, workItemId: evidence.workItemId ?? null, ...(evidence.execution ? { execution: evidence.execution } : {}), ...(evidence.reusedFrom ? { reusedFrom: evidence.reusedFrom } : {}) },
  };
}

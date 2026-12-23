/**
 * Storage of Publish: deployment targets, analyses, plans, approvals, standing rules, runs with their
 * steps, releases, and domain bindings. Plain rows with JSON text columns, mapped to the records of types.ts at the
 * boundary (JSON.parse / JSON.stringify), the same way launch/store.ts maps its rows.
 *
 * - No business rules and no events here: the store keeps what it is given. What the schema
 *   guards, it guards (one non-archived target per project, environment and component; one active
 *   run per target; one live release per target; one active binding per host and one primary binding
 *   per target; the state lists), and a breach throws the SQLite
 *   error, which `isUniqueViolation` (db.ts) tells apart.
 * - A lookup by id answers null when there is nothing. An update of an id that does not exist throws:
 *   the caller looked it up first, so that is its own bug, and the person-facing "not found" is
 *   the service's to say.
 * - A patch changes the fields it names: undefined leaves a field alone, null clears a nullable one.
 * - Records that arrive complete (plans, runs, steps, approvals, rules, releases) are written as they
 *   are: the service picks their ids and times. Targets, analyses and domain bindings get theirs here.
 */
import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { now, transaction, type Db } from '../db.ts';
import {
  ACTIVE_RUN_STATES,
  type DeploymentApproval,
  type DeploymentPlan,
  type DeploymentRelease,
  type DeploymentRule,
  type DeploymentRun,
  type DeploymentStep,
  type DeploymentTarget,
  type DomainBinding,
  type Environment,
  type Json,
  type PlanKind,
  type PlanState,
  type RunState,
  type SanitizedError,
  type WizardDraft,
} from './types.ts';

export type AnalysisState = 'running' | 'done' | 'failed';

/**
 * What a commit looks like to a host. `result` is the analysis itself, null while it runs; after it
 * failed, null, or `{ reason }` for a start that was refused (then `commitSha` is empty, Ruling 99 M1).
 */
export interface AnalysisRecord {
  id: string;
  projectId: string;
  commitSha: string;
  state: AnalysisState;
  result: Json | null;
  createdAt: string;
  updatedAt: string;
}

export type NewAnalysis = Pick<AnalysisRecord, 'projectId' | 'commitSha' | 'state' | 'result'>;

/** A target starts as a draft with nothing set; `component` is 'app' unless it says otherwise. */
export type NewTarget = Pick<DeploymentTarget, 'projectId' | 'environment' | 'provider'>
  & Partial<Omit<DeploymentTarget, 'id' | 'projectId' | 'environment' | 'provider' | 'createdAt' | 'updatedAt'>>;

/** Everything about a target that may change; where it sits (project, environment, component) may not. */
export type TargetPatch = Partial<Omit<DeploymentTarget, 'id' | 'projectId' | 'environment' | 'component' | 'createdAt' | 'updatedAt'>>;

export type RunPatch = Partial<Omit<DeploymentRun, 'id' | 'planId' | 'targetId' | 'startedAt'>>;

/**
 * A binding starts as not attached with nothing known (no facts, no wanted records, no check, no watch);
 * a name is what it needs: the project, the target, the host, the zone it lives in and its kind.
 * `host` and `zone` are stored as given: the service passes them ASCII, lower case, without a trailing dot.
 */
export type NewBinding = Pick<DomainBinding, 'projectId' | 'targetId' | 'host' | 'zone' | 'kind'>
  & Partial<Omit<DomainBinding, 'id' | 'projectId' | 'targetId' | 'host' | 'zone' | 'kind' | 'createdAt' | 'updatedAt'>>;

/**
 * Everything about a binding that may change; the name and where it sits (project, target, host) may not. The
 * zone and kind change only when detection finds them other than the binding was made with (the service's
 * rule: a zone that could not be asked then was a guess).
 */
export type BindingPatch = Partial<Omit<DomainBinding, 'id' | 'projectId' | 'targetId' | 'host' | 'createdAt' | 'updatedAt'>>;

export type StepPatch = Partial<Pick<DeploymentStep,
  'state' | 'attempt' | 'idempotencyKey' | 'providerOperationId' | 'operationAttempt' | 'checkpoint' | 'error' | 'startedAt' | 'finishedAt'>>;

export function emptyWizard(): WizardDraft {
  return { version: 1, answers: {}, history: [], current: null };
}

interface AnalysisRow {
  id: string;
  project_id: string;
  commit_sha: string;
  state: AnalysisState;
  result: string | null;
  created_at: string;
  updated_at: string;
}

interface TargetRow {
  id: string;
  project_id: string;
  environment: DeploymentTarget['environment'];
  component: string;
  provider: DeploymentTarget['provider'];
  state: DeploymentTarget['state'];
  account_ref: string;
  remote_resource_id: string | null;
  region: string | null;
  configuration: string;
  secret_refs: string;
  capability_snapshot: string;
  wizard: string;
  analysis_id: string | null;
  created_at: string;
  updated_at: string;
}

interface PlanRow {
  id: string;
  target_id: string;
  kind: DeploymentPlan['kind'];
  source_revision: string;
  artifact_hash: string;
  steps: string;
  resource_diff: string;
  dns_diff: string;
  quote_refs: string;
  migration_plan: string | null;
  rollback_plan: string;
  cost: string;
  risks: string;
  plan_hash: string;
  state: PlanState;
  expires_at: string;
  created_at: string;
}

/** The plan's `risks` column: what could go wrong, as the plan states it. */
interface Risks {
  downtime: DeploymentPlan['downtime'];
  warnings: DeploymentPlan['warnings'];
  blockers: DeploymentPlan['blockers'];
}

interface ApprovalRow {
  id: string;
  plan_id: string;
  plan_hash: string;
  actor: string;
  scope: DeploymentApproval['scope'];
  rule_id: string | null;
  approved_at: string;
  expires_at: string;
}

interface RuleRow {
  id: string;
  project_id: string;
  target_id: string;
  environment: Environment;
  allowed: string;
  cost_limit: string;
  require_test_first: number;
  created_by: string;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

interface RunRow {
  id: string;
  plan_id: string;
  target_id: string;
  state: RunState;
  current_step: string | null;
  provider_operation_ids: string;
  previous_release_id: string | null;
  release_id: string | null;
  verification: string;
  left_behind: string;
  notices: string;
  started_at: string;
  finished_at: string | null;
}

interface StepRow {
  run_id: string;
  key: string;
  position: number;
  kind: DeploymentStep['kind'];
  effect: DeploymentStep['effect'];
  retry: DeploymentStep['retry'];
  abortable: number;
  input: string;
  state: DeploymentStep['state'];
  attempt: number;
  idempotency_key: string | null;
  provider_operation_id: string | null;
  operation_attempt: number | null;
  checkpoint: string;
  sanitized_error: string | null;
  started_at: string | null;
  finished_at: string | null;
}

interface ReleaseRow {
  id: string;
  target_id: string;
  run_id: string;
  revision: string;
  provider_release_id: string | null;
  url: string | null;
  state: DeploymentRelease['state'];
  created_at: string;
}

interface BindingRow {
  id: string;
  project_id: string;
  target_id: string;
  host: string;
  zone: string;
  kind: DomainBinding['kind'];
  www_mode: DomainBinding['wwwMode'];
  is_primary: number;
  facts: string | null;
  wanted: string;
  ownership: string | null;
  attach_state: DomainBinding['attachState'];
  dns_state: DomainBinding['dnsState'];
  tls_state: DomainBinding['tlsState'];
  last_check: string | null;
  last_checked_at: string | null;
  next_check_at: string | null;
  watching_since: string | null;
  detached_at: string | null;
  created_at: string;
  updated_at: string;
}

const dump = (value: unknown): string => JSON.stringify(value);
const load = <T>(text: string): T => JSON.parse(text) as T;
const dumpOrNull = (value: unknown): string | null => (value === null ? null : JSON.stringify(value));
const loadOrNull = <T>(text: string | null): T | null => (text === null ? null : (JSON.parse(text) as T));

/** `undefined` stays undefined so a patch leaves the column alone. */
const dumpIf = (value: unknown): string | undefined => (value === undefined ? undefined : JSON.stringify(value));
const dumpOrNullIf = (value: unknown): string | null | undefined => (value === undefined ? undefined : dumpOrNull(value));
const flagIf = (value: boolean | undefined): number | undefined => (value === undefined ? undefined : value ? 1 : 0);

function missing(what: string, id: string): Error {
  return new Error(`${what} ${id} does not exist`); // i18n-ignore: a caller's bug, never shown to a person
}

const ACTIVE_PLACEHOLDERS = ACTIVE_RUN_STATES.map(() => '?').join(', ');

export class PublishStore {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /** Sets the named columns of the rows `where` picks; a column whose value is undefined is left out. */
  private patch(table: string, where: string, whereArgs: SQLInputValue[], fields: Array<[column: string, value: SQLInputValue | undefined]>): void {
    const set = fields.filter((field): field is [string, SQLInputValue] => field[1] !== undefined);
    if (!set.length) return;
    this.db
      .prepare(`UPDATE ${table} SET ${set.map(([column]) => `${column} = ?`).join(', ')} WHERE ${where}`)
      .run(...set.map(([, value]) => value), ...whereArgs);
  }

  // Targets

  /** A second non-archived target for the same project, environment and component throws the unique-index violation. */
  createTarget(input: NewTarget): DeploymentTarget {
    const id = randomUUID();
    const at = now();
    this.db
      .prepare(`
        INSERT INTO deployment_targets (id, project_id, environment, component, provider, state, account_ref, remote_resource_id, region,
          configuration, secret_refs, capability_snapshot, wizard, analysis_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id, input.projectId, input.environment, input.component ?? 'app', input.provider, input.state ?? 'draft', dump(input.accountRef ?? null),
        input.remoteResourceId ?? null, input.region ?? null, dump(input.configuration ?? {}), dump(input.secretRefs ?? {}),
        dump(input.capabilitySnapshot ?? null), dump(input.wizard ?? emptyWizard()), input.analysisId ?? null, at, at,
      );
    return this.target(id)!;
  }

  target(id: string): DeploymentTarget | null {
    const row = this.db.prepare('SELECT * FROM deployment_targets WHERE id = ?').get(id) as TargetRow | undefined;
    return row ? toTarget(row) : null;
  }

  /** The target that holds the slot: the one that is not archived. */
  targetFor(projectId: string, environment: Environment, component: string): DeploymentTarget | null {
    const row = this.db
      .prepare("SELECT * FROM deployment_targets WHERE project_id = ? AND environment = ? AND component = ? AND state != 'archived'")
      .get(projectId, environment, component) as TargetRow | undefined;
    return row ? toTarget(row) : null;
  }

  /** Every target of the project, archived ones too, oldest first. */
  targetsOf(projectId: string): DeploymentTarget[] {
    const rows = this.db
      .prepare('SELECT * FROM deployment_targets WHERE project_id = ? ORDER BY created_at, rowid')
      .all(projectId) as unknown as TargetRow[];
    return rows.map(toTarget);
  }

  updateTarget(id: string, patch: TargetPatch): DeploymentTarget {
    return transaction(this.db, () => {
      if (!this.target(id)) throw missing('deployment target', id);
      this.patch('deployment_targets', 'id = ?', [id], [
        ['provider', patch.provider],
        ['state', patch.state],
        ['account_ref', dumpIf(patch.accountRef)],
        ['remote_resource_id', patch.remoteResourceId],
        ['region', patch.region],
        ['configuration', dumpIf(patch.configuration)],
        ['secret_refs', dumpIf(patch.secretRefs)],
        ['capability_snapshot', dumpIf(patch.capabilitySnapshot)],
        ['wizard', dumpIf(patch.wizard)],
        ['analysis_id', patch.analysisId],
        ['updated_at', now()],
      ]);
      return this.target(id)!;
    });
  }

  // Analyses

  /** One analysis per project and commit: saving again for the same commit replaces its state and result. */
  saveAnalysis(input: NewAnalysis): AnalysisRecord {
    return transaction(this.db, () => {
      const at = now();
      this.db
        .prepare(`
          INSERT INTO deployment_analyses (id, project_id, commit_sha, state, result, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(project_id, commit_sha) DO UPDATE SET state = excluded.state, result = excluded.result, updated_at = excluded.updated_at
        `)
        .run(randomUUID(), input.projectId, input.commitSha, input.state, dumpOrNull(input.result), at, at);
      return this.analysisFor(input.projectId, input.commitSha)!;
    });
  }

  analysis(id: string): AnalysisRecord | null {
    const row = this.db.prepare('SELECT * FROM deployment_analyses WHERE id = ?').get(id) as AnalysisRow | undefined;
    return row ? toAnalysis(row) : null;
  }

  analysisFor(projectId: string, commitSha: string): AnalysisRecord | null {
    const row = this.db
      .prepare('SELECT * FROM deployment_analyses WHERE project_id = ? AND commit_sha = ?')
      .get(projectId, commitSha) as AnalysisRow | undefined;
    return row ? toAnalysis(row) : null;
  }

  // Plans

  insertPlan(plan: DeploymentPlan): void {
    const risks: Risks = { downtime: plan.downtime, warnings: plan.warnings, blockers: plan.blockers };
    this.db
      .prepare(`
        INSERT INTO deployment_plans (id, target_id, kind, source_revision, artifact_hash, steps, resource_diff, dns_diff, quote_refs,
          migration_plan, rollback_plan, cost, risks, plan_hash, state, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        plan.id, plan.targetId, plan.kind, dump(plan.sourceRevision), plan.artifactHash, dump(plan.steps), dump(plan.resourceDiff),
        dump(plan.dnsDiff), dump(plan.quoteRefs), dumpOrNull(plan.migrationPlan), dump(plan.rollbackPlan), dump(plan.cost), dump(risks),
        plan.planHash, plan.state, plan.expiresAt, plan.createdAt,
      );
  }

  plan(id: string): DeploymentPlan | null {
    const row = this.db.prepare('SELECT * FROM deployment_plans WHERE id = ?').get(id) as PlanRow | undefined;
    return row ? toPlan(row) : null;
  }

  /** The plans of the target, newest first: all of them, or those in one of `states`. */
  plansFor(targetId: string, states: readonly PlanState[] = []): DeploymentPlan[] {
    const inStates = states.length ? ` AND state IN (${states.map(() => '?').join(', ')})` : '';
    const rows = this.db
      .prepare(`SELECT * FROM deployment_plans WHERE target_id = ?${inStates} ORDER BY created_at DESC, rowid DESC`)
      .all(targetId, ...states) as unknown as PlanRow[];
    return rows.map(toPlan);
  }

  setPlanState(id: string, state: PlanState): DeploymentPlan {
    return transaction(this.db, () => {
      if (!this.plan(id)) throw missing('deployment plan', id);
      this.patch('deployment_plans', 'id = ?', [id], [['state', state]]);
      return this.plan(id)!;
    });
  }

  // Approvals

  insertApproval(approval: DeploymentApproval): void {
    this.db
      .prepare('INSERT INTO deployment_approvals (id, plan_id, plan_hash, actor, scope, rule_id, approved_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(approval.id, approval.planId, approval.planHash, approval.actor, approval.scope, approval.ruleId, approval.approvedAt, approval.expiresAt);
  }

  /** In the order they were given. */
  approvalsFor(planId: string): DeploymentApproval[] {
    const rows = this.db
      .prepare('SELECT * FROM deployment_approvals WHERE plan_id = ? ORDER BY approved_at, rowid')
      .all(planId) as unknown as ApprovalRow[];
    return rows.map(toApproval);
  }

  // Rules

  insertRule(rule: DeploymentRule): void {
    this.db
      .prepare(`
        INSERT INTO deployment_rules (id, project_id, target_id, environment, allowed, cost_limit, require_test_first, created_by, expires_at, revoked_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        rule.id, rule.projectId, rule.targetId, rule.environment, dump(rule.allowed), dump(rule.costLimit), rule.requireTestFirst ? 1 : 0,
        rule.createdBy, rule.expiresAt, rule.revokedAt, now(),
      );
  }

  rule(id: string): DeploymentRule | null {
    const row = this.db.prepare('SELECT * FROM deployment_rules WHERE id = ?').get(id) as RuleRow | undefined;
    return row ? toRule(row) : null;
  }

  /** Every rule of the target, revoked and expired ones too (they say so), oldest first. */
  rulesFor(targetId: string): DeploymentRule[] {
    const rows = this.db
      .prepare('SELECT * FROM deployment_rules WHERE target_id = ? ORDER BY created_at, rowid')
      .all(targetId) as unknown as RuleRow[];
    return rows.map(toRule);
  }

  /** Records when the rule was revoked; a rule that is revoked already keeps its first time. */
  revokeRule(id: string, revokedAt: string): DeploymentRule {
    return transaction(this.db, () => {
      const row = this.db.prepare('SELECT * FROM deployment_rules WHERE id = ?').get(id) as RuleRow | undefined;
      if (!row) throw missing('deployment rule', id);
      this.db.prepare('UPDATE deployment_rules SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(revokedAt, id);
      return toRule(this.db.prepare('SELECT * FROM deployment_rules WHERE id = ?').get(id) as unknown as RuleRow);
    });
  }

  // Runs and their steps

  /** The run and its steps are written together. A second active run for the target throws the unique-index violation. */
  insertRun(run: DeploymentRun, steps: DeploymentStep[]): void {
    transaction(this.db, () => {
      this.db
        .prepare(`
          INSERT INTO deployment_runs (id, plan_id, target_id, state, current_step, provider_operation_ids, previous_release_id, release_id,
            verification, left_behind, notices, started_at, finished_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          run.id, run.planId, run.targetId, run.state, run.currentStep, dump(run.providerOperationIds), run.previousReleaseId, run.releaseId,
          dump(run.verification), dump(run.leftBehind), dump(run.notices), run.startedAt, run.finishedAt,
        );
      const insert = this.db.prepare(`
        INSERT INTO deployment_steps (run_id, key, position, kind, effect, retry, abortable, input, state, attempt, idempotency_key,
          provider_operation_id, operation_attempt, checkpoint, sanitized_error, started_at, finished_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const step of steps) {
        insert.run(
          step.runId, step.key, step.position, step.kind, step.effect, step.retry, step.abortable ? 1 : 0, dump(step.input), step.state,
          step.attempt, step.idempotencyKey, step.providerOperationId, step.operationAttempt, dump(step.checkpoint), dumpOrNull(step.error),
          step.startedAt, step.finishedAt,
        );
      }
    });
  }

  run(id: string): DeploymentRun | null {
    const row = this.db.prepare('SELECT * FROM deployment_runs WHERE id = ?').get(id) as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  /** An approved plan is consumed once; discover its run even after newer target operations. */
  runForPlan(planId: string): DeploymentRun | null {
    const row = this.db.prepare('SELECT * FROM deployment_runs WHERE plan_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(planId) as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  /**
   * The run that holds the target (one of ACTIVE_RUN_STATES), if any; with `kinds`, only a run of a plan of one
   * of them (a domain run holds the target too, but it is not its publish run).
   */
  activeRunFor(targetId: string, kinds?: readonly PlanKind[]): DeploymentRun | null {
    const of = ofKinds(kinds);
    const row = this.db
      .prepare(`SELECT r.* FROM deployment_runs r${of.join} WHERE r.target_id = ? AND r.state IN (${ACTIVE_PLACEHOLDERS})${of.where}`)
      .get(targetId, ...ACTIVE_RUN_STATES, ...of.values) as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  /** The run of the target that started last, in whatever state it is; with `kinds`, of a plan of one of them. */
  latestRun(targetId: string, kinds?: readonly PlanKind[]): DeploymentRun | null {
    const of = ofKinds(kinds);
    const row = this.db
      .prepare(`SELECT r.* FROM deployment_runs r${of.join} WHERE r.target_id = ?${of.where} ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`)
      .get(targetId, ...of.values) as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  /** Whether a step that changes something at the provider, of a run of this project, confirmed the resource: a preflight only finds one. */
  createdResource(target: Pick<DeploymentTarget, 'projectId' | 'provider'>, resourceId: string): boolean {
    return this.db.prepare(`
      SELECT 1 FROM deployment_steps s JOIN deployment_runs r ON r.id = s.run_id JOIN deployment_targets t ON t.id = r.target_id
      WHERE t.project_id = ? AND t.provider = ? AND s.state = 'succeeded' AND s.effect != 'none'
        AND json_extract(s.checkpoint, '$.remoteResourceId') = ? LIMIT 1
    `).get(target.projectId, target.provider, resourceId) !== undefined;
  }

  /** The run that last made the release live: the publish that made it, or a rollback that put it back later. */
  latestRunWithRelease(releaseId: string): DeploymentRun | null {
    const row = this.db
      .prepare('SELECT * FROM deployment_runs WHERE release_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1')
      .get(releaseId) as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  /** The runs in any of the states, oldest first (a restarted Orqestria looks for the ones it left unfinished). */
  runsIn(states: readonly RunState[]): DeploymentRun[] {
    if (!states.length) return [];
    const rows = this.db
      .prepare(`SELECT * FROM deployment_runs WHERE state IN (${states.map(() => '?').join(', ')}) ORDER BY started_at, rowid`)
      .all(...states) as unknown as RunRow[];
    return rows.map(toRun);
  }

  /** Moving a run into an active state while another run of the target is active throws the unique-index violation. */
  updateRun(id: string, patch: RunPatch): DeploymentRun {
    return transaction(this.db, () => {
      if (!this.run(id)) throw missing('deployment run', id);
      this.patch('deployment_runs', 'id = ?', [id], [
        ['state', patch.state],
        ['current_step', patch.currentStep],
        ['provider_operation_ids', dumpIf(patch.providerOperationIds)],
        ['previous_release_id', patch.previousReleaseId],
        ['release_id', patch.releaseId],
        ['verification', dumpIf(patch.verification)],
        ['left_behind', dumpIf(patch.leftBehind)],
        ['notices', dumpIf(patch.notices)],
        ['finished_at', patch.finishedAt],
      ]);
      return this.run(id)!;
    });
  }

  /** In the order the plan put them. */
  steps(runId: string): DeploymentStep[] {
    const rows = this.db.prepare('SELECT * FROM deployment_steps WHERE run_id = ? ORDER BY position').all(runId) as unknown as StepRow[];
    return rows.map(toStep);
  }

  updateStep(runId: string, key: string, patch: StepPatch): DeploymentStep {
    return transaction(this.db, () => {
      const step = (): DeploymentStep | undefined => {
        const row = this.db.prepare('SELECT * FROM deployment_steps WHERE run_id = ? AND key = ?').get(runId, key) as StepRow | undefined;
        return row ? toStep(row) : undefined;
      };
      if (!step()) throw missing('deployment step', `${runId}/${key}`);
      this.patch('deployment_steps', 'run_id = ? AND key = ?', [runId, key], [
        ['state', patch.state],
        ['attempt', patch.attempt],
        ['idempotency_key', patch.idempotencyKey],
        ['provider_operation_id', patch.providerOperationId],
        ['operation_attempt', patch.operationAttempt],
        ['checkpoint', dumpIf(patch.checkpoint)],
        ['sanitized_error', dumpOrNullIf(patch.error)],
        ['started_at', patch.startedAt],
        ['finished_at', patch.finishedAt],
      ]);
      return step()!;
    });
  }

  /**
   * The process group of the CLI a step started last, and when (the wall clock at its spawn). The
   * CLI has a group of its own, so it can outlive a stopped Orqestria; recovery stops it first.
   */
  recordProcess(runId: string, key: string, pgid: number, startedAt: string): void {
    const changed = this.db
      .prepare('UPDATE deployment_steps SET process_group = ?, process_started_at = ? WHERE run_id = ? AND key = ?')
      .run(pgid, startedAt, runId, key);
    if (changed.changes === 0) throw missing('deployment step', `${runId}/${key}`);
  }

  /** The process groups the run's steps recorded, in step order. */
  processes(runId: string): Array<{ key: string; pgid: number; startedAt: string }> {
    const rows = this.db
      .prepare('SELECT key, process_group, process_started_at FROM deployment_steps WHERE run_id = ? AND process_group IS NOT NULL ORDER BY position')
      .all(runId) as Array<{ key: string; process_group: number; process_started_at: string | null }>;
    return rows.map((row) => ({ key: row.key, pgid: row.process_group, startedAt: row.process_started_at ?? '' }));
  }

  // Releases

  /** A second live release for the target throws the unique-index violation. */
  insertRelease(release: DeploymentRelease): void {
    this.db
      .prepare('INSERT INTO deployment_releases (id, target_id, run_id, revision, provider_release_id, url, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(release.id, release.targetId, release.runId, release.revision, release.providerReleaseId, release.url, release.state, release.createdAt);
  }

  liveRelease(targetId: string): DeploymentRelease | null {
    const row = this.db
      .prepare("SELECT * FROM deployment_releases WHERE target_id = ? AND state = 'live'")
      .get(targetId) as ReleaseRow | undefined;
    return row ? toRelease(row) : null;
  }

  release(id: string): DeploymentRelease | null {
    const row = this.db.prepare('SELECT * FROM deployment_releases WHERE id = ?').get(id) as ReleaseRow | undefined;
    return row ? toRelease(row) : null;
  }

  /** Newest first. */
  releases(targetId: string): DeploymentRelease[] {
    const rows = this.db
      .prepare('SELECT * FROM deployment_releases WHERE target_id = ? ORDER BY created_at DESC, rowid DESC')
      .all(targetId) as unknown as ReleaseRow[];
    return rows.map(toRelease);
  }

  /** The address a release answers at, once a later step of its run gives it a stable one (the Test alias). */
  setReleaseUrl(id: string, url: string): DeploymentRelease {
    return transaction(this.db, () => {
      if (!this.release(id)) throw missing('deployment release', id);
      this.patch('deployment_releases', 'id = ?', [id], [['url', url]]);
      return this.release(id)!;
    });
  }

  /** Making a release live while another is live throws the unique-index violation: retire the old one first. */
  setReleaseState(id: string, state: DeploymentRelease['state']): DeploymentRelease {
    return transaction(this.db, () => {
      const read = (): DeploymentRelease | undefined => {
        const row = this.db.prepare('SELECT * FROM deployment_releases WHERE id = ?').get(id) as ReleaseRow | undefined;
        return row ? toRelease(row) : undefined;
      };
      if (!read()) throw missing('deployment release', id);
      this.patch('deployment_releases', 'id = ?', [id], [['state', state]]);
      return read()!;
    });
  }

  // Domain bindings

  /**
   * A second binding of a host that has an active one (not detached) throws the unique-index violation,
   * and so does a second primary binding of a target. A binding that is not primary, and one of a host
   * whose earlier binding was detached, are fine.
   */
  insertBinding(input: NewBinding): DomainBinding {
    const id = randomUUID();
    const at = now();
    this.db
      .prepare(`
        INSERT INTO domain_bindings (id, project_id, target_id, host, zone, kind, www_mode, is_primary, facts, wanted, ownership,
          attach_state, dns_state, tls_state, last_check, last_checked_at, next_check_at, watching_since, detached_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id, input.projectId, input.targetId, input.host, input.zone, input.kind, input.wwwMode ?? 'none', input.primary ? 1 : 0,
        dumpOrNull(input.facts ?? null), dump(input.wanted ?? []), dumpOrNull(input.ownership ?? null), input.attachState ?? 'not_attached',
        input.dnsState ?? 'unknown', input.tlsState ?? 'unknown', dumpOrNull(input.lastCheck ?? null), input.lastCheckedAt ?? null,
        input.nextCheckAt ?? null, input.watchingSince ?? null, input.detachedAt ?? null, at, at,
      );
    return this.binding(id)!;
  }

  binding(id: string): DomainBinding | null {
    const row = this.db.prepare('SELECT * FROM domain_bindings WHERE id = ?').get(id) as BindingRow | undefined;
    return row ? toBinding(row) : null;
  }

  /** Every binding of the target, detached ones too, oldest first. */
  bindingsFor(targetId: string): DomainBinding[] {
    const rows = this.db
      .prepare('SELECT * FROM domain_bindings WHERE target_id = ? ORDER BY created_at, rowid')
      .all(targetId) as unknown as BindingRow[];
    return rows.map(toBinding);
  }

  /** The active binding of the host (the one that is not detached), whichever target or project it belongs to. */
  bindingByHost(host: string): DomainBinding | null {
    const row = this.db
      .prepare('SELECT * FROM domain_bindings WHERE host = ? AND detached_at IS NULL')
      .get(host) as BindingRow | undefined;
    return row ? toBinding(row) : null;
  }

  /**
   * Moving a binding to primary while another binding of the target is primary, or putting a detached one back
   * to active while its host has an active binding, throws the unique-index violation. Always stamps `updatedAt`.
   */
  updateBinding(id: string, patch: BindingPatch): DomainBinding {
    return transaction(this.db, () => {
      if (!this.binding(id)) throw missing('domain binding', id);
      this.patch('domain_bindings', 'id = ?', [id], [
        ['zone', patch.zone],
        ['kind', patch.kind],
        ['www_mode', patch.wwwMode],
        ['is_primary', flagIf(patch.primary)],
        ['facts', dumpOrNullIf(patch.facts)],
        ['wanted', dumpIf(patch.wanted)],
        ['ownership', dumpOrNullIf(patch.ownership)],
        ['attach_state', patch.attachState],
        ['dns_state', patch.dnsState],
        ['tls_state', patch.tlsState],
        ['last_check', dumpOrNullIf(patch.lastCheck)],
        ['last_checked_at', patch.lastCheckedAt],
        ['next_check_at', patch.nextCheckAt],
        ['watching_since', patch.watchingSince],
        ['detached_at', patch.detachedAt],
        ['updated_at', now()],
      ]);
      return this.binding(id)!;
    });
  }

  /** The bindings that are not detached and have no facts yet, oldest first. */
  bindingsWithoutFacts(): DomainBinding[] {
    const rows = this.db
      .prepare('SELECT * FROM domain_bindings WHERE facts IS NULL AND detached_at IS NULL ORDER BY created_at, rowid')
      .all() as unknown as BindingRow[];
    return rows.map(toBinding);
  }

  /**
   * The bindings whose next check is due at `at` (an ISO time, `next_check_at <= at`), the one that waited longest
   * first. A binding with no next check (null) or a detached one is never due.
   */
  dueBindings(at: string): DomainBinding[] {
    const rows = this.db
      .prepare('SELECT * FROM domain_bindings WHERE next_check_at IS NOT NULL AND detached_at IS NULL AND next_check_at <= ? ORDER BY next_check_at, rowid')
      .all(at) as unknown as BindingRow[];
    return rows.map(toBinding);
  }
}

function toAnalysis(row: AnalysisRow): AnalysisRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    commitSha: row.commit_sha,
    state: row.state,
    result: loadOrNull<Json>(row.result),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toTarget(row: TargetRow): DeploymentTarget {
  return {
    id: row.id,
    projectId: row.project_id,
    environment: row.environment,
    component: row.component,
    provider: row.provider,
    state: row.state,
    accountRef: load<Json>(row.account_ref),
    remoteResourceId: row.remote_resource_id,
    region: row.region,
    configuration: load<Json>(row.configuration),
    secretRefs: load<Record<string, string>>(row.secret_refs),
    capabilitySnapshot: load<Json>(row.capability_snapshot),
    wizard: load<WizardDraft>(row.wizard),
    analysisId: row.analysis_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toPlan(row: PlanRow): DeploymentPlan {
  const risks = load<Risks>(row.risks);
  return {
    id: row.id,
    targetId: row.target_id,
    kind: row.kind,
    sourceRevision: load<DeploymentPlan['sourceRevision']>(row.source_revision),
    artifactHash: row.artifact_hash,
    steps: load<DeploymentPlan['steps']>(row.steps),
    resourceDiff: load<DeploymentPlan['resourceDiff']>(row.resource_diff),
    dnsDiff: load<DeploymentPlan['dnsDiff']>(row.dns_diff),
    cost: load<DeploymentPlan['cost']>(row.cost),
    quoteRefs: load<string[]>(row.quote_refs),
    migrationPlan: loadOrNull<NonNullable<DeploymentPlan['migrationPlan']>>(row.migration_plan),
    rollbackPlan: load<DeploymentPlan['rollbackPlan']>(row.rollback_plan),
    downtime: risks.downtime,
    warnings: risks.warnings,
    blockers: risks.blockers,
    planHash: row.plan_hash,
    state: row.state,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

function toApproval(row: ApprovalRow): DeploymentApproval {
  return {
    id: row.id,
    planId: row.plan_id,
    planHash: row.plan_hash,
    actor: row.actor,
    scope: row.scope,
    ruleId: row.rule_id,
    approvedAt: row.approved_at,
    expiresAt: row.expires_at,
  };
}

function toRule(row: RuleRow): DeploymentRule {
  return {
    id: row.id,
    projectId: row.project_id,
    targetId: row.target_id,
    environment: row.environment,
    allowed: load<DeploymentRule['allowed']>(row.allowed),
    costLimit: load<DeploymentRule['costLimit']>(row.cost_limit),
    requireTestFirst: row.require_test_first !== 0,
    createdBy: row.created_by,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  };
}

function toRun(row: RunRow): DeploymentRun {
  return {
    id: row.id,
    planId: row.plan_id,
    targetId: row.target_id,
    state: row.state,
    currentStep: row.current_step,
    providerOperationIds: load<Record<string, string>>(row.provider_operation_ids),
    previousReleaseId: row.previous_release_id,
    releaseId: row.release_id,
    verification: load<Json>(row.verification),
    leftBehind: load<DeploymentRun['leftBehind']>(row.left_behind),
    notices: load<DeploymentRun['notices']>(row.notices),
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function toStep(row: StepRow): DeploymentStep {
  return {
    runId: row.run_id,
    key: row.key,
    position: row.position,
    kind: row.kind,
    effect: row.effect,
    retry: row.retry,
    abortable: row.abortable !== 0,
    input: load<Json>(row.input),
    state: row.state,
    attempt: row.attempt,
    idempotencyKey: row.idempotency_key,
    providerOperationId: row.provider_operation_id,
    operationAttempt: row.operation_attempt,
    checkpoint: load<Json>(row.checkpoint),
    error: loadOrNull<SanitizedError>(row.sanitized_error),
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function toRelease(row: ReleaseRow): DeploymentRelease {
  return {
    id: row.id,
    targetId: row.target_id,
    runId: row.run_id,
    revision: row.revision,
    providerReleaseId: row.provider_release_id,
    url: row.url,
    state: row.state,
    createdAt: row.created_at,
  };
}

/** The join and condition that keep runs to plans of `kinds` (none: every run). */
function ofKinds(kinds: readonly PlanKind[] | undefined): { join: string; where: string; values: string[] } {
  if (!kinds) return { join: '', where: '', values: [] };
  if (kinds.length === 0) return { join: '', where: ' AND 0', values: [] };
  return { join: ' JOIN deployment_plans p ON p.id = r.plan_id', where: ` AND p.kind IN (${kinds.map(() => '?').join(', ')})`, values: [...kinds] };
}

function toBinding(row: BindingRow): DomainBinding {
  return {
    id: row.id,
    projectId: row.project_id,
    targetId: row.target_id,
    host: row.host,
    zone: row.zone,
    kind: row.kind,
    wwwMode: row.www_mode,
    primary: row.is_primary !== 0,
    facts: loadOrNull<NonNullable<DomainBinding['facts']>>(row.facts),
    wanted: load<DomainBinding['wanted']>(row.wanted),
    ownership: loadOrNull<NonNullable<DomainBinding['ownership']>>(row.ownership),
    attachState: row.attach_state,
    dnsState: row.dns_state,
    tlsState: row.tls_state,
    lastCheck: loadOrNull<Json>(row.last_check),
    lastCheckedAt: row.last_checked_at,
    nextCheckAt: row.next_check_at,
    watchingSince: row.watching_since,
    detachedAt: row.detached_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

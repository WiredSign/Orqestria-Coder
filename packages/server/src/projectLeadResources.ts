/** One dispatch receipt charges the originating ChatTask and its shared ProjectRun allowance. */
import { m } from '@orqestria/i18n';
import { now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import type { ProjectRun } from './projectRun.ts';
import type { WorkItem } from './workItems.ts';
import { requiredDynamicReviewers } from './workflow/reviews.ts';
import { rolesPerCriterion } from './workflow/evidence.ts';
import { resolveStep } from './workflow/steps.ts';
import type { PhaseId } from './workflow/templates.ts';
import type { ProviderMonitor } from './providerMonitor.ts';

export interface LeadBudget {
  version: 1;
  originalLimit: number;
  granted: number;
  spent: number;
  dispatchIds: string[];
}
export const newLeadBudget = (limit: number): LeadBudget => ({ version: 1, originalLimit: limit, granted: 0, spent: 0, dispatchIds: [] });

/** Absence is the legacy policy; invalid present accounting fails closed. */
export function readLeadBudget(raw: unknown): LeadBudget | null {
  if (raw === undefined) return null;
  const b = raw as LeadBudget | null;
  if (!b || b.version !== 1 || !Number.isSafeInteger(b.originalLimit) || b.originalLimit < 1
    || !Number.isSafeInteger(b.granted) || b.granted < 0 || !Number.isSafeInteger(b.spent) || b.spent < 0
    || !Array.isArray(b.dispatchIds) || b.dispatchIds.some(id => typeof id !== 'string' || !id)
    || new Set(b.dispatchIds).size !== b.dispatchIds.length || b.spent !== b.dispatchIds.length
    || !Number.isSafeInteger(b.originalLimit + b.granted) || b.spent > b.originalLimit + b.granted) {
    throw new DomainError('conflict', m.srv_project_lead_accounting_unavailable());
  }
  return b;
}
export function taskBudget(db: Db, taskId: string): LeadBudget | null {
  const row = db.prepare('SELECT settings FROM chat_tasks WHERE id = ?').get(taskId) as { settings: string } | undefined;
  if (!row) throw new DomainError('not_found', m.srv_work_task_not_found(), { taskId });
  const settings = JSON.parse(row.settings) as { leadBudget?: unknown; backlogCoordination?: unknown; leadScope?: unknown; projectRunId?: unknown };
  // Explicit Hub/Roadmap starts and Board episodes create accounting with their scope marker.
  // Losing it later is corruption; only records without these markers may use legacy policy.
  if ((settings.backlogCoordination !== undefined || settings.leadScope !== undefined || settings.projectRunId !== undefined) && settings.leadBudget === undefined) {
    throw new DomainError('conflict', m.srv_project_lead_accounting_unavailable());
  }
  return readLeadBudget(settings.leadBudget);
}
/** Children, reserve tasks and restarted runs all resolve to the original task in this project. */
export function leadTaskForWorkItem(db: Db, workItemId: string): string | null {
  const row = db.prepare(`WITH RECURSIVE ancestors(id, parent_id, project_id) AS (
    SELECT id, parent_id, project_id FROM work_items WHERE id = ?
    UNION SELECT w.id, w.parent_id, w.project_id FROM work_items w JOIN ancestors a ON a.parent_id = w.id AND a.project_id = w.project_id
  ) SELECT t.id FROM chat_tasks t JOIN ancestors a ON t.project_id = a.project_id
    WHERE EXISTS (SELECT 1 FROM json_each(t.work_item_ids) WHERE value = a.id)
      OR (t.project_id = a.project_id AND json_extract(t.settings, '$.dynamicRootItemId') = a.id)
    ORDER BY t.created_at DESC, t.rowid DESC LIMIT 1`).get(workItemId) as { id: string } | undefined;
  return row?.id ?? null;
}
/** Adopt old slice-close accounting once, retaining both settled charges and outstanding receipts.
 * This runs under the same write lock as admission, so readers and concurrent writers agree.
 */
export function reconcileProjectRunAccounting(db: Db, projectId: string): ProjectRun | null {
  return transaction(db, () => {
    const row = db.prepare('SELECT settings FROM projects WHERE id=?').get(projectId) as { settings: string } | undefined;
    const run = row && (JSON.parse(row.settings) as { projectRun?: ProjectRun }).projectRun;
    if (run === undefined || run === null) return null;
    if (typeof run !== 'object' || !run.id || !['active', 'stopped', 'done'].includes(run.status)
      || !Number.isFinite(Date.parse(run.deadline)) || !Number.isSafeInteger(run.budget) || run.budget < 1
      || !Number.isSafeInteger(run.spent) || run.spent < 0
      || (run.accountingVersion !== undefined && run.accountingVersion !== 1)) {
      throw new DomainError('conflict', m.srv_project_lead_accounting_unavailable());
    }
    if (run.accountingVersion === 1) return run;
    const tasks = db.prepare("SELECT id, settings FROM chat_tasks WHERE project_id=? AND json_extract(settings, '$.projectRunId')=?")
      .all(projectId, run.id) as Array<{ id: string; settings: string }>;
    let settled = 0, outstanding = 0;
    for (const task of tasks) {
      const budget = taskBudget(db, task.id);
      if (!budget) throw new DomainError('conflict', m.srv_project_lead_accounting_unavailable());
      if (JSON.parse(task.settings).projectRunCharged === true) settled += budget.spent;
      else outstanding += budget.spent;
    }
    const adopted: ProjectRun = { ...run, accountingVersion: 1, spent: Math.max(run.spent, settled) + outstanding };
    if (!Number.isSafeInteger(adopted.spent)) throw new DomainError('conflict', m.srv_project_lead_accounting_unavailable());
    db.prepare("UPDATE projects SET settings=json_set(settings, '$.projectRun', json(?)), updated_at=? WHERE id=?")
      .run(JSON.stringify(adopted), now(), projectId);
    return adopted;
  });
}

export function reserveLeadExecution(db: Db, taskId: string | null, dispatchId: string, protectedExecutions = 0, options: { fromRun?: boolean } = {}): 'reserved' | 'duplicate' | 'legacy' | 'exhausted' {
  if (!taskId) return 'legacy';
  return transaction(db, () => {
    const b = taskBudget(db, taskId);
    if (!b) return 'legacy';
    if (b.dispatchIds.includes(dispatchId)) return 'duplicate';
    if (!options.fromRun && b.spent + 1 + protectedExecutions > b.originalLimit + b.granted) return 'exhausted';
    const capacity = projectExecutionCapacity(db, taskId, protectedExecutions);
    if (capacity === false) return 'exhausted';
    if (capacity) {
      db.prepare("UPDATE projects SET settings=json_set(settings, '$.projectRun.spent', ?), updated_at=? WHERE id=?")
        .run(capacity.run.spent + 1, now(), capacity.projectId);
    }
    const spent = b.spent + 1;
    const granted = Math.max(b.granted, spent - b.originalLimit);
    db.prepare("UPDATE chat_tasks SET settings = json_set(settings, '$.leadBudget', json(?)), updated_at = ? WHERE id = ?")
      .run(JSON.stringify({ ...b, granted, spent, dispatchIds: [...b.dispatchIds, dispatchId] }), now(), taskId);
    return 'reserved';
  });
}

/** Renewal and dispatch share the same absolute ProjectRun boundary; renewal never enlarges it. */
export function projectExecutionAvailable(db: Db, taskId: string, protectedExecutions = 0): boolean {
  return projectExecutionCapacity(db, taskId, protectedExecutions) !== false;
}

function projectExecutionCapacity(db: Db, taskId: string, protectedExecutions: number): false | null | { projectId: string; run: ProjectRun } {
  const task = db.prepare('SELECT project_id, settings FROM chat_tasks WHERE id=?').get(taskId) as { project_id: string; settings: string };
  const runId = (JSON.parse(task.settings) as { projectRunId?: string }).projectRunId;
  if (runId === undefined) return null;
  const run = reconcileProjectRunAccounting(db, task.project_id);
  if (!run || run.id !== runId || run.status !== 'active' || Date.parse(run.deadline) <= Date.now()) return false;
  // Other slices can be waiting for a person while their independent checks still need funding.
  const siblings = db.prepare("SELECT id FROM chat_tasks WHERE project_id=? AND json_extract(settings, '$.projectRunId')=? AND id!=? AND status NOT IN ('done','failed','cancelled')")
    .all(task.project_id, run.id, taskId) as Array<{ id: string }>;
  const protectedSiblings = siblings.reduce((sum, sibling) => sum + completionReserve(db, sibling.id), 0);
  return run.spent + 1 + protectedExecutions + protectedSiblings > run.budget ? false : { projectId: task.project_id, run };
}
/** Only existing person decision handlers call this. A model has no tool for raising this ledger. */
export function grantLeadExecutions(db: Db, events: EventStore, taskId: string, more: number, actor: string): void {
  transaction(db, () => {
    if (!Number.isSafeInteger(more) || more < 1) throw new DomainError('validation_error', m.srv_project_lead_accounting_unavailable());
    const b = taskBudget(db, taskId);
    if (!b) return;
    const row = db.prepare('SELECT project_id, settings FROM chat_tasks WHERE id = ?').get(taskId) as { project_id: string; settings: string };
    // A human grant does not silently rewrite an already frozen Dynamic mandate.
    const settings = JSON.parse(row.settings) as { dynamicRootItemId?: string };
    if (settings.dynamicRootItemId && db.prepare('SELECT 1 FROM work_items WHERE id = ? AND dynamic_contract IS NOT NULL').get(settings.dynamicRootItemId)) throw new DomainError('conflict', m.srv_dynamic_core_frozen());
    raiseLeadExecutions(db, events, taskId, b, row.project_id, more, actor);
  });
}

/**
 * A person's restart: the runs left on the task's allowance become `size` again, a frozen Dynamic
 * mandate's included; the spent ones stay counted. The lead uses the same renewal after proven progress.
 */
export function restartLeadExecutions(db: Db, events: EventStore, taskId: string, size: number, actor: string): void {
  transaction(db, () => {
    const b = taskBudget(db, taskId);
    if (!b) return;
    const more = b.spent + size - (b.originalLimit + b.granted);
    if (more < 1) return;
    const row = db.prepare('SELECT project_id FROM chat_tasks WHERE id = ?').get(taskId) as { project_id: string };
    raiseLeadExecutions(db, events, taskId, b, row.project_id, more, actor);
  });
}

function raiseLeadExecutions(db: Db, events: EventStore, taskId: string, b: LeadBudget, projectId: string, more: number, actor: string): void {
  const next = { ...b, granted: b.granted + more };
  readLeadBudget(next);
  db.prepare("UPDATE chat_tasks SET settings = json_set(settings, '$.leadBudget', json(?)), updated_at = ? WHERE id = ?").run(JSON.stringify(next), now(), taskId);
  events.append({ projectId, type: 'chat.lead_budget_raised', payload: { taskId, from: b.originalLimit + b.granted, to: next.originalLimit + next.granted }, actor });
}

/** Funding belongs to the latest phase attempt, not to earlier rounds or expert consultations.
 * A requested revision needs a new round; a completed current phase needs no more model seats.
 */
function phaseFunding(db: Db, runId: string, phase: string): { complete: boolean; lead: boolean; reviewers: Set<string>; dynamicApproved: boolean } {
  const unfunded = { complete: false, lead: false, reviewers: new Set<string>(), dynamicApproved: false };
  const attempt = db.prepare('SELECT id,state,artifact_id,selection FROM phase_attempts WHERE run_id=? AND phase=? ORDER BY attempt DESC LIMIT 1')
    .get(runId, phase) as { id: string; state: string; artifact_id: string | null; selection: string } | undefined;
  if (!attempt || ['revision_requested', 'failed', 'cancelled'].includes(attempt.state)) return unfunded;
  const complete = ['approved', 'waiting_approval', 'transitioning', 'complete'].includes(attempt.state);
  const lead = Boolean(attempt.artifact_id || db.prepare(`SELECT 1 FROM executions WHERE attempt_id=? AND role='lead'
    AND state IN ('running','succeeded') AND step_key NOT LIKE '%:roadmap_classification%' AND step_key NOT LIKE '%:reuse_check%' LIMIT 1`).get(attempt.id));
  // A seat is paid while its run is going, once its run ended and its review is not stored yet, and by a valid review.
  const reviewers = new Set((db.prepare(`SELECT DISTINCT e.agent_id FROM executions e WHERE e.attempt_id=? AND e.role='reviewer'
    AND e.step_key NOT LIKE '%:consult:%' AND (e.state='running'
      OR e.state='succeeded' AND NOT EXISTS (SELECT 1 FROM reviews v WHERE v.attempt_id=e.attempt_id AND v.reviewer_agent_id=e.agent_id))
    UNION SELECT reviewer_agent_id AS agent_id FROM reviews WHERE attempt_id=? AND verdict!='invalid'`)
    .all(attempt.id, attempt.id) as Array<{ agent_id: string }>).map(row => row.agent_id));
  const dynamicApproved = JSON.parse(attempt.selection).dynamicFinalReview?.status === 'approved';
  return { complete, lead, reviewers, dynamicApproved };
}

/** Count exact named obligations, or the automatic independent seats (one, or one per role a criterion names); paid seats are a set. */
function dynamicReviewReserve(db: Db, runId: string, dispatchReviewer?: string): number {
  const row = db.prepare('SELECT w.template,w.type,w.allocation_mode,w.manual_reviewer_ids,w.run_policy,w.acceptance_checks FROM runs r JOIN work_items w ON w.id=r.work_item_id WHERE r.id=?')
    .get(runId) as {template:WorkItem['template'];type:WorkItem['type'];allocation_mode:WorkItem['allocationMode'];manual_reviewer_ids:string;run_policy:string;acceptance_checks:string|null};
  const required = requiredDynamicReviewers({template:row.template,type:row.type,allocationMode:row.allocation_mode,manualReviewerIds:JSON.parse(row.manual_reviewer_ids)});
  const funding = phaseFunding(db, runId, 'dynamic');
  if (funding.complete || funding.dynamicApproved) return 0;
  const paid = new Set(funding.reviewers);
  if (dispatchReviewer) paid.add(dispatchReviewer);
  if (required.length) return required.filter(id => !paid.has(id)).length;
  const needsReview = JSON.parse(row.run_policy).weight !== 'light' || Boolean(row.acceptance_checks && JSON.parse(row.acceptance_checks).some((checks:Array<{kind:string}>) => checks.some(c=>c.kind==='review')));
  const seats = Math.max(1, rolesPerCriterion(row.acceptance_checks ? JSON.parse(row.acceptance_checks) : null));
  return needsReview ? Math.max(0, seats - paid.size) : 0;
}

/** Reserve remaining workflow calls on already-started siblings before admitting new work.
 * Fixed workflows use their persisted phase/reviewer/check configuration; Dynamic uses its
 * final independent review and the root's business check. Integration without a model costs no call.
 */
export function completionReserve(db: Db, taskId: string, exceptRunId?: string): number {
  const task = db.prepare('SELECT work_item_ids, settings FROM chat_tasks WHERE id = ?').get(taskId) as {work_item_ids:string; settings:string};
  const ids = (db.prepare(`WITH RECURSIVE members(id) AS (SELECT value FROM json_each(?) UNION SELECT w.id FROM work_items w JOIN members m ON w.parent_id=m.id) SELECT id FROM members`).all(task.work_item_ids) as Array<{id:string}>).map(r=>r.id);
  const rows = db.prepare("SELECT id, phases, steps, current_phase_index, dynamic_contract, work_item_id FROM runs WHERE state IN ('active','blocked','waiting_approval','paused') AND execution_count > 0 AND work_item_id IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify(ids)) as Array<{ id:string; phases:string; steps:string|null; current_phase_index:number; dynamic_contract:string|null; work_item_id:string }>;
  let reserved = 0;
  for (const run of rows) {
    if (run.id === exceptRunId) continue;
    if (run.dynamic_contract) {
      reserved += dynamicReviewReserve(db, run.id);
    } else {
      const phases = (JSON.parse(run.phases) as string[]).slice(run.current_phase_index);
      const steps = JSON.parse(run.steps ?? '{}') as Record<string, { reviewerCount?: number; reviewerIds?: string[]; tests?: { fixAttempts?: number } }>;
      for (const [index, phase] of phases.entries()) {
        // Later phases still need their next execution after this phase; only the current
        // phase can have seats already paid by this active sibling.
        const funding = index === 0 ? phaseFunding(db, run.id, phase) : null;
        if (funding?.complete) continue;
        const resolved = resolveStep(phase as PhaseId, {type:phase as PhaseId,...steps[phase]});
        const step = resolved.step;
        reserved += (resolved.kind === 'test' || funding?.lead ? 0 : 1)
          + Math.max(0, (step.reviewerIds?.length ?? resolved.reviewers) - (funding?.reviewers.size ?? 0))
          + (step.tests?.fixAttempts ?? 0);
      }
    }
  }
  const rootId = (JSON.parse(task.settings) as { dynamicRootItemId?: string }).dynamicRootItemId;
  if (rootId) {
    const root = db.prepare('SELECT type, dynamic_state FROM work_items WHERE id = ?').get(rootId) as {type:string;dynamic_state:string}|undefined;
    const business = root && JSON.parse(root.dynamic_state).business;
    if (root?.type === 'epic' && business?.status !== 'approved' && business?.status !== 'running') reserved += 1;
  }
  return reserved;
}

/** The dispatch may not spend its own remaining independent review or later workflow steps. */
export function remainingRunVerification(db: Db, runId: string, role: 'lead' | 'reviewer', consultation: boolean, agentId?: string): number {
  const row = db.prepare('SELECT r.phases,r.steps,r.current_phase_index,r.dynamic_contract,w.run_policy,w.acceptance_checks FROM runs r JOIN work_items w ON w.id=r.work_item_id WHERE r.id=?').get(runId) as {phases:string;steps:string|null;current_phase_index:number;dynamic_contract:string|null;run_policy:string;acceptance_checks:string|null};
  if (row.dynamic_contract) {
    return dynamicReviewReserve(db, runId, role === 'reviewer' && !consultation ? agentId : undefined);
  }
  const phases = JSON.parse(row.phases) as PhaseId[];
  const steps = JSON.parse(row.steps ?? '{}');
  let reserve = 0;
  for (let i=row.current_phase_index;i<phases.length;i++) {
    const phase = phases[i]!;
    const resolved = resolveStep(phase, steps[phase]);
    const step=resolved.step;
    if (i>row.current_phase_index && resolved.kind !== 'test') reserve += 1;
    let fundedReviewers = 0;
    if (i === row.current_phase_index && role === 'reviewer' && !consultation) {
      const funding = phaseFunding(db, runId, phase);
      fundedReviewers = [...funding.reviewers].filter(id => id !== agentId).length;
      // This dispatch pays its own seat; other active or completed seats already have funding.
      fundedReviewers += 1;
    }
    reserve += Math.max(0,(step.reviewerIds?.length ?? resolved.reviewers) - fundedReviewers);
    if (i>row.current_phase_index) reserve += step.tests?.fixAttempts ?? 0;
  }
  return reserve;
}

/**
 * A run's allowance is used up once what is left cannot fund the checks its remaining steps need, or
 * it already stopped for it: the maximum it counts against then, else null. One rule for the
 * person's card (ChatService.budgetReason) and for a recovery that waits (Orchestrator).
 */
export function allowanceUsedUp(db: Db, run: {
  id: string; executionCount: number; budget: { maxExecutions: number };
  dynamicContract?: { maxExecutions: number } | null; blockedDetail?: { code?: string } | null;
}): number | null {
  const max = run.dynamicContract ? Math.min(run.budget.maxExecutions, run.dynamicContract.maxExecutions) : run.budget.maxExecutions;
  if (run.blockedDetail?.code !== 'budget_used' && run.executionCount + remainingRunVerification(db, run.id, 'lead', true) < max) return null;
  return max;
}

/** Five exact provider/model/phase samples is the conservative minimum for a descriptive range.
 * This is observed consumption, never a quality benchmark or a subscription capacity forecast. */
export const LEAD_ESTIMATE_MIN_SAMPLES = 5;
export interface LeadResourceSnapshot {
  observedAt: string;
  executionAllowance: { original: number; granted: number; spent: number; remaining: number; completionReserved: number } | null;
  observedUsage: { source: 'local_dispatches'; sampleCount: number; reported: number; inputTokens: number | null; outputTokens: number | null; reportedCostUsd: number | null; billedCostUsd: null };
  activeReservations: string[];
  advisoryQuota: ReturnType<ProviderMonitor['status']>;
  estimate: { minimumSamples: number; remainingWorkCount: null; groups: Array<{ provider: string; model: string; phase: string; sampleCount: number; confidence: 'low' | 'observed'; observedFrom: string; observedTo: string; inputTokens: {min:number;max:number}|null; outputTokens: {min:number;max:number}|null; reportedCostUsd: {min:number;max:number}|null; durationMs: {min:number;max:number}|null }> };
}
export function leadResourceSnapshot(db: Db, taskId: string, monitor?: Pick<ProviderMonitor, 'status'>): LeadResourceSnapshot {
  const b = taskBudget(db, taskId);
  const ids = b?.dispatchIds ?? [];
  const records = db.prepare(`SELECT e.id,e.usage, CASE WHEN EXISTS (SELECT 1 FROM phase_attempts a,json_each(a.selection,'$.interruptedExecutionIds') j WHERE a.id=e.attempt_id AND json_extract(a.selection,'$.recoveryRequired')=1 AND j.value=e.id) THEN 'uncertain' ELSE e.state END state, e.provider,e.model,a.phase,e.started_at observed_at,(julianday(e.finished_at)-julianday(e.started_at))*86400000 duration_ms FROM executions e JOIN phase_attempts a ON a.id=e.attempt_id WHERE e.id IN (SELECT value FROM json_each(?))
    UNION ALL SELECT json_extract(payload,'$.dispatchId') AS id, json_extract(payload,'$.usage') AS usage,
    'finished' AS state, json_extract(payload,'$.provider') provider,json_extract(payload,'$.model') model, COALESCE(json_extract(payload,'$.step'),'chat') phase,created_at observed_at,json_extract(payload,'$.durationMs') duration_ms
    FROM events WHERE type = 'chat.task_step_finished' AND json_extract(payload,'$.dispatchId') IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(ids), JSON.stringify(ids)) as Array<{id:string; usage:string|null; state:string;provider:string;model:string|null;phase:string;observed_at:string;duration_ms:number|null}>;
  const usages = records.flatMap(r => r.usage ? [JSON.parse(r.usage) as Record<string,number>] : []);
  const sum = (key:string) => { const values = usages.map(u => u[key]).filter((v):v is number => typeof v === 'number' && Number.isFinite(v)); return values.length ? values.reduce((a,c) => a+c,0) : null; };
  const groups = new Map<string, typeof records>();
  for (const r of records) if (r.model && r.usage && r.state !== 'running' && r.state !== 'uncertain' && r.state !== 'interrupted') {
    const key=JSON.stringify([r.provider,r.model,r.phase]); groups.set(key,[...(groups.get(key)??[]),r]);
  }
  const estimates = [...groups.values()].map(samples => {
    const first=samples[0]!;
    const range = (values:Array<number|null|undefined>) => { const known=values.filter((v):v is number=>typeof v==='number'&&Number.isFinite(v));return known.length>=LEAD_ESTIMATE_MIN_SAMPLES ? {min:Math.min(...known),max:Math.max(...known)}:null; };
    const usage = samples.map(r=>JSON.parse(r.usage!) as Record<string,number>);
    const dates=samples.map(r=>r.observed_at).sort();
    return {provider:first.provider,model:first.model!,phase:first.phase,sampleCount:samples.length,confidence:samples.length>=LEAD_ESTIMATE_MIN_SAMPLES?'observed' as const:'low' as const,
      observedFrom:dates[0]!,observedTo:dates[dates.length-1]!,inputTokens:range(usage.map(u=>u.inputTokens)),outputTokens:range(usage.map(u=>u.outputTokens)),reportedCostUsd:range(usage.map(u=>u.costUsd)),durationMs:range(samples.map(r=>r.duration_ms))};
  });
  return { observedAt: now(), executionAllowance: b ? { original: b.originalLimit, granted: b.granted, spent: b.spent, remaining: b.originalLimit+b.granted-b.spent, completionReserved: completionReserve(db,taskId) } : null,
    observedUsage: { source:'local_dispatches', sampleCount: ids.length, reported: usages.length, inputTokens:sum('inputTokens'), outputTokens:sum('outputTokens'), reportedCostUsd:sum('costUsd'), billedCostUsd:null },
    activeReservations: ids.filter(id => !records.some(r => r.id === id && r.state !== 'running' && r.state !== 'interrupted' && r.state !== 'uncertain')),
    advisoryQuota: monitor?.status() ?? [], estimate: { minimumSamples:LEAD_ESTIMATE_MIN_SAMPLES, remainingWorkCount:null, groups:estimates } };
}

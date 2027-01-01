/** ContentTrail's scheduled templates: one new Board task per occurrence, no missed-cycle flood. */
import { BRIEF_TEXT_MAX } from './textLimits.ts';
import { randomUUID } from 'node:crypto';
import { m } from '@orqestria/i18n';
import { z } from 'zod';
import type { ScheduleDefinition, ScheduledTask, ScheduledTaskRun } from './scheduledTaskTypes.ts';
export type { ScheduleDefinition, ScheduledTask, ScheduledTaskRun } from './scheduledTaskTypes.ts';
import type { AgentRegistry } from './agents.ts';
import { transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import type { ProjectRegistry } from './projects.ts';
import type { WorkflowStore } from './workflow/store.ts';
import type { WorkItemStore } from './workItems.ts';

export const scheduleDefinitionSchema = z.object({
  title: z.string().trim().min(1).max(255),
  description: z.string().max(BRIEF_TEXT_MAX),
  taskType: z.enum(['task', 'bug', 'spike']),
  priority: z.enum(['low', 'medium', 'high', 'urgent']),
  workflow: z.string().min(1).max(100),
  leadAgentId: z.string().min(1).nullable(),
  reviewerAgentIds: z.array(z.string().min(1)).max(4),
  recurrenceAmount: z.number().int().min(1).max(10_000),
  recurrenceInterval: z.enum(['hours', 'days', 'weeks', 'months']),
  startsAt: z.string().datetime({ offset: true }).transform(value => new Date(value).toISOString()),
  deadlineAmount: z.number().int().min(1).max(10_000),
  deadlineUnit: z.enum(['hours', 'days']),
  active: z.boolean(),
}).strict();
export const scheduleCreateSchema = scheduleDefinitionSchema.extend({
  description: scheduleDefinitionSchema.shape.description.default(''),
  taskType: scheduleDefinitionSchema.shape.taskType.default('task'),
  priority: scheduleDefinitionSchema.shape.priority.default('medium'),
  leadAgentId: scheduleDefinitionSchema.shape.leadAgentId.default(null),
  reviewerAgentIds: scheduleDefinitionSchema.shape.reviewerAgentIds.default([]),
  active: scheduleDefinitionSchema.shape.active.default(true),
  idempotencyKey: z.string().min(1).max(200),
});
export const scheduleUpdateSchema = scheduleDefinitionSchema.partial().extend({ expectedVersion: z.number().int().positive() }).strict();
export const scheduleRunSchema = z.object({ idempotencyKey: z.string().min(1).max(200) }).strict();
export const scheduleArchiveSchema = z.object({ expectedVersion: z.number().int().positive() }).strict();

interface Row {
  id: string; project_id: string; definition: string; create_definition: string; version: number;
  next_run_at: string; last_generated_at: string | null; last_error: string | null;
  archived_at: string | null; generated_count: number;
}
const SELECT = `SELECT s.*, (SELECT COUNT(*) FROM scheduled_task_runs r WHERE r.schedule_id = s.id) AS generated_count FROM scheduled_tasks s`;

/** The zone schedules keep their wall-clock time in: Orqestria stores no per-person zone, so the runtime's own (process TZ). */
export function localTimeZone(): string { return Intl.DateTimeFormat().resolvedOptions().timeZone; }

const zoneFormats = new Map<string, Intl.DateTimeFormat>();
/** Wall-clock fields of an instant in a zone, as a UTC-based millisecond count. */
function wallClock(time: number, timeZone: string): number {
  let format = zoneFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    zoneFormats.set(timeZone, format);
  }
  const part = Object.fromEntries(format.formatToParts(time).map(p => [p.type, Number(p.value)]));
  return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!) + (((time % 1000) + 1000) % 1000);
}

/**
 * The instant a wall-clock time has in a zone. An hour the spring change skips moves forward by the gap
 * (02:30 → 03:30), and an hour the autumn change repeats takes its first occurrence, as Temporal's
 * 'compatible' disambiguation and a wall clock do.
 */
function zonedInstant(wall: number, timeZone: string): number {
  const before = wall - (wallClock(wall - 86_400_000, timeZone) - (wall - 86_400_000));
  if (wallClock(before, timeZone) === wall) return before;
  const after = wall - (wallClock(wall + 86_400_000, timeZone) - (wall + 86_400_000));
  return wallClock(after, timeZone) === wall ? after : before;
}

/**
 * Strictly after the supplied instant. Hours step by fixed time; days, weeks and months keep the start's
 * wall-clock time in the zone across daylight saving changes. Month ends clamp, without drifting away from the start day.
 */
export function nextScheduledAt(def: Pick<ScheduleDefinition, 'startsAt' | 'recurrenceAmount' | 'recurrenceInterval'>, after: Date, timeZone = localTimeZone()): string {
  const start = new Date(def.startsAt);
  if (start > after) return start.toISOString();
  if (def.recurrenceInterval === 'hours') {
    const step = def.recurrenceAmount * 3_600_000;
    return new Date(start.getTime() + (Math.floor((after.getTime() - start.getTime()) / step) + 1) * step).toISOString();
  }
  const local = new Date(wallClock(start.getTime(), timeZone));
  const [year, month, day] = [local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()];
  const time = [local.getUTCHours(), local.getUTCMinutes(), local.getUTCSeconds(), local.getUTCMilliseconds()] as const;
  let at: (n: number) => number;
  let occurrence: number;
  if (def.recurrenceInterval !== 'months') {
    const days = def.recurrenceAmount * (def.recurrenceInterval === 'weeks' ? 7 : 1);
    at = n => zonedInstant(Date.UTC(year, month, day + n * days, ...time), timeZone);
    // A daylight saving change moves an occurrence by at most hours, so one step back is always early enough.
    occurrence = Math.max(0, Math.floor((after.getTime() - start.getTime()) / (days * 86_400_000)) - 1);
  } else {
    at = n => {
      const target = month + n * def.recurrenceAmount;
      const last = new Date(Date.UTC(year, target + 1, 0)).getUTCDate();
      return zonedInstant(Date.UTC(year, target, Math.min(day, last), ...time), timeZone);
    };
    const afterLocal = new Date(wallClock(after.getTime(), timeZone));
    const monthDiff = (afterLocal.getUTCFullYear() - year) * 12 + afterLocal.getUTCMonth() - month;
    occurrence = Math.max(0, Math.floor(monthDiff / def.recurrenceAmount));
  }
  let next = at(occurrence);
  while (next <= after.getTime()) next = at(++occurrence);
  return new Date(next).toISOString();
}

export function parseSchedule<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new DomainError('validation_error', m.srv_schedule_invalid());
  return result.data;
}

interface ScheduledTaskDeps { db: Db; events: EventStore; projects: ProjectRegistry; agents: AgentRegistry; workItems: WorkItemStore; workflows: WorkflowStore; enabled: () => boolean; clock?: () => Date; timeZone?: string }

export class ScheduledTaskService {
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly d: ScheduledTaskDeps;
  constructor(deps: ScheduledTaskDeps) { this.d = deps; }
  private now(): Date { return this.d.clock?.() ?? new Date(); }
  private zone(): string { return this.d.timeZone ?? localTimeZone(); }

  options(projectId: string) {
    this.d.projects.get(projectId);
    return {
      workflows: this.d.workflows.list().map(({ key, name, description }) => ({ key, name, description })),
      agents: this.d.agents.listForProject(projectId).map(({ id, name, role }) => ({ id, name, role })),
      timezone: this.zone(),
    };
  }

  list(projectId: string, includeArchived = false): ScheduledTask[] {
    this.d.projects.get(projectId);
    return (this.d.db.prepare(`${SELECT} WHERE s.project_id = ? ${includeArchived ? '' : 'AND s.archived_at IS NULL'} ORDER BY json_extract(s.definition, '$.active') DESC, s.next_run_at, s.id`).all(projectId) as unknown as Row[]).map(row => this.view(row));
  }

  get(projectId: string, id: string): ScheduledTask {
    this.d.projects.get(projectId);
    return this.view(this.row(projectId, id));
  }

  create(projectId: string, input: unknown, actor: string): ScheduledTask {
    const { idempotencyKey, ...definition } = parseSchedule(scheduleCreateSchema, input);
    return transaction(this.d.db, () => {
      const old = this.d.db.prepare('SELECT id, create_definition FROM scheduled_tasks WHERE project_id = ? AND create_key = ?').get(projectId, idempotencyKey) as { id: string; create_definition: string } | undefined;
      if (old) {
        if (old.create_definition !== JSON.stringify(definition)) throw new DomainError('idempotency_conflict', m.srv_work_idempotency_conflict());
        return this.get(projectId, old.id);
      }
      this.validate(projectId, definition);
      const id = randomUUID();
      const at = this.now().toISOString();
      this.d.db.prepare(`INSERT INTO scheduled_tasks (id, project_id, definition, create_definition, create_key, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, projectId, JSON.stringify(definition), JSON.stringify(definition), idempotencyKey, definition.startsAt, at, at);
      this.event(projectId, id, 'created', actor);
      return this.get(projectId, id);
    });
  }

  update(projectId: string, id: string, input: unknown, actor: string): ScheduledTask {
    const { expectedVersion, ...patch } = parseSchedule(scheduleUpdateSchema, input);
    return transaction(this.d.db, () => {
      const row = this.row(projectId, id);
      this.editable(row, expectedVersion);
      const previous = JSON.parse(row.definition) as ScheduleDefinition;
      const definition = parseSchedule(scheduleDefinitionSchema, { ...previous, ...patch });
      // Pausing must remain possible even if an assigned agent or workflow was removed.
      if (!(Object.keys(patch).length === 1 && patch.active === false)) this.validate(projectId, definition);
      const cadenceChanged = ['startsAt', 'recurrenceAmount', 'recurrenceInterval'].some(key => previous[key as keyof ScheduleDefinition] !== definition[key as keyof ScheduleDefinition]);
      const next = cadenceChanged ? nextScheduledAt(definition, this.now(), this.zone()) : row.next_run_at;
      this.d.db.prepare('UPDATE scheduled_tasks SET definition = ?, next_run_at = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(definition), next, this.now().toISOString(), id);
      this.event(projectId, id, 'updated', actor);
      return this.get(projectId, id);
    });
  }

  archive(projectId: string, id: string, input: unknown, actor: string): ScheduledTask {
    const { expectedVersion } = parseSchedule(scheduleArchiveSchema, input);
    return transaction(this.d.db, () => {
      const row = this.row(projectId, id);
      if (row.archived_at) return this.view(row);
      this.editable(row, expectedVersion);
      this.d.db.prepare('UPDATE scheduled_tasks SET archived_at = ?, version = version + 1, updated_at = ? WHERE id = ?').run(this.now().toISOString(), this.now().toISOString(), id);
      this.event(projectId, id, 'archived', actor);
      return this.get(projectId, id);
    });
  }

  history(projectId: string, id: string, limit = 50): ScheduledTaskRun[] {
    this.get(projectId, id);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new DomainError('validation_error', m.srv_schedule_invalid());
    return this.d.db.prepare(`SELECT r.work_item_id AS workItemId, r.scheduled_at AS scheduledAt, r.created_at AS createdAt, w.due_at AS dueAt, w.title, w.state
      FROM scheduled_task_runs r JOIN work_items w ON w.id = r.work_item_id WHERE r.schedule_id = ? ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?`).all(id, limit) as unknown as ScheduledTaskRun[];
  }

  runNow(projectId: string, id: string, input: unknown, actor: string) {
    const { idempotencyKey } = parseSchedule(scheduleRunSchema, input);
    return this.generate(projectId, id, `manual:${idempotencyKey}`, actor, this.now());
  }

  /** Called only by the lock-owning server; short-lived CLI/MCP runtimes do not start this loop. */
  start(): void {
    if (this.timer) return;
    // A throw out of a timer ends the runtime; a schedule that cannot even be read is logged and tried next minute.
    const tick = () => { try { this.tick(); } catch (error) { console.error('scheduled task check failed', error); } };
    tick();
    this.timer = setInterval(tick, 60_000);
    this.timer.unref();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  tick(): number {
    if (!this.d.enabled()) return 0;
    const at = this.now();
    const due = this.d.db.prepare(`SELECT s.id, s.project_id, s.next_run_at FROM scheduled_tasks s JOIN projects p ON p.id = s.project_id
      WHERE p.status = 'active' AND s.archived_at IS NULL AND json_extract(s.definition, '$.active') = 1 AND s.next_run_at <= ? ORDER BY s.next_run_at LIMIT 100`).all(at.toISOString()) as Array<{ id: string; project_id: string; next_run_at: string }>;
    let count = 0;
    for (const row of due) {
      try {
        if (this.generate(row.project_id, row.id, `due:${row.next_run_at}`, 'scheduler', at, row.next_run_at)) count++;
      } catch {
        // Never call a failed occurrence successful, expose failure without leaking exception details.
        try {
          transaction(this.d.db, () => {
            const current = this.get(row.project_id, row.id);
            if (current.nextRunAt !== row.next_run_at) return;
            this.d.db.prepare('UPDATE scheduled_tasks SET last_error = ?, next_run_at = ?, version = version + 1, updated_at = ? WHERE id = ?')
              .run('generation_failed', nextScheduledAt(current, at, this.zone()), at.toISOString(), row.id);
            this.event(row.project_id, row.id, 'failed', 'scheduler');
          });
        } catch (error) {
          // The schedule itself no longer reads (the same reason generating failed); the others still run.
          console.error(`scheduled task ${row.id} failed and its failure could not be recorded`, error);
        }
      }
    }
    return count;
  }

  private generate(projectId: string, id: string, key: string, actor: string, at: Date, dueAt?: string) {
    return transaction(this.d.db, () => {
      const schedule = this.get(projectId, id);
      const previous = this.d.db.prepare('SELECT work_item_id FROM scheduled_task_runs WHERE schedule_id = ? AND occurrence_key = ?').get(id, key) as { work_item_id: string } | undefined;
      if (previous) return this.d.workItems.get(previous.work_item_id);
      if (schedule.archivedAt) throw new DomainError('conflict', m.srv_schedule_archived());
      if (dueAt && (!schedule.active || schedule.nextRunAt !== dueAt || !this.d.enabled())) return null;
      this.validate(projectId, schedule);
      const due = new Date(at.getTime() + schedule.deadlineAmount * (schedule.deadlineUnit === 'hours' ? 3_600_000 : 86_400_000)).toISOString();
      const item = this.d.workItems.create({ projectId, title: schedule.title, description: schedule.description, type: schedule.taskType,
        priority: schedule.priority, template: schedule.workflow, source: 'agent', scheduledTaskId: id, dueAt: due }, actor);
      if (schedule.leadAgentId) this.d.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: schedule.leadAgentId, reviewerAgentIds: schedule.reviewerAgentIds } }, actor);
      this.d.db.prepare('INSERT INTO scheduled_task_runs (schedule_id, occurrence_key, work_item_id, scheduled_at, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, key, item.id, dueAt ?? at.toISOString(), at.toISOString());
      const next = schedule.nextRunAt > at.toISOString() ? schedule.nextRunAt : nextScheduledAt(schedule, at, this.zone());
      this.d.db.prepare('UPDATE scheduled_tasks SET next_run_at = ?, last_generated_at = ?, last_error = NULL, version = version + 1, updated_at = ? WHERE id = ?')
        .run(next, at.toISOString(), at.toISOString(), id);
      this.event(projectId, id, 'generated', actor, item.id);
      return this.d.workItems.get(item.id);
    });
  }

  private validate(projectId: string, definition: ScheduleDefinition): void {
    if (this.d.projects.get(projectId).status !== 'active') throw new DomainError('conflict', m.srv_work_project_archived());
    this.d.workflows.requireActive(definition.workflow);
    const available = new Set(this.d.agents.listForProject(projectId).map(a => a.id));
    if (definition.reviewerAgentIds.length && !definition.leadAgentId) throw new DomainError('validation_error', m.srv_schedule_lead_required());
    if (new Set(definition.reviewerAgentIds).size !== definition.reviewerAgentIds.length || definition.reviewerAgentIds.includes(definition.leadAgentId ?? '')) throw new DomainError('validation_error', m.srv_work_reviewer_is_lead());
    for (const id of [definition.leadAgentId, ...definition.reviewerAgentIds]) {
      if (id && !available.has(id)) throw new DomainError('validation_error', m.srv_schedule_agent_unavailable());
    }
  }
  private editable(row: Row, version: number): void {
    if (row.archived_at) throw new DomainError('conflict', m.srv_schedule_archived());
    if (row.version !== version) throw new DomainError('version_conflict', m.srv_work_changed_meanwhile(), { version: row.version });
  }
  private row(projectId: string, id: string): Row {
    const row = this.d.db.prepare(`${SELECT} WHERE s.project_id = ? AND s.id = ?`).get(projectId, id) as Row | undefined;
    if (!row) throw new DomainError('not_found', m.srv_schedule_not_found());
    return row;
  }
  private view(row: Row): ScheduledTask {
    return { ...JSON.parse(row.definition) as ScheduleDefinition, id: row.id, projectId: row.project_id, version: row.version, nextRunAt: row.next_run_at,
      lastGeneratedAt: row.last_generated_at, lastError: row.last_error, generatedCount: row.generated_count, archivedAt: row.archived_at };
  }
  private event(projectId: string, scheduleId: string, action: string, actor: string, workItemId?: string): void {
    this.d.events.append({ projectId, type: `scheduled_task.${action}`, payload: { scheduleId, ...(workItemId ? { workItemId } : {}) }, actor });
  }
}

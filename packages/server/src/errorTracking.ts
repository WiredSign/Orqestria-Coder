/**
 * Built-in error tracking (docs/superpowers/specs/2026-10-28-error-tracking-design.md): the error
 * reporter every Orqestria app carries sends its errors here, and they become error tickets
 * (ERR-1, ERR-2, … per project, one per fingerprint) and Bug cards, under the same three modes and
 * filters as the Sentry integration (sentry.ts), with ticket-only monitoring:
 *
 * - monitor: records error tickets without creating or reopening Bug cards;
 * - auto_investigate (default, unless the project lead is autonomous): a bug run starts and stops for a person after the fix plan;
 * - auto_fix (default with an autonomous project lead): the bug run goes through fix and regression without that stop.
 *
 * It is on without set-up and stays quiet while the project's Sentry integration is enabled:
 * Sentry is then in charge. A recurrence after the card is done reopens it; an ignored ticket only
 * counts. Reports are scrubbed again here (the app's own scrubbing is not trusted), the fingerprint
 * is computed here, and the text reaches agents fenced as data.
 *
 * The reporter writes each report as one `orqestria-error {json}` line to standard error. For the
 * app runs Orqestria starts (Open project, a task's try-out) the launch supervisor hands every
 * output line to reportLine(); live apps are read from the host's log the same way (E2). Apps
 * never reach Orqestria over the network: their sandbox keeps the runtime port closed.
 */
import { createHash, randomUUID } from 'node:crypto';
import { m } from '@orqestria/i18n';
import type { NoticeService } from './notices.ts';
import { z } from 'zod';
import { now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import { git } from './git.ts';
import type { Orchestrator } from './orchestrator.ts';
import type { ProjectRegistry } from './projects.ts';
import { reportedErrorAcceptance, scrub, SENTRY_MODES, type SentryMode, type SentryService } from './sentry.ts';
import type { WorkItem, WorkItemStore } from './workItems.ts';

export type ErrorMode = SentryMode;
export const ERROR_MODES = SENTRY_MODES;
export const ERROR_LEVELS = ['warning', 'error', 'fatal'] as const;
export type ErrorLevel = (typeof ERROR_LEVELS)[number];
export const ERROR_ENVIRONMENTS = ['local', 'task', 'preview', 'production'] as const;
export type ErrorEnvironment = (typeof ERROR_ENVIRONMENTS)[number];

/** The comment every reporter carries; how a repository is found to have one. */
export const REPORTER_MARKER = 'orqestria-error-reporter v1';
const ACTOR = 'errors';
/** What starts a report in an output or log line; anything before it (a timestamp) is skipped. */
export const REPORT_PREFIX = 'orqestria-error ';
const MAX_BODY = 16_384;
const MAX_FRAMES = 30;
const REPORTS_PER_MINUTE = 120;
const NEW_TICKETS_PER_HOUR = 10;
/** Browser reports come through the app's public route: anyone can send one. */
const NEW_BROWSER_TICKETS_PER_HOUR = 5;
const MAX_MESSAGE = 2000;

const reportSchema = z.object({
  v: z.literal(1),
  kind: z.enum(['server', 'browser']),
  level: z.enum(ERROR_LEVELS),
  type: z.string().trim().min(1).max(200),
  message: z.string().max(8000),
  frames: z.array(z.object({
    file: z.string().max(500),
    function: z.string().max(200).nullable().optional(),
    line: z.number().int().nonnegative().nullable().optional(),
    column: z.number().int().nonnegative().nullable().optional(),
    inApp: z.boolean().optional(),
  })).max(100).default([]),
  route: z.string().max(500).nullable().optional(),
  method: z.string().max(10).nullable().optional(),
  status: z.number().int().min(100).max(599).nullable().optional(),
  environment: z.string().max(40).nullable().optional(),
  release: z.string().max(100).nullable().optional(),
  at: z.string().max(40).nullable().optional(),
});
export type ErrorReport = z.infer<typeof reportSchema>;

export interface ErrorFrame { file: string; function: string | null; line: number | null; column: number | null; inApp: boolean }

export interface ErrorTrackingSettings {
  projectId: string;
  enabled: boolean;
  mode: ErrorMode;
  minLevel: ErrorLevel;
  environments: ErrorEnvironment[];
  browser: boolean;
  /** The project's Sentry integration is enabled: it is in charge and reports here are dropped. */
  sentryInCharge: boolean;
}

export interface ErrorSettingsInput {
  enabled?: boolean;
  mode?: ErrorMode;
  minLevel?: ErrorLevel;
  environments?: ErrorEnvironment[];
  browser?: boolean;
}

export interface ErrorTicket {
  id: string;
  projectId: string;
  number: number;
  status: 'open' | 'resolved' | 'ignored';
  kind: 'server' | 'browser';
  level: ErrorLevel;
  type: string;
  message: string;
  route: string | null;
  method: string | null;
  httpStatus: number | null;
  environment: string | null;
  release: string | null;
  frames: ErrorFrame[];
  count: number;
  firstSeen: string;
  lastSeen: string;
  workItemId: string | null;
  recurrences: number;
}

export type NativeErrorTicket = ErrorTicket & { statusFingerprint: string };

export interface ErrorIngestOutcome {
  outcome: 'created' | 'updated' | 'reopened' | 'ignored';
  reason?: 'off' | 'sentry' | 'level' | 'environment' | 'browser' | 'limit' | 'invalid';
  ticket?: ErrorTicket;
  workItemId?: string;
  runStarted?: boolean;
}

interface SettingsRow {
  project_id: string;
  enabled: number;
  mode: ErrorMode;
  min_level: ErrorLevel;
  environments: string;
  browser: number;
  reporter_task_id: string | null;
}

interface TicketRow {
  id: string;
  project_id: string;
  number: number;
  fingerprint: string;
  kind: 'server' | 'browser';
  level: ErrorLevel;
  type: string;
  message: string;
  route: string | null;
  method: string | null;
  http_status: number | null;
  environment: string | null;
  release: string | null;
  frames: string;
  event_count: number;
  first_seen: string;
  last_seen: string;
  work_item_id: string | null;
  ignored: number;
  resolved_at: string | null;
  resolved_release: string | null;
  recurrences: number;
  updated_at: string;
}

export interface ErrorTrackingDeps {
  db: Db;
  events: EventStore;
  projects: ProjectRegistry;
  workItems: WorkItemStore;
  orchestrator: Orchestrator;
  notices: NoticeService;
  sentry: SentryService;
}

const DEFAULTS = { enabled: true, mode: 'auto_investigate' as ErrorMode, minLevel: 'error' as ErrorLevel, environments: ['local', 'production'] as ErrorEnvironment[], browser: true };

/**
 * The mode nobody chose: a project whose lead the person made autonomous fixes its errors without a person approving the
 * plan, as it does all technical work (owner, 2026-12-09); any other project stops after the plan. A chosen mode wins.
 */
function defaultMode(settings: Record<string, unknown>): ErrorMode {
  const lead = settings.projectLead as { autonomy?: unknown } | undefined;
  return lead?.autonomy === 'autonomous' ? 'auto_fix' : DEFAULTS.mode;
}

/** Numbers, ids and hex runs taken out: what differs between two occurrences of one error. */
function generic(text: string): string {
  return text
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{8,}\b/gi, '<hex>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The same error gets the same fingerprint: its kind and type, the generic message, and where it
 * happened: the route, or without one the first in-app frame. The route comes first because built
 * apps name their compiled files with a hash that changes with every build.
 */
export function fingerprintOf(report: { kind: string; type: string; message: string; frames: Array<{ file: string; function?: string | null; inApp?: boolean }>; route?: string | null }): string {
  const frame = report.frames.find((f) => f.inApp);
  // Build hashes in compiled file names (`__0su_mjl5`) are word runs with a digit in them.
  const file = frame ? generic(frame.file.replace(/[\w-]*\d[\w-]*/g, (run) => (run.length >= 6 ? '<h>' : run))) : '';
  const where = report.route ? `route ${generic(report.route)}` : frame ? `frame ${file}#${frame.function ?? ''}` : '';
  return createHash('sha256').update([report.kind, report.type, generic(report.message), where].join('\n')).digest('hex').slice(0, 32);
}

function clean(text: string): string {
  return scrub(text)
    // Values a database error quotes back: password hashes, phone and card numbers.
    .replace(/\$2[aby]?\$\d{2}\$[./A-Za-z0-9]{8,}/g, '<hash>')
    .replace(/\+?\d[\d\s()-]{7,}\d/g, '<number>')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}

export class ErrorTrackingService {
  private readonly d: ErrorTrackingDeps;
  private readonly recent = new Map<string, number[]>();
  private readonly dropped = new Map<string, number[]>();
  private readonly reporterTasks = new Map<string, number[]>();

  constructor(deps: ErrorTrackingDeps) {
    this.d = deps;
  }

  // ------------------------------------------------------------------ settings

  settings(projectId: string): ErrorTrackingSettings {
    const project = this.d.projects.get(projectId);
    const row = this.row(projectId);
    return {
      projectId,
      enabled: row ? row.enabled === 1 : DEFAULTS.enabled,
      // A row the runtime stored for its reporter task carries a mode nobody chose: only a configured one counts.
      mode: (row && this.chosen(projectId) ? row.mode : undefined)
        ?? (ERROR_MODES.includes(project.settings.errorTrackingMode as ErrorMode) ? project.settings.errorTrackingMode as ErrorMode : defaultMode(project.settings)),
      minLevel: row?.min_level ?? DEFAULTS.minLevel,
      environments: row ? JSON.parse(row.environments) as ErrorEnvironment[] : [...DEFAULTS.environments],
      browser: row ? row.browser === 1 : DEFAULTS.browser,
      sentryInCharge: this.d.sentry.cachedStatus(projectId)?.enabled === true,
    };
  }

  configure(projectId: string, input: ErrorSettingsInput, actor: string): ErrorTrackingSettings {
    const current = this.settings(projectId);
    const next = { ...current, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) } as ErrorTrackingSettings;
    this.upsert(projectId, next);
    this.configured.set(projectId, true);
    this.d.events.append({ projectId, type: 'errors.configured', payload: { enabled: next.enabled, mode: next.mode, minLevel: next.minLevel, environments: next.environments, browser: next.browser }, actor });
    return this.settings(projectId);
  }

  // ------------------------------------------------------------------ intake

  /**
   * One line of an app's output or its host's log. Null when the line is not a report; a report
   * that is too large or not the v1 contract is ignored as invalid.
   */
  async reportLine(projectId: string, line: string): Promise<ErrorIngestOutcome | null> {
    const at = line.indexOf(`${REPORT_PREFIX}{`);
    if (at < 0) return null;
    const text = line.slice(at + REPORT_PREFIX.length).trim();
    if (Buffer.byteLength(text) > MAX_BODY) return { outcome: 'ignored', reason: 'invalid' };
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      await this.reporterNeeded(projectId, 'A report line is not JSON.');
      return { outcome: 'ignored', reason: 'invalid' };
    }
    const parsed = reportSchema.safeParse(json);
    if (!parsed.success) {
      await this.reporterNeeded(projectId, refusalOf(json, parsed.error.issues));
      return { outcome: 'ignored', reason: 'invalid' };
    }
    return this.ingest(projectId, parsed.data);
  }

  /**
   * An app Orqestria started from the default branch is running: one without the reporter gets the
   * reporter task, so no app is left to write one without its contract.
   */
  async appRunning(projectId: string): Promise<void> {
    if ((await this.reporterStatus(projectId)).present) return;
    await this.reporterNeeded(projectId, 'The app runs from the default branch without the reporter.');
  }

  /**
   * The reporter is missing or writes what the contract refuses, so its errors never become tickets:
   * one reporter task, with the contract and what was refused (field names, never report values),
   * started like a Bug card. Monitoring only records it, as it records tickets.
   */
  private async reporterNeeded(projectId: string, refused: string): Promise<void> {
    const settings = this.settings(projectId);
    if (!settings.enabled || settings.sentryInCharge) return;
    this.d.events.append({ projectId, type: 'errors.report_rejected', payload: { refused }, actor: ACTOR });
    if (settings.mode === 'monitor') return;
    // Bounded: the open task is started when nobody has, else one new task an hour after a finished one.
    const taskId = this.row(projectId)?.reporter_task_id;
    const open = taskId && this.d.workItems.onBoard(taskId) ? this.d.workItems.get(taskId) : null;
    if (open && open.state !== 'done' && open.state !== 'backlog') return;
    let task: WorkItem;
    if (open && open.state === 'backlog') task = open;
    else {
      const recent = this.window(this.reporterTasks, projectId, 3_600_000);
      if (recent.length) return;
      recent.push(Date.now());
      task = this.addReporterTask(projectId, ACTOR, refused);
    }
    try {
      await this.d.orchestrator.startOrQueue(task.id, ACTOR);
    } catch (error) {
      this.d.events.append({ projectId, type: 'errors.run_not_started', payload: { workItemId: task.id, reason: error instanceof Error ? error.message : String(error) }, actor: ACTOR });
    }
  }

  async ingest(projectId: string, report: ErrorReport): Promise<ErrorIngestOutcome> {
    const settings = this.settings(projectId);
    const environment: ErrorEnvironment = (ERROR_ENVIRONMENTS as readonly string[]).includes(report.environment ?? '') ? report.environment as ErrorEnvironment : 'production';
    if (!settings.enabled) return { outcome: 'ignored', reason: 'off' };
    if (settings.sentryInCharge) return { outcome: 'ignored', reason: 'sentry' };
    if (ERROR_LEVELS.indexOf(report.level) < ERROR_LEVELS.indexOf(settings.minLevel)) return { outcome: 'ignored', reason: 'level' };
    if (!settings.environments.includes(environment)) return { outcome: 'ignored', reason: 'environment' };
    if (report.kind === 'browser' && !settings.browser) return { outcome: 'ignored', reason: 'browser' };
    // Counted after the filters, so a noisy environment nobody watches cannot crowd out the rest.
    const minute = this.window(this.recent, projectId, 60_000);
    if (minute.length >= REPORTS_PER_MINUTE) return { outcome: 'ignored', reason: 'limit' };
    minute.push(Date.now());

    const frames: ErrorFrame[] = report.frames.slice(0, MAX_FRAMES).map((f) => ({
      file: clean(f.file.split('?')[0]!),
      function: f.function ? clean(f.function) : null,
      line: f.line ?? null,
      column: f.column ?? null,
      inApp: f.inApp ?? false,
    }));
    const message = clean(report.message).slice(0, MAX_MESSAGE);
    const type = clean(report.type);
    const route = report.route ? clean(report.route.split('?')[0]!) : null;
    const fingerprint = fingerprintOf({ kind: report.kind, type, message, frames, route });
    let created: WorkItem | null = null;
    let ticketCreated = false;
    let regressed = false;
    let reopened: WorkItem | null = null;
    let limited = false;
    const row = transaction(this.d.db, () => {
      const timestamp = now();
      const existing = this.d.db.prepare('SELECT * FROM error_tickets WHERE project_id = ? AND fingerprint = ?').get(projectId, fingerprint) as TicketRow | undefined;
      let id = existing?.id;
      if (!existing) {
        const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
        const fresh = (this.d.db.prepare('SELECT COUNT(*) AS n FROM error_tickets WHERE project_id = ? AND first_seen > ?').get(projectId, hourAgo) as { n: number }).n;
        const freshBrowser = (this.d.db.prepare("SELECT COUNT(*) AS n FROM error_tickets WHERE project_id = ? AND first_seen > ? AND kind = 'browser'").get(projectId, hourAgo) as { n: number }).n;
        if (fresh >= NEW_TICKETS_PER_HOUR || (report.kind === 'browser' && freshBrowser >= NEW_BROWSER_TICKETS_PER_HOUR)) {
          limited = true;
          return null;
        }
        id = randomUUID();
        ticketCreated = true;
        const number = ((this.d.db.prepare('SELECT MAX(number) AS n FROM error_tickets WHERE project_id = ?').get(projectId) as { n: number | null }).n ?? 0) + 1;
        this.d.db.prepare(`
          INSERT INTO error_tickets (id, project_id, number, fingerprint, kind, level, type, message, route, method, http_status, environment, release, frames,
            event_count, first_seen, last_seen, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
        `).run(id, projectId, number, fingerprint, report.kind, report.level, type, message, route, report.method ?? null, report.status ?? null, environment,
          report.release ?? null, JSON.stringify(frames), timestamp, timestamp, timestamp, timestamp);
      } else {
        this.d.db.prepare(`
          UPDATE error_tickets SET level = ?, message = ?, route = COALESCE(?, route), method = COALESCE(?, method), http_status = COALESCE(?, http_status),
            environment = ?, release = COALESCE(?, release), frames = ?, event_count = event_count + 1, last_seen = ?, updated_at = ? WHERE id = ?
        `).run(report.level, message, route, report.method ?? null, report.status ?? null, environment, report.release ?? null, JSON.stringify(frames), timestamp, timestamp, existing.id);
      }
      let ticket = this.ticketRow(id!);
      // Resolved by hand, as in Sentry: the same release only counts; another one brings it back.
      if (ticket.resolved_at && !ticket.ignored) {
        if (!isRecurrence(ticket.resolved_release, report.release ?? null)) {
          this.d.events.append({ projectId, type: 'errors.ticket_updated', payload: { ticketId: ticket.id, number: ticket.number, count: ticket.event_count, resolved: true }, actor: ACTOR });
          return ticket;
        }
        this.d.db.prepare('UPDATE error_tickets SET resolved_at = NULL, resolved_release = NULL, recurrences = recurrences + 1 WHERE id = ?').run(ticket.id);
        this.d.events.append({ projectId, type: 'errors.ticket_regressed', payload: { ticketId: ticket.id, number: ticket.number }, actor: ACTOR });
        regressed = true;
        ticket = this.ticketRow(ticket.id);
      }
      const linked = ticket.work_item_id && this.d.workItems.onBoard(ticket.work_item_id) ? this.d.workItems.get(ticket.work_item_id) : null;
      const label = `ERR-${ticket.number}`;
      if (ticket.ignored) {
        this.d.events.append({ projectId, type: 'errors.ticket_updated', payload: { ticketId: ticket.id, number: ticket.number, count: ticket.event_count, ignored: true }, actor: ACTOR });
      } else if (settings.mode === 'monitor') {
        if (linked?.state === 'done' && isRecurrence(existing?.release ?? null, report.release ?? null)) {
          // Keep the completed task intact; the returning ticket waits without an active task link.
          this.d.db.prepare('UPDATE error_tickets SET work_item_id = NULL, recurrences = recurrences + ? WHERE id = ?').run(regressed ? 0 : 1, ticket.id);
          this.d.events.append({ projectId, type: 'errors.ticket_regressed', payload: { ticketId: ticket.id, number: ticket.number, previousWorkItemId: linked.id }, actor: ACTOR });
          regressed = true;
          ticket = this.ticketRow(ticket.id);
        }
        this.d.events.append({ projectId, type: ticketCreated ? 'errors.ticket_created' : 'errors.ticket_updated', payload: { ticketId: ticket.id, number: ticket.number, count: ticket.event_count, workItemId: ticket.work_item_id }, actor: ACTOR });
      } else if (!linked) {
        created = this.d.workItems.create({
          projectId,
          type: 'bug',
          title: `[${label}] ${headline(type, message)}`.slice(0, 300),
          description: bugDescription(toTicket(ticket, null)),
          acceptance: reportedErrorAcceptance(label),
          priority: report.level === 'fatal' ? 'urgent' : 'high',
          template: 'bug',
          approvalPhases: settings.mode === 'auto_investigate' ? ['fix_plan'] : [],
          source: 'errors',
        }, ACTOR);
        this.d.db.prepare('UPDATE error_tickets SET work_item_id = ? WHERE id = ?').run(created.id, ticket.id);
        this.d.events.append({ projectId, type: 'errors.ticket_linked', payload: { ticketId: ticket.id, number: ticket.number, workItemId: created.id, mode: settings.mode }, actor: ACTOR });
      } else if (linked.state === 'done' && isRecurrence(existing?.release ?? null, report.release ?? null)) {
        reopened = this.d.workItems.reopen(linked.id, {
          actor: ACTOR,
          reason: `${label} occurred again after the fix`,
          approvalPhases: settings.mode === 'auto_investigate' ? ['fix_plan'] : [],
        });
        if (!regressed) this.d.db.prepare('UPDATE error_tickets SET recurrences = recurrences + 1 WHERE id = ?').run(ticket.id);
        this.d.db.prepare('INSERT INTO comments (id, project_id, work_item_id, author, kind, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(randomUUID(), projectId, linked.id, ACTOR, 'comment', `${label} occurred again after this bug was done (${environment}${report.release ? `, release ${report.release}` : ''}). Reopened.`, timestamp);
        this.d.events.append({ projectId, type: 'errors.ticket_recurred', payload: { ticketId: ticket.id, number: ticket.number, workItemId: linked.id }, actor: ACTOR });
      } else {
        this.d.events.append({ projectId, type: 'errors.ticket_updated', payload: { ticketId: ticket.id, number: ticket.number, count: ticket.event_count, workItemId: linked.id }, actor: ACTOR });
      }
      return this.ticketRow(ticket.id);
    });
    if (limited || !row) {
      this.window(this.dropped, projectId, 3_600_000).push(Date.now());
      return { outcome: 'ignored', reason: 'limit' };
    }

    const target = (created ?? reopened) as WorkItem | null;
    if (created && target) {
      this.d.notices.notify({
        type: 'error_task', ticket: `ERR-${row.number}`,
        subject: { kind: 'error_task', projectId, workItemId: target.id, title: this.d.projects.get(projectId).name },
      });
    }
    let runStarted = false;
    if (target && settings.mode !== 'monitor') {
      try {
        // At the Board settings "tasks at once" limit the bug waits in Ready for a free agent.
        const started = await this.d.orchestrator.startOrQueue(target.id, ACTOR, { template: 'bug' });
        runStarted = !('queued' in started);
      } catch (error) {
        this.d.events.append({ projectId, type: 'errors.run_not_started', payload: { workItemId: target.id, reason: error instanceof Error ? error.message : String(error) }, actor: ACTOR });
      }
    }
    return {
      outcome: created || ticketCreated ? 'created' : reopened || regressed ? 'reopened' : 'updated',
      ticket: this.toView(row),
      ...(target ? { workItemId: target.id } : row.work_item_id ? { workItemId: row.work_item_id } : {}),
      runStarted,
    };
  }

  // ------------------------------------------------------------------ tickets

  /** Newest activity first. */
  tickets(projectId: string): ErrorTicket[] {
    this.d.projects.get(projectId);
    return this.ticketRows(projectId).map(row => this.toView(row));
  }

  /** Current native ticket and status version for review and owner-side freshness checks. */
  ticket(projectId: string, ticketId: string, workItemIds?: readonly string[]): NativeErrorTicket | null {
    const ids = workItemIds ? JSON.stringify(workItemIds) : null;
    const row = this.d.db.prepare(`
      SELECT * FROM error_tickets WHERE project_id = ? AND id = ?
      AND (? IS NULL OR work_item_id IN (SELECT value FROM json_each(?)))
    `).get(projectId, ticketId, ids, ids) as TicketRow | undefined;
    return row ? this.withStatusFingerprint(row) : null;
  }

  ticketsWithStatus(projectId: string, workItemIds?: readonly string[]): NativeErrorTicket[] {
    return this.ticketRows(projectId, workItemIds).map(row => this.withStatusFingerprint(row));
  }

  private ticketRows(projectId: string, workItemIds?: readonly string[]): TicketRow[] {
    const ids = workItemIds ? JSON.stringify(workItemIds) : null;
    return this.d.db.prepare(`
      SELECT * FROM error_tickets WHERE project_id = ?
      AND (? IS NULL OR work_item_id IN (SELECT value FROM json_each(?)))
      ORDER BY last_seen DESC, number DESC
    `).all(projectId, ids, ids) as unknown as TicketRow[];
  }

  private withStatusFingerprint(row: TicketRow): NativeErrorTicket {
    const item = this.linkedWork(row);
    const ticket = toTicket(row, item);
    const statusFingerprint = createHash('sha256').update(JSON.stringify([
      row.project_id, row.id, ticket.status, row.ignored, row.resolved_at, row.resolved_release,
      row.updated_at, row.release, row.event_count, row.last_seen, row.work_item_id, row.recurrences, item?.state ?? null,
    ])).digest('hex');
    return { ...ticket, statusFingerprint };
  }

  /** How many reports the new-ticket limit dropped in the last hour. */
  limited(projectId: string): number {
    return this.window(this.dropped, projectId, 3_600_000).length;
  }

  /**
   * Resolve (Sentry's one-click action), ignore, or open again. A resolved ticket remembers the
   * release it was resolved in; a report from another release reopens it (ingest above).
   */
  setStatus(projectId: string, ticketId: string, status: 'open' | 'resolved' | 'ignored', actor: string): ErrorTicket {
    const row = this.d.db.prepare('SELECT * FROM error_tickets WHERE id = ? AND project_id = ?').get(ticketId, projectId) as TicketRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_core_error_ticket_not_found());
    const resolved = status === 'resolved';
    this.d.db.prepare('UPDATE error_tickets SET ignored = ?, resolved_at = ?, resolved_release = ?, updated_at = ? WHERE id = ?')
      .run(status === 'ignored' ? 1 : 0, resolved ? now() : null, resolved ? row.release : null, now(), ticketId);
    this.d.events.append({ projectId, type: 'errors.ticket_status', payload: { ticketId, number: row.number, status }, actor });
    return this.toView(this.ticketRow(ticketId));
  }

  // ------------------------------------------------------------------ the reporter in the repository

  /** Whether the default branch carries the reporter (its marker comment). */
  async reporterStatus(projectId: string): Promise<{ present: boolean }> {
    const project = this.d.projects.get(projectId);
    const found = await git(project.repoPath, ['grep', '-l', '-F', REPORTER_MARKER, project.defaultBranch, '--'], { allowFailure: true, timeoutMs: 15_000 });
    return { present: found.exitCode === 0 && found.stdout.trim() !== '' };
  }

  /** A task for an agent to add the reporter; the open one when it exists. */
  addReporterTask(projectId: string, actor: string, refused?: string): WorkItem {
    const settings = this.settings(projectId);
    const taskId = this.row(projectId)?.reporter_task_id;
    if (taskId && this.d.workItems.onBoard(taskId) && this.d.workItems.get(taskId).state !== 'done') return this.d.workItems.get(taskId);
    const task = this.d.workItems.create({
      projectId,
      type: 'task',
      title: m.srv_core_error_reporter_task_title(),
      description: refused ? `${REPORTER_TASK}\n\nWhy Orqestria opened this task: ${refused} Replace a reporter that does not follow this contract; keep the marker.` : REPORTER_TASK,
      acceptance: [
        `A comment with "${REPORTER_MARKER}" marks the reporter`,
        'Server errors and browser errors are reported in the v1 shape, scrubbed, and never break a response',
        'A test shows that an error thrown in a route is reported',
      ],
      priority: 'high',
      source: actor === ACTOR ? 'errors' : 'user',
    }, actor);
    if (!this.row(projectId)) this.upsert(projectId, settings);
    this.d.db.prepare('UPDATE error_tracking_settings SET reporter_task_id = ?, updated_at = ? WHERE project_id = ?').run(task.id, now(), projectId);
    return task;
  }

  // ------------------------------------------------------------------ helpers

  private window(map: Map<string, number[]>, projectId: string, ms: number): number[] {
    const since = Date.now() - ms;
    const list = (map.get(projectId) ?? []).filter((t) => t > since);
    map.set(projectId, list);
    return list;
  }

  private upsert(projectId: string, s: Omit<ErrorTrackingSettings, 'projectId' | 'sentryInCharge'>): void {
    const timestamp = now();
    this.d.db.prepare(`
      INSERT INTO error_tracking_settings (project_id, enabled, mode, min_level, environments, browser, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET enabled = excluded.enabled, mode = excluded.mode, min_level = excluded.min_level,
        environments = excluded.environments, browser = excluded.browser, updated_at = excluded.updated_at
    `).run(projectId, s.enabled ? 1 : 0, s.mode, s.minLevel, JSON.stringify(s.environments), s.browser ? 1 : 0, timestamp, timestamp);
  }

  /** Whether anyone configured the settings (configure appends errors.configured); the runtime's own row is no choice. */
  private chosen(projectId: string): boolean {
    let known = this.configured.get(projectId);
    if (known === undefined) {
      known = Boolean(this.d.db.prepare("SELECT 1 FROM events WHERE project_id = ? AND type = 'errors.configured' LIMIT 1").get(projectId));
      this.configured.set(projectId, known);
    }
    return known;
  }
  private readonly configured = new Map<string, boolean>();

  private row(projectId: string): SettingsRow | undefined {
    return this.d.db.prepare('SELECT * FROM error_tracking_settings WHERE project_id = ?').get(projectId) as SettingsRow | undefined;
  }

  private ticketRow(id: string): TicketRow {
    return this.d.db.prepare('SELECT * FROM error_tickets WHERE id = ?').get(id) as unknown as TicketRow;
  }

  private linkedWork(row: TicketRow): WorkItem | null {
    const item = row.work_item_id && this.d.workItems.onBoard(row.work_item_id) ? this.d.workItems.get(row.work_item_id) : null;
    return item?.projectId === row.project_id ? item : null;
  }

  private toView(row: TicketRow): ErrorTicket {
    return toTicket(row, this.linkedWork(row));
  }
}

/**
 * After its card is done, a report reopens it only from another release than the one that was
 * running: the fix may be merged while the app still runs the old code. Without release
 * information on either side, any later report counts as a recurrence, as with Sentry.
 */
function isRecurrence(before: string | null, now: string | null): boolean {
  return before === null || now === null || before !== now;
}

function toTicket(row: TicketRow, item: WorkItem | null): ErrorTicket {
  return {
    id: row.id,
    projectId: row.project_id,
    number: row.number,
    status: row.ignored ? 'ignored' : row.resolved_at || item?.state === 'done' ? 'resolved' : 'open',
    kind: row.kind,
    level: row.level,
    type: row.type,
    message: row.message,
    route: row.route,
    method: row.method,
    httpStatus: row.http_status,
    environment: row.environment,
    release: row.release,
    frames: JSON.parse(row.frames) as ErrorFrame[],
    count: row.event_count,
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
    workItemId: row.work_item_id,
    recurrences: row.recurrences,
  };
}

/** What the contract refused in a report, by field name only: the values may hold personal data. */
function refusalOf(json: unknown, issues: Array<{ path: PropertyKey[] }>): string {
  const fields = [...new Set(issues.map((issue) => String(issue.path[0] ?? '')).filter(Boolean))];
  const known = new Set(Object.keys(reportSchema.shape));
  const extra = json && typeof json === 'object' && !Array.isArray(json) ? Object.keys(json).filter((key) => !known.has(key)).slice(0, 20) : [];
  return [
    fields.length ? `The contract refused a report: missing or wrong ${fields.join(', ')}.` : 'The contract refused a report.',
    ...(extra.length ? [`Fields outside the contract: ${extra.join(', ')}.`] : []),
  ].join(' ');
}

/** "TypeError: message", or the type alone for a report without a message (every browser report). */
function headline(type: string, message: string): string {
  return message ? `${type}: ${message}` : type;
}

function bugDescription(t: ErrorTicket): string {
  const lines = [
    `Reported by the app's error reporter (ERR-${t.number}, ${t.kind} error).`,
    headline(t.type, t.message),
    `Level: ${t.level} · events: ${t.count} · environment: ${t.environment ?? 'unknown'}`,
  ];
  if (t.route) lines.push(`Where: ${[t.method, t.route].filter(Boolean).join(' ')}${t.httpStatus ? ` → ${t.httpStatus}` : ''}`);
  if (t.release) lines.push(`Release: ${t.release}`);
  if (t.frames.length) {
    lines.push('');
    for (const f of t.frames.slice(0, 15)) {
      lines.push(`  at ${f.function ?? '?'} (${f.file}${f.line !== null ? `:${f.line}` : ''}${f.column !== null ? `:${f.column}` : ''})${f.inApp ? '' : ' [library]'}`);
    }
  }
  return lines.join('\n').slice(0, 19_000);
}

/** Model input (not translated): what an agent needs to add the reporter to any stack. */
const REPORTER_TASK = [
  "Add Orqestria's error reporter to this app, so its errors reach Orqestria as error tickets.",
  '',
  `1. Mark the reporter's main file with a comment that contains exactly: ${REPORTER_MARKER}`,
  '2. Catch server errors (uncaught exceptions, unhandled rejections, errors in request handlers) and browser errors (window error and unhandledrejection), without a new dependency.',
  '3. Build one report per error, in this JSON shape (contract v1):',
  '   { "v": 1, "kind": "server" | "browser", "level": "warning" | "error" | "fatal", "type": "<error class>", "message": "<at most 2000 characters>",',
  '     "frames": [{ "file": "<path in the repository>", "function": "<name or null>", "line": <n or null>, "column": <n or null>, "inApp": <true for the app\'s own code> }],',
  '     "route": "<route pattern, no query string>", "method": "<HTTP method>", "status": <HTTP status>,',
  '     "environment": "<ORQESTRIA_ENVIRONMENT, or production>", "release": "<ORQESTRIA_RELEASE or null>", "at": "<ISO time>" }',
  '   At most 30 frames and 16 KB per report.',
  '4. Before sending, drop query strings, cookies, headers, bodies and variables, and mask e-mail addresses, IP addresses and token-like values. A server report keeps its scrubbed message. In a browser report:',
  '   - "type" is one of Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError, AggregateError; any other type becomes Error.',
  '   - "message" is empty ("").',
  '   - "route" is only the first segment of the page\'s path: /customers for /customers/kornelia-szabo, and / stays /. The browser cannot know the route pattern, and the rest of a path can hold a name.',
  '   - A frame is kept only when its file is one of the app\'s own built assets on the app\'s own origin (the origin the page runs on, which the browser sends as the Origin header of its POST): under /build/ for Laravel with Vite, under /_next/static/ for Next.js. Its "file" is then that path, without origin, query or fragment. Every other frame is dropped.',
  '   This list is the whole privacy contract: the line stays on this machine\'s standard error, and Orqestria scrubs every report again before it stores it. Do not add scrubbing beyond it.',
  '5. Write each report as one line "orqestria-error <the JSON>" to standard error (no network call), and never let reporting throw or delay a response.',
  '6. Browser errors go to the app\'s own POST /orqestria/errors, which accepts at most 10 reports a minute per instance and 16 KB each and passes them on as kind "browser". Keep that path out of redirects, locale handling and CSRF checks.',
  '7. Add a test that an error thrown in a route produces a report.',
].join('\n');

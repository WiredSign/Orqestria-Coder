import { m } from '@orqestria/i18n';
import { z } from 'zod';
import type { ErrorTrackingService, NativeErrorTicket } from '../errorTracking.ts';
import { DomainError } from '../errors.ts';
import { scrub, type SentryIssueRecord, type SentryService } from '../sentry.ts';
import { applicationOperation } from './agentMcp.ts';
import { redactData, safeDiagnostic } from './diagnostics.ts';
import { listPage, listPageSchema, textPage, textPageSchema } from './paging.ts';

const id = z.string().min(1).max(200);
const issueDetail = z.object({ section: z.literal('sentry'), issueId: id, originalPage: textPageSchema.optional() }).strict();
const schema = z.union([
  listPageSchema.extend({ section: z.literal('tickets') }),
  z.object({ section: z.literal('ticket'), ticketId: id, originalPage: textPageSchema.optional() }).strict(),
  listPageSchema.extend({ section: z.literal('sentry') }),
  issueDetail,
  z.object({ section: z.literal('status') }).strict(),
]);

function nativeSummary(ticket: NativeErrorTicket, workItemId: string | null) {
  return { id: ticket.id, number: ticket.number, status: ticket.status, statusFingerprint: ticket.statusFingerprint,
    kind: ticket.kind, level: ticket.level, type: ticket.type, count: ticket.count, firstSeen: ticket.firstSeen,
    lastSeen: ticket.lastSeen, workItemId, recurrences: ticket.recurrences };
}

function sentrySummary(issue: SentryIssueRecord, workItemId: string | null) {
  return { id: issue.id, shortId: issue.shortId, title: issue.title, level: issue.level, status: issue.status,
    firstSeen: issue.firstSeen, lastSeen: issue.lastSeen, count: issue.eventCount, workItemId, recurrences: issue.recurrences };
}

/** The normalized event is persisted with extra context for the owner UI. Select only diagnostic fields. */
function sentryOriginal(issue: SentryIssueRecord, text: (value: string | null | undefined) => string | null) {
  const event = issue.latestEvent;
  return {
    culprit: text(issue.culprit), release: text(issue.release), environment: text(issue.environment),
    eventId: text(event.eventId), message: text(event.message), platform: text(event.platform), timestamp: text(event.timestamp),
    request: event.request ? { method: text(event.request.method), url: text(event.request.url?.split(/[?#]/, 1)[0]) } : null, // keyword-ok: URL delimiters.
    exceptions: (event.exceptions ?? []).map(exception => ({
      type: text(exception.type), value: text(exception.value),
      frames: exception.frames.map(frame => ({ filename: text(frame.filename), function: text(frame.function),
        lineno: frame.lineno, colno: frame.colno, inApp: frame.inApp })),
    })),
    suspectCommits: issue.suspectCommits.map(commit => ({ sha: commit.sha, subject: text(commit.subject), date: commit.date, file: text(commit.file) })),
  };
}

export function errorApplicationOperation(errors: ErrorTrackingService, sentry: SentryService, privateRoot: string) {
  // Error ingestion already scrubs these records. Keep the same redaction for legacy stored diagnostic fields.
  const diagnostic = (value: unknown) => redactData(value, privateRoot);
  const text = (value: string | null | undefined) => value == null ? null : scrub(safeDiagnostic(value, privateRoot));
  return applicationOperation({
    name: 'read_project_errors',
    description: 'Read project native error tickets, cached Sentry issues or reporting status. Task sessions only see linked visible work. Follow nextOffset with snapshotHash. Pass originalPage for paginated JSON detail.',
    schema, readOnly: true, readOnlyEffect: true, // Native tickets and the cached Sentry state only: no network call.
    execute(input, ctx) {
      const { projectId, owner } = ctx.authority;
      const { section } = input;
      if (section === 'status') {
        const settings = errors.settings(projectId);
        return { native: { enabled: settings.enabled, mode: settings.mode, minLevel: settings.minLevel,
          environments: settings.environments, browser: settings.browser, sentryInCharge: settings.sentryInCharge },
          sentry: sentry.cachedStatus(projectId) };
      }
      const visible = ctx.visibleWorkItemIds();
      const allowed = owner.type === 'work_item' ? [...visible] : undefined;
      const linked = (id: string | null) => id && visible.has(id) ? id : null;
      const scope = { projectId, owner, section };
      if (section === 'tickets') {
        const { section: _, ...page } = input;
        return listPage(errors.ticketsWithStatus(projectId, allowed).map(ticket => ({
          ...nativeSummary(ticket, linked(ticket.workItemId)), type: text(ticket.type),
        })), page, scope);
      }
      if (section === 'ticket') {
        const ticket = errors.ticket(projectId, input.ticketId, allowed);
        if (!ticket) throw new DomainError('not_found', m.srv_core_error_ticket_not_found());
        const original = diagnostic({
          message: text(ticket.message), route: text(ticket.route?.split(/[?#]/, 1)[0]), method: ticket.method, httpStatus: ticket.httpStatus, // keyword-ok: URL delimiters.
          environment: ticket.environment, release: ticket.release,
          frames: ticket.frames.map(frame => ({ file: frame.file, function: frame.function, line: frame.line, column: frame.column, inApp: frame.inApp })),
        });
        return { ticket: { ...nativeSummary(ticket, linked(ticket.workItemId)), type: text(ticket.type) },
          ...pagedOriginal(original, input.originalPage) };
      }
      if ('issueId' in input) {
        const issue = sentry.scopedIssues(projectId, allowed, input.issueId)[0];
        if (!issue) throw new DomainError('not_found', m.srv_application_sentry_issue_not_found());
        return { issue: diagnostic(sentrySummary(issue, linked(issue.workItemId))),
          ...pagedOriginal(sentryOriginal(issue, text), input.originalPage) };
      }
      const { section: _, ...page } = input;
      const issues = sentry.scopedIssues(projectId, allowed);
      return listPage(issues.map(issue => diagnostic(sentrySummary(issue, linked(issue.workItemId)))), page, scope);
    },
  });
}

function pagedOriginal(original: unknown, page?: z.infer<typeof textPageSchema>) {
  const json = JSON.stringify(original);
  return page || json.length > 12_000 ? { originalPage: textPage(json, page) } : { original };
}

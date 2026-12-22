import { m } from '@orqestria/i18n';
import { z } from 'zod';
import type { AgentRegistry } from './agents.ts';
import { redactData, safeDiagnostic } from './application/diagnostics.ts';
import { assertReadableWorkItem, visibleWorkItemIds } from './application/ownership.ts';
import { applicationHash, listPage, listPageSchema, textPage, textPageSchema, type ListPageRequest, type TextPageRequest } from './application/paging.ts';
import type { Attachment, AttachmentStore } from './attachments.ts';
import type { ChatService } from './chat.ts';
import type { ChatTask, ChatTaskStatus } from './chatTasks.ts';
import type { ConversationService } from './conversation.ts';
import type { Db } from './db.ts';
import { DomainError } from './errors.ts';
import { LOG_TAIL } from './execution/backend.ts';
import type { Orchestrator, Run } from './orchestrator.ts';
import type { PublishAuthorityContext, PublishRunScope } from './publish/agentAuthority.ts';
import { PRIORITIES, STATES, WORK_ITEM_TYPES, type WorkItem, type WorkItemStore } from './workItems.ts';

const id = z.string().min(1).max(200);
export const workItemId = id;
const taskStatuses = ['choosing', 'consulting', 'specifying', 'awaiting_start', 'created', 'running', 'unblocking', 'awaiting_unblock',
  'awaiting_merge', 'merging', 'done', 'failed', 'cancelled'] as const satisfies readonly ChatTaskStatus[];
const workSections = ['detail', 'runs', 'attempts', 'reviews', 'executions', 'events', 'conversations', 'attachments', 'artifacts', 'relations'] as const;
const taskSections = ['detail', 'workItems', 'messages', 'history', 'artifacts', 'attachments'] as const;
const queryPage = { offset: listPageSchema.shape.offset, limit: textPageSchema.shape.limit,
  snapshotHash: listPageSchema.shape.snapshotHash, contentHash: textPageSchema.shape.contentHash, field: id.optional(), recordId: id.optional() };
export const readSchemas = {
  list_work_status: listPageSchema.extend({ state: z.enum(STATES).optional(), type: z.enum(WORK_ITEM_TYPES).optional(), priority: z.enum(PRIORITIES).optional(), archived: z.boolean().optional() }),
  get_work_item_status: z.object({ workItemId }).strict(),
  read_work_item: z.object({ workItemId, section: z.enum(workSections).default('detail'), runId: id.optional(), ...queryPage }).strict(),
  read_execution_log: z.object({ workItemId, executionId: id.optional(), tail: z.number().int().min(500).max(20_000).optional(),
    field: z.enum(['log', 'answer']).optional(), ...textPageSchema.shape }).strict(),
  list_tasks: listPageSchema.extend({ scope: z.enum(['conversation', 'project']).optional(), status: z.enum(taskStatuses).optional(),
    path: z.enum(['chat', 'board']).optional(), dismissed: z.boolean().optional() }),
  get_task: z.object({ taskId: id, section: z.enum(taskSections).default('detail'), ...queryPage }).strict(),
};
type ReadTool = keyof typeof readSchemas;
type ReadInput<T extends ReadTool> = z.infer<(typeof readSchemas)[T]>;
export interface WorkStatusQueryDeps {
  db: Db;
  privateRoot: string;
  workItems(): WorkItemStore;
  orchestrator(): Orchestrator;
  chat(): ChatService;
  agents(): AgentRegistry;
  attachments(): AttachmentStore;
  conversation(): ConversationService;
}
export interface WorkQueryContext extends PublishAuthorityContext {
  readonly binding: Readonly<NonNullable<PublishRunScope['publish']>>;
}
type Row = { id: string | number } & Record<string, unknown>;
type QueryPage = ListPageRequest & TextPageRequest & { recordId?: string; field?: string };
// A revision lead can quote a peer's findings while producing the same frozen artifact.
const executionVisibility = `(e.attempt_id NOT IN (SELECT value FROM json_each(?))
  OR (e.role = 'reviewer' AND e.agent_id = ?))`;
const badPage = () => new DomainError('validation_error', m.srv_application_invalid_page());
const missingRow = () => new DomainError('not_found', m.srv_work_status_record_not_found());
const missingRun = () => new DomainError('not_found', m.srv_work_run_not_found());
const missingTask = () => new DomainError('not_found', m.srv_work_task_not_found());
const clip = (text: string | null | undefined, max: number) => text == null ? null : text.length > max ? `${text.slice(0, max)}…` : text;
const pageArgs = ({ offset, limit, snapshotHash }: ListPageRequest) => ({ offset, limit, snapshotHash });
const textArgs = ({ offset, limit, contentHash }: TextPageRequest) => ({ offset, limit, contentHash });
const byTime = <T extends { id: string; createdAt: string }>(a: T, b: T) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
const byUpdate = <T extends { id: string; updatedAt: string }>(a: T, b: T) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);

function encode(value: unknown) {
  return typeof value === 'string' ? { encoding: 'text', text: value } : { encoding: 'json', text: JSON.stringify(value) };
}

/** The list is of complete projected records. Large values are separately page-readable. */
function boundedRow(row: Row) {
  const result: Row = { id: row.id }, deferredFields: Record<string, object> = {};
  let remaining = 1600;
  for (const [key, value] of Object.entries(row)) {
    if (key === 'id' || value === undefined) continue;
    const { text, encoding } = encode(value);
    if (text.length <= remaining) {
      result[key] = value;
      remaining -= text.length;
    } else {
      deferredFields[key] = { encoding, totalChars: text.length, contentHash: applicationHash(text) };
    }
  }
  return Object.keys(deferredFields).length ? { ...result, deferredFields } : result;
}

function readRows(rows: Row[], input: QueryPage, scope: object, single = false) {
  const selected = input.recordId === undefined ? rows : rows.filter(row => String(row.id) === input.recordId);
  if (input.recordId !== undefined && !selected.length) throw missingRow();
  if (input.field !== undefined) {
    if (input.snapshotHash !== undefined || (!single && input.recordId === undefined)) throw badPage();
    const row = selected[0];
    if (!row || !Object.hasOwn(row, input.field) || row[input.field] === undefined) throw missingRow();
    const { text, encoding } = encode(row[input.field]);
    return { recordId: row.id, field: input.field, encoding, ...textPage(text, textArgs(input)) };
  }
  if (input.contentHash !== undefined) throw badPage();
  return listPage(selected.map(boundedRow), pageArgs(input), { ...scope, recordId: input.recordId });
}

/** Work is attributed to host-owned rows before it is projected, hashed, or paged. */
export class WorkStatusQueries {
  private readonly d: WorkStatusQueryDeps;
  private readonly context: WorkQueryContext;
  constructor(deps: WorkStatusQueryDeps, context: WorkQueryContext) { this.d = deps; this.context = context; }

  private get projectId() { return this.context.projectId; }
  private get engine() { return this.d.orchestrator(); }
  private diagnostic(text: string) { return safeDiagnostic(text, this.d.privateRoot); }
  private diagnosticData(value: unknown) { return redactData(value, this.d.privateRoot); }
  private diagnosticNullable(text: string | null) { return text === null ? null : this.diagnostic(text); }
  private get fromHub() { return this.context.owner.type === 'chat_reply'; }
  private archived() { return this.fromHub ? this.d.workItems().list(this.projectId, { archived: true }) : []; }
  private visible(includeArchive = false) {
    const ids = visibleWorkItemIds(this.d.workItems(), this.context);
    if (includeArchive) for (const item of this.archived()) ids.add(item.id);
    return ids;
  }
  private item(id: string) {
    return this.archived().find(item => item.id === id) ?? assertReadableWorkItem(this.d.workItems(), this.context, id);
  }
  private get reviewer() { return this.context.binding.kind === 'task' && this.context.binding.role === 'reviewer' ? this.context.binding : null; }

  private agentName(id: string | null | undefined): string | null {
    if (!id) return null;
    try { return this.d.agents().get(id).name; } catch { return null; }
  }

  private runs(item: WorkItem) { return this.engine.runsForWorkItem(this.projectId, item.id); }

  /**
   * Review storage carries a frozen artifact hash, and executions carry their attempt. Protect
   * both routes, including reassigned reviews of the same content and aggregates on those attempts.
   */
  private protectedReview() {
    const reviewer = this.reviewer;
    if (!reviewer) return null;
    const current = this.d.db.prepare(`SELECT a.id, a.run_id AS runId, a.created_at AS createdAt, t.content_hash AS artifactHash, r.work_item_id AS workItemId
      FROM phase_attempts a JOIN runs r ON r.id = a.run_id LEFT JOIN artifacts t ON t.id = a.artifact_id AND t.run_id = r.id
      WHERE a.id = ? AND r.project_id = ?`).get(reviewer.attemptId, this.projectId) as
      { id: string; runId: string; createdAt: string; artifactHash: string | null; workItemId: string } | undefined;
    if (!current) throw missingRun();
    const attempts = this.d.db.prepare(`SELECT DISTINCT a.id, r.id AS runId, r.work_item_id AS workItemId, a.created_at AS createdAt
      FROM phase_attempts a JOIN runs r ON r.id = a.run_id
      LEFT JOIN artifacts t ON t.id = a.artifact_id AND t.run_id = r.id
      LEFT JOIN reviews v ON v.attempt_id = a.id
      WHERE r.project_id = ? AND (a.id = ? OR t.content_hash = ? OR v.artifact_hash = ?)`)
      .all(this.projectId, current.id, current.artifactHash, current.artifactHash) as Array<Omit<typeof current, 'artifactHash'>>;
    return { current, attempts, ids: new Set(attempts.map(a => a.id)), runs: new Set(attempts.map(a => a.runId)) };
  }

  private summary(item: WorkItem, run: Run | null, visible: Set<string>, protection: ReturnType<WorkStatusQueries['protectedReview']>) {
    return { id: item.id, title: item.title, type: item.type, state: item.state, priority: item.priority, archivedAt: item.archivedAt,
      parentId: item.parentId && visible.has(item.parentId) ? item.parentId : null, updatedAt: item.updatedAt,
      lead: this.agentName(run?.leadAgentId ?? item.preferredLeadAgentId),
      run: workRunSummary(run, 600, this.d.privateRoot, !!run && !!protection?.runs.has(run.id)) };
  }

  listWork(input: ReadInput<'list_work_status'>) {
    const visible = this.visible(input.archived), protection = this.protectedReview();
    const items = (input.archived ? this.archived() : this.d.workItems().list(this.projectId)).filter(item => visible.has(item.id)
      && (!input.state || item.state === input.state) && (!input.type || item.type === input.type) && (!input.priority || item.priority === input.priority))
      .sort(byUpdate).map(item => this.summary(item, this.engine.latestRun(item.id), visible, protection));
    const { items: workItems, ...page } = listPage(items, { ...pageArgs(input), limit: input.limit ?? 100 },
      { projectId: this.projectId, state: input.state, type: input.type, priority: input.priority, archived: input.archived === true });
    return { workItems, ...page };
  }

  private detail(item: WorkItem, visible: Set<string>) {
    // The brief and explicit task settings belong here; internal workflow/recovery state has no public contract.
    return { id: item.id, title: item.title, type: item.type, state: item.state, priority: item.priority, archivedAt: item.archivedAt,
      parentId: item.parentId && visible.has(item.parentId) ? item.parentId : null,
      description: item.description, acceptance: item.acceptance, acceptanceChecks: item.acceptanceChecks,
      template: item.template, lead: this.agentName(item.preferredLeadAgentId), preferredLeadAgentId: item.preferredLeadAgentId,
      allocationMode: item.allocationMode, manualReviewerIds: item.manualReviewerIds, approvalPhases: item.approvalPhases,
      source: item.source, version: item.version, dueAt: item.dueAt ?? null, createdAt: item.createdAt, updatedAt: item.updatedAt };
  }

  private relations(item: WorkItem, visible: Set<string>): Row[] {
    const store = this.d.workItems(), relations: Row[] = [];
    if (item.parentId && visible.has(item.parentId)) {
      const parent = store.get(item.parentId);
      relations.push({ id: `parent:${parent.id}`, workItemId: parent.id, kind: 'parent', title: parent.title, state: parent.state });
    }
    for (const [kind, items] of [['child', store.children(item.id)], ['dependency', store.dependencies(item.id)]] as const) {
      for (const related of items.filter(candidate => visible.has(candidate.id)).sort(byTime)) {
        relations.push({ id: `${kind}:${related.id}`, workItemId: related.id, kind, title: related.title, state: related.state });
      }
    }
    return relations;
  }

  private runRow(run: Run, protection: ReturnType<WorkStatusQueries['protectedReview']>): Row {
    const row = { id: run.id, workItemId: run.workItemId, template: run.template, phases: run.phases, state: run.state,
      currentPhaseIndex: run.currentPhaseIndex, leadAgentId: run.leadAgentId, budget: run.budget,
      workflowId: run.workflowId, workflowVersion: run.workflowVersion, createdAt: run.createdAt, updatedAt: run.updatedAt };
    if (protection?.runs.has(run.id)) return { ...row, reviewContentWithheld: true };
    return { ...row, executionCount: run.executionCount, agentExchangeCount: run.agentExchangeCount,
      blockedReason: this.diagnosticNullable(run.blockedReason), blockedDetail: this.diagnosticData(run.blockedDetail), progress: run.progress };
  }

  private attemptRows(runs: Run[], protection: ReturnType<WorkStatusQueries['protectedReview']>) {
    return runs.flatMap(run => this.engine.attempts(run.id).map(attempt => {
      const row = { id: attempt.id, runId: attempt.runId, phase: attempt.phase, attempt: attempt.attempt,
        leadAgentId: attempt.leadAgentId, reviewerAgentIds: attempt.reviewerAgentIds, artifactId: attempt.artifactId, createdAt: attempt.createdAt };
      if (protection?.ids.has(attempt.id) || protection?.attempts.some(protectedAttempt =>
        protectedAttempt.runId === run.id && protectedAttempt.createdAt <= attempt.updatedAt)) {
        return { ...row, outcome: undefined, state: undefined, updatedAt: undefined, reviewContentWithheld: true };
      }
      return { ...row, state: attempt.state, updatedAt: attempt.updatedAt, findings: this.diagnosticData(attempt.findings),
        outcome: this.diagnosticNullable(attempt.outcome), recoveryRequired: attempt.selection.recoveryRequired === true,
        recoveryAccepted: attempt.selection.recoveryAccepted === true };
    }));
  }

  private reviewRows(attempts: ReturnType<WorkStatusQueries['attemptRows']>, protection: ReturnType<WorkStatusQueries['protectedReview']>) {
    return attempts.flatMap(attempt => this.engine.reviews(attempt.id).sort(byTime).filter(review =>
      review.reviewerAgentId === this.context.agentId || (!protection?.ids.has(attempt.id) && (!protection?.current.artifactHash || review.artifactHash !== protection.current.artifactHash)))
      .map(review => ({ ...review, summary: this.diagnostic(review.summary), findings: this.diagnosticData(review.findings), missingSkills: review.missingSkills,
        runId: attempt.runId, attemptId: attempt.id, phase: attempt.phase, reviewer: this.agentName(review.reviewerAgentId) })));
  }

  private executionVisibilityArgs(protection: ReturnType<WorkStatusQueries['protectedReview']>) {
    return [JSON.stringify([...(protection?.ids ?? [])]), this.context.agentId] as const;
  }

  private executionRows(runs: Run[], protection: ReturnType<WorkStatusQueries['protectedReview']>): Array<Row & { id: string; runId: string; attemptId: string; agent: string | null }> {
    const visible = protection ? new Set((this.d.db.prepare(`SELECT e.id FROM executions e WHERE e.project_id = ?
      AND e.run_id IN (SELECT value FROM json_each(?)) AND ${executionVisibility}`)
      .all(this.projectId, JSON.stringify(runs.map(run => run.id)), ...this.executionVisibilityArgs(protection)) as Array<{ id: string }>)
      .map(row => row.id)) : null;
    return runs.flatMap(run => this.engine.executions(run.id).filter(e => !visible || visible.has(String(e.id)))
      .map(e => ({ ...e, id: String(e.id), attemptId: String(e.attemptId), runId: run.id, agent: this.agentName(String(e.agentId)) })));
  }

  private events(item: WorkItem, runs: Run[], protection: ReturnType<WorkStatusQueries['protectedReview']>, runId?: string) {
    const runIds = JSON.stringify(runs.map(run => run.id));
    const rows = this.d.db.prepare(`SELECT ev.id, ev.type, ev.actor, ev.created_at AS at,
      COALESCE(json_extract(ev.payload,'$.runId'), a.run_id, e.run_id, va.run_id, t.run_id) AS runId,
      COALESCE(a.id, e.attempt_id, va.id) AS attemptId, json_extract(ev.payload,'$.artifactHash') AS artifactHash
      FROM events ev
      LEFT JOIN phase_attempts a ON a.id = json_extract(ev.payload,'$.attemptId')
      LEFT JOIN executions e ON e.id = json_extract(ev.payload,'$.executionId') AND e.project_id = ev.project_id
      LEFT JOIN reviews v ON v.id = json_extract(ev.payload,'$.reviewId')
      LEFT JOIN phase_attempts va ON va.id = v.attempt_id
      LEFT JOIN artifacts t ON t.id = json_extract(ev.payload,'$.artifactId') AND t.project_id = ev.project_id
      WHERE ev.project_id = ? AND (COALESCE(json_extract(ev.payload,'$.workItemId'), json_extract(ev.payload,'$.workItem.id')) = ?
        OR COALESCE(json_extract(ev.payload,'$.runId'), a.run_id, e.run_id, va.run_id, t.run_id) IN (SELECT value FROM json_each(?)))
      ORDER BY ev.id`).all(this.projectId, item.id, runIds) as Array<{
        id: number; type: string; actor: string; at: string; runId: string | null; attemptId: string | null; artifactHash: string | null;
      }>;
    const protectedSince = protection?.attempts.filter(a => a.workItemId === item.id).map(a => a.createdAt).sort()[0];
    return rows.flatMap(event => {
      const linkedRun = event.runId;
      if (linkedRun && !runs.some(run => run.id === linkedRun) || runId && linkedRun !== runId) return [];
      if (protection && (event.attemptId && protection.ids.has(event.attemptId)
        || protection.current.artifactHash && event.artifactHash === protection.current.artifactHash
        || protectedSince && event.at >= protectedSince && (!linkedRun || protection.runs.has(linkedRun)))) return [];
      return [{ id: event.id, type: event.type, actor: this.diagnostic(event.actor), at: event.at, runId: linkedRun, payloadIncluded: false }];
    });
  }

  private artifactIds(runs: Run[]) {
    return runs.flatMap(run => (this.d.db.prepare('SELECT id FROM artifacts WHERE project_id = ? AND run_id = ? ORDER BY created_at, rowid')
      .all(this.projectId, run.id) as Array<{ id: string }>).map(({ id }) => ({ id, runId: run.id })));
  }

  private artifactRows(runs: Run[]): Row[] {
    return this.artifactIds(runs).map(({ id, runId }) => {
      const { content, contentHash, ...row } = this.engine.artifact(id);
      const attachmentIds = this.d.attachments().forOwner('preview', id).filter(a => a.projectId === this.projectId).map(a => a.id);
      return { ...row, runId, artifactHash: contentHash, content: this.diagnostic(content), attachmentIds };
    });
  }

  private workAttachments(item: WorkItem, runs: Run[], input: ReadInput<'read_work_item'>) {
    const store = this.d.attachments();
    const linked = input.runId ? [] : store.forOwner('work_item', item.id);
    const previews = this.artifactIds(runs).flatMap(artifact => store.forOwner('preview', artifact.id));
    return this.attachmentRows([...new Map([...linked, ...previews].map(a => [a.id, a])).values()], input);
  }

  private attachmentRows(attachments: Attachment[], input: QueryPage) {
    return attachments.filter(a => a.projectId === this.projectId).map(attachment => ({
      ...attachment, textSource: this.d.attachments().extractionInfo(attachment),
      ...(input.field === 'text' && attachment.id === input.recordId ? { text: this.diagnostic(this.d.attachments().extractedText(attachment)) } : {}),
    }));
  }

  readWork(input: ReadInput<'read_work_item'>) {
    const item = this.item(input.workItemId), protection = this.protectedReview();
    const allRuns = this.runs(item), runs = input.runId ? allRuns.filter(run => run.id === input.runId) : allRuns;
    if (input.runId && !runs.length) throw missingRun();
    if (input.runId && (input.section === 'detail' || input.section === 'relations')) throw badPage();
    let rows: Row[];
    switch (input.section) {
      case 'detail': rows = [this.detail(item, this.visible(true))]; break;
      case 'runs': rows = runs.map(run => this.runRow(run, protection)); break;
      case 'attempts': rows = this.attemptRows(runs, protection); break;
      case 'reviews': rows = this.reviewRows(this.attemptRows(runs, protection), protection); break;
      case 'executions': rows = this.executionRows(runs, protection); break;
      case 'events': rows = this.events(item, runs, protection, input.runId); break;
      case 'artifacts': rows = this.artifactRows(runs); break;
      case 'relations': rows = this.relations(item, this.visible(true)); break;
      case 'attachments': rows = this.workAttachments(item, runs, input); break;
      case 'conversations': {
        const protectedSince = protection?.attempts.filter(a => a.workItemId === item.id).map(a => a.createdAt).sort()[0];
        rows = [
          ...(input.runId ? [] : this.d.conversation().comments(item.id).filter(comment => !protectedSince || comment.createdAt < protectedSince)
            .map(comment => ({ ...comment, body: this.diagnostic(comment.body) }))),
          ...this.executionRows(runs, protection).filter(e => e['role'] === 'lead' && e['state'] === 'succeeded')
            .map(e => ({ id: e.id, kind: 'lead', executionId: e.id, runId: e.runId, attemptId: e.attemptId, createdAt: String(e['finishedAt'] ?? e['startedAt']) })),
          ...this.reviewRows(this.attemptRows(runs, protection), protection)
            .map(r => ({ id: r.id, kind: 'review', reviewId: r.id, runId: r.runId, attemptId: r.attemptId, createdAt: r.createdAt })),
        ].sort(byTime);
        break;
      }
    }
    return readRows(rows, input, { projectId: this.projectId, workItemId: item.id, section: input.section, runId: input.runId }, input.section === 'detail');
  }

  legacyWork(input: ReadInput<'get_work_item_status'>) {
    const item = this.item(input.workItemId), protection = this.protectedReview(), visible = this.visible(true);
    const runs = this.runs(item), run = runs[0] ?? null, latest = run ? [run] : [];
    const attempts = this.attemptRows(latest, protection), reviews = this.reviewRows(attempts, protection);
    const executions = this.executionRows(latest, protection), events = this.events(item, runs, protection);
    const attemptPreviews = attempts.slice(-10).map(attempt => ({
      id: attempt.id, phase: attempt.phase, attempt: attempt.attempt, state: attempt.state ?? null, outcome: clip(attempt.outcome, 600),
      outcomeTruncated: (attempt.outcome?.length ?? 0) > 600, lead: this.agentName(attempt.leadAgentId),
      reviewers: attempt.reviewerAgentIds.map(id => this.agentName(id)).filter(Boolean), updatedAt: attempt.updatedAt ?? null,
      ...('reviewContentWithheld' in attempt ? { reviewContentWithheld: true } : {}),
    }));
    const detail = this.detail(item, visible);
    const dependencies = this.relations(item, visible).filter(r => r.kind === 'dependency');
    const blockedDetail = run && !protection?.runs.has(run.id) ? this.diagnosticData(run.blockedDetail) : null;
    const detailCut = JSON.stringify(blockedDetail).length > 4000;
    return {
      workItem: { ...this.summary(item, null, visible, protection), run: undefined, description: clip(detail.description, 4000),
        acceptance: (detail.acceptance as string[]).slice(0, 30).map(text => clip(text, 1000)) },
      dependencies: dependencies.slice(0, 50)
        .map(r => ({ id: r.workItemId, title: r.title, state: r.state })),
      run: run ? { ...workRunSummary(run, 4000, this.d.privateRoot, !!protection?.runs.has(run.id)), phases: run.phases, blockedDetail: detailCut ? null : blockedDetail,
        blockedDetailTruncated: detailCut } : null,
      attempts: attemptPreviews,
      reviews: reviews.slice(-6).map(r => ({ id: r.id, attemptId: r.attemptId, phase: r.phase, reviewer: r.reviewer, verdict: r.verdict,
        summary: clip(r.summary, 800), summaryTruncated: r.summary.length > 800 })),
      executions: executions.slice(-8).map(e => ({ id: e.id, attemptId: e.attemptId, role: e['role'], agent: e.agent, provider: e['provider'],
        model: e['model'], state: e['state'], errorClass: e['errorClass'], startedAt: e['startedAt'], finishedAt: e['finishedAt'] })),
      events: events.slice(-15).map(e => ({ type: e.type, actor: e.actor, at: e.at })),
      summary: { descriptionTruncated: detail.description.length > 4000,
        acceptanceTruncated: item.acceptance.length > 30 || item.acceptance.some(text => text.length > 1000),
        latestRunOnly: true, latestRunId: run?.id ?? null, totals: { runs: runs.length, attempts: attempts.length, reviews: reviews.length,
          executions: executions.length, events: events.length, dependencies: dependencies.length }, continuationTool: 'read_work_item', sections: workSections },
    };
  }

  readExecution(input: ReadInput<'read_execution_log'>) {
    const item = this.item(input.workItemId), protection = this.protectedReview();
    const row = this.d.db.prepare(`SELECT e.id, e.attempt_id AS attemptId, e.role, e.agent_id AS agentId, e.provider, e.state,
      e.error_class AS errorClass, e.answer, e.log, e.started_at AS startedAt, e.finished_at AS finishedAt
      FROM executions e JOIN runs r ON r.id = e.run_id WHERE r.work_item_id = ? AND r.project_id = ? AND e.project_id = ?
      AND (? IS NULL OR e.id = ?) AND ${executionVisibility}
      ORDER BY e.started_at DESC, e.rowid DESC LIMIT 1`).get(item.id, this.projectId, this.projectId, input.executionId ?? null,
        input.executionId ?? null, ...this.executionVisibilityArgs(protection)) as
      { id: string; attemptId: string; role: string; agentId: string; provider: string; state: string; errorClass: string | null;
        answer: string | null; log: string; startedAt: string; finishedAt: string | null } | undefined;
    if (!row) throw missingRun();
    const { id, attemptId, agentId, answer, log, ...status } = row;
    const meta = { executionId: id, attemptId, ...status, agent: this.agentName(agentId) };
    const safeAnswer = this.diagnosticNullable(answer), safeLog = this.diagnostic(log);
    const logSourceMayBeLimited = row.state === 'running' || log.length >= LOG_TAIL;
    if (input.field) {
      if (input.tail !== undefined) throw badPage();
      return { ...meta, field: input.field, source: 'stored', sourceMayBeLimited: input.field === 'log' && logSourceMayBeLimited, present: input.field === 'log' || answer !== null,
        ...textPage(input.field === 'log' ? safeLog : safeAnswer ?? '', textArgs(input)) };
    }
    if (input.offset !== undefined || input.limit !== undefined || input.contentHash !== undefined) throw badPage();
    const tail = input.tail ?? 6000;
    return { ...meta, answer: clip(safeAnswer, 2000), log: safeLog.slice(-tail), truncated: safeLog.length > tail,
      answerTruncated: (safeAnswer?.length ?? 0) > 2000, logSourceMayBeLimited };
  }

  private canReadTask(task: ChatTask, visible: Set<string>, protection: ReturnType<WorkStatusQueries['protectedReview']>) {
    return task.projectId === this.projectId && (this.fromHub || (task.workItemIds.length > 0
      && task.workItemIds.every(id => visible.has(id) && !protection?.attempts.some(a => a.workItemId === id))));
  }

  taskSummary(task: ChatTask, visible = this.visible(this.fromHub)) {
    const items = task.workItemIds.filter(id => visible.has(id)).map(id => {
      const item = this.d.workItems().get(id);
      return { id, title: item.title, state: item.state };
    });
    const error = this.diagnosticNullable(task.error), question = task.question ? this.diagnostic(task.question.text) : null;
    return { id: task.id, conversationId: this.fromHub ? task.conversationId : null, title: task.title,
      status: task.status, path: task.path, error: clip(error, 600), errorTruncated: (error?.length ?? 0) > 600, failure: task.failure?.kind ?? null,
      question: task.question ? { kind: task.question.kind, text: clip(question, 1000) } : null, questionTruncated: (question?.length ?? 0) > 1000,
      workItems: items.slice(0, 50), workItemsTotal: items.length, continuationTool: 'get_task', updatedAt: task.updatedAt };
  }

  listTasks(input: ReadInput<'list_tasks'>) {
    const owner = this.context.owner, conversation = input.scope !== 'project' && owner.type === 'chat_reply' ? owner.conversationId : null;
    const visible = this.visible(this.fromHub), protection = this.protectedReview(), store = this.d.chat().tasks;
    const tasks = conversation ? store.list(conversation) : store.listProject(this.projectId, this.fromHub ? input.dismissed ?? false : false);
    const eligible = tasks.filter(task => this.canReadTask(task, visible, protection) && (!input.status || task.status === input.status)
      && (!input.path || task.path === input.path) && (input.dismissed === undefined || input.dismissed === task.dismissed));
    if (!conversation) eligible.sort(byUpdate);
    const { items, ...page } = listPage(eligible.map(task => this.taskSummary(task, visible)),
      { ...pageArgs(input), limit: input.limit ?? (conversation ? 200 : 30) },
      { projectId: this.projectId, conversation, status: input.status, path: input.path, dismissed: input.dismissed });
    return { tasks: items, ...page };
  }

  readTask(input: ReadInput<'get_task'>) {
    const chat = this.d.chat(), visible = this.visible(true), protection = this.protectedReview();
    const task = chat.tasks.get(input.taskId);
    if (!this.canReadTask(task, visible, protection)) throw missingTask();
    const fromHub = this.fromHub;
    const section = input.section;
    const items = task.workItemIds.filter(id => visible.has(id)).map(id => this.d.workItems().get(id));
    let rows: Row[] = [];
    switch (section) {
      case 'detail':
        rows = [{ id: task.id, title: task.title, status: task.status, path: task.path, autonomy: task.autonomy,
          summary: this.diagnostic(task.summary), error: this.diagnosticNullable(task.error), failure: this.diagnosticData(task.failure), question: this.diagnosticData(task.question),
          dismissed: task.dismissed, createdAt: task.createdAt, updatedAt: task.updatedAt, workItemsTotal: items.length,
          conversationId: fromHub ? task.conversationId : null, messagesAvailable: fromHub }];
        break;
      case 'workItems':
        rows = items.map(item => this.summary(item, this.engine.latestRun(item.id), visible, protection));
        break;
      case 'history':
        rows = (this.d.db.prepare(`SELECT id, type, actor, created_at AS at FROM events WHERE project_id = ?
          AND json_extract(payload,'$.taskId') = ? AND json_extract(payload,'$.conversationId') = ? ORDER BY id`)
          .all(this.projectId, task.id, task.conversationId) as unknown as Row[]).map(row => ({ ...row, payloadIncluded: false }));
        break;
      case 'artifacts': rows = this.artifactRows(items.flatMap(item => this.runs(item))); break;
      case 'messages':
      case 'attachments': {
        // Hub conversations can combine multiple independent pieces of work and unstructured messages.
        if (!fromHub) break;
        const messages = chat.messages(task.conversationId).filter(message => message.taskId === task.id || message.id === task.originMessageId);
        rows = section === 'messages' ? messages.map(message => ({
          id: message.id, role: message.role, author: this.diagnostic(message.author), kind: message.kind, status: message.status,
          content: this.diagnostic(message.content), error: this.diagnosticNullable(message.error), failure: this.diagnosticData(message.failure),
          note: this.diagnosticData(message.note), createdAt: message.createdAt, attachmentIds: message.attachments.filter(a => a.projectId === this.projectId).map(a => a.id),
        })) : this.attachmentRows([...new Map(messages.flatMap(message => message.attachments).map(a => [a.id, a])).values()], input);
        break;
      }
    }
    return { ...readRows(rows, input, { projectId: this.projectId, taskId: task.id, section }, section === 'detail'),
      ...(!fromHub && (section === 'messages' || section === 'attachments') ? { scopeExcluded: true } : {}) };
  }
}

export function workRunSummary(run: Run | null, reasonChars: number, privateRoot: string, withheld = false) {
  if (!run) return null;
  const reason = withheld || run.blockedReason === null ? null : safeDiagnostic(run.blockedReason, privateRoot);
  return { id: run.id, state: run.state, phase: run.phases[run.currentPhaseIndex] ?? null, blockedReason: clip(reason, reasonChars),
    blockedReasonTruncated: (reason?.length ?? 0) > reasonChars, blockedCode: withheld ? null : run.blockedDetail?.code ?? null,
    executions: withheld ? null : run.executionCount, maxExecutions: run.budget.maxExecutions, updatedAt: run.updatedAt,
    ...(withheld ? { reviewContentWithheld: true } : {}) };
}

/**
 * Task conversation (MASTER-PRD "Kanban and controls"): a person can post an informational
 * comment, a change request that invalidates the current phase, or an urgent stop. Agents'
 * contributions (lead summaries, reviews) and run milestones are merged into one timeline.
 */
import { randomUUID } from 'node:crypto';
import { m, type LocalizedString } from '@orqestria/i18n';
import type { AgentRegistry } from './agents.ts';
import type { BlockDetail } from './blockReasons.ts';
import { boardThreshold } from './boardSettings.ts';
import { now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import { GoLiveStore } from './golive/store.ts';
import { entryBody, entryLink, entryTitle, type EntryLink } from './golive/words.ts';
import { isAutomatedActor, type Orchestrator } from './orchestrator.ts';
import { commandLine, testsOf, type TestsResult } from './testCommand.ts';
import type { WorkItemStore } from './workItems.ts';
import { readableAnswer, stripGoalMarkers } from './workflow/reviews.ts';
import { reuseDecisionMode, type ReuseDecision } from './workflow/reuse.ts';
import { phaseName, type PhaseId } from './workflow/templates.ts';

export type CommentKind = 'comment' | 'change_request' | 'stop';

export interface Comment {
  id: string;
  workItemId: string;
  author: string;
  kind: CommentKind;
  body: string;
  createdAt: string;
}

export interface TimelineEntry {
  at: string;
  kind: 'comment' | 'change_request' | 'stop' | 'lead' | 'review' | 'milestone' | 'image' | 'golive';
  author: string;
  agentId?: string;
  title: string;
  /** An image's body is its picture as markdown, ![name](attachment:ID). */
  body: string;
  /** What an agent asked for to make an image. */
  prompt?: string;
  /** A run.blocked milestone's reason as a code with its fields (blockReasons.ts), for the UI's language. */
  block?: BlockDetail;
  /** A go-live entry's one place to go next: the published address, or the Publish page. */
  link?: EntryLink;
}

export class ConversationService {
  private readonly d: { db: Db; events: EventStore; workItems: WorkItemStore; orchestrator: Orchestrator; agents: AgentRegistry };

  /** Answers a person's message in the thread at once (taskReply.ts); set once the runtime has made it. */
  replies: { request(workItemId: string): void } | null = null;

  constructor(deps: ConversationService['d']) {
    this.d = deps;
  }

  /** Stores the message, then applies its effect on the run (if there is an open one). */
  /** generated: the program composed the body (a try-out send-back), so it is no signal from the person (learning/lessonSignals.ts). */
  post(workItemId: string, input: { kind: CommentKind; body: string; generated?: boolean }, actor: string): { comment: Comment; effect: string } {
    const item = this.d.workItems.get(workItemId);
    const body = input.body.trim();
    if (!body) throw new DomainError('validation_error', m.srv_work_message_empty());
    const max = boardThreshold(this.d.db, item.projectId, 'maxCommentLength');
    if (body.length > max) {
      throw new DomainError('validation_error', m.srv_work_comment_too_long({ max, length: body.length }), { field: 'body', max, length: body.length });
    }
    const id = randomUUID();
    transaction(this.d.db, () => {
      this.d.db.prepare('INSERT INTO comments (id, project_id, work_item_id, author, kind, body, generated, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, item.projectId, item.id, actor, input.kind, body, input.generated ? 1 : 0, now());
      this.d.events.append({ projectId: item.projectId, type: 'comment.posted', payload: { commentId: id, workItemId, kind: input.kind, preview: body.slice(0, 200) }, actor });
      // A person took part: the agents' exchange budget starts again (Board settings).
      this.d.orchestrator.noteHumanInput(workItemId);
    });
    let effect: string = m.srv_work_effect_noted();
    if (input.kind === 'change_request') effect = this.d.orchestrator.requestChanges(workItemId, body, actor);
    if (input.kind === 'stop') effect = this.d.orchestrator.stopNow(workItemId, body, actor);
    if (!input.generated) this.replies?.request(workItemId);
    return { comment: this.get(id), effect };
  }

  /** What the answering agent read in messages already stored (taskReply.ts): the same effect as sending them with that kind. */
  apply(workItemId: string, commentIds: string[], kind: Exclude<CommentKind, 'comment'>, actor: string): string {
    const bodies = commentIds.map((id) => this.get(id).body).join('\n\n');
    const effect = kind === 'stop' ? this.d.orchestrator.stopNow(workItemId, bodies, actor) : this.d.orchestrator.requestChanges(workItemId, bodies, actor);
    for (const id of commentIds) this.d.db.prepare('UPDATE comments SET kind = ? WHERE id = ?').run(kind, id);
    return effect;
  }

  get(id: string): Comment {
    const row = this.d.db.prepare('SELECT * FROM comments WHERE id = ?').get(id) as CommentRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_work_comment_not_found());
    return toComment(row);
  }

  comments(workItemId: string): Comment[] {
    return (this.d.db.prepare('SELECT * FROM comments WHERE work_item_id = ? ORDER BY created_at').all(workItemId) as unknown as CommentRow[]).map(toComment);
  }

  timeline(workItemId: string): TimelineEntry[] {
    const item = this.d.workItems.get(workItemId);
    const agentName = (id: string | null) => {
      if (!id) return m.srv_work_timeline_agent();
      try {
        return this.d.agents.get(id).name;
      } catch {
        return m.srv_work_timeline_agent();
      }
    };
    // An answer to the person (taskReply.ts) is stored under the agent's id and shows under its name.
    const answerers = new Set((this.d.db.prepare("SELECT DISTINCT c.author FROM comments c JOIN agents a ON a.id = c.author WHERE c.work_item_id = ? AND c.generated = 1").all(workItemId) as Array<{ author: string }>).map((r) => r.author));
    const entries: TimelineEntry[] = this.comments(workItemId).map((c) => ({
      at: c.createdAt,
      kind: c.kind,
      author: answerers.has(c.author) ? agentName(c.author) : c.author,
      ...(answerers.has(c.author) ? { agentId: c.author } : {}),
      title: c.kind === 'comment' ? m.srv_work_timeline_comment() : c.kind === 'change_request' ? m.srv_work_timeline_change_request() : m.srv_work_timeline_stop(),
      body: c.body,
    }));
    const leads = this.d.db.prepare(`
      SELECT e.agent_id, e.answer, e.finished_at, a.id AS attempt_id, a.phase, a.attempt FROM executions e JOIN phase_attempts a ON a.id = e.attempt_id
      JOIN runs r ON r.id = e.run_id WHERE r.work_item_id = ? AND e.role = 'lead' AND e.state = 'succeeded' ORDER BY e.finished_at
    `).all(workItemId) as Array<{ agent_id: string; answer: string | null; finished_at: string; attempt_id: string; phase: PhaseId; attempt: number }>;
    // A round that went on after a wait finishes its lead turn again: the person reads its latest report once.
    const latest = new Map(leads.map((l) => [l.attempt_id, l]));
    for (const l of latest.values()) {
      const body = readableAnswer(l.answer ?? '').slice(0, 2000);
      if (!body) continue;
      entries.push({
        at: l.finished_at,
        kind: 'lead',
        author: agentName(l.agent_id),
        agentId: l.agent_id,
        title: leadTitle(l.phase, l.attempt, l.answer ?? ''),
        body,
      });
    }
    const reviews = this.d.db.prepare(`
      SELECT v.reviewer_agent_id, v.verdict, v.summary, v.findings, v.created_at, a.phase, a.attempt FROM reviews v
      JOIN phase_attempts a ON a.id = v.attempt_id JOIN runs r ON r.id = a.run_id WHERE r.work_item_id = ?
    `).all(workItemId) as Array<{ reviewer_agent_id: string; verdict: string; summary: string; findings: string; created_at: string; phase: PhaseId; attempt: number }>;
    for (const v of reviews) {
      const findings = JSON.parse(v.findings) as Array<{ severity: string; location: string; evidence: string }>;
      entries.push({
        at: v.created_at,
        kind: 'review',
        author: agentName(v.reviewer_agent_id),
        agentId: v.reviewer_agent_id,
        title: reviewTitle(v.phase, v.attempt, VERDICTS[v.verdict]?.() ?? v.verdict.replace(/_/g, ' ')),
        // The summary stands alone above the findings, so the UI shows it and folds the findings away.
        body: [stripGoalMarkers(v.summary), findings.slice(0, 8).map((f) => `[${f.severity}] ${f.location} ${f.evidence}`).join('\n')].filter(Boolean).join('\n\n'),
      });
    }
    // Each picture an agent made for the work item, one entry each, by the agent that asked for it.
    const images = this.d.db.prepare(`
      SELECT g.attachment_id, g.agent_id, g.agent_name, g.prompt, g.created_at, a.name FROM generated_images g
      JOIN attachments a ON a.id = g.attachment_id WHERE g.work_item_id = ? ORDER BY g.created_at, g.rowid
    `).all(workItemId) as Array<{ attachment_id: string; agent_id: string; agent_name: string; prompt: string; created_at: string; name: string }>;
    for (const g of images) {
      entries.push({
        at: g.created_at,
        kind: 'image',
        author: g.agent_name,
        agentId: g.agent_id,
        title: m.srv_work_timeline_image(),
        body: `![${g.name}](attachment:${g.attachment_id})`,
        prompt: g.prompt,
      });
    }
    const milestones = this.d.events.readAfter({ projectId: item.projectId, limit: 5000 })
      .filter((e) => e.payload.workItemId === workItemId && e.payload.retrying !== true && /^(run\.(started|blocked|completed|paused|resumed|cancelled)|approval\.(requested|decided)|integration\.|tests\.finished$|comment\.reply_failed$)/.test(e.type)
        // The try-out at the end of the work (the pictures before a decision say nothing on their own).
        || (e.payload.workItemId === workItemId && e.type === 'preview.finished' && (e.payload.moment === 'end' && typeof e.payload.verdict === 'string' || e.payload.moment === 'early' && e.payload.verdict === 'sent_back')));
    for (const e of milestones) {
      const block = e.type === 'run.blocked' && e.payload.detail ? { block: e.payload.detail as BlockDetail } : {};
      const waits = e.type === 'run.blocked' && (block.block?.code === 'waiting_providers' || block.block?.code === 'licence');
      const title = e.type === 'tests.finished' ? testsTitle(e.payload)
        : e.type === 'preview.finished' ? tryoutTitle(e.payload)
          : waits ? m.srv_work_milestone_run_waiting()
            : MILESTONES[e.type]?.() ?? e.type.replace('.', ' ').replace(/_/g, ' ');
      entries.push({ at: e.createdAt, kind: 'milestone', author: isAutomatedActor(e.actor) ? 'Orqestria' : e.actor, title, body: typeof e.payload.reason === 'string' ? e.payload.reason : '', ...block });
    }
    // What go-live did with the work: published, waiting for the person, failed (golive/words.ts words it).
    for (const entry of new GoLiveStore(this.d.db).entriesFor(workItemId)) {
      const link = entryLink(entry);
      entries.push({ at: entry.createdAt, kind: 'golive', author: 'Orqestria', title: entryTitle(entry), body: entryBody(entry), ...(link ? { link } : {}) });
    }
    return collapseRepeatedStops(entries.sort((a, b) => a.at.localeCompare(b.at)));
  }
}

/**
 * A stop the runtime itself resumed and that came back for the same reason, with nothing between,
 * says nothing new: it reads once, with its count. A person's resume or any other entry keeps its line.
 */
function collapseRepeatedStops(entries: TimelineEntry[]): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  let first: { entry: TimelineEntry; count: number } | null = null;
  for (const entry of entries) {
    const resumed = out.at(-1);
    if (first && entry.kind === 'milestone' && entry.title === m.srv_work_milestone_run_blocked() && entry.body === first.entry.body
      && resumed !== first.entry && resumed?.kind === 'milestone' && resumed.author === 'Orqestria' && resumed.title === m.srv_work_milestone_run_resumed()
      && out.at(-2) === first.entry) {
      out.pop();
      first.count += 1;
      first.entry.title = m.srv_work_milestone_run_blocked_repeated({ count: first.count });
      first.entry.at = entry.at;
      continue;
    }
    out.push(entry);
    if (entry.kind === 'milestone' && entry.title === m.srv_work_milestone_run_blocked()) first = { entry, count: 1 };
    else if (!(entry.kind === 'milestone' && entry.title === m.srv_work_milestone_run_resumed() && entry.author === 'Orqestria')) first = null;
  }
  return out;
}

/** Display names of the verdicts and milestones in the timeline, rendered per request (phases: phaseName). */
const REUSE_MODES: Record<ReuseDecision['mode'], () => LocalizedString> = {
  reuse: m.srv_work_reuse_mode_reuse,
  extend: m.srv_work_reuse_mode_extend,
  new: m.srv_work_reuse_mode_new,
};

/** The phase that is the whole work (Dynamic): its name says nothing to a person, its round does. */
const WHOLE_WORK_PHASE: PhaseId = 'dynamic';

/** A lead entry's title; a decision about existing code names its outcome, so it reads at a glance. */
function leadTitle(phase: PhaseId, attempt: number, answer: string): LocalizedString {
  const mode = reuseDecisionMode(answer);
  const decision = mode ? REUSE_MODES[mode]() : null;
  if (phase === WHOLE_WORK_PHASE) return decision ? m.srv_work_timeline_round_decision({ attempt, decision }) : m.srv_work_timeline_round({ attempt });
  return decision ? m.srv_work_timeline_lead_decision({ phase: phaseName(phase), attempt, decision }) : m.srv_work_timeline_lead({ phase: phaseName(phase), attempt });
}

function reviewTitle(phase: PhaseId, attempt: number, verdict: string): LocalizedString {
  return phase === WHOLE_WORK_PHASE ? m.srv_work_timeline_review_round({ attempt, verdict }) : m.srv_work_timeline_review({ phase: phaseName(phase), attempt, verdict });
}

const VERDICTS: Partial<Record<string, () => LocalizedString>> = {
  approved: m.srv_work_verdict_approved,
  changes_requested: m.srv_work_verdict_changes_requested,
  rejected: m.srv_work_verdict_rejected,
  invalid: m.srv_work_verdict_invalid,
};

const MILESTONES: Partial<Record<string, () => LocalizedString>> = {
  'run.started': m.srv_work_milestone_run_started,
  'run.blocked': m.srv_work_milestone_run_blocked,
  'run.completed': m.srv_work_milestone_run_completed,
  'run.paused': m.srv_work_milestone_run_paused,
  'run.resumed': m.srv_work_milestone_run_resumed,
  'run.cancelled': m.srv_work_milestone_run_cancelled,
  'approval.requested': m.srv_work_milestone_approval_requested,
  'approval.decided': m.srv_work_milestone_approval_decided,
  'integration.completed': m.srv_work_milestone_integration_completed,
  'integration.conflict': m.srv_work_milestone_integration_conflict,
  'integration.tests_failed': m.srv_work_milestone_integration_tests_failed,
  'integration.checkout_dirty': m.srv_work_milestone_integration_checkout_dirty,
  'integration.nothing_to_integrate': m.srv_work_milestone_integration_nothing_to_integrate,
  'comment.reply_failed': m.srv_work_milestone_reply_failed,
};

const TESTS: Record<TestsResult, (inputs: { command: string }) => LocalizedString> = {
  passed: m.srv_work_milestone_tests_passed,
  failed: m.srv_work_milestone_tests_failed,
  none: m.srv_work_milestone_tests_none,
  unsafe: m.srv_work_milestone_tests_unsafe,
  off: m.srv_work_milestone_tests_off,
  not_started: m.srv_work_milestone_tests_not_started,
  timed_out: m.srv_work_milestone_tests_timed_out,
  stood_in: m.srv_work_milestone_tests_stood_in,
  inherited: m.srv_work_milestone_tests_inherited,
};

/** What a Testing step did, one line in the timeline. */
function testsTitle(payload: Record<string, unknown>): string {
  const { result, command } = testsOf(payload);
  return TESTS[result]({ command: command ? commandLine(command) : '' });
}

/** What the try-out found, one line in the timeline (tryout.ts verdicts). */
function tryoutTitle(payload: Record<string, unknown>): string {
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  switch (payload.verdict) {
    case 'sent_back':
      if (payload.cause === 'start') return m.srv_work_milestone_tryout_start({ step: text(payload.step) });
      if (payload.layout === true) return m.srv_work_milestone_tryout_screen_layout({ screen: text(payload.screen) });
      if (payload.content === true) return m.srv_work_milestone_tryout_screen_content({ screen: text(payload.screen) });
      return typeof payload.status === 'number'
        ? m.srv_work_milestone_tryout_screen_status({ screen: text(payload.screen), status: payload.status })
        : m.srv_work_milestone_tryout_screen_uncaught({ screen: text(payload.screen) });
    case 'app_failing':
      return m.srv_work_milestone_tryout_app_failing();
    case 'not_started':
      return m.srv_work_milestone_tryout_not_started();
    default:
      return m.srv_work_milestone_tryout_shown({ count: Number(payload.shots) || 0 });
  }
}

interface CommentRow {
  id: string;
  work_item_id: string;
  author: string;
  kind: CommentKind;
  body: string;
  created_at: string;
}

function toComment(row: CommentRow): Comment {
  return { id: row.id, workItemId: row.work_item_id, author: row.author, kind: row.kind, body: row.body, createdAt: row.created_at };
}

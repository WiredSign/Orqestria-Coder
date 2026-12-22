/**
 * Board snapshot for one project: work items enriched with their run state, in the shape the
 * ContentTrail-derived board (packages/ui BoardCard) renders. The snapshot carries the last event
 * id so the UI can open the event stream exactly where the snapshot ends.
 */
import type { Agent } from './agents.ts';
import type { BlockDetail } from './blockReasons.ts';
import { settingOf } from './golive/service.ts';
import { cliReadiness } from './providerHealth.ts';
import { projectCompletion } from './roadmap/progress.ts';
import type { Runtime } from './runtime.ts';
import { PHASES } from './workflow/templates.ts';
import { projectWorkItemLinks, type WorkItemLinks } from './workItemLinks.ts';

export interface AgentRef {
  id: string;
  name: string;
  avatarUrl: string | null;
  provider: string;
}

export interface BoardCardDto {
  links: WorkItemLinks;
  id: string;
  title: string;
  type: string;
  priority: string;
  state: string;
  phase: string | null;
  /** The current phase's id (PhaseId), so the UI names it in its own language; null without an open run. */
  phaseId: string | null;
  parent: { id: string; title: string } | null;
  lead: AgentRef | null;
  reviewers: AgentRef[];
  commentCount: number;
  /** Input and output tokens all its runs took, as the CLIs reported them (cache left out); null when none reported. */
  tokens: number | null;
  subtasks: Array<{ id: string; title: string; state: string }>;
  workingAgent: AgentRef | null;
  reviewVerdict: 'approved' | 'changes_requested' | null;
  dependsOn: string[];
  runState: string | null;
  blockedReason: string | null;
  /** blockedReason as a code with its fields (blockReasons.ts), for the UI's language; null for other reasons. */
  blockedDetail: BlockDetail | null;
  pendingApprovalId: string | null;
  progress: { done: number; total: number } | null;
  /** Open stale flags: approved documents this card built on have newer revisions. */
  staleDocuments: number;
  source: string;
  sentry: { shortId: string | null; permalink: string | null; recurrences: number } | null;
  /** The built-in error ticket the card was made for (errorTracking.ts). */
  errorTicket: { number: number; count: number } | null;
  /** Finished work waiting for a person before Done (Board settings Review column). */
  reviewPending: boolean;
  /** Merged into the default branch by an integration (Board settings Deploy column). */
  integrated: boolean;
  /** Its merged code is in the release live now (golive/service.ts): the board's Live column with go-live on. */
  live: boolean;
  /** Came from an Agent Hub task (the chat mark). */
  fromChat: boolean;
  /** Builds a part of the project's Roadmap (the Roadmap mark, Roadmap design §9). */
  roadmap: boolean;
  /**
   * Work of an Agent Hub task that was stopped (Stop or the power switch): started work continues
   * the task, ready work that never ran starts it; the backlog and finished work show nothing.
   */
  stoppedTask: { id: string; started: boolean } | null;
}

const FINISHED: readonly string[] = ['done', 'cancelled'];

function stoppedCard(taskId: string | null, state: string, started: boolean, going: boolean): { id: string; started: boolean } | null {
  // A run that is going is not stopped, whatever the task it came from says.
  if (!taskId || going || FINISHED.includes(state)) return null;
  if (started) return { id: taskId, started: true };
  return state === 'ready' ? { id: taskId, started: false } : null;
}

export function agentRef(agent: Agent | undefined | null): AgentRef | null {
  return agent ? { id: agent.id, name: agent.name, avatarUrl: agent.avatarUrl, provider: agent.provider } : null;
}

/** Reason of the latest move to Blocked made without a run (for example a refused automatic start). */
function lastBlockReason(rt: Runtime, workItemId: string): string | null {
  const row = rt.db.prepare(`
    SELECT json_extract(payload, '$.reason') AS reason FROM events
    WHERE type = 'work_item.state_changed' AND json_extract(payload, '$.workItemId') = ? AND json_extract(payload, '$.to') = 'blocked'
    ORDER BY id DESC LIMIT 1
  `).get(workItemId) as { reason: string | null } | undefined;
  return row?.reason ?? null;
}

/** Fresh input and output tokens per work item over all its runs' executions; cache reads are apart on every CLI (migration 0092). */
function runTokens(rt: Runtime, projectId: string): Map<string, number> {
  const rows = rt.db.prepare(`
    SELECT r.work_item_id AS id, SUM(json_extract(e.usage, '$.inputTokens')) AS input, SUM(json_extract(e.usage, '$.outputTokens')) AS output
    FROM executions e JOIN runs r ON r.id = e.run_id
    WHERE r.project_id = ? AND e.usage IS NOT NULL
    GROUP BY r.work_item_id
  `).all(projectId) as Array<{ id: string; input: number | null; output: number | null }>;
  return new Map(rows.filter((r) => r.input !== null || r.output !== null).map((r) => [r.id, (r.input ?? 0) + (r.output ?? 0)]));
}

export function boardSnapshot(rt: Runtime, projectId: string): { projectId: string; lastEventId: number; cards: BoardCardDto[]; agents: AgentRef[]; goLive: boolean } {
  const project = rt.projects.get(projectId);
  const lastEventId = rt.events.lastId();
  const agents = new Map(rt.agents.list().map((a) => [a.id, a]));
  // The newest task holding an item decides: a stopped one leaves the item to continue.
  const stoppedTasks = new Map<string, string | null>();
  for (const row of rt.db.prepare('SELECT w.value AS item, t.id AS task, t.status FROM chat_tasks t, json_each(t.work_item_ids) w WHERE t.project_id = ? ORDER BY t.created_at, t.id').all(projectId) as Array<{ item: string; task: string; status: string }>) {
    stoppedTasks.set(row.item, row.status === 'cancelled' ? row.task : null);
  }
  const assignedAgent = (id: string): Agent | undefined => {
    // System and soft-deleted agents are absent from the roster but keep their identity on work.
    if (id && !agents.has(id) && rt.db.prepare('SELECT 1 FROM agents WHERE id = ?').get(id)) agents.set(id, rt.agents.get(id));
    return agents.get(id);
  };
  const items = rt.workItems.list(projectId);
  const byId = new Map(items.map((i) => [i.id, i]));
  const stale = rt.knowledge.staleCounts(projectId);
  const sentry = new Map(rt.sentry.issues(projectId).filter((i) => i.workItemId).map((i) => [i.workItemId!, i]));
  const tickets = new Map(rt.errorTracking.tickets(projectId).filter((t) => t.workItemId).map((t) => [t.workItemId!, t]));
  const integrated = new Set((rt.db.prepare("SELECT DISTINCT work_item_id FROM integrations WHERE project_id = ? AND state = 'completed'").all(projectId) as Array<{ work_item_id: string }>).map((r) => r.work_item_id));
  const live = rt.goLive.store.liveIds(projectId);
  const onRoadmap = new Set(rt.roadmap.links(projectId).map((l) => l.workItemId));
  const links = projectWorkItemLinks(rt.db, projectId);
  const tokens = runTokens(rt, projectId);
  const cards = items.map<BoardCardDto>((item) => {
    const run = rt.orchestrator.latestRun(item.id);
    const attempts = run ? rt.orchestrator.attempts(run.id) : [];
    const attempt = attempts.at(-1) ?? null;
    const open = run && !['completed', 'cancelled'].includes(run.state);
    const working = run
      ? (rt.db.prepare("SELECT agent_id FROM executions WHERE run_id = ? AND state = 'running' ORDER BY started_at DESC LIMIT 1").get(run.id) as { agent_id: string } | undefined)
      : undefined;
    // A blocked run has no execution: the project lead works on it in its own chat reply.
    const recovering = !working && run?.state === 'blocked'
      ? (rt.db.prepare(`SELECT m.agent_id FROM events e JOIN chat_messages m ON m.id = json_extract(e.payload, '$.messageId')
          WHERE e.project_id = ? AND e.type = 'recovery.action_requested' AND json_extract(e.payload, '$.runId') = ? AND m.status IN ('running', 'waiting') AND m.agent_id IS NOT NULL
          ORDER BY e.id DESC LIMIT 1`).get(projectId, run.id) as { agent_id: string } | undefined)
      : undefined;
    const reviewed = [...attempts].reverse().find((a) => rt.orchestrator.reviews(a.id).length > 0);
    // Count conversation messages across all runs, excluding timeline-only milestones.
    const messageCount = (rt.db.prepare(`SELECT
      (SELECT COUNT(*) FROM comments WHERE work_item_id = ?) +
      (SELECT COUNT(*) FROM executions e JOIN runs r ON r.id = e.run_id WHERE r.work_item_id = ? AND e.role = 'lead' AND e.state = 'succeeded') +
      (SELECT COUNT(*) FROM reviews v JOIN phase_attempts a ON a.id = v.attempt_id JOIN runs r ON r.id = a.run_id WHERE r.work_item_id = ?) +
      (SELECT COUNT(*) FROM generated_images g JOIN attachments a ON a.id = g.attachment_id WHERE g.work_item_id = ?) AS count`)
      .get(item.id, item.id, item.id, item.id) as { count: number }).count;
    const pending = run ? rt.orchestrator.approvals(projectId, 'pending').find((a) => a.runId === run.id) : undefined;
    const parent = item.parentId ? byId.get(item.parentId) : undefined;
    const completedPhases = run ? (run.state === 'completed' ? run.phases.length : run.currentPhaseIndex) : 0;
    return {
      id: item.id,
      links: links.get(item.id)!,
      title: item.title,
      type: item.type,
      priority: item.priority,
      state: item.state,
      phase: open ? PHASES[run.phases[run.currentPhaseIndex]!].title : run?.state === 'completed' ? 'Done' : null,
      phaseId: open ? run.phases[run.currentPhaseIndex]! : null,
      parent: parent ? { id: parent.id, title: parent.title } : null,
      lead: agentRef(assignedAgent(attempt?.leadAgentId ?? run?.leadAgentId ?? item.preferredLeadAgentId ?? '')),
      reviewers: (attempt?.reviewerAgentIds ?? item.manualReviewerIds).map((id) => agentRef(assignedAgent(id))).filter((a): a is AgentRef => a !== null),
      commentCount: messageCount,
      tokens: tokens.get(item.id) ?? null,
      subtasks: items.filter((c) => c.parentId === item.id).map((c) => ({ id: c.id, title: c.title, state: c.state })),
      workingAgent: agentRef((working ?? recovering) ? assignedAgent((working ?? recovering)!.agent_id) : null),
      reviewVerdict: reviewed ? (reviewed.state === 'revision_requested' ? 'changes_requested' : 'approved') : null,
      dependsOn: rt.workItems.dependencies(item.id).map((d) => d.id),
      runState: run?.state ?? null,
      blockedReason: run?.state === 'blocked' ? run.blockedReason : item.state === 'blocked' ? lastBlockReason(rt, item.id) : null,
      blockedDetail: run?.state === 'blocked' ? run.blockedDetail : null,
      pendingApprovalId: pending?.id ?? null,
      progress: run ? { done: completedPhases, total: run.phases.length } : null,
      staleDocuments: stale.get(item.id) ?? 0,
      source: item.source,
      sentry: sentry.has(item.id) ? { shortId: sentry.get(item.id)!.shortId, permalink: sentry.get(item.id)!.permalink, recurrences: sentry.get(item.id)!.recurrences } : null,
      errorTicket: tickets.has(item.id) ? { number: tickets.get(item.id)!.number, count: tickets.get(item.id)!.count } : null,
      reviewPending: Boolean(pending && attempts.find((a) => a.id === pending.attemptId)?.selection.finalReview),
      integrated: integrated.has(item.id),
      live: live.has(item.id),
      roadmap: onRoadmap.has(item.id),
      fromChat: Boolean(item.chatConversationId),
      stoppedTask: stoppedCard(stoppedTasks.get(item.id) ?? null, item.state, Boolean(run), run?.state === 'active'),
    };
  });
  // With automatic go-live on, the board's last column is Live: work that is live, not only merged.
  const roster = new Map(rt.agents.listForProject(projectId).map(agent => [agent.id, agentRef(agent)!]));
  for (const card of cards) for (const agent of [card.lead, card.workingAgent, ...card.reviewers]) if (agent) roster.set(agent.id, agent);
  return { projectId, lastEventId, cards, agents: [...roster.values()], goLive: settingOf(project.settings)?.state === 'on' };
}

export function projectStats(rt: Runtime, projectId: string): {
  runningCount: number; blockedCount: number; waitingApprovalCount: number; doneCount: number; total: number; hubWaitingCount: number; hubWorkingCount: number; progressPercent: number | null;
} {
  const rows = rt.db.prepare('SELECT state, COUNT(*) AS n FROM work_items WHERE project_id = ? AND archived_at IS NULL AND deleted_at IS NULL GROUP BY state').all(projectId) as Array<{ state: string; n: number }>;
  const count = (...states: string[]) => rows.filter((r) => states.includes(r.state)).reduce((s, r) => s + r.n, 0);
  const workCounts = rt.db.prepare(`SELECT COUNT(*) AS totalCount, SUM(CASE WHEN state = 'done' THEN 1 ELSE 0 END) AS doneCount
    FROM work_items WHERE project_id = ? AND deleted_at IS NULL AND state != 'cancelled' AND (archived_at IS NULL OR state = 'done')`).get(projectId) as { totalCount: number; doneCount: number | null } | undefined;
  const completion = projectCompletion(rt.roadmap, rt.roadmapEvidence, projectId, {
    doneCount: workCounts?.doneCount ?? 0,
    totalCount: workCounts?.totalCount ?? 0,
  });
  const hub = rt.chat.activity(projectId);
  return {
    runningCount: count('running', 'validating'),
    blockedCount: count('blocked', 'failed'),
    waitingApprovalCount: count('waiting_approval'),
    doneCount: count('done'),
    total: rows.reduce((s, r) => s + r.n, 0),
    hubWaitingCount: hub.waiting,
    hubWorkingCount: hub.working,
    progressPercent: completion.progressPercent,
  };
}

/**
 * Cross-project overview: what every agent is doing, what waits for the user, and the quota values
 * the CLIs actually reported (MASTER-PRD "CLI and quotas": source and freshness, never invented).
 */
export function dashboard(rt: Runtime): Record<string, unknown> {
  const projects = rt.projects.list();
  const projectName = new Map(projects.map((p) => [p.id, p.name]));
  const title = (id: unknown) => {
    if (typeof id !== 'string') return null;
    const row = rt.db.prepare('SELECT title FROM work_items WHERE id = ?').get(id) as { title: string } | undefined;
    return row?.title ?? null;
  };
  const running = rt.db.prepare(`
    SELECT e.agent_id, e.role, a.phase, r.work_item_id, r.project_id, e.started_at FROM executions e
    JOIN phase_attempts a ON a.id = e.attempt_id JOIN runs r ON r.id = e.run_id WHERE e.state = 'running'
  `).all() as Array<{ agent_id: string; role: string; phase: string; work_item_id: string; project_id: string; started_at: string }>;
  const agents = rt.agents.list().map((agent) => {
    const now = running.find((r) => r.agent_id === agent.id);
    return {
      ...agentRef(agent)!,
      role: agent.role,
      active: agent.active,
      preferredModel: agent.preferredModel,
      working: now
        ? { workItemId: now.work_item_id, title: title(now.work_item_id), projectId: now.project_id, projectName: projectName.get(now.project_id) ?? null, phase: PHASES[now.phase as keyof typeof PHASES]?.title ?? now.phase, role: now.role, since: now.started_at }
        : null,
    };
  });
  const approvals = projects.flatMap((p) => rt.orchestrator.approvals(p.id, 'pending').map((a) => {
    const run = rt.orchestrator.getRun(a.runId);
    return { id: a.id, projectId: p.id, projectName: p.name, workItemId: run.workItemId, title: title(run.workItemId), phase: PHASES[a.phase as keyof typeof PHASES]?.title ?? a.phase, createdAt: a.createdAt };
  }));
  // Latest value per provider and window, exactly as reported (provider_quota_observations).
  // The rate_limit window is the monitor's own short hold (providerMonitor.ts), no CLI reports it
  // again: once spent it leaves the card instead of standing at 100% forever.
  const quota = rt.monitor.latestQuota().filter((q) => !(q.window === 'rate_limit' && q.resetsAt && Date.parse(q.resetsAt) <= rt.monitor.now())).map((q) => ({
    provider: q.provider, window: q.window, source: q.source, observedAt: q.observedAt,
    ...(q.usedPercent !== null ? { usedPercent: q.usedPercent } : {}),
    ...(q.status ? { status: q.status } : {}),
    ...(q.resetsAt ? { resetsAt: q.resetsAt } : {}),
  }));
  const health = rt.providers.latest();
  const status = rt.monitor.status().map(({ quota: _quota, ...s }) => ({ ...s, cli: cliReadiness(health, s.provider) }));
  const usage = rt.monitor.usage(7);
  const recent = (rt.db.prepare("SELECT id, project_id, type, payload, actor, created_at FROM events WHERE type NOT LIKE 'phase_attempt.%' ORDER BY id DESC LIMIT 30").all() as Array<{ id: number; project_id: string | null; type: string; payload: string; actor: string; created_at: string }>)
    .map((e) => {
      const p = JSON.parse(e.payload) as Record<string, unknown>;
      return { id: e.id, type: e.type, projectName: e.project_id ? projectName.get(e.project_id) ?? null : null, workItemTitle: title(p.workItemId), actor: e.actor, createdAt: e.created_at };
    });
  return {
    projects: projects.map((p) => ({ id: p.id, name: p.name, ...projectStats(rt, p.id), pendingApprovals: approvals.filter((a) => a.projectId === p.id).length })),
    agents,
    approvals,
    quota,
    providers: status,
    usage,
    recent,
  };
}

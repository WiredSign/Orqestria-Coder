import { m } from '@orqestria/i18n';
import type { Agent } from '../agents.ts';
import type { BlockDetail } from '../blockReasons.ts';
import { DomainError } from '../errors.ts';
import type { Runtime } from '../runtime.ts';

export type BoardDecisionKind = 'approval' | 'blocked' | 'merge' | 'running';

export interface BoardDecisionItem {
  workItemId: string;
  title: string;
  description: string;
  acceptance: string[];
  kind: BoardDecisionKind;
  state: string;
  phase: string | null;
  approvalId: string | null;
  summary: string | null;
  leadName: string | null;
  reviewerNames: string[];
  blockedReason: string | null;
  blockedDetail: BlockDetail | null;
  budgetExhausted: boolean;
  /** For a blocked item, the ways forward its resume takes now (Orchestrator.resumeRefusal); a refused one is no button. */
  actions: Array<'resume' | 'restart'>;
  branch: string | null;
  defaultBranch: string;
  updatedAt: string;
  /** A done item whose last merge attempt did not go in: why, so the card does not ask again as if nothing happened. */
  mergeFailure: MergeFailure | null;
}

export type MergeFailure = 'conflict' | 'tests_failed' | 'checkout_dirty';
const MERGE_FAILURES: readonly MergeFailure[] = ['conflict', 'tests_failed', 'checkout_dirty'];

export type BoardDecisionAction =
  | { action: 'approve'; approvalId?: string; comment?: string }
  | { action: 'request_changes'; approvalId?: string; comment?: string }
  | { action: 'resume'; instruction?: string; maxExecutions?: number; restart?: boolean }
  | { action: 'restart'; instruction?: string }
  | { action: 'integrate'; targetBranch?: string; publish?: boolean }
  | { action: 'cancel' };

const KIND_ORDER: Record<BoardDecisionKind, number> = {
  approval: 0,
  blocked: 1,
  merge: 2,
  running: 3,
};

function lastBlockReason(rt: Runtime, workItemId: string): string | null {
  const row = rt.db.prepare(`
    SELECT json_extract(payload, '$.reason') AS reason FROM events
    WHERE type = 'work_item.state_changed' AND json_extract(payload, '$.workItemId') = ? AND json_extract(payload, '$.to') = 'blocked'
    ORDER BY id DESC LIMIT 1
  `).get(workItemId) as { reason: string | null } | undefined;
  return row?.reason ?? null;
}

export async function listBoardDecisions(
  rt: Runtime,
  projectId: string,
  options: { excludeConversationId?: string } = {},
): Promise<BoardDecisionItem[]> {
  const project = rt.projects.get(projectId);
  // Recovery is already owned by the active hub turn. Its child must not simultaneously be
  // presented as a generic resume/restart decision for the person, in this or another chat.
  const projectTasks = rt.chat.tasks.listProject(projectId);
  const recoveringWorkItemIds = new Set(projectTasks
    .filter((task) => task.status === 'unblocking')
    .flatMap((task) => task.unblock.current ? [task.unblock.current.workItemId] : []));
  // A Hub task that runs again between recovery steps (a wait for other work, open points left by the lead) still owns
  // the blocked parts of its work items: only its own question (awaiting_unblock) puts one in front of the person.
  const runningTaskItemIds = new Set(projectTasks.filter((task) => task.status === 'running').flatMap((task) => task.workItemIds));
  const heldByRunningTask = (id: string): boolean => {
    for (let current: string | null = id, depth = 0; current && depth < 20; depth += 1) {
      if (runningTaskItemIds.has(current)) return true;
      current = rt.workItems.get(current).parentId;
    }
    return false;
  };
  const excludedWorkItemIds = new Set<string>();
  if (options.excludeConversationId) {
    for (const task of rt.chat.tasks.list(options.excludeConversationId)) {
      if (task.status === 'cancelled') continue;
      for (const wid of task.workItemIds) excludedWorkItemIds.add(wid);
    }
  }

  const agents = new Map<string, Agent>(rt.agents.list().map((a) => [a.id, a]));
  const agentName = (id: string | null | undefined): string | null => {
    if (!id) return null;
    if (!agents.has(id) && rt.db.prepare('SELECT 1 FROM agents WHERE id = ?').get(id)) {
      agents.set(id, rt.agents.get(id));
    }
    return agents.get(id)?.name ?? null;
  };

  const integrated = new Set(
    (rt.db.prepare("SELECT DISTINCT work_item_id FROM integrations WHERE project_id = ? AND state = 'completed'").all(projectId) as Array<{ work_item_id: string }>)
      .map((r) => r.work_item_id),
  );
  const pendingByRun = new Map(
    rt.orchestrator.approvals(projectId, 'pending').map((a) => [a.runId, a]),
  );

  const out: BoardDecisionItem[] = [];
  for (const item of rt.workItems.list(projectId)) {
    if (excludedWorkItemIds.has(item.id)) continue;
    if (item.state === 'blocked' && (recoveringWorkItemIds.has(item.id) || heldByRunningTask(item.id))) continue;
    if (!['waiting_approval', 'blocked', 'done', 'running', 'validating'].includes(item.state)) continue;

    const run = rt.orchestrator.latestRun(item.id);
    const attempts = run ? rt.orchestrator.attempts(run.id) : [];
    const latestAttempt = attempts.at(-1) ?? null;
    const currentPhase = run && run.currentPhaseIndex < run.phases.length
      ? run.phases[run.currentPhaseIndex]!
      : latestAttempt?.phase ?? null;
    const leadName = agentName(latestAttempt?.leadAgentId ?? item.preferredLeadAgentId);
    const reviewerNames = (latestAttempt?.reviewerAgentIds ?? [])
      .map((id) => agentName(id))
      .filter((name): name is string => Boolean(name));
    const wt = rt.worktrees.forWorkItem(item.id);
    const branch = wt?.branch ?? null;

    if (item.state === 'waiting_approval') {
      const pending = run ? pendingByRun.get(run.id) : undefined;
      out.push({
        workItemId: item.id,
        title: item.title,
        description: item.description,
        acceptance: item.acceptance,
        kind: 'approval',
        state: item.state,
        phase: pending?.phase ?? currentPhase,
        approvalId: pending?.id ?? null,
        summary: pending?.summary ?? null,
        leadName,
        reviewerNames,
        blockedReason: null,
        blockedDetail: null,
        budgetExhausted: false,
        actions: [],
        branch,
        defaultBranch: project.defaultBranch,
        updatedAt: item.updatedAt,
        mergeFailure: null,
      });
      continue;
    }

    if (item.state === 'blocked') {
      const blockedDetail = run?.blockedDetail ?? null;
      out.push({
        workItemId: item.id,
        title: item.title,
        description: item.description,
        acceptance: item.acceptance,
        kind: 'blocked',
        state: item.state,
        phase: currentPhase,
        approvalId: null,
        summary: null,
        leadName,
        reviewerNames,
        blockedReason: run?.blockedReason ?? lastBlockReason(rt, item.id),
        blockedDetail,
        budgetExhausted: blockedDetail?.code === 'budget_used',
        actions: (['resume', 'restart'] as const).filter((action) => rt.orchestrator.resumeRefusal(item.id, { restart: action === 'restart' }) === null),
        branch,
        defaultBranch: project.defaultBranch,
        updatedAt: item.updatedAt,
        mergeFailure: null,
      });
      continue;
    }

    if (item.state === 'done') {
      if (integrated.has(item.id) || !wt) continue;
      const commits = await rt.worktrees.commits(wt.id).catch(() => []);
      if (!commits.length) continue;
      const lastMerge = rt.db.prepare('SELECT state FROM integrations WHERE work_item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
        .get(item.id) as { state: string } | undefined;
      const mergeFailure = lastMerge && MERGE_FAILURES.includes(lastMerge.state as MergeFailure) ? lastMerge.state as MergeFailure : null;
      out.push({
        workItemId: item.id,
        title: item.title,
        description: item.description,
        acceptance: item.acceptance,
        kind: 'merge',
        state: item.state,
        phase: currentPhase,
        approvalId: null,
        summary: null,
        leadName,
        reviewerNames,
        blockedReason: null,
        blockedDetail: null,
        budgetExhausted: false,
        actions: [],
        branch,
        defaultBranch: project.defaultBranch,
        updatedAt: item.updatedAt,
        mergeFailure,
      });
      continue;
    }

    if (item.state === 'running' || item.state === 'validating') {
      out.push({
        workItemId: item.id,
        title: item.title,
        description: item.description,
        acceptance: item.acceptance,
        kind: 'running',
        state: item.state,
        phase: currentPhase,
        approvalId: null,
        summary: null,
        leadName,
        reviewerNames,
        blockedReason: null,
        blockedDetail: null,
        budgetExhausted: false,
        actions: [],
        branch,
        defaultBranch: project.defaultBranch,
        updatedAt: item.updatedAt,
        mergeFailure: null,
      });
    }
  }

  return out.sort((a, b) => {
    const orderDiff = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (orderDiff !== 0) return orderDiff;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export async function actOnBoardDecision(
  rt: Runtime,
  projectId: string,
  workItemId: string,
  input: BoardDecisionAction,
  actor: string,
): Promise<unknown> {
  rt.projects.get(projectId);
  const item = rt.workItems.get(workItemId);
  if (item.projectId !== projectId) {
    throw new DomainError('not_found', m.srv_work_work_item_not_found(), { workItemId });
  }

  switch (input.action) {
    case 'approve':
    case 'request_changes': {
      const run = rt.orchestrator.latestRun(workItemId);
      const approval = input.approvalId
        ? rt.orchestrator.getApproval(input.approvalId)
        : run
          ? rt.orchestrator.approvals(projectId, 'pending').find((a) => a.runId === run.id)
          : undefined;
      if (!approval || approval.projectId !== projectId) {
        throw new DomainError('not_found', m.srv_work_approval_not_found(), { approvalId: input.approvalId ?? '' });
      }
      const decision = input.action === 'approve' ? 'approve' : 'request_changes';
      return rt.orchestrator.decideApproval(approval.id, decision, actor, input.comment);
    }
    case 'resume': {
      const run = rt.orchestrator.latestRun(workItemId);
      const ownerAnswer = Boolean(input.instruction?.trim()) && Boolean(run?.dynamicContract)
        && run?.blockedDetail?.code === 'lead_question' && run.blockedDetail.class === 'owner';
      return rt.orchestrator.resume(workItemId, actor, input.instruction, {
        personConfirmed: ownerAnswer,
        ...(input.maxExecutions ? { maxExecutions: input.maxExecutions } : {}),
        ...(input.restart ? { restart: true } : {}),
      });
    }
    case 'restart': {
      if (item.state === 'blocked' || item.state === 'paused') {
        return rt.orchestrator.resume(workItemId, actor, input.instruction, { restart: true });
      }
      return rt.orchestrator.start(workItemId, actor);
    }
    case 'integrate': {
      if (input.publish) rt.goLive.grant(projectId, [workItemId], actor);
      return rt.integration.integrate(
        workItemId,
        actor,
        input.targetBranch ? { targetBranch: input.targetBranch } : {},
      );
    }
    case 'cancel':
      return rt.orchestrator.cancel(workItemId, actor);
  }
}

import { m } from '@orqestria/i18n';
import { phaseTitle, type BlockDetail } from './blockReasons.ts';
import type { Runtime } from './runtime.ts';

/** Read-only menu snapshot. No task state is changed by opening the desktop menu. */
export function shellActivity(runtime: Pick<Runtime, 'projects' | 'workItems' | 'orchestrator' | 'browser'> & Partial<Pick<Runtime, 'remote' | 'phone' | 'settings'>>) {
  const projects = runtime.projects.list().map(({ id, name }) => ({ id, name }));
  const running: { id: string; title: string; projectId: string; projectName: string; reason: string | null }[] = [];
  const waiting: typeof running = [];
  for (const project of projects) {
    for (const item of runtime.workItems.list(project.id)) {
      if (item.archivedAt) continue;
      const run = runtime.orchestrator.latestRun(item.id);
      const state = run?.state ?? item.state;
      const row = { id: item.id, title: item.title, projectId: project.id, projectName: project.name, reason: state === 'active' ? null : shortReason(state, run?.blockedDetail, run?.blockedReason) };
      if (state === 'active') running.push(row);
      else if (['blocked', 'waiting_approval', 'failed', 'paused'].includes(state)) waiting.push(row);
    }
  }
  const remote = { ...(runtime.remote?.activity() ?? { enabled: false, connectedClients: 0, keepAwake: false }) };
  // Prevent Sleep covers phone access too: a sleeping computer cannot answer the phone.
  if (runtime.phone?.status().enabled && runtime.settings?.get('remote.preventSleep')) remote.keepAwake = true;
  return { projects, running, waiting, browsers: runtime.browser.activity(), remote };
}

/** Compact menu reasons; the task panel retains the full diagnostics. */
function shortReason(state: string, detail?: BlockDetail | null, stored?: string | null): string | null {
  if (state === 'waiting_approval') return m.srv_workflow_state_waiting_approval();
  if (state === 'paused') return m.srv_workflow_state_paused();
  if (!detail) return stored ?? (state === 'failed' ? m.srv_workflow_state_failed() : m.srv_workflow_state_blocked());
  switch (detail.code) {
    case 'worktree_missing': return m.task_block_worktree_missing();
    case 'browser_wait_timed_out': return m.task_block_browser_wait_timed_out();
    case 'licence': return m.task_block_licence();
    case 'no_lead': return m.task_block_no_lead();
    case 'lead_unavailable': return m.task_block_lead_unavailable({ agent: detail.agent ?? m.task_block_agent_unknown() });
    case 'lead_question': return detail.class === 'owner' ? m.task_block_owner_question({ question: detail.question }) : m.task_block_lead_question({ agent: detail.agent, question: detail.question });
    case 'budget_used': return m.task_block_budget_used({ max: detail.max });
    case 'missing_project_key': return m.task_block_missing_project_key({ names: detail.names.join(', '), reason: detail.reason });
    case 'needs_brief': return m.macshell_reason_brief();
    case 'waiting_providers': case 'no_engine': return m.macshell_reason_provider();
    case 'scheduled_followup': return m.macshell_reason_scheduled();
    case 'review_rounds': case 'dynamic_reviews_missing': case 'dynamic_final_reviewer_missing': case 'review_stagnation': case 'review_repeated': case 'review_decision': case 'exchange_limit': return m.macshell_reason_review();
    case 'tests_database': return m.task_block_tests_database({ command: detail.command, connection: detail.connection, database: detail.database });
    case 'tests_desktop_apps': return m.task_block_tests_desktop_apps({ command: detail.command });
    case 'tests_no_phase': case 'tests_rounds': case 'tryout_rounds': case 'evidence_missing': case 'check_unavailable': return m.macshell_reason_validation();
    case 'plan_limit': return m.task_block_plan_limit({ error: detail.error });
    case 'block_unusable': return m.task_block_block_unusable({ agent: detail.agent, block: detail.block, problem: detail.problem });
    case 'lead_failed': return m.task_block_lead_failed({ agent: detail.agent, error: detail.error });
    case 'goal_blocked': return m.task_block_goal_blocked_short({ agent: detail.agent, phase: phaseTitle(detail.phase) });
    case 'execution_failed': return detail.role === 'lead' ? m.task_block_execution_failed_lead({ agent: detail.agent, error: detail.error }) : m.task_block_execution_failed_reviewer({ agent: detail.agent, error: detail.error });
    case 'git_pointer_changed': return m.task_block_git_pointer_changed({ agent: detail.agent });
    case 'recovery_required': return m.macshell_reason_recovery();
    case 'internal': return m.task_block_internal({ error: detail.error });
    default: return m.srv_workflow_state_blocked();
  }
}

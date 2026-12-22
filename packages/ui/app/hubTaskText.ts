import { m } from '@orqestria/i18n';
import type { UnblockQuestion } from '../src/client/api';

/** Known runtime reasons follow the page locale; the speaker's own prose stays unchanged. */
export function unblockReasonText(question: UnblockQuestion): string | null {
  const reason = question.machineReason;
  switch (reason?.kind) {
    case 'dynamic_business': return reason.missing?.length ? m.srv_dynamic_hub_business_missing({ outcomes: reason.missing.join('; ') }) : m.srv_dynamic_hub_business_waiting();
    case 'completion_missing': return m.srv_chat_completion_missing();
    case 'completion_handoff': return m.srv_chat_completion_handoff();
    case 'completion_merge': return m.srv_chat_completion_merge();
    case 'completion_cleanup': return m.srv_chat_completion_cleanup({ title: reason.title });
    case 'recovery_changed': return m.srv_chat_recovery_changed();
    case 'recovery_wait_expired': return m.srv_chat_recovery_wait_expired();
    case 'recovery_dependency_stuck': return reason.unmerged ? m.srv_chat_recovery_wait_unmerged({ task: reason.title }) : m.srv_chat_recovery_wait_stuck({ task: reason.title });
    case 'token_budget_used': return reason.scope === 'task' ? m.task_block_token_budget_task({ used: reason.used, max: reason.max }) : m.task_block_token_budget_project({ used: reason.used, max: reason.max });
    case 'planning_unknown': return m.srv_chat_recovery_planning_unknown();
    case 'design_choice': return m.srv_chat_design_choice_waiting();
    case 'completion_run': return m.srv_chat_completion_run({ title: reason.title });
    case 'completion_requirements': return m.srv_chat_completion_requirements({ title: reason.title });
    case 'completion_evidence': return m.srv_chat_completion_evidence({ title: reason.title });
    case 'completion_preview': return m.srv_chat_completion_preview({ title: reason.title });
    case 'budget_used': return m.task_block_budget_used({ max: reason.max });
    default: {
      const reason = question.hostReason;
      if (reason?.kind === 'level2_refused') {
        const refusals = { risky: m.srv_chat_recovery_level2_reason_risky, owner: m.srv_chat_recovery_level2_reason_owner, criteria: m.srv_chat_recovery_level2_reason_criteria,
          obligation: m.srv_chat_recovery_level2_reason_obligation, outcome: m.srv_chat_recovery_level2_reason_outcome };
        return m.srv_chat_recovery_level2_refused({ reason: refusals[reason.refusal]() });
      }
      if (reason?.kind === 'scope_unverified') return m.srv_chat_recovery_scope_unverified();
      if (reason?.kind !== 'owner_decision') return question.why;
      const kinds = {
        live_data: m.srv_chat_risk_data, publish: m.srv_chat_risk_publish, money: m.srv_chat_risk_money,
        access: m.srv_chat_risk_access, irreversible_publish: m.srv_chat_risk_irreversible_publish,
        privacy: m.srv_chat_risk_privacy, legal: m.srv_chat_risk_legal, policy: m.srv_chat_risk_policy,
        scope: m.srv_chat_risk_scope, direction: m.srv_chat_risk_direction, irreversible_risk: m.srv_chat_risk_irreversible,
      };
      return m.srv_chat_recovery_risky_choice({ kind: kinds[reason.reason]() });
    }
  }
}

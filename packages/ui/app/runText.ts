/**
 * Texts about runs that the runtime stores in English and the UI says in its own language from a
 * code and its fields: phase names, integration states, and why a run is blocked
 * (packages/server/src/blockReasons.ts). A reason without a code (an agent's text, an older run)
 * shows as it was stored.
 */
import { getLocale, m } from '@orqestria/i18n';
import type { BlockDetail, WaitingProvider } from '../src/client/api';
import { phaseTitle } from '../src/phaseNames';
import { PROVIDER_LABEL } from './modelPicker';

/** packages/server/src/integration.ts IntegrationState. */
export const INTEGRATION_STATES: Record<string, () => string> = {
  completed: () => m.task_git_state_completed(),
  conflict: () => m.task_git_state_conflict(),
  tests_failed: () => m.task_git_state_tests_failed(),
  checkout_dirty: () => m.task_git_state_checkout_dirty(),
  nothing_to_integrate: () => m.task_git_state_nothing_to_integrate(),
};

export function integrationState(state: string): string {
  return INTEGRATION_STATES[state]?.() ?? state.replace(/_/g, ' ');
}

/** A moment a CLI may run again: the day and the time, in the page's language. */
function moment(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(getLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function waitingFor(p: WaitingProvider): string {
  const provider = PROVIDER_LABEL[p.provider as keyof typeof PROVIDER_LABEL] ?? p.provider;
  if (p.paused) return m.task_block_provider_paused({ provider });
  if (p.checkFailed) return m.task_block_provider_check_waiting({ provider });
  // Who waits and until when: the limit's percentages and thresholds stay on the System page.
  if (p.hold) return p.until ? m.task_block_provider_held({ provider, time: moment(p.until) }) : m.task_block_provider_held_later({ provider });
  return p.until ? m.task_block_provider_degraded({ provider, time: moment(p.until) }) : m.task_block_provider_degraded_later({ provider });
}

/** Why an agent's CLI cannot run: packages/server/src/engines.ts EngineBlock, and the CLI error classes a run moves on after. */
const ENGINE_STATES: Record<string, () => string> = {
  not_installed: () => m.task_block_engine_not_installed(),
  signed_out: () => m.task_block_engine_signed_out(),
  check_failed: () => m.task_block_engine_check_failed(),
  held: () => m.task_block_engine_held(),
  paused: () => m.task_block_engine_paused(),
  degraded: () => m.task_block_engine_degraded(),
  model_unsupported: () => m.task_block_engine_model_unsupported(),
  auth: () => m.task_block_engine_auth(),
};

function engineState(engine: { provider: string; state: string }): string {
  const provider = PROVIDER_LABEL[engine.provider as keyof typeof PROVIDER_LABEL] ?? engine.provider;
  return `${provider}: ${ENGINE_STATES[engine.state]?.() ?? engine.state.replace(/_/g, ' ')}`;
}

/**
 * Why a run is blocked, in the page's language from its code and fields; reason is the English the
 * runtime stored, shown as it is when there is no code. Findings and errors are the agents' and
 * the tools' own words.
 */
export function blockText(reason: string, detail: BlockDetail | null | undefined, context: 'current' | 'history' = 'current'): string {
  if (!detail) return reason;
  switch (detail.code) {
    case 'scheduled_followup':
      return m.task_block_scheduled_followup({ until: new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(detail.until)), reason: detail.reason });
    case 'worktree_missing':
      return m.task_block_worktree_missing();
    case 'browser_wait_timed_out':
      return m.task_block_browser_wait_timed_out();
    case 'needs_brief':
      return m.task_block_needs_brief({ phase: phaseTitle(detail.phase) });
    case 'waiting_providers':
      return detail.refused?.length
        ? m.task_block_waiting_providers_refused({ refused: detail.refused.map(engineState).join('; '), providers: detail.providers.map(waitingFor).join(' ') })
        : m.task_block_waiting_providers({ providers: detail.providers.map(waitingFor).join(' ') });
    case 'recovery_changed':
      return m.srv_chat_recovery_changed();
    case 'no_engine':
      return (context === 'history' ? m.task_block_no_engine_history : m.task_block_no_engine)({ agent: detail.agent, engines: detail.engines.map(engineState).join('; ') });
    case 'plan_limit':
      return m.task_block_plan_limit({ error: detail.error });
    case 'block_unusable':
      return m.task_block_block_unusable({ agent: detail.agent, block: detail.block, problem: detail.problem });
    case 'lead_failed':
      return m.task_block_lead_failed({ agent: detail.agent, error: detail.error });
    case 'goal_blocked':
      return m.task_block_goal_blocked({ agent: detail.agent, phase: phaseTitle(detail.phase), obstacle: detail.obstacle });
    case 'check_unavailable':
      return detail.reason === 'timed_out'
        ? m.execution_policy_tests_timed_out({ command: detail.command, minutes: detail.minutes ?? 15 })
        : m.execution_policy_tests_unavailable({ command: detail.command });
    case 'verification_failed':
      return m.execution_policy_verification_unavailable({ reason: detail.reason });
    case 'verification_replay_blocked':
      return m.execution_policy_verification_repeat_effect();
    case 'verification_source_changed':
      return m.execution_policy_verification_source_changed();
    case 'completion_verification_missing':
      return m.srv_chat_completion_evidence({ title: detail.title });
    case 'execution_failed':
      return detail.role === 'lead'
        ? m.task_block_execution_failed_lead({ agent: detail.agent, error: detail.error })
        : m.task_block_execution_failed_reviewer({ agent: detail.agent, error: detail.error });
    case 'git_pointer_changed':
      return m.task_block_git_pointer_changed({ agent: detail.agent });
    case 'budget_used':
      return m.task_block_budget_used({ max: detail.max });
    case 'licence':
      return m.task_block_licence();
    case 'token_budget_used':
      return detail.scope === 'task' ? m.task_block_token_budget_task({ used: detail.used, max: detail.max }) : m.task_block_token_budget_project({ used: detail.used, max: detail.max });
    case 'lead_unavailable':
      return m.task_block_lead_unavailable({ agent: detail.agent ?? m.task_block_agent_unknown() });
    case 'no_lead':
      return m.task_block_no_lead();
    case 'review_rounds': {
      const inputs = { phase: phaseTitle(detail.phase), rounds: detail.rounds, findings: detail.findings.join('; ') };
      return detail.alternative ? m.task_block_review_rounds_alternative(inputs) : m.task_block_review_rounds(inputs);
    }
    case 'dynamic_reviews_missing':
      return m.srv_dynamic_core_named_reviews_missing({ names: detail.names.join(', ') });
    case 'dynamic_final_reviewer_missing':
      return m.srv_dynamic_core_final_reviewer_missing();
    case 'review_stagnation':
      return m.task_block_review_stagnation({ phase: phaseTitle(detail.phase), findings: detail.findings.join('; ') });
    case 'review_repeated':
      return m.task_block_review_repeated({ phase: phaseTitle(detail.phase), findings: detail.findings.join('; ') });
    case 'review_decision':
      return m.task_block_review_decision({ phase: phaseTitle(detail.phase), questions: detail.questions.join('; ') });
    case 'lead_question':
      return detail.class === 'owner' ? m.task_block_owner_question({ question: detail.question }) : m.task_block_lead_question({ agent: detail.agent, question: detail.question });
    case 'missing_project_key':
      return m.task_block_missing_project_key({ names: detail.names.join(', '), reason: detail.reason });
    case 'exchange_limit':
      return m.task_block_exchange_limit({ rounds: detail.rounds, phase: phaseTitle(detail.phase), findings: detail.findings.join('; ') });
    case 'tests_database':
      return m.task_block_tests_database({ command: detail.command, connection: detail.connection, database: detail.database });
    case 'tests_desktop_apps':
      return m.task_block_tests_desktop_apps({ command: detail.command });
    case 'tests_no_phase':
      return m.task_block_tests_no_phase();
    case 'tests_rounds':
      return [(detail.tries ?? 0) > detail.rounds + 1 ? m.task_block_tests_tries({ tries: detail.tries! }) : m.task_block_tests_rounds({ rounds: detail.rounds }),
        ...(detail.failing?.length ? [m.task_block_tests_failing({ lines: detail.failing.join('; ') })] : []),
        ...(detail.blocked?.length ? [m.task_block_tests_isolation({ list: detail.blocked.slice(0, 6).join(', ') + (detail.blocked.length > 6 ? ', …' : '') })] : [])].join('. ');
    case 'tryout_rounds':
      return m.task_block_tryout_rounds({ rounds: detail.rounds });
    case 'evidence_missing':
      return m.task_block_evidence_missing({ rounds: detail.rounds, criteria: detail.criteria.join('; ') });
    case 'recovery_required':
      return m.task_block_recovery_required({ phase: phaseTitle(detail.phase), diagnostics: detail.executions.map(e => `${e.state}: ${e.errorClass ?? 'unknown'}`).join('; ') || 'unknown' });
    case 'internal':
      return m.task_block_internal({ error: detail.error });
    default:
      // A code from a newer runtime: its English.
      return reason;
  }
}

export interface BlockParts {
  headline: string;
  summary: string;
  details: string[];
}

export interface RecoveryChoice {
  label: string;
  hint: string;
  instruction: string;
}

/**
 * Separates a blocked reason into a concise one-line headline, a 2-3 sentence plain-language
 * summary in the user's language, and collapsible technical details so long findings or diagnostics
 * do not flood the card or banner.
 */
export function blockParts(reason: string, detail: BlockDetail | null | undefined, customSummary?: string | null): BlockParts {
  const cleanCustom = customSummary?.trim() || null;
  const keepCustom = Boolean(cleanCustom && (cleanCustom.length <= 320 || (!cleanCustom.includes('; ') && cleanCustom.length <= 600)));
  if (!detail) {
    if (reason.length <= 140 && !reason.includes('; ')) {
      return {
        headline: reason,
        summary: keepCustom && cleanCustom ? cleanCustom : m.task_block_summary_generic(),
        details: cleanCustom && !keepCustom ? [cleanCustom] : [],
      };
    }
    const parts = reason.split(/;\s+/).map((s) => s.trim()).filter(Boolean);
    return single({
      headline: m.task_banner_blocked(),
      summary: keepCustom && cleanCustom ? cleanCustom : m.task_block_summary_generic(),
      details: parts.length > 1 ? parts : [reason],
    });
  }
  let headline: string;
  let defaultSummary: string;
  let details: string[] = [];
  switch (detail.code) {
    case 'review_repeated':
      headline = m.task_block_review_repeated_short({ round: (detail as { round?: number }).round ?? 2 });
      defaultSummary = m.task_block_summary_review();
      details = detail.findings.filter(Boolean);
      break;
    case 'review_rounds':
      headline = m.task_block_review_rounds_short({ rounds: detail.rounds });
      defaultSummary = m.task_block_summary_review();
      details = detail.findings.filter(Boolean);
      break;
    case 'review_stagnation':
      headline = m.task_block_review_stagnation_short({ rounds: (detail as { rounds?: number }).rounds ?? 2 });
      defaultSummary = m.task_block_summary_review();
      details = detail.findings.filter(Boolean);
      break;
    case 'exchange_limit':
      headline = m.task_block_exchange_limit_short({ limit: detail.rounds });
      defaultSummary = m.task_block_summary_review();
      details = detail.findings.filter(Boolean);
      break;
    case 'review_decision':
      headline = m.task_block_review_decision_short();
      defaultSummary = m.task_block_summary_decision();
      details = detail.questions.filter(Boolean);
      break;
    case 'lead_question':
      headline = detail.question.length <= 160 ? blockText(reason, detail) : m.task_block_review_decision_short();
      defaultSummary = m.task_block_summary_decision();
      details = detail.question.length > 160 ? [detail.question] : [];
      break;
    case 'needs_brief':
      headline = blockText(reason, detail);
      defaultSummary = m.task_block_summary_decision();
      break;
    case 'evidence_missing':
      headline = m.task_block_evidence_missing_short({ rounds: detail.rounds });
      defaultSummary = m.task_block_summary_evidence();
      details = detail.criteria.filter(Boolean);
      break;
    case 'goal_blocked':
      headline = m.task_block_goal_blocked_short({ agent: detail.agent, phase: phaseTitle(detail.phase) });
      defaultSummary = m.task_block_summary_generic();
      details = [detail.obstacle].filter(Boolean);
      break;
    case 'recovery_required':
      headline = m.task_block_recovery_required_short({ phase: phaseTitle(detail.phase) });
      defaultSummary = m.task_block_summary_recovery();
      details = detail.executions.map((e) => `${e.state}: ${e.errorClass ?? 'unknown'}`);
      break;
    case 'tests_rounds':
    case 'tryout_rounds':
    case 'tests_no_phase':
    case 'check_unavailable':
    case 'verification_failed':
    case 'verification_source_changed':
    case 'verification_replay_blocked':
      headline = blockText(reason, detail);
      defaultSummary = m.task_block_summary_verification();
      break;
    case 'lead_failed':
    case 'execution_failed':
    case 'plan_limit':
    case 'internal':
      headline = detail.error && (detail.error.length > 140 || detail.error.includes('; ')) ? m.task_banner_blocked() : blockText(reason, detail);
      defaultSummary = m.task_block_summary_verification();
      if (detail.error && (detail.error.length > 140 || detail.error.includes('; '))) details = [blockText(reason, detail)];
      break;
    case 'block_unusable':
      headline = detail.problem && (detail.problem.length > 140 || detail.problem.includes('; ')) ? m.task_banner_blocked() : blockText(reason, detail);
      defaultSummary = m.task_block_summary_verification();
      if (detail.problem && (detail.problem.length > 140 || detail.problem.includes('; '))) details = [blockText(reason, detail)];
      break;
    case 'no_engine':
      headline = blockText(reason, detail);
      defaultSummary = m.task_block_summary_no_engine();
      break;
    default:
      headline = blockText(reason, detail);
      defaultSummary = m.task_block_summary_generic();
      break;
  }
  const summary = keepCustom && cleanCustom ? cleanCustom : defaultSummary;
  if (cleanCustom && !keepCustom && !details.length) {
    details = cleanCustom.split(/;\s+/).map((s) => s.trim()).filter(Boolean);
  }
  return single({ headline, summary, details });
}

/** One reason folded behind "The run is blocked." says nothing the reason itself would not: it is the headline. */
function single(parts: BlockParts): BlockParts {
  return parts.headline === m.task_banner_blocked() && parts.details.length === 1
    ? { ...parts, headline: parts.details[0]!, details: [] }
    : parts;
}

/**
 * Whether the stuck card marks this answer as the one to take (filled, with the star): the first of the speaker's ways
 * forward. On a lead's own question for the owner only the lead's pick is marked; one asked before leads named a pick marks none.
 */
export const markedAnswer = (question: { stopReason?: string }, choice: { recommended?: true }, index: number): boolean =>
  index === 0 && (question.stopReason !== 'owner_decision' || choice.recommended === true);

/**
 * Localized, clickable recovery choices for a blocked work item when the runtime has not provided
 * task-specific choices (or alongside the free-text instruction input).
 */
export function defaultRecoveryChoices(detail: BlockDetail | null | undefined): RecoveryChoice[] {
  switch (detail?.code) {
    case 'review_repeated':
    case 'review_rounds':
    case 'review_stagnation':
    case 'exchange_limit':
    case 'evidence_missing':
      return [
        { label: m.task_recovery_choice_fix_findings(), hint: m.task_recovery_choice_fix_findings_hint(), instruction: m.task_recovery_choice_fix_findings_instruction() },
        { label: m.task_recovery_choice_accept_current(), hint: m.task_recovery_choice_accept_current_hint(), instruction: m.task_recovery_choice_accept_current_instruction() },
        { label: m.task_recovery_choice_simpler(), hint: m.task_recovery_choice_simpler_hint(), instruction: m.task_recovery_choice_simpler_instruction() },
      ];
    case 'review_decision':
    case 'lead_question':
    case 'needs_brief':
      return [
        { label: m.task_recovery_choice_team_decide(), hint: m.task_recovery_choice_team_decide_hint(), instruction: m.task_recovery_choice_team_decide_instruction() },
        { label: m.task_recovery_choice_minimal_scope(), hint: m.task_recovery_choice_minimal_scope_hint(), instruction: m.task_recovery_choice_minimal_scope_instruction() },
        { label: m.task_recovery_choice_accept_current(), hint: m.task_recovery_choice_accept_current_hint(), instruction: m.task_recovery_choice_accept_current_instruction() },
      ];
    case 'verification_replay_blocked': return [];
    case 'tests_rounds':
    case 'tryout_rounds':
    case 'tests_no_phase':
    case 'check_unavailable':
    case 'verification_failed':
    case 'verification_source_changed':
    case 'lead_failed':
    case 'execution_failed':
    case 'block_unusable':
      return [
        { label: m.task_recovery_choice_fix_checks(), hint: m.task_recovery_choice_fix_checks_hint(), instruction: m.task_recovery_choice_fix_checks_instruction() },
        { label: m.task_recovery_choice_simpler(), hint: m.task_recovery_choice_simpler_hint(), instruction: m.task_recovery_choice_simpler_instruction() },
        { label: m.task_recovery_choice_retry_step(), hint: m.task_recovery_choice_retry_step_hint(), instruction: '' },
      ];
    // The machine is what stops the run (no CLI can run, no licence): a way that changes the task fixes nothing.
    // The person sets the machine up (the work goes on by itself then), or tries it again as it is.
    case 'no_engine':
    case 'licence':
      return [{ label: m.task_recovery_choice_retry_step(), hint: m.task_recovery_choice_retry_step_hint(), instruction: '' }];
    // A token limit is the person's cost decision: going on grants the task another limit's worth, and the button says so.
    case 'token_budget_used':
      if (detail.scope === 'task') return [{ label: m.task_recovery_choice_more_tokens({ max: detail.max }), hint: m.task_recovery_choice_more_tokens_hint(), instruction: '' }];
      return [{ label: m.task_recovery_choice_retry_step(), hint: m.task_recovery_choice_retry_step_hint(), instruction: '' }];
    default:
      return [
        { label: m.task_recovery_choice_team_decide(), hint: m.task_recovery_choice_team_decide_hint(), instruction: m.task_recovery_choice_team_decide_instruction() },
        { label: m.task_recovery_choice_simpler(), hint: m.task_recovery_choice_simpler_hint(), instruction: m.task_recovery_choice_simpler_instruction() },
        { label: m.task_recovery_choice_retry_step(), hint: m.task_recovery_choice_retry_step_hint(), instruction: '' },
      ];
  }
}

import { getLocale, m } from '@orqestria/i18n';
import type { ChatMessage, ChatTask, MergeProblem, TaskFailure, UnblockQuestion } from '../../src/client/api';
import { h } from '../../src/dom';
import { waitReasonText } from '../goLiveTexts';
import { replyFailureText } from '../hubSignIn';
import { allowanceLabel } from '../projectLead';
import { blockText, integrationState } from '../runText';

export const PROVIDER_LABEL: Record<string, string> = {
  'claude-code': 'Claude Code', // i18n-ignore
  codex: 'Codex CLI', // i18n-ignore
  antigravity: 'Antigravity', // i18n-ignore
};

/** Formats an option label with inline explanation into title + description spans while preserving full textContent. */
export function formatAskOption(option: string): HTMLElement {
  const paren = /^(.+?)\s+(\([^()]+\))$/.exec(option);
  if (paren) {
    return h('span', { class: 'hub-ask__label' },
      h('span', { class: 'hub-ask__title' }, `${paren[1]!} `),
      h('span', { class: 'hub-ask__desc' }, paren[2]!));
  }
  const dash = /^(.+?)\s+([—–-]\s+.+)$/.exec(option);
  if (dash) {
    return h('span', { class: 'hub-ask__label' },
      h('span', { class: 'hub-ask__title' }, `${dash[1]!} `),
      h('span', { class: 'hub-ask__desc' }, dash[2]!));
  }
  return h('span', { class: 'hub-ask__label' }, option);
}

export function engineStateText(state: string): string {
  switch (state) {
    case 'turn_timeout': case 'timeout': return m.hub_engine_state_timeout();
    case 'held': return m.hub_engine_state_held();
    case 'paused': return m.task_block_engine_paused();
    case 'near_hold': return m.hub_engine_state_near_hold();
    case 'degraded': return m.hub_engine_state_degraded();
    case 'signed_out': return m.hub_engine_state_signed_out();
    case 'auth': return m.hub_engine_state_auth();
    case 'not_installed': return m.hub_engine_state_not_installed();
    case 'check_failed': return m.hub_engine_state_check_failed();
    default: return state; // i18n-ignore
  }
}

/** Why a reply failed, in the page's language from its kind. */
export function replyError(message: ChatMessage): string {
  // A reply the runtime's stop cut off may have no CLI yet: its words do not name one.
  const cli = message.provider ? PROVIDER_LABEL[message.provider] ?? message.provider : '';
  return (message.failure && (cli || message.failure.kind === 'interrupted') && replyFailureText(message.failure, cli))
    || message.error
    || m.hub_msg_failed();
}

/** A card that waits for the person's decision (a question kept for the owner, or a stop ruled theirs), not a stuck step. */
export function ownerDecision(question: UnblockQuestion): boolean {
  return !question.businessCheck && !question.machineReason && (question.stopReason === 'owner_decision' || Boolean(question.ownerField));
}

/** A task's question in the page's language, from its kind and fields. */
export function questionText(question: NonNullable<ChatTask['question']>): string {
  if (question.kind === 'unblock') return question.businessCheck ? m.srv_dynamic_hub_business_question()
    : ownerDecision(question) ? m.hub_task_question_decision_title({ title: question.title }) : m.hub_task_question_unblock({ title: question.title });
  if (question.kind === 'merge' && question.branch) return question.publish ? m.hub_task_question_merge_publish({ branch: question.branch }) : m.hub_task_question_merge({ branch: question.branch });
  if (question.kind === 'start' && question.reason === null) return m.hub_task_question_start();
  return question.text;
}

/** Names as the page's language lists them ("Ann and Ben", "Anna és Ben"). */
export const nameList = (names: string[]) => new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(names);

/** A reply still to come: being written, or waiting for a quota. */
export const inProgress = (status: ChatMessage['status']) => status === 'running' || status === 'waiting';

/** A consult round's messages as the chat draws them, and the last of them in the chat. */
export interface RoundParts {
  draft: ChatMessage | null;
  views: ChatMessage[];
  final: ChatMessage | null;
  lastPart: ChatMessage;
}

/** The id of the draft a message's round hangs on; null for a message outside a round. */
export const roundDraftId = (message: ChatMessage): string | null =>
  (message.round ? (message.round.step === 'draft' ? message.id : message.round.of) : null);

/** The conversation's consult rounds by their draft's id; a round's last final answer counts. */
export function roundsOf(messages: ChatMessage[]): Map<string, RoundParts> {
  const rounds = new Map<string, RoundParts>();
  for (const message of messages) {
    const id = roundDraftId(message);
    if (!id || !message.round) continue;
    const round = rounds.get(id) ?? { draft: null, views: [], final: null, lastPart: message };
    if (message.round.step === 'draft') round.draft = message;
    else if (message.round.step === 'view') round.views.push(message);
    else round.final = message;
    round.lastPart = message;
    rounds.set(id, round);
  }
  return rounds;
}

/** What a reply waits for, and when it continues: the day and the time, in the page's language. */
export function waitingText(message: Pick<ChatMessage, 'waitUntil' | 'waitProviders' | 'waitLicence' | 'queued'>): string {
  if (message.queued) return m.hub_msg_queued();
  if (message.waitLicence) return m.hub_msg_waiting_licence();
  const clis = nameList([...new Set((message.waitProviders ?? []).map((p) => PROVIDER_LABEL[p.provider] ?? p.provider))]);
  if (message.waitProviders?.some(p => p.checkFailed || p.paused)) return blockText('', { code: 'waiting_providers', providers: message.waitProviders });
  const until = message.waitUntil ? new Date(message.waitUntil) : null;
  if (!until || Number.isNaN(until.getTime())) return m.hub_msg_waiting_later({ clis });
  return m.hub_msg_waiting({ clis, time: until.toLocaleString(getLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) });
}

function mergeProblems(problems: MergeProblem[]): string {
  return problems.map((p) => m.hub_note_merge_problem({ title: p.title, problem: 'state' in p ? integrationState(p.state) : p.error })).join('; ');
}

/** Why a task failed, in the page's language from its kind; errors are the tools' own words. */
export function failureText(failure: TaskFailure): string {
  switch (failure.kind) {
    case 'no_cli': return m.hub_task_failure_no_cli();
    case 'spec_failed': return m.hub_task_failure_spec_failed();
    case 'spec_invalid': return m.hub_task_failure_spec_invalid();
    case 'items_failed': return m.hub_task_failure_items_failed({ error: failure.error });
    case 'merge_failed': return m.hub_task_failure_merge_failed({ branch: failure.branch, problems: mergeProblems(failure.problems) });
  }
}

/** A failed task's error in the page's language. */
export function taskError(task: Pick<ChatTask, 'error' | 'failure'>): string | null {
  return (task.failure && failureText(task.failure)) || task.error;
}

/** A task note in the page's language, from its kind and fields. */
export function noteText(message: Pick<ChatMessage, 'content' | 'note'>): string {
  const note = message.note;
  if (!note) return message.content.replace(/^[📸🧪🎨💡🎁📝💬📘🚀⏱⏭⏸]\uFE0F?\s+/u, '');
  switch (note.kind) {
    case 'dynamic_reserve':
      return m.srv_dynamic_hub_reserve_added({ title: note.title, criterion: note.criterion });
    case 'failed':
      return failureText(note.failure) || message.content;
    case 'not_started':
      return m.hub_note_not_started();
    case 'not_merged':
      return m.hub_note_not_merged();
    case 'on_board': {
      const titles = note.titles.map((title) => m.hub_note_quoted({ title })).join(', ');
      return note.path === 'board' ? m.hub_note_on_board_board({ titles }) : m.hub_note_on_board_chat({ titles });
    }
    case 'start_failed':
      return m.hub_note_start_failed({ title: note.title, error: note.error });
    case 'started': {
      const { title, lead } = note;
      if (!note.reviewers.length) return lead ? m.hub_note_started_lead({ title, lead }) : m.hub_note_started({ title });
      const reviewers = nameList(note.reviewers);
      const one = note.reviewers.length === 1;
      if (lead) return one ? m.hub_note_started_lead_reviewer({ title, lead, reviewers }) : m.hub_note_started_lead_reviewers({ title, lead, reviewers });
      return one ? m.hub_note_started_reviewer({ title, reviewers }) : m.hub_note_started_reviewers({ title, reviewers });
    }
    case 'blocked':
      // A question the lead keeps for the owner is the card's to ask: the line only says a decision waits.
      return waitsOnPerson(note)
        ? m.hub_note_decision_needed({ title: note.title })
        : m.hub_note_blocked({ title: note.title, reason: blockText(note.reason, note.block) });
    case 'recovery_wait': {
      const condition = note.condition === 'dependency' ? m.srv_chat_recovery_wait_dependency({ subject: note.subject })
        : note.condition === 'provider' ? m.srv_chat_recovery_wait_provider({ subject: note.subject })
        : note.condition === 'licence' ? m.srv_chat_recovery_wait_licence() : m.srv_chat_recovery_wait_capacity();
      const format = (value: string) => new Intl.DateTimeFormat(getLocale(), { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));
      return m.srv_chat_recovery_wait_note({ title: note.title, condition, until: format(note.until), next: format(note.nextCheckAt) });
    }
    case 'parked':
      return m.srv_chat_parked_note({ title: note.title, why: note.why });
    case 'open_points':
      return openPointText(note.title, note.gate, note.lines);
    case 'allowance_renewed':
      return m.srv_chat_allowance_renewed_note({ title: note.title, max: note.max });
    case 'settled_by_agents':
      return m.srv_chat_settled_by_agents_note({ question: note.question });
    case 'lessons_learned':
      return m.srv_lessons_note({ agent: note.agent, count: note.count });
    case 'repo_lessons_learned':
      return m.srv_lessons_repo_task_note({ count: note.count });
    case 'skill_drafted':
      return (note.revises ? m.srv_lessons_skill_revised_note : m.srv_lessons_skill_drafted_note)({ name: note.name, title: note.title });
    case 'restarted':
      return m.hub_note_restarted({ title: note.title, restart: note.restart, of: note.of });
    case 'recovery_step':
      return note.undoable ? m.hub_recovery_step_undoable_note({ title: note.title, label: note.label }) : m.hub_recovery_step_note({ title: note.title, label: note.label });
    case 'recovery_undone':
      return m.hub_recovery_undone_note({ title: note.title });
    case 'allowance_used':
      return m.hub_allowance_used_note({ title: note.title, allowance: allowanceLabel(note.allowance), label: note.label });
    case 'resumed':
      return m.hub_note_resumed({ title: note.title });
    case 'screenshots': {
      const failed = note.failed ? ` ${m.hub_note_screenshots_failed({ count: note.failed })}` : '';
      const inputs = { title: note.title, count: note.count, failed };
      return note.decision ? m.hub_note_screenshots_decision(inputs) : m.hub_note_screenshots(inputs);
    }
    case 'no_screenshots':
      return m.hub_note_no_screenshots({ title: note.title, error: note.error ?? m.hub_note_no_screen() });
    case 'tryout':
      if (note.result === 'sent_back_screen') {
        if (note.layout) return m.hub_note_tryout_screen_layout({ title: note.title, screen: note.screen });
        if (note.content) return m.hub_note_tryout_screen_content({ title: note.title, screen: note.screen });
        return note.status === null
          ? m.hub_note_tryout_screen_uncaught({ title: note.title, screen: note.screen })
          : m.hub_note_tryout_screen_status({ title: note.title, screen: note.screen, status: note.status });
      }
      return note.result === 'sent_back_start' ? m.hub_note_tryout_sent_back_start({ title: note.title, step: note.step }) : m.hub_note_tryout_app_failing({ title: note.title });
    case 'tests': {
      const inputs = { title: note.title, command: note.command ?? '' };
      return {
        passed: m.hub_note_tests_passed,
        failed: m.hub_note_tests_failed,
        none: m.hub_note_tests_none,
        unsafe: m.hub_note_tests_unsafe,
        off: m.hub_note_tests_off,
        not_started: m.hub_note_tests_not_started,
        timed_out: m.hub_note_tests_timed_out,
        stood_in: m.hub_note_tests_stood_in,
        inherited: m.hub_note_tests_inherited,
      }[note.result](inputs);
    }
    case 'images':
      return m.hub_note_images({ agent: note.agent, title: note.title, count: note.count });
    case 'design_reference':
      return m.hub_note_design_reference({ agent: note.agent, title: note.title, reference: note.reference, site: note.url ? ` (${new URL(note.url).hostname.replace(/^www\./, '')})` : '' });
    case 'design_directions': {
      const made = m.hub_note_design_directions({ agent: note.agent, title: note.title, names: nameList(note.names) });
      return `${made} ${note.winner ? m.hub_note_design_directions_chosen({ winner: note.winner }) : note.again ? m.hub_note_design_directions_again() : m.hub_note_design_directions_lead({ agent: note.agent })}`;
    }
    case 'review_insights':
      return m.hub_note_review_insights({ title: note.title, count: note.count });
    case 'done': {
      const parts: string[] = [m.hub_note_done({ title: note.title })];
      if (note.did) parts.push(note.did);
      if (note.left) parts.push(note.left.length ? m.hub_note_done_left({ titles: nameList(note.left.map((t) => m.hub_note_quoted({ title: t }))) }) : m.hub_note_done_closing());
      return parts.join(' ');
    }
    case 'all_done_no_merge':
      return m.hub_note_all_done_no_merge();
    case 'merge_conflict':
      return m.hub_note_merge_conflict({ title: note.title, branch: note.branch, files: note.files });
    case 'merge_problems':
      return m.hub_note_merge_problems({ branch: note.branch, problems: mergeProblems(note.problems) });
    case 'merged':
      return m.hub_note_merged({ branch: note.branch });
    case 'published':
      if (note.by === 'person') return note.url ? m.hub_note_published_live_by_you({ url: note.url }) : m.hub_note_published_live_by_you_no_url();
      return note.url ? m.hub_note_published_live({ url: note.url }) : m.hub_note_published_live_no_url();
    case 'publish_waiting':
      return m.hub_note_publish_waiting({ reason: waitReasonText(note.reason) });
    case 'publish_failed':
      return note.environment === 'live' ? m.hub_note_publish_failed_live() : m.hub_note_publish_failed_test();
    case 'publish_other_branch':
      return m.hub_note_publish_other_branch({ branch: note.branch });
    case 'opinion_timeout':
      return m.hub_note_opinion_timeout({ agent: note.agent, minutes: note.minutes });
    case 'opinion_skipped':
      return note.reason === 'stopped' ? m.hub_note_opinion_stopped({ agent: note.agent }) : m.hub_note_opinion_failed({ agent: note.agent });
    case 'engine_skipped':
      return m.hub_note_engine_skipped({
        agent: note.agent,
        engines: note.skipped.map((s) => `${PROVIDER_LABEL[s.provider] ?? s.provider} (${engineStateText(s.state)})`).join(', '),
        cli: PROVIDER_LABEL[note.ranOn] ?? note.ranOn,
      });
    case 'spec_retry':
      return m.hub_note_spec_retry({ speaker: note.speaker, attempt: note.attempt, of: note.of });
    case 'task_cancelled':
      return note.onBoard ? m.hub_note_task_cancelled_on_board() : m.hub_note_task_cancelled();
    case 'task_continued':
      return m.hub_note_task_continued();
    case 'goals_drafted':
      return m.hub_note_goals_drafted({ speaker: note.speaker });
    case 'unblock_chosen':
      if (!note.choice) return m.hub_note_unblock_retried({ title: note.title });
      if (!note.speaker) return m.hub_note_unblock_chosen({ title: note.title, choice: note.choice });
      if (note.assumed && note.why) return m.hub_note_unblock_assumed_by({ title: note.title, choice: note.choice, speaker: note.speaker, why: note.why });
      return m.hub_note_unblock_chosen_by({ title: note.title, choice: note.choice, speaker: note.speaker })
        + (note.notChosen?.length ? ` ${m.hub_note_unblock_not_chosen({ choices: note.notChosen.join(', ') })}` : '');
    case 'unblock_stopped':
      return m.hub_note_unblock_stopped({ title: note.title });
    case 'unblock_view_skipped':
      return m.hub_note_unblock_view_skipped({ agent: note.agent, speaker: note.speaker });
    case 'lead_answered':
      return m.hub_note_lead_answered({ agent: note.agent, lead: note.lead, title: note.title, question: note.question });
    case 'block_skipped':
      return m.hub_note_block_skipped({ agent: note.agent, title: note.title, block: note.block });
    case 'handoff':
      return m.hub_note_handoff({ title: note.title });
    default:
      return message.content;
  }
}

/** A note whose next step is the person's: a decision the lead keeps for the owner, or a publish waiting for them. */
export function waitsOnPerson(note: ChatMessage['note']): boolean {
  return (note?.kind === 'blocked' && note.block?.code === 'lead_question' && note.block.class === 'owner') || note?.kind === 'publish_waiting';
}

/** One open point in words (the server's openPointText): the work item, the gate and what the gate left open. */
export function openPointText(title: string, gate: 'review' | 'tests' | 'proof' | 'obstacle', lines: string[]): string {
  const points = lines.join('; ');
  if (gate === 'tests') return m.srv_chat_open_points_tests({ title });
  if (!points) return m.srv_chat_open_points_unnamed({ title });
  return gate === 'review' ? m.srv_chat_open_points_review({ title, points }) : gate === 'obstacle' ? m.srv_chat_open_points_obstacle({ title, points }) : m.srv_chat_open_points_proof({ title, points });
}

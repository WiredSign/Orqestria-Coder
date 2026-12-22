import { getLocale, m, type Locale } from '@orqestria/i18n';
import type { Priority, WorkItemState, WorkItemType } from './types';

export interface Messages {
  types: Record<WorkItemType, string>;
  priorities: Record<Priority, string>;
  states: Record<WorkItemState, string>;
  verdicts: { approved: string; changes_requested: string; rejected: string };
  isWorking: string;
  staleChip: string;
  stoppedChip: string;
  stoppedHint: string;
  continueTask: string;
  startTask: string;
  startHint: string;
  staleHint: string;
  sentryChip: (shortId: string) => string;
  errorChip: (number: number) => string;
  chatChip: string;
  chatHint: string;
  roadmapChip: string;
  roadmapHint: string;
  waitingOn: string;
  lead: string;
  reviewer: string;
  comments: string;
  /** The card's token figure, short ("1.2M"), and its full reading for the tooltip. */
  tokens: (count: number) => { short: string; hint: string };
  emptyColumn: string;
  progressDefault: string;
  progressDone: string;
  progressFailed: string;
  /** The step dots' name: "Step 3 of 5: Legal check". */
  stepsLabel: (current: number, total: number, phase: string) => string;
  stepsDone: (total: number) => string;
  move: {
    hint: string;
    moved: (title: string, column: string, position: number, total: number) => string;
    rejected: (title: string, reason?: string) => string;
    notAllowed: (title: string, column: string) => string;
  };
  /** Drop zones under the board while dragging, and their confirmations (ContentTrail task_board.php). */
  removal: {
    trashLabel: string;
    trashHover: string;
    archiveLabel: string;
    archiveHover: string;
    deleteTitle: string;
    deleteBody: (title: string) => string;
    deleteYes: string;
    deleting: string;
    archiveTitle: string;
    archiveBody: (title: string) => string;
    archiveYes: string;
    archiving: string;
    cancel: string;
    archived: (title: string) => string;
    deleted: (title: string) => string;
    /** "Archive all items" in a column header (ContentTrail's archive_all_tasks). */
    archiveAllLabel: (column: string) => string;
    archiveAllTitle: (column: string) => string;
    archiveAllBody: (count: number) => string;
    archiveAllYes: string;
    archivedAll: (archived: number, kept: number) => string;
    /** Nothing could be archived: every done item has an open subtask or run. */
    archiveAllKept: (kept: number) => string;
  };
  quickAdd: {
    label: string;
    retry: string;
    placeholder: string;
    inputLabel: (column: string) => string;
    added: (title: string, column: string) => string;
    failed: (reason?: string) => string;
  };
  projects: {
    switcherLabel: string;
    search: string;
    clearSearch: string;
    noMatches: string;
    newProject: string;
    running: (n: number) => string;
    blocked: (n: number) => string;
    idle: string;
  };
  announce: {
    moved: (agent: string, title: string, column: string) => string;
    started: (agent: string, title: string) => string;
    finished: (agent: string, title: string) => string;
    commented: (agent: string, title: string) => string;
    created: (agent: string, title: string) => string;
    removed: (agent: string, title: string) => string;
  };
}

/**
 * The board's texts in one locale, from the board catalog (packages/i18n/messages/board). Without a
 * locale they follow the current one; the board components take this object so the demo can switch
 * language without a reload.
 */
export function boardMessages(locale?: Locale): Messages {
  const o = locale ? { locale } : {};
  return {
    types: { epic: m.board_type_epic({}, o), task: m.board_type_task({}, o), subtask: m.board_type_subtask({}, o), bug: m.board_type_bug({}, o), spike: m.board_type_spike({}, o) },
    priorities: { low: m.board_priority_low({}, o), medium: m.board_priority_medium({}, o), high: m.board_priority_high({}, o), urgent: m.board_priority_urgent({}, o) },
    states: {
      backlog: m.board_state_backlog({}, o),
      ready: m.board_state_ready({}, o),
      running: m.board_state_running({}, o),
      validating: m.board_state_validating({}, o),
      done: m.board_state_done({}, o),
      blocked: m.board_state_blocked({}, o),
      waiting_approval: m.board_state_waiting_approval({}, o),
      paused: m.board_state_paused({}, o),
      failed: m.board_state_failed({}, o),
      cancelled: m.board_state_cancelled({}, o),
      review: m.board_state_review({}, o),
      deployed: m.board_state_deployed({}, o),
    },
    verdicts: { approved: m.board_verdict_approved({}, o), changes_requested: m.board_verdict_changes_requested({}, o), rejected: m.board_verdict_rejected({}, o) },
    isWorking: m.board_is_working({}, o),
    staleChip: m.board_stale_chip({}, o),
    stoppedChip: m.board_card_stopped({}, o),
    stoppedHint: m.board_card_stopped_hint({}, o),
    continueTask: m.board_card_continue({}, o),
    startTask: m.board_card_start({}, o),
    startHint: m.board_card_start_hint({}, o),
    staleHint: m.board_stale_hint({}, o),
    sentryChip: (id) => m.board_sentry_chip({ id }, o),
    errorChip: (number) => m.board_error_chip({ number: String(number) }, o),
    chatChip: m.board_chat_chip({}, o),
    chatHint: m.board_chat_hint({}, o),
    roadmapChip: m.board_roadmap_chip({}, o),
    roadmapHint: m.board_roadmap_hint({}, o),
    waitingOn: m.board_waiting_on({}, o),
    lead: m.board_lead({}, o),
    reviewer: m.board_reviewer({}, o),
    comments: m.board_comments({}, o),
    tokens: (count) => {
      const lang = locale ?? getLocale();
      return {
        short: new Intl.NumberFormat(lang, { notation: 'compact', maximumFractionDigits: 1 }).format(count),
        hint: m.board_tokens_hint({ count: new Intl.NumberFormat(lang).format(count) }, o),
      };
    },
    emptyColumn: m.board_empty_column({}, o),
    progressDefault: m.board_progress_default({}, o),
    progressDone: m.board_progress_done({}, o),
    progressFailed: m.board_progress_failed({}, o),
    stepsLabel: (current, total, phase) => m.board_steps_label({ current, total, phase }, o),
    stepsDone: (total) => m.board_steps_done_label({ total }, o),
    move: {
      hint: m.board_move_hint({}, o),
      moved: (title, column, position, total) => m.board_move_moved({ title, column, position, total }, o),
      rejected: (title, reason) => (reason ? m.board_move_rejected_reason({ title, reason }, o) : m.board_move_rejected({ title }, o)),
      notAllowed: (title, column) => m.board_move_not_allowed({ title, column }, o),
    },
    removal: {
      trashLabel: m.board_removal_trash_label({}, o),
      trashHover: m.board_removal_trash_hover({}, o),
      archiveLabel: m.board_removal_archive_label({}, o),
      archiveHover: m.board_removal_archive_hover({}, o),
      deleteTitle: m.board_removal_delete_title({}, o),
      deleteBody: (title) => m.board_removal_delete_body({ title }, o),
      deleteYes: m.board_removal_delete_yes({}, o),
      deleting: m.board_removal_deleting({}, o),
      archiveTitle: m.board_removal_archive_title({}, o),
      archiveBody: (title) => m.board_removal_archive_body({ title }, o),
      archiveYes: m.board_removal_archive_yes({}, o),
      archiving: m.board_removal_archiving({}, o),
      cancel: m.board_removal_cancel({}, o),
      archived: (title) => m.board_removal_archived({ title }, o),
      deleted: (title) => m.board_removal_deleted({ title }, o),
      archiveAllLabel: (column) => m.board_removal_archive_all_label({ column }, o),
      archiveAllTitle: (column) => m.board_removal_archive_all_title({ column }, o),
      archiveAllBody: (count) => m.board_removal_archive_all_body({ count }, o),
      archiveAllYes: m.board_removal_archive_all_yes({}, o),
      archivedAll: (count, kept) => (kept ? m.board_removal_archived_all_kept({ count, kept }, o) : m.board_removal_archived_all({ count }, o)),
      archiveAllKept: (kept) => m.board_removal_archive_all_kept({ kept }, o),
    },
    quickAdd: {
      label: m.board_quick_add_label({}, o),
      retry: m.common_retry({}, o),
      placeholder: m.board_quick_add_placeholder({}, o),
      inputLabel: (column) => m.board_quick_add_input_label({ column }, o),
      added: (title, column) => m.board_quick_add_added({ title, column }, o),
      failed: (reason) => (reason ? m.board_quick_add_failed_reason({ reason }, o) : m.board_quick_add_failed({}, o)),
    },
    projects: {
      switcherLabel: m.board_projects_switcher_label({}, o),
      search: m.board_projects_search({}, o),
      clearSearch: m.board_projects_clear_search({}, o),
      noMatches: m.board_projects_no_matches({}, o),
      newProject: m.board_projects_new_project({}, o),
      running: (count) => m.board_projects_running({ count }, o),
      blocked: (count) => m.board_projects_blocked({ count }, o),
      idle: m.board_projects_idle({}, o),
    },
    announce: {
      moved: (agent, title, column) => m.board_announce_moved({ agent, title, column }, o),
      started: (agent, title) => m.board_announce_started({ agent, title }, o),
      finished: (agent, title) => m.board_announce_finished({ agent, title }, o),
      commented: (agent, title) => m.board_announce_commented({ agent, title }, o),
      created: (agent, title) => m.board_announce_created({ agent, title }, o),
      removed: (agent, title) => m.board_announce_removed({ agent, title }, o),
    },
  };
}

export const en: Messages = boardMessages('en');
export const hu: Messages = boardMessages('hu');
export const de: Messages = boardMessages('de');

export const locales = { en, hu, de } as const;
export type { Locale };

/** Work item vocabulary from ai-dev-spec/MASTER-PRD.md ("Work types") and ENGINEERING.md ("State machines"). */
export type WorkItemType = 'epic' | 'task' | 'subtask' | 'bug' | 'spike';

export type Priority = 'low' | 'medium' | 'high' | 'urgent';

export type WorkItemState =
  | 'backlog'
  | 'ready'
  | 'running'
  | 'validating'
  | 'done'
  | 'blocked'
  | 'waiting_approval'
  | 'paused'
  | 'failed'
  | 'cancelled'
  // Board-only states for the optional columns (Board settings): finished work waiting for a
  // person before Done, and done work merged into the default branch.
  | 'review'
  | 'deployed';

export type ReviewVerdict = 'approved' | 'changes_requested' | 'rejected';

export interface AgentRef {
  id: string;
  name: string;
  avatarUrl?: string | null;
  /** Fallback background when there is no avatar image (ContentTrail `avatar_color`). */
  color?: string | null;
}

export interface WorkItemRef {
  id: string;
  title: string;
}

export interface SubtaskRef extends WorkItemRef {
  state: WorkItemState;
}

export interface BoardCard {
  links?: import('../../server/src/workItemLinks').WorkItemLinks;
  sentryPermalink?: string | null;
  id: string;
  title: string;
  type: WorkItemType;
  priority: Priority;
  state: WorkItemState;
  /** Current workflow phase, e.g. "Implementation"; shown where ContentTrail showed the due date. */
  phase?: string | null;
  /** Each step of the run the card shows, in order (runSteps.ts); null without one. Two or more show as step dots. */
  steps?: import('./runSteps').StepStatus[] | null;
  parent?: WorkItemRef | null;
  lead?: AgentRef | null;
  reviewers?: AgentRef[];
  commentCount?: number;
  /** Input and output tokens its runs took so far, as reported; null or absent when none did. */
  tokens?: number | null;
  subtasks?: SubtaskRef[];
  /** Set while an agent is actively executing this card (ContentTrail `agent_working_since`). */
  workingAgent?: AgentRef | null;
  reviewVerdict?: ReviewVerdict | null;
  /** Approved Knowledge Base documents this work built on that have newer revisions. */
  staleDocuments?: number;
  /** Short id of the linked Sentry issue (e.g. APP-7). */
  sentryShortId?: string | null;
  /** Number of the linked built-in error ticket (ERR-12 is 12). */
  errorNumber?: number | null;
  /** Came from an Agent Hub task: the card shows the chat mark. */
  fromChat?: boolean;
  /** Builds a part of the project's Roadmap: the card shows the Roadmap mark. */
  roadmap?: boolean;
  /** Work of a stopped Agent Hub task: started work shows Stopped and Continue, ready work that never ran shows Start. */
  stoppedTask?: { id: string; started: boolean } | null;
  /** A startable card held back by an unfinished dependency: the first one, and how many more. */
  waitingOn?: (WorkItemRef & { state: WorkItemState; more: number }) | null;
}

export interface BoardColumn {
  id: string;
  title: string;
  color: string;
  /** Work item states shown in this column; the first one is the state a card gets when moved here. */
  states: WorkItemState[];
  /** Shows the inline quick-add at the top of the column (needs the controller's `onQuickAdd`). */
  quickAdd?: boolean;
  /** Shows the "archive all items" button in the header (needs the controller's `onArchiveColumn`). */
  archiveAll?: boolean;
}

export interface Project {
  id: string;
  name: string;
  repoPath?: string;
  iconUrl?: string | null;
  runningCount?: number;
  blockedCount?: number;
}

/**
 * A human move on the board (drag and drop or keyboard). The board shows it optimistically and
 * asks the host; the orchestrator decides, and its `status.changed` event is authoritative.
 */
export interface MoveRequest {
  cardId: string;
  fromColumnId: string;
  toColumnId: string;
  /** Position among the cards of the target column after the move, 0-based. */
  toIndex: number;
  fromState: WorkItemState;
  /** Unchanged for a reorder inside a column, otherwise the target column's first state. */
  targetState: WorkItemState;
}

export type MoveResult = { ok: true } | { ok: false; reason?: string; outcomeUnknown?: boolean };

/** Answer to "archive all items" on a column: cards that left the board, and cards that stayed. */
export type ArchiveColumnResult = { ok: true; archived: number; kept: number } | { ok: false; reason?: string };

/**
 * Board events from the orchestrator's event stream. Names match ContentTrail's broadcast
 * event names so the ported handlers keep their meaning. `sequence` is the durable event
 * sequence number; the board ignores anything it has already applied.
 */
export type BoardEvent = { sequence: number } & (
  | { type: 'task.created'; card: BoardCard; agent?: AgentRef; parentId?: string }
  | { type: 'task.updated'; card: BoardCard }
  | { type: 'task.removed'; cardId: string; agent?: AgentRef }
  | { type: 'status.changed'; cardId: string; state: WorkItemState; agent?: AgentRef }
  | { type: 'work.state'; cardId: string; working: boolean; agent: AgentRef }
  | { type: 'comment.posted'; cardId: string; commentId: string; isAgent: boolean; agent?: AgentRef }
  | {
      type: 'agent.progress';
      cardId: string;
      agent?: AgentRef;
      progress: number | null;
      status: 'running' | 'completed' | 'failed';
      message?: string;
    }
);

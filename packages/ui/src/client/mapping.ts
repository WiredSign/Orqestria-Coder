/**
 * Maps runtime events to board events. The runtime speaks in work items, runs, attempts,
 * executions and reviews; the board (BoardController) speaks ContentTrail's event vocabulary.
 * The mapper keeps a cache of server cards so partial events can be turned into full cards.
 */
import { m } from '@orqestria/i18n';
import { phaseTitle } from '../phaseNames';
import { stepStatuses } from '../runSteps';
import type { AgentRef, BoardCard, BoardEvent, WorkItemState } from '../types';
import type { BlockDetail, ServerAgentRef, ServerCard, ServerEvent } from './api';

export type MappedEvent = BoardEvent extends infer E ? (E extends { sequence: number } ? Omit<E, 'sequence'> : never) : never;

export function toAgentRef(agent: ServerAgentRef | null | undefined): AgentRef | null {
  return agent ? { id: agent.id, name: agent.name, avatarUrl: agent.avatarUrl } : null;
}

/** The optional columns of the project's Board settings. */
export interface ColumnOptions {
  review: boolean;
  deploy: boolean;
  /** Automatic go-live is on: the last column holds work that is live, not only merged (it is called Live). */
  live?: boolean;
}

export const NO_EXTRA_COLUMNS: ColumnOptions = { review: false, deploy: false };

/**
 * The column state of a card: with the Review column, work waiting for a person's approval, in the
 * middle of its run or at its end, shows as "review"; with the Deploy column, done work merged into the default branch shows as "deployed".
 */
export function displayState(card: ServerCard, columns: ColumnOptions = NO_EXTRA_COLUMNS): WorkItemState {
  if (columns.review && card.state === 'waiting_approval') return 'review';
  if (columns.deploy && card.state === 'done' && (columns.live ? card.live : card.integrated)) return 'deployed';
  return card.state as WorkItemState;
}

/** The runtime starts a card only once every dependency is done (orchestrator.ts). */
function waitingOn(card: ServerCard, cards?: ReadonlyMap<string, ServerCard>): BoardCard['waitingOn'] {
  if (!cards || (card.state !== 'ready' && card.state !== 'backlog')) return null;
  const pending = card.dependsOn.map((id) => cards.get(id)).filter((d): d is ServerCard => Boolean(d) && d!.state !== 'done');
  const first = pending[0];
  return first ? { id: first.id, title: first.title, state: first.state as WorkItemState, more: pending.length - 1 } : null;
}

/** Runs still underway; any other run belongs to work that finished or stopped. */
const OPEN_RUNS = ['active', 'waiting_approval', 'paused', 'blocked'];

/**
 * The steps of the card's run, each done, current or ahead. Work back in Backlog or Ready after a
 * run that ended starts again on its own, so that run's steps do not speak for it (the work item
 * modal's shownRun does the same).
 */
function cardSteps(card: ServerCard): BoardCard['steps'] {
  if (!card.progress?.total) return null;
  if ((card.state === 'backlog' || card.state === 'ready') && !OPEN_RUNS.includes(card.runState ?? '')) return null;
  return stepStatuses(card.progress.total, card.progress.done, card.runState);
}

/** The phase the card names, in the page's language when the runtime sent its id. */
function cardPhase(card: ServerCard): string | null {
  if (card.runState === 'completed') return m.shell_run_done();
  return card.phaseId ? phaseTitle(card.phaseId) : card.phase;
}

export function toBoardCard(card: ServerCard, columns: ColumnOptions = NO_EXTRA_COLUMNS, cards?: ReadonlyMap<string, ServerCard>): BoardCard {
  return {
    waitingOn: waitingOn(card, cards),
    ...(card.links ? { links: card.links } : {}),
    sentryPermalink: card.sentry?.permalink ?? null,
    id: card.id,
    title: card.title,
    type: card.type,
    priority: card.priority,
    state: displayState(card, columns),
    phase: cardPhase(card),
    steps: cardSteps(card),
    parent: card.parent,
    lead: toAgentRef(card.lead),
    reviewers: card.reviewers.map((r) => toAgentRef(r)!),
    commentCount: card.commentCount,
    tokens: card.tokens ?? null,
    subtasks: card.subtasks.map((s) => ({ ...s, state: s.state as WorkItemState })),
    workingAgent: toAgentRef(card.workingAgent),
    reviewVerdict: card.reviewVerdict,
    staleDocuments: card.staleDocuments ?? 0,
    sentryShortId: card.sentry?.shortId ?? null,
    errorNumber: card.errorTicket?.number ?? null,
    fromChat: card.fromChat ?? false,
    roadmap: card.roadmap ?? false,
    stoppedTask: card.stoppedTask ?? null,
  };
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const num = (v: unknown) => (typeof v === 'number' ? v : undefined);

interface ItemAssignments {
  preferredLeadAgentId?: string | null;
  manualReviewerIds?: string[];
}

export class EventMapper {
  readonly cards: Map<string, ServerCard>;
  private readonly agents: Map<string, ServerAgentRef>;
  /** Documents flagged stale per card since the snapshot, so a re-flag does not count twice. */
  private readonly staleDocs = new Map<string, Set<string>>();
  /** A replayed queue event must not erase reviewers already selected for that attempt. */
  private readonly seenAttemptIds = new Set<string>();
  /** A project lead's recovery reply (chat message id) and the blocked card it works on. */
  private readonly recoveryReplies = new Map<string, string>();
  private readonly seenComments = new Set<string>();

  private readonly columns: ColumnOptions;

  constructor(cards: ServerCard[], agents: ServerAgentRef[], columns: ColumnOptions = NO_EXTRA_COLUMNS) {
    this.cards = new Map(cards.map((c) => [c.id, structuredClone(c)]));
    const assigned = [...this.cards.values()].flatMap(card => [card.lead, card.workingAgent, ...card.reviewers]).filter((agent): agent is ServerAgentRef => Boolean(agent));
    this.agents = new Map([...assigned, ...agents].map(agent => [agent.id, agent]));
    this.columns = columns;
  }

  /** Any agent the snapshot or later events named, not only those currently on a card. */
  agentName(id: string): string | null {
    return this.agents.get(id)?.name ?? null;
  }

  /** Replace only relationships after a link changes; keep current execution and assignment state. */
  replaceLinks(links: Record<string, NonNullable<ServerCard['links']>>): MappedEvent[] {
    const updates: MappedEvent[] = [];
    for (const [id, next] of Object.entries(links)) {
      const card = this.cards.get(id);
      if (!card || JSON.stringify(card.links) === JSON.stringify(next)) continue;
      card.links = next;
      card.fromChat = Boolean(next.chatConversationId);
      card.roadmap = next.roadmap.length > 0;
      updates.push(this.updated(card));
    }
    return updates;
  }

  private agentFromPayload(p: Record<string, unknown>, idKey = 'agentId', nameKey = 'agentName'): ServerAgentRef | null {
    const id = str(p[idKey]);
    if (!id) return null;
    const known = this.agents.get(id);
    const name = str(p[nameKey])?.trim() || known?.name;
    if (!name) return null;
    const agent = { id, name, avatarUrl: p.avatarUrl === null ? null : str(p.avatarUrl) ?? known?.avatarUrl ?? null, provider: str(p.provider) ?? known?.provider ?? '' };
    this.agents.set(id, agent);
    return agent;
  }

  private agentByName(name: string | undefined): ServerAgentRef | null {
    if (!name) return null;
    for (const agent of this.agents.values()) if (agent.name === name) return agent;
    return null;
  }

  /** The lead's recovery turn on a blocked card ended: nobody is at work on it. */
  private recoveryStopped(card: ServerCard): MappedEvent[] {
    const agent = card.workingAgent;
    if (!agent) return [];
    card.workingAgent = null;
    return [{ type: 'work.state', cardId: card.id, working: false, agent: toAgentRef(agent)! }];
  }

  private updated(card: ServerCard): MappedEvent {
    return { type: 'task.updated', card: toBoardCard(card, this.columns, this.cards) };
  }

  /** Cards that depend on this one: their waiting line follows its title and state. */
  private dependentsUpdated(card: ServerCard): MappedEvent[] {
    return [...this.cards.values()].filter((c) => c.dependsOn.includes(card.id)).map((c) => this.updated(c));
  }

  /** The runtime can move a card before selecting its lead. Represent the orchestrator itself. */
  private automaticAgent(card: ServerCard): AgentRef {
    return toAgentRef(card.workingAgent ?? card.lead) ?? { id: 'cortex', name: 'Cortex', avatarUrl: '/brand/orqestria-mark.png' }; // i18n-ignore: Cortex product identity
  }

  /** Metadata can change the displayed column too. Carry the card before replacing its DOM. */
  private displayUpdate(card: ServerCard, previous: WorkItemState): MappedEvent[] {
    const state = displayState(card, this.columns);
    return [
      ...(state !== previous ? [{ type: 'status.changed' as const, cardId: card.id, state, agent: this.automaticAgent(card) }] : []),
      this.updated(card),
    ];
  }

  /** Before a run selects its agents, the card shows the work item's saved allocation. */
  private assignFromItem(card: ServerCard, item: ItemAssignments): void {
    if (item.preferredLeadAgentId !== undefined) card.lead = this.agentFromPayload({ agentId: item.preferredLeadAgentId });
    if (item.manualReviewerIds !== undefined) {
      card.reviewers = [...new Set(item.manualReviewerIds)].map((agentId) => this.agentFromPayload({ agentId })).filter((agent): agent is ServerAgentRef => agent !== null);
    }
  }

  /** A card for a work item that appears on the board (created, or back from the archive). */
  private addCard(item: { id: string; title: string; type: ServerCard['type']; priority: ServerCard['priority']; state: string; parentId: string | null } & ItemAssignments, dependsOn: string[]): { card: ServerCard; parent: ServerCard | undefined } {
    const parent = item.parentId ? this.cards.get(item.parentId) : undefined;
    const card: ServerCard = {
      id: item.id, title: item.title, type: item.type, priority: item.priority, state: item.state,
      phase: null, parent: parent ? { id: parent.id, title: parent.title } : null, lead: null, reviewers: [], commentCount: 0,
      subtasks: [], workingAgent: null, reviewVerdict: null, dependsOn,
      runState: null, blockedReason: null, pendingApprovalId: null, progress: null,
    };
    this.assignFromItem(card, item);
    this.cards.set(item.id, card);
    if (parent && !parent.subtasks.some((s) => s.id === item.id)) parent.subtasks.push({ id: item.id, title: item.title, state: item.state });
    return { card, parent };
  }

  /** Cards leaving the board (archived or deleted), and the parents that listed them as subtasks. */
  private removeCards(ids: string[], actor: string | undefined): MappedEvent[] {
    const gone = new Set(ids.filter((id) => this.cards.has(id)));
    const parents = new Set<string>();
    for (const id of gone) {
      const parentId = this.cards.get(id)!.parent?.id;
      if (parentId && !gone.has(parentId)) parents.add(parentId);
      this.cards.delete(id);
    }
    const out: MappedEvent[] = [];
    const agent = toAgentRef(this.agentByName(actor));
    for (const id of gone) out.push({ type: 'task.removed', cardId: id, ...(agent ? { agent } : {}) });
    for (const parentId of parents) {
      const parent = this.cards.get(parentId);
      if (!parent) continue;
      parent.subtasks = parent.subtasks.filter((s) => !gone.has(s.id));
      out.push(this.updated(parent));
    }
    return out;
  }

  private commentPosted(card: ServerCard, commentId: string, agent: ServerAgentRef | null): MappedEvent[] {
    if (this.seenComments.has(commentId)) return [];
    this.seenComments.add(commentId);
    card.commentCount += 1;
    return [{ type: 'comment.posted', cardId: card.id, commentId, isAgent: Boolean(agent), ...(agent ? { agent: toAgentRef(agent)! } : {}) }];
  }

  map(event: ServerEvent): MappedEvent[] {
    const p = event.payload;
    const id = str(p.workItemId);
    const card = id ? this.cards.get(id) : undefined;
    switch (event.type) {
      case 'agent.created': {
        const agent = p.agent as ServerAgentRef | undefined;
        if (agent?.id && agent.name) this.agents.set(agent.id, agent);
        return [];
      }
      case 'work_item.created': {
        const item = p.workItem as Parameters<EventMapper['addCard']>[0] | undefined;
        if (!item || this.cards.has(item.id)) return [];
        const { card: created, parent } = this.addCard(item, (p.dependsOn as string[] | undefined) ?? []);
        const agent = toAgentRef(this.agentByName(event.actor));
        return [{ type: 'task.created', card: toBoardCard(created, this.columns, this.cards), ...(agent ? { agent } : {}), ...(parent ? { parentId: parent.id } : {}) }];
      }
      case 'work_item.archived':
      case 'work_item.deleted':
        return this.removeCards((p.workItemIds as string[] | undefined) ?? (id ? [id] : []), event.actor);
      case 'work_item.restored': {
        // Parents come first in the payload, so subtasks find their parent card.
        const items = (p.workItems as Array<Parameters<EventMapper['addCard']>[0] & { dependsOn?: string[] }> | undefined) ?? [];
        return items.filter((item) => !this.cards.has(item.id)).map((item) => {
          const { card, parent } = this.addCard(item, item.dependsOn ?? []);
          return { type: 'task.created', card: toBoardCard(card, this.columns, this.cards), ...(parent ? { parentId: parent.id } : {}) } as MappedEvent;
        });
      }
      case 'roadmap.link_created': {
        // A Roadmap part now builds on this work item: its card gets the Roadmap mark.
        if (!card || card.roadmap) return [];
        card.roadmap = true;
        return [this.updated(card)];
      }
      case 'work_item.updated': {
        // Edits from the work item modal (PATCH /api/work-items/:id).
        const item = p.workItem as ({ title?: string; priority?: ServerCard['priority'] } & ItemAssignments) | undefined;
        if (!card || !item) return [];
        if (item.title) card.title = item.title;
        if (item.priority) card.priority = item.priority;
        if (card.runState === null) this.assignFromItem(card, item);
        if (card.parent) {
          const sub = this.cards.get(card.parent.id)?.subtasks.find((s) => s.id === card.id);
          if (sub) sub.title = card.title;
        }
        return [this.updated(card), ...this.dependentsUpdated(card)];
      }
      case 'work_item.state_changed': {
        if (!card || !str(p.to)) return [];
        card.state = str(p.to)!;
        if (card.parent) {
          const sub = this.cards.get(card.parent.id)?.subtasks.find((s) => s.id === card.id);
          if (sub) sub.state = card.state;
        }
        // Moves the runtime makes for a run carry its lead (agentId); the board shows that agent
        // carrying the card. Older events without it fall back to the agent on the card.
        const agent = toAgentRef(this.agentFromPayload(p) ?? this.agentByName(event.actor))
          ?? (event.actor === 'orchestrator' ? this.automaticAgent(card) : null);
        return [{ type: 'status.changed', cardId: card.id, state: displayState(card, this.columns), ...(agent ? { agent } : {}) }, ...this.dependentsUpdated(card)];
      }
      case 'run.started':
      case 'run.resumed':
      case 'run.paused':
      case 'run.cancelled':
      case 'run.blocked':
      case 'approval.requested': {
        if (!card) return [];
        card.runState = str(p.state) ?? (event.type === 'run.started' ? 'active' : card.runState);
        if (event.type === 'run.blocked') {
          card.blockedReason = str(p.reason) ?? null;
          card.blockedDetail = p.detail && typeof p.detail === 'object' ? p.detail as BlockDetail : null;
        }
        if (event.type === 'run.resumed') {
          card.blockedReason = null;
          card.blockedDetail = null;
        }
        if (event.type === 'approval.requested') {
          const previous = displayState(card, this.columns);
          card.pendingApprovalId = str(p.approvalId) ?? null;
          card.reviewPending = p.finalReview === true;
          // The agents stopped: replace their last activity line with what the card waits for.
          const progress = card.progress ? Math.round((card.progress.done / Math.max(card.progress.total, 1)) * 100) : 0;
          const message = card.reviewPending ? m.shell_waiting_review() : m.shell_waiting_approval();
          return [...this.displayUpdate(card, previous), { type: 'agent.progress', cardId: card.id, progress, status: 'running', message }];
        }
        // A run that stopped has nobody at work, whatever the last execution event said.
        const stopped = ['run.blocked', 'run.paused', 'run.cancelled'].includes(event.type) ? card.workingAgent : null;
        if (stopped) card.workingAgent = null;
        return [this.updated(card), ...(stopped ? [{ type: 'work.state' as const, cardId: card.id, working: false, agent: toAgentRef(stopped)! }] : [])];
      }
      case 'recovery.action_requested': {
        // The project lead takes a blocked task over in its own chat, outside any execution of the task.
        if (!card) return [];
        const messageId = str(p.messageId);
        if (messageId) this.recoveryReplies.set(messageId, card.id);
        const message = p.kind === 'unblock_view' ? m.shell_recovery_consulting()
          : p.kind === 'unblock_decision' ? m.shell_recovery_planning() : m.shell_recovery_diagnosing();
        return [{ type: 'agent.progress', cardId: card.id, progress: null, status: 'running', message }];
      }
      case 'chat.message_posted': {
        // The lead's recovery reply started: the card shows it at work, like an execution.
        const cardId = this.recoveryReplies.get(str(p.messageId) ?? '');
        const target = cardId ? this.cards.get(cardId) : undefined;
        const agent = target ? this.agentFromPayload(p) : null;
        if (!target || !agent) return [];
        target.workingAgent = agent;
        return [{ type: 'work.state', cardId: target.id, working: true, agent: toAgentRef(agent)! }];
      }
      case 'chat.message_completed': {
        const messageId = str(p.messageId) ?? '';
        const cardId = this.recoveryReplies.get(messageId);
        this.recoveryReplies.delete(messageId);
        const target = cardId ? this.cards.get(cardId) : undefined;
        return target ? this.recoveryStopped(target) : [];
      }
      case 'recovery.decision_applied': {
        if (!card) return [];
        // Also after a reload, when the reply's message is unknown here: the decision ends the lead's turn.
        const stopped = card.runState === 'blocked' ? this.recoveryStopped(card) : [];
        if (p.outcome !== 'awaiting_unblock') return stopped;
        const needsInput = p.stopReason === 'owner_decision';
        return [...stopped, { type: 'agent.progress', cardId: card.id, progress: null, status: needsInput ? 'running' : 'failed', message: needsInput ? m.shell_recovery_needs_you() : m.shell_recovery_stopped() }];
      }
      case 'approval.decided': {
        for (const c of this.cards.values()) {
          if (c.pendingApprovalId !== str(p.approvalId)) continue;
          c.pendingApprovalId = null;
          c.reviewPending = false;
        }
        return [];
      }
      case 'golive.published': {
        // A release went live: the work it carried moves to Live (go-live design §10).
        const ids = Array.isArray(p.workItemIds) ? p.workItemIds.filter((id): id is string => typeof id === 'string') : [];
        const out: MappedEvent[] = [];
        for (const id of ids) {
          const published = this.cards.get(id);
          if (!published) continue;
          const previous = displayState(published, this.columns);
          published.live = true;
          out.push(...this.displayUpdate(published, previous));
        }
        return out;
      }
      case 'integration.completed': {
        if (!card) return [];
        const previous = displayState(card, this.columns);
        card.integrated = true;
        return this.displayUpdate(card, previous);
      }
      case 'phase_attempt.queued': {
        if (!card) return [];
        const attemptId = str(p.attemptId);
        if (attemptId && this.seenAttemptIds.has(attemptId)) return [];
        card.phase = str(p.phaseTitle) ?? card.phase;
        if (str(p.phase)) card.phaseId = str(p.phase)!;
        // A new attempt has not selected its reviewers yet; do not retain the previous attempt's.
        if (attemptId) {
          this.seenAttemptIds.add(attemptId);
          card.reviewers = [];
          card.reviewVerdict = null;
        }
        const index = num(p.phaseIndex);
        const total = num(p.phaseCount);
        if (index !== undefined && total) card.progress = { done: index, total };
        return [this.updated(card)];
      }
      case 'phase_attempt.revision_requested': {
        if (!card) return [];
        card.reviewVerdict = 'changes_requested';
        return [this.updated(card)];
      }
      case 'execution.started': {
        const agent = this.agentFromPayload(p);
        if (!card || !agent) return [];
        const attemptId = str(p.attemptId);
        if (attemptId) this.seenAttemptIds.add(attemptId);
        card.workingAgent = agent;
        const out: MappedEvent[] = [];
        if (p.role === 'lead') {
          card.lead = agent;
          out.push(this.updated(card));
        }
        if (p.role === 'reviewer' && !card.reviewers.some((reviewer) => reviewer.id === agent.id)) {
          card.reviewers.push(agent);
          out.push(this.updated(card));
        }
        out.push({ type: 'work.state', cardId: card.id, working: true, agent: toAgentRef(agent)! });
        return out;
      }
      case 'execution.interrupted': {
        const agent = this.agentFromPayload(p);
        if (!card || !agent) return [];
        if (card.workingAgent?.id === agent.id) card.workingAgent = null;
        return [{ type: 'work.state', cardId: card.id, working: false, agent: toAgentRef(agent)! }];
      }
      case 'execution.finished': {
        const agent = this.agentFromPayload(p);
        if (!card) return [];
        if (agent && card.workingAgent?.id === agent.id) card.workingAgent = null;
        const executionId = str(p.executionId);
        return [
          ...(agent ? [{ type: 'work.state' as const, cardId: card.id, working: false, agent: toAgentRef(agent)! }] : []),
          ...(p.ok === true && p.role === 'lead' && executionId ? this.commentPosted(card, `execution:${executionId}`, agent) : []),
        ];
      }
      case 'execution.activity': {
        const agent = this.agentFromPayload(p);
        if (!card || !agent) return [];
        const progress = card.progress ? Math.round((card.progress.done / Math.max(card.progress.total, 1)) * 100) : 0;
        return [{ type: 'agent.progress', cardId: card.id, agent: toAgentRef(agent)!, progress, status: 'running', ...(str(p.text) ? { message: str(p.text)! } : {}) }];
      }
      case 'comment.posted': {
        const commentId = str(p.commentId);
        return card && commentId ? this.commentPosted(card, commentId, this.agentByName(event.actor)) : [];
      }
      case 'images.generated': {
        if (!card || !Array.isArray(p.attachmentIds)) return [];
        const agent = this.agentFromPayload(p);
        return p.attachmentIds.flatMap(id => typeof id === 'string' ? this.commentPosted(card, `image:${id}`, agent) : []);
      }
      case 'review.submitted': {
        const reviewer = this.agentFromPayload(p, 'reviewerAgentId', 'reviewerName');
        if (!card || !reviewer) return [];
        const attemptId = str(p.attemptId);
        if (attemptId) this.seenAttemptIds.add(attemptId);
        const added = !card.reviewers.some((agent) => agent.id === reviewer.id);
        if (added) card.reviewers.push(reviewer);
        const comments = this.commentPosted(card, `${str(p.attemptId)}:${reviewer.id}`, reviewer);
        const prevVerdict = card.reviewVerdict;
        if (p.verdict === 'changes_requested') card.reviewVerdict = 'changes_requested';
        else if (p.verdict === 'approved' && card.reviewVerdict !== 'changes_requested') card.reviewVerdict = 'approved';
        const verdictChanged = card.reviewVerdict !== prevVerdict;
        // Apply the comment first: the complete updated card already includes its incremented count.
        return [...comments, ...(added || verdictChanged ? [this.updated(card)] : [])];
      }
      case 'knowledge.stale_flagged': {
        const docId = str(p.documentId);
        if (!card || !docId) return [];
        const seen = this.staleDocs.get(card.id) ?? new Set<string>();
        this.staleDocs.set(card.id, seen);
        if (seen.has(docId)) return [];
        seen.add(docId);
        card.staleDocuments = (card.staleDocuments ?? 0) + 1;
        return [this.updated(card)];
      }
      case 'knowledge.stale_resolved': {
        if (!card) return [];
        const docIds = Array.isArray(p.documentIds) ? p.documentIds.filter((d): d is string => typeof d === 'string') : [str(p.documentId)].filter((d): d is string => Boolean(d));
        const seen = this.staleDocs.get(card.id);
        for (const d of docIds) seen?.delete(d);
        card.staleDocuments = p.by === 'person' ? 0 : Math.max(0, (card.staleDocuments ?? 0) - docIds.length);
        return [this.updated(card)];
      }
      case 'sentry.issue_linked': {
        if (!card) return [];
        card.sentry = { shortId: str(p.shortId) ?? str(p.sentryIssueId) ?? null, permalink: null, recurrences: 0 };
        return [this.updated(card)];
      }
      case 'errors.ticket_linked': {
        if (!card || typeof p.number !== 'number') return [];
        card.errorTicket = { number: p.number, count: 1 };
        return [this.updated(card)];
      }
      case 'run.completed': {
        if (!card) return [];
        card.runState = 'completed';
        card.phase = m.shell_run_done();
        card.workingAgent = null;
        if (card.progress) card.progress = { done: card.progress.total, total: card.progress.total };
        return [this.updated(card), { type: 'agent.progress', cardId: card.id, progress: 100, status: 'completed', message: m.shell_run_done() }];
      }
      default:
        return [];
    }
  }
}

/**
 * Board card — ported from ContentTrail resources/views/ads/task-board/partials/card.blade.php
 * and task-avatars.blade.php. Structure and visuals are kept; marketing-only parts (asset
 * cover grid, recurring templates, due dates in Europe/Budapest) are dropped, and the due
 * date slot now shows the workflow phase.
 */
import { h, icon, initial } from '../dom';
import type { Messages } from '../i18n';
import type { StepStatus } from '../runSteps';
import type { AgentRef, BoardCard, Priority, WorkItemState } from '../types';
import { renderWorkItemLinks } from './workItemLinks';
import { safeHref } from '../markdown';

export interface RenderContext {
  messages: Messages;
  /** Colour of the column a state belongs to; used for subtask status pills. */
  stateColor: (state: WorkItemState) => string;
  /** The host handles quick-add, so columns with `quickAdd` render it. */
  quickAdd?: boolean;
  /** The host archives a whole column, so columns with `archiveAll` render its button. */
  archiveAll?: boolean;
}

const PRIORITY_ICONS: Record<Priority, string> = {
  low: 'bx-down-arrow-alt',
  medium: 'bx-minus',
  high: 'bx-up-arrow-alt',
  urgent: 'bxs-hot',
};

/** States that live inside another column and therefore get their own chip. */
const BRANCH_STATES: WorkItemState[] = ['waiting_approval', 'paused', 'failed', 'cancelled'];

let titleIdCounter = 0;

export function renderAvatar(agent: AgentRef, tooltip: string, extraClass = ''): HTMLElement {
  const el = h('span', {
    class: `avatar${extraClass ? ` ${extraClass}` : ''}`,
    // No title at all when empty: title="" would hide the tooltip of the element around the avatar.
    title: tooltip || null,
    'data-agent-id': agent.id,
    style: agent.color ? `--avatar-color: ${agent.color}` : null,
  });
  if (agent.avatarUrl) {
    const img = h('img', { src: agent.avatarUrl, alt: '', loading: 'lazy' });
    img.addEventListener('error', () => {
      el.textContent = initial(agent.name);
    }, { once: true });
    el.appendChild(img);
  } else {
    el.textContent = initial(agent.name);
  }
  return el;
}

export function renderWorkingBadge(agent: AgentRef, messages: Messages): HTMLElement {
  return h('span', { class: 'agent-working-badge' }, `● ${agent.name} ${messages.isWorking}`);
}

export function renderCard(card: BoardCard, ctx: RenderContext): HTMLElement {
  const { messages } = ctx;
  const titleId = `card-title-${card.id}-${++titleIdCounter}`;

  const el = h('article', {
    class: 'kanban-card',
    'data-task-id': card.id,
    'data-state': card.state,
    tabindex: 0,
    'aria-labelledby': titleId,
  });

  if (card.parent) {
    el.appendChild(
      h('div', { class: 'kanban-card__parent' },
        h('a', { href: `#task-${card.parent.id}`, 'data-parent-id': card.parent.id },
          icon('bx-subdirectory-right'),
          h('span', { class: 'text-truncate' }, card.parent.title))),
    );
    el.appendChild(h('div', { class: 'kanban-card__edge-top', 'aria-hidden': 'true' }));
  }

  const chips = h('div', { class: 'kanban-card__chips' },
    h('span', { class: `chip chip--${card.type}` }, messages.types[card.type]),
    h('span', { class: `chip chip--${card.priority}` }, icon(PRIORITY_ICONS[card.priority]), messages.priorities[card.priority]),
  );
  if (BRANCH_STATES.includes(card.state)) {
    chips.appendChild(h('span', { class: 'chip chip--state', 'data-state-chip': card.state }, messages.states[card.state]));
  }
  if (card.reviewVerdict) {
    const iconName = card.reviewVerdict === 'approved' ? 'bx-check-circle' : 'bx-error-circle';
    const verdict = icon(iconName, `verdict-icon verdict-icon--${card.reviewVerdict}`);
    verdict.setAttribute('title', messages.verdicts[card.reviewVerdict]);
    verdict.removeAttribute('aria-hidden');
    verdict.setAttribute('role', 'img');
    verdict.setAttribute('aria-label', messages.verdicts[card.reviewVerdict]);
    chips.appendChild(verdict);
  }
  if (card.staleDocuments) {
    chips.appendChild(h('span', { class: 'chip chip--stale', title: messages.staleHint, 'data-stale-chip': String(card.staleDocuments) }, icon('bx-error'), messages.staleChip));
  }
  if (card.sentryShortId) {
    const href = card.sentryPermalink ? safeHref(card.sentryPermalink) : null;
    chips.appendChild(h(href ? 'a' : 'span', { class: 'chip chip--sentry', ...(href ? { href, target: '_blank', rel: 'noopener noreferrer' } : {}) }, icon('bx-bug'), messages.sentryChip(card.sentryShortId))); // i18n-ignore: link security attributes
  }
  const links = h('div', { class: 'kanban-card__links' });
  if (card.links) links.append(...renderWorkItemLinks(card.id, card.links));
  else {
    if (card.errorNumber) links.appendChild(h('span', { class: 'chip chip--sentry' }, icon('bx-error-alt'), messages.errorChip(card.errorNumber)));
    if (card.fromChat) links.appendChild(h('span', { class: 'chip chip--chat', title: messages.chatHint }, icon('bx-chat'), messages.chatChip));
    if (card.roadmap) links.appendChild(h('span', { class: 'chip chip--roadmap', title: messages.roadmapHint }, icon('bx-sitemap'), messages.roadmapChip));
  }
  if (card.stoppedTask?.started) chips.appendChild(h('span', { class: 'chip chip--stopped', title: messages.stoppedHint }, icon('bx-pause-circle'), messages.stoppedChip));
  if (card.workingAgent) chips.appendChild(renderWorkingBadge(card.workingAgent, messages));
  el.appendChild(chips);
  if (links.childElementCount) el.appendChild(links);

  el.appendChild(h('h3', { class: 'kanban-card__title', id: titleId }, card.title));

  if (card.stoppedTask) {
    const { id, started } = card.stoppedTask;
    el.appendChild(h('div', { class: 'kanban-card__stopped' },
      h('button', { type: 'button', class: 'btn btn-sm kanban-card__continue', 'data-continue-task': id, title: started ? messages.stoppedHint : messages.startHint },
        icon('bx-play'), started ? messages.continueTask : messages.startTask)));
  }

  if (card.waitingOn) {
    const dep = card.waitingOn;
    el.appendChild(h('div', { class: 'kanban-card__waiting' },
      icon('bx-time-five'),
      h('span', {}, messages.waitingOn), ' ',
      h('a', { href: `#task-${dep.id}`, 'data-dependency-id': dep.id, class: 'text-truncate' }, dep.title),
      dep.more ? h('span', { class: 'kanban-card__waiting-more' }, `+${dep.more}`) : null,
      h('span', { class: 'status-pill', style: `--pill-color: ${ctx.stateColor(dep.state)}` }, messages.states[dep.state])));
  }

  const avatars = h('div', { class: 'avatar-stack task-avatars-container' });
  if (card.lead) {
    const working = card.workingAgent?.id === card.lead.id;
    avatars.appendChild(renderAvatar(card.lead, `${messages.lead}: ${card.lead.name}`, `assigned-agent-avatar${working ? ' agent-avatar-working' : ''}`));
  }
  for (const reviewer of card.reviewers ?? []) {
    avatars.appendChild(renderAvatar(reviewer, `${messages.reviewer}: ${reviewer.name}`));
  }

  const meta = h('div', { class: 'kanban-card__meta card-meta-right' });
  if (card.tokens) {
    const { short, hint } = messages.tokens(card.tokens);
    meta.appendChild(h('span', { class: 'card-tokens', title: hint, 'aria-label': hint }, short));
  }
  if (card.commentCount) meta.appendChild(renderCommentBadge(card.commentCount, messages));
  const steps = card.steps && card.steps.length > 1 ? renderSteps(card.steps, card.phase ?? '', messages) : null;
  if (steps) el.appendChild(steps);
  else if (card.phase) meta.appendChild(h('span', { class: 'card-phase' }, icon('bx-layer'), card.phase));

  el.appendChild(h('div', { class: 'kanban-card__footer' }, avatars, meta));

  if (card.subtasks?.length) {
    el.appendChild(h('div', { class: 'kanban-card__edge-bottom', 'aria-hidden': 'true' }));
    const list = h('div', { class: 'kanban-card__subtasks' });
    for (const sub of card.subtasks) {
      list.appendChild(
        h('a', { class: 'subtask-link', href: `#task-${sub.id}`, 'data-subtask-id': sub.id },
          h('span', { class: 'subtask-link__title' }, icon('bx-subdirectory-right'), h('span', { class: 'text-truncate' }, sub.title)),
          h('span', { class: 'status-pill', style: `--pill-color: ${ctx.stateColor(sub.state)}` }, messages.states[sub.state])),
      );
    }
    el.appendChild(list);
  }

  return el;
}

function renderCommentBadge(count: number, messages: Messages): HTMLElement {
  return h('span', { class: 'card-comment-badge', title: `${count} ${messages.comments}` },
    icon('bx-message-rounded-dots'),
    h('span', { class: 'card-comment-num' }, String(count)));
}

/**
 * Where the run stands, in one line: a dot for each step (done, the current one in the run's state,
 * still ahead), the current step's name and "3/5". Read out as one sentence.
 */
function renderSteps(steps: StepStatus[], phase: string, messages: Messages): HTMLElement {
  const finished = steps.every((s) => s === 'done');
  const at = finished ? steps.length : steps.findIndex((s) => s !== 'done') + 1;
  return h('div', { class: `card-steps${finished ? ' card-steps--done' : ''}`, role: 'img', 'aria-label': finished ? messages.stepsDone(steps.length) : messages.stepsLabel(at, steps.length, phase) },
    h('span', { class: 'card-steps__dots', 'aria-hidden': 'true' }, ...steps.map((s) => h('span', { class: 'card-steps__dot', 'data-step': s }))),
    h('span', { class: 'card-steps__label', 'aria-hidden': 'true' }, phase),
    h('span', { class: 'card-steps__count', 'aria-hidden': 'true' }, `${at}/${steps.length}`));
}

/** Port of handleLiveWorkState's card part (index.blade.php 6355-6381). */
export function setCardWorking(cardEl: HTMLElement, agent: AgentRef | null, messages: Messages): void {
  const existing = cardEl.querySelector('.agent-working-badge');
  const leadAvatar = cardEl.querySelector('.assigned-agent-avatar');
  if (agent) {
    cardEl.dataset.agentWorking = 'true';
    cardEl.dataset.workingAgentId = agent.id;
    const progress = cardEl.querySelector<HTMLElement>('.agent-progress');
    if (progress?.dataset.agentName && progress.dataset.agentName !== agent.name) {
      clearTimeout(Number(progress.dataset.removeTimer));
      progress.remove();
    }
    if (leadAvatar && (leadAvatar as HTMLElement).dataset.agentId === agent.id) {
      leadAvatar.classList.add('agent-avatar-working');
    }
    const badge = renderWorkingBadge(agent, messages);
    if (existing) existing.replaceWith(badge);
    else cardEl.querySelector('.kanban-card__chips')?.appendChild(badge);
  } else {
    cardEl.dataset.agentWorking = 'false';
    delete cardEl.dataset.workingAgentId;
    leadAvatar?.classList.remove('agent-avatar-working');
    existing?.remove();
    const progress = cardEl.querySelector<HTMLElement>('.agent-progress');
    if (progress && !progress.classList.contains('agent-progress--completed') && !progress.classList.contains('agent-progress--failed')) {
      clearTimeout(Number(progress.dataset.removeTimer));
      progress.remove();
    }
  }
}

/** Port of bumpCardCommentCount (index.blade.php ~6215-6240); dedup happens in the controller. */
export function bumpCommentCount(cardEl: HTMLElement, messages: Messages): number {
  const numEl = cardEl.querySelector('.card-comment-num');
  if (numEl) {
    const next = (parseInt(numEl.textContent ?? '0', 10) || 0) + 1;
    numEl.textContent = String(next);
    numEl.parentElement?.setAttribute('title', `${next} ${messages.comments}`);
    return next;
  }
  const meta = cardEl.querySelector('.kanban-card__meta');
  meta?.prepend(renderCommentBadge(1, messages));
  return 1;
}

export interface ProgressUpdate {
  progress: number | null;
  status: 'running' | 'completed' | 'failed';
  message?: string | undefined;
  agentName?: string | undefined;
}

/**
 * Port of handleAgentProgress (index.blade.php 6009-6057). Built with DOM nodes instead of
 * innerHTML, uses boxicons (ContentTrail referenced Remix icons it never loaded), and exposes
 * the value through role="progressbar" + aria-valuenow.
 */
export function setCardProgress(cardEl: HTMLElement, update: ProgressUpdate, messages: Messages): HTMLElement {
  let box = cardEl.querySelector<HTMLElement>('.agent-progress');
  if (!box) {
    box = h('div', { class: 'agent-progress' });
    const subtasks = cardEl.querySelector('.kanban-card__edge-bottom');
    if (subtasks) cardEl.insertBefore(box, subtasks);
    else cardEl.appendChild(box);
  }
  const pct = update.progress === null ? null : Math.max(0, Math.min(100, Math.round(update.progress)));
  box.replaceChildren();
  box.className = 'agent-progress';
  if (update.agentName) box.dataset.agentName = update.agentName;
  else delete box.dataset.agentName;
  clearTimeout(Number(box.dataset.removeTimer));

  if (update.status === 'failed') {
    box.classList.add('agent-progress--failed');
    box.appendChild(h('div', { class: 'agent-progress__row' },
      h('span', { class: 'agent-progress__label' }, icon('bx-error-circle'), ' ', update.message || messages.progressFailed)));
    return box;
  }

  if (pct === null && update.status !== 'completed') {
    box.appendChild(h('div', { class: 'agent-progress__row', role: 'status' },
      h('span', { class: 'agent-progress__label' }, update.message || messages.progressDefault)));
    return box;
  }
  const done = update.status === 'completed' || (pct !== null && pct >= 100);
  if (done) box.classList.add('agent-progress--completed');
  const label = h('span', { class: 'agent-progress__label' });
  if (done) {
    label.append(icon('bx-check'), ' ', update.message || messages.progressDone);
  } else {
    if (update.agentName) label.append(h('strong', {}, `${update.agentName}: `));
    label.append(update.message || messages.progressDefault);
  }
  const value = done ? 100 : pct;
  box.append(
    h('div', { class: 'agent-progress__row' }, label, h('span', { class: 'agent-progress__pct' }, `${value}%`)),
    h('div', {
      class: 'agent-progress__track',
      role: 'progressbar',
      'aria-valuemin': 0,
      'aria-valuemax': 100,
      'aria-valuenow': value,
      'aria-label': update.message || messages.progressDefault,
    }, h('div', { class: 'agent-progress__bar', style: `--progress: ${value}%` })),
  );
  if (done) {
    const target = box;
    box.dataset.removeTimer = String(setTimeout(() => target.remove(), 5000));
  }
  return box;
}

import { m } from '@orqestria/i18n';
import type { BoardDecisionAction, BoardDecisionItem } from '../../src/client/api';
import { h, icon } from '../../src/dom';
import { phaseTitle } from '../../src/phaseNames';
import { blockParts } from '../runText';

export interface BoardDecisionHandlers {
  onAction: (workItemId: string, action: BoardDecisionAction) => Promise<void>;
  onOpenBoard: (workItemId: string) => void;
}

/** Why the last merge of a done item did not go in; the branch is kept either way. */
function mergeFailureText(failure: NonNullable<BoardDecisionItem['mergeFailure']>): string {
  switch (failure) {
    case 'conflict':
      return m.git_merge_conflict();
    case 'tests_failed':
      return m.git_merge_tests_failed();
    case 'checkout_dirty':
      return m.git_merge_checkout_dirty();
  }
}

function statusLabel(item: BoardDecisionItem): string {
  switch (item.kind) {
    case 'approval':
      return m.hub_board_decision_status_approval();
    case 'blocked':
      return m.hub_board_decision_status_blocked();
    case 'merge':
      return item.mergeFailure ? m.hub_board_decision_status_merge_failed() : m.hub_task_status_awaiting_merge();
    case 'running':
      return m.hub_task_status_running();
  }
}

export function renderBoardDecisionCard(
  item: BoardDecisionItem,
  handlers: BoardDecisionHandlers,
): HTMLElement {
  const card = h('section', {
    class: `hub-task hub-board-decision hub-board-decision--${item.kind}`,
    'data-board-decision-card': item.workItemId,
    'data-board-kind': item.kind,
  });

  const openBtn = h(
    'button',
    {
      type: 'button',
      class: 'hub-task__btn',
      'data-board-action': 'open_board',
      title: m.hub_task_open_on_board(),
      'aria-label': m.hub_task_open_on_board(),
    },
    icon('bx-columns'),
  );
  openBtn.addEventListener('click', () => handlers.onOpenBoard(item.workItemId));

  card.appendChild(
    h(
      'div',
      { class: 'hub-task__head' },
      h('span', { class: 'hub-task__icon' }, icon(item.kind === 'blocked' ? 'bx-error-circle' : item.kind === 'merge' ? 'bx-git-merge' : 'bx-task')),
      h(
        'div',
        { class: 'hub-task__titles' },
        h('span', { class: 'hub-task__label' }, m.hub_task_path_board()),
        h('strong', { class: 'hub-task__title', title: item.title }, item.title),
      ),
      h('span', { class: 'hub-task__status', 'data-status': item.state }, statusLabel(item)),
      openBtn,
    ),
  );

  const body = h('div', { class: 'hub-task__body' });
  const readablePhase = item.phase ? phaseTitle(item.phase) : '';

  if (item.kind === 'approval') {
    body.appendChild(
      h('p', { class: 'hub-board-decision__question' }, m.hub_board_decision_approval_question({ phase: readablePhase || item.title })),
    );
    if (item.summary) {
      body.appendChild(h('p', { class: 'hub-board-decision__summary' }, item.summary));
    }
    const input = h('input', {
      type: 'text',
      class: 'hub-board-decision__input',
      placeholder: m.hub_board_decision_feedback_placeholder(),
    }) as HTMLInputElement;
    const approveBtn = h(
      'button',
      { type: 'button', class: 'hub-task__go', 'data-board-action': 'approve' },
      icon('bx-check'),
      m.hub_board_decision_approve(),
    );
    const changesBtn = h(
      'button',
      { type: 'button', class: 'hub-task__go hub-task__go--plain', 'data-board-action': 'request_changes' },
      icon('bx-revision'),
      m.hub_board_decision_request_changes(),
    );
    const run = async (action: BoardDecisionAction) => {
      approveBtn.setAttribute('disabled', 'true');
      changesBtn.setAttribute('disabled', 'true');
      try {
        await handlers.onAction(item.workItemId, action);
      } finally {
        approveBtn.removeAttribute('disabled');
        changesBtn.removeAttribute('disabled');
      }
    };
    approveBtn.addEventListener('click', () => {
      const comment = input.value.trim();
      void run({
        action: 'approve',
        ...(item.approvalId ? { approvalId: item.approvalId } : {}),
        ...(comment ? { comment } : {}),
      });
    });
    changesBtn.addEventListener('click', () => {
      const comment = input.value.trim();
      if (!comment) {
        input.focus();
        return;
      }
      void run({
        action: 'request_changes',
        ...(item.approvalId ? { approvalId: item.approvalId } : {}),
        comment,
      });
    });
    body.append(
      input,
      h('div', { class: 'hub-task__actions hub-board-decision__actions' }, approveBtn, changesBtn),
    );
  } else if (item.kind === 'blocked') {
    // A short headline, the long part (criteria, findings) folded away: the card stays glanceable.
    const parts = item.blockedReason || item.blockedDetail ? blockParts(item.blockedReason ?? '', item.blockedDetail) : null;
    if (parts?.headline) {
      body.appendChild(h('p', { class: 'hub-board-decision__question' }, parts.headline));
    }
    if (parts?.details.length) {
      body.appendChild(h('details', { class: 'hub-task__details' },
        h('summary', {}, m.hub_task_details_toggle({ count: parts.details.length })),
        h('ul', { class: 'hub-task__details-list' }, ...parts.details.map((detail) => h('li', {}, detail)))));
    }
    // Only the ways forward the resume takes now (the server's own checks); none, and the board is the place.
    const offers = new Set(item.actions ?? []);
    if (!offers.size) {
      card.appendChild(body);
      return card;
    }
    const input = h('input', {
      type: 'text',
      class: 'hub-board-decision__input',
      placeholder: m.hub_board_decision_instruction_placeholder(),
    }) as HTMLInputElement;
    // Most resumes need no words: the field opens on request, the buttons stay the card's whole face.
    input.hidden = true;
    const addGuidance = h('button', { type: 'button', class: 'hub-board-decision__add-guidance' }, m.hub_board_decision_add_guidance());
    addGuidance.addEventListener('click', () => {
      input.hidden = false;
      addGuidance.remove();
      input.focus();
    });
    const resumeBtn = h(
      'button',
      { type: 'button', class: 'hub-task__go', 'data-board-action': 'resume' },
      icon('bx-play'),
      m.hub_board_decision_resume(),
    );
    const restartBtn = h(
      'button',
      { type: 'button', class: offers.has('resume') ? 'hub-task__go hub-task__go--plain' : 'hub-task__go', 'data-board-action': 'restart' },
      icon('bx-refresh'),
      m.hub_board_decision_restart(),
    );
    const run = async (action: BoardDecisionAction) => {
      resumeBtn.setAttribute('disabled', 'true');
      restartBtn.setAttribute('disabled', 'true');
      try {
        await handlers.onAction(item.workItemId, action);
      } finally {
        resumeBtn.removeAttribute('disabled');
        restartBtn.removeAttribute('disabled');
      }
    };
    resumeBtn.addEventListener('click', () => {
      const instruction = input.value.trim();
      void run({
        action: 'resume',
        ...(instruction ? { instruction } : {}),
      });
    });
    restartBtn.addEventListener('click', () => {
      const instruction = input.value.trim();
      void run({
        action: 'restart',
        ...(instruction ? { instruction } : {}),
      });
    });
    body.append(
      input,
      h('div', { class: 'hub-task__actions hub-board-decision__actions' },
        offers.has('resume') ? resumeBtn : null,
        offers.has('restart') ? restartBtn : null,
        addGuidance),
    );
  } else if (item.kind === 'merge') {
    body.appendChild(
      h('p', { class: 'hub-board-decision__question' }, item.mergeFailure ? mergeFailureText(item.mergeFailure) : m.hub_task_question_merge({ branch: item.defaultBranch })),
    );
    const mergeBtn = h(
      'button',
      { type: 'button', class: 'hub-task__go', 'data-board-action': 'integrate' },
      icon('bx-git-merge'),
      item.mergeFailure ? m.hub_board_decision_merge_retry() : m.hub_task_merge(),
    );
    mergeBtn.addEventListener('click', async () => {
      mergeBtn.setAttribute('disabled', 'true');
      try {
        await handlers.onAction(item.workItemId, { action: 'integrate' });
      } finally {
        mergeBtn.removeAttribute('disabled');
      }
    });
    body.appendChild(h('div', { class: 'hub-task__actions hub-board-decision__actions' }, mergeBtn));
  } else if (item.kind === 'running') {
    body.appendChild(
      h('p', { class: 'hub-board-decision__summary' }, m.hub_board_decision_running_phase({ phase: readablePhase || item.state })),
    );
  }

  card.appendChild(body);
  return card;
}

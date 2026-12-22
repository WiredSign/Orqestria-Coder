import { describe, expect, it } from 'vitest';
import { renderBoardDecisionCard } from '../app/hub/boardDecisionCards';
import type { BoardDecisionItem } from '../src/client/api';

const criteria = ['The dashboard loads without errors', 'The settings page shows the miner state', 'The kill switch stops mining at once'];

function blocked(actions: BoardDecisionItem['actions']): BoardDecisionItem {
  return {
    workItemId: 'w1', title: 'Switch the miner', description: '', acceptance: criteria, kind: 'blocked', state: 'blocked',
    phase: 'implementation', approvalId: null, summary: null, leadName: null, reviewerNames: [],
    blockedReason: 'evidence missing', blockedDetail: { code: 'evidence_missing', rounds: 1, criteria },
    budgetExhausted: false, actions, branch: null, defaultBranch: 'main', updatedAt: '2026-11-30T00:00:00.000Z', mergeFailure: null,
  };
}

function merge(mergeFailure: BoardDecisionItem['mergeFailure']): BoardDecisionItem {
  return { ...blocked([]), kind: 'merge', state: 'done', blockedReason: null, blockedDetail: null, mergeFailure };
}

const handlers = { onAction: async () => {}, onOpenBoard: () => {} };

describe('a blocked board card', () => {
  // 2026-11-30: the card listed every criterion in one red paragraph, and its Continue raised them again in a red toast.
  it('shows a short headline and folds the criteria away', () => {
    const card = renderBoardDecisionCard(blocked(['resume', 'restart']), handlers);
    expect(card.querySelector('.hub-task__error')).toBeNull();
    const headline = card.querySelector('.hub-board-decision__question')!.textContent!;
    expect(headline).not.toContain(criteria[0]);
    expect([...card.querySelectorAll('.hub-task__details-list li')].map((li) => li.textContent)).toEqual(criteria);
  });

  it('offers only the ways forward the server takes', () => {
    const both = renderBoardDecisionCard(blocked(['resume', 'restart']), handlers);
    expect([...both.querySelectorAll('[data-board-action]')].map((b) => b.getAttribute('data-board-action'))).toEqual(['open_board', 'resume', 'restart']);
    const restartOnly = renderBoardDecisionCard(blocked(['restart']), handlers);
    expect([...restartOnly.querySelectorAll('[data-board-action]')].map((b) => b.getAttribute('data-board-action'))).toEqual(['open_board', 'restart']);
    const none = renderBoardDecisionCard(blocked([]), handlers);
    expect(none.querySelector('.hub-board-decision__input')).toBeNull();
    expect([...none.querySelectorAll('[data-board-action]')].map((b) => b.getAttribute('data-board-action'))).toEqual(['open_board']);
  });

  // 2026-12-09: one reason sat folded behind "The run is blocked." and "Detailed findings (1)".
  it('says a single reason itself, not behind a fold', () => {
    const reason = 'Claude Code is paused by hand and Codex CLI waits for its weekly limit to reset, so the implementation of this step cannot start before then.';
    expect(reason.length).toBeGreaterThan(140);
    const card = renderBoardDecisionCard({ ...blocked(['resume']), blockedReason: reason, blockedDetail: null }, handlers);
    expect(card.querySelector('.hub-board-decision__question')!.textContent).toBe(reason);
    expect(card.querySelector('.hub-task__details')).toBeNull();
  });

  it('keeps the guidance field folded until asked for', () => {
    const card = renderBoardDecisionCard(blocked(['resume']), handlers);
    const input = card.querySelector<HTMLInputElement>('.hub-board-decision__input')!;
    expect(input.hidden).toBe(true);
    card.querySelector<HTMLButtonElement>('.hub-board-decision__add-guidance')!.click();
    expect(input.hidden).toBe(false);
    expect(card.querySelector('.hub-board-decision__add-guidance')).toBeNull();
  });
});

describe('a merge board card', () => {
  // 2026-12-15: after a merge that failed its checks the card still said "All done… Merge?" and the button changed nothing.
  it('says why the last merge did not go in instead of asking again as if nothing happened', () => {
    const fresh = renderBoardDecisionCard(merge(null), handlers);
    const failed = renderBoardDecisionCard(merge('tests_failed'), handlers);
    expect(failed.querySelector('.hub-task__status')!.textContent).not.toBe(fresh.querySelector('.hub-task__status')!.textContent);
    expect(failed.querySelector('.hub-board-decision__question')!.textContent).not.toBe(fresh.querySelector('.hub-board-decision__question')!.textContent);
    expect(failed.querySelector('[data-board-action="integrate"]')!.textContent).not.toBe(fresh.querySelector('[data-board-action="integrate"]')!.textContent);
  });
});

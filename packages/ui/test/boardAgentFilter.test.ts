import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoardAgentFilter, boardAgents, cardInvolvesAgent } from '../app/boardAgentFilter';
import type { BoardCard } from '../src/types';

const leo = { id: 'leo', name: 'Leo', avatarUrl: '/agents/leo.png' };
const ada = { id: 'ada', name: 'Ada' };
const max = { id: 'max', name: 'Max' };
const card = (over: Partial<BoardCard> = {}): BoardCard => ({
  id: 'task', title: 'Task', type: 'task', priority: 'medium', state: 'backlog', ...over,
});
const button = (filter: BoardAgentFilter, id: string) => filter.el.querySelector<HTMLButtonElement>(`[data-filter-agent="${id}"]`)!;
afterEach(() => document.body.replaceChildren());

describe('board agent filter', () => {
  it('includes only direct lead, reviewer and working assignments, deduplicated across all cards', () => {
    const cards = [card({ lead: leo, reviewers: [ada, leo], workingAgent: max }), card({ id: 'other', lead: leo }), card({ id: 'unassigned' })];
    expect(boardAgents(cards)).toEqual([ada, leo, max]);
    for (const agent of [ada, leo, max]) expect(cardInvolvesAgent(cards[0]!, agent.id)).toBe(true);
    expect(cardInvolvesAgent(cards[1]!, 'ada')).toBe(false);
    expect(cardInvolvesAgent(cards[2]!, 'leo')).toBe(false);
  });

  it('selects one avatar, keeps the alternatives, switches agents and clears on a second click', () => {
    const changed = vi.fn();
    const filter = new BoardAgentFilter(changed);
    document.body.append(filter.el);
    filter.setVisible(true);
    filter.update('p1', [card({ lead: leo, reviewers: [ada] })]);
    expect(filter.el.hidden).toBe(false);
    expect(button(filter, 'leo').querySelector('img')?.getAttribute('src')).toBe(leo.avatarUrl);
    button(filter, 'leo').focus();
    button(filter, 'leo').click();
    expect(changed).toHaveBeenLastCalledWith('leo');
    expect(button(filter, 'leo').getAttribute('aria-pressed')).toBe('true');
    expect(button(filter, 'ada').classList.contains('is-muted')).toBe(true);
    expect(document.activeElement).toBe(button(filter, 'leo'));
    expect(button(filter, 'leo').getAttribute('aria-label')).toBe('Clear the filter for Leo and show all work items');
    button(filter, 'ada').click();
    expect(filter.selectedAgentId).toBe('ada');
    expect(button(filter, 'leo').classList.contains('is-muted')).toBe(true);
    button(filter, 'ada').click();
    expect(changed).toHaveBeenLastCalledWith(null);
    expect(filter.el.querySelectorAll('.is-muted')).toHaveLength(0);
    expect(filter.el.querySelectorAll('[aria-pressed="true"]')).toHaveLength(0);
  });

  it('keeps selection through same-project updates, but clears it when its last task leaves or the project changes', () => {
    const changed = vi.fn();
    const filter = new BoardAgentFilter(changed);
    filter.update('p1', [card({ lead: leo })]);
    button(filter, 'leo').click();
    filter.update('p1', [card({ lead: leo }), card({ id: 'new', lead: ada })]);
    expect(filter.selectedAgentId).toBe('leo');
    expect(filter.el.querySelectorAll('button')).toHaveLength(2);
    filter.update('p1', [card({ lead: ada })]);
    expect(filter.selectedAgentId).toBe(null);
    expect(changed).toHaveBeenLastCalledWith(null);
    button(filter, 'ada').click();
    filter.update('p2', [card({ lead: ada })]);
    expect(filter.selectedAgentId).toBe(null);
    expect(changed).toHaveBeenLastCalledWith(null);
  });

  it('hides on other pages and empty boards and preserves focus during live updates', () => {
    const filter = new BoardAgentFilter(vi.fn());
    document.body.append(filter.el);
    filter.setVisible(true);
    filter.update('p1', []);
    expect(filter.el.hidden).toBe(true);
    filter.update('p1', [card({ lead: leo })]);
    button(filter, 'leo').focus();
    const unchangedButton = button(filter, 'leo');
    filter.update('p1', [card({ lead: leo, commentCount: 1 })]);
    expect(button(filter, 'leo')).toBe(unchangedButton);
    filter.update('p1', [card({ lead: leo, reviewers: [ada] })]);
    expect(document.activeElement).toBe(button(filter, 'leo'));
    filter.setVisible(false);
    expect(filter.el.hidden).toBe(true);
    filter.update('p1', [card({ lead: ada })]);
    expect(filter.el.hidden).toBe(true);
    filter.setVisible(true);
    expect(filter.el.hidden).toBe(false);
  });
});

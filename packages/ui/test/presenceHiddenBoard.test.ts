import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiPresence } from '../src/presence/ai-presence';

function boardWithCard(): { page: HTMLElement; board: HTMLElement; card: HTMLElement } {
  const page = document.body.appendChild(document.createElement('div'));
  const board = page.appendChild(document.createElement('div'));
  board.className = 'kanban-board';
  const card = board.appendChild(document.createElement('article'));
  card.className = 'kanban-card';
  card.dataset.taskId = 'w1';
  return { page, board, card };
}

const visibleCursor = () => document.querySelector('.ai-cursor.is-visible');

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('agent cursor while the board is not on screen', () => {
  it('stays away while the person is on another page', async () => {
    const { page, board } = boardWithCard();
    page.hidden = true;
    const presence = new AiPresence({ board, reducedMotion: () => false });
    presence.startWorking({ id: 'permit', name: 'Permit' }, 'w1');
    await vi.advanceTimersByTimeAsync(2000);
    expect(visibleCursor()).toBeNull();
    presence.destroy();
  });

  it('disappears when the person leaves the board mid-flight', async () => {
    const { page, board, card } = boardWithCard();
    const presence = new AiPresence({ board, reducedMotion: () => false });
    void presence.moveToCard({ id: 'permit', name: 'Permit' }, card);
    await vi.advanceTimersByTimeAsync(100);
    page.hidden = true;
    await vi.advanceTimersByTimeAsync(1500);
    expect(visibleCursor()).toBeNull();
    presence.destroy();
  });

  it('still shows on the board itself', async () => {
    const { board } = boardWithCard();
    const presence = new AiPresence({ board, reducedMotion: () => false });
    presence.startWorking({ id: 'permit', name: 'Permit' }, 'w1');
    await vi.advanceTimersByTimeAsync(1800);
    expect(visibleCursor()).not.toBeNull();
    presence.destroy();
  });
});

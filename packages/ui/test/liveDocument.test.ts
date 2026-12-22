import { afterEach, expect, it, vi } from 'vitest';
import { createLiveDocument, editHunks } from '../app/liveDocument';

afterEach(() => { vi.useRealTimers(); document.body.replaceChildren(); });

it('finds each changed passage, so an edit retypes only what changed', () => {
  const before = 'Goal\nSell bread\nTeam\nBaker\nRisks\nNone';
  const after = 'Goal\nSell cakes\nTeam\nBaker\nRisks\nFlour prices';
  const hunks = editHunks(before, after);
  expect(hunks.map(h => [before.slice(h.start, h.end), h.insert])).toEqual([['bread', 'cakes'], ['None', 'Flour prices']]);
});

it('treats a first plan as one passage typed in from the start', () => {
  expect(editHunks('', 'Goal\nSell bread')).toEqual([{ start: 0, end: 0, insert: 'Goal\nSell bread' }]);
  expect(editHunks('same', 'same')).toEqual([]);
});

it('sets the text at once without motion and types it in with motion, ending on the exact text', () => {
  vi.useFakeTimers();
  const doc = createLiveDocument();
  document.body.append(doc.element);
  doc.set('Goal\nSell bread', false);
  expect(doc.text.textContent).toBe('Goal\nSell bread');
  doc.set('Goal\nSell cakes\nRisks', true);
  expect(doc.element.dataset.writing).toBe('yes');
  vi.advanceTimersByTime(20000);
  expect(doc.text.textContent).toBe('Goal\nSell cakes\nRisks');
  expect(doc.element.dataset.writing).toBe('no');
});

it('a newer text met mid-animation wins, and the page ends on it', () => {
  vi.useFakeTimers();
  const doc = createLiveDocument();
  document.body.append(doc.element);
  doc.set('One two three', true);
  vi.advanceTimersByTime(300);
  doc.set('One four', true);
  vi.advanceTimersByTime(20000);
  expect(doc.text.textContent).toBe('One four');
});

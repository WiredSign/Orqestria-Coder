import { expect, it, vi } from 'vitest';
import { createKeepAwake } from '../src/keepAwake.ts';

function blocker() {
  const active = new Set<number>();
  let next = 1;
  return {
    active,
    start: vi.fn((_type: 'prevent-app-suspension') => { const id = next++; active.add(id); return id; }),
    stop: vi.fn((id: number) => { active.delete(id); }),
    isStarted: (id: number) => active.has(id),
  };
}

it('holds one wake lock while agents run and releases it when they stop', () => {
  const b = blocker();
  const keep = createKeepAwake(b);
  keep.update(0);
  expect(b.start).not.toHaveBeenCalled();
  keep.update(2);
  keep.update(1);
  expect(b.start).toHaveBeenCalledTimes(1);
  expect(b.active.size).toBe(1);
  keep.update(0);
  expect(b.active.size).toBe(0);
  keep.update(0);
  expect(b.stop).toHaveBeenCalledTimes(1);
});

it('takes the lock again when the system dropped it, and releases it on dispose', () => {
  const b = blocker();
  const keep = createKeepAwake(b);
  keep.update(1);
  b.active.clear();
  keep.update(1);
  expect(b.start).toHaveBeenCalledTimes(2);
  keep.dispose();
  expect(b.active.size).toBe(0);
});

it('keeps the computer awake when Remote Control requests keepAwake even with zero running agents', () => {
  const b = blocker();
  const keep = createKeepAwake(b);
  keep.update(0, true);
  expect(b.active.size).toBe(1);
  keep.update(0, false);
  expect(b.active.size).toBe(0);
});

import { describe, expect, it } from 'vitest';
import { RunClock } from '../src/runClock.ts';

describe('RunClock', () => {
  it('nested holds release once each', () => {
    const clock = new RunClock();
    const changes: boolean[] = [];
    clock.onChange(() => changes.push(clock.held));
    const first = clock.hold();
    const second = clock.hold();
    expect(clock.held).toBe(true);
    first();
    expect(clock.held).toBe(true);
    second();
    expect(clock.held).toBe(false);
    second();
    first();
    expect(clock.held).toBe(false);
    expect(changes).toEqual([true, false]);
  });

  it('a listener can leave', () => {
    const clock = new RunClock();
    let calls = 0;
    const leave = clock.onChange(() => calls++);
    leave();
    clock.hold()();
    expect(calls).toBe(0);
  });
});

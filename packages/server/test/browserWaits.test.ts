import { m } from '@orqestria/i18n';
import { RunClock } from '@orqestria/providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_WAIT_LIMIT_MS, BrowserWaits, type WaitInput } from '../src/browser/waits.ts';
import { DomainError } from '../src/errors.ts';
import type { Notice } from '../src/notices.ts';

function setup() {
  const events: { type: string; payload: Record<string, unknown> }[] = [];
  const notices: Notice[] = [];
  const waits = new BrowserWaits({
    events: { append: (e) => { events.push({ type: e.type, payload: e.payload }); return {} as never; } },
    notices: { notify: (n) => notices.push(n) },
  });
  const input = (o: Partial<WaitInput> = {}): WaitInput => ({
    key: 'run-a', projectId: 'p1', agentId: 'a1', agentName: 'Mira', owner: { type: 'work_item', workItemId: 'w1' },
    runId: 'r1', attemptId: 'at1', tabId: 't_1', kind: 'handover', reason: 'Type the 2FA code', cost: null,
    subject: { kind: 'run', projectId: 'p1', runId: 'r1', workItemId: 'w1', title: 'Set up the droplet' }, ...o,
  });
  return { waits, events, notices, input };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('waiting for the person', () => {
  it('a wait holds the clock until it is answered', async () => {
    const f = setup();
    const clock = new RunClock();
    const answer = f.waits.wait(f.input(), clock);
    expect(clock.held).toBe(true);
    const [open] = f.waits.list('p1');
    f.waits.answer(open!.id, 'done');
    expect(await answer).toBe('done');
    expect(clock.held).toBe(false);
    expect(f.waits.list('p1')).toEqual([]);
  });

  it('an approval can be approved or declined, a handover only done', async () => {
    const f = setup();
    const approval = f.waits.wait(f.input({ kind: 'approval', cost: '$6/mo', tabId: 't_2' }));
    const handover = f.waits.wait(f.input({ tabId: 't_3' }));
    const [a, h] = f.waits.list('p1');
    expect(() => f.waits.answer(a!.id, 'done')).toThrow(DomainError);
    expect(() => f.waits.answer(h!.id, 'approved')).toThrow(DomainError);
    f.waits.answer(a!.id, 'declined');
    f.waits.answer(h!.id, 'done');
    expect(await approval).toBe('declined');
    expect(await handover).toBe('done');
  });

  it('once a wait of an attempt ran out, the next one of that attempt does not wait again', async () => {
    const f = setup();
    const first = f.waits.wait(f.input());
    vi.advanceTimersByTime(BROWSER_WAIT_LIMIT_MS);
    expect(await first).toBe('timed_out');
    const clock = new RunClock();
    expect(await f.waits.wait(f.input({ kind: 'approval', tabId: 't_9' }), clock)).toBe('timed_out');
    expect(clock.held).toBe(false);
    expect(f.waits.list('p1')).toEqual([]);
    // Another attempt waits as usual.
    void f.waits.wait(f.input({ attemptId: 'at2', tabId: 't_8' }));
    expect(f.waits.list('p1')).toHaveLength(1);
  });

  it('after 30 minutes it times out', async () => {
    const f = setup();
    const clock = new RunClock();
    const answer = f.waits.wait(f.input(), clock);
    vi.advanceTimersByTime(BROWSER_WAIT_LIMIT_MS - 1);
    expect(f.waits.timedOut('at1')).toBe(false);
    vi.advanceTimersByTime(1);
    expect(await answer).toBe('timed_out');
    expect(f.waits.timedOut('at1')).toBe(true);
    expect(f.waits.timedOutTab('run-a', 't_1')).toBe(true);
    expect(clock.held).toBe(false);
    expect(BROWSER_WAIT_LIMIT_MS).toBe(30 * 60_000);
  });

  it('a second answer is a conflict', () => {
    const f = setup();
    void f.waits.wait(f.input());
    const [open] = f.waits.list('p1');
    f.waits.answer(open!.id, 'done');
    expect(() => f.waits.answer(open!.id, 'done')).toThrow(new DomainError('conflict', m.srv_mcp_browser_wait_over()));
    expect(() => f.waits.answer('nope', 'done')).toThrow(new DomainError('conflict', m.srv_mcp_browser_wait_over()));
  });

  it('two waits stay apart', async () => {
    const f = setup();
    const a = f.waits.wait(f.input({ key: 'run-a', attemptId: 'at1' }));
    void f.waits.wait(f.input({ key: 'run-b', attemptId: 'at2', runId: 'r2' }));
    const first = f.waits.list('p1').find((w) => w.attemptId === 'at1')!;
    f.waits.answer(first.id, 'done');
    expect(await a).toBe('done');
    expect(f.waits.list('p1').map((w) => w.attemptId)).toEqual(['at2']);
    expect(f.waits.list('other')).toEqual([]);
  });

  it('it tells the person once, and says when the wait ends', () => {
    const f = setup();
    void f.waits.wait(f.input());
    expect(f.notices).toEqual([{ type: 'needs_you', what: 'browser', agent: 'Mira', title: 'Type the 2FA code', subject: { kind: 'run', projectId: 'p1', runId: 'r1', workItemId: 'w1', title: 'Set up the droplet' } }]);
    const [open] = f.waits.list('p1');
    expect(f.events[0]).toEqual({ type: 'browser.wait_started', payload: { wait: open } });
    f.waits.answer(open!.id, 'done');
    expect(f.events[1]).toEqual({ type: 'browser.wait_ended', payload: { waitId: open!.id, projectId: 'p1', answer: 'done' } });
    expect(f.notices).toHaveLength(1);
  });

  it('a run that ends settles its waits without blocking', async () => {
    const f = setup();
    const answer = f.waits.wait(f.input());
    f.waits.cancelFor('run-a');
    expect(await answer).toBe('timed_out');
    expect(f.waits.timedOut('at1')).toBe(false);
    expect(f.waits.list('p1')).toEqual([]);
  });

  it('an event that cannot be written never strands the wait', async () => {
    const waits = new BrowserWaits({ events: { append: () => { throw new Error('constraint failed'); } }, notices: { notify: () => undefined } });
    const clock = new RunClock();
    const answer = waits.wait(setup().input(), clock);
    const [open] = waits.list('p1');
    waits.answer(open!.id, 'done');
    expect(await answer).toBe('done');
    expect(clock.held).toBe(false);
  });

  it('closing the tab ends its wait, without blocking the run', async () => {
    const f = setup();
    const clock = new RunClock();
    const answer = f.waits.wait(f.input(), clock);
    f.waits.endTab('run-a', 't_1');
    expect(await answer).toBe('closed');
    expect(clock.held).toBe(false);
    expect(f.waits.timedOut('at1')).toBe(false);
    expect(f.waits.list('p1')).toEqual([]);
  });

  it('a caller that leaves ends its wait, without blocking the run', async () => {
    const f = setup();
    const clock = new RunClock();
    const left = new AbortController();
    const answer = f.waits.wait(f.input(), clock, left.signal);
    left.abort();
    expect(await answer).toBe('cancelled');
    expect(clock.held).toBe(false);
    expect(f.waits.timedOut('at1')).toBe(false);
    vi.advanceTimersByTime(BROWSER_WAIT_LIMIT_MS);
    expect(f.waits.timedOut('at1')).toBe(false);
  });
});

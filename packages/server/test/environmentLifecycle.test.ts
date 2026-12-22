import { describe, expect, it } from 'vitest';
import type { StoredEvent } from '../src/events.ts';
import { followOwners } from '../src/environment/lifecycle.ts';

function bus() {
  const listeners: Array<(event: StoredEvent) => void> = [];
  return {
    subscribe(listener: (event: StoredEvent) => void) { listeners.push(listener); return () => { listeners.splice(listeners.indexOf(listener), 1); }; },
    emit(type: string, payload: Record<string, unknown>) {
      for (const listener of [...listeners]) listener({ id: 1, projectId: 'p1', projectSeq: 1, type, payload, actor: 'system', idempotencyKey: null, causationId: null } as StoredEvent);
    },
    count: () => listeners.length,
  };
}

describe('followOwners', () => {
  it('collects once at start and lets a task go when it is merged, removed, archived or deleted', async () => {
    const events = bus();
    const released: string[] = [];
    let collected = 0;
    const stop = followOwners(events, { release: async (owner) => { released.push(owner); return []; }, collect: async () => { collected++; return []; } });
    expect(collected).toBe(1);
    events.emit('integration.completed', { workItemIds: ['w1', 'w2'] });
    events.emit('worktree.removed', { workItemId: 'w3' });
    events.emit('work_item.archived', { workItemId: 'w4' });
    events.emit('work_item.deleted', { workItemId: 'w5' });
    // A task that only changes state, or a run that ends, keeps its environment.
    events.emit('work_item.state_changed', { workItemId: 'w6', from: 'active', to: 'done' });
    events.emit('run.cancelled', { workItemId: 'w7' });
    events.emit('worktree.removed', { workItemId: '../x' });
    expect(released).toEqual(['task:w1', 'task:w2', 'task:w3', 'task:w4', 'task:w5']);
    stop();
    expect(events.count()).toBe(0);
  });
});

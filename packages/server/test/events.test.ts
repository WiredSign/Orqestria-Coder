import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savepoint, transaction } from '../src/db.ts';
import type { StoredEvent } from '../src/events.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let projectA: string;
let projectB: string;

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  projectA = (await rt.projects.register({ repoPath: await makeRepo(dir, 'a') }, 'test')).id;
  projectB = (await rt.projects.register({ repoPath: await makeRepo(dir, 'b') }, 'test')).id;
});

afterEach(() => {
  rt.close();
  cleanup(dir);
});

describe('EventStore', () => {
  it('keeps a global sequence and a gap-free sequence per project', () => {
    const e1 = rt.events.append({ projectId: projectA, type: 't', payload: { n: 1 }, actor: 'x' });
    const e2 = rt.events.append({ projectId: projectB, type: 't', payload: { n: 2 }, actor: 'x' });
    const e3 = rt.events.append({ projectId: projectA, type: 't', payload: { n: 3 }, actor: 'x' });
    const g = rt.events.append({ projectId: null, type: 'agent.created', payload: {}, actor: 'x' });
    expect(e2.id).toBeGreaterThan(e1.id);
    expect(e3.id).toBeGreaterThan(e2.id);
    // project.registered already took project_seq 1 in each project
    expect([e1.projectSeq, e3.projectSeq]).toEqual([2, 3]);
    expect(e2.projectSeq).toBe(2);
    expect(g.projectSeq).toBeNull();
  });

  it('returns the stored event for a repeated idempotency key and rejects a different payload', () => {
    const first = rt.events.append({ projectId: projectA, type: 't', payload: { a: 1 }, actor: 'x', idempotencyKey: 'k-1' });
    const again = rt.events.append({ projectId: projectA, type: 't', payload: { a: 1 }, actor: 'x', idempotencyKey: 'k-1' });
    expect(again.id).toBe(first.id);
    expect(() => rt.events.append({ projectId: projectA, type: 't', payload: { a: 2 }, actor: 'x', idempotencyKey: 'k-1' }))
      .toThrowError(expect.objectContaining({ code: 'idempotency_conflict' }));
  });

  it('is append-only at the database level', () => {
    rt.events.append({ projectId: projectA, type: 't', payload: {}, actor: 'x' });
    expect(() => rt.db.exec("UPDATE events SET type = 'changed'")).toThrow(/append-only/);
    expect(() => rt.db.exec('DELETE FROM events')).toThrow(/append-only/);
  });

  it('publishes events only after the transaction commits', () => {
    const seen: StoredEvent[] = [];
    const off = rt.events.subscribe((e) => seen.push(e));
    expect(() => transaction(rt.db, () => {
      rt.events.append({ projectId: projectA, type: 'rolled.back', payload: {}, actor: 'x' });
      expect(seen).toHaveLength(0);
      throw new Error('abort');
    })).toThrow('abort');
    expect(seen).toHaveLength(0);
    expect(rt.events.readAfter({ projectId: projectA }).some((e) => e.type === 'rolled.back')).toBe(false);

    transaction(rt.db, () => {
      rt.events.append({ projectId: projectA, type: 'committed', payload: {}, actor: 'x' });
      expect(seen).toHaveLength(0);
    });
    expect(seen.map((e) => e.type)).toEqual(['committed']);
    off();
  });

  it('a savepoint that throws undoes what it wrote and the events it queued; the transaction around it goes on', () => {
    const seen: StoredEvent[] = [];
    const off = rt.events.subscribe((e) => seen.push(e));
    transaction(rt.db, () => {
      rt.events.append({ projectId: projectA, type: 'kept.before', payload: {}, actor: 'x' });
      expect(() => savepoint(rt.db, () => {
        rt.events.append({ projectId: projectA, type: 'undone', payload: {}, actor: 'x' });
        throw new Error('abort');
      })).toThrow('abort');
      expect(savepoint(rt.db, () => rt.events.append({ projectId: projectA, type: 'kept.inside', payload: {}, actor: 'x' }).type)).toBe('kept.inside');
    });
    const types = rt.events.readAfter({ projectId: projectA }).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['kept.before', 'kept.inside']));
    expect(types).not.toContain('undone');
    expect(seen.map((e) => e.type)).toEqual(['kept.before', 'kept.inside']);
    // Outside a transaction it is one of its own.
    expect(() => savepoint(rt.db, () => {
      rt.events.append({ projectId: projectA, type: 'undone.alone', payload: {}, actor: 'x' });
      throw new Error('abort');
    })).toThrow('abort');
    expect(rt.events.readAfter({ projectId: projectA }).map((e) => e.type)).not.toContain('undone.alone');
    off();
  });

  it('a throwing subscriber neither fails the write nor keeps the event from the others', () => {
    const seen: string[] = [];
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const offBad = rt.events.subscribe(() => { throw new Error('subscriber bug'); });
    const offGood = rt.events.subscribe((e) => seen.push(e.type));
    try {
      expect(() => rt.events.append({ projectId: null, type: 'test.subscriber', payload: {}, actor: 't' })).not.toThrow();
      expect(seen).toEqual(['test.subscriber']);
    } finally {
      offBad(); offGood(); quiet.mockRestore();
    }
  });

  it('reads after a cursor, filtered by project', () => {
    const cursor = rt.events.lastId();
    rt.events.append({ projectId: projectA, type: 'a', payload: {}, actor: 'x' });
    rt.events.append({ projectId: projectB, type: 'b', payload: {}, actor: 'x' });
    expect(rt.events.readAfter({ after: cursor }).map((e) => e.type)).toEqual(['a', 'b']);
    expect(rt.events.readAfter({ after: cursor, projectId: projectB }).map((e) => e.type)).toEqual(['b']);
  });

  it.each([false, true])('keeps live cursor order when a subscriber commits a follow-up (batch=%s)', (batch) => {
    const start = rt.events.lastId();
    const offReaction = rt.events.subscribe(event => {
      if (event.type === 'import.checked') rt.events.append({ projectId: projectA, type: 'import.summary', payload: {}, actor: 'observer' });
    });
    const seen: StoredEvent[] = [];
    let cursor = start;
    const offStream = rt.events.subscribe(event => {
      // The live SSE cursor must not skip the event that caused the follow-up.
      if (event.id <= cursor) return;
      cursor = event.id;
      seen.push(event);
    });
    const write = () => {
      rt.events.append({ projectId: projectA, type: 'import.checked', payload: {}, actor: 'test' });
      if (batch) rt.events.append({ projectId: projectB, type: 'document.checked', payload: {}, actor: 'test' });
    };
    if (batch) transaction(rt.db, write); else write();
    expect(seen.map(event => event.id)).toEqual(rt.events.readAfter({ after: start }).map(event => event.id));
    expect(seen.map(event => event.type)).toEqual(batch ? ['import.checked', 'document.checked', 'import.summary'] : ['import.checked', 'import.summary']);
    offStream();
    offReaction();
  });

  it('finds the events of one type about one thing in a project, oldest first', () => {
    const first = rt.events.append({ projectId: projectA, type: 'run.state', payload: { runId: 'r1', state: 'running' }, actor: 'x' });
    rt.events.append({ projectId: projectA, type: 'run.state', payload: { runId: 'r2', state: 'running' }, actor: 'x' });
    rt.events.append({ projectId: projectB, type: 'run.state', payload: { runId: 'r1', state: 'other project' }, actor: 'x' });
    rt.events.append({ projectId: projectA, type: 'run.step', payload: { runId: 'r1', state: 'other type' }, actor: 'x' });
    const last = rt.events.append({ projectId: projectA, type: 'run.state', payload: { runId: 'r1', state: 'cancel_requested' }, actor: 'x' });

    expect(rt.events.matching(projectA, 'run.state', 'runId', 'r1').map((e) => e.id)).toEqual([first.id, last.id]);
    expect(rt.events.matching(projectA, 'run.state', 'runId', 'nobody')).toEqual([]);
    expect(() => rt.events.matching(projectA, 'run.state', "runId') OR (1", 'r1')).toThrow(TypeError);
  });

  it('survives a restart with sequences intact', () => {
    rt.events.append({ projectId: projectA, type: 'before', payload: {}, actor: 'x' });
    const last = rt.events.lastId();
    rt.close();
    rt = makeRuntime(dir);
    const next = rt.events.append({ projectId: projectA, type: 'after', payload: {}, actor: 'x' });
    expect(next.id).toBe(last + 1);
    expect(next.projectSeq).toBe(3);
  });
});

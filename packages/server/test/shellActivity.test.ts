import { withLocale } from '../src/locale.ts';
import { expect, it } from 'vitest';
import { shellActivity } from '../src/shellActivity.ts';

it('lists current work across projects, with reasons, excluding finished and archived tasks', () => {
  const runs: Record<string, any> = { a: { state: 'active' }, b: { state: 'blocked', blockedReason: 'Needs input' }, c: { state: 'completed' }, d: { state: 'waiting_approval' } };
  const result = shellActivity({
    projects: { list: () => [{ id: 'p', name: 'Project' }] },
    workItems: { list: () => [...['a', 'b', 'c', 'd'].map(id => ({ id, title: id, state: 'running', archivedAt: null })), { id: 'archived', title: 'Archived', state: 'blocked', archivedAt: '2026-11-02' }] },
    orchestrator: { latestRun: (id: string) => runs[id] },
    browser: { activity: () => [] },
  } as any);
  expect(result.running.map(t => t.id)).toEqual(['a']);
  expect(result.waiting.map(t => t.id)).toEqual(['b', 'd']);
  expect(result.waiting[0]).toMatchObject({ reason: 'Needs input', projectName: 'Project', projectId: 'p' });
  expect(result.projects).toEqual([{ id: 'p', name: 'Project' }]);
});

it('localizes stored runtime reasons and does not reuse an old block reason on a running task', async () => {
  const runtime = {
    projects: { list: () => [{ id: 'p', name: 'Project' }] },
    workItems: { list: () => [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] },
    orchestrator: { latestRun: (id: string) => ({ state: id === 'a' ? 'active' : 'blocked', blockedReason: 'English stored reason', blockedDetail: { code: 'worktree_missing' } }) },
    browser: { activity: () => [] },
  } as any;
  const result = withLocale('hu', () => shellActivity(runtime));
  expect(result.running[0]!.reason).toBeNull();
  expect(result.waiting[0]!.reason).not.toContain('English stored reason');
  expect(result.waiting[0]!.reason).toContain('Hiányzik');
});

it('keeps the computer awake for phone access when Prevent Sleep is on', () => {
  const base = {
    projects: { list: () => [] },
    workItems: { list: () => [] },
    orchestrator: { latestRun: () => undefined },
    browser: { activity: () => [] },
    remote: { activity: () => ({ enabled: false, connectedClients: 0, keepAwake: false }) },
  };
  const make = (phoneOn: boolean, preventSleep: boolean) => shellActivity({
    ...base,
    phone: { status: () => ({ enabled: phoneOn }) },
    settings: { get: (key: string) => (key === 'remote.preventSleep' ? preventSleep : undefined) },
  } as any);
  expect(make(true, true).remote.keepAwake).toBe(true);
  expect(make(true, false).remote.keepAwake).toBe(false);
  expect(make(false, true).remote.keepAwake).toBe(false);
});

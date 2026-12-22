import { describe, expect, it } from 'vitest';
import { listPage, textPage } from '../src/application/paging.ts';
import { providerObservations, systemObservation } from '../src/application/observations.ts';
import type { ProviderStatus } from '../src/providerMonitor.ts';
import type { ProviderHealth } from '../src/providerHealth.ts';
import type { LoadStatus } from '../src/systemLoad.ts';

describe('application paging contracts', () => {
  it('reconstructs 205 deterministic rows and binds snapshots to query and scope', () => {
    const rows = Array.from({ length: 205 }, (_, id) => ({ id }));
    const first = listPage(rows, {}, { projectId: 'one', query: 'database' });
    expect(first.items).toHaveLength(50);
    let offset = first.nextOffset; const rebuilt = [...first.items];
    while (offset !== null) { const page = listPage(rows, { offset, snapshotHash: first.snapshotHash }, { query: 'database', projectId: 'one' }); rebuilt.push(...page.items); offset = page.nextOffset; }
    expect(rebuilt).toEqual(rows);
    for (const scope of [{ projectId: 'two', query: 'database' }, { projectId: 'one', query: 'security' }]) expect(() => listPage(rows, { offset: 50, snapshotHash: first.snapshotHash }, scope)).toThrow('changed');
    expect(() => listPage([...rows, { id: 999 }], { offset: 50, snapshotHash: first.snapshotHash }, { projectId: 'one', query: 'database' })).toThrow('changed');
  });
  it('reconstructs long text exactly, rejects stale hashes and invalid parameters', () => {
    const text = 'Database audit 🔒\n'.repeat(2000), first = textPage(text);
    expect(first.text.length).toBe(12000); expect(first.truncated).toBe(true);
    let offset = first.nextOffset, rebuilt = first.text;
    while (offset !== null) { const page = textPage(text, { offset, contentHash: first.contentHash }); rebuilt += page.text; offset = page.nextOffset; }
    expect(rebuilt).toBe(text);
    expect(() => textPage(text + 'changed', { offset: 12000, contentHash: first.contentHash })).toThrow('changed');
    for (const request of [{ limit: 0 }, { limit: 12001 }, { offset: -1 }, { offset: 0.5 }, { offset: text.length + 1 }]) expect(() => textPage(text, request)).toThrow();
    for (const request of [{ limit: 0 }, { limit: 201 }, { offset: -1 }, { offset: 0.5 }, { offset: 2 }]) expect(() => listPage([1], request)).toThrow();
  });
});
describe('safe operational observations', () => {
  it('reports all providers with unknown metrics and never invents remaining tokens', () => {
    const result = providerObservations([], []);
    expect(result.providers).toHaveLength(3);
    for (const provider of result.providers) expect(provider).toMatchObject({ health: 'unknown', running: null, waiting: null, limit: null, quota: { remainingTokens: null, freshness: 'unknown' } });
  });
  it('whitelists numeric metrics and timestamps without raw errors, auth or home paths', () => {
    const privateText = '/Users/private secret foreign-project';
    const states = [{ provider: 'codex', held: { until: '2030-01-01', reason: privateText }, paused: true, degraded: { until: '2030-01-01', failures: 3, lastError: privateText }, softLimited: true, running: 2, waiting: 1, limit: 4,
      quota: [{ provider: 'codex', window: '5h', usedPercent: 72, observedAt: '2020-01-01', resetsAt: null, source: privateText, status: privateText }], advisoryQuota: { freshness: 'stale', observedAt: '2020-01-01', source: privateText, effectiveConcurrency: 1 } }] as ProviderStatus[];
    const health = [{ provider: 'codex', installed: true, auth: { state: 'logged_in', source: privateText }, checkedAt: '2020-01-01', binaryPath: privateText }] as ProviderHealth[];
    const result = providerObservations(states, health);
    expect(JSON.stringify(result)).not.toContain(privateText);
    expect(result.providers.find(row => row.provider === 'codex')).toMatchObject({ health: 'ok', quota: { remainingTokens: null, windows: [{ usedPercent: 72, freshness: 'stale' }] } });
    const load = { current: null, average: null, thresholds: { cpuPercent: 90, ramPercent: 90, maxAgentsWhenBusy: 1 }, cores: 8, intervalSeconds: 2, windowSeconds: 20, history: [{ text: privateText }] } as unknown as LoadStatus;
    expect(systemObservation(load, states)).toMatchObject({ current: null, freshness: 'unknown', concurrency: { running: 2, waiting: 1, limit: 4 } });
    expect(JSON.stringify(systemObservation(load, states))).not.toContain(privateText);
  });
});

it('never exposes a parent removed from the live project list', async () => {
  const { visibleWorkItemIds, assertReadableWorkItem } = await import('../src/application/ownership.ts');
  const own = { id: 'own', projectId: 'project', parentId: 'removed-parent', archivedAt: null } as import('../src/workItems.ts').WorkItem;
  const removed = { ...own, id: 'removed-parent', parentId: null };
  const store = { get: (id: string) => id === 'own' ? own : removed, list: () => [own], children: () => [], dependencies: () => [], dependents: () => [] };
  const context = { projectId: 'project', agentId: 'agent', provider: 'codex' as const, mode: 'workspace_write' as const, externalOperations: true, owner: { type: 'work_item' as const, workItemId: 'own' } };
  expect(visibleWorkItemIds(store, context)).toEqual(new Set(['own']));
  expect(() => assertReadableWorkItem(store, context, removed.id)).toThrow('not found');
});

it('allows outgoing dependencies but never incoming dependents alone', async () => {
  const { visibleWorkItemIds, assertReadableWorkItem } = await import('../src/application/ownership.ts');
  const own = { id: 'own', projectId: 'project', parentId: null, archivedAt: null } as import('../src/workItems.ts').WorkItem;
  const outgoing = { ...own, id: 'outgoing' }, incoming = { ...own, id: 'incoming' };
  const rows = [own, outgoing, incoming];
  const store = { get: (id: string) => rows.find(row => row.id === id)!, list: () => rows, children: () => [], dependencies: () => [outgoing], dependents: () => [incoming] };
  const context = { projectId: 'project', agentId: 'agent', provider: 'codex' as const, mode: 'workspace_write' as const, externalOperations: true, owner: { type: 'work_item' as const, workItemId: 'own' } };
  expect(visibleWorkItemIds(store, context)).toEqual(new Set(['own', 'outgoing']));
  expect(assertReadableWorkItem(store, context, outgoing.id).id).toBe(outgoing.id);
  expect(() => assertReadableWorkItem(store, context, incoming.id)).toThrow('not found');
});

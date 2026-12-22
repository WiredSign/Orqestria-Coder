import { afterEach, expect, it, vi } from 'vitest';
import { PublishPage } from '../app/publish/page';
import { aTarget, stubClient } from './publishFixtures';
import type { ProjectStatus } from '../app/projectStatus/types';

afterEach(() => { vi.useRealTimers(); document.body.replaceChildren(); });
it('shows a target-scoped status link from Publish using a read-only snapshot', async () => {
  const overview = { projectId: 'p1', targets: [aTarget()] };
  const status: ProjectStatus = { projectId: 'p1', collectedAt: new Date().toISOString(), intervalMs: 60_000, retentionMs: 900_000, targets: [{ id: overview.targets[0]!.id, configured: true, monitoring: false, component: 'app', environment: 'live', provider: 'vercel', application: { configured: false, endpoint: null }, sources: [] }] };
  const client = stubClient({ publishOverview: vi.fn(async () => overview), projectStatus: vi.fn(async () => status), refreshProjectStatus: vi.fn() });
  const root = document.createElement('div'); document.body.append(root);
  const page = new PublishPage(root, { client, go: vi.fn() });
  await page.show('p1', null);
  expect(client.projectStatus).toHaveBeenCalledWith('p1');
  expect(client.refreshProjectStatus).not.toHaveBeenCalled();
  expect(root.querySelector('.pub-status a')?.getAttribute('href')).toBe(`#/project-status/${encodeURIComponent(overview.targets[0]!.id)}`);
  expect(root.querySelector('.pub-status')?.textContent).toContain('Monitoring paused');
  page.hide();
});

it('refreshes only the visible status badges and stops snapshot reads after leaving', async () => {
  vi.useFakeTimers();
  const now = Date.now();
  const overview = { projectId: 'p1', targets: [aTarget()] };
  const source = { kind: 'ssh' as const, state: 'ready' as const, reason: null, lastAttemptAt: new Date(now).toISOString(), lastSuccessAt: new Date(now).toISOString(), samples: [] };
  const status: ProjectStatus = { projectId: 'p1', collectedAt: new Date(now).toISOString(), intervalMs: 60_000, retentionMs: 1_800_000, targets: [{ id: overview.targets[0]!.id, configured: true, monitoring: true, component: 'app', environment: 'live', provider: 'ssh_docker', application: { configured: false, endpoint: null }, sources: [source] }] };
  let next = status;
  const client = stubClient({ publishOverview: vi.fn(async () => overview), projectStatus: vi.fn(async () => next), refreshProjectStatus: vi.fn() });
  const root = document.createElement('div'); document.body.append(root);
  const page = new PublishPage(root, { client, go: vi.fn() });
  await page.show('p1', null);
  const card = root.querySelector('.pub-card');
  expect(root.querySelector('.pub-status')?.textContent).toContain('Measurements current');
  next = { ...status, targets: [{ ...status.targets[0]!, sources: [{ ...source, state: 'stale', reason: 'connection' }] }] };
  await vi.advanceTimersByTimeAsync(15_000);
  expect(root.querySelector('.pub-status')?.textContent).toContain('Measurements need attention');
  expect(root.querySelector('.pub-card')).toBe(card);
  expect(client.publishOverview).toHaveBeenCalledOnce();
  expect(client.refreshProjectStatus).not.toHaveBeenCalled();
  page.hide(); await vi.advanceTimersByTimeAsync(60_000);
  expect(client.projectStatus).toHaveBeenCalledTimes(2);
  vi.useRealTimers();
});

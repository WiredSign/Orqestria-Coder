import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHttpServer } from '../src/http.ts';
import { handleInternalMcpRequest } from '../src/internalMcp.ts';
import type { Runtime } from '../src/runtime.ts';
import { nextScheduledAt, ScheduledTaskService } from '../src/scheduledTasks.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  for (const rt of runtimes.splice(0)) rt.close();
  // Keep fixture databases: no test cleanup destroys persisted data.
});

async function setup() {
  const dir = scratchDir();
  const rt = makeRuntime(dir);
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  let instant = new Date('2026-11-01T09:00:00.000Z');
  let enabled = true;
  const service = new ScheduledTaskService({ db: rt.db, events: rt.events, projects: rt.projects, agents: rt.agents, workflows: rt.workflows, workItems: rt.workItems, clock: () => instant, enabled: () => enabled, timeZone: 'UTC' });
  rt.scheduledTasks = service;
  const agent = (name: string) => rt.agents.create({ name, role: 'Security reviewer', provider: 'codex', preferredModel: null, fallbackModels: [] }, 'test');
  const lead = agent('Security lead'); const reviewer = agent('Independent reviewer');
  const input = { title: 'Weekly security check', description: 'Inspect dependencies and report evidence.', taskType: 'task' as const, priority: 'high' as const, workflow: 'task', leadAgentId: lead.id, reviewerAgentIds: [reviewer.id], recurrenceAmount: 1, recurrenceInterval: 'weeks' as const, startsAt: '2026-11-01T09:00:00.000Z', deadlineAmount: 2, deadlineUnit: 'days' as const, active: true, idempotencyKey: 'template-request' };
  return { rt, project, service, input, lead, reviewer, at: (value: string) => { instant = new Date(value); }, power: (value: boolean) => { enabled = value; } };
}

describe('scheduled tasks — ContentTrail recurring templates', () => {
  it('exposes a project-scoped list through the authenticated API', async () => {
    const { rt, project } = await setup();
    const server = createHttpServer(rt, { token: 'schedule-test-token' });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/${project.id}/scheduled-tasks`;
    expect((await fetch(url)).status).toBe(401);
    const response = await fetch(url, { headers: { Authorization: 'Bearer schedule-test-token' } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  });

  it('a due schedule whose failure cannot even be recorded does not throw out of the scheduler tick', async () => {
    const { project, service, input, at } = await setup();
    service.create(project.id, input, 'test');
    at('2026-11-01T09:00:01.000Z');
    const internals = service as unknown as { generate(): unknown; get(): unknown };
    vi.spyOn(internals, 'generate').mockImplementation(() => { throw new Error('stored definition no longer parses'); });
    vi.spyOn(internals, 'get').mockImplementation(() => { throw new Error('stored definition no longer parses'); });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => service.tick()).not.toThrow();
  });

  it('advertises the same feature through the internal MCP server', async () => {
    const { rt } = await setup();
    const result = await handleInternalMcpRequest(rt, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'test');
    expect((result?.result as { tools: Array<{ name: string }> }).tools.map(tool => tool.name)).toContain('manage_scheduled_tasks');
  });

  it('atomically generates a task with fixed agents, deadline, source, history and one occurrence', async () => {
    const { rt, project, service, input, lead, reviewer } = await setup();
    const schedule = service.create(project.id, input, 'test');
    expect(service.create(project.id, input, 'test').id).toBe(schedule.id);
    expect(service.tick()).toBe(1);
    expect(service.tick()).toBe(0);
    const [item] = rt.workItems.list(project.id);
    expect(item).toMatchObject({ title: input.title, description: input.description, state: 'backlog', template: 'task', allocationMode: 'manual', preferredLeadAgentId: lead.id, manualReviewerIds: [reviewer.id], dueAt: '2026-11-03T09:00:00.000Z', scheduledTaskId: schedule.id });
    expect(service.get(project.id, schedule.id)).toMatchObject({ generatedCount: 1, nextRunAt: '2026-11-08T09:00:00.000Z', lastError: null });
    expect(service.history(project.id, schedule.id)[0]).toMatchObject({ workItemId: item!.id, dueAt: item!.dueAt });
  });

  it('pause and content-only edits preserve every other template field and cadence', async () => {
    const { project, service, input } = await setup();
    const schedule = service.create(project.id, input, 'test');
    const paused = service.update(project.id, schedule.id, { active: false, expectedVersion: schedule.version }, 'test');
    expect(paused).toMatchObject({ active: false, leadAgentId: input.leadAgentId, reviewerAgentIds: input.reviewerAgentIds, priority: 'high', description: input.description, nextRunAt: input.startsAt });
    expect(service.tick()).toBe(0);
    const edited = service.update(project.id, schedule.id, { title: 'New security check', expectedVersion: paused.version }, 'test');
    expect(edited.active).toBe(false);
    expect(edited.description).toBe(input.description);
    expect(() => service.update(project.id, schedule.id, { active: true, expectedVersion: 1 }, 'test')).toThrow();
  });

  it('catches up once after downtime, then keeps the original cadence', async () => {
    const { rt, project, service, input, at } = await setup();
    const schedule = service.create(project.id, input, 'test');
    at('2027-01-01T18:40:00.000Z');
    expect(service.tick()).toBe(1);
    expect(service.tick()).toBe(0);
    expect(rt.workItems.list(project.id)).toHaveLength(1);
    expect(service.get(project.id, schedule.id).nextRunAt).toBe('2027-01-03T09:00:00.000Z');
  });

  it('manual creation on a paused template is retry-safe and preserves a future occurrence', async () => {
    const { rt, project, service, input } = await setup();
    const schedule = service.create(project.id, { ...input, active: false, startsAt: '2026-11-08T09:00:00.000Z' }, 'test');
    const first = service.runNow(project.id, schedule.id, { idempotencyKey: 'manual-1' }, 'test');
    expect(service.runNow(project.id, schedule.id, { idempotencyKey: 'manual-1' }, 'test')?.id).toBe(first?.id);
    expect(service.get(project.id, schedule.id)).toMatchObject({ active: false, nextRunAt: '2026-11-08T09:00:00.000Z', generatedCount: 1 });
    expect(rt.workItems.list(project.id)).toHaveLength(1);
    service.runNow(project.id, schedule.id, { idempotencyKey: 'manual-2' }, 'test');
    expect(rt.workItems.list(project.id)).toHaveLength(2);
  });

  it('an overdue manual run consumes the due occurrence instead of creating a second automatic task', async () => {
    const { project, service, input } = await setup();
    const schedule = service.create(project.id, input, 'test');
    service.runNow(project.id, schedule.id, { idempotencyKey: 'manual' }, 'test');
    expect(service.tick()).toBe(0);
    expect(service.get(project.id, schedule.id).generatedCount).toBe(1);
  });

  it('fails visibly when a selected agent becomes inactive and still processes other templates', async () => {
    const { rt, project, service, input, lead } = await setup();
    const schedule = service.create(project.id, input, 'test');
    rt.agents.deactivateInProject(project.id, lead.id, 'test');
    service.create(project.id, { ...input, leadAgentId: null, reviewerAgentIds: [], idempotencyKey: 'another' }, 'test');
    expect(service.tick()).toBe(1);
    expect(service.get(project.id, schedule.id)).toMatchObject({ lastError: 'generation_failed', generatedCount: 0, lastGeneratedAt: null, nextRunAt: '2026-11-08T09:00:00.000Z' });
    expect(service.update(project.id, schedule.id, { active: false, expectedVersion: 2 }, 'test').active).toBe(false);
  });

  it('rolls back task, events and occurrence if assignment fails mid-generation', async () => {
    const { rt, project, service, input } = await setup();
    const schedule = service.create(project.id, input, 'test');
    const update = vi.spyOn(rt.workItems, 'update').mockImplementation(() => { throw new Error('injected failure'); });
    expect(() => service.runNow(project.id, schedule.id, { idempotencyKey: 'manual' }, 'test')).toThrow('injected failure');
    expect(rt.workItems.list(project.id)).toEqual([]);
    expect(service.get(project.id, schedule.id)).toMatchObject({ generatedCount: 0, version: 1, nextRunAt: input.startsAt });
    expect(rt.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'work_item.created'").get()).toMatchObject({ n: 0 });
    update.mockRestore();
    expect(service.runNow(project.id, schedule.id, { idempotencyKey: 'manual' }, 'test')).not.toBeNull();
  });

  it('rejects invalid intervals, unknown fields, bad assignments, conflicting creation keys and wrong project access', async () => {
    const { project, service, input, lead } = await setup();
    for (const patch of [{ recurrenceAmount: 0 }, { recurrenceAmount: 1.5 }, { startsAt: 'tomorrow' }, { recurrenceInterval: 'minutes' }, { reviewerAgentIds: [lead.id] }, { leadAgentId: null }, { leadAgentId: 'missing' }, { runShell: 'anything' }]) {
      expect(() => service.create(project.id, { ...input, ...patch }, 'test')).toThrow();
    }
    const schedule = service.create(project.id, input, 'test');
    expect(() => service.create(project.id, { ...input, title: 'Different' }, 'test')).toThrow();
    expect(() => service.get('another-project', schedule.id)).toThrow();
    expect(() => service.update(project.id, schedule.id, { expectedVersion: 1, nextRunAt: '2020-01-01' }, 'test')).toThrow();
    expect(() => service.history(project.id, schedule.id, 100000)).toThrow();
  });

  it('power-off and archived projects suppress automatic generation; archive retains history', async () => {
    const { rt, project, service, input, power } = await setup();
    const schedule = service.create(project.id, input, 'test');
    power(false); expect(service.tick()).toBe(0);
    power(true); expect(service.tick()).toBe(1);
    const current = service.get(project.id, schedule.id);
    service.archive(project.id, schedule.id, { expectedVersion: current.version }, 'test');
    expect(service.list(project.id)).toEqual([]);
    expect(service.list(project.id, true)).toHaveLength(1);
    expect(service.history(project.id, schedule.id)).toHaveLength(1);
    expect(() => service.runNow(project.id, schedule.id, { idempotencyKey: 'new' }, 'test')).toThrow();
    service.create(project.id, { ...input, idempotencyKey: 'other' }, 'test');
    rt.db.prepare("UPDATE projects SET status = 'archived' WHERE id = ?").run(project.id);
    expect(service.tick()).toBe(0);
  });

  it('serves create, pause, run and history through the same strict MCP service', async () => {
    const { rt, project, input } = await setup();
    const call = (args: Record<string, unknown>) => handleInternalMcpRequest(rt, { id: 1, method: 'tools/call', params: { name: 'manage_scheduled_tasks', arguments: { projectId: project.id, ...args } } }, 'mcp:test')?.result as { isError?: boolean; structuredContent: Record<string, unknown> };
    const created = call({ action: 'create', input });
    expect(created.isError).toBeUndefined();
    const id = created.structuredContent.id;
    expect(call({ action: 'update', id, input: { active: false, expectedVersion: 1 } }).isError).toBeUndefined();
    expect(call({ action: 'run_now', id, input: { idempotencyKey: 'manual' } }).isError).toBeUndefined();
    expect(call({ action: 'history', id }).structuredContent).toHaveLength(1);
    expect(call({ action: 'run_now', id, input: {} }).isError).toBe(true);
    expect(call({ action: 'list', unexpected: true }).isError).toBe(true);
  });

  it('shares template and task identity across HTTP and MCP retries without creating agents', async () => {
    const { rt, project, service, input } = await setup();
    const agentIds = rt.agents.list().map(agent => agent.id);
    const server = createHttpServer(rt, { token: 'schedule-test-token' });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/${project.id}/scheduled-tasks`;
    const post = (path: string, body: { idempotencyKey: string }) => fetch(url + path, {
      method: 'POST', headers: { Authorization: 'Bearer schedule-test-token', 'Content-Type': 'application/json', 'Idempotency-Key': body.idempotencyKey }, body: JSON.stringify(body),
    });
    const call = (args: Record<string, unknown>) => handleInternalMcpRequest(rt, { id: 1, method: 'tools/call', params: { name: 'manage_scheduled_tasks', arguments: { projectId: project.id, ...args } } }, 'mcp:test')?.result as { isError?: boolean; structuredContent: { id: string } };

    const created = await post('', input);
    expect(created.status).toBe(201);
    const template = await created.json() as { id: string };
    const retriedTemplate = call({ action: 'create', input });
    expect(retriedTemplate.isError).toBeUndefined();
    expect(retriedTemplate.structuredContent.id).toBe(template.id);
    expect(service.list(project.id)).toHaveLength(1);

    const runInput = { idempotencyKey: 'shared-generation-request' };
    const generated = call({ action: 'run_now', id: template.id, input: runInput });
    expect(generated.isError).toBeUndefined();
    const retriedTask = await post(`/${template.id}/run-now`, runInput);
    expect(retriedTask.status).toBe(201);
    expect(await retriedTask.json()).toMatchObject({ id: generated.structuredContent.id });
    expect(service.tick()).toBe(0);
    expect(service.history(project.id, template.id)).toHaveLength(1);
    expect(rt.workItems.list(project.id)).toHaveLength(1);
    expect(rt.agents.list().map(agent => agent.id)).toEqual(agentIds);
  });

  it('starts one polling loop and retains occurrence identity across stop and restart', async () => {
    const { rt, project, service, input, at } = await setup();
    const schedule = service.create(project.id, input, 'test');
    vi.useFakeTimers();
    const timersBefore = vi.getTimerCount();
    try {
      service.start();
      service.start();
      expect(vi.getTimerCount()).toBe(timersBefore + 1);
      expect(rt.workItems.list(project.id)).toHaveLength(1);
      at('2026-11-08T09:00:00.000Z');
      vi.advanceTimersByTime(60_000);
      expect(rt.workItems.list(project.id)).toHaveLength(2);
      service.stop();
      expect(vi.getTimerCount()).toBe(timersBefore);
      at('2026-11-15T09:00:00.000Z');
      vi.advanceTimersByTime(60_000);
      expect(rt.workItems.list(project.id)).toHaveLength(2);
      service.start();
      service.start();
      expect(service.history(project.id, schedule.id)).toHaveLength(3);
      expect(rt.workItems.list(project.id)).toHaveLength(3);
    } finally { service.stop(); }
  });

  it('accepts four independent reviewers, matching existing task allocation', async () => {
    const { rt, project, service, input } = await setup();
    const reviewers = [input.reviewerAgentIds[0]!, ...Array.from({ length: 3 }, (_, i) => rt.agents.create({ name: `Reviewer ${i}`, role: 'Reviewer', provider: 'codex', preferredModel: null, fallbackModels: [] }, 'test').id)];
    const schedule = service.create(project.id, { ...input, reviewerAgentIds: reviewers }, 'test');
    service.tick();
    expect(rt.workItems.get(service.history(project.id, schedule.id)[0]!.workItemId).manualReviewerIds).toEqual(reviewers);
  });

  it('direct MCP cannot mutate while power is off, but list still works', async () => {
    const { rt, project, input } = await setup();
    await rt.power.set(false);
    const call = (args: Record<string, unknown>) => handleInternalMcpRequest(rt, { id: 1, method: 'tools/call', params: { name: 'manage_scheduled_tasks', arguments: { projectId: project.id, ...args } } }, 'test')?.result as { isError?: boolean };
    expect(call({ action: 'create', input }).isError).toBe(true);
    expect(call({ action: 'list' }).isError).toBeUndefined();
    expect(rt.scheduledTasks.list(project.id)).toEqual([]);
  });
});

describe('anchored recurrence arithmetic', () => {
  it('clamps January 31 to February then returns to March 31, including leap years', () => {
    const definition = { startsAt: '2028-01-31T09:30:00.000Z', recurrenceAmount: 1, recurrenceInterval: 'months' as const };
    expect(nextScheduledAt(definition, new Date('2028-01-31T09:30:00Z'), 'UTC')).toBe('2028-02-29T09:30:00.000Z');
    expect(nextScheduledAt(definition, new Date('2028-02-29T09:30:00Z'), 'UTC')).toBe('2028-03-31T09:30:00.000Z');
  });
  it('uses exact intervals for hours and efficiently advances a very old hourly schedule', () => {
    expect(nextScheduledAt({ startsAt: '2000-01-01T08:30:00Z', recurrenceAmount: 2, recurrenceInterval: 'hours' }, new Date('2026-11-01T09:00:00Z'), 'Europe/Budapest')).toBe('2026-11-01T10:30:00.000Z');
    expect(nextScheduledAt({ startsAt: '2026-03-28T22:00:00Z', recurrenceAmount: 1, recurrenceInterval: 'hours' }, new Date('2026-03-29T00:30:00Z'), 'Europe/Budapest')).toBe('2026-03-29T01:00:00.000Z');
  });
  it('keeps the wall-clock time of days, weeks and months across daylight saving changes', () => {
    const zone = 'Europe/Budapest';
    // 09:00 CET is 08:00Z in winter, 09:00 CEST is 07:00Z in summer (changes 2026-03-29 and 2026-10-25).
    const daily = { startsAt: '2026-03-27T08:00:00Z', recurrenceAmount: 1, recurrenceInterval: 'days' as const };
    expect(nextScheduledAt(daily, new Date('2026-03-28T08:00:00Z'), zone)).toBe('2026-03-29T07:00:00.000Z');
    expect(nextScheduledAt(daily, new Date('2026-03-29T07:00:00Z'), zone)).toBe('2026-03-30T07:00:00.000Z');
    expect(nextScheduledAt(daily, new Date('2026-10-24T07:00:00Z'), zone)).toBe('2026-10-25T08:00:00.000Z');
    expect(nextScheduledAt(daily, new Date('2027-01-10T12:00:00Z'), zone)).toBe('2027-01-11T08:00:00.000Z');
    const weekly = { startsAt: '2026-03-01T08:00:00Z', recurrenceAmount: 1, recurrenceInterval: 'weeks' as const };
    expect(nextScheduledAt(weekly, new Date('2026-03-22T08:00:00Z'), zone)).toBe('2026-03-29T07:00:00.000Z');
    expect(nextScheduledAt(weekly, new Date('2026-10-18T07:00:00Z'), zone)).toBe('2026-10-25T08:00:00.000Z');
    // Monthly on the 31st at 00:30 local: the UTC instant is the previous day, the local day must stay the 31st.
    const monthly = { startsAt: '2026-01-30T23:30:00Z', recurrenceAmount: 1, recurrenceInterval: 'months' as const };
    expect(nextScheduledAt(monthly, new Date('2026-01-30T23:30:00Z'), zone)).toBe('2026-02-27T23:30:00.000Z');
    expect(nextScheduledAt(monthly, new Date('2026-02-27T23:30:00Z'), zone)).toBe('2026-03-30T22:30:00.000Z');
    expect(nextScheduledAt(monthly, new Date('2026-10-01T00:00:00Z'), zone)).toBe('2026-10-30T23:30:00.000Z');
    expect(nextScheduledAt(monthly, new Date('2026-10-30T23:30:00Z'), zone)).toBe('2026-11-29T23:30:00.000Z');
  });
  it('moves an hour that the spring change skips forward by the gap, as a wall clock would', () => {
    // 02:30 does not exist in Budapest on 2026-03-29; it runs at 03:30 CEST (01:30Z), then 02:30 CEST again.
    const daily = { startsAt: '2026-03-28T01:30:00Z', recurrenceAmount: 1, recurrenceInterval: 'days' as const };
    expect(nextScheduledAt(daily, new Date('2026-03-28T01:30:00Z'), 'Europe/Budapest')).toBe('2026-03-29T01:30:00.000Z');
    expect(nextScheduledAt(daily, new Date('2026-03-29T01:30:00Z'), 'Europe/Budapest')).toBe('2026-03-30T00:30:00.000Z');
    // 02:30 happens twice on 2026-10-25: the first one (CEST, 00:30Z) runs.
    expect(nextScheduledAt(daily, new Date('2026-10-24T01:00:00Z'), 'Europe/Budapest')).toBe('2026-10-25T00:30:00.000Z');
  });
  it('leaves zones without daylight saving on fixed steps', () => {
    for (const zone of ['UTC', 'Asia/Tokyo']) {
      expect(nextScheduledAt({ startsAt: '2026-03-28T08:00:00Z', recurrenceAmount: 1, recurrenceInterval: 'days' }, new Date('2026-03-28T08:00:00Z'), zone)).toBe('2026-03-29T08:00:00.000Z');
      expect(nextScheduledAt({ startsAt: '2026-03-01T08:00:00Z', recurrenceAmount: 2, recurrenceInterval: 'weeks' }, new Date('2026-10-20T00:00:00Z'), zone)).toBe('2026-10-25T08:00:00.000Z');
    }
    expect(nextScheduledAt({ startsAt: '2026-01-31T03:00:00Z', recurrenceAmount: 1, recurrenceInterval: 'months' }, new Date('2026-01-31T03:00:00Z'), 'Asia/Tokyo')).toBe('2026-02-28T03:00:00.000Z');
  });
});

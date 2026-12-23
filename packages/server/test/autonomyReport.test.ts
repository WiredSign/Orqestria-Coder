/** scripts/autonomy.ts: the share of completed runs nobody had to resume. */
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { autonomyWeeks } from '../../../scripts/autonomy.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let rt: Runtime, dir: string;
afterEach(() => { rt.close(); cleanup(dir); });

it('counts by start week, and a run anyone but Orqestria resumed as attended', async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  const project = await rt.projects.register({ name: 'Bakery', repoPath: await makeRepo(dir) }, 'test');
  const run = (day: string, state: string, resumedBy: string[], hours: number) => {
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Order list', acceptance: ['Orders are listed'] }, 'test');
    const id = randomUUID(), start = `${day}T08:00:00.000Z`, end = new Date(Date.parse(start) + hours * 3_600_000).toISOString();
    rt.db.prepare("INSERT INTO runs (id, project_id, work_item_id, template, phases, state, created_at, updated_at) VALUES (?, ?, ?, 'dynamic', '[]', ?, ?, ?)").run(id, project.id, item.id, state, start, end);
    const event = (type: string, actor: string) => rt.db.prepare('INSERT INTO events (project_id, type, payload, payload_hash, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(project.id, type, JSON.stringify({ runId: id }), 'test', actor, end);
    for (const actor of resumedBy) { event('run.blocked', 'orchestrator'); event('run.resumed', actor); }
    if (state === 'completed') event('run.completed', 'orchestrator');
  };
  run('2026-12-07', 'completed', ['telegram'], 5); // a Monday
  run('2026-12-13', 'completed', ['scheduler', 'orchestrator'], 1); // the Sunday of the same week
  run('2026-12-14', 'completed', [], 2);
  run('2026-12-15', 'blocked', ['user'], 2);
  expect(autonomyWeeks(rt.db as never, 3, Date.parse('2026-12-20T00:00:00Z'))).toEqual([
    { week: '2026-12-07', completed: 2, unattended: 1, blocks: 3, medianHours: 5 },
    { week: '2026-12-14', completed: 1, unattended: 1, blocks: 0, medianHours: 2 },
  ]);
});

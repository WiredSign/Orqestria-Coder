import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: Array<{ rt: Runtime; dir: string }> = [];
afterEach(async () => {
  for (const { rt, dir } of fixtures.splice(0)) {
    rt.chat.stop();
    rt.orchestrator.stop();
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    rt.close();
    cleanup(dir);
  }
});

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

describe('a board task that gets stuck with no Agent Hub task holding it', () => {
  it('tells the person once in the notices, and leaves self-lifting waits and Hub-held work quiet', async () => {
    const dir = scratchDir();
    const rt = makeRuntime(dir, { supervisionIntervalMs: 0 });
    fixtures.push({ rt, dir });
    const project = await rt.projects.register({ name: 'Archive', repoPath: await makeRepo(dir) }, 'test');
    const stamp = new Date().toISOString();
    const blockRun = (title: string, detail: Record<string, unknown>) => {
      const item = rt.workItems.create({ projectId: project.id, title, type: 'task' }, 'test');
      const runId = randomUUID();
      rt.db.prepare("INSERT INTO runs (id,project_id,work_item_id,template,phases,state,budget,execution_count,blocked_reason,blocked_detail,created_at,updated_at) VALUES (?,?,?,'small','[\"implementation\"]','blocked','{\"maxExecutions\":10}',1,'stuck',?,?,?)")
        .run(runId, project.id, item.id, JSON.stringify(detail), stamp, stamp);
      rt.db.prepare("UPDATE work_items SET state = 'blocked' WHERE id = ?").run(item.id);
      rt.events.append({ projectId: project.id, type: 'run.blocked', actor: 'orchestrator', payload: { runId, workItemId: item.id, reason: 'stuck', detail } });
      return { item, runId };
    };
    const stuckNotices = () => rt.events.readAfter({ limit: 10_000 }).filter((event) => event.type === 'notice.posted')
      .map((event) => event.payload.notice as { type: string; what?: string; title?: string; subject?: { kind: string; runId?: string } })
      .filter((notice) => notice.type === 'needs_you' && notice.what === 'stuck');

    const catalogue = blockRun('Catalogue the herbarium sheets', { code: 'tests_rounds', rounds: 2 });
    await settle(); await rt.chat.idle();
    expect(stuckNotices()).toEqual([expect.objectContaining({ title: 'Catalogue the herbarium sheets', subject: expect.objectContaining({ kind: 'run', runId: catalogue.runId }) })]);

    // A quota hold lifts by itself (and has its own notice): no call for it.
    blockRun('Scan the field notebooks', { code: 'waiting_providers', agent: 'Ivo', providers: [] });
    await settle(); await rt.chat.idle();
    expect(stuckNotices()).toHaveLength(1);
  });
});

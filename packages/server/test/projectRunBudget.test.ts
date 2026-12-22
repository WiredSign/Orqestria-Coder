import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, transaction } from '../src/db.ts';
import { newLeadBudget, reserveLeadExecution, taskBudget } from '../src/projectLeadResources.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: Array<{ rt: Runtime; dir: string }> = [];
afterEach(async () => {
  for (const { rt, dir } of fixtures.splice(0)) { await rt.chat.idle(); rt.close(); cleanup(dir); }
});

async function setup(budget = 10) {
  const dir = scratchDir(), rt = makeRuntime(dir);
  fixtures.push({ rt, dir });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const owner = rt.agents.create({ name: 'Data steward', role: 'Data processing', provider: 'codex' }, 'test');
  rt.projectLead.update(project.id, { agentId: owner.id, autonomy: 'autonomous', expectedRevision: 0, instructions: '' }, 'person');
  rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Validate an import', committed: true }, 'test');
  const run = rt.projectRun.start(project.id, { budget, deadline: new Date(Date.now() + 3_600_000).toISOString() }, 'person');
  const task = (limit = 40, runId: string | undefined = run.id, projectId = project.id) => {
    const id = randomUUID(), conversation = randomUUID(), at = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id,project_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(conversation, projectId, 'Import', 'test', at, at);
    rt.db.prepare("INSERT INTO chat_tasks (id,conversation_id,project_id,title,status,settings,created_at,updated_at) VALUES (?,?,?,'Validate records','running',?,?,?)")
      .run(id, conversation, projectId, JSON.stringify({ leadBudget: newLeadBudget(limit), leadScope: { title: 'Import' }, ...(runId ? { projectRunId: runId } : {}) }), at, at);
    return id;
  };
  return { rt, dir, owner, project, run, task };
}

describe('the project allowance at dispatch', () => {
  it('admits only ten invocations from a forty-invocation slice with ten project seats', async () => {
    const { rt, project, task } = await setup(); const id = task();
    for (let n = 0; n < 10; n++) expect(reserveLeadExecution(rt.db, id, `import-${n}`)).toBe('reserved');
    expect(reserveLeadExecution(rt.db, id, 'eleventh')).toBe('exhausted');
    expect(taskBudget(rt.db, id)?.spent).toBe(10);
    expect(rt.projectRun.get(project.id)?.spent).toBe(10);
  });

  it('keeps the final project seat for verification instead of admitting more work', async () => {
    const { rt, project, task } = await setup(2); const id = task();
    expect(reserveLeadExecution(rt.db, id, 'build', 1)).toBe('reserved');
    expect(reserveLeadExecution(rt.db, id, 'more-build', 1)).toBe('exhausted');
    expect(reserveLeadExecution(rt.db, id, 'verify')).toBe('reserved');
    expect(rt.projectRun.get(project.id)?.spent).toBe(2);
  });

  it('shares the last seat across slices and database connections and keeps uncertain receipts on reopen', async () => {
    const { rt, project, task } = await setup(1); const first = task(), second = task();
    const file = (rt.db.prepare('PRAGMA database_list').get() as { file: string }).file;
    const other = openDatabase(file);
    try {
      const invoke = promisify(execFile);
      const script = `
        import { openDatabase, transaction } from ${JSON.stringify(new URL('../src/db.ts', import.meta.url).href)};
        import { reserveLeadExecution } from ${JSON.stringify(new URL('../src/projectLeadResources.ts', import.meta.url).href)};
        const [file, task] = process.argv.slice(1);
        const db = openDatabase(file);
        const result = transaction(db, () => {
          const result = reserveLeadExecution(db, task, 'uncertain-import');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
          return result;
        });
        process.stdout.write(result);
        db.close();
      `;
      const results = await Promise.all([first, second].map(id => invoke(process.execPath, ['--input-type=module', '--eval', script, file, id])));
      expect(results.map(r => r.stdout).sort()).toEqual(['exhausted', 'reserved']);
      const winner = results[0]!.stdout === 'reserved' ? first : second;
      const loser = winner === first ? second : first;
      expect(reserveLeadExecution(other, winner, 'uncertain-import')).toBe('duplicate');
      expect(taskBudget(other, loser)?.spent).toBe(0);
      expect(rt.projectRun.get(project.id)?.spent).toBe(1);
    } finally { other.close(); }
  });

  it('rolls project and task receipts back together if the dispatch transaction cannot commit', async () => {
    const { rt, project, task } = await setup(); const id = task();
    expect(() => transaction(rt.db, () => {
      expect(reserveLeadExecution(rt.db, id, 'aborted-intent')).toBe('reserved');
      throw new Error('dispatch write failed');
    })).toThrow('dispatch write failed');
    expect(rt.projectRun.get(project.id)?.spent).toBe(0);
    expect(taskBudget(rt.db, id)?.spent).toBe(0);
    expect(reserveLeadExecution(rt.db, id, 'aborted-intent')).toBe('reserved');
    expect(rt.projectRun.get(project.id)?.spent).toBe(1);
  });

  it.each(['stopped', 'deadline', 'replaced'] as const)('refuses a slice whose project mandate is %s', async reason => {
    const { rt, project, task } = await setup(); const id = task();
    if (reason === 'deadline') rt.db.prepare("UPDATE projects SET settings=json_set(settings,'$.projectRun.deadline','2000-01-01T00:00:00Z') WHERE id=?").run(project.id);
    else {
      rt.projectRun.stop(project.id, 'person', 'person');
      if (reason === 'replaced') rt.projectRun.start(project.id, { budget: 50, deadline: new Date(Date.now() + 3_600_000).toISOString() }, 'person');
    }
    expect(reserveLeadExecution(rt.db, id, 'late')).toBe('exhausted');
    expect(taskBudget(rt.db, id)?.spent).toBe(0);
    expect(rt.projectRun.get(project.id)?.spent).toBe(0);
  });

  it('does not spend this project run for an unrelated task or project', async () => {
    const { rt, dir, owner, project, task } = await setup();
    const other = await rt.projects.register({ repoPath: await makeRepo(dir, 'other-repo') }, 'test');
    rt.projectLead.update(other.id, { agentId: owner.id, autonomy: 'autonomous', expectedRevision: 0, instructions: '' }, 'person');
    rt.roadmap.createItem({ projectId: other.id, parentId: null, title: 'Review contract terms', committed: true }, 'test');
    const otherRun = rt.projectRun.start(other.id, { budget: 1, deadline: new Date(Date.now() + 3_600_000).toISOString() }, 'person');
    expect(reserveLeadExecution(rt.db, task(40, ''), 'manual-work')).toBe('reserved');
    expect(reserveLeadExecution(rt.db, task(40, otherRun.id, other.id), 'other-project')).toBe('reserved');
    expect(rt.projectRun.get(project.id)?.spent).toBe(0);
    expect(rt.projectRun.get(other.id)?.spent).toBe(1);
  });

  it('adopts previously open work once without refunding settled legacy charges', async () => {
    const { rt, project, task } = await setup(10); const closed = task(), open = task();
    rt.db.prepare("UPDATE projects SET settings=json_remove(json_set(settings,'$.projectRun.spent',4),'$.projectRun.accountingVersion') WHERE id=?").run(project.id);
    rt.db.prepare("UPDATE chat_tasks SET settings=json_set(settings,'$.projectRunCharged',json('true'),'$.leadBudget.spent',3,'$.leadBudget.dispatchIds',json('[\"old-a\",\"old-b\",\"old-c\"]')) WHERE id=?").run(closed);
    rt.db.prepare("UPDATE chat_tasks SET settings=json_set(settings,'$.leadBudget.spent',2,'$.leadBudget.dispatchIds',json('[\"open-a\",\"open-b\"]')) WHERE id=?").run(open);
    expect(reserveLeadExecution(rt.db, open, 'new')).toBe('reserved');
    expect(rt.projectRun.get(project.id)?.spent).toBe(7);
    expect(reserveLeadExecution(rt.db, open, 'new')).toBe('duplicate');
    expect(rt.projectRun.get(project.id)?.spent).toBe(7);
  });

  it('cannot refill the project allowance by granting a task more invocations', async () => {
    const { rt, project, task } = await setup(1); const id = task(1);
    expect(reserveLeadExecution(rt.db, id, 'one')).toBe('reserved');
    rt.db.prepare("UPDATE chat_tasks SET settings=json_set(settings,'$.leadBudget.granted',10) WHERE id=?").run(id);
    expect(reserveLeadExecution(rt.db, id, 'two')).toBe('exhausted');
    expect(rt.projectRun.get(project.id)?.spent).toBe(1);
  });
  it('protects another open slice’s final business check from new planning', async () => {
    const { rt, project, task } = await setup(1); const pending = task(), next = task();
    const root = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Verify imported contracts' }, 'test');
    rt.db.prepare("UPDATE chat_tasks SET settings=json_set(settings,'$.dynamicRootItemId',?) WHERE id=?").run(root.id, pending);
    expect(reserveLeadExecution(rt.db, next, 'new-plan')).toBe('exhausted');
    expect(reserveLeadExecution(rt.db, pending, 'business-check')).toBe('reserved');
    expect(rt.projectRun.get(project.id)?.spent).toBe(1);
  });

  it.each(['missing-task-ledger', 'unknown-project-version', 'negative-spent'])('fails closed for %s', async corruption => {
    const { rt, project, task } = await setup(); const id = task();
    if (corruption === 'missing-task-ledger') rt.db.prepare("UPDATE chat_tasks SET settings=json_remove(settings,'$.leadBudget') WHERE id=?").run(id);
    else rt.db.prepare("UPDATE projects SET settings=json_set(settings,?,?) WHERE id=?")
      .run(corruption === 'negative-spent' ? '$.projectRun.spent' : '$.projectRun.accountingVersion', corruption === 'negative-spent' ? -1 : 2, project.id);
    expect(() => reserveLeadExecution(rt.db, id, 'unsafe')).toThrow(expect.objectContaining({ code: 'conflict' }));
  });

});

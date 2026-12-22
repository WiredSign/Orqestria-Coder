import { afterEach, describe, expect, it } from 'vitest';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

async function setup() {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, { defaultsProtocol: 'product' });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir, 'ledger') }, 't');
  return { rt, projectId: project.id };
}

function createdPayload(rt: Runtime, id: string): Record<string, unknown> | undefined {
  return rt.events.readAfter({ limit: 1000 }).filter((event) => event.type === 'work_item.created').map((event) => event.payload as Record<string, unknown>)
    .find((payload) => (payload.workItem as { id: string }).id === id);
}

describe('Dynamic as the type default', () => {
  it('gives a bug with observable acceptance the Dynamic workflow', async () => {
    const { rt, projectId } = await setup();
    const item = rt.workItems.create({ projectId, type: 'bug', title: 'Migration drops rows', acceptance: ['Row counts match before and after the migration'] }, 'u');
    expect(item.template).toBe('dynamic');
    expect(createdPayload(rt, item.id)?.defaultSkipped).toBeUndefined();
  });

  it('gives a type-default task without acceptance its classic workflow and says why', async () => {
    const { rt, projectId } = await setup();
    const item = rt.workItems.create({ projectId, type: 'task', title: 'Monthly ledger export' }, 'u');
    expect(item.template).toBe('task');
    expect(createdPayload(rt, item.id)?.defaultSkipped).toBe('no_acceptance');
  });

  it('gives a subtask under a task the Small task workflow', async () => {
    const { rt, projectId } = await setup();
    const parent = rt.workItems.create({ projectId, type: 'task', title: 'Ledger export', acceptance: ['The export lists every entry'] }, 'u');
    const child = rt.workItems.create({ projectId, type: 'subtask', parentId: parent.id, title: 'CSV header', acceptance: ['The header names every column'] }, 'u');
    expect(child.template).toBe('small');
    expect(createdPayload(rt, child.id)?.defaultSkipped).toBe('parent_shape');
  });

  it('keeps Dynamic for a task under a top-level epic', async () => {
    const { rt, projectId } = await setup();
    const epic = rt.workItems.create({ projectId, type: 'epic', title: 'Ledger' }, 'u');
    const child = rt.workItems.create({ projectId, type: 'task', parentId: epic.id, title: 'Export', acceptance: ['The export lists every entry'] }, 'u');
    expect(child.template).toBe('dynamic');
  });

  it('never changes a workflow a person named', async () => {
    const { rt, projectId } = await setup();
    rt.agents.create({ name: 'Builder', role: 'Developer', provider: 'claude-code', preferredModel: null, fallbackModels: [] }, 'u');
    const item = rt.workItems.create({ projectId, type: 'task', title: 'Export', template: 'dynamic' }, 'u');
    expect(item.template).toBe('dynamic');
    await expect(rt.orchestrator.start(item.id, 'u')).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('decides a type default again at start: criteria a person removed later give the classic workflow, not an error', async () => {
    const { rt, projectId } = await setup();
    rt.agents.create({ name: 'Builder', role: 'Developer', provider: 'claude-code', preferredModel: null, fallbackModels: [] }, 'u');
    const item = rt.workItems.create({ projectId, type: 'bug', title: 'Totals drift', acceptance: ['Totals match the ledger'] }, 'u');
    expect(item.template).toBe('dynamic');
    rt.workItems.update(item.id, { acceptance: [] }, 'person');
    const run = await rt.orchestrator.start(item.id, 'u');
    expect(run.template).toBe('bug');
    expect(rt.workItems.get(item.id).template).toBe('bug');
  });

  it('decides a type default again at start: criteria added later give Dynamic', async () => {
    const { rt, projectId } = await setup();
    const item = rt.workItems.create({ projectId, type: 'task', title: 'Monthly export' }, 'u');
    expect(item.template).toBe('task');
    rt.workItems.update(item.id, { acceptance: ['The export lists every entry'] }, 'person');
    expect(rt.workItems.redecideDefaultTemplate(item.id, 'u').item.template).toBe('dynamic');
  });

  it('keeps a workflow a person picked later, whatever the criteria', async () => {
    const { rt, projectId } = await setup();
    const item = rt.workItems.create({ projectId, type: 'task', title: 'Monthly export', acceptance: ['The export lists every entry'] }, 'u');
    rt.workItems.update(item.id, { template: 'task' }, 'person');
    expect(rt.workItems.redecideDefaultTemplate(item.id, 'u').item.template).toBe('task');
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import { computeProgress } from '../src/roadmap/progress.ts';
import type { ChatTask } from '../src/chatTasks.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';
let dir: string;
let rt: Runtime;
const fence = (name: string, value: unknown) => `\n\`\`\`${name}\n${JSON.stringify(value)}\n\`\`\``;
afterEach(async () => { rt?.close(); await rt?.chat.idle(); if (dir) cleanup(dir); });
async function setup(options: { origin?: boolean; spec?: boolean; autonomy?: 'auto' | 'autonomous'; two?: boolean; lead?: boolean; idea?: string; description?: string } = {}) {
  dir = scratchDir();
  let parentId = '';
  const ideas = () => fence('orqestria-roadmap', [{ title: options.idea ?? 'Client notes', parentId, description: 'Save a note for each client', reason: 'Requested' }, ...(options.two ? [{ title: 'Client exports', parentId }] : [])]);
  const backend = new ScriptedBackend({ script: async (request: ExecutionRequest) => {
    if (request.prompt.includes('Now write the specification')) return { answer: `Ready.${fence('orqestria-task-spec', { title: 'Client notes', description: options.description ?? 'Save notes', acceptance: ['A client note persists'], lead: { agent: 'Leo' }, reviewers: [], roadmapItemIds: [parentId], subtasks: [], askBeforeStart: false, askBeforeMerge: true, reason: '', roadmapApprovalIds: [], roadmapMessageIds: ['forged-by-model'] })}${options.spec ? ideas() : ''}` };
    return { answer: `I can build it.${fence('orqestria-task', { title: 'Client notes', summary: 'Build client notes', consult: [] })}${options.origin === false ? '' : ideas()}` };
  } });
  rt = makeRuntime(dir, {}, { backend });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Clients' }, 'test');
  const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
  if (options.lead) rt.projectLead.update(project.id, { agentId: leo.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'person');
  const parent = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Clients', committed: true }, 'test');
  parentId = parent.id;
  const sent = await rt.chat.send(project.id, { message: 'Build client notes' }, 'person');
  await rt.chat.idle();
  const taskId = rt.chat.tasks.list(sent.conversation.id)[0]!.id;
  if (rt.chat.tasks.get(taskId).status === 'choosing') rt.chat.choose(taskId, options.autonomy ?? 'auto', 'person');
  for (let i = 0; i < 100; i++) {
    await rt.chat.idle();
    if (!['consulting', 'specifying'].includes(rt.chat.tasks.get(taskId).status)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return { project, parent, taskId, task: rt.chat.tasks.get(taskId) };
}
function choices(task: ChatTask): string[] { return task.question?.kind === 'start' ? task.question.roadmap?.proposals.map((proposal) => proposal.id) ?? [] : []; }
function version(taskId: string) { const question = rt.chat.tasks.get(taskId).question; return question?.kind === 'start' ? question.roadmap?.expectedVersion : undefined; }
describe('joint task and Roadmap approval', () => {
  it('waits for explicit approval even in autonomous mode and changes no plan before it', async () => {
    const { project, task } = await setup({ autonomy: 'autonomous' });
    expect(task.status).toBe('awaiting_start');
    expect(rt.db.prepare('SELECT count(*) AS n FROM runs').get()).toMatchObject({ n: 0 });
    expect(task.question).toMatchObject({ kind: 'start', roadmap: { proposals: [{ path: 'Clients › Client notes' }] } });
    expect(rt.roadmap.items(project.id).map((item) => item.title)).toEqual(['Clients']);
  });
  it('lets an autonomous project lead file a Roadmap entry within its authority and start', async () => {
    // ugyfelkapu-letolto: a design slice the person had already approved waited for a start because it named a Roadmap entry.
    const { project, task } = await setup({ lead: true });
    expect(task.autonomy).toBe('autonomous');
    expect(task.status).not.toBe('awaiting_start');
    expect(rt.roadmap.items(project.id).map((item) => item.title)).toEqual(['Clients', 'Client notes']);
  });
  it('starts an autonomous lead\'s work whose description only states a safety rule about data', async () => {
    // Orqestria Finance: the spec's constraint "no data deletion; a database reset needs a person's approval" read as
    // the work touching live data, so an Autonomous start waited for the person. The entries and the title decide it.
    const { project, task } = await setup({ lead: true, description: 'Save notes.\n\n## Constraints\n- A new migration is additive only; deleting or resetting the database needs explicit human approval.' });
    expect(task.status).not.toBe('awaiting_start');
    expect(rt.roadmap.items(project.id).map((item) => item.title)).toEqual(['Clients', 'Client notes']);
  });
  it('still asks the person when the entry is the owner’s call, even with an autonomous project lead', async () => {
    const { project, task } = await setup({ lead: true, idea: 'Change the pricing for client notes' });
    expect(task.status).toBe('awaiting_start');
    expect(rt.roadmap.items(project.id).map((item) => item.title)).toEqual(['Clients']);
  });
  it('accepts and links checked proposals, retaining existing links and surviving duplicate approval', async () => {
    const { project, parent, taskId, task } = await setup({ two: true });
    const selected = choices(task).slice(0, 1);
    expect(selected).toHaveLength(1);
    expect(rt.chat.answer(taskId, 'yes', 'person', { roadmapVersion: version(taskId), roadmapProposalIds: selected }).status).toBe('running');
    const note = rt.roadmap.items(project.id).find((item) => item.title === 'Client notes')!;
    expect(note).toMatchObject({ parentId: parent.id, committed: true });
    const progress = computeProgress({ items: rt.roadmap.items(project.id), criteria: rt.roadmap.criteria(project.id), checks: [], verifications: [], links: rt.roadmap.links(project.id) });
    expect(progress.items[note.id]).toEqual({ percent: null, count: 0, verified: 0, chip: 'unassessed' });
    expect(rt.roadmap.items(project.id).some((item) => item.title === 'Client exports')).toBe(false);
    expect(rt.roadmap.links(project.id).map((link) => [link.itemId, link.workItemId])).toEqual(expect.arrayContaining([[parent.id, task.workItemIds[0]], [note.id, task.workItemIds[0]]]));
    expect(rt.chat.answer(taskId, 'yes', 'person', { roadmapVersion: version(taskId), roadmapProposalIds: selected }).status).toBe('running');
    expect(rt.roadmap.items(project.id)).toHaveLength(2);
  });
  it.each([undefined, []])('changes no Roadmap item without explicit checked IDs (%j)', async (selection) => {
    const { project, taskId } = await setup();
    const before = rt.roadmap.plan(project.id).version;
    rt.chat.answer(taskId, 'yes', 'person', selection === undefined ? {} : { roadmapVersion: version(taskId), roadmapProposalIds: selection });
    expect(rt.roadmap.items(project.id).map((item) => item.title)).toEqual(['Clients']);
    expect(rt.roadmap.plan(project.id).version).toBe(before);
  });
  it('also offers a proposal made in the same reply as the specification', async () => {
    const { task } = await setup({ origin: false, spec: true });
    expect(task.status).toBe('awaiting_start');
    expect(choices(task)).toHaveLength(1);
  });
  it('rejects a foreign reply proposal before starting or accepting anything', async () => {
    const { project, taskId, task } = await setup();
    const foreign = rt.roadmap.proposeIdeas(project.id, [{ title: 'Unrelated', anchorItemId: null }], { chatMessageId: null, actor: 'test' })[0]!;
    expect(() => rt.chat.answer(taskId, 'yes', 'person', { roadmapVersion: version(taskId), roadmapProposalIds: [...choices(task), foreign.id] })).toThrow();
    expect(rt.chat.tasks.get(taskId).status).toBe('awaiting_start');
    expect(rt.roadmap.items(project.id)).toHaveLength(1);
  });
  it('rejects duplicate references before creating anything', async () => {
    const { project, taskId, task } = await setup();
    const [id] = choices(task);
    expect(() => rt.chat.answer(taskId, 'yes', 'person', { roadmapVersion: version(taskId), roadmapProposalIds: [id!, id!] })).toThrow();
    expect(rt.chat.tasks.get(taskId).status).toBe('awaiting_start');
    expect(rt.roadmap.items(project.id)).toHaveLength(1);
  });
  it('refreshes outdated approval for another explicit yes showing the new path', async () => {
    const { project, parent, taskId, task } = await setup();
    rt.roadmap.updateItem(project.id, parent.id, { title: 'Customers', expectedVersion: parent.version }, 'other');
    expect(() => rt.chat.answer(taskId, 'yes', 'person', { roadmapVersion: version(taskId), roadmapProposalIds: choices(task) })).toThrow(/review|changed/i);
    const refreshed = rt.chat.tasks.get(taskId);
    expect(refreshed.status).toBe('awaiting_start');
    expect(refreshed.question).toMatchObject({ roadmap: { proposals: [{ path: 'Customers › Client notes' }] } });
    rt.chat.answer(taskId, 'yes', 'person', { roadmapVersion: version(taskId), roadmapProposalIds: choices(refreshed) });
    expect(rt.roadmap.items(project.id)).toHaveLength(2);
  });
  it('reuses a separately accepted proposal after refreshed consent', async () => {
    const { project, taskId, task } = await setup();
    const id = rt.roadmap.proposals(project.id)[0]!.id;
    const idea = rt.roadmap.acceptIdea(project.id, id!, 'person');
    expect(() => rt.chat.answer(taskId, 'yes', 'person', { roadmapVersion: version(taskId), roadmapProposalIds: [id!] })).toThrow();
    rt.chat.answer(taskId, 'yes', 'person', { roadmapVersion: version(taskId), roadmapProposalIds: choices(rt.chat.tasks.get(taskId)) });
    expect(rt.roadmap.items(project.id)).toHaveLength(2);
    expect(rt.roadmap.item(project.id, idea.id).committed).toBe(true);
    expect(rt.roadmap.links(project.id).some((link) => link.itemId === idea.id && link.workItemId === task.workItemIds[0])).toBe(true);
  });
  it('removes a deleted-parent proposal on refresh without creating it at a different path', async () => {
    const { project, parent, taskId, task } = await setup();
    rt.roadmap.archiveItem(project.id, parent.id, { expectedVersion: parent.version }, 'other');
    expect(() => rt.chat.answer(taskId, 'yes', 'person', { roadmapVersion: version(taskId), roadmapProposalIds: choices(task) })).toThrow();
    expect(choices(rt.chat.tasks.get(taskId))).toEqual([]);
    expect(rt.roadmap.items(project.id)).toHaveLength(0);
  });
  it('does not accept a checked proposal without the displayed version', async () => {
    const { project, taskId, task } = await setup();
    expect(() => rt.chat.answer(taskId, 'yes', 'person', { roadmapProposalIds: choices(task) })).toThrow();
    expect(rt.chat.tasks.get(taskId).status).toBe('awaiting_start');
    expect(rt.roadmap.items(project.id)).toHaveLength(1);
  });

  it('refuses an old tab even after another tab has refreshed the approval', async () => {
    const { project, parent, taskId, task } = await setup();
    const oldVersion = version(taskId);
    rt.roadmap.updateItem(project.id, parent.id, { title: 'Customers', expectedVersion: parent.version }, 'other');
    const stale = () => rt.chat.answer(taskId, 'yes', 'person', { roadmapProposalIds: choices(task), roadmapVersion: oldVersion });
    expect(stale).toThrow();
    expect(stale).toThrow();
    expect(rt.chat.tasks.get(taskId).status).toBe('awaiting_start');
    expect(rt.roadmap.items(project.id)).toHaveLength(1);
  });

  it('keeps a declined start and all its proposals pending', async () => {
    const { project, taskId } = await setup();
    expect(rt.chat.answer(taskId, 'no', 'person').status).toBe('created');
    expect(rt.roadmap.items(project.id)).toHaveLength(1);
    expect(rt.roadmap.proposals(project.id)).toHaveLength(1);
    expect(rt.db.prepare('SELECT count(*) AS n FROM runs').get()).toMatchObject({ n: 0 });
  });

  it('filters a foreign-project proposal even if it references this task reply', async () => {
    const { project, taskId, task } = await setup();
    const other = await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 'test');
    const foreign = rt.roadmap.proposeIdeas(other.id, [{ title: 'Other project', anchorItemId: null }], { chatMessageId: task.originMessageId, actor: 'test' })[0]!;
    expect(() => rt.chat.answer(taskId, 'yes', 'person', { roadmapVersion: version(taskId), roadmapProposalIds: [...choices(task), foreign.id] })).toThrow();
    expect(rt.roadmap.items(project.id)).toHaveLength(1);
    expect(rt.roadmap.items(other.id)).toHaveLength(0);
    expect(rt.chat.tasks.get(taskId).status).toBe('awaiting_start');
  });

  it('rolls back new parts and proposal decisions when a work link cannot be persisted', async () => {
    const { project, taskId, task } = await setup();
    const before = rt.roadmap.plan(project.id).version;
    rt.db.exec("CREATE TRIGGER fail_joint_link BEFORE INSERT ON roadmap_links BEGIN SELECT RAISE(ABORT, 'fixture link failure'); END");
    expect(() => rt.chat.answer(taskId, 'yes', 'person', { roadmapVersion: version(taskId), roadmapProposalIds: choices(task) })).toThrow('fixture link failure');
    expect(rt.roadmap.items(project.id)).toHaveLength(1);
    expect(rt.roadmap.proposals(project.id)).toHaveLength(1);
    expect(rt.roadmap.plan(project.id).version).toBe(before);
    expect(rt.chat.tasks.get(taskId).status).toBe('awaiting_start');
    expect(rt.chat.tasks.get(taskId).spec?.roadmapApprovalIds).toBeUndefined();
  });

  it('removes a dismissed proposal on refresh without starting the task', async () => {
    const { project, taskId, task } = await setup();
    rt.roadmap.dismissIdea(project.id, choices(task)[0]!, 'person');
    expect(() => rt.chat.answer(taskId, 'yes', 'person', { roadmapVersion: version(taskId), roadmapProposalIds: choices(task) })).toThrow();
    expect(choices(rt.chat.tasks.get(taskId))).toEqual([]);
    expect(rt.chat.tasks.get(taskId).status).toBe('awaiting_start');
  });

  it('never turns a repeated start answer into approval of the later merge', async () => {
    const { taskId, task } = await setup();
    const approval = { roadmapVersion: version(taskId), roadmapProposalIds: choices(task) };
    rt.chat.answer(taskId, 'yes', 'person', approval);
    rt.chat.tasks.update(taskId, { status: 'awaiting_merge', question: { kind: 'merge', text: 'Merge?', branch: 'main' } }, 'test');
    expect(rt.chat.answer(taskId, 'yes', 'person', approval).status).toBe('awaiting_merge');
  });

  it('reopens the database after durable approval and resumes work without accepting or asking twice', async () => {
    const { project, taskId, task } = await setup();
    const selected = choices(task);
    let stoppedAfterCommit = false;
    // Public after-commit notification gives the real crash boundary: all approval writes are
    // committed, while answer() has not yet called startWork(). No storage or recovery is mocked.
    const unsubscribe = rt.events.subscribe((event) => {
      if (event.type !== 'chat.task_updated' || event.payload.taskId !== taskId || event.payload.status !== 'specifying') return;
      if (!rt.chat.tasks.get(taskId).spec?.roadmapApprovalIds) return;
      stoppedAfterCommit = true;
      rt.chat.stop();
    });
    const approved = rt.chat.answer(taskId, 'yes', 'person', { roadmapVersion: version(taskId), roadmapProposalIds: selected });
    unsubscribe();
    expect(stoppedAfterCommit).toBe(true);
    expect(approved).toMatchObject({ status: 'specifying', question: null, spec: { roadmapApprovalIds: selected } });
    expect(rt.db.prepare('SELECT count(*) AS n FROM runs').get()).toMatchObject({ n: 0 });
    const note = rt.roadmap.items(project.id).find((item) => item.title === 'Client notes')!;
    const linkCount = rt.roadmap.links(project.id).filter((link) => link.itemId === note.id).length;
    expect(linkCount).toBe(1);
    const committedVersion = rt.roadmap.plan(project.id).version;
    const lastEvent = rt.events.lastId();
    const previous = rt;
    await previous.chat.idle();
    previous.close();
    expect(previous.db.isOpen).toBe(false);

    // Hold only the external agent execution, after the real scheduler has persisted the run.
    const backend = new ScriptedBackend({ script: (request) => new Promise((resolve) => {
      if (request.signal.aborted) resolve({ ok: false, cancelled: true });
      else request.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true });
    }) });
    rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
    expect(rt.db === previous.db).toBe(false);
    expect(rt.db.isOpen).toBe(true);
    try {
      rt.orchestrator.recover();
      rt.chat.recover();
      await expect.poll(() => rt.orchestrator.latestRun(task.workItemIds[0]!)?.state, { timeout: 15_000 }).toBe('active');
      await expect.poll(() => backend.calls.some((request) => request.phase !== 'chat'), { timeout: 15_000 }).toBe(true);
      expect(rt.chat.tasks.get(taskId)).toMatchObject({ status: 'running', question: null, workItemIds: task.workItemIds, spec: { roadmapApprovalIds: selected } });
      expect(rt.roadmap.items(project.id).filter((item) => item.title === 'Client notes').map((item) => item.id)).toEqual([note.id]);
      expect(rt.roadmap.links(project.id).filter((link) => link.itemId === note.id)).toHaveLength(1);
      expect(rt.roadmap.plan(project.id).version).toBe(committedVersion);
      expect(rt.db.prepare('SELECT count(*) AS n FROM runs WHERE work_item_id = ?').get(task.workItemIds[0]!)).toMatchObject({ n: 1 });
      expect(rt.events.readAfter({ projectId: project.id, after: lastEvent }).filter((event) => event.type === 'chat.task_updated' && event.payload.status === 'awaiting_start')).toEqual([]);
      expect(rt.roadmap.ideasForMessages([task.originMessageId!]).get(task.originMessageId!)?.[0]).toMatchObject({ status: 'applied', appliedItemId: note.id });
    } finally {
      rt.chat.stop();
      rt.orchestrator.stop();
      await rt.chat.idle();
      await rt.orchestrator.waitForIdle();
    }
  }, 40_000);

});

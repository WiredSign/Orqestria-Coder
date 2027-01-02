/**
 * Hub work links itself to the Roadmap (Roadmap design C23): a specification and a proposed work item
 * name the parts they build (`roadmapItemIds`); the runtime keeps this project's live parts only and
 * links the work items it creates.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { extractSpec } from '../src/chatTasks.ts';
import { extractProposals } from '../src/chat.ts';
import { ScriptedBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeProbe, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
let rt: Runtime;
afterEach(async () => {
  await rt?.chat.idle();
  rt?.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const fence = (name: string, value: unknown) => `\n\`\`\`${name}\n${JSON.stringify(value)}\n\`\`\``;

async function setup(answer: (req: ExecutionRequest) => string) {
  dir = scratchDir();
  const prompts: string[] = [];
  const backend = new ScriptedBackend({
    script: async (req: ExecutionRequest) => {
      prompts.push(req.prompt);
      return { answer: answer(req) };
    },
  });
  const listModelsFn: ConstructorParameters<typeof ProviderHealthService>[0]['listModelsFn'] = async (adapter) => ({
    provider: adapter.id, models: [...adapter.knownModels], source: 'fallback', reason: 'test', options: adapter.modelOptions([...adapter.knownModels]),
  });
  rt = makeRuntime(dir, {}, { backend, providers: new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!, listModelsFn }) });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Ügyfélkezelő' }, 'test');
  const other = await rt.projects.register({ repoPath: await makeRepo(`${dir}/other`), name: 'Other' }, 'test');
  rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
  const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Jegyzetek', committed: true }, 't');
  const list = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Lista', committed: true }, 't');
  const foreign = rt.roadmap.createItem({ projectId: other.id, parentId: null, title: 'Idegen', committed: true }, 't');
  return { project, part, list, foreign, prompts };
}

async function settle(until: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !until(); i++) {
    await rt.chat.idle();
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('roadmapItemIds', () => {
  it('a specification keeps them on the task and each subtask', () => {
    const { spec } = extractSpec(fence('orqestria-task-spec', {
      title: 'Notes', roadmapItemIds: ['p1', 7, 'p2'], subtasks: [{ title: 'Table', roadmapItemIds: ['p3'] }, { title: 'UI' }],
    }));
    expect(spec!.roadmapItemIds).toEqual(['p1', 'p2']);
    expect(spec!.subtasks.map((s) => s.roadmapItemIds)).toEqual([['p3'], undefined]);
    expect(extractProposals(fence('orqestria-work-items', [{ title: 'Notes', roadmapItemIds: ['p1'] }])).proposals[0]!.roadmapItemIds).toEqual(['p1']);
  });

  it('retries a foreign classification and links children to their explicit or inherited parts', async () => {
    const ids: { part?: string; list?: string; foreign?: string } = {};
    let specifications = 0;
    const { project, part, list, foreign, prompts } = await setup((req) => {
      if (req.prompt.includes('Now write the specification')) {
        return `Plan.${fence('orqestria-task-spec', {
          title: 'Notes', description: 'd', acceptance: ['a'], lead: { agent: 'Leo' }, reviewers: [], roadmapItemIds: ++specifications === 1 ? [ids.part, ids.foreign] : [ids.part],
          subtasks: [{ title: 'Notes table', acceptance: ['a'], lead: { agent: 'Leo' }, reviewers: [], roadmapItemIds: [ids.list] }, { title: 'Notes UI', acceptance: ['Notes can be edited in the UI'], lead: { agent: 'Leo' }, reviewers: [] }],
          askBeforeStart: true, askBeforeMerge: false, reason: '',
        })}`;
      }
      return `On it.${fence('orqestria-task', { title: 'Notes', summary: 'Notes for clients', consult: [] })}`;
    });
    Object.assign(ids, { part: part.id, list: list.id, foreign: foreign.id });
    const sent = await rt.chat.send(project.id, { message: 'Build notes for clients' }, 'gabor');
    await rt.chat.idle();
    const [task] = rt.chat.tasks.list(sent.conversation.id);
    rt.chat.choose(task!.id, 'auto', 'gabor');
    await settle(() => rt.chat.tasks.get(task!.id).status === 'awaiting_start');
    expect(rt.chat.tasks.get(task!.id).status).toBe('awaiting_start');
    const [epic, table, ui] = rt.chat.tasks.get(task!.id).workItemIds;
    const links = rt.roadmap.links(project.id).map((l) => [l.itemId, l.workItemId]);
    expect(links.sort()).toEqual([[part.id, epic], [list.id, table], [part.id, ui]].sort());
    expect(specifications).toBe(2);
    expect(rt.roadmapClassification.requireClassified(ui!).itemIds).toEqual([part.id]);
    expect(prompts.find((p) => p.includes('Now write the specification'))).toContain('"roadmapItemIds"');
  });

  it('a proposed work item is linked when the person creates it', async () => {
    let partId = '';
    const { project, part } = await setup(() => `Here.${fence('orqestria-work-items', [{ title: 'Notes table', description: 'd', acceptance: ['a'], roadmapItemIds: [partId] }])}`);
    partId = part.id;
    const sent = await rt.chat.send(project.id, { message: 'What next?' }, 'gabor');
    await rt.chat.idle();
    const created = rt.chat.createProposal(sent.messages[1]!.id, 0, 'gabor');
    expect(rt.roadmap.links(project.id).map((l) => [l.itemId, l.workItemId])).toEqual([[part.id, created.workItem.id]]);
  });
  it('adds a classified new part only after the task start is approved, with criteria and inherited child links', async () => {
    const { project } = await setup((req) => {
      if (req.prompt.includes('Now write the specification')) return `Plan.${fence('orqestria-task-spec', {
        title: 'Notes', description: 'Save notes', acceptance: ['Notes persist'],
        roadmap: { kind: 'new', title: 'Saved notes', description: 'Keep client notes', parentId: null, acceptance: ['Notes persist'] },
        subtasks: [{ title: 'Note storage', acceptance: ['Notes persist'], lead: { agent: 'Leo' } }],
        askBeforeStart: true, askBeforeMerge: true,
      })}`;
      return `On it.${fence('orqestria-task', { title: 'Notes', summary: 'Save notes', consult: [] })}`;
    });
    const sent = await rt.chat.send(project.id, { message: 'Build notes' }, 'person');
    await rt.chat.idle();
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    rt.chat.choose(task.id, 'approval', 'person');
    await settle(() => rt.chat.tasks.get(task.id).status === 'awaiting_start');
    expect(rt.roadmap.items(project.id).some((part) => part.title === 'Saved notes')).toBe(false);
    const workIds = rt.chat.tasks.get(task.id).workItemIds;
    expect(rt.roadmapClassification.decision(workIds[0]!)).toBeNull();
    rt.chat.answer(task.id, 'yes', 'person');
    const note = rt.roadmap.items(project.id).find((part) => part.title === 'Saved notes')!;
    expect(note.committed).toBe(true);
    expect(rt.roadmap.criteria(project.id).filter((criterion) => criterion.itemId === note.id).map((criterion) => criterion.text)).toEqual(['Notes persist']);
    expect(workIds.map((id) => rt.roadmapClassification.requireClassified(id).itemIds)).toEqual([[note.id], [note.id]]);
  });

  it('does not recreate a task proposal the person explicitly unchecked', async () => {
    const { project } = await setup((req) => {
      if (req.prompt.includes('Now write the specification')) return `Plan.${fence('orqestria-task-spec', {
        title: 'Notes', description: 'Save notes', acceptance: ['Notes persist'], lead: { agent: 'Leo' },
        roadmap: { kind: 'new', title: 'Saved notes', description: 'Keep client notes', parentId: null, acceptance: ['Notes persist'] },
        subtasks: [], askBeforeStart: true, askBeforeMerge: true,
      })}`;
      return `On it.${fence('orqestria-task', { title: 'Notes', summary: 'Save notes', consult: [] })}${fence('orqestria-roadmap', [{ title: 'Saved notes', parentId: null, description: 'Keep client notes' }])}`;
    });
    const sent = await rt.chat.send(project.id, { message: 'Build notes' }, 'person');
    await rt.chat.idle();
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    rt.chat.choose(task.id, 'approval', 'person');
    await settle(() => rt.chat.tasks.get(task.id).status === 'awaiting_start');
    rt.chat.answer(task.id, 'yes', 'person', { roadmapProposalIds: [] });
    expect(rt.roadmap.items(project.id).some((part) => part.title === 'Saved notes')).toBe(false);
    expect(rt.chat.tasks.get(task.id).status).toBe('failed');
  });

  /** A lending library whose plan words the proposed part its own way; `answer` gives the plan's classification the ids the prompt listed. */
  async function lending(classify: (proposalId: string | undefined, turn: number) => Record<string, unknown>) {
    let plans = 0;
    const { project, prompts } = await setup((req) => {
      if (req.prompt.includes('Now write the specification')) return `Plan.${fence('orqestria-task-spec', {
        title: 'Build lending', description: 'Members borrow and return books', acceptance: ['A returned book can be borrowed again'], lead: { agent: 'Leo' },
        roadmap: { kind: 'new', title: 'The complete book lending desk', description: 'Borrowing and returning', parentId: null, acceptance: ['A returned book can be borrowed again'], ...classify(/"id":"([\da-f-]{36})","path":"Book lending"/.exec(req.prompt)?.[1], ++plans) },
        subtasks: [], askBeforeStart: true, askBeforeMerge: true,
      })}`;
      return `On it.${fence('orqestria-task', { title: 'Build lending', summary: 'Members borrow and return books', consult: [] })}${fence('orqestria-roadmap', [{ title: 'Book lending', parentId: null, description: 'Members borrow books' }])}`;
    });
    const sent = await rt.chat.send(project.id, { message: 'Build the lending of the library' }, 'person');
    await rt.chat.idle();
    const id = rt.chat.tasks.list(sent.conversation.id)[0]!.id;
    rt.chat.choose(id, 'approval', 'person');
    await settle(() => ['awaiting_start', 'failed'].includes(rt.chat.tasks.get(id).status));
    const task = rt.chat.tasks.get(id);
    const shown = task.question?.kind === 'start' ? task.question.roadmap : undefined;
    const start = (ids = shown!.proposals.map((proposal) => proposal.id)) => rt.chat.answer(id, 'yes', 'person', { roadmapVersion: shown!.expectedVersion, roadmapProposalIds: ids });
    const added = () => rt.roadmap.items(project.id).filter((part) => !['Jegyzetek', 'Lista'].includes(part.title));
    return { project, prompts, task, start, added, plans: () => plans };
  }

  it('builds the proposed part itself when the plan words it differently, instead of adding a second one', async () => {
    const { project, task, start, added } = await lending((proposalId) => (proposalId ? { proposalId } : {}));
    start();
    expect(added().map((part) => part.title)).toEqual(['Book lending']);
    const [part] = added();
    expect(rt.roadmap.criteria(project.id).filter((criterion) => criterion.itemId === part!.id).map((criterion) => criterion.text)).toEqual(['A returned book can be borrowed again']);
    expect(rt.roadmapClassification.requireClassified(task.workItemIds[0]!).itemIds).toEqual([part!.id]);
  });

  it('sends a plan back that does not say whether its new part is the proposed one, and keeps a different part apart', async () => {
    const { prompts, plans, start, added } = await lending((_, turn) => (turn === 1 ? {} : { proposalId: null }));
    expect(plans()).toBe(2);
    expect(prompts.filter((prompt) => prompt.includes('Now write the specification'))[1]).toContain('does not say whether');
    start();
    expect(added().map((part) => part.title).sort()).toEqual(['Book lending', 'The complete book lending desk']);
  });

  it('sends a plan back that names a proposal this task does not have', async () => {
    const { plans, task } = await lending((proposalId, turn) => ({ proposalId: turn === 1 ? '00000000-0000-4000-8000-000000000000' : proposalId ?? null }));
    expect(plans()).toBe(2);
    expect(task.status).toBe('awaiting_start');
  });

  it('adds no part under other words when the person unchecked the proposal', async () => {
    const { task, start, added } = await lending((proposalId) => (proposalId ? { proposalId } : {}));
    start([]);
    expect(added()).toEqual([]);
    expect(rt.chat.tasks.get(task.id).failure).toMatchObject({ kind: 'items_failed' });
  });
});

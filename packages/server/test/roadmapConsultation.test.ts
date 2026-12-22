import { afterEach, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import { ROADMAP_FENCE } from '../src/roadmap/prompt.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeProbe, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
afterEach(async () => {
  await rt?.chat.idle();
  rt?.close();
  if (dir) cleanup(dir);
});

it('only the final speaker can propose Roadmap changes after consulting an advisor', async () => {
  dir = scratchDir();
  const idea = (title: string) => '\n\n```' + ROADMAP_FENCE + '\n' + JSON.stringify([{ title, reason: 'Customer request' }]) + '\n```';
  const backend = new ScriptedBackend({ script: (req) => {
    if (req.agent.name === 'Otto') return { answer: 'My advice.' + idea('Advisor-only idea') };
    if (!req.prompt.includes('You asked')) return { answer: 'Let me consult Otto.\n\n```orqestria-consult\n[{"agent":"Otto","question":"Which part belongs in the plan?"}]\n```' + idea('Premature draft idea') };
    return { answer: 'Here is the final proposal.' + idea('Accepted speaker idea') };
  } });
  const listModelsFn: ConstructorParameters<typeof ProviderHealthService>[0]['listModelsFn'] = async (adapter) => ({
    provider: adapter.id, models: [...adapter.knownModels], source: 'fallback', reason: 'test', options: adapter.modelOptions([...adapter.knownModels]),
  });
  rt = makeRuntime(dir, {}, { backend, providers: new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!, listModelsFn }) });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo' }, 'test');
  rt.agents.create({ name: 'Otto', role: 'Advisor', provider: 'codex' }, 'test');
  const sent = await rt.chat.send(project.id, { message: 'Plan the customer area' }, 'test');
  await rt.chat.idle();

  expect(backend.calls.map((call) => call.agent.name)).toEqual(['Cortex', 'Otto', 'Cortex']);
  const messages = rt.chat.messages(sent.conversation.id);
  const draft = messages.find((message) => message.round?.step === 'draft')!;
  const view = messages.find((message) => message.round?.step === 'view')!;
  const final = messages.find((message) => message.round?.step === 'final')!;
  expect(draft.roadmapIdeas).toEqual([]);
  expect(view.roadmapIdeas).toEqual([]);
  expect([draft.content, view.content, final.content].every((content) => !content.includes(ROADMAP_FENCE))).toBe(true);
  expect(final.roadmapIdeas).toEqual([expect.objectContaining({ title: 'Accepted speaker idea', status: 'pending' })]);
  expect(rt.roadmap.proposals(project.id)).toHaveLength(1);
  expect(rt.roadmap.proposals(project.id)[0]!.id).toBe(final.roadmapIdeas[0]!.id);
  expect(rt.roadmap.items(project.id)).toEqual([]);
});

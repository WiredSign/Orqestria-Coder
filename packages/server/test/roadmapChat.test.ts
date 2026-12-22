import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { OVERVIEW_KEY } from '../src/knowledge.ts';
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

async function setup(script?: ScriptFn) {
  dir = scratchDir();
  const backend = new ScriptedBackend(script ? { script } : {});
  const listModelsFn: ConstructorParameters<typeof ProviderHealthService>[0]['listModelsFn'] = async (adapter) => ({
    provider: adapter.id, models: [...adapter.knownModels], source: 'fallback', reason: 'test', options: adapter.modelOptions([...adapter.knownModels]),
  });
  rt = makeRuntime(dir, {}, { backend, providers: new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!, listModelsFn }) });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo' }, 'test');
  return { backend, project };
}

describe('the Roadmap in the Agent Hub', () => {
  it('the reply prompt carries PROJECT ROADMAP after the board', async () => {
    const { backend, project } = await setup(() => ({ answer: 'ok' }));
    const first = await rt.chat.send(project.id, { message: 'Hello' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[0]!.prompt).not.toContain('PROJECT ROADMAP');

    rt.roadmap.updatePlan(project.id, { goal: 'Ügyfélnyilvántartó kis irodáknak.', expectedVersion: 0 }, 'test');
    rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: OVERVIEW_KEY, docType: 'architecture', title: 'Project overview', content: 'An overview.', provenance: { source: 'hub_scan' }, actor: 'system' });
    await rt.chat.send(project.id, { conversationId: first.conversation.id, message: 'And now?' }, 'test');
    await rt.chat.idle();
    const prompt = backend.calls[1]!.prompt;
    expect(prompt).toContain('Goal: Ügyfélnyilvántartó kis irodáknak.');
    // The data blocks' own labels: the rules above them name the block too.
    expect(prompt.indexOf('<<<BOARD OF THE PROJECT')).toBeLessThan(prompt.indexOf('<<<PROJECT ROADMAP'));
    expect(prompt.indexOf('<<<PROJECT ROADMAP')).toBeLessThan(prompt.indexOf('<<<PROJECT OVERVIEW'));
    expect(prompt).toContain(ROADMAP_FENCE);
  });

  it("a speaker's roadmap block becomes pending ideas on its message", async () => {
    let parentId = '';
    const { project } = await setup(() => ({ answer: `Sure.\n\n\`\`\`${ROADMAP_FENCE}\n[{"title":"Excel import","parentId":"${parentId}","reason":"You asked"}]\n\`\`\`` }));
    parentId = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Ügyfelek', committed: true }, 'test').id;
    const sent = await rt.chat.send(project.id, { message: 'Could we import customers from Excel?' }, 'test');
    await rt.chat.idle();
    const reply = rt.chat.messages(sent.conversation.id).find((m) => m.role === 'assistant')!;
    expect(reply.content).not.toContain(ROADMAP_FENCE);
    expect(reply.roadmapIdeas).toEqual([expect.objectContaining({ title: 'Excel import', anchorItemId: parentId, status: 'pending', reason: 'You asked' })]);
    expect(rt.roadmap.proposals(project.id)).toHaveLength(1);
  });

  it('gives the speaker current proof and updates it when a criterion changes', async () => {
    const { backend, project } = await setup(() => ({ answer: 'ok' }));
    const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Customers', committed: true }, 'test');
    const c = rt.roadmap.addCriterion(project.id, part.id, 'Saves a customer', 'test');
    rt.roadmapEvidence.confirm(project.id, part.id, rt.roadmap.plan(project.id).version, 'person');
    const sent = await rt.chat.send(project.id, { message: 'What is left?' }, 'test');
    await rt.chat.idle();
    expect(backend.calls.at(-1)!.prompt).toContain('[confirmed] Customers');
    rt.roadmap.updateCriterion(project.id, c.id, { text: 'Saves a customer and keeps it after reload', expectedVersion: c.version }, 'test');
    await rt.chat.send(project.id, { conversationId: sent.conversation.id, message: 'And now?' }, 'test');
    await rt.chat.idle();
    expect(backend.calls.at(-1)!.prompt).not.toContain('[confirmed] Customers');
    expect(backend.calls.at(-1)!.prompt).toContain('[planned] Customers');
  });

  it('the goal of a work item run is in its lead prompt', async () => {
    const approve = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
    const { backend, project } = await setup(async (req) => {
      if (req.prompt.startsWith('Classify this authorized work item')) {
        expect(req.mode).toBe('read_only');
        return { answer: JSON.stringify({ kind: 'new', title: 'Customer search', description: 'Find customers by name.', parentId: null, acceptance: ['Customers can be found by name'] }) };
      }
      if (req.role === 'reviewer') return { answer: approve };
      if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), 'x\n');
      const maintenance = req.prompt.includes('ROADMAP MAINTENANCE REQUIRED') ? `\n\`\`\`orqestria-roadmap-changes\n${JSON.stringify({
        requestId: `search-${req.phase}`, expectedVersion: Number(/Observed plan version: (\d+)/.exec(req.prompt)![1]), changes: [],
        reason: 'This prompt fixture writes phase notes only; the approved Customer search description and acceptance remain unchanged.',
      })}\n\`\`\`` : '';
      return { answer: `done${maintenance}` };
    });
    rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 't');
    rt.agents.create({ name: 'Maya', role: 'Reviewer', provider: 'codex' }, 't');
    rt.roadmap.updatePlan(project.id, { goal: 'Ügyfélnyilvántartó kis irodáknak.', releaseGoal: 'Ügyfelek és visszahívások', expectedVersion: 0 }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Add a search box', description: 'Search customers by name.' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    const lead = backend.calls.find((c) => c.role === 'lead' && c.mode === 'workspace_write' && c.prompt.includes('Add a search box'))!;
    expect(lead.prompt).toContain('PROJECT GOAL (from the Roadmap)');
    expect(lead.prompt).toContain('First version: Ügyfelek és visszahívások');
  });

  it("the Hub's goal field fills an empty Roadmap goal", async () => {
    const { project } = await setup(() => ({ answer: 'ok' }));
    rt.hubSuggestions.saveGoal(project.id, { text: 'Egy szokáskövető futóknak. Napi emlékeztetővel. Később közösségi rész.', agentId: null }, 'person', 'hu');
    expect(rt.roadmap.plan(project.id).goal).toBe('Egy szokáskövető futóknak. Napi emlékeztetővel.');
  });
});

it('passes the live Roadmap read grant to a normal Hub reply', async () => {
  const { backend, project } = await setup(() => ({ answer: 'The project has a plan.' }));
  const agent = rt.agents.create({ name: 'Analyst', role: 'Logistics analyst', provider: 'claude-code', modelSelection: null }, 'test');
  rt.roadmapAgent.listening(4317);
  const sent = await rt.chat.send(project.id, { agentId: agent.id, message: 'What is in the plan?' }, 'test');
  await rt.chat.idle();
  expect(rt.chat.message(sent.messages[1]!.id).status).toBe('done');
  const call = backend.calls.find(call => call.mcp?.claude?.definitions.orqestria_roadmap);
  expect(call?.mcp?.allow?.filter(tool => tool.startsWith('orqestria_roadmap/'))).toEqual([
    'read_decision', 'search_knowledge', 'read_knowledge', 'read_roadmap', 'get_roadmap_item', 'roadmap_change_status', 'read_design',
  ].map(tool => `orqestria_roadmap/${tool}`));
});

it('hides external source URL credentials and query data from a live Hub guest', async () => {
  const url = 'https://fixture-user:fixture-secret@example.org/evidence?key=fixture-query#fragment';
  const text = '# Evidence\nA source URL quoted in authored content: ' + url;
  const clean = { kind: 'external', url: 'https://example.org/evidence' };
  let guestId = '', documentId = '';
  const delivered: object[] = [];
  const { project } = await setup(async request => {
    if (request.agent.id !== guestId) return { answer: 'Ready.' };
    const definition = request.mcp?.claude?.definitions.orqestria_roadmap as { headers: { Authorization: string } } | undefined;
    const ctx = definition && rt.roadmapAgent.contextFor(definition.headers.Authorization.slice(7));
    if (!ctx) return { answer: 'No read grant.' };
    const index = await rt.roadmapAgent.call(ctx, 'search_knowledge', { query: 'evidence' });
    const read = await rt.roadmapAgent.call(ctx, 'read_knowledge', { documentId, version: 1 }) as { sections: Array<{ id: string }> };
    const section = await rt.roadmapAgent.call(ctx, 'read_knowledge', { documentId, version: 1, sectionId: read.sections[0]!.id });
    delivered.push(index, read, section);
    return { answer: 'I read the source.' };
  });
  guestId = rt.agents.create({ name: 'KnowledgeGuest', role: 'Evidence analyst', provider: 'claude-code', modelSelection: null }, 'test').id;
  documentId = rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: 'note:source', docType: 'note', title: 'Evidence', content: text,
    actor: 'human', provenance: {}, metadata: { purpose: 'reference', sources: [{ kind: 'external', url }] }, sourceVerified: false }).document.id;
  rt.roadmapAgent.listening(4317);
  await rt.chat.send(project.id, { message: '@KnowledgeGuest inspect the evidence.', provider: 'claude-code' }, 'test');
  await rt.chat.idle();
  expect(delivered).toEqual([
    expect.objectContaining({ items: [expect.objectContaining({ metadata: expect.objectContaining({ sources: [clean], verifiedAt: null }) })] }),
    expect.objectContaining({ metadata: expect.objectContaining({ sources: [clean] }) }),
    expect.objectContaining({ content: text, metadata: expect.objectContaining({ sources: [clean] }) }),
  ]);
  expect(rt.knowledge.metadata(documentId).sources).toEqual([{ kind: 'external', url }]);
});

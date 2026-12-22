import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { ContextRef } from '../src/knowledge.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRoadmapRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) {
    await runtime.chat.idle();
    await runtime.roadmapAi.idle();
    runtime.close();
  }
  // Fixture databases are retained: tests have no permission to destroy database files.
});
async function setup() {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: () => ({ answer: '{"items":[]}' }) });
  const rt = makeRoadmapRuntime(dir, {}, { backend });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Design context' }, 'test');
  const design = rt.knowledge.createDocument({ projectId: project.id, canonicalKey: 'project:design', docType: 'ux', title: 'design.md', content: '# Accepted style\n\nCalm blue surfaces and generous spacing.' }, 'user').document;
  const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Build settings', description: 'Add settings fields.' }, 'test');
  return { rt, backend, project, design, item };
}

describe('accepted project design in agent context', () => {
  it('reserves a bounded slot even after newer documents exhaust the shared budget', async () => {
    const { rt, project, design, item, backend } = await setup();
    rt.knowledge.humanEdit(design.id, { expectedVersion: 1, content: '# Accepted style\n' + 'x'.repeat(20_000) }, 'user');
    for (let i = 0; i < 7; i++) rt.knowledge.createDocument({ projectId: project.id, docType: 'note', title: `Newer note ${i}`, content: `note ${i}` }, 'user');
    const entries = rt.knowledge.contextFor(project.id, item, { budget: 0 });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.ref).toMatchObject({ canonicalKey: 'project:design', version: 2, reason: 'accepted project design' });
    expect(entries[0]!.ref.complete).toBe(false);
    expect(entries[0]!.content).toContain('READ REQUIRED');
    expect(entries[0]!.ref.omittedSectionIds?.length).toBeGreaterThan(0);
    expect(rt.knowledge.readDocument(project.id, design.id, { version: 2, sectionId: entries[0]!.ref.omittedSectionIds![0], limit: 1000 }).content).toContain('# Accepted style');
    expect(entries[0]!.content.length).toBeLessThan(6200);
    expect(backend.calls).toHaveLength(0);
  });

  it('keeps the reviewer on the lead’s design version outside the shared budget', async () => {
    const { rt, project, design, item } = await setup();
    const recorded = rt.knowledge.contextFor(project.id, item).filter((entry) => entry.ref.canonicalKey === 'project:design');
    expect(recorded).toHaveLength(1);
    rt.knowledge.humanEdit(design.id, { expectedVersion: 1, content: '# Changed style\nBright red surfaces.' }, 'user');
    const refs = recorded.map((entry) => ({ ...entry.ref, reason: 'accepted project design' })) as ContextRef[];
    const replay = rt.knowledge.entriesAt(refs, { budget: 0 });
    expect(replay).toHaveLength(1);
    expect(replay[0]!.ref).toEqual(recorded[0]!.ref);
    expect(replay[0]!.content).toContain('Calm blue surfaces and generous spacing.');
    expect(replay[0]!.content).not.toContain('Bright red surfaces.');
    expect(replay[0]!.content).toContain('freshness=needs_review');
    expect(rt.knowledge.contextFor(project.id, item).find((entry) => entry.ref.canonicalKey === 'project:design')?.ref.version).toBe(2);
  });

  it('never treats a pending agent proposal or an unaccepted first draft as approved style', async () => {
    const { rt, project, design, item } = await setup();
    rt.moodboard.saveDesign(project.id, { content: 'UNACCEPTED MAGENTA', expectedVersion: 1, requestId: 'agent-proposal', reason: 'Try an alternative' }, 'agent');
    expect(rt.knowledge.contextFor(project.id, item).map((entry) => entry.content).join('\n')).not.toContain('UNACCEPTED MAGENTA');
    rt.db.prepare("UPDATE knowledge_documents SET status = 'draft' WHERE id = ?").run(design.id);
    expect(rt.knowledge.contextFor(project.id, item).some((entry) => entry.ref.canonicalKey === 'project:design')).toBe(false);
  });

  it('gives a Hub reply the accepted version and file access without sending every image as model input', async () => {
    const { rt, backend, project } = await setup();
    rt.moodboard.saveDesign(project.id, { content: 'UNACCEPTED MAGENTA', expectedVersion: 1, requestId: 'agent-proposal', reason: 'Try an alternative' }, 'agent');
    await rt.chat.send(project.id, { message: 'Describe the existing visual style.' }, 'user');
    await rt.chat.idle();
    const request = backend.calls.find((call) => call.prompt.includes('Describe the existing visual style.'))!;
    expect(request.prompt).toContain('ACCEPTED PROJECT DESIGN');
    expect(request.prompt).toContain('Calm blue surfaces and generous spacing.');
    expect(request.prompt).toContain('version 1');
    expect(request.prompt).not.toContain('UNACCEPTED MAGENTA');
    expect(request.attachments?.some((file) => file.path.endsWith('/design.md') && file.withPrompt === false)).toBe(true);
    expect(request.attachments?.every((file) => file.withPrompt === false)).toBe(true);
    // Whatever component system the project uses, the design reaches screens through that system's own theme.
    expect(request.prompt).toContain('carry its tokens into that system\'s own theme');
  });

  it('includes accepted style in both Roadmap composition and elaboration', async () => {
    const { rt, backend, project } = await setup();
    rt.roadmapAi.compose(project.id, {}, 'user');
    await rt.roadmapAi.idle();
    const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Settings page' }, 'user');
    rt.roadmapAi.elaborate(project.id, part.id, 'user');
    await rt.roadmapAi.idle();
    expect(backend.calls).toHaveLength(2);
    for (const request of backend.calls) {
      expect(request.prompt).toContain('ACCEPTED PROJECT DESIGN');
      expect(request.prompt).toContain('Calm blue surfaces and generous spacing.');
      expect(request.prompt).toContain('version 1');
      expect(request.attachments?.some((file) => file.path.endsWith('/design.md') && file.withPrompt === false)).toBe(true);
    }
  });
});

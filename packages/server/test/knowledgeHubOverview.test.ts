import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { BRIEF_KEY, OVERVIEW_CHARS, OVERVIEW_KEY, OVERVIEW_REASON } from '../src/knowledge.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const writer: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase}\n`);
  if (req.phase === 'specification') return { answer: '# Spec\n\nThe status endpoint returns the build status as JSON within 200 ms.' };
  return { answer: `${req.phase} done` };
};

async function setup() {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: writer }) });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
  for (const [i, name] of (['Leo', 'Maya', 'Nova'] as const).entries()) {
    rt.agents.create({ name, role: i === 0 ? 'Lead developer' : 'Reviewer', provider: (['claude-code', 'codex', 'antigravity'] as const)[i]! }, 't');
  }
  const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Status endpoint', description: 'Return the build status.', approvalPhases: ['specification'] }, 't');
  const note = (title: string, content = `${title} body.`) => rt.knowledge.createDocument({ projectId: project.id, docType: 'spec', title, content }, 't').document;
  /** The overview as a repository scan writes it. */
  const scan = (content: string) => rt.knowledge.writeRevision({
    projectId: project.id, canonicalKey: OVERVIEW_KEY, docType: 'architecture', title: 'Project overview', content,
    provenance: { source: 'hub_scan' }, actor: 'hub', workItemId: null,
  });
  return { rt, project, item, note, scan };
}

const asItem = (item: { id: string; title: string; description: string; parentId: string | null }) => ({ id: item.id, title: item.title, description: item.description, parentId: item.parentId });

describe('the project overview in the context', () => {
  it('puts the overview in a slot of its own and keeps the five newest project documents', async () => {
    const { rt, project, item, note, scan } = await setup();
    for (let i = 1; i <= 5; i++) note(`Note ${i}`, `Note ${i}: ${'x'.repeat(10_000)}`);
    scan(`The overview. ${'y'.repeat(20_000)}`);

    const entries = rt.knowledge.contextFor(project.id, asItem(item));
    const overview = entries.filter((e) => e.ref.reason === OVERVIEW_REASON);
    expect(overview).toHaveLength(1);
    expect(overview[0]!.ref).toMatchObject({ canonicalKey: OVERVIEW_KEY, version: 1 });
    expect(overview[0]!.content.length).toBeLessThanOrEqual(OVERVIEW_CHARS + 100);
    expect(overview[0]!.ref.complete).toBe(false);
    expect(overview[0]!.content).toContain('READ REQUIRED');

    const projectWide = entries.filter((e) => e.ref.reason === 'project-wide document');
    expect(projectWide.map((e) => e.title).sort()).toEqual(['Note 1', 'Note 2', 'Note 3', 'Note 4', 'Note 5']);
    // The overview is not also counted as one of the five.
    expect(entries.filter((e) => e.ref.canonicalKey === OVERVIEW_KEY)).toHaveLength(1);
    const others = entries.filter((e) => e.ref.reason !== OVERVIEW_REASON).reduce((sum, e) => sum + e.content.length, 0);
    expect(others).toBeLessThanOrEqual(40_000);
  });

  it('cuts a longer overview to its own cap, and keeps a shorter one whole', async () => {
    const { rt, project, item, scan } = await setup();
    scan('A short overview.');
    expect(rt.knowledge.contextFor(project.id, asItem(item)).find((e) => e.ref.reason === OVERVIEW_REASON)!.content).toContain('A short overview.');
  });

  it("does not use the shared budget for the overview's slot", async () => {
    const { rt, project, item, scan } = await setup();
    rt.knowledge.writeRevision({
      projectId: project.id, canonicalKey: `spec:${item.id}`, docType: 'spec', title: 'Specification', content: 'z'.repeat(20_000),
      provenance: {}, actor: 't', workItemId: item.id,
    });
    scan('The overview of the whole project.');

    // The work item's own document takes the whole budget; the overview is still there.
    const entries = rt.knowledge.contextFor(project.id, asItem(item), { budget: 12_000 });
    expect(entries.map((e) => e.ref.reason)).toEqual(['this work item', OVERVIEW_REASON]);
    expect(entries[1]!.content).toContain('The overview of the whole project.');
  });

  it('leaves the overview out until it is written', async () => {
    const { rt, project, item, note } = await setup();
    note('Rules');
    expect(rt.knowledge.contextFor(project.id, asItem(item)).map((e) => e.ref.reason)).toEqual(['project-wide document']);
    expect(rt.knowledge.overview(project.id)).toBeNull();
  });

  it('lets reviewers read the overview outside the budget too', async () => {
    const { rt, project, item, scan } = await setup();
    rt.knowledge.writeRevision({
      projectId: project.id, canonicalKey: `spec:${item.id}`, docType: 'spec', title: 'Specification', content: 'z'.repeat(20_000),
      provenance: {}, actor: 't', workItemId: item.id,
    });
    scan(`The overview. ${'y'.repeat(20_000)}`);

    const lead = rt.knowledge.contextFor(project.id, asItem(item), { budget: 12_000 });
    const reviewers = rt.knowledge.entriesAt(lead.map((e) => e.ref), { budget: 12_000 });
    expect(reviewers.map((e) => e.ref.reason)).toEqual(['this work item', OVERVIEW_REASON]);
    expect(reviewers[1]!.ref.version).toBe(lead[1]!.ref.version);
    expect(reviewers.map((e) => e.content)).toEqual(lead.map((e) => e.content));
  });

  it('reads the overview at the version the attempt recorded', async () => {
    const { rt, project, item, scan } = await setup();
    scan('Version one.');
    const first = rt.knowledge.contextFor(project.id, asItem(item));
    scan('Version two.');
    expect(rt.knowledge.entriesAt(first.map((e) => e.ref)).find((e) => e.ref.reason === OVERVIEW_REASON)!.content).toContain('Version one.');
    expect(rt.knowledge.overview(project.id)).toMatchObject({ version: 2, content: 'Version two.' });
  });
});

describe('stale flags', () => {
  it('raises none for any revision of the overview, whoever wrote it; a human edit of another document still does', async () => {
    const { rt, project, item, note, scan } = await setup();
    const overview = scan('The overview, version one.').document;
    const rules = note('Rules');
    await rt.orchestrator.start(item.id, 't');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('waiting_approval');
    const run = rt.orchestrator.latestRun(item.id)!;
    const refs = rt.orchestrator.attempts(run.id)[0]!.contextRefs;
    expect(refs).toContainEqual(expect.objectContaining({ documentId: overview.id, version: 1, reason: OVERVIEW_REASON }));
    expect(refs).toContainEqual(expect.objectContaining({ documentId: rules.id, version: 1 }));
    const staleEvents = () => rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === 'knowledge.stale_flagged');

    // A scan, a Knowledge update step (no source) and a person's edit all leave the work as it was.
    expect(scan('The overview, version two.').revision).toMatchObject({ version: 2 });
    rt.knowledge.writeRevision({
      projectId: project.id, canonicalKey: OVERVIEW_KEY, docType: 'architecture', title: 'Project overview', content: 'The overview, as a Knowledge update step wrote it.',
      provenance: {}, actor: 'orchestrator',
    });
    rt.knowledge.humanEdit(overview.id, { content: 'The overview, edited by a person.', expectedVersion: 3 }, 't');
    expect(rt.knowledge.overview(project.id)).toMatchObject({ version: 4, content: 'The overview, edited by a person.' });
    expect(rt.knowledge.staleFor(item.id)).toEqual([]);
    expect(staleEvents()).toEqual([]);

    rt.knowledge.humanEdit(rules.id, { content: 'Rules, edited by a person.', expectedVersion: 1 }, 't');
    expect(rt.knowledge.staleFor(item.id)).toEqual([expect.objectContaining({ state: 'stale', usedVersion: 1, currentVersion: 2, documentId: rules.id })]);
    expect(staleEvents()).toHaveLength(1);
  });
});

describe('brief()', () => {
  it('finds the brief by key, else an older brief by its title', async () => {
    const { rt, project, scan } = await setup();
    expect(rt.knowledge.brief(project.id)).toBeNull();

    // A spec titled otherwise, an agent's document with the title and the overview are not briefs.
    rt.knowledge.createDocument({ projectId: project.id, docType: 'spec', title: 'Checkout flow', content: 'How checkout works.' }, 't');
    rt.knowledge.writeRevision({
      projectId: project.id, canonicalKey: 'spec:other', docType: 'spec', title: 'Project brief', content: 'Written by an agent.',
      provenance: { source: 'agent' }, actor: 'orchestrator',
    });
    scan('The overview.');
    expect(rt.knowledge.brief(project.id)).toBeNull();

    // A brief written before the key existed: a person's spec titled "Project brief".
    const older = rt.knowledge.createDocument({ projectId: project.id, docType: 'spec', title: 'Project brief', content: 'A bakery web shop.' }, 't');
    expect(older.document.canonicalKey).toMatch(/^note:/);
    expect(rt.knowledge.brief(project.id)).toEqual({ document: expect.objectContaining({ id: older.document.id }), version: 1, content: 'A bakery web shop.' });

    // The keyed brief wins over it.
    const keyed = rt.knowledge.createDocument({ projectId: project.id, docType: 'spec', title: 'Projektleírás', content: 'A bakery web shop, with a cart.', canonicalKey: BRIEF_KEY }, 't');
    expect(keyed.document.canonicalKey).toBe(BRIEF_KEY);
    expect(rt.knowledge.brief(project.id)).toEqual({ document: expect.objectContaining({ id: keyed.document.id }), version: 1, content: 'A bakery web shop, with a cart.' });
  });

  it('takes the oldest titled brief and the latest text of the keyed one', async () => {
    const { rt, project } = await setup();
    const first = rt.knowledge.createDocument({ projectId: project.id, docType: 'spec', title: 'Project brief', content: 'First.' }, 't');
    rt.knowledge.createDocument({ projectId: project.id, docType: 'spec', title: 'Project brief', content: 'Second.' }, 't');
    expect(rt.knowledge.brief(project.id)).toMatchObject({ document: { id: first.document.id }, content: 'First.' });

    const keyed = rt.knowledge.createDocument({ projectId: project.id, docType: 'spec', title: 'Project brief', content: 'Keyed.', canonicalKey: BRIEF_KEY }, 't');
    rt.knowledge.humanEdit(keyed.document.id, { content: 'Keyed, edited.', expectedVersion: 1 }, 't');
    expect(rt.knowledge.brief(project.id)).toMatchObject({ document: { id: keyed.document.id }, version: 2, content: 'Keyed, edited.' });
  });
});

describe('overview()', () => {
  it('returns the latest text of the overview, for its project only', async () => {
    const { rt, project, scan } = await setup();
    expect(rt.knowledge.overview(project.id)).toBeNull();
    scan('One.');
    scan('Two.');
    expect(rt.knowledge.overview(project.id)).toMatchObject({ version: 2, content: 'Two.', document: { canonicalKey: OVERVIEW_KEY } });
    expect(rt.knowledge.overview('another-project')).toBeNull();
  });
});

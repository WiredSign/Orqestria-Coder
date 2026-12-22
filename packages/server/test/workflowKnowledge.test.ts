import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { docTypesFor, KNOWLEDGE_STEP_CHARS, REVIEW_RELEVANT, type ContextEntry, type DocType } from '../src/knowledge.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const STEP = REVIEW_RELEVANT;
const BASE = Date.parse('2026-01-01T12:00:00.000Z');

/** A project with the item whose context is built, its parent, and another item that owns documents. */
async function setup(script?: ScriptFn) {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend(script ? { script } : {}), skillHomeDir: join(dir, 'skill-home'), cooldownMs: 60_000 });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
  const parent = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Quarterly platform programme' }, 't');
  const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Rework onboarding flow', parentId: parent.id }, 't');
  const other = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Archive of earlier work' }, 't');
  return { rt, project, parent, item, other };
}

/** Writes an approved document that was last updated `minutesAgo` minutes before a fixed moment. */
function write(rt: Runtime, projectId: string, docType: DocType, title: string, options: { workItemId?: string | null; minutesAgo?: number; content?: string } = {}) {
  const { document } = rt.knowledge.writeRevision({
    projectId,
    canonicalKey: `${docType}:${title}`,
    docType,
    title,
    content: options.content ?? `${title} body.`,
    provenance: {}, metadata:{purpose:'reference',sources:[]},
    actor: 'test',
    workItemId: options.workItemId ?? null,
  });
  rt.db.prepare('UPDATE knowledge_documents SET updated_at = ? WHERE id = ?').run(new Date(BASE - (options.minutesAgo ?? 0) * 60_000).toISOString(), document.id);
  return document;
}

const reasons = (entries: ContextEntry[]) => entries.map((e) => e.ref.reason);
/** The titles of what the step read, in the order they were taken. */
const titles = (entries: ContextEntry[]) => entries.filter((e) => e.ref.reason === STEP).map((e) => e.title);

describe('Knowledge a step reads', () => {
  it('keeps own and parent requirements ahead of declared project references', async () => {
    const { rt, project, parent, item } = await setup();
    write(rt, project.id, 'spec', 'Own specification', { workItemId: item.id });
    write(rt, project.id, 'architecture', 'Parent design', { workItemId: parent.id });
    for (const n of [1, 2, 3]) write(rt, project.id, 'impl_note', `Project note ${n}`, { minutesAgo: n });

    const context = rt.knowledge.contextFor(project.id, item, { reads: ['impl_note'] });

    expect(reasons(context)).toEqual(['this work item', 'parent work item', 'project-wide document', 'project-wide document', 'project-wide document']);
    expect(context.slice(2).map(e=>e.title)).toEqual(['Project note 1', 'Project note 2', 'Project note 3']);
    // Without reads the same notes are only project-wide documents, after the item's and the parent's.
    expect(reasons(rt.knowledge.contextFor(project.id, item))).toEqual(['this work item', 'parent work item', 'project-wide document', 'project-wide document', 'project-wide document']);
  });

  it('puts explicit source selections after pins and before project references', async () => {
    const { rt, project, item, other } = await setup();
    const pinned = write(rt, project.id, 'note', 'House rules', { minutesAgo: 90 });
    const earlier=write(rt, project.id, 'impl_note', 'Earlier change', { workItemId: other.id, minutesAgo: 50 });
    write(rt, project.id, 'note', 'Project-wide guide', { minutesAgo: 5 });
    write(rt, project.id, 'spec', 'Onboarding rework wanted', { workItemId: other.id, minutesAgo: 70, content: 'Rework the onboarding flow.' });

    const context = rt.knowledge.contextFor(project.id, { ...item, pinnedDocumentIds: [pinned.id] }, { reads: ['impl_note'],selected:[{documentId:earlier.id,version:1}] });

    expect(context.map((e) => [e.ref.reason, e.title])).toEqual([
      ['pinned to this work item', 'House rules'],
      [STEP, 'Earlier change'],
      ['project-wide document', 'Project-wide guide'],
    ]);
  });

  it('never fills a prompt from the newest five documents just because their types match', async () => {
    const { rt, project, item, other } = await setup();
    // The notes are newer than the bugs: read in one go, they would leave no room for a bug.
    for (const n of [1, 2, 3, 4, 5, 6]) write(rt, project.id, 'impl_note', `Note ${n}`, { workItemId: other.id, minutesAgo: n });
    for (const n of [1, 2]) write(rt, project.id, 'bug', `Bug ${n}`, { workItemId: other.id, minutesAgo: 100 + n });

    const context = rt.knowledge.contextFor(project.id, item, { reads: ['impl_note', 'bug'] });

    expect(context).toEqual([]);
    expect(rt.knowledge.searchKnowledge(project.id,{}).items).toHaveLength(8);
  });

  it('uses explicit source order instead of recency and type order', async () => {
    const { rt, project, item, other } = await setup();
    write(rt, project.id, 'impl_note', 'Old note', { workItemId: other.id, minutesAgo: 30 });
    write(rt, project.id, 'impl_note', 'New note', { workItemId: other.id, minutesAgo: 10 });
    write(rt, project.id, 'bug', 'Only bug', { workItemId: other.id, minutesAgo: 500 });

    expect(rt.knowledge.contextFor(project.id,item,{reads:['bug','impl_note']})).toEqual([]);
    const docs=rt.knowledge.list(project.id);const selected=['Old note','Only bug'].map(title=>({documentId:docs.find(doc=>doc.title===title)!.id,version:1}));
    expect(titles(rt.knowledge.contextFor(project.id,item,{selected}))).toEqual(['Old note','Only bug']);
  });

  it('indexes ADRs with architecture without silently selecting their contents', async () => {
    const { rt, project, item, other } = await setup();
    write(rt, project.id, 'architecture', 'Platform design', { workItemId: other.id, minutesAgo: 20 });
    write(rt, project.id, 'adr', 'Use SQLite for the cache', { workItemId: other.id, minutesAgo: 10 });
    write(rt, project.id, 'spec', 'Unrelated specification', { workItemId: other.id, minutesAgo: 1, content: 'Nothing to see.' });

    const context = rt.knowledge.contextFor(project.id, item, { reads: ['architecture'] });

    expect(context).toEqual([]);
    expect(rt.knowledge.index(project.id,docTypesFor(['architecture'])).map(e=>e.title)).toEqual(['Use SQLite for the cache','Platform design']);
    expect(titles(rt.knowledge.contextFor(project.id, item, { reads: ['impl_note'] }))).toEqual([]);
  });

  it('leaves out documents that are not approved and ones already included', async () => {
    const { rt, project, item, other } = await setup();
    const own = write(rt, project.id, 'impl_note', 'Own note', { workItemId: item.id, minutesAgo: 1 });
    const draft = write(rt, project.id, 'impl_note', 'Draft note', { workItemId: other.id, minutesAgo: 2 });
    const replaced = write(rt, project.id, 'impl_note', 'Replaced note', { workItemId: other.id, minutesAgo: 3 });
    write(rt, project.id, 'impl_note', 'Approved note', { workItemId: other.id, minutesAgo: 4 });
    rt.db.prepare("UPDATE knowledge_documents SET status = 'draft' WHERE id = ?").run(draft.id);
    rt.db.prepare("UPDATE knowledge_documents SET status = 'superseded' WHERE id = ?").run(replaced.id);

    const context = rt.knowledge.contextFor(project.id, item, { reads: ['impl_note'] });

    // The item's own note is there once, as the item's own; the others only if approved.
    expect(context.map((e) => [e.ref.reason, e.title])).toEqual([['this work item', 'Own note']]);
    expect(context.map((e) => e.ref.documentId)).toContain(own.id);
  });

  it('deduplicates explicitly selected own documents without a newest-five cutoff', async () => {
    const { rt, project, item, other } = await setup();
    write(rt, project.id, 'impl_note', 'Own note', { workItemId: item.id, minutesAgo: 1 });
    for (const n of [1, 2, 3, 4, 5, 6]) write(rt, project.id, 'impl_note', `Note ${n}`, { workItemId: other.id, minutesAgo: 10 + n });

    const context = rt.knowledge.contextFor(project.id, item, { reads: ['impl_note'] });

    expect(context.map(e=>e.title)).toEqual(['Own note']);
    const selected=rt.knowledge.list(project.id).map(doc=>({documentId:doc.id,version:1}));
    const explicit=rt.knowledge.contextFor(project.id,item,{selected});
    expect(explicit).toHaveLength(7);expect(new Set(explicit.map(e=>e.ref.documentId)).size).toBe(7);
  });

  it('marks an oversized selected section as unread instead of silently clipping it', async () => {
    const { rt, project, item, other } = await setup();
    const doc=write(rt, project.id, 'impl_note', 'Long note', { workItemId: other.id, content: 'x'.repeat(30_000) });

    const [entry] = rt.knowledge.contextFor(project.id, item, { selected:[{documentId:doc.id,version:1}] });

    expect(entry!.content).not.toContain('x'.repeat(4_000));
    expect(entry!.content).toContain('READ REQUIRED');expect(entry!.ref.complete).toBe(false);
    expect(entry!.content.length).toBeLessThan(4_100);
  });

  it('never pushes out the item’s own specification', async () => {
    const { rt, project, item, other } = await setup();
    const spec = 'The specification of the onboarding rework. '.repeat(100);
    write(rt, project.id, 'spec', 'Own specification', { workItemId: item.id, content: spec });
    for (let n = 1; n <= 40; n++) write(rt, project.id, 'impl_note', `Big note ${n}`, { workItemId: other.id, minutesAgo: n, content: 'y'.repeat(30_000) });

    const context = rt.knowledge.contextFor(project.id, item, { reads: ['impl_note'] });

    expect(context[0]).toMatchObject({ title: 'Own specification', content: expect.stringContaining(spec), ref: { reason: 'this work item' } });
    expect(titles(context)).toHaveLength(0);
  });

  it('keeps omitted own requirements mandatory within the shared context budget', async () => {
    const { rt, project, item, other } = await setup();
    for (const type of ['spec', 'architecture', 'impl_plan'] as const) write(rt, project.id, type, `Own ${type}`, { workItemId: item.id, content: 'a'.repeat(12_000) });
    for (let n = 1; n <= 3; n++) write(rt, project.id, 'impl_note', `Note ${n}`, { workItemId: other.id, minutesAgo: n, content: 'z'.repeat(9_000) });

    const context = rt.knowledge.contextFor(project.id, item, { reads: ['impl_note'] });

    expect(reasons(context)).toEqual(['this work item','this work item','this work item']);
    expect(context.every(entry=>entry.ref.required && entry.ref.complete===false)).toBe(true);
    expect(context.reduce((n,e)=>n+e.content.length,0)).toBeLessThanOrEqual(40_000);
  });

  it('behaves as before when the step reads nothing', async () => {
    const { rt, project, parent, item, other } = await setup();
    write(rt, project.id, 'spec', 'Own specification', { workItemId: item.id });
    write(rt, project.id, 'architecture', 'Parent design', { workItemId: parent.id });
    write(rt, project.id, 'impl_note', 'Earlier change', { workItemId: other.id });
    write(rt, project.id, 'note', 'Project-wide guide', { minutesAgo: 5 });

    const before = rt.knowledge.contextFor(project.id, item);

    expect(reasons(before)).toEqual(['this work item', 'parent work item', 'project-wide document']);
    expect(rt.knowledge.contextFor(project.id, item, {})).toEqual(before);
    expect(rt.knowledge.contextFor(project.id, item, { reads: [] })).toEqual(before);
  });
});

describe('What the knowledge steps read', () => {
  it('hands the review’s documents on after the item’s and the parent’s, before the step’s reads', async () => {
    const { rt, project, parent, item, other } = await setup();
    write(rt, project.id, 'spec', 'Own specification', { workItemId: item.id });
    write(rt, project.id, 'architecture', 'Parent design', { workItemId: parent.id });
    const a = write(rt, project.id, 'adr', 'Use SQLite', { workItemId: other.id, content: 'a'.repeat(9_000) });
    const b = write(rt, project.id, 'spec', 'Earlier login spec', { workItemId: other.id });
    write(rt, project.id, 'impl_note', 'Earlier change', { workItemId: other.id });

    const context = rt.knowledge.contextFor(project.id, item, { reads: ['impl_note'], relevant: [a.id, b.id] });

    expect(context.map((e) => [e.ref.reason, e.title])).toEqual([
      ['this work item', 'Own specification'],
      ['parent work item', 'Parent design'],
      [REVIEW_RELEVANT, 'Use SQLite'],
      [REVIEW_RELEVANT, 'Earlier login spec'],
    ]);
    expect(context[2]!.content.length).toBeLessThan(4_100);
  });

  it('never lets handed-on documents push out the item’s own specification', async () => {
    const { rt, project, item, other } = await setup();
    const spec = 's'.repeat(11_000);
    write(rt, project.id, 'spec', 'Own specification', { workItemId: item.id, content: spec });
    const relevant = [1, 2, 3, 4, 5, 6].map((n) => write(rt, project.id, 'architecture', `Design ${n}`, { workItemId: other.id, content: 'r'.repeat(12_000) }).id);

    const context = rt.knowledge.contextFor(project.id, item, { relevant });

    expect(context[0]).toMatchObject({ title: 'Own specification', content: expect.stringContaining(spec) });
    expect(context.filter((e) => e.ref.reason === REVIEW_RELEVANT)).toHaveLength(6);
    expect(context.slice(1).every(e=>e.ref.complete===false)).toBe(true);
  });

  it('reads a pinned document that is also handed on once, as pinned', async () => {
    const { rt, project, item, other } = await setup();
    const pinned = write(rt, project.id, 'note', 'House rules', { workItemId: other.id });
    const others = [1, 2, 3, 4, 5].map((n) => write(rt, project.id, 'adr', `Decision ${n}`, { workItemId: other.id }).id);

    const context = rt.knowledge.contextFor(project.id, { ...item, pinnedDocumentIds: [pinned.id] }, { relevant: [pinned.id, ...others] });

    expect(context.filter((e) => e.ref.documentId === pinned.id).map((e) => e.ref.reason)).toEqual(['pinned to this work item']);
    expect(context.filter((e) => e.ref.reason === REVIEW_RELEVANT).map((e) => e.title)).toEqual(['Decision 1', 'Decision 2', 'Decision 3', 'Decision 4', 'Decision 5']);
  });

  it('makes keyword matches searchable without granting them automatic context authority', async () => {
    const { rt, project, item, other } = await setup();
    for (let n = 1; n <= 12; n++) write(rt, project.id, 'spec', `Onboarding flow rework, part ${n}`, { workItemId: other.id, content: `Rework onboarding flow step ${n}. ${'o'.repeat(3_000)}` });

    expect(rt.knowledge.contextFor(project.id,item,{budget:KNOWLEDGE_STEP_CHARS,related:10})).toEqual([]);
    const results=rt.knowledge.searchKnowledge(project.id,{query:'onboarding',limit:10});expect(results.items).toHaveLength(10);
    const selected=results.items.map(doc=>({documentId:doc.documentId,version:doc.version}));
    const context=rt.knowledge.contextFor(project.id,item,{selected,budget:9000});
    expect(context.reduce((n,e)=>n+e.content.length,0)).toBeLessThanOrEqual(9000);
    expect(context.some(e=>!e.ref.complete)).toBe(true);
  });

  it('indexes approved documents newest first, by type, with their outdated flags', async () => {
    const { rt, project, item, other } = await setup();
    const old = write(rt, project.id, 'spec', 'Old spec', { workItemId: other.id, minutesAgo: 30 });
    write(rt, project.id, 'architecture', 'Design', { workItemId: other.id, minutesAgo: 20 });
    write(rt, project.id, 'note', 'Newest note', { minutesAgo: 10 });
    const draft = write(rt, project.id, 'spec', 'Draft spec', { minutesAgo: 1 });
    rt.db.prepare("UPDATE knowledge_documents SET status = 'draft' WHERE id = ?").run(draft.id);
    rt.knowledge.flagOutdated({ documentId: old.id, reason: 'Moved', workItemId: item.id, runId: null, step: 'knowledge_review', actor: 'o' });

    expect(rt.knowledge.index(project.id, null, 2).map((e) => e.title)).toEqual(['Newest note', 'Design']);
    expect(rt.knowledge.index(project.id, ['spec'])).toEqual([expect.objectContaining({ title: 'Old spec', canonicalKey: old.canonicalKey, docType: 'spec', version: 1, workItemId: other.id, outdated: true })]);
    expect(rt.knowledge.index(project.id, null).find((e) => e.title === 'Design')!.outdated).toBe(false);
  });

  it('reads all types when a knowledge step chose none', () => {
    expect(docTypesFor(undefined)).toBeNull();
    expect(docTypesFor([])).toBeNull();
    expect(docTypesFor(['architecture'])).toEqual(['architecture', 'adr']);
    expect(docTypesFor(['spec', 'bug'])).toEqual(['spec', 'bug']);
  });

  it('gives reviewers the same limits as the lead', async () => {
    const { rt, project, item, other } = await setup();
    const doc = write(rt, project.id, 'architecture', 'Big design', { workItemId: other.id, content: 'd'.repeat(10_000) });
    const [entry] = rt.knowledge.contextFor(project.id, item, { relevant: [doc.id] });
    const ref = { ...entry!.ref, reason: 'knowledge update candidate' };

    expect(rt.knowledge.entriesAt([ref], { budget: KNOWLEDGE_STEP_CHARS, perDocument: 12_000 })[0]!.content).toContain('d'.repeat(10_000));
    expect(rt.knowledge.entriesAt([ref])[0]!.content.length).toBeLessThan(4_100);
    expect(rt.knowledge.latestContent(doc.id)).toEqual({ version: 1, content: 'd'.repeat(10_000) });
  });
});

describe('A workflow step that reads knowledge, in a run', () => {
  const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });

  it('does not inject unrelated contents solely because a workflow step lists their type', async () => {
    const prompts: Array<{ phase: string; role: string; prompt: string }> = [];
    const script: ScriptFn = async (req) => {
      prompts.push({ phase: req.phase, role: req.role, prompt: req.prompt });
      if (req.role === 'reviewer') return { answer: APPROVE };
      if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), 'x\n');
      return { answer: `# ${req.phase} document\n\nContent for ${req.phase}.` };
    };
    const { rt, project, other } = await setup(script);
    rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 't');
    rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'codex' }, 't');
    rt.agents.create({ name: 'Nova', role: 'QA reviewer', provider: 'antigravity' }, 't');
    write(rt, project.id, 'impl_note', 'Earlier change', { workItemId: other.id, content: 'The cache is flushed by the nightly job.' });
    // The small workflow with its former documentation step, so another step with a lead runs too.
    const current = rt.workflows.get('small');
    rt.workflows.save('small', { ...current, steps: [{ type: 'implementation', tdd: true, reads: ['impl_note' as const] }, { type: 'testing' }, { type: 'documentation' }] }, current.version, 'u');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add a health check', acceptance: ['GET /health returns 200'] }, 'u');

    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(rt.workItems.get(item.id).state).toBe('done');
    const attempts = rt.orchestrator.attempts(rt.orchestrator.latestRun(item.id)!.id);
    const refsOf = (phase: string) => attempts.find((a) => a.phase === phase)!.contextRefs as Array<{ reason: string; canonicalKey: string }>;
    expect(refsOf('implementation').some(ref=>ref.canonicalKey==='impl_note:Earlier change')).toBe(false);
    for (const phase of ['documentation', 'testing']) expect(refsOf(phase).map((r) => r.reason)).not.toContain(STEP);

    const sees = (phase: string, role: string) => prompts.filter((p) => p.phase === phase && p.role === role).some((p) => p.prompt.includes('The cache is flushed by the nightly job.'));
    expect(sees('implementation', 'lead')).toBe(false);
    expect(sees('implementation', 'reviewer')).toBe(false);
    expect(sees('documentation', 'lead')).toBe(false);
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { DocType } from '../src/knowledge.ts';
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
  const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({}) });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
  const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Move the API' }, 't');
  const other = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Rename the cache' }, 't');
  const write = (title: string, content = `${title} body.`, docType: DocType = 'architecture') => rt.knowledge.writeRevision({
    projectId: project.id, canonicalKey: `${docType}:${title}`, docType, title, content, provenance: {}, actor: 'test', workItemId: null,
  }).document;
  return { rt, project, item, other, write };
}

const events = (rt: Runtime, type: string) => rt.events.readAfter({ limit: 1000 }).filter((e) => e.type === type);

describe('Outdated flags', () => {
  it('flags a document once per work item and replaces the reason', async () => {
    const { rt, item, other, write } = await setup();
    const doc = write('API design');
    rt.knowledge.flagOutdated({ documentId: doc.id, reason: 'The endpoint moved', workItemId: item.id, runId: 'run-1', step: 'knowledge_review', actor: 'orchestrator' });
    const again = rt.knowledge.flagOutdated({ documentId: doc.id, reason: 'The endpoint moved to /v2', workItemId: item.id, runId: 'run-1', step: 'knowledge_review', actor: 'orchestrator' });
    expect(again).toMatchObject({ documentId: doc.id, reason: 'The endpoint moved to /v2', version: 1, state: 'open', step: 'knowledge_review', workItemId: item.id, workItemTitle: 'Move the API', runId: 'run-1', title: 'API design' });
    rt.knowledge.flagOutdated({ documentId: doc.id, reason: 'The cache is gone', workItemId: other.id, runId: null, step: null, actor: 'orchestrator' });

    const open = rt.knowledge.outdatedFor(doc.id);
    expect(open).toHaveLength(2);
    expect(open.map((f) => f.reason).sort()).toEqual(['The cache is gone', 'The endpoint moved to /v2']);
    expect(events(rt, 'knowledge.outdated_flagged')).toHaveLength(3);
  });

  it('preserves open concerns when a revision has no matching verification', async () => {
    const { rt, project, item, other, write } = await setup();
    const doc = write('API design');
    rt.knowledge.flagOutdated({ documentId: doc.id, reason: 'Moved', workItemId: item.id, runId: null, step: 'knowledge_review', actor: 'o' });
    rt.knowledge.flagOutdated({ documentId: doc.id, reason: 'Gone', workItemId: other.id, runId: null, step: 'knowledge_update', actor: 'o' });

    rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: doc.canonicalKey, docType: 'architecture', title: 'API design', content: 'New text.', provenance: {}, actor: 'writer' });

    expect(rt.knowledge.outdatedFor(doc.id)).toHaveLength(2);
    const rows = rt.db.prepare('SELECT state, closed_reason, closed_by FROM knowledge_outdated WHERE document_id = ?').all(doc.id) as Array<Record<string, string>>;
    expect(rows).toEqual([
      { state: 'open', closed_reason: null, closed_by: null },
      { state: 'open', closed_reason: null, closed_by: null },
    ]);
    const closed = events(rt, 'knowledge.outdated_closed');
    expect(closed).toHaveLength(0);
  });

  it('revalidates and dismisses', async () => {
    const { rt, item, other, write } = await setup();
    const doc = write('API design');
    rt.knowledge.flagOutdated({ documentId: doc.id, reason: 'Moved', workItemId: item.id, runId: null, step: 'knowledge_review', actor: 'o' });
    rt.knowledge.flagOutdated({ documentId: doc.id, reason: 'Gone', workItemId: other.id, runId: null, step: 'knowledge_review', actor: 'o' });

    expect(rt.knowledge.revalidateOutdated(doc.id, item.id, 'orchestrator', rt.knowledge.captureReview(doc.id))).toBe(2);
    expect(rt.knowledge.outdatedFor(doc.id)).toEqual([]);
    // Nothing left open: a second revalidation closes nothing and does not throw.
    expect(rt.knowledge.revalidateOutdated(doc.id, item.id, 'orchestrator', rt.knowledge.captureReview(doc.id))).toBe(0);
    expect((rt.db.prepare("SELECT count(*) AS n FROM knowledge_outdated WHERE closed_reason = 'revalidated'").get() as { n: number }).n).toBe(2);

    const flag = rt.knowledge.flagOutdated({ documentId: doc.id, reason: 'Moved again', workItemId: item.id, runId: null, step: 'knowledge_review', actor: 'o' });
    const dismissed = rt.knowledge.dismissOutdated(flag.id, 'gabor');
    expect(dismissed).toMatchObject({ id: flag.id, state: 'closed', closedReason: 'dismissed', closedBy: 'gabor' });
    expect(() => rt.knowledge.dismissOutdated(flag.id, 'gabor')).toThrow(expect.objectContaining({ code: 'conflict' }));
    expect(() => rt.knowledge.dismissOutdated('missing', 'gabor')).toThrow(expect.objectContaining({ code: 'not_found' }));
  });

  it('lists the open flags of a project by type, and counts them per document', async () => {
    const { rt, project, item, write } = await setup();
    const design = write('API design');
    const spec = write('API spec', 'Spec body.', 'spec');
    write('Clean doc');
    rt.knowledge.flagOutdated({ documentId: design.id, reason: 'Moved', workItemId: item.id, runId: null, step: 'knowledge_review', actor: 'o' });
    rt.knowledge.flagOutdated({ documentId: spec.id, reason: 'Old', workItemId: item.id, runId: null, step: 'knowledge_review', actor: 'o' });

    expect(rt.knowledge.openOutdated(project.id, null).map((f) => f.documentId).sort()).toEqual([design.id, spec.id].sort());
    expect(rt.knowledge.openOutdated(project.id, ['spec']).map((f) => f.documentId)).toEqual([spec.id]);
    const counts = Object.fromEntries(rt.knowledge.list(project.id).map((d) => [d.title, d.outdatedFlags]));
    expect(counts).toEqual({ 'API design': 1, 'API spec': 1, 'Clean doc': 0 });
  });

  it('proposes a revision of an unprotected document and finds it by work item', async () => {
    const { rt, item, write } = await setup();
    const doc = write('API design');
    const proposal = rt.knowledge.proposeRevision({ documentId: doc.id, content: 'Proposed text.', provenance: { workItemId: item.id, why: 'moved' }, actor: 'orchestrator', reason: 'asked' });
    expect(proposal).toMatchObject({ documentId: doc.id, baseVersion: 1, state: 'pending' });
    expect(rt.knowledge.getDocument(doc.id).currentVersion).toBe(1);
    expect(rt.knowledge.pendingProposalsFor(item.id)).toEqual([expect.objectContaining({ id: proposal.id, documentTitle: 'API design', canonicalKey: doc.canonicalKey })]);
    rt.knowledge.decideProposal(proposal.id, 'reject', 'gabor');
    expect(rt.knowledge.pendingProposalsFor(item.id)).toEqual([]);
  });
});

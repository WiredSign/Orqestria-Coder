import { afterEach, expect, it } from 'vitest';
import type { Runtime } from '../src/runtime.ts';
import { renderExperience } from '../src/learning/experience.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';
const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); });
async function setup() {
  const dir = scratchDir(), rt = makeRuntime(dir); runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'person');
  const doc = rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: 'policy', docType: 'spec', title: 'Approval', content: 'Two editors', provenance: {}, actor: 'host' }).document;
  const flag = (reason: string) => rt.knowledge.flagOutdated({ documentId: doc.id, reason, workItemId: null, runId: null, step: null, actor: 'person' });
  return { rt, project, doc, flag };
}
it('resolves only the exact concerns seen by a review, preserving a newer reason on the same flag', async () => {
  const { rt, doc, flag } = await setup();
  flag('First concern'); const captured = rt.knowledge.captureReview(doc.id);
  flag('New concern after capture');
  expect(rt.knowledge.resolveReview(doc.id, captured, 'reviewer')).toBe(0);
  expect(rt.knowledge.outdatedFor(doc.id)[0]!.reason).toBe('New concern after capture');
  expect(rt.knowledge.resolveReview(doc.id, rt.knowledge.captureReview(doc.id), 'reviewer')).toBe(1);
});
it('does not revalidate a document changed after the source snapshot', async () => {
  const { rt, doc, flag } = await setup();
  flag('Check scope'); const captured = rt.knowledge.captureReview(doc.id);
  rt.knowledge.humanEdit(doc.id, { expectedVersion: 1, content: 'Three editors' }, 'person');
  expect(rt.knowledge.resolveReview(doc.id, captured, 'reviewer')).toBe(0);
  expect(rt.knowledge.outdatedFor(doc.id)).toHaveLength(1);
});
it('renders a completed observation with historical problems separately, without raw duplicated metadata', async () => {
  const { rt, project } = await setup();
  const provenance = { source: 'run_observation', outcome: 'completed', failedAttempts: 2, problems: ['paused: provider unavailable'], evidenceKinds: ['test'], observedAt: '2026-11-08', conditions: 'Long repeated task brief', decisionRefs: [] };
  const text = renderExperience(rt.db, project.id, 'Old blocked narrative\n' + JSON.stringify(provenance), JSON.stringify(provenance));
  expect(text).toContain('Current recorded outcome: completed');
  expect(text).toContain('Historical problems');
  expect(text).not.toContain('Old blocked narrative'); expect(text).not.toContain('"source"');
  expect(text).toContain('not a general rule');
});
it('retains captured source evidence through a protected proposal without accepting it early', async () => {
  const { rt, project } = await setup();
  const doc = rt.knowledge.createDocument({ projectId: project.id, docType: 'spec', title: 'Protected', content: 'Two editors' }, 'person').document;
  const sources = rt.knowledge.captureReview(doc.id).sources;
  const written = rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: doc.canonicalKey, docType: 'spec', title: doc.title, content: 'Three editors', provenance: {}, actor: 'agent', metadata: { purpose: 'reference', sources } });
  expect(written.proposal).toBeDefined(); expect(rt.knowledge.getDocument(doc.id).currentVersion).toBe(1);
  rt.knowledge.decideProposal(written.proposal!.id, 'accept', 'person');
  expect(rt.knowledge.metadata(doc.id).sources).toEqual(sources);
  expect(rt.knowledge.metadata(doc.id).freshness).toBe('current');
});

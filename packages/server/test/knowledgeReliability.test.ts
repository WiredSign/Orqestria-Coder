import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { git, gitSync } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); });
async function setup() {
  const dir = scratchDir(), rt = makeRuntime(dir), repo = await makeRepo(dir);
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: repo }, 'person');
  const write = (provenance: Record<string, unknown> = {}) => rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: 'project:overview', docType: 'architecture', title: 'Editorial approvals', content: 'Two editors approve publication.', provenance, actor: 'scan' }).document;
  return { rt, repo, project, write };
}
async function commit(repo: string, file: string, content: string) {
  writeFileSync(join(repo, file), content);
  await git(repo, ['add', file]);
  await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'source changes']);
}

it('keeps legacy approval separate from purpose, source freshness and implementation', async () => {
  const { rt, write } = await setup();
  const doc = write();
  expect(doc.status).toBe('approved');
  expect(rt.knowledge.metadata(doc.id)).toMatchObject({ purpose: 'unclassified', freshness: 'unknown', sources: [], verifiedBy: null });
});

it('checks the captured overview commit without changing its revision or starting AI work', async () => {
  const { rt, repo, project, write } = await setup();
  const headSha = gitSync(repo, ['rev-parse', 'HEAD'])!.trim();
  const doc = write({ source: 'hub_scan', headSha });
  expect(rt.knowledge.metadata(doc.id)).toMatchObject({ purpose: 'reference', freshness: 'current' });
  await commit(repo, 'approval.md', 'Now three editors approve.');
  expect(rt.knowledge.metadata(doc.id)).toMatchObject({ freshness: 'needs_review' });
  expect(rt.knowledge.metadata(doc.id)).toEqual(rt.knowledge.metadata(doc.id));
  expect(rt.knowledge.revisions(doc.id)).toHaveLength(1);
  expect(rt.knowledge.currentState(project.id)).toMatchObject({ defaultBranch: 'main', commit: gitSync(repo, ['rev-parse', 'HEAD'])!.trim(), published: 'unknown', active: 'unknown' });
});

it('compares file blobs, not unrelated commits, and validates document source isolation', async () => {
  const { rt, repo, project } = await setup();
  const source = { kind: 'repository' as const, path: 'README.md', commit: gitSync(repo, ['rev-parse', 'HEAD'])!.trim(), blob: gitSync(repo, ['rev-parse', 'HEAD:README.md'])!.trim() };
  const input = { projectId: project.id, canonicalKey: 'stock:reservation', docType: 'spec' as const, title: 'Reservations', content: 'Reserve only available stock.', provenance: {}, actor: 'reviewer', metadata: { purpose: 'reference' as const, sources: [source] } };
  const doc = rt.knowledge.writeRevision(input).document;
  await commit(repo, 'unrelated.md', 'Editorial workflow');
  expect(rt.knowledge.metadata(doc.id).freshness).toBe('current');
  await commit(repo, 'README.md', 'Reservation source changed');
  expect(rt.knowledge.metadata(doc.id).freshness).toBe('needs_review');
  const other = await rt.projects.register({ repoPath: await makeRepo(scratchDir(), 'other') }, 'person');
  expect(() => rt.knowledge.writeRevision({ ...input, projectId: other.id, metadata: { purpose: 'reference', sources: [{ kind: 'document', documentId: doc.id, version: 1 }] } })).toThrow();
});

it('does not clear review flags merely because text was saved, or overwrite concurrent edits', async () => {
  const { rt, project, write } = await setup();
  const doc = write();
  rt.knowledge.flagOutdated({ documentId: doc.id, reason: 'Unverified approval rule', workItemId: null, runId: null, step: null, actor: 'person' });
  const input = { projectId: project.id, canonicalKey: doc.canonicalKey, docType: doc.docType, title: doc.title, content: 'Updated wording', provenance: {}, actor: 'agent', expectedVersion: 1 };
  rt.knowledge.writeRevision(input);
  expect(rt.knowledge.outdatedFor(doc.id)).toHaveLength(1);
  expect(() => rt.knowledge.writeRevision({ ...input, content: 'Older writer' })).toThrow(expect.objectContaining({ code: 'version_conflict' }));
  expect(rt.knowledge.latestContent(doc.id)?.content).toBe('Updated wording');
});
it('propagates source drift through document dependencies without recursive cycles',async()=>{
 const {rt,repo,project,write}=await setup();const source=write({source:'hub_scan',headSha:gitSync(repo,['rev-parse','HEAD'])!.trim()});
 const derived=rt.knowledge.writeRevision({projectId:project.id,canonicalKey:'derived',docType:'spec',title:'Derived',content:'Rule',provenance:{},actor:'host',metadata:{purpose:'reference',sources:[{kind:'document',documentId:source.id,version:1}]}}).document;
 await commit(repo,'changed.md','New implementation');expect(rt.knowledge.metadata(derived.id).freshness).toBe('needs_review');
});

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { git, gitSync } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';
const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); });
async function setup() {
  const dir = scratchDir(), rt = makeRuntime(dir), repo = await makeRepo(dir); runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: repo }, 'person');
  const item = rt.workItems.create({ projectId: project.id, title: 'Approval workflow', type: 'task' }, 'person');
  const doc = (key: string, content: string, workItemId?: string) => rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: key, docType: 'spec', title: key, content, provenance: {}, actor: 'host', workItemId }).document;
  return { rt, repo, project, item, doc };
}
it('marks stale overview evidence in new and reconstructed context while showing current host state', async () => {
  const { rt, repo, project, item } = await setup();
  const doc = rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: 'project:overview', docType: 'architecture', title: 'Overview', content: 'Approval is not implemented.', provenance: { source: 'hub_scan', headSha: gitSync(repo, ['rev-parse', 'HEAD'])!.trim() }, actor: 'scan' }).document;
  const first = rt.knowledge.contextFor(project.id, item);
  writeFileSync(join(repo, 'approval.md'), 'Implemented'); await git(repo, ['add', '.']); await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'implemented']);
  const entry = rt.knowledge.contextFor(project.id, item).find(e => e.ref.documentId === doc.id)!;
  expect(entry.ref.freshness).toBe('needs_review'); expect(entry.content).toContain('needs_review');
  expect(rt.knowledge.contextHeader(project.id)).toContain(gitSync(repo, ['rev-parse', 'HEAD'])!.trim());
  const replay = rt.knowledge.entriesAt(first.map(e => e.ref)).find(e => e.ref.documentId === doc.id)!;
  expect(replay.content).toContain('needs_review'); expect(replay.content).toContain('Approval is not implemented.');
});
it('never feeds half a required rule, and keeps explicit pins ahead of unrelated history', async () => {
  const { rt, project, item, doc } = await setup();
  const long = doc('requirements', '# Requirements\n' + 'All reservations must be atomic. '.repeat(3000), item.id);
  const history = doc('decision:old', 'UNRELATED OLD CHOICE');
  const pinned = doc('pinned', '# Requirement\nTwo editors approve.');
  const context = rt.knowledge.contextFor(project.id, { ...item, pinnedDocumentIds: [pinned.id] });
  expect(context[0]!.ref.documentId).toBe(pinned.id);
  expect(context.find(e => e.ref.documentId === long.id)?.ref).toMatchObject({ complete: false });
  expect(context.find(e => e.ref.documentId === long.id)?.content).toContain('READ REQUIRED');
  expect(context.some(e => e.ref.documentId === history.id)).toBe(false);
  expect(context.reduce((n, e) => n + e.content.length, 0)).toBeLessThanOrEqual(40000);
});
it('selects complete sections by explicit project/version IDs without title-based relevance', async () => {
  const { rt, project, item, doc } = await setup();
  const source = doc('source', '# One\nReservation rules.\n## Two\nEditorial rules.');
  const sections = rt.knowledge.readDocument(project.id, source.id, { version: 1 }).sections;
  const selected = [{ documentId: source.id, version: 1, sectionIds: [sections[1]!.id] }];
  const entries = rt.knowledge.contextFor(project.id, item, { selected });
  const entry = entries.find(e => e.ref.documentId === source.id)!;
  expect(entry.content).toContain('Editorial rules'); expect(entry.content).not.toContain('Reservation rules.');
  expect(entry.ref.sectionIds).toEqual([sections[1]!.id]); expect(entry.ref.complete).toBe(true);
  expect(rt.knowledge.entriesAt(entries.map(e => e.ref)).find(e => e.ref.documentId === source.id)?.content).toBe(entry.content);
});
it('reconstructed context reports its own omitted units instead of inheriting a prior full read', async () => {
  const {rt,project,item,doc}=await setup();const source=doc('policy','# Policy\n'+ 'Stock reservations. '.repeat(100),item.id);
  const first=rt.knowledge.contextFor(project.id,item);expect(first[0]!.ref.complete).toBe(true);
  const replay=rt.knowledge.entriesAt(first.map(e=>e.ref),{budget:500,perDocument:500});
  expect(replay[0]!.ref.complete).toBe(false);expect(replay[0]!.ref.deliveredSectionIds).toEqual([]);
});
it('pages large heading indexes as well as source bodies', async()=>{
  const {rt,project,doc}=await setup();const source=doc('many',Array.from({length:230},(_,i)=>`# Part ${i}\nRule.\n`).join(''));
  const first=rt.knowledge.readDocument(project.id,source.id,{version:1});
  expect(first.sections.length).toBeLessThanOrEqual(50);expect(first.nextIndexOffset).toBe(first.sections.length);
  const next=rt.knowledge.readDocument(project.id,source.id,{version:1,indexOffset:first.nextIndexOffset!});
  expect(next.sections[0]!.id).not.toBe(first.sections[0]!.id);
});
it('does not silently drop an explicitly selected decision withdrawn after selection',async()=>{
 const {rt,project,item,doc}=await setup();const source=doc('decision:approval','Rule');
 const decision=rt.knowledge.decisions.record({projectId:project.id,documentId:source.id,documentVersion:1,questionId:'approval',class:'mechanical',basis:'principle',choice:'Two editors',why:'Review',personConfirmed:false,actor:'host'});
 rt.knowledge.decisions.withdraw(project.id,decision.id,decision.version,'person',true);
 expect(()=>rt.knowledge.contextFor(project.id,item,{selectedDecisions:[{decisionId:decision.id,version:decision.version}]})).toThrow();
});

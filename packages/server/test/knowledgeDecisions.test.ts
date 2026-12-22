import { afterEach, expect, it } from 'vitest';
import { recordHubDecisions, projectDecidedAnswer } from '../src/workflow/reviewDecisions.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';
const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); });
async function setup() {
  const dir = scratchDir(), rt = makeRuntime(dir); runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'person');
  const log = (key: string, workItemId?: string) => rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: key, docType: 'adr', title: 'Decision log', content: key, provenance: {}, actor: 'host', workItemId }).document;
  return { rt, project, log };
}
it('records explicit supersession, preserving the original and validating authority and version', async () => {
  const { rt, project, log } = await setup();
  const source = log('decisions:one'), next = log('decisions:two');
  const input = { projectId: project.id, documentId: source.id, documentVersion: 1, questionId: 'approval', class: 'technical_direction' as const, basis: 'person' as const, choice: 'Two editors', why: 'Owner choice', personConfirmed: true, actor: 'person' };
  const first = rt.knowledge.decisions.record(input);
  expect(rt.knowledge.decisions.record(input).id).toBe(first.id);
  const replacement = { ...input, documentId: next.id, choice: 'Three editors', supersedes: { decisionId: first.id, version: 1 } };
  expect(() => rt.knowledge.decisions.record({ ...replacement, basis: 'principle', personConfirmed: false })).toThrow();
  const second = rt.knowledge.decisions.record(replacement);
  expect(rt.knowledge.decisions.get(project.id, first.id)).toMatchObject({ lifecycle: 'superseded', version: 2 });
  expect(rt.knowledge.decisions.get(project.id, first.id, 1)).toMatchObject({ lifecycle: 'current', currentLifecycle: 'superseded' });
  expect(second).toMatchObject({ lifecycle: 'current', supersedes: first.id });
  expect(rt.knowledge.decisions.list(project.id, { activeOnly: true }).map(d => d.id)).toEqual([second.id]);
  expect(() => rt.knowledge.decisions.record({ ...replacement, documentId: log('third').id })).toThrow();
});
it('never conflates the same question in separate conversations or treats claimed person basis as authority', async () => {
  const { rt, project } = await setup();
  for (const conversationId of ['stock-reservations', 'editorial-approval']) recordHubDecisions(rt.knowledge, { projectId: project.id, conversationId, title: conversationId, decidedBy: 'agent', decisions: [{ questionId: 'storage', class: 'technical_direction', basis: 'principle', choice: conversationId, why: 'Local requirement', reversible: true }] });
  expect(rt.knowledge.decisions.list(project.id, { activeOnly: true })).toHaveLength(2);
  expect(projectDecidedAnswer(rt.knowledge, project.id, 'storage')).toBeNull();
  recordHubDecisions(rt.knowledge, { projectId: project.id, conversationId: 'claim', title: 'Claim', decidedBy: 'agent', decisions: [{ questionId: 'owner', class: 'direction', basis: 'person', choice: 'Unverified permission', why: '', reversible: false }] });
  expect(rt.knowledge.decisions.list(project.id).find(d => d.questionId === 'owner')).toMatchObject({ authority: 'agent', lifecycle: 'proposed' });
});
it('refuses a task decision replacing a project decision and a foreign project source', async () => {
  const { rt, project, log } = await setup();
  const doc = log('global');
  const base = { projectId: project.id, documentId: doc.id, documentVersion: 1, questionId: 'reserve', class: 'technical_direction' as const, basis: 'principle' as const, choice: 'Reserve atomically', why: 'Prevent overbooking', personConfirmed: false, actor: 'agent' };
  const first = rt.knowledge.decisions.record(base);
  const item = rt.workItems.create({ projectId: project.id, title: 'Reservation work', type: 'task' }, 'person');
  expect(() => rt.knowledge.decisions.record({ ...base, documentId: log('task', item.id).id, supersedes: { decisionId: first.id, version: first.version } })).toThrow();
  const other = await rt.projects.register({ repoPath: await makeRepo(scratchDir()) }, 'person');
  expect(() => rt.knowledge.decisions.record({ ...base, projectId: other.id })).toThrow();
  rt.knowledge.decisions.withdraw(project.id, first.id, first.version, 'person', true);
  expect(rt.knowledge.decisions.list(project.id, { activeOnly: true })).toEqual([]);
});
it('keeps an unresolved assumption until explicitly superseded, even for the same question',async()=>{
 const {rt,project}=await setup();const {assumedHubDecisions}=await import('../src/workflow/reviewDecisions.ts');
 const input={projectId:project.id,conversationId:'editorial',title:'Approval',decidedBy:'agent'};
 recordHubDecisions(rt.knowledge,{...input,decisions:[{questionId:'review',class:'technical_direction',basis:'assumed',choice:'One editor',why:'Unknown team',reversible:true}]});
 recordHubDecisions(rt.knowledge,{...input,fromPerson:true,decisions:[{questionId:'review',class:'technical_direction',basis:'person',choice:'Two editors',why:'Owner',reversible:true}]});
 expect(assumedHubDecisions(rt.knowledge,project.id,'editorial')).toHaveLength(1);
});

import { afterEach, expect, it } from 'vitest';
import { openDatabase, type Db } from '../src/db.ts';
import { EventStore } from '../src/events.ts';
import { KnowledgeStore } from '../src/knowledge.ts';
import { extractDecisions } from '../src/chatTasks.ts';

const databases: Db[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function setup() {
  const db = openDatabase(':memory:'); databases.push(db);
  const knowledge = new KnowledgeStore(db, new EventStore(db));
  for (const id of ['p', 'foreign']) db.prepare(`INSERT INTO projects (id,name,repo_path,default_branch,created_at,updated_at) VALUES (?,?,?,'main','2026','2026')`).run(id,id,`/${id}`);
  db.prepare(`INSERT INTO work_items (id,project_id,type,title,description,priority,state,created_at,updated_at) VALUES ('old','p','task','SQLite cache concurrency','Avoid lost writes','medium','blocked','2026','2026')`).run();
  db.prepare(`INSERT INTO runs (id,project_id,work_item_id,template,phases,state,blocked_reason,created_at,updated_at) VALUES ('run','p','old','small','[]','blocked','Concurrent cache updates lose writes','2026','2026')`).run();
  const decision = knowledge.writeRevision({ projectId: 'p', canonicalKey: 'decision:review:old', docType: 'adr', title: 'Cache strategy', content: 'Use an unlocked SQLite cache', provenance: {}, actor: 'test', workItemId: 'old' }).document;
  const refs = [{documentId: decision.id, version: 1}];
  db.prepare(`INSERT INTO phase_attempts (id,run_id,phase,attempt,state,context_refs,created_at,updated_at) VALUES ('attempt','run','implementation',1,'failed',?,'2026','2026')`).run(JSON.stringify(refs));
  const next = { id: 'new', title: 'SQLite cache concurrency', description: 'Prevent lost writes', parentId: null };
  return {db, knowledge, decision, next};
}

it('brings a previous decision consequence to a similar task, with stable version links and deduplication', () => {
  const { knowledge, next, decision } = setup();
  expect(knowledge.contextFor('p', next).some(e => e.ref.canonicalKey.startsWith('experience:'))).toBe(false);
  knowledge.recordRunExperience('p', 'run');
  knowledge.recordRunExperience('p', 'run');
  const source = knowledge.list('p').find(d => d.canonicalKey === 'experience:run')!;
  const entries = knowledge.contextFor('p', next, { selected: [{documentId: source.id, version: source.currentVersion}] });
  const experience = entries.find(e => e.ref.canonicalKey === 'experience:run');
  expect(experience?.content).toContain('Concurrent cache updates lose writes');
  expect(experience?.content).toContain('not a general rule');
  const revision = knowledge.revisions(experience!.ref.documentId)[0]!;
  expect(revision.provenance.decisionRefs).toEqual([{ documentId: decision.id, version: 1 }]);
  expect(knowledge.revisions(experience!.ref.documentId)).toHaveLength(1);
});

it('does not automatically promote lexical matches or a run observation into instructions', () => {
  const { knowledge, next } = setup();
  knowledge.recordRunExperience('p', 'run');
  for (const runId of [undefined, 'run', 'another']) expect(knowledge.contextFor('p', next, { runId }).some(e => e.ref.canonicalKey === 'experience:run')).toBe(false);
});

it('does not cross project boundaries or load unrelated experiences, even when pinned', () => {
  const { knowledge, next } = setup();
  knowledge.recordRunExperience('foreign', 'run');
  expect(knowledge.list('foreign')).toHaveLength(0);
  knowledge.recordRunExperience('p', 'run');
  const exp = knowledge.list('p').find(d => d.canonicalKey === 'experience:run')!;
  expect(knowledge.contextFor('foreign', {...next, pinnedDocumentIds: [exp.id]})).toHaveLength(0);
  expect(knowledge.contextFor('p', {...next, title: 'Invoice typography', description: 'Font sizes'}).some(e => e.ref.documentId === exp.id)).toBe(false);
});

it('keeps an explicitly pinned superseded observation visible with its historical status', () => {
  const { knowledge, next, db } = setup();
  knowledge.recordRunExperience('p', 'run');
  const exp = knowledge.list('p').find(d => d.canonicalKey === 'experience:run')!;
  db.prepare("UPDATE knowledge_documents SET status = 'superseded' WHERE id = ?").run(exp.id);
  expect(knowledge.contextFor('p', {...next, pinnedDocumentIds: [exp.id]})[0]!.content).toContain('approval=superseded');
});

it('keeps failed consequences when the same run later completes', () => {
  const {knowledge, db, next} = setup();
  knowledge.recordRunExperience('p', 'run');
  db.prepare("UPDATE runs SET state='completed', blocked_reason=NULL WHERE id='run'").run();
  knowledge.recordRunExperience('p', 'run');
  const experience = knowledge.experienceContext('p', next.title)[0]!;
  expect(experience.content).toContain('Concurrent cache updates lose writes');
  expect(experience.content).toContain('Current recorded outcome: completed');
  expect(knowledge.revisions(experience.ref.documentId)).toHaveLength(2);
});

it('supports many-to-many decision revisions without resolving foreign references', () => {
  const {knowledge, db, decision} = setup();
  const second = knowledge.writeRevision({projectId:'p', canonicalKey:'decision:hub:second', docType:'adr', title:'Transactions', content:'Use transactions', provenance:{}, actor:'test'}).document;
  const foreign = knowledge.writeRevision({projectId:'foreign', canonicalKey:'decision:hub:foreign', docType:'adr', title:'Secret', content:'FOREIGN SECRET', provenance:{}, actor:'test'}).document;
  db.prepare('UPDATE phase_attempts SET context_refs=?').run(JSON.stringify([decision, second, foreign].map(d => ({documentId:d.id,version:1}))));
  knowledge.recordRunExperience('p','run');
  db.prepare(`INSERT INTO runs (id,project_id,work_item_id,template,phases,state,created_at,updated_at) VALUES ('second-run','p','old','small','[]','completed','2026','2026')`).run();
  knowledge.recordRunExperience('p','second-run');
  const docs = knowledge.list('p').filter(d=>d.canonicalKey.startsWith('experience:'));
  expect(docs).toHaveLength(2);
  const first = docs.find(d=>d.canonicalKey==='experience:run')!;
  expect(knowledge.revisions(first.id)[0]!.provenance.decisionRefs).toHaveLength(2);
  expect(docs.every(d=>(knowledge.revisions(d.id)[0]!.provenance.decisionRefs as Array<{documentId:string}>).some(r=>r.documentId===decision.id))).toBe(true);
  expect(JSON.stringify(knowledge.experienceContext('p','SQLite cache concurrency'))).not.toContain('FOREIGN SECRET');
});

it('honours outdated flags, human protection and bounded retrieval including resumed contexts', () => {
  const {knowledge, next} = setup();
  knowledge.recordRunExperience('p','run');
  const source = knowledge.list('p').find(d => d.canonicalKey === 'experience:run')!;
  const entries = knowledge.contextFor('p',next, { selected: [{documentId: source.id, version: source.currentVersion}] });
  expect(entries.reduce((n,e)=>n+e.content.length,0)).toBeLessThanOrEqual(6000);
  const doc = knowledge.list('p').find(d=>d.id===entries[0]!.ref.documentId)!;
  knowledge.flagOutdated({documentId:doc.id, reason:'No longer applicable', workItemId:null,runId:null,step:null,actor:'test'});
  expect(knowledge.experienceContext('p', next.title)).toHaveLength(0);
  expect(knowledge.entriesAt(entries.map(e=>e.ref))[0]!.content).toContain('freshness=needs_review');
  knowledge.humanEdit(doc.id,{expectedVersion:doc.currentVersion,content:'A human correction; not machine verified'},'person');
  knowledge.recordRunExperience('p','run');
  expect(knowledge.latestContent(doc.id)!.content).toContain('human correction');
});

it('preserves decision links after a human correction without calling the edited claim verified', () => {
  const {knowledge, next, decision} = setup();
  knowledge.recordRunExperience('p','run');
  const doc = knowledge.list('p').find(d=>d.canonicalKey==='experience:run')!;
  knowledge.humanEdit(doc.id,{expectedVersion:doc.currentVersion,content:'Use a transaction; check concurrent SQLite cache writes before reuse.'},'person');
  const revision = knowledge.revisions(doc.id)[0]!;
  expect(revision.provenance.decisionRefs).toEqual([{documentId:decision.id,version:1}]);
  const content = knowledge.experienceContext('p',next.title)[0]!.content;
  expect(content).toContain('Use a transaction');
  expect(content).toContain('hypothesis');
});

it('retains consequences for long descriptions and gives resumed agents exactly the same context', () => {
  const {knowledge, db, next} = setup();
  db.prepare('UPDATE work_items SET description=?').run('Long SQLite cache requirements '.repeat(200));
  knowledge.recordRunExperience('p','run');
  const source = knowledge.list('p').find(d => d.canonicalKey === 'experience:run')!;
  const entries = knowledge.contextFor('p',next, { selected: [{documentId: source.id, version: source.currentVersion}] });
  expect(entries[0]!.content).toContain('Concurrent cache updates lose writes');
  expect(knowledge.entriesAt(entries.map(e=>e.ref))[0]!.content).toBe(entries[0]!.content);
});

it('links a newly revised decision as well as the consumed historical version and labels withdrawal', () => {
  const {knowledge, decision, next, db} = setup();
  knowledge.writeRevision({projectId:'p',canonicalKey:decision.canonicalKey,docType:'adr',title:decision.title,content:'Use SQLite transactions instead',provenance:{},actor:'test',workItemId:'old'});
  knowledge.recordRunExperience('p','run');
  const doc = knowledge.list('p').find(d=>d.canonicalKey==='experience:run')!;
  expect(knowledge.revisions(doc.id)[0]!.provenance.decisionRefs).toEqual([{documentId:decision.id,version:1},{documentId:decision.id,version:2}]);
  db.prepare("UPDATE knowledge_documents SET status='superseded' WHERE id=?").run(decision.id);
  expect(knowledge.experienceContext('p',next.title)[0]!.content).toContain('withdrawn or outdated; reassess');
});

it('compares the same relevance fixtures before/after without claiming model quality gains', () => {
  const {knowledge} = setup();
  const cases = [
    {project:'p',task:'SQLite cache concurrency',expected:1},
    {project:'p',task:'Prevent lost writes SQLite cache',expected:1},
    {project:'p',task:'Invoice typography',expected:0},
    {project:'foreign',task:'SQLite cache concurrency',expected:0},
  ];
  expect(cases.map(c=>knowledge.experienceContext(c.project,c.task).length)).toEqual([0,0,0,0]);
  knowledge.recordRunExperience('p','run');
  expect(cases.map(c=>knowledge.experienceContext(c.project,c.task).length)).toEqual(cases.map(c=>c.expected));
});

it('retains bounded explicitly considered alternatives in the existing decision parser', () => {
  const block = '```orqestria-decisions\n'+JSON.stringify([{questionId:'cache-lock',class:'technical_direction',choice:'Transactions',why:'Concurrency',basis:'principle',reversible:true,alternatives:['Mutex','Queue']}])+'\n```';
  expect(extractDecisions(block).decisions[0]!.alternatives).toEqual(['Mutex','Queue']);
});

it('keeps a credential a reviewer quoted out of the observation', () => {
  const { knowledge, db } = setup();
  db.prepare("UPDATE phase_attempts SET findings = ? WHERE id = 'attempt'").run(JSON.stringify([{ severity: 'major', evidence: 'The config holds sk-ant-' + 'a'.repeat(30) }]));
  db.prepare("UPDATE runs SET blocked_reason = ? WHERE id = 'run'").run('Deploy failed with ghp_' + 'b'.repeat(36));
  knowledge.recordRunExperience('p', 'run');
  const doc = knowledge.list('p').find(d => d.canonicalKey === 'experience:run')!;
  const text = JSON.stringify([knowledge.revisions(doc.id)[0]!.content, knowledge.revisions(doc.id)[0]!.provenance]);
  expect(text).toContain('<secret>');
  expect(text).toContain('<github-token>');
  expect(text).not.toContain('a'.repeat(30));
  expect(text).not.toContain('b'.repeat(36));
});

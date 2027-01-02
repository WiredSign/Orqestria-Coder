import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { now } from '../src/db.ts';
import { git, gitText } from '../src/git.ts';
import { ROADMAP_SHAPE_RULE } from '../src/roadmap/types.ts';
import { RoadmapMaintenance, roadmapChangesBlock } from '../src/roadmap/maintenance.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';
import { completedRoadmapIntegration } from './roadmapFixtures.ts';
let dir:string, repo:string, rt:Runtime, service:RoadmapMaintenance;
let scope:{projectId:string;workItemId:string;runId:string;attemptId:string;agentId:string};
let partId:string, base:string;
beforeEach(async()=>{
 dir=scratchDir();rt=makeRuntime(dir);repo=await makeRepo(dir);
 const project=await rt.projects.register({repoPath:repo},'t');
 const work=rt.workItems.create({projectId:project.id,type:'task',title:'Update notes',description:'Add export and remove legacy save'},'t');
 const runId=randomUUID(),attemptId=randomUUID();
 const author=rt.agents.create({name:'Maintenance author',role:'Lead developer',provider:'codex'},'test');
 rt.db.prepare("INSERT INTO runs(id,project_id,work_item_id,template,phases,state,created_at,updated_at) VALUES(?,?,?,'task','[\"implementation\"]','active',?,?)").run(runId,project.id,work.id,now(),now());
 rt.db.prepare("INSERT INTO phase_attempts(id,run_id,phase,attempt,state,created_at,updated_at) VALUES(?,?,'implementation',1,'executing',?,?)").run(attemptId,runId,now(),now());
 rt.db.prepare('UPDATE phase_attempts SET lead_agent_id=? WHERE id=?').run(author.id,attemptId);
 scope={projectId:project.id,workItemId:work.id,runId,attemptId,agentId:author.id};
 partId=rt.roadmap.createItem({projectId:project.id,parentId:null,title:'Notes',committed:true},'t').id;
 rt.roadmap.link(project.id,partId,work.id,'t');
 rt.roadmap.addCriterion(project.id,partId,'Old save','t');
 base=await gitText(repo,['rev-parse','HEAD']);
 service=new RoadmapMaintenance({db:rt.db,events:rt.events,roadmap:rt.roadmap,projects:rt.projects});
});
afterEach(()=>{rt?.close();if(dir)cleanup(dir)});
async function merge(options:{sealed?:boolean;afterSeal?:boolean}={}){
 writeFileSync(join(repo,'notes.ts'),`export const exportNotes = () => "csv"; // ${scope.runId}\n`);
 await git(repo,['add','notes.ts']);await git(repo,['commit','-m','Implement notes export']);
 const head=await gitText(repo,['rev-parse','HEAD']);
 const artifactId=randomUUID();
 rt.db.prepare("INSERT INTO artifacts(id,project_id,run_id,phase,kind,content,content_hash,commit_sha,created_at) VALUES(?,?,?,'implementation','change','Reviewed task diff',?,?,?)").run(artifactId,scope.projectId,scope.runId,createHash('sha256').update(head+'\nReviewed task diff').digest('hex'),head,now());
 rt.db.prepare('UPDATE phase_attempts SET artifact_id=? WHERE id=?').run(artifactId,scope.attemptId);
 if(options.sealed!==false) service.seal(scope.attemptId,artifactId,head);
 if(options.afterSeal){writeFileSync(join(repo,'extra.ts'),'export const unreviewed = true;\n');await git(repo,['add','extra.ts']);await git(repo,['commit','-m','Unreviewed change']);}
 const integratedHead=await gitText(repo,['rev-parse','HEAD']);
 rt.db.prepare("UPDATE runs SET state='completed' WHERE id=?").run(scope.runId);
 rt.db.prepare("UPDATE phase_attempts SET state='complete' WHERE id=?").run(scope.attemptId);
 const integration=completedRoadmapIntegration(rt,scope.projectId,scope.workItemId,integratedHead);
 rt.db.prepare('UPDATE integrations SET base_sha=? WHERE id=?').run(base,integration.id);
 return {...integration,baseSha:base};
}
it('keeps staged edits invisible until the accepted code merges, then applies once',async()=>{
 const version=rt.roadmap.plan(scope.projectId).version;
 service.stage(scope,{requestId:'change1',expectedVersion:version,changes:[{op:'update',itemId:partId,title:'Notes export',criteria:['Exports CSV'],sourcePaths:['notes.ts']}]});
 expect(rt.roadmap.item(scope.projectId,partId).title).toBe('Notes');
 const integration=await merge();await service.afterMerge(integration);await service.afterMerge(integration);
 expect(rt.roadmap.item(scope.projectId,partId).title).toBe('Notes export');
 expect(rt.roadmap.criteria(scope.projectId).map(c=>c.text)).toEqual(['Exports CSV']);
 expect(service.status(scope.workItemId,scope.runId)?.state).toBe('applied');
});
it('creates a new group and child in one merge-backed change set',async()=>{
 service.stage(scope,{requestId:'hierarchy',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[
 {op:'add',key:'exports',title:'Exports',description:'Data exports',kind:'group',parentId:null,criteria:[],sourcePaths:['notes.ts']},
 {op:'add',key:'csv',title:'CSV',description:'Export notes',kind:'capability',parentId:null,parentKey:'exports',criteria:['Exports CSV'],sourcePaths:['notes.ts']}]});
 await service.afterMerge(await merge());
 const items=rt.roadmap.items(scope.projectId),group=items.find(i=>i.title==='Exports')!,child=items.find(i=>i.title==='CSV')!;
 expect(child.parentId).toBe(group.id);expect(rt.roadmap.links(scope.projectId).some(l=>l.itemId===child.id&&l.workItemId===scope.workItemId)).toBe(true);
});
it('preserves a concurrent user edit and records a visible conflict',async()=>{
 service.stage(scope,{requestId:'edit',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[{op:'archive',itemId:partId,reason:'Feature removed',sourcePaths:['notes.ts']}]});
 rt.roadmap.updateItem(scope.projectId,partId,{title:'User title',expectedVersion:1},'person');
 await service.afterMerge(await merge());
 expect(rt.roadmap.item(scope.projectId,partId).title).toBe('User title');
 expect(service.status(scope.workItemId,scope.runId)?.state).toBe('conflict');
});
it('rejects foreign or unlinked targets, path escapes and altered replay without mutations',()=>{
 const expectedVersion=rt.roadmap.plan(scope.projectId).version;
 const payload={requestId:'same',expectedVersion,changes:[],reason:'Documentation-only change'};
 service.stage(scope,payload);expect(()=>service.stage(scope,{...payload,reason:'Changed explanation'})).toThrow();
 expect(()=>service.stage(scope,{...payload,requestId:'bad',changes:[{op:'archive',itemId:'missing',reason:'Removed',sourcePaths:['../secret']}]})).toThrow();
 expect(rt.roadmap.items(scope.projectId)).toHaveLength(1);
});
it('does not apply a rejected attempt or claims about unchanged source paths',async()=>{
 service.stage(scope,{requestId:'unsupported',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[{op:'archive',itemId:partId,reason:'Removed',sourcePaths:['unmodified.ts']}]});
 await service.afterMerge(await merge());
 expect(rt.roadmap.items(scope.projectId)).toHaveLength(1);expect(service.status(scope.workItemId,scope.runId)?.state).toBe('conflict');
 expect(service.status(scope.workItemId,scope.runId)?.result?.reason).toContain('The change set names unmodified.ts as a source, but the merged change does not touch that file');
});

it('applies against unchanged targets despite an unrelated concurrent Roadmap addition',async()=>{
 service.stage(scope,{requestId:'scoped',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[{op:'update',itemId:partId,title:'Notes export',sourcePaths:['notes.ts']}]});
 rt.roadmap.createItem({projectId:scope.projectId,parentId:null,title:'Unrelated reporting'},'person');
 await service.afterMerge(await merge());
 expect(rt.roadmap.item(scope.projectId,partId).title).toBe('Notes export');
 expect(rt.roadmap.items(scope.projectId).some(item=>item.title==='Unrelated reporting')).toBe(true);
});
it('refuses archiving a parent without explicit postorder coverage for every live child',()=>{
 const child=rt.roadmap.createItem({projectId:scope.projectId,parentId:partId,title:'Unrelated child'},'person');
 const input={requestId:'unsafe-parent',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[{op:'archive',itemId:partId,reason:'Removed one feature',sourcePaths:['notes.ts']}]};
 expect(()=>service.stage(scope,input)).toThrow(`The part “Notes” (${partId}) still has live children: ${child.id} (Unrelated child).`);
 expect(rt.roadmap.item(scope.projectId,child.id).title).toBe('Unrelated child');
});
it('archives an explicitly covered subtree from leaves to parent',async()=>{
 const child=rt.roadmap.createItem({projectId:scope.projectId,parentId:partId,title:'Old save'},'person');
 service.stage(scope,{requestId:'subtree',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[
 {op:'archive',itemId:child.id,reason:'Old save removed',sourcePaths:['notes.ts']},
 {op:'archive',itemId:partId,reason:'Entire old feature removed',sourcePaths:['notes.ts']} ]});
 await service.afterMerge(await merge());
 expect(rt.roadmap.items(scope.projectId)).toEqual([]);
});
it.each([{sealed:false},{afterSeal:true}])('refuses an unsealed or changed code artifact %j',async(options)=>{
 service.stage(scope,{requestId:'unsafe-artifact',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[{op:'update',itemId:partId,title:'Unreviewed title',sourcePaths:['notes.ts']}]});
 await service.afterMerge(await merge(options));
 expect(rt.roadmap.item(scope.projectId,partId).title).toBe('Notes');
 expect(service.status(scope.workItemId,scope.runId)?.state).toBe('conflict');
 // An integrity refusal is not the lead's to fix: it keeps the generic text.
 expect(service.status(scope.workItemId,scope.runId)?.result?.reason).toBe(m.srv_roadmap_maintenance_invalid());
});
it('refuses changing a sealed change set before reviewer acceptance',async()=>{
 const payload={requestId:'sealed',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[],reason:'No product change'};
 service.stage(scope,payload);await merge();
 rt.db.prepare("UPDATE runs SET state='active' WHERE id=?").run(scope.runId);
 rt.db.prepare("UPDATE phase_attempts SET state='executing' WHERE id=?").run(scope.attemptId);
 expect(()=>service.stage(scope,{...payload,requestId:'replacement',reason:'Altered after freeze'})).toThrow();
});

it('recovers a completed integration whose callback was interrupted, once only',async()=>{
 service.stage(scope,{requestId:'recover',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[{op:'update',itemId:partId,title:'Recovered notes',sourcePaths:['notes.ts']}]});
 await merge();
 const recovered=new RoadmapMaintenance({db:rt.db,events:rt.events,roadmap:rt.roadmap,projects:rt.projects});
 await recovered.recover();await recovered.recover();await recovered.idle();
 expect(rt.roadmap.item(scope.projectId,partId).title).toBe('Recovered notes');
 expect(rt.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='roadmap.changes_applied'").get()).toMatchObject({n:1});
});
it('stopping recovery leaves its unapplied work durable for the next startup',async()=>{
 service.stage(scope,{requestId:'stop',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[{op:'update',itemId:partId,title:'Recovered notes',sourcePaths:['notes.ts']}]});
 await merge();
 const recovery=service.recover();service.stop();await recovery;await service.idle();
 expect(service.status(scope.workItemId,scope.runId)?.state).toBe('pending');
 expect(rt.roadmap.item(scope.projectId,partId).title).toBe('Notes');
});
it('refuses replay when a later default-branch change changed the claimed source file',async()=>{
 service.stage(scope,{requestId:'late',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[{op:'archive',itemId:partId,reason:'Removed feature',sourcePaths:['notes.ts']}]});
 const integration=await merge();
 writeFileSync(join(repo,'notes.ts'),'export const restored = true;\n');await git(repo,['add','notes.ts']);await git(repo,['commit','-m','Restore notes later']);
 await service.afterMerge(integration);
 expect(service.status(scope.workItemId,scope.runId)?.state).toBe('conflict');
 expect(rt.roadmap.item(scope.projectId,partId).title).toBe('Notes');
});

async function repairRun(){
 const work=rt.workItems.create({projectId:scope.projectId,type:'task',title:'Repair notes roadmap'},'person');
 const runId=randomUUID(),attemptId=randomUUID();
 rt.db.prepare("INSERT INTO runs(id,project_id,work_item_id,template,phases,state,created_at,updated_at) VALUES(?,?,?,'task',?,'active',?,?)").run(runId,scope.projectId,work.id,JSON.stringify(['implementation']),now(),now());
 rt.db.prepare("INSERT INTO phase_attempts(id,run_id,phase,attempt,state,lead_agent_id,created_at,updated_at) VALUES(?,?,'implementation',1,'executing',?,?,?)").run(attemptId,runId,scope.agentId,now(),now());
 scope={...scope,workItemId:work.id,runId,attemptId};rt.roadmap.link(scope.projectId,partId,work.id,'person');
 base=await gitText(repo,['rev-parse','HEAD']);
}
async function makeConflict(){
 const old=service.stage(scope,{requestId:'conflict',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[{op:'update',itemId:partId,title:'Original change',sourcePaths:['notes.ts']}]});
 rt.roadmap.updateItem(scope.projectId,partId,{title:'Concurrent title',expectedVersion:rt.roadmap.item(scope.projectId,partId).version},'person');
 await service.afterMerge(await merge());return old.id;
}
it('clears an old conflict only after its scoped, reviewed repair merges',async()=>{
 const old=await makeConflict();await repairRun();
 const payload={requestId:'repair',expectedVersion:rt.roadmap.plan(scope.projectId).version,resolves:[old],changes:[{op:'update',itemId:partId,title:'Reconciled notes',sourcePaths:['notes.ts']}]};
 const repair=service.stage(scope,payload);
 expect(JSON.parse((rt.db.prepare('SELECT result FROM roadmap_changesets WHERE id=?').get(old) as {result:string}).result).resolvedBy).toBeUndefined();
 const integration=await merge();await service.afterMerge(integration);
 expect(service.status(scope.workItemId,scope.runId)?.state).toBe('applied');
 expect(JSON.parse((rt.db.prepare('SELECT result FROM roadmap_changesets WHERE id=?').get(old) as {result:string}).result).resolvedBy).toBe(repair.id);
});
it('does not let an unaccepted repair dismiss an existing conflict',async()=>{
 const old=await makeConflict();await repairRun();
 service.stage(scope,{requestId:'unaccepted-repair',expectedVersion:rt.roadmap.plan(scope.projectId).version,resolves:[old],changes:[],reason:'The current mapped notes metadata is already correct'});
 await service.afterMerge(await merge({sealed:false}));
 expect(JSON.parse((rt.db.prepare('SELECT result FROM roadmap_changesets WHERE id=?').get(old) as {result:string}).result).resolvedBy).toBeUndefined();
});
it('rejects conflict resolution outside the current project or task mapping',async()=>{
 const old=await makeConflict();await repairRun();
 expect(()=>service.stage(scope,{requestId:'twice',expectedVersion:rt.roadmap.plan(scope.projectId).version,resolves:[old,old],changes:[],reason:'Already correct'})).toThrow(`resolves names the conflict ${old} more than once.`);
 rt.db.prepare('DELETE FROM roadmap_links WHERE work_item_id=?').run(scope.workItemId);
 expect(()=>service.stage(scope,{requestId:'unmapped',expectedVersion:rt.roadmap.plan(scope.projectId).version,resolves:[old],changes:[],reason:'Dismiss unrelated conflict'})).toThrow(`The conflict ${old} changed the part ${partId}, which is not linked to this work item`);
 const project=await rt.projects.register({repoPath:await makeRepo(dir,'foreign')},'person');
 rt.db.prepare('UPDATE roadmap_changesets SET project_id=? WHERE id=?').run(project.id,old);
 rt.roadmap.link(scope.projectId,partId,scope.workItemId,'person');
 expect(()=>service.stage(scope,{requestId:'foreign',expectedVersion:rt.roadmap.plan(scope.projectId).version,resolves:[old],changes:[],reason:'Dismiss foreign conflict'})).toThrow(`resolves names ${old}, which is not an open Roadmap conflict of this project.`);
});
it('names the conflict a work item linked to no part cannot resolve',async()=>{
 const old=service.stage(scope,{requestId:'empty-conflict',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[],reason:'No product change'});
 await service.afterMerge(await merge({sealed:false}));await repairRun();
 rt.db.prepare('DELETE FROM roadmap_links WHERE work_item_id=?').run(scope.workItemId);
 expect(()=>service.stage(scope,{requestId:'unlinked',expectedVersion:rt.roadmap.plan(scope.projectId).version,resolves:[old.id],changes:[],reason:'Already correct'})).toThrow(`No Roadmap part is linked to this work item, so it cannot resolve the conflict ${old.id}.`);
});
it('does not dismiss a missing addition with an empty reviewed repair',async()=>{
 const old=service.stage(scope,{requestId:'missing-addition',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[{op:'add',key:'new',title:'CSV export',description:'Export notes',kind:'capability',parentId:null,criteria:['Exports CSV'],sourcePaths:['unmodified.ts']}]});
 await service.afterMerge(await merge());await repairRun();
 expect(()=>service.stage(scope,{requestId:'dismiss-addition',expectedVersion:rt.roadmap.plan(scope.projectId).version,resolves:[old.id],changes:[],reason:'Ignore missing capability'})).toThrow(`The conflict ${old.id} added the part “CSV export”. To resolve it, add that part again`);
});
it('preserves a concurrent metadata edit made after a no-change repair was reviewed',async()=>{
 const old=await makeConflict();await repairRun();
 service.stage(scope,{requestId:'no-change-repair',expectedVersion:rt.roadmap.plan(scope.projectId).version,resolves:[old],changes:[],reason:'Current mapped metadata already represents the implementation'});
 const integration=await merge();
 const part=rt.roadmap.item(scope.projectId,partId);
 rt.roadmap.updateItem(scope.projectId,partId,{title:'Changed again after review',expectedVersion:part.version},'person');
 await service.afterMerge(integration);
 expect(service.status(scope.workItemId,scope.runId)?.state).toBe('conflict');
 expect(JSON.parse((rt.db.prepare('SELECT result FROM roadmap_changesets WHERE id=?').get(old) as {result:string}).result).resolvedBy).toBeUndefined();
});
it('names the field a change block lacks, so the lead can fix the block instead of guessing',()=>{
 const block=JSON.stringify({requestId:'no-paths',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[{op:'update',itemId:partId,title:'Notes export'}]});
 expect(()=>service.recordAnswer(scope,`Done.\n\`\`\`orqestria-roadmap-changes\n${block}\n\`\`\``)).toThrow(/sourcePaths/);
});
it('names a block that is not JSON, so the lead can repair it',()=>{
 expect(()=>service.recordAnswer(scope,'Done.\n```orqestria-roadmap-changes\n{"requestId":"x",}\n```')).toThrow(/^The orqestria-roadmap-changes block is not valid JSON: \S/);
});

/** The message a change set is refused with: what the lead's retry is told. */
function refusal(changes:unknown[],extra:Record<string,unknown>={}):string {
 try{service.stage(scope,{requestId:randomUUID(),expectedVersion:rt.roadmap.plan(scope.projectId).version,changes,...extra});}catch(error){return (error as Error).message;}
 throw new Error('The change set was accepted');
}
const add=(key:string,title:string,more:Record<string,unknown>={})=>({op:'add',key,title,description:'',kind:'capability',parentId:null,criteria:['Works'],sourcePaths:['notes.ts'],...more});
it('names the part a work item may not change and lists, with titles, the parts it may',()=>{
 const other=rt.roadmap.createItem({projectId:scope.projectId,parentId:null,title:'Billing'},'person');
 const child=rt.roadmap.createItem({projectId:scope.projectId,parentId:partId,title:'Export'},'person');
 for(const change of [{op:'update',itemId:other.id,title:'Invoices',sourcePaths:['notes.ts']},{op:'archive',itemId:other.id,reason:'Gone',sourcePaths:['notes.ts']},{op:'move',itemId:'no-such-part',parentId:null,sourcePaths:['notes.ts']}])
  expect(refusal([change])).toBe(`This work item may not change the part ${change.itemId}. It may change only the Roadmap parts linked to it and their children: ${partId} (Notes), ${child.id} (Export). Use one of those ids, or add a new part with op add.`);
 rt.db.prepare('DELETE FROM roadmap_links WHERE work_item_id=?').run(scope.workItemId);
 expect(refusal([{op:'update',itemId:partId,title:'Notes export',sourcePaths:['notes.ts']}])).toBe(`This work item may not change the part ${partId}: no Roadmap part is linked to it, so it can only add new parts with op add.`);
});
it('names a part the change set changes twice, and refuses an update that names nothing at all',()=>{
 expect(refusal([{op:'update',itemId:partId,title:'Notes export',sourcePaths:['notes.ts']},{op:'move',itemId:partId,parentId:null,sourcePaths:['notes.ts']}])).toContain(`The part ${partId} appears more than once in the change set.`);
 // Every change names its sourcePaths (the schema), so an update with nothing in it is refused at that field.
 expect(refusal([{op:'update',itemId:partId}])).toContain('The Roadmap change block is invalid at changes.0.sourcePaths');
 expect(refusal([{op:'update',itemId:partId,sourcePaths:[]}])).toContain('The Roadmap change block is invalid at changes.0.sourcePaths');
});
it("stages and applies the retry example's update that only claims files: the part gains them as sources, nothing else changes",async()=>{
 const example=JSON.parse(roadmapChangesBlock(rt.roadmap.plan(scope.projectId).version).example);
 service.stage(scope,{...example,changes:[{...example.changes[0],itemId:partId,sourcePaths:['notes.ts']}]});
 await service.afterMerge(await merge());
 expect(service.status(scope.workItemId,scope.runId)?.state).toBe('applied');
 expect(rt.roadmap.item(scope.projectId,partId)).toMatchObject({title:'Notes',description:'',sources:[{kind:'code',path:'notes.ts'}]});
 expect(rt.roadmap.criteria(scope.projectId).map(c=>c.text)).toEqual(['Old save']);
});
it('leaves no revision behind for an update that changes nothing on the part after the merge',async()=>{
 rt.roadmap.updateItem(scope.projectId,partId,{sources:[{kind:'code',path:'notes.ts'}],expectedVersion:rt.roadmap.item(scope.projectId,partId).version},'person');
 const before=rt.roadmap.item(scope.projectId,partId);
 service.stage(scope,{requestId:'already-a-source',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[{op:'update',itemId:partId,sourcePaths:['notes.ts']}]});
 await service.afterMerge(await merge());
 expect(service.status(scope.workItemId,scope.runId)?.state).toBe('applied');
 expect(rt.roadmap.item(scope.projectId,partId)).toEqual(before);
 // Only the person's own edit: the applied update wrote no empty revision.
 expect(rt.events.readAfter({projectId:scope.projectId,limit:5000}).filter(e=>e.type==='roadmap.item_changed'&&e.payload.itemId===partId)).toHaveLength(1);
});
it('names a duplicate title and the parent it would sit under',()=>{
 const child=rt.roadmap.createItem({projectId:scope.projectId,parentId:partId,title:'Export'},'person');
 rt.roadmap.createItem({projectId:scope.projectId,parentId:partId,title:'Import'},'person');
 expect(refusal([add('again','notes')])).toContain('A part named “notes” is already among the main parts');
 expect(refusal([add('export','Export',{parentId:partId})])).toContain('A part named “Export” is already under “Notes”');
 expect(refusal([{op:'update',itemId:child.id,title:'Import',sourcePaths:['notes.ts']}])).toContain('A part named “Import” is already under “Notes”');
 expect(refusal([add('exports','Exports',{kind:'group',criteria:[]}),add('csv','CSV',{parentKey:'exports'}),add('csv-again','csv',{parentKey:'exports'})])).toContain('A part named “csv” is already under “Exports”');
 rt.roadmap.createItem({projectId:scope.projectId,parentId:null,title:'Export'},'person');
 expect(refusal([{op:'move',itemId:child.id,parentId:null,sourcePaths:['notes.ts']}])).toContain('A part named “Export” is already among the main parts');
});
it('names the missing parent, parentKey and key of an addition, and the addition without criteria',()=>{
 expect(refusal([add('csv','CSV',{parentId:'no-such-parent'})])).toContain('The parent no-such-parent is not a live part of the Roadmap.');
 expect(refusal([{op:'move',itemId:partId,parentId:'no-such-parent',sourcePaths:['notes.ts']}])).toContain('The parent no-such-parent is not a live part of the Roadmap.');
 expect(refusal([add('csv','CSV',{parentKey:'exports'})])).toContain('The addition “csv” names parentKey “exports”, but no earlier addition in the change set has that key.');
 expect(refusal([add('exports','Exports',{kind:'group',criteria:[]}),add('csv','CSV',{parentKey:'exports',parentId:partId})])).toContain('The addition “csv” names both parentKey and parentId.');
 expect(refusal([add('csv','CSV'),add('csv','PDF')])).toContain('Two additions use the key “csv”.');
 expect(refusal([add('csv','CSV',{criteria:[]})])).toContain('The addition “csv” has no criteria.');
});
it('names a move into its own subtree and gives the depth and size limits',()=>{
 const one=rt.roadmap.createItem({projectId:scope.projectId,parentId:partId,title:'One'},'person');
 const two=rt.roadmap.createItem({projectId:scope.projectId,parentId:one.id,title:'Two'},'person');
 const three=rt.roadmap.createItem({projectId:scope.projectId,parentId:two.id,title:'Three'},'person');
 expect(refusal([{op:'move',itemId:partId,parentId:three.id,sourcePaths:['notes.ts']}])).toContain(`The part “Notes” (${partId}) cannot go under itself or under one of its own children.`);
 expect(refusal([add('four','Four',{parentId:three.id})])).toContain('The part “Four” would sit more than 4 levels deep');
 rt.db.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1996) INSERT INTO roadmap_items(id,project_id,parent_id,position,title,description,kind,route,committed,origin,sources,created_by,version,created_at,updated_at) SELECT 'bulk-'||i,?,NULL,i,'Bulk '||i,'','capability',NULL,1,'person','[]','t',1,?,? FROM n").run(scope.projectId,now(),now());
 expect(rt.roadmap.items(scope.projectId)).toHaveLength(2000);
 expect(refusal([add('one-too-many','One too many')])).toBe('A Roadmap can have at most 2000 parts.');
});
// A clinic's reception tool, far from the product that asked for this: the linked part stands for the whole tool.
it('puts the pages a task built under the part it is linked to, each with its route',async()=>{
 service.stage(scope,{requestId:'tree',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[
 {op:'update',itemId:partId,route:'/',sourcePaths:['notes.ts']},
 {op:'add',key:'patients',title:'Betegek',description:'',kind:'group',parentId:partId,criteria:[],sourcePaths:['notes.ts']},
 {op:'add',key:'today',title:'Mai betegek',description:'A recepció látja, ki jön ma',kind:'page',route:' /patients/today ',parentId:null,parentKey:'patients',criteria:['A mai betegek időrendben látszanak'],sourcePaths:['notes.ts']}]});
 await service.afterMerge(await merge());
 const items=rt.roadmap.items(scope.projectId),group=items.find(i=>i.title==='Betegek')!,page=items.find(i=>i.title==='Mai betegek')!;
 expect(group.parentId).toBe(partId);expect(page.parentId).toBe(group.id);
 expect(page.route).toBe('/patients/today');expect(group.route).toBeNull();
 expect(rt.roadmap.item(scope.projectId,partId).route).toBe('/');
});
it('asks the lead for the plan\'s tree and the reviewers to send a flat part back',()=>{
 const prompt=service.prompt(scope.projectId,scope.workItemId,scope.runId);
 expect(prompt).toContain(ROADMAP_SHAPE_RULE);
 expect(prompt).toContain('a part of its own');
 expect(prompt).toContain("route?:string");
 service.stage(scope,{requestId:'flat',expectedVersion:rt.roadmap.plan(scope.projectId).version,changes:[{op:'update',itemId:partId,description:'Pages: /patients, /rooms, /billing',sourcePaths:['notes.ts']}]});
 expect(service.reviewBlock(scope.attemptId)).toContain('instead of child parts');
});
